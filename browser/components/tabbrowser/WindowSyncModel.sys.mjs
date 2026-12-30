/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ContextualIdentityService:
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
});

const PREF_LOCAL_SCOPE = "browser.windowSync.scope";
const PREF_CROSS_MACHINE_SCOPE = "browser.windowSync.crossMachineScope";
const PREF_SPACES_LIST = "browser.spaces.list";
const PREF_LAST_UPLOADED = "browser.windowSync.lastUploadedHashes";

const ORDER_STEP = 1000;

function sanitizeId(raw) {
  return String(raw || "")
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 56);
}

function stableStringify(obj) {
  if (obj === null || typeof obj != "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map(stableStringify).join(",")}]`;
  }
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter(k => k != "updatedAt")
    .map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

function isPinnedTabData(tab) {
  return Boolean(tab?.pinned || tab?.pinnedList);
}

function isBlankURL(url) {
  return (
    !url || url == "about:blank" || url == "about:newtab" || url == "about:home"
  );
}

function describeContainer(userContextId) {
  if (!userContextId) {
    return null;
  }
  try {
    const identity =
      lazy.ContextualIdentityService.getPublicIdentityFromId(userContextId);
    if (!identity) {
      return null;
    }
    return {
      name:
        identity.name ||
        lazy.ContextualIdentityService.getUserContextLabel(userContextId) ||
        "",
      icon: identity.icon || "circle",
      color: identity.color || "blue",
    };
  } catch {
    return null;
  }
}

function resolveContainerId(container) {
  if (!container?.name) {
    return 0;
  }
  try {
    const identities = lazy.ContextualIdentityService.getPublicIdentities();
    const match = identities.find(
      id =>
        (id.name ||
          lazy.ContextualIdentityService.getUserContextLabel(
            id.userContextId
          )) == container.name
    );
    if (match) {
      return match.userContextId;
    }
    const created = lazy.ContextualIdentityService.create(
      container.name,
      container.icon || "circle",
      container.color || "blue"
    );
    return created?.userContextId || 0;
  } catch {
    return 0;
  }
}

function readLocalSpaces() {
  try {
    const parsed = JSON.parse(
      Services.prefs.getStringPref(PREF_SPACES_LIST, "[]")
    );
    if (Array.isArray(parsed)) {
      return parsed.filter(s => s && typeof s.id == "string");
    }
  } catch {}
  return [];
}

/**
 * Transport-agnostic projection, diffing, and reconciliation model for
 * cross-machine synced windows.
 */
class _WindowSyncModel {
  /** @type {Map<string, string>} recordId -> stable content hash */
  #lastUploaded = new Map();

  /** @type {Map<string, object>} recordId -> projected record */
  #cachedProjection = null;

  /** @type {(() => { spaces?: object[], tabs: object[], groups: object[], splitViews: object[] }) | null} */
  #provider = null;

  /** @type {(() => boolean) | null} */
  #isReady = null;

  /** @type {boolean} */
  #loadedHashes = false;

  /**
   * Returns the effective cross-machine sync scope ("all" or "pinned").
   *
   * @returns {"all"|"pinned"}
   */
  getCrossMachineScope() {
    const raw = Services.prefs.getStringPref(
      PREF_CROSS_MACHINE_SCOPE,
      "inherit"
    );
    if (raw == "pinned" || raw == "all") {
      return raw;
    }
    return Services.prefs.getStringPref(PREF_LOCAL_SCOPE, "all") == "pinned"
      ? "pinned"
      : "all";
  }

  /**
   * Registers the canonical state provider (WindowSync in production, or a
   * test double in xpcshell).
   *
   * @param {(() => object) | null} provider
   * @param {{ isReady?: (() => boolean) | null }} [options]
   */
  setProvider(provider, { isReady = null } = {}) {
    this.#provider = provider;
    this.#isReady = isReady;
    this.invalidate();
  }

  /**
   * Returns false while the provider is not yet ready (for example, while
   * SessionStore is still restoring windows at startup) so sync skips uploads
   * and never emits spurious tombstones.
   *
   * @returns {boolean}
   */
  isReady() {
    return this.#isReady ? Boolean(this.#isReady()) : true;
  }

  invalidate() {
    this.#cachedProjection = null;
  }

  resetForTesting() {
    this.#lastUploaded.clear();
    this.#cachedProjection = null;
    this.#loadedHashes = true;
    Services.prefs.clearUserPref(PREF_LAST_UPLOADED);
  }

  /**
   * Projects canonical state into per-entity records keyed by BSO ID.
   *
   * @param {object} canonical
   * @param {"all"|"pinned"} [scope]
   * @returns {Map<string, object>}
   */
  projectCanonical(canonical, scope = this.getCrossMachineScope()) {
    const records = new Map();
    const now = Date.now();
    const spaces = canonical.spaces ?? readLocalSpaces();

    for (let i = 0; i < spaces.length; i++) {
      const s = spaces[i];
      if (!s?.id) {
        continue;
      }
      const id = `sp_${sanitizeId(s.id)}`;
      const record = {
        id,
        kind: "space",
        spaceId: s.id,
        name: s.name || "",
        icon: s.icon || "circle",
        color: s.color || "blue",
        order: (i + 1) * ORDER_STEP,
        container: describeContainer(s.userContextId),
        updatedAt: now,
      };
      if (s.emoji) {
        record.emoji = s.emoji;
      }
      records.set(id, record);
    }

    const includedTabIds = new Set();
    const tabs = canonical.tabs || [];
    for (let i = 0; i < tabs.length; i++) {
      const t = tabs[i];
      if (!t?.syncId || isBlankURL(t.url)) {
        continue;
      }
      if (scope == "pinned" && !isPinnedTabData(t)) {
        continue;
      }
      includedTabIds.add(t.syncId);
      const id = `tab_${sanitizeId(t.syncId)}`;
      records.set(id, {
        id,
        kind: "tab",
        syncId: t.syncId,
        url: t.url,
        title: t.title || "",
        pinned: Boolean(t.pinned),
        pinnedList: Boolean(t.pinnedList),
        pinnedUrl: t.pinnedUrl || "",
        customLabel: t.customLabel || "",
        spaceId: t.spaceId || "",
        container: describeContainer(t.userContextId),
        groupId: t.groupId || null,
        splitSyncId: t.splitSyncId || null,
        order: (i + 1) * ORDER_STEP,
        updatedAt: now,
      });
    }

    const splitViews = canonical.splitViews || [];
    for (const sv of splitViews) {
      if (!sv?.syncId || !Array.isArray(sv.memberSyncIds)) {
        continue;
      }
      const members = sv.memberSyncIds.filter(id => includedTabIds.has(id));
      if (members.length < 2) {
        continue;
      }
      const id = `spl_${sanitizeId(sv.syncId)}`;
      records.set(id, {
        id,
        kind: "split",
        splitSyncId: sv.syncId,
        layout: sv.layout || null,
        memberSyncIds: members,
        updatedAt: now,
      });
    }

    const groups = canonical.groups || [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (!g?.id) {
        continue;
      }
      const hasMember = tabs.some(
        t => t.groupId == g.id && includedTabIds.has(t.syncId)
      );
      if (!hasMember) {
        continue;
      }
      const id = `grp_${sanitizeId(g.id)}`;
      records.set(id, {
        id,
        kind: "group",
        groupId: g.id,
        label: g.label || "",
        color: g.color || "blue",
        collapsed: Boolean(g.collapsed),
        order: (i + 1) * ORDER_STEP,
        updatedAt: now,
      });
    }

    return records;
  }

  #getCurrentProjection() {
    this.#ensureHashesLoaded();
    if (!this.#cachedProjection) {
      const scope = this.getCrossMachineScope();
      const canonical = this.#provider
        ? this.#provider(scope)
        : { spaces: readLocalSpaces(), tabs: [], groups: [], splitViews: [] };
      this.#cachedProjection = this.projectCanonical(canonical, scope);
    }
    return this.#cachedProjection;
  }

  /**
   * @returns {Record<string, true>}
   */
  getAllRecordIds() {
    const ids = {};
    for (const id of this.#getCurrentProjection().keys()) {
      ids[id] = true;
    }
    return ids;
  }

  /**
   * @param {string} id
   * @returns {boolean}
   */
  itemExists(id) {
    return this.#getCurrentProjection().has(id);
  }

  /**
   * @param {string} id
   * @returns {object | null}
   */
  projectRecord(id) {
    return this.#getCurrentProjection().get(id) || null;
  }

  /**
   * Computes IDs added, modified, or deleted since the last successful upload.
   *
   * @returns {Record<string, number>}
   */
  computeChangedIDs() {
    if (!this.isReady()) {
      return {};
    }
    const current = this.#getCurrentProjection();
    const changed = {};
    const nowSec = Math.floor(Date.now() / 1000);

    for (const [id, record] of current) {
      const hash = stableStringify(record);
      if (this.#lastUploaded.get(id) !== hash) {
        changed[id] = nowSec;
      }
    }
    for (const id of this.#lastUploaded.keys()) {
      if (!current.has(id)) {
        changed[id] = nowSec;
      }
    }
    return changed;
  }

  hasPendingChanges() {
    return Object.keys(this.computeChangedIDs()).length > 0;
  }

  /**
   * Marks uploaded record IDs as clean against the current projection.
   *
   * @param {string[]} succeededIds
   */
  markUploaded(succeededIds) {
    this.#ensureHashesLoaded();
    const current = this.#getCurrentProjection();
    for (const id of succeededIds) {
      const record = current.get(id);
      if (record) {
        this.#lastUploaded.set(id, stableStringify(record));
      } else {
        this.#lastUploaded.delete(id);
      }
    }
    this.#persistHashes();
  }

  /**
   * Reconciles a batch of incoming remote records, enforcing cross-machine
   * scope and recording applied hashes to prevent echo re-uploads.
   *
   * @param {object[]} records
   * @param {object} applier
   * @returns {string[]} failed record IDs
   */
  applyIncomingRecords(records, applier) {
    this.#ensureHashesLoaded();
    const scope = this.getCrossMachineScope();
    const failed = [];

    const spaces = [];
    const tabs = [];
    const splits = [];
    const groups = [];
    const deletions = [];

    for (const rec of records) {
      if (!rec?.id) {
        continue;
      }
      if (rec.deleted) {
        deletions.push(rec.id);
        continue;
      }
      const data = rec.cleartext || rec;
      if (!data?.kind) {
        continue;
      }
      if (scope == "pinned" && data.kind == "tab" && !isPinnedTabData(data)) {
        continue;
      }
      switch (data.kind) {
        case "space":
          spaces.push({ recId: rec.id, data });
          break;
        case "tab":
          tabs.push({ recId: rec.id, data });
          break;
        case "split":
          splits.push({ recId: rec.id, data });
          break;
        case "group":
          groups.push({ recId: rec.id, data });
          break;
      }
    }

    spaces.sort((a, b) => (a.data.order || 0) - (b.data.order || 0));
    tabs.sort((a, b) => (a.data.order || 0) - (b.data.order || 0));
    groups.sort((a, b) => (a.data.order || 0) - (b.data.order || 0));

    // 1. Apply spaces.
    if (spaces.length || deletions.some(id => id.startsWith("sp_"))) {
      try {
        const currentSpaces = readLocalSpaces();
        const entries = new Map();
        for (let i = 0; i < currentSpaces.length; i++) {
          const s = currentSpaces[i];
          entries.set(s.id, {
            space: { ...s },
            order: (i + 1) * ORDER_STEP,
            incoming: false,
            tieIndex: i,
          });
        }
        for (const id of deletions) {
          if (id.startsWith("sp_")) {
            const target = id.slice(3);
            for (const key of [...entries.keys()]) {
              if (sanitizeId(key) == target && entries.size > 1) {
                entries.delete(key);
              }
            }
            this.#lastUploaded.delete(id);
          }
        }
        for (let i = 0; i < spaces.length; i++) {
          const { recId, data } = spaces[i];
          const userContextId = resolveContainerId(data.container);
          const next = {
            id: data.spaceId,
            name: data.name || "",
            icon: data.icon || "circle",
            color: data.color || "blue",
          };
          if (data.emoji) {
            next.emoji = data.emoji;
          }
          if (userContextId) {
            next.userContextId = userContextId;
          }
          const order =
            typeof data.order == "number" && Number.isFinite(data.order)
              ? data.order
              : (entries.size + 1) * ORDER_STEP;
          entries.set(data.spaceId, {
            space: next,
            order,
            incoming: true,
            tieIndex: i,
          });
          this.#lastUploaded.set(recId, stableStringify(data));
        }
        const merged = [...entries.values()]
          .sort((a, b) => {
            if (a.order != b.order) {
              return a.order - b.order;
            }
            if (a.incoming != b.incoming) {
              return a.incoming ? -1 : 1;
            }
            return a.tieIndex - b.tieIndex;
          })
          .map(e => e.space);
        if (merged.length) {
          if (applier?.applySpaces) {
            applier.applySpaces(merged);
          } else {
            Services.prefs.setStringPref(
              PREF_SPACES_LIST,
              JSON.stringify(merged)
            );
          }
        }
      } catch {
        for (const { recId } of spaces) {
          failed.push(recId);
        }
      }
    }

    // 2. Apply deletions for tabs, splits, and groups.
    for (const id of deletions) {
      if (id.startsWith("sp_")) {
        continue;
      }
      try {
        if (id.startsWith("tab_")) {
          applier?.deleteTab?.(id.slice(4), scope);
        } else if (id.startsWith("spl_")) {
          applier?.deleteSplit?.(id.slice(4));
        } else if (id.startsWith("grp_")) {
          applier?.deleteGroup?.(id.slice(4));
        }
        this.#lastUploaded.delete(id);
      } catch {
        failed.push(id);
      }
    }

    // 3. Apply tabs.
    for (const { recId, data } of tabs) {
      try {
        const userContextId = resolveContainerId(data.container);
        applier?.upsertTab?.({ ...data, userContextId });
        this.#lastUploaded.set(recId, stableStringify(data));
      } catch {
        failed.push(recId);
      }
    }

    // 4. Apply split views.
    for (const { recId, data } of splits) {
      try {
        applier?.upsertSplit?.(data);
        this.#lastUploaded.set(recId, stableStringify(data));
      } catch {
        failed.push(recId);
      }
    }

    // 5. Apply groups.
    for (const { recId, data } of groups) {
      try {
        applier?.upsertGroup?.(data);
        this.#lastUploaded.set(recId, stableStringify(data));
      } catch {
        failed.push(recId);
      }
    }

    this.#persistHashes();
    this.invalidate();
    return failed;
  }

  #ensureHashesLoaded() {
    if (this.#loadedHashes) {
      return;
    }
    this.#loadedHashes = true;
    try {
      const saved = JSON.parse(
        Services.prefs.getStringPref(PREF_LAST_UPLOADED, "{}")
      );
      if (saved && typeof saved == "object") {
        for (const [k, v] of Object.entries(saved)) {
          if (typeof v == "string") {
            this.#lastUploaded.set(k, v);
          }
        }
      }
    } catch {}
  }

  #persistHashes() {
    try {
      Services.prefs.setStringPref(
        PREF_LAST_UPLOADED,
        JSON.stringify(Object.fromEntries(this.#lastUploaded))
      );
    } catch {}
  }
}

export const WindowSyncModel = new _WindowSyncModel();
