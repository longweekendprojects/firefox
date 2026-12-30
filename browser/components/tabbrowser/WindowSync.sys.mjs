/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  E10SUtils: "resource://gre/modules/E10SUtils.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  SessionStore:
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  Weave: "resource://services-sync/main.sys.mjs",
  WindowSyncModel:
    "moz-src:///browser/components/tabbrowser/WindowSyncModel.sys.mjs",
  WindowSyncSnapshot:
    "moz-src:///browser/components/tabbrowser/WindowSyncSnapshot.sys.mjs",
});

const PREF_ENABLED = "browser.windowSync.enabled";
const PREF_SCOPE = "browser.windowSync.scope";
const PREF_CROSS_MACHINE_ENGINE = "services.sync.engine.windowsync";
const REMOTE_PULL_THROTTLE_MS = 60 * 1000;
const SYNC_ID_ATTR = "sync-id";
const MIRROR_ATTR = "window-sync-mirror";
const UNSYNCED_WINDOW_ATTR = "unsynced-window";
const CANONICAL_CHANGED_TOPIC = "window-sync-canonical-changed";

const EXCLUDED_WINDOW_ATTRS = [
  "little-window",
  "taskbartab",
  "chromeless-window",
  "web-extension-popup-window",
  "aswebauth",
  "mini-window",
  "ai-window",
  UNSYNCED_WINDOW_ATTR,
];

const MIRRORED_ATTRS = new Set([
  "label",
  "image",
  "custom-label",
  "pinned-list",
  "pinned-url",
  "space",
  "muted",
  "soundplaying",
  "busy",
]);

const TAB_CONTAINER_EVENTS = [
  "TabOpen",
  "TabClose",
  "TabSelect",
  "TabMove",
  "TabPinned",
  "TabUnpinned",
  "TabAttrModified",
  "TabGroupCreate",
  "TabGroupUpdate",
  "TabGroupCollapse",
  "TabGroupExpand",
  "TabGrouped",
  "TabUngrouped",
  "TabGroupRemoved",
  "SplitViewCreated",
  "SplitViewRemoved",
  "SplitViewLayoutChanged",
];

function generateSyncId() {
  return Services.uuid.generateUUID().toString().slice(1, -1);
}

function isBlankURI(spec) {
  return (
    !spec ||
    spec == "about:blank" ||
    spec == "about:newtab" ||
    spec == "about:home"
  );
}

function getTabURL(tab) {
  if (!tab) {
    return "about:blank";
  }
  if (tab.hasAttribute(MIRROR_ATTR) && tab._windowSyncURL) {
    return tab._windowSyncURL;
  }
  if (!tab.linkedPanel) {
    try {
      const lazyUrl = lazy.SessionStore.getLazyTabValue(tab, "url");
      if (lazyUrl && lazyUrl != "about:blank") {
        return lazyUrl;
      }
    } catch {}
  }
  const spec = tab.linkedBrowser?.currentURI?.spec;
  if (spec && spec != "about:blank") {
    return spec;
  }
  if (tab._windowSyncURL) {
    return tab._windowSyncURL;
  }
  if (tab.hasAttribute("pinned-url")) {
    return tab.getAttribute("pinned-url");
  }
  return spec || "about:blank";
}

function isPinnedItem(tab) {
  return Boolean(tab?.pinned || tab?.hasAttribute?.("pinned-list"));
}

function isTabVisibleInWindow(tab) {
  return Boolean(tab && (tab.selected || tab.splitview?.hasActiveTab));
}

function isSpecialTab(tab) {
  if (!tab || tab.closing) {
    return true;
  }
  const win = tab.documentGlobal;
  return tab === win?.FirefoxViewHandler?.tab;
}

class _WindowSync {
  /** @type {Set<Window>} */
  #windows = new Set();

  /** @type {Map<string, MozTabbrowserTab>} */
  #owners = new Map();

  /** @type {WeakMap<Window, object>} */
  #windowState = new WeakMap();

  /** @type {Set<string>} */
  #inFlightSwaps = new Set();

  #syncing = 0;
  #restoringDepth = 0;
  /** @type {Array<{ win: Window, winData: object }>} */
  #pendingRestoredWindows = [];
  #prefObserverAdded = false;
  #canonicalNotifyTimer = null;
  #lastRemotePullAt = 0;
  #lastMruTimestamp = 0;
  #modelProviderWired = false;
  #sessionRestored = false;
  #sessionRestoreTracked = false;

  isEnabled() {
    return Services.prefs.getBoolPref(PREF_ENABLED, true);
  }

  /**
   * @returns {"all"|"pinned"}
   */
  getScope() {
    const scope = Services.prefs.getStringPref(PREF_SCOPE, "all");
    return scope == "pinned" ? "pinned" : "all";
  }

  /**
   * @param {Window} win
   * @returns {boolean}
   */
  isWindowEligible(win) {
    if (!win || win.closed || !win.toolbar?.visible) {
      return false;
    }
    if (lazy.PrivateBrowsingUtils.isWindowPrivate(win)) {
      return false;
    }
    const root = win.document?.documentElement;
    if (!root) {
      return false;
    }
    for (const attr of EXCLUDED_WINDOW_ATTRS) {
      if (root.hasAttribute(attr)) {
        return false;
      }
    }
    return true;
  }

  /**
   * @param {Window} win
   * @returns {boolean}
   */
  isSyncedWindow(win) {
    return this.#windows.has(win);
  }

  /**
   * @returns {Window[]}
   */
  getSyncedWindows() {
    return [...this.#windows].filter(w => !w.closed);
  }

  /**
   * @param {MozTabbrowserTab} tab
   * @param {"all"|"pinned"} [scope]
   * @returns {boolean}
   */
  isTabInScope(tab, scope = this.getScope()) {
    if (isSpecialTab(tab)) {
      return false;
    }
    if (scope == "pinned") {
      return isPinnedItem(tab);
    }
    if (tab.hasAttribute(SYNC_ID_ATTR)) {
      return true;
    }
    if (isPinnedItem(tab) || tab.group || tab.splitview) {
      return true;
    }
    return !isBlankURI(getTabURL(tab));
  }

  /**
   * Registers a browser window for local multi-window synchronization.
   *
   * @param {Window} win
   * @param {object} [options]
   * @param {boolean} [options.fromSessionRestore=false]
   */
  registerWindow(win, { fromSessionRestore = false } = {}) {
    this.#ensurePrefObserver();
    this.#ensureModelProvider();
    if (!this.isEnabled() || !this.isWindowEligible(win)) {
      return;
    }
    if (this.#windows.has(win)) {
      return;
    }
    if (
      !fromSessionRestore &&
      (this.#restoringDepth > 0 || lazy.SessionStore.isWindowRestoring(win))
    ) {
      return;
    }

    const sourceWin = this.#pickCanonicalWindow(win);
    this.#attachWindow(win);

    if (fromSessionRestore) {
      this.#reconcileRestoredWindow(win);
    } else if (sourceWin) {
      this.#populateNewWindowFrom(win, sourceWin);
    } else {
      this.#assignInitialIds(win);
    }
  }

  /**
   * Unregisters a window without tearing down sibling tabs.
   *
   * @param {Window} win
   */
  unregisterWindow(win) {
    if (!this.#windows.has(win)) {
      return;
    }
    this.#detachWindow(win);
    for (const [syncId, owner] of this.#owners) {
      if (owner?.documentGlobal === win) {
        this.#owners.delete(syncId);
      }
    }
  }

  /**
   * Called from SessionStore when preparing serialized state so secondary
   * synced windows do not duplicate the canonical synced tab list.
   *
   * @param {object} state
   * @param {Map<object, Window>} winDataToWindow
   */
  prepareSessionStateForSave(state, winDataToWindow) {
    if (!this.isEnabled() || !state?.windows?.length) {
      return;
    }
    let canonicalFound = false;
    const scope = this.getScope();

    for (const winData of state.windows) {
      const win = winDataToWindow.get(winData);
      if (!win || !this.#windows.has(win)) {
        continue;
      }
      if (!canonicalFound) {
        canonicalFound = true;
        delete winData.syncedView;
        // Merge the latest live state of any synced tab currently owned by a
        // secondary synced window into the canonical window's tab entries.
        this.#refreshCanonicalTabEntries(winData, win);
        continue;
      }
      const selectedTab = win.gBrowser?.selectedTab;
      const selectedSyncId = selectedTab?.getAttribute(SYNC_ID_ATTR) || null;
      const activeSpace = win.gSpaces?.getActiveId?.() || null;
      winData.syncedView = {
        activeSpace,
        selectedSyncId,
        scope,
      };
      // Keep only unsynced local tabs on secondary windows (e.g., regular tabs
      // in "pinned" mode, or local blank tabs).
      const localTabs = [];
      for (const tabData of winData.tabs || []) {
        const hasSyncId = Boolean(tabData.attributes?.[SYNC_ID_ATTR]);
        if (!hasSyncId) {
          localTabs.push(tabData);
        }
      }
      if (!localTabs.length) {
        localTabs.push({
          entries: [{ url: "about:newtab" }],
          index: 1,
          attributes: activeSpace ? { space: activeSpace } : {},
        });
      }
      winData.tabs = localTabs;
      winData.groups = (winData.groups || []).filter(g =>
        localTabs.some(t => t.groupId == g.id)
      );
      winData.splitViews = (winData.splitViews || []).filter(sv =>
        localTabs.some(t => t.splitViewId == sv.id)
      );
      winData.selected = Math.min(
        Math.max(winData.selected || 1, 1),
        localTabs.length
      );
    }
  }

  /**
   * Suppresses live tab mirroring while SessionStore restores one or more
   * windows so intermediate tab/pin/split creation never mirrors incomplete
   * tabs or overwrites sync-ids.
   */
  beginSessionRestore() {
    this.#restoringDepth++;
    this.#syncing++;
  }

  /**
   * Ends a SessionStore restore batch and reconciles all restored windows once
   * the outermost restore finishes.
   */
  endSessionRestore() {
    if (this.#restoringDepth > 0) {
      this.#restoringDepth--;
    }
    if (this.#syncing > 0) {
      this.#syncing--;
    }
    if (this.#restoringDepth === 0 && this.#pendingRestoredWindows.length) {
      const batch = this.#pendingRestoredWindows.splice(0);
      this.#finalizeRestoredWindows(batch);
    }
  }

  /**
   * Runs `fn` with live WindowSync event mirroring paused.
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  runWithSyncGuard(fn) {
    return this.#withSyncGuard(fn);
  }

  /**
   * Mirrors a single restored tab (e.g. from undoCloseTab or
   * detachPinnedTabForSplit) after its full state and attributes are applied.
   *
   * @param {Window} win
   * @param {MozTabbrowserTab} tab
   */
  onTabRestored(win, tab) {
    if (
      !this.isEnabled() ||
      !this.#windows.has(win) ||
      !tab ||
      tab.closing ||
      isSpecialTab(tab)
    ) {
      return;
    }
    const state = this.#windowState.get(win);
    const prev = state?.prevSelectedTab;
    if (tab.selected && state) {
      state.prevSelectedTab = tab;
    }
    if (this.isTabInScope(tab)) {
      this.#promoteAndMirrorTab(win, tab);
      if (tab.splitview) {
        if (!tab.splitview.syncId) {
          tab.splitview.syncId = generateSyncId();
        }
        this.#mirrorSplitView(win, tab.splitview);
      }
      if (tab.group) {
        this.#onTabGrouped(win, tab.group, tab);
      }
    }
    if (tab.selected) {
      this.#syncMruSelection(win, tab, prev);
    }
  }

  /**
   * Called after SessionStore restores a secondary window that carried a
   * `syncedView` payload or crash-recovered duplicate `sync-id` tabs.
   *
   * @param {Window} win
   * @param {object} winData
   */
  onSessionWindowRestored(win, winData) {
    if (!this.isEnabled() || !this.isWindowEligible(win)) {
      return;
    }
    if (this.#restoringDepth > 0) {
      const idx = this.#pendingRestoredWindows.findIndex(e => e.win === win);
      if (idx >= 0) {
        this.#pendingRestoredWindows[idx] = { win, winData };
      } else {
        this.#pendingRestoredWindows.push({ win, winData });
      }
      return;
    }
    this.#finalizeRestoredWindows([{ win, winData }]);
  }

  #finalizeRestoredWindows(batch) {
    this.#ensurePrefObserver();
    this.#ensureModelProvider();
    if (!this.isEnabled()) {
      return;
    }
    for (const [syncId, owner] of this.#owners) {
      if (!owner?.isConnected || owner.closing || owner.documentGlobal?.closed) {
        this.#owners.delete(syncId);
      }
    }
    const entries = batch.filter(
      ({ win }) => win && !win.closed && this.isWindowEligible(win)
    );
    if (!entries.length) {
      return;
    }
    // Canonical (non-syncedView) windows with the most restored tabs must
    // finalize before secondary syncedView windows so mirrors and
    // selectedSyncId resolve against the full restored tab set.
    entries.sort((a, b) => {
      const aSecondary = a.winData?.syncedView ? 1 : 0;
      const bSecondary = b.winData?.syncedView ? 1 : 0;
      if (aSecondary != bSecondary) {
        return aSecondary - bSecondary;
      }
      return (
        (b.win.gBrowser?.tabs?.length || 0) -
        (a.win.gBrowser?.tabs?.length || 0)
      );
    });

    const unfinalized = new Set(entries.map(e => e.win));
    const pendingOwnership = [];

    for (const { win, winData } of entries) {
      unfinalized.delete(win);
      const view = winData?.syncedView || null;
      const placeholderTabs = view
        ? [...win.gBrowser.tabs].filter(
            t =>
              !t.closing &&
              !isSpecialTab(t) &&
              !t.hasAttribute(SYNC_ID_ATTR) &&
              !isPinnedItem(t) &&
              !t.group &&
              !t.splitview &&
              isBlankURI(getTabURL(t))
          )
        : [];

      if (!this.#windows.has(win)) {
        this.#attachWindow(win);
      }
      const sourceWin = this.#pickCanonicalWindow(win, unfinalized);
      if (!sourceWin) {
        this.#assignInitialIds(win);
        win.gSpaces?.syncVisibility?.();
        const state = this.#windowState.get(win);
        if (state) {
          state.prevSelectedTab = win.gBrowser.selectedTab;
        }
        continue;
      }

      if (view) {
        this.#assignInitialIds(sourceWin);
        let target = null;
        this.#withSyncGuard(() => {
          this.#syncMissingTabsFrom(win, sourceWin);
          const wantedSyncId =
            view.selectedSyncId ||
            sourceWin.gBrowser.selectedTab?.getAttribute(SYNC_ID_ATTR) ||
            null;
          if (wantedSyncId) {
            const candidate = this.#findTabBySyncId(win, wantedSyncId);
            if (candidate && !candidate.closing) {
              target = candidate;
            }
          }
          if (target) {
            const unit = target.splitview?.tabs ?? [target];
            for (const t of unit) {
              t._windowSyncSwapping = true;
            }
            try {
              if (view.activeSpace && win.gSpaces?.switchTo) {
                win.gSpaces.switchTo(view.activeSpace, { tab: target });
              }
              if (win.gBrowser.selectedTab !== target) {
                win.gBrowser.selectedTab = target;
              }
              for (const placeholder of placeholderTabs) {
                if (
                  placeholder !== target &&
                  placeholder.isConnected &&
                  !placeholder.closing &&
                  win.gBrowser.tabs.length > 1
                ) {
                  win.gBrowser.removeTab(placeholder, {
                    animate: false,
                    skipPermitUnload: true,
                  });
                }
              }
              win.gSpaces?.syncVisibility?.();
            } finally {
              for (const t of unit) {
                t._windowSyncSwapping = false;
              }
            }
            const state = this.#windowState.get(win);
            if (state) {
              state.prevSelectedTab = target;
            }
          } else if (view.activeSpace && win.gSpaces?.switchTo) {
            win.gSpaces.switchTo(view.activeSpace);
          }
          this.#refreshCtrlTabOrder(win);
        });
        if (target?.isConnected && !target.closing) {
          pendingOwnership.push({ win, target });
        }
      } else {
        this.#reconcileRestoredWindow(win, sourceWin);
        const state = this.#windowState.get(win);
        if (state) {
          state.prevSelectedTab = win.gBrowser.selectedTab;
        }
        const selected = win.gBrowser.selectedTab;
        if (selected?.hasAttribute(MIRROR_ATTR)) {
          pendingOwnership.push({ win, target: selected });
        }
      }
    }

    const topWin = lazy.BrowserWindowTracker.getTopWindow({ private: false });
    for (const { win, target } of pendingOwnership) {
      if (
        win.closed ||
        !target?.isConnected ||
        target.closing ||
        !isTabVisibleInWindow(target)
      ) {
        continue;
      }
      const syncId = target.getAttribute(SYNC_ID_ATTR);
      const ownerTab = syncId ? this.#getLiveOwner(syncId) : null;
      if (!ownerTab || !isTabVisibleInWindow(ownerTab) || win === topWin) {
        this.#ensureOwnership(win, target);
      }
    }
  }

  /**
   * Synchronously transfers live ownership into `item` (a tab, split view, or
   * tab group) before it is detached into an unsynced window.
   *
   * @param {Element} item
   */
  ensureOwnershipBeforeDetach(item) {
    if (!item || !this.isEnabled()) {
      return;
    }
    const tabs = item.splitview?.tabs ?? item.tabs ?? [item];
    for (const tab of tabs) {
      const syncId = tab?.getAttribute?.(SYNC_ID_ATTR);
      if (!syncId) {
        continue;
      }
      const ownerTab = this.#getLiveOwner(syncId);
      if (ownerTab && ownerTab !== tab) {
        this.#transferLiveTab(syncId, tab, ownerTab, {
          keepOwnerMounted: false,
        });
      } else if (!ownerTab && tab.hasAttribute(MIRROR_ATTR)) {
        this.#materializeUnownedMirror(tab.documentGlobal, tab, syncId);
      }
    }
  }

  /**
   * Returns true when `win` was a secondary synced window closing while at
   * least one synced sibling survived.
   *
   * @param {Window} win
   * @returns {boolean}
   */
  isSecondaryClosingWindow(win) {
    return Boolean(win?._windowSyncSecondaryClosing);
  }

  /**
   * Re-evaluates all open browser windows when sync prefs change.
   */
  reconcileAllWindows() {
    if (!this.isEnabled()) {
      for (const win of this.getSyncedWindows()) {
        this.#clearSnapshotsInWindow(win);
        this.#detachWindow(win);
      }
      this.#owners.clear();
      return;
    }

    const scope = this.getScope();
    // Register any eligible windows that are not yet tracked.
    for (const win of Services.wm.getEnumerator("navigator:browser")) {
      if (this.isWindowEligible(win) && !this.#windows.has(win)) {
        this.registerWindow(win);
      }
    }

    const wins = this.getSyncedWindows();
    if (wins.length < 2) {
      if (wins.length == 1) {
        this.#assignInitialIds(wins[0]);
      }
      return;
    }

    if (scope == "pinned") {
      // Unsync regular (non-pinned) mirror tabs so each window keeps its own
      // independent regular tabs while pinned items remain synced.
      this.#withSyncGuard(() => {
        for (const win of wins) {
          const toRemove = [];
          for (const tab of [...win.gBrowser.tabs]) {
            if (!isPinnedItem(tab) && tab.hasAttribute(SYNC_ID_ATTR)) {
              const syncId = tab.getAttribute(SYNC_ID_ATTR);
              if (tab.hasAttribute(MIRROR_ATTR)) {
                lazy.WindowSyncSnapshot.clear(tab);
                toRemove.push(tab);
              } else {
                tab.removeAttribute(SYNC_ID_ATTR);
                if (this.#owners.get(syncId) === tab) {
                  this.#owners.delete(syncId);
                }
              }
            }
          }
          for (const tab of toRemove) {
            if (!tab.closing && win.gBrowser.tabs.length > 1) {
              win.gBrowser.removeTab(tab, {
                animate: false,
                skipPermitUnload: true,
              });
            } else if (!tab.closing) {
              tab.removeAttribute(SYNC_ID_ATTR);
              tab.removeAttribute(MIRROR_ATTR);
            }
          }
        }
      });
    } else {
      // "all" mode: assign IDs to any non-blank unpinned tabs and mirror them
      // across all synced windows.
      for (const win of wins) {
        this.#assignInitialIds(win);
      }
      for (const sourceWin of wins) {
        for (const targetWin of wins) {
          if (targetWin !== sourceWin) {
            this.#syncMissingTabsFrom(targetWin, sourceWin);
          }
        }
      }
    }
  }

  /**
   * Returns a live canonical snapshot of synced tabs, groups, and split views
   * for cross-machine sync consumers (Milestone 2).
   *
   * @param {"all"|"pinned"} [scope]
   */
  collectCanonicalState(scope = this.getScope()) {
    const canonical = this.#pickCanonicalWindow();
    if (!canonical) {
      return { tabs: [], groups: [], splitViews: [] };
    }
    const tabs = [];
    const seenSyncIds = new Set();
    for (const tab of canonical.gBrowser.tabs) {
      if (!this.isTabInScope(tab, scope)) {
        continue;
      }
      const syncId = tab.getAttribute(SYNC_ID_ATTR);
      if (!syncId || seenSyncIds.has(syncId)) {
        continue;
      }
      seenSyncIds.add(syncId);
      const live = this.#getLiveOwner(syncId) || tab;
      tabs.push({
        syncId,
        url: getTabURL(live),
        title: live.label || "",
        pinned: Boolean(tab.pinned),
        pinnedList: tab.hasAttribute("pinned-list"),
        pinnedUrl: tab.getAttribute("pinned-url") || "",
        customLabel: tab.getAttribute("custom-label") || "",
        spaceId: tab.getAttribute("space") || "",
        userContextId: tab.userContextId || 0,
        groupId: tab.group?.id || null,
        splitSyncId: tab.splitview?.syncId || null,
      });
    }

    const groups = [];
    for (const group of canonical.gBrowser.tabGroups) {
      if (!group.tabs.some(t => seenSyncIds.has(t.getAttribute(SYNC_ID_ATTR)))) {
        continue;
      }
      groups.push({
        id: group.id,
        label: group.label || "",
        color: group.color || "blue",
        collapsed: Boolean(group.collapsed),
      });
    }

    const splitViews = [];
    for (const sv of canonical.gBrowser.splitViews) {
      if (!sv.tabs.some(t => seenSyncIds.has(t.getAttribute(SYNC_ID_ATTR)))) {
        continue;
      }
      splitViews.push({
        syncId: sv.syncId,
        layout: sv.state.layout || null,
        memberSyncIds: sv.tabs
          .map(t => t.getAttribute(SYNC_ID_ATTR))
          .filter(Boolean),
      });
    }
    return { tabs, groups, splitViews };
  }

  /**
   * Returns true once initial SessionStore startup restore has finished, no
   * restore batch is active, and a canonical synced window is ready.
   *
   * @returns {boolean}
   */
  isReadyForCrossMachineSync() {
    if (!this.#sessionRestored || this.#restoringDepth > 0) {
      return false;
    }
    const canonical = this.#pickCanonicalWindow();
    if (!canonical || lazy.SessionStore.isWindowRestoring(canonical)) {
      return false;
    }
    return true;
  }

  /**
   * Applies incoming cross-machine sync records to all open synced windows.
   *
   * @param {object[]} records
   * @returns {string[]} failed record IDs
   */
  applyRemoteBatch(records) {
    this.#ensureModelProvider();
    const wins = this.getSyncedWindows();
    const canonicalWin = this.#pickCanonicalWindow();
    const applier = {
      applySpaces: spaces => {
        Services.prefs.setStringPref(
          "browser.spaces.list",
          JSON.stringify(spaces)
        );
      },
      deleteTab: (syncId, scope) => {
        this.#withSyncGuard(() => {
          for (const win of wins) {
            const tab = this.#findTabBySyncId(win, syncId);
            if (!tab || tab.closing) {
              continue;
            }
            if (scope == "pinned" && !isPinnedItem(tab)) {
              continue;
            }
            lazy.WindowSyncSnapshot.clear(tab);
            if (this.#owners.get(syncId) === tab) {
              this.#owners.delete(syncId);
            }
            if (win.gBrowser.tabs.length <= 1) {
              const replacement = win.gBrowser.addTrustedTab("about:newtab", {
                skipAnimation: true,
              });
              if (tab.selected && replacement) {
                win.gBrowser.selectedTab = replacement;
              }
            }
            win.gBrowser.removeTab(tab, {
              animate: false,
              skipPermitUnload: true,
            });
          }
        });
      },
      deleteSplit: splitSyncId => {
        this.#withSyncGuard(() => {
          for (const win of wins) {
            const sv = this.#findSplitBySyncId(win, splitSyncId);
            if (sv && sv.isConnected) {
              sv.unsplitTabs();
            }
          }
        });
      },
      deleteGroup: groupId => {
        this.#withSyncGuard(() => {
          for (const win of wins) {
            const group = this.#findGroupById(win, groupId);
            if (group) {
              group.ungroupTabs({ isUserTriggered: false });
            }
          }
        });
      },
      upsertTab: data => {
        this.#withSyncGuard(() => {
          for (const win of wins) {
            let tab = this.#findTabBySyncId(win, data.syncId);
            const isNew = !tab;
            const prevURL = tab ? getTabURL(tab) : null;
            if (!tab) {
              tab = win.gBrowser.addTrustedTab("about:blank", {
                windowSyncMirror: true,
                pinned: Boolean(data.pinned),
                userContextId: data.userContextId || 0,
                skipAnimation: true,
                bulkOrderedOpen: true,
              });
              if (!tab) {
                continue;
              }
              tab.setAttribute(SYNC_ID_ATTR, data.syncId);
              tab.setAttribute(MIRROR_ATTR, "true");
            } else {
              if (data.pinned && !tab.pinned) {
                win.gBrowser.pinTab(tab);
              } else if (!data.pinned && tab.pinned) {
                win.gBrowser.unpinTab(tab);
              }
            }
            tab._windowSyncURL = data.url;
            if (data.title && tab.hasAttribute(MIRROR_ATTR)) {
              tab.label = data.title;
            }
            if (data.customLabel) {
              tab.setAttribute("custom-label", data.customLabel);
              win.gBrowser.applyCustomTabLabel?.(tab);
            } else {
              tab.removeAttribute("custom-label");
            }
            if (data.pinnedList) {
              tab.setAttribute("pinned-list", "true");
            } else {
              tab.removeAttribute("pinned-list");
            }
            if (data.pinnedUrl) {
              tab.setAttribute("pinned-url", data.pinnedUrl);
            } else {
              tab.removeAttribute("pinned-url");
            }
            if (data.spaceId) {
              tab.setAttribute("space", data.spaceId);
            }
            tab._windowSyncGroupId = data.groupId || null;
            if (
              win === canonicalWin &&
              tab.hasAttribute(MIRROR_ATTR) &&
              !this.#getLiveOwner(data.syncId) &&
              data.url &&
              !isBlankURI(data.url) &&
              (isNew || prevURL != data.url)
            ) {
              const attributes = { [SYNC_ID_ATTR]: data.syncId };
              if (data.spaceId) {
                attributes.space = data.spaceId;
              }
              if (data.customLabel) {
                attributes["custom-label"] = data.customLabel;
              }
              if (data.pinnedList) {
                attributes["pinned-list"] = "true";
              }
              if (data.pinnedUrl) {
                attributes["pinned-url"] = data.pinnedUrl;
              }
              try {
                lazy.SessionStore.setTabState(tab, {
                  entries: [
                    {
                      url: data.url,
                      title: data.title || "",
                      triggeringPrincipal_base64:
                        lazy.E10SUtils.serializePrincipal(
                          Services.scriptSecurityManager.getSystemPrincipal()
                        ),
                    },
                  ],
                  index: 1,
                  pinned: Boolean(data.pinned),
                  userContextId: data.userContextId || 0,
                  attributes,
                });
                if (!tab.selected) {
                  tab.setAttribute(MIRROR_ATTR, "true");
                }
                tab._windowSyncURL = data.url;
                if (data.title) {
                  tab.label = data.title;
                }
                if (data.customLabel) {
                  win.gBrowser.applyCustomTabLabel?.(tab);
                }
              } catch {}
            }
            win.gSpaces?.syncVisibility?.();
          }
        });
      },
      upsertSplit: data => {
        this.#withSyncGuard(() => {
          for (const win of wins) {
            const members = (data.memberSyncIds || [])
              .map(id => this.#findTabBySyncId(win, id))
              .filter(t => t && !t.pinned);
            if (members.length < 2) {
              continue;
            }
            let sv = this.#findSplitBySyncId(win, data.splitSyncId);
            if (!sv) {
              const detached = members.filter(t => !t.splitview);
              if (detached.length >= 2) {
                sv = win.gBrowser.addTabSplitView(detached, {
                  insertBefore: detached[0],
                  layout: data.layout || null,
                });
                if (sv) {
                  sv.syncId = data.splitSyncId;
                }
              }
            } else if (data.layout) {
              sv.applySerializedLayout(data.layout, { notify: false });
            }
          }
        });
      },
      upsertGroup: data => {
        this.#withSyncGuard(() => {
          for (const win of wins) {
            let group = this.#findGroupById(win, data.groupId);
            if (!group) {
              const items = [];
              const seenSplits = new Set();
              for (const t of win.gBrowser.tabs) {
                if (t._windowSyncGroupId != data.groupId || t.pinned || t.group) {
                  continue;
                }
                if (t.splitview) {
                  if (!seenSplits.has(t.splitview)) {
                    seenSplits.add(t.splitview);
                    items.push(t.splitview);
                  }
                } else {
                  items.push(t);
                }
              }
              if (items.length) {
                group = win.gBrowser.addTabGroup(items, {
                  id: data.groupId,
                  label: data.label || "",
                  color: data.color || "blue",
                  insertBefore: items[0],
                });
              }
            }
            if (group) {
              group.label = data.label || "";
              group.color = data.color || "blue";
              group.collapsed = Boolean(data.collapsed);
            }
          }
        });
      },
    };
    return lazy.WindowSyncModel.applyIncomingRecords(records, applier);
  }

  #ensureModelProvider() {
    if (!this.#sessionRestoreTracked) {
      this.#sessionRestoreTracked = true;
      lazy.SessionStore.promiseAllWindowsRestored.then(() => {
        this.#sessionRestored = true;
      });
    }
    if (this.#modelProviderWired) {
      return;
    }
    this.#modelProviderWired = true;
    lazy.WindowSyncModel.setProvider(
      scope => this.collectCanonicalState(scope),
      { isReady: () => this.isReadyForCrossMachineSync() }
    );
  }

  #ensurePrefObserver() {
    if (this.#prefObserverAdded) {
      return;
    }
    this.#prefObserverAdded = true;
    const observer = () => {
      this.reconcileAllWindows();
    };
    Services.prefs.addObserver(PREF_ENABLED, observer);
    Services.prefs.addObserver(PREF_SCOPE, observer);
  }

  #withSyncGuard(fn) {
    this.#syncing++;
    try {
      return fn();
    } finally {
      this.#syncing--;
    }
  }

  #notifyCanonicalChanged() {
    if (this.#canonicalNotifyTimer) {
      return;
    }
    this.#canonicalNotifyTimer = Cc["@mozilla.org/timer;1"].createInstance(
      Ci.nsITimer
    );
    this.#canonicalNotifyTimer.initWithCallback(
      () => {
        this.#canonicalNotifyTimer = null;
        Services.obs.notifyObservers(null, CANONICAL_CHANGED_TOPIC);
      },
      250,
      Ci.nsITimer.TYPE_ONE_SHOT
    );
  }

  #pickCanonicalWindow(excludeWin = null, excludeSet = null) {
    for (const win of lazy.BrowserWindowTracker.orderedWindows) {
      if (
        win !== excludeWin &&
        !excludeSet?.has(win) &&
        this.#windows.has(win) &&
        !win.closed
      ) {
        return win;
      }
    }
    for (const win of this.#windows) {
      if (win !== excludeWin && !excludeSet?.has(win) && !win.closed) {
        return win;
      }
    }
    return null;
  }

  #nextMruTimestamp() {
    this.#lastMruTimestamp = Math.max(Date.now(), this.#lastMruTimestamp + 1);
    return this.#lastMruTimestamp;
  }

  #getTabLastAccessed(tab) {
    if (!tab) {
      return 0;
    }
    if (tab._lastAccessed == Infinity) {
      return this.#nextMruTimestamp();
    }
    if (typeof tab._lastAccessed == "number" && Number.isFinite(tab._lastAccessed)) {
      return tab._lastAccessed;
    }
    return tab.lastAccessed || 0;
  }

  #setTabLastAccessed(tab, timestamp) {
    if (!tab || tab.closing) {
      return;
    }
    if (tab.selected) {
      tab._lastAccessed = Infinity;
    } else if (typeof timestamp == "number" && Number.isFinite(timestamp)) {
      tab._lastAccessed = timestamp;
    }
  }

  #refreshCtrlTabOrder(win) {
    try {
      if (win?.ctrlTab?._recentlyUsedTabs) {
        win.ctrlTab._initRecentlyUsedTabs();
      }
    } catch {}
  }

  #getLiveOwner(syncId) {
    if (!syncId) {
      return null;
    }
    const existing = this.#owners.get(syncId);
    if (
      existing?.isConnected &&
      !existing.closing &&
      !existing.documentGlobal?.closed &&
      !existing.hasAttribute(MIRROR_ATTR) &&
      existing.linkedPanel
    ) {
      return existing;
    }
    for (const win of this.#windows) {
      if (win.closed) {
        continue;
      }
      const tab = this.#findTabBySyncId(win, syncId);
      if (tab && !tab.hasAttribute(MIRROR_ATTR) && tab.linkedPanel) {
        this.#owners.set(syncId, tab);
        return tab;
      }
    }
    return null;
  }

  #findTabBySyncId(win, syncId) {
    if (!win || win.closed || !syncId) {
      return null;
    }
    for (const tab of win.gBrowser.tabs) {
      if (tab.getAttribute(SYNC_ID_ATTR) === syncId) {
        return tab;
      }
    }
    return null;
  }

  #findSplitBySyncId(win, splitSyncId) {
    if (!win || win.closed || !splitSyncId) {
      return null;
    }
    for (const sv of win.gBrowser.splitViews) {
      if (sv.syncId === splitSyncId) {
        return sv;
      }
    }
    return null;
  }

  #findGroupById(win, groupId) {
    if (!win || win.closed || !groupId) {
      return null;
    }
    for (const group of win.gBrowser.tabGroups) {
      if (group.id === groupId) {
        return group;
      }
    }
    return null;
  }

  #attachWindow(win) {
    this.#windows.add(win);

    const onTabEvent = event => this.#handleTabEvent(win, event);
    const onActivate = () => this.#onWindowActivate(win);
    const onClosing = () => this.#onWindowClosing(win);
    const onUnload = () => this.unregisterWindow(win);

    const progressListener = {
      onLocationChange: (browser, webProgress, request, location) => {
        if (!webProgress.isTopLevel) {
          return;
        }
        const tab = win.gBrowser.getTabForBrowser(browser);
        if (!tab || tab.closing || tab.hasAttribute(MIRROR_ATTR)) {
          return;
        }
        this.#onTabLocationChange(win, tab, location?.spec || "");
      },
    };

    for (const type of TAB_CONTAINER_EVENTS) {
      win.gBrowser.tabContainer.addEventListener(type, onTabEvent);
    }
    win.addEventListener("activate", onActivate);
    win.addEventListener("SSWindowClosing", onClosing);
    win.addEventListener("unload", onUnload, { once: true });
    win.gBrowser.addTabsProgressListener(progressListener);

    this.#windowState.set(win, {
      onTabEvent,
      onActivate,
      onClosing,
      onUnload,
      progressListener,
      prevSelectedTab: win.gBrowser.selectedTab,
    });
  }

  #detachWindow(win) {
    const state = this.#windowState.get(win);
    if (state) {
      for (const type of TAB_CONTAINER_EVENTS) {
        win.gBrowser?.tabContainer?.removeEventListener(type, state.onTabEvent);
      }
      win.removeEventListener("activate", state.onActivate);
      win.removeEventListener("SSWindowClosing", state.onClosing);
      win.removeEventListener("unload", state.onUnload);
      win.gBrowser?.removeTabsProgressListener(state.progressListener);
      this.#windowState.delete(win);
    }
    this.#windows.delete(win);
  }

  #assignInitialIds(win) {
    const scope = this.getScope();
    this.#withSyncGuard(() => {
      for (const tab of win.gBrowser.tabs) {
        if (!this.isTabInScope(tab, scope)) {
          continue;
        }
        let syncId = tab.getAttribute(SYNC_ID_ATTR);
        if (!syncId) {
          syncId = generateSyncId();
          tab.setAttribute(SYNC_ID_ATTR, syncId);
        }
        if (tab.linkedPanel && !tab.hasAttribute(MIRROR_ATTR)) {
          this.#owners.set(syncId, tab);
        }
      }
      for (const sv of win.gBrowser.splitViews) {
        if (!sv.syncId) {
          sv.syncId = generateSyncId();
        }
      }
    });
  }

  #populateNewWindowFrom(win, sourceWin) {
    this.#assignInitialIds(sourceWin);
    const activeSpace = sourceWin.gSpaces?.getActiveId?.();
    const initialTab = win.gBrowser.selectedTab;
    const initialArg =
      typeof win.arguments?.[0] == "string" ? win.arguments[0] : "";
    const initialTabIsBlank =
      isBlankURI(getTabURL(initialTab)) && isBlankURI(initialArg);
    const sourceSelectedSyncId =
      sourceWin.gBrowser.selectedTab?.getAttribute(SYNC_ID_ATTR) || null;
    let resumeTarget = null;

    this.#withSyncGuard(() => {
      if (initialTab && !isSpecialTab(initialTab)) {
        initialTab.removeAttribute(SYNC_ID_ATTR);
        initialTab.removeAttribute(MIRROR_ATTR);
        if (activeSpace) {
          initialTab.setAttribute("space", activeSpace);
        }
      }
      this.#syncMissingTabsFrom(win, sourceWin);

      if (initialTabIsBlank && sourceSelectedSyncId) {
        const candidate = this.#findTabBySyncId(win, sourceSelectedSyncId);
        if (candidate && !candidate.closing) {
          resumeTarget = candidate;
        }
      }

      if (resumeTarget) {
        const unit = resumeTarget.splitview?.tabs ?? [resumeTarget];
        for (const t of unit) {
          t._windowSyncSwapping = true;
        }
        try {
          if (activeSpace && win.gSpaces?.switchTo) {
            win.gSpaces.switchTo(activeSpace, { tab: resumeTarget });
          }
          if (win.gBrowser.selectedTab !== resumeTarget) {
            win.gBrowser.selectedTab = resumeTarget;
          }
          win.gSpaces?.syncVisibility?.();
          if (
            initialTab &&
            initialTab !== resumeTarget &&
            initialTab.isConnected &&
            !initialTab.closing &&
            win.gBrowser.tabs.length > 1
          ) {
            win.gBrowser.removeTab(initialTab, {
              animate: false,
              skipPermitUnload: true,
            });
          }
        } finally {
          for (const t of unit) {
            t._windowSyncSwapping = false;
          }
        }
        const state = this.#windowState.get(win);
        if (state) {
          state.prevSelectedTab = resumeTarget;
        }
      } else {
        if (activeSpace && win.gSpaces?.switchTo) {
          win.gSpaces.switchTo(activeSpace, { tab: initialTab });
        }
        win.gSpaces?.syncVisibility?.();
        if (initialTab?.isConnected && !initialTab.closing) {
          win.gBrowser.selectedTab = initialTab;
        }
      }
      this.#refreshCtrlTabOrder(win);
    });

    if (resumeTarget?.isConnected && !resumeTarget.closing) {
      this.#ensureOwnership(win, resumeTarget);
    }
  }

  #reconcileRestoredWindow(win, explicitSourceWin = null) {
    const sourceWin = explicitSourceWin || this.#pickCanonicalWindow(win);
    if (!sourceWin) {
      this.#assignInitialIds(win);
      return;
    }
    this.#assignInitialIds(sourceWin);
    this.#withSyncGuard(() => {
      // Deduplicate any tabs in `win` whose sync-id already exists in sourceWin.
      for (const tab of [...win.gBrowser.tabs]) {
        const syncId = tab.getAttribute(SYNC_ID_ATTR);
        if (!syncId) {
          continue;
        }
        const existing = this.#findTabBySyncId(sourceWin, syncId);
        if (existing) {
          // Turn this restored duplicate into a lazy mirror unless it is selected.
          if (!isTabVisibleInWindow(tab)) {
            tab._windowSyncURL = getTabURL(tab);
            tab.setAttribute(MIRROR_ATTR, "true");
            if (tab.linkedPanel) {
              win.gBrowser.demoteBrowserToLazy(tab);
            }
          } else if (tab.linkedPanel && !isTabVisibleInWindow(existing)) {
            existing._windowSyncURL = getTabURL(existing);
            existing.setAttribute(MIRROR_ATTR, "true");
            if (existing.linkedPanel) {
              sourceWin.gBrowser.demoteBrowserToLazy(existing);
            }
            this.#owners.set(syncId, tab);
          }
        } else if (tab.linkedPanel && !tab.hasAttribute(MIRROR_ATTR)) {
          this.#owners.set(syncId, tab);
        }
      }
      this.#syncMissingTabsFrom(win, sourceWin);
      this.#syncMissingTabsFrom(sourceWin, win);
      win.gSpaces?.syncVisibility?.();
    });
  }

  #syncMissingTabsFrom(targetWin, sourceWin) {
    const scope = this.getScope();
    const createdBySyncId = new Map();

    for (const srcTab of sourceWin.gBrowser.tabs) {
      if (!this.isTabInScope(srcTab, scope)) {
        continue;
      }
      let syncId = srcTab.getAttribute(SYNC_ID_ATTR);
      if (!syncId) {
        syncId = generateSyncId();
        srcTab.setAttribute(SYNC_ID_ATTR, syncId);
      }
      let dstTab = this.#findTabBySyncId(targetWin, syncId);
      if (!dstTab) {
        const insertOptions = this.#computeMirrorInsertOptions(
          sourceWin,
          srcTab,
          targetWin
        );
        dstTab = this.#createMirrorTab(targetWin, srcTab, syncId, insertOptions);
      } else {
        this.#copyTabMetadata(srcTab, dstTab);
      }
      if (dstTab) {
        this.#setTabLastAccessed(dstTab, this.#getTabLastAccessed(srcTab));
        createdBySyncId.set(syncId, dstTab);
      }
    }

    for (const srcTab of sourceWin.gBrowser.tabs) {
      const ownerSyncId = srcTab.owner?.getAttribute?.(SYNC_ID_ATTR);
      if (!ownerSyncId) {
        continue;
      }
      const dstTab = createdBySyncId.get(srcTab.getAttribute(SYNC_ID_ATTR));
      const dstOwner = this.#findTabBySyncId(targetWin, ownerSyncId);
      if (dstTab && dstOwner && dstTab !== dstOwner) {
        dstTab.owner = dstOwner;
      }
    }

    // Mirror recursive split views.
    for (const sv of sourceWin.gBrowser.splitViews) {
      if (!sv.syncId) {
        sv.syncId = generateSyncId();
      }
      if (this.#findSplitBySyncId(targetWin, sv.syncId)) {
        continue;
      }
      const memberMirrors = sv.tabs
        .map(t => this.#findTabBySyncId(targetWin, t.getAttribute(SYNC_ID_ATTR)))
        .filter(t => t && !t.pinned && !t.splitview);
      if (memberMirrors.length >= 2) {
        const newSv = targetWin.gBrowser.addTabSplitView(memberMirrors, {
          insertBefore: memberMirrors[0],
          layout: sv.state.layout || null,
        });
        if (newSv) {
          newSv.syncId = sv.syncId;
        }
      }
    }

    // Mirror tab groups.
    for (const group of sourceWin.gBrowser.tabGroups) {
      if (this.#findGroupById(targetWin, group.id)) {
        continue;
      }
      const items = [];
      const seenSplits = new Set();
      for (const t of group.tabs) {
        const mirror = this.#findTabBySyncId(
          targetWin,
          t.getAttribute(SYNC_ID_ATTR)
        );
        if (!mirror || mirror.pinned || mirror.group) {
          continue;
        }
        if (mirror.splitview) {
          if (!seenSplits.has(mirror.splitview)) {
            seenSplits.add(mirror.splitview);
            items.push(mirror.splitview);
          }
        } else {
          items.push(mirror);
        }
      }
      if (items.length) {
        const newGroup = targetWin.gBrowser.addTabGroup(items, {
          id: group.id,
          label: group.label,
          color: group.color,
          insertBefore: items[0],
        });
        if (newGroup) {
          newGroup.collapsed = group.collapsed;
        }
      }
    }

    targetWin.gSpaces?.syncVisibility?.();
    this.#refreshCtrlTabOrder(targetWin);
  }

  #createMirrorTab(targetWin, srcTab, syncId, insertOptions = {}) {
    const url = getTabURL(srcTab);
    const mirror = targetWin.gBrowser.addTrustedTab("about:blank", {
      windowSyncMirror: true,
      pinned: srcTab.pinned,
      userContextId: srcTab.userContextId || 0,
      skipAnimation: true,
      bulkOrderedOpen: true,
      ...insertOptions,
    });
    if (!mirror) {
      return null;
    }
    mirror.setAttribute(SYNC_ID_ATTR, syncId);
    mirror.setAttribute(MIRROR_ATTR, "true");
    mirror._windowSyncURL = url;
    this.#copyTabMetadata(srcTab, mirror);
    return mirror;
  }

  #copyTabMetadata(srcTab, dstTab) {
    const url = getTabURL(srcTab);
    if (url) {
      dstTab._windowSyncURL = url;
    }
    if (srcTab.label) {
      dstTab.label = srcTab.label;
    }
    if (srcTab.image) {
      dstTab.image = srcTab.image;
    } else if (dstTab.image) {
      dstTab.removeAttribute("image");
    }

    for (const attr of ["custom-label", "pinned-list", "pinned-url", "space"]) {
      if (srcTab.hasAttribute(attr)) {
        dstTab.setAttribute(attr, srcTab.getAttribute(attr));
      } else {
        dstTab.removeAttribute(attr);
      }
    }
    if (srcTab.hasAttribute("custom-label")) {
      dstTab.documentGlobal.gBrowser.applyCustomTabLabel?.(dstTab);
    }
    dstTab.toggleAttribute("muted", srcTab.hasAttribute("muted"));
    dstTab.toggleAttribute("soundplaying", srcTab.hasAttribute("soundplaying"));
    dstTab.toggleAttribute("busy", srcTab.hasAttribute("busy"));
  }

  #handleTabEvent(win, event) {
    if (this.#syncing > 0 || !this.#windows.has(win)) {
      return;
    }
    switch (event.type) {
      case "TabOpen":
        this.#onTabOpen(win, event.target);
        break;
      case "TabClose":
        this.#onTabClose(win, event.target, event.detail);
        break;
      case "TabSelect":
        this.#onTabSelect(win, event.target, event.detail?.previousTab);
        break;
      case "TabMove":
        this.#onTabMove(win, event.target);
        break;
      case "TabPinned":
        this.#onTabPinned(win, event.target);
        break;
      case "TabUnpinned":
        this.#onTabUnpinned(win, event.target);
        break;
      case "TabAttrModified":
        this.#onTabAttrModified(win, event.target, event.detail?.changed || []);
        break;
      case "TabGroupCreate":
      case "TabGroupUpdate":
      case "TabGroupCollapse":
      case "TabGroupExpand":
        this.#onTabGroupUpdated(win, event.target);
        break;
      case "TabGrouped":
        this.#onTabGrouped(win, event.target, event.detail);
        break;
      case "TabUngrouped":
        this.#onTabUngrouped(win, event.target, event.detail);
        break;
      case "TabGroupRemoved":
        this.#onTabGroupRemoved(win, event.target);
        break;
      case "SplitViewCreated":
        this.#onSplitViewCreated(win, event.target);
        break;
      case "SplitViewLayoutChanged":
        this.#onSplitViewLayoutChanged(win, event.target);
        break;
      case "SplitViewRemoved":
        this.#onSplitViewRemoved(win, event.target);
        break;
    }
  }

  #onTabOpen(win, tab) {
    if (isSpecialTab(tab) || tab.hasAttribute(MIRROR_ATTR)) {
      return;
    }
    if (!this.isTabInScope(tab)) {
      return;
    }
    this.#promoteAndMirrorTab(win, tab);
  }

  #onTabLocationChange(win, tab, spec) {
    if (this.#syncing > 0 || !this.#windows.has(win) || isSpecialTab(tab)) {
      return;
    }
    if (!spec) {
      return;
    }
    tab._windowSyncURL = spec;
    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      if (this.isTabInScope(tab)) {
        this.#promoteAndMirrorTab(win, tab);
      }
      return;
    }
    for (const otherWin of this.#windows) {
      if (otherWin === win || otherWin.closed) {
        continue;
      }
      const mirror = this.#findTabBySyncId(otherWin, syncId);
      if (mirror) {
        mirror._windowSyncURL = spec;
      }
    }
    this.#notifyCanonicalChanged();
  }

  #promoteAndMirrorTab(win, tab) {
    let syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      syncId = generateSyncId();
      this.#withSyncGuard(() => {
        tab.setAttribute(SYNC_ID_ATTR, syncId);
      });
    }
    if (tab.linkedPanel && !tab.hasAttribute(MIRROR_ATTR)) {
      this.#owners.set(syncId, tab);
    }

    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        if (this.#findTabBySyncId(otherWin, syncId)) {
          continue;
        }
        const insertOptions = this.#computeMirrorInsertOptions(
          win,
          tab,
          otherWin
        );
        const mirror = this.#createMirrorTab(
          otherWin,
          tab,
          syncId,
          insertOptions
        );
        if (mirror) {
          otherWin.gSpaces?.syncVisibility?.();
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #computeMirrorInsertOptions(sourceWin, srcTab, targetWin) {
    const srcTabs = sourceWin.gBrowser.tabs;
    const srcIdx = srcTabs.indexOf(srcTab);
    // Look forward for the next synced tab with matching pinnedness.
    for (let i = srcIdx + 1; i < srcTabs.length; i++) {
      const candidate = srcTabs[i];
      if (candidate.pinned != srcTab.pinned) {
        continue;
      }
      const sid = candidate.getAttribute(SYNC_ID_ATTR);
      const targetNeighbor = sid
        ? this.#findTabBySyncId(targetWin, sid)
        : null;
      if (targetNeighbor) {
        return { tabIndex: targetNeighbor.index };
      }
    }
    // Look backward for the previous synced tab with matching pinnedness.
    for (let i = srcIdx - 1; i >= 0; i--) {
      const candidate = srcTabs[i];
      if (candidate.pinned != srcTab.pinned) {
        continue;
      }
      const sid = candidate.getAttribute(SYNC_ID_ATTR);
      const targetNeighbor = sid
        ? this.#findTabBySyncId(targetWin, sid)
        : null;
      if (targetNeighbor) {
        return { tabIndex: targetNeighbor.index + 1 };
      }
    }
    if (srcTab.pinned) {
      return { tabIndex: targetWin.gBrowser.pinnedTabCount };
    }
    return { tabIndex: targetWin.gBrowser.pinnedTabCount };
  }

  #onTabClose(win, tab, detail) {
    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      return;
    }
    const adoptedBy = detail?.adoptedBy;
    if (adoptedBy) {
      const dstWin = adoptedBy.documentGlobal;
      if (dstWin && this.#windows.has(dstWin)) {
        // Adopted into another synced window: keep logical tab alive.
        if (this.#owners.get(syncId) === tab) {
          this.#owners.set(syncId, adoptedBy);
        }
        return;
      }
      // Adopted into an unsynced window (e.g. dragged out): detach from sync.
      adoptedBy.removeAttribute(SYNC_ID_ATTR);
      adoptedBy.removeAttribute(MIRROR_ATTR);
    }

    if (this.#owners.get(syncId) === tab) {
      this.#owners.delete(syncId);
    }

    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (!mirror || mirror.closing) {
          continue;
        }
        lazy.WindowSyncSnapshot.clear(mirror);
        const visibleCount = otherWin.gBrowser.visibleTabs.filter(
          t => !t.closing
        ).length;
        if (otherWin.gBrowser.tabs.length <= 1 || (visibleCount <= 1 && !mirror.hidden)) {
          const replacement = otherWin.gBrowser.addTrustedTab("about:newtab", {
            skipAnimation: true,
          });
          const space = otherWin.gSpaces?.getActiveId?.();
          if (space && replacement) {
            replacement.setAttribute("space", space);
          }
          if (mirror.selected && replacement) {
            otherWin.gBrowser.selectedTab = replacement;
          }
        }
        otherWin.gBrowser.removeTab(mirror, {
          animate: false,
          skipPermitUnload: true,
        });
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabSelect(win, tab, previousTab) {
    const state = this.#windowState.get(win);
    const prev = previousTab || state?.prevSelectedTab;
    if (state) {
      state.prevSelectedTab = tab;
    }

    // Demote any snapshot mirror we just switched away from so it uses no RAM.
    if (prev && prev !== tab && prev.isConnected && !prev.closing) {
      const prevUnit = prev.splitview?.tabs ?? [prev];
      const newUnit = new Set(tab?.splitview?.tabs ?? (tab ? [tab] : []));
      for (const oldTab of prevUnit) {
        if (
          !newUnit.has(oldTab) &&
          oldTab.hasAttribute(MIRROR_ATTR) &&
          lazy.WindowSyncSnapshot.hasSnapshot(oldTab)
        ) {
          lazy.WindowSyncSnapshot.clear(oldTab);
          if (oldTab.linkedPanel) {
            this.#withSyncGuard(() => {
              win.gBrowser.demoteBrowserToLazy(oldTab);
            });
          }
        }
      }
    }

    if (!tab || isSpecialTab(tab)) {
      return;
    }
    this.#syncMruSelection(win, tab, prev);
    this.#ensureOwnership(win, tab);
  }

  #syncMruSelection(win, tab, prev) {
    const prevSyncId =
      prev && prev !== tab ? prev.getAttribute?.(SYNC_ID_ATTR) : null;
    const curSyncId = tab.getAttribute?.(SYNC_ID_ATTR);
    if (!prevSyncId && !curSyncId) {
      return;
    }
    const prevTs = prevSyncId ? this.#nextMruTimestamp() : 0;
    const curTs = curSyncId ? this.#nextMruTimestamp() : 0;
    if (prevSyncId && prev.isConnected && !prev.closing && !prev.selected) {
      this.#setTabLastAccessed(prev, prevTs);
    }
    for (const otherWin of this.#windows) {
      if (otherWin === win || otherWin.closed) {
        continue;
      }
      let touched = false;
      if (prevSyncId) {
        const prevMirror = this.#findTabBySyncId(otherWin, prevSyncId);
        if (prevMirror && !prevMirror.selected) {
          this.#setTabLastAccessed(prevMirror, prevTs);
          touched = true;
        }
      }
      if (curSyncId) {
        const curMirror = this.#findTabBySyncId(otherWin, curSyncId);
        if (curMirror && !curMirror.selected) {
          this.#setTabLastAccessed(curMirror, curTs);
          touched = true;
        }
      }
      if (touched) {
        this.#refreshCtrlTabOrder(otherWin);
      }
    }
  }

  #onWindowActivate(win) {
    if (this.#syncing > 0 || !this.#windows.has(win) || win.closed) {
      return;
    }
    const tab = win.gBrowser?.selectedTab;
    if (!tab || isSpecialTab(tab)) {
      return;
    }
    const unit = tab.splitview?.tabs ?? [tab];
    if (
      unit.some(
        t =>
          t.hasAttribute(MIRROR_ATTR) || lazy.WindowSyncSnapshot.hasSnapshot(t)
      )
    ) {
      this.#ensureOwnership(win, tab);
    }
    this.#maybeTriggerRemoteSync();
  }

  #maybeTriggerRemoteSync() {
    if (!Services.prefs.getBoolPref(PREF_CROSS_MACHINE_ENGINE, false)) {
      return;
    }
    const now = Date.now();
    if (now - this.#lastRemotePullAt < REMOTE_PULL_THROTTLE_MS) {
      return;
    }
    try {
      const svc = lazy.Weave.Service;
      if (
        !svc?.status?.checkSetup ||
        svc.locked ||
        !svc.scheduler ||
        svc.scheduler.numClients < 2
      ) {
        return;
      }
      this.#lastRemotePullAt = now;
      svc
        .sync({ engines: ["windowsync"], why: "window-activate" })
        .catch(() => {});
    } catch {}
  }

  #onReclaimTab(tab) {
    const win = tab?.documentGlobal;
    if (!win || win.closed || !this.#windows.has(win)) {
      return;
    }
    if (!tab.selected) {
      win.gBrowser.selectedTab = tab;
    }
    this.#ensureOwnership(win, tab);
  }

  /**
   * Ensures `win` owns the live docShell for `tab` (and all visible panes of
   * its split view if `tab` belongs to a split).
   *
   * @param {Window} win
   * @param {MozTabbrowserTab} tab
   */
  #ensureOwnership(win, tab) {
    const unit = tab.splitview?.tabs ?? [tab];
    const asyncPairs = [];

    for (const targetTab of unit) {
      const syncId = targetTab.getAttribute(SYNC_ID_ATTR);
      if (!syncId || this.#inFlightSwaps.has(syncId)) {
        continue;
      }
      const ownerTab = this.#getLiveOwner(syncId);
      if (ownerTab === targetTab) {
        lazy.WindowSyncSnapshot.clear(targetTab);
        targetTab.removeAttribute(MIRROR_ATTR);
        if (targetTab.linkedBrowser) {
          targetTab.linkedBrowser.docShellIsActive = true;
        }
        continue;
      }

      if (ownerTab && ownerTab.documentGlobal !== win) {
        if (isTabVisibleInWindow(ownerTab)) {
          targetTab._windowSyncSwapping = true;
          this.#inFlightSwaps.add(syncId);
          asyncPairs.push({ syncId, targetTab, ownerTab });
        } else {
          this.#transferLiveTab(syncId, targetTab, ownerTab, {
            keepOwnerMounted: false,
          });
        }
        continue;
      }

      // No live owner exists yet: check if a sibling holds pending SessionStore
      // state, otherwise load the mirrored URL directly.
      if (targetTab.hasAttribute(MIRROR_ATTR)) {
        this.#materializeUnownedMirror(win, targetTab, syncId);
      }
    }

    if (asyncPairs.length) {
      this.#transferVisiblePairsAsync(win, asyncPairs);
    }
  }

  async #transferVisiblePairsAsync(win, pairs) {
    try {
      await Promise.all(
        pairs.map(({ ownerTab }) =>
          lazy.WindowSyncSnapshot.captureAndShow(ownerTab, t =>
            this.#onReclaimTab(t)
          )
        )
      );
      if (win.closed || !this.#windows.has(win)) {
        for (const { ownerTab } of pairs) {
          lazy.WindowSyncSnapshot.clear(ownerTab);
        }
        return;
      }
      for (const { syncId, targetTab, ownerTab } of pairs) {
        if (
          !targetTab.isConnected ||
          targetTab.closing ||
          !ownerTab.isConnected ||
          ownerTab.closing ||
          ownerTab.documentGlobal?.closed
        ) {
          continue;
        }
        // Only swap if targetTab is still visible in win.
        if (!isTabVisibleInWindow(targetTab)) {
          lazy.WindowSyncSnapshot.clear(ownerTab);
          continue;
        }
        this.#transferLiveTab(syncId, targetTab, ownerTab, {
          keepOwnerMounted: isTabVisibleInWindow(ownerTab),
        });
      }
    } finally {
      for (const { syncId, targetTab } of pairs) {
        this.#inFlightSwaps.delete(syncId);
        targetTab._windowSyncSwapping = false;
      }
    }
  }

  #transferLiveTab(syncId, targetTab, ownerTab, { keepOwnerMounted }) {
    const targetWin = targetTab.documentGlobal;
    const ownerWin = ownerTab.documentGlobal;
    if (!targetWin || targetWin.closed || !ownerWin || ownerWin.closed) {
      return;
    }

    const ownerURL = getTabURL(ownerTab);
    const ownerLabel = ownerTab.label;
    const ownerImage = ownerTab.image;

    this.#withSyncGuard(() => {
      targetTab._windowSyncSwapping = true;
      try {
        lazy.WindowSyncSnapshot.clear(targetTab);
        const swapped = targetWin.gBrowser.swapBrowsers(targetTab, ownerTab, {
          transferState: true,
        });
        if (!swapped) {
          // Fallback: load the URL directly if Gecko refused docShell swap.
          targetTab.removeAttribute(MIRROR_ATTR);
          if (ownerURL && !isBlankURI(ownerURL)) {
            targetWin.gBrowser.loadURI(Services.io.newURI(ownerURL), {
              triggeringPrincipal:
                Services.scriptSecurityManager.getSystemPrincipal(),
            });
          }
          this.#owners.set(syncId, targetTab);
          return;
        }

        targetTab.removeAttribute(MIRROR_ATTR);
        targetTab._windowSyncURL = ownerURL;
        if (isTabVisibleInWindow(targetTab) && targetTab.linkedBrowser) {
          targetTab.linkedBrowser.docShellIsActive = true;
        }
        this.#owners.set(syncId, targetTab);

        ownerTab.setAttribute(MIRROR_ATTR, "true");
        ownerTab._windowSyncURL = ownerURL;
        if (ownerLabel) {
          ownerTab.label = ownerLabel;
        }
        if (ownerImage) {
          ownerTab.image = ownerImage;
        }

        if (keepOwnerMounted) {
          if (ownerTab.linkedBrowser) {
            ownerTab.linkedBrowser.docShellIsActive = false;
          }
        } else {
          lazy.WindowSyncSnapshot.clear(ownerTab);
          ownerWin.gBrowser.demoteBrowserToLazy(ownerTab);
        }
      } finally {
        targetTab._windowSyncSwapping = false;
      }
    });
  }

  #materializeUnownedMirror(win, targetTab, syncId) {
    if (targetTab.hasAttribute("pending")) {
      this.#withSyncGuard(() => {
        lazy.WindowSyncSnapshot.clear(targetTab);
        targetTab.removeAttribute(MIRROR_ATTR);
        this.#owners.set(syncId, targetTab);
      });
      return;
    }

    let pendingSibling = null;
    for (const otherWin of this.#windows) {
      if (otherWin === win || otherWin.closed) {
        continue;
      }
      const candidate = this.#findTabBySyncId(otherWin, syncId);
      if (candidate && candidate.hasAttribute("pending")) {
        pendingSibling = candidate;
        break;
      }
    }

    this.#withSyncGuard(() => {
      lazy.WindowSyncSnapshot.clear(targetTab);
      targetTab.removeAttribute(MIRROR_ATTR);
      if (pendingSibling) {
        const state = lazy.SessionStore.getTabState(pendingSibling);
        pendingSibling.setAttribute(MIRROR_ATTR, "true");
        pendingSibling._windowSyncURL = getTabURL(pendingSibling);
        lazy.SessionStore.setTabState(targetTab, state);
      } else {
        const url = targetTab._windowSyncURL;
        if (url && !isBlankURI(url)) {
          win.gBrowser.getBrowserForTab(targetTab);
          try {
            targetTab.linkedBrowser.loadURI(Services.io.newURI(url), {
              triggeringPrincipal:
                Services.scriptSecurityManager.getSystemPrincipal(),
            });
          } catch {}
        }
      }
      this.#owners.set(syncId, targetTab);
    });
  }

  #onTabMove(win, tab) {
    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (!mirror || mirror.pinned != tab.pinned) {
          continue;
        }
        const { tabIndex } = this.#computeMirrorInsertOptions(
          win,
          tab,
          otherWin
        );
        const targetIndex =
          mirror.index < tabIndex ? tabIndex - 1 : tabIndex;
        const item = mirror.splitview ?? mirror;
        if (mirror.index != targetIndex) {
          otherWin.gBrowser.moveTabTo(item, { tabIndex: targetIndex });
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabPinned(win, tab) {
    if (isSpecialTab(tab)) {
      return;
    }
    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      this.#promoteAndMirrorTab(win, tab);
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (mirror && !mirror.pinned) {
          otherWin.gBrowser.pinTab(mirror);
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabUnpinned(win, tab) {
    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      return;
    }
    if (this.getScope() == "pinned" && !isPinnedItem(tab)) {
      this.#demoteTabOutOfScope(win, tab, syncId);
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (mirror && mirror.pinned) {
          otherWin.gBrowser.unpinTab(mirror);
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #demoteTabOutOfScope(win, tab, syncId) {
    this.#withSyncGuard(() => {
      tab.removeAttribute(SYNC_ID_ATTR);
      tab.removeAttribute(MIRROR_ATTR);
      if (this.#owners.get(syncId) === tab) {
        this.#owners.delete(syncId);
      }
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (!mirror || mirror.closing) {
          continue;
        }
        lazy.WindowSyncSnapshot.clear(mirror);
        if (otherWin.gBrowser.tabs.length > 1) {
          otherWin.gBrowser.removeTab(mirror, {
            animate: false,
            skipPermitUnload: true,
          });
        } else {
          mirror.removeAttribute(SYNC_ID_ATTR);
          mirror.removeAttribute(MIRROR_ATTR);
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabAttrModified(win, tab, changed) {
    if (isSpecialTab(tab)) {
      return;
    }
    const relevant = changed.filter(attr => MIRRORED_ATTRS.has(attr));
    if (!relevant.length) {
      return;
    }

    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (relevant.includes("pinned-list")) {
      if (tab.hasAttribute("pinned-list") && !syncId) {
        this.#promoteAndMirrorTab(win, tab);
        return;
      }
      if (!isPinnedItem(tab) && syncId && this.getScope() == "pinned") {
        this.#demoteTabOutOfScope(win, tab, syncId);
        return;
      }
    }

    if (!syncId) {
      return;
    }

    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (!mirror) {
          continue;
        }
        for (const attr of relevant) {
          if (attr == "label") {
            if (tab.label) {
              mirror.label = tab.label;
            }
          } else if (attr == "image") {
            if (tab.image) {
              mirror.image = tab.image;
            } else {
              mirror.removeAttribute("image");
            }
          } else if (tab.hasAttribute(attr)) {
            mirror.setAttribute(attr, tab.getAttribute(attr));
          } else {
            mirror.removeAttribute(attr);
          }
        }
        if (relevant.includes("custom-label")) {
          otherWin.gBrowser.applyCustomTabLabel?.(mirror);
        }
        if (relevant.includes("space")) {
          otherWin.gSpaces?.syncVisibility?.();
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabGroupUpdated(win, group) {
    if (!group?.id) {
      return;
    }
    const syncedMembers = group.tabs.filter(t => this.isTabInScope(t));
    if (!syncedMembers.length) {
      return;
    }
    for (const tab of syncedMembers) {
      if (!tab.hasAttribute(SYNC_ID_ATTR)) {
        this.#promoteAndMirrorTab(win, tab);
      }
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        let otherGroup = this.#findGroupById(otherWin, group.id);
        if (!otherGroup) {
          const items = syncedMembers
            .map(t =>
              this.#findTabBySyncId(otherWin, t.getAttribute(SYNC_ID_ATTR))
            )
            .filter(t => t && !t.pinned && !t.group);
          if (items.length) {
            otherGroup = otherWin.gBrowser.addTabGroup(items, {
              id: group.id,
              label: group.label,
              color: group.color,
              insertBefore: items[0],
            });
          }
        }
        if (otherGroup) {
          otherGroup.label = group.label;
          otherGroup.color = group.color;
          otherGroup.collapsed = group.collapsed;
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabGrouped(win, group, tab) {
    if (!group?.id || !tab || !this.isTabInScope(tab)) {
      return;
    }
    if (!tab.hasAttribute(SYNC_ID_ATTR)) {
      this.#promoteAndMirrorTab(win, tab);
    }
    const syncId = tab.getAttribute(SYNC_ID_ATTR);
    if (!syncId) {
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (!mirror || mirror.pinned) {
          continue;
        }
        const otherGroup = this.#findGroupById(otherWin, group.id);
        if (otherGroup) {
          if (mirror.group !== otherGroup) {
            otherGroup.addTabs([mirror.splitview ?? mirror]);
          }
        } else {
          otherWin.gBrowser.addTabGroup([mirror.splitview ?? mirror], {
            id: group.id,
            label: group.label,
            color: group.color,
            insertBefore: mirror.splitview ?? mirror,
          });
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabUngrouped(win, group, tab) {
    const syncId = tab?.getAttribute?.(SYNC_ID_ATTR);
    if (!syncId) {
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirror = this.#findTabBySyncId(otherWin, syncId);
        if (mirror?.group && mirror.group.id === group?.id) {
          otherWin.gBrowser.ungroupTab(mirror);
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onTabGroupRemoved(win, group) {
    if (!group?.id) {
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const otherGroup = this.#findGroupById(otherWin, group.id);
        if (otherGroup) {
          otherGroup.ungroupTabs({ isUserTriggered: false });
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onSplitViewCreated(win, target) {
    const sv =
      target?.localName == "tab-split-view-wrapper"
        ? target
        : win.gBrowser.splitViews.find(s => !s.syncId);
    if (!sv || !sv.tabs.some(t => this.isTabInScope(t))) {
      return;
    }
    if (!sv.syncId) {
      sv.syncId = generateSyncId();
    }
    for (const tab of sv.tabs) {
      if (!tab.hasAttribute(SYNC_ID_ATTR)) {
        this.#promoteAndMirrorTab(win, tab);
      }
    }
    this.#mirrorSplitView(win, sv);
    this.#notifyCanonicalChanged();
  }

  #onSplitViewLayoutChanged(win, sv) {
    if (!sv || sv.localName != "tab-split-view-wrapper") {
      return;
    }
    if (!sv.tabs.some(t => this.isTabInScope(t))) {
      return;
    }
    if (!sv.syncId) {
      sv.syncId = generateSyncId();
    }
    for (const tab of sv.tabs) {
      if (!tab.hasAttribute(SYNC_ID_ATTR)) {
        this.#promoteAndMirrorTab(win, tab);
      }
    }
    this.#mirrorSplitView(win, sv);
    this.#notifyCanonicalChanged();
  }

  #mirrorSplitView(win, sv) {
    const layout = sv.state.layout;
    const memberSyncIds = sv.tabs
      .map(t => t.getAttribute(SYNC_ID_ATTR))
      .filter(Boolean);
    if (memberSyncIds.length < 2) {
      return;
    }

    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const mirrors = memberSyncIds
          .map(id => this.#findTabBySyncId(otherWin, id))
          .filter(t => t && !t.pinned);
        if (mirrors.length < 2) {
          continue;
        }
        let otherSv = this.#findSplitBySyncId(otherWin, sv.syncId);
        if (!otherSv) {
          // Detach any mirror from an old split if membership changed.
          const newSv = otherWin.gBrowser.addTabSplitView(mirrors, {
            insertBefore: mirrors[0],
            layout,
          });
          if (newSv) {
            newSv.syncId = sv.syncId;
          }
          continue;
        }
        const currentIds = new Set(
          otherSv.tabs.map(t => t.getAttribute(SYNC_ID_ATTR))
        );
        const missing = mirrors.filter(
          t => !currentIds.has(t.getAttribute(SYNC_ID_ATTR))
        );
        if (missing.length) {
          otherSv.addTabs(missing);
        }
        if (layout) {
          otherSv.applySerializedLayout(layout, { notify: false });
        }
      }
    });
  }

  #onSplitViewRemoved(win, sv) {
    const splitSyncId = sv?.syncId;
    if (!splitSyncId) {
      return;
    }
    this.#withSyncGuard(() => {
      for (const otherWin of this.#windows) {
        if (otherWin === win || otherWin.closed) {
          continue;
        }
        const otherSv = this.#findSplitBySyncId(otherWin, splitSyncId);
        if (otherSv && otherSv.isConnected) {
          otherSv.unsplitTabs();
        }
      }
    });
    this.#notifyCanonicalChanged();
  }

  #onWindowClosing(win) {
    if (!this.#windows.has(win)) {
      return;
    }
    const survivor = this.#pickCanonicalWindow(win);
    this.#detachWindow(win);

    if (!survivor) {
      // Last synced window closing: keep normal SessionStore save behavior.
      for (const [syncId, owner] of this.#owners) {
        if (owner?.documentGlobal === win) {
          this.#owners.delete(syncId);
        }
      }
      return;
    }

    // At least one synced sibling survives: hand off every live docShell owned
    // by `win` before teardown so zero history, form data, or live pages are lost.
    win._windowSyncSecondaryClosing = true;
    this.#withSyncGuard(() => {
      for (const tab of [...win.gBrowser.tabs]) {
        const syncId = tab.getAttribute(SYNC_ID_ATTR);
        if (!syncId) {
          continue;
        }
        if (
          this.#owners.get(syncId) === tab ||
          (!tab.hasAttribute(MIRROR_ATTR) && tab.linkedPanel)
        ) {
          const mirror = this.#findTabBySyncId(survivor, syncId);
          if (mirror && !mirror.closing) {
            const ownerURL = getTabURL(tab);
            const ownerLabel = tab.label;
            const ownerImage = tab.image;
            lazy.WindowSyncSnapshot.clear(mirror);
            mirror._windowSyncSwapping = true;
            try {
              const swapped = survivor.gBrowser.swapBrowsers(mirror, tab, {
                transferState: true,
              });
              if (swapped) {
                mirror.removeAttribute(MIRROR_ATTR);
                mirror._windowSyncURL = ownerURL;
                if (ownerLabel) {
                  mirror.label = ownerLabel;
                }
                if (ownerImage) {
                  mirror.image = ownerImage;
                }
                if (mirror.linkedBrowser) {
                  mirror.linkedBrowser.docShellIsActive =
                    isTabVisibleInWindow(mirror);
                }
                this.#owners.set(syncId, mirror);
              }
            } finally {
              mirror._windowSyncSwapping = false;
            }
          } else {
            this.#owners.delete(syncId);
          }
        }
      }
    });
  }

  #clearSnapshotsInWindow(win) {
    if (!win || win.closed || !win.gBrowser) {
      return;
    }
    for (const tab of win.gBrowser.tabs) {
      lazy.WindowSyncSnapshot.clear(tab);
    }
  }

  #refreshCanonicalTabEntries(canonicalWinData, canonicalWin) {
    if (!canonicalWinData?.tabs?.length) {
      return;
    }
    for (let i = 0; i < canonicalWinData.tabs.length; i++) {
      const tabData = canonicalWinData.tabs[i];
      const syncId = tabData?.attributes?.[SYNC_ID_ATTR];
      if (!syncId) {
        continue;
      }
      const owner = this.#getLiveOwner(syncId);
      if (owner && owner.documentGlobal !== canonicalWin) {
        try {
          const liveState = JSON.parse(lazy.SessionStore.getTabState(owner));
          // Preserve canonical group/split membership if set locally.
          if (tabData.groupId && !liveState.groupId) {
            liveState.groupId = tabData.groupId;
          }
          if (tabData.splitViewId && !liveState.splitViewId) {
            liveState.splitViewId = tabData.splitViewId;
          }
          canonicalWinData.tabs[i] = liveState;
        } catch {}
      } else if (!owner) {
        const hasRealEntry = tabData.entries?.some(
          e => e?.url && !isBlankURI(e.url)
        );
        if (!hasRealEntry) {
          const domTab = this.#findTabBySyncId(canonicalWin, syncId);
          const url = domTab ? getTabURL(domTab) : null;
          if (url && !isBlankURI(url)) {
            canonicalWinData.tabs[i] = {
              ...tabData,
              entries: [
                {
                  url,
                  title: domTab.label || "",
                  triggeringPrincipal_base64:
                    lazy.E10SUtils.serializePrincipal(
                      Services.scriptSecurityManager.getSystemPrincipal()
                    ),
                },
              ],
              index: 1,
            };
          }
        }
      }
    }
  }
}

export const WindowSync = new _WindowSync();
