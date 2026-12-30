/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  Store,
  SyncEngine,
  Tracker,
} from "resource://services-sync/engines.sys.mjs";
import { CryptoWrapper } from "resource://services-sync/record.sys.mjs";
import { SCORE_INCREMENT_XLARGE } from "resource://services-sync/constants.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  WindowSync: "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs",
  WindowSyncModel:
    "moz-src:///browser/components/tabbrowser/WindowSyncModel.sys.mjs",
});

const CANONICAL_CHANGED_TOPIC = "window-sync-canonical-changed";
const SPACES_LIST_PREF = "browser.spaces.list";
const CROSS_MACHINE_SCOPE_PREF = "browser.windowSync.crossMachineScope";

export function WindowSyncRecord(collection, id) {
  CryptoWrapper.call(this, collection, id);
}

WindowSyncRecord.prototype = {
  _logName: "Sync.Record.WindowSync",
};
Object.setPrototypeOf(WindowSyncRecord.prototype, CryptoWrapper.prototype);

export function WindowSyncStore(name, engine) {
  Store.call(this, name, engine);
}

WindowSyncStore.prototype = {
  async getAllIDs() {
    return lazy.WindowSyncModel.getAllRecordIds();
  },

  async itemExists(id) {
    return lazy.WindowSyncModel.itemExists(id);
  },

  async createRecord(id, collection) {
    const record = new WindowSyncRecord(collection, id);
    const projected = lazy.WindowSyncModel.projectRecord(id);
    if (!projected) {
      record.deleted = true;
      return record;
    }
    record.cleartext = projected;
    return record;
  },

  async applyIncomingBatch(records, countTelemetry) {
    const failed = lazy.WindowSync.applyRemoteBatch(records);
    for (const id of failed) {
      countTelemetry?.addIncomingFailedReason(`failed to apply ${id}`);
    }
    return failed;
  },

  async wipe() {
    // Never delete open tabs or spaces on an engine wipe.
  },

  async changeItemID() {},
};
Object.setPrototypeOf(WindowSyncStore.prototype, Store.prototype);

export function WindowSyncTracker(name, engine) {
  Tracker.call(this, name, engine);
}

WindowSyncTracker.prototype = {
  onStart() {
    Services.obs.addObserver(this, CANONICAL_CHANGED_TOPIC);
    Services.prefs.addObserver(SPACES_LIST_PREF, this);
    Services.prefs.addObserver(CROSS_MACHINE_SCOPE_PREF, this);
  },

  onStop() {
    Services.obs.removeObserver(this, CANONICAL_CHANGED_TOPIC);
    Services.prefs.removeObserver(SPACES_LIST_PREF, this);
    Services.prefs.removeObserver(CROSS_MACHINE_SCOPE_PREF, this);
  },

  observe() {
    if (this.ignoreAll) {
      return;
    }
    lazy.WindowSyncModel.invalidate();
    try {
      if (lazy.WindowSyncModel.hasPendingChanges()) {
        this.score += SCORE_INCREMENT_XLARGE;
      }
    } catch (ex) {
      this._log.warn("WindowSyncTracker change check failed", ex);
    }
  },
};
Object.setPrototypeOf(WindowSyncTracker.prototype, Tracker.prototype);

export function WindowSyncEngine(service) {
  SyncEngine.call(this, "WindowSync", service);
}

WindowSyncEngine.prototype = {
  _storeObj: WindowSyncStore,
  _trackerObj: WindowSyncTracker,
  _recordObj: WindowSyncRecord,
  version: 1,
  syncPriority: 8,
  allowSkippedRecord: true,

  shouldSkipSync() {
    return !lazy.WindowSyncModel.isReady();
  },

  async getChangedIDs() {
    if (!lazy.WindowSyncModel.isReady()) {
      return {};
    }
    lazy.WindowSyncModel.invalidate();
    return lazy.WindowSyncModel.computeChangedIDs();
  },

  async _reconcile(item) {
    // Always apply incoming remote state and remove the ID from outgoing
    // modifications in this sync cycle so we never overwrite a remote update
    // with stale pre-apply projections.
    this._modified.delete(item.id);
    return true;
  },

  async trackRemainingChanges() {},

  async _onRecordsWritten(succeeded) {
    lazy.WindowSyncModel.markUploaded(succeeded);
  },
};
Object.setPrototypeOf(WindowSyncEngine.prototype, SyncEngine.prototype);
