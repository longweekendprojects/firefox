/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { WindowSyncModel } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSyncModel.sys.mjs"
);

add_task(function test_projection_all_vs_pinned_scope() {
  WindowSyncModel.resetForTesting();
  const canonical = {
    spaces: [
      { id: "work", name: "Work", icon: "briefcase", color: "blue" },
    ],
    tabs: [
      {
        syncId: "t-pin-tile",
        url: "https://mail.example.com/",
        title: "Mail",
        pinned: true,
        pinnedList: false,
        pinnedUrl: "https://mail.example.com/",
        customLabel: "Inbox",
        spaceId: "work",
      },
      {
        syncId: "t-pin-list",
        url: "https://docs.example.com/",
        title: "Docs",
        pinned: false,
        pinnedList: true,
        pinnedUrl: "https://docs.example.com/",
        spaceId: "work",
      },
      {
        syncId: "t-regular",
        url: "https://news.example.com/",
        title: "News",
        pinned: false,
        pinnedList: false,
        spaceId: "work",
        groupId: "g-1",
        splitSyncId: "s-1",
      },
      {
        syncId: "t-blank",
        url: "about:newtab",
        title: "New Tab",
        pinned: false,
        pinnedList: false,
        spaceId: "work",
      },
    ],
    groups: [{ id: "g-1", label: "Reading", color: "green", collapsed: false }],
    splitViews: [
      {
        syncId: "s-1",
        layout: { version: 1, root: { axis: "row", ratio: 0.5, first: { id: 0 }, second: { id: 1 } } },
        memberSyncIds: ["t-pin-list", "t-regular"],
      },
    ],
  };

  const allRecords = WindowSyncModel.projectCanonical(canonical, "all");
  Assert.ok(allRecords.has("sp_work"), "Space projected in all mode");
  Assert.ok(allRecords.has("tab_t-pin-tile"), "Pinned tile projected in all mode");
  Assert.ok(allRecords.has("tab_t-pin-list"), "Pinned list projected in all mode");
  Assert.ok(allRecords.has("tab_t-regular"), "Regular tab projected in all mode");
  Assert.ok(!allRecords.has("tab_t-blank"), "Blank newtab skipped");
  Assert.ok(allRecords.has("grp_g-1"), "Group projected in all mode");
  Assert.ok(allRecords.has("spl_s-1"), "Split view projected in all mode");

  const pinnedRecords = WindowSyncModel.projectCanonical(canonical, "pinned");
  Assert.ok(pinnedRecords.has("sp_work"), "Space projected in pinned mode");
  Assert.ok(pinnedRecords.has("tab_t-pin-tile"), "Pinned tile projected in pinned mode");
  Assert.ok(pinnedRecords.has("tab_t-pin-list"), "Pinned list projected in pinned mode");
  Assert.ok(!pinnedRecords.has("tab_t-regular"), "Regular tab excluded in pinned mode");
  Assert.ok(!pinnedRecords.has("grp_g-1"), "Unpinned group excluded in pinned mode");
  Assert.ok(!pinnedRecords.has("spl_s-1"), "Split with <2 pinned members excluded");
});

add_task(function test_diff_upload_tombstones_and_no_echo() {
  WindowSyncModel.resetForTesting();
  Services.prefs.setStringPref("browser.windowSync.crossMachineScope", "all");

  let state = {
    spaces: [{ id: "default", name: "", icon: "circle", color: "blue" }],
    tabs: [
      {
        syncId: "tab-1",
        url: "https://a.example.com/",
        title: "A",
        pinned: false,
        pinnedList: false,
        spaceId: "default",
      },
    ],
    groups: [],
    splitViews: [],
  };
  WindowSyncModel.setProvider(() => state);

  let changed = WindowSyncModel.computeChangedIDs();
  Assert.ok("tab_tab-1" in changed, "New tab reported as changed");
  Assert.ok("sp_default" in changed, "Space reported as changed");

  WindowSyncModel.markUploaded(Object.keys(changed));
  Assert.equal(
    Object.keys(WindowSyncModel.computeChangedIDs()).length,
    0,
    "No pending changes after upload completes"
  );

  // Simulate remote machine adding tab-2 and deleting tab-1.
  const appliedUpserts = [];
  const appliedDeletes = [];
  const remoteBatch = [
    { id: "tab_tab-1", deleted: true },
    {
      id: "tab_tab-2",
      cleartext: {
        id: "tab_tab-2",
        kind: "tab",
        syncId: "tab-2",
        url: "https://b.example.com/",
        title: "B",
        pinned: false,
        pinnedList: false,
        pinnedUrl: "",
        customLabel: "",
        spaceId: "default",
        container: null,
        groupId: null,
        splitSyncId: null,
        order: 1000,
      },
    },
  ];
  const failed = WindowSyncModel.applyIncomingRecords(remoteBatch, {
    applySpaces() {},
    upsertTab(data) {
      appliedUpserts.push(data);
      state.tabs.push(data);
    },
    deleteTab(syncId) {
      appliedDeletes.push(syncId);
      state.tabs = state.tabs.filter(t => t.syncId != syncId);
    },
  });
  Assert.deepEqual(failed, [], "Incoming batch applied cleanly");
  Assert.deepEqual(appliedDeletes, ["tab-1"], "Remote deletion applied");
  Assert.equal(appliedUpserts.length, 1, "Remote tab upserted");
  Assert.equal(appliedUpserts[0].syncId, "tab-2", "Upserted tab syncId matches");

  // Applying remote records must not echo them back as outgoing changes.
  Assert.equal(
    Object.keys(WindowSyncModel.computeChangedIDs()).length,
    0,
    "Applied remote state does not trigger echo upload"
  );

  // Removing tab-2 locally produces a tombstone change ID.
  state.tabs = [];
  WindowSyncModel.invalidate();
  const afterDelete = WindowSyncModel.computeChangedIDs();
  Assert.ok("tab_tab-2" in afterDelete, "Local delete queued for tombstone upload");
  Assert.equal(
    WindowSyncModel.projectRecord("tab_tab-2"),
    null,
    "Deleted item projects as null for tombstone creation"
  );

  // In pinned mode, incoming unpinned remote tabs are ignored.
  Services.prefs.setStringPref("browser.windowSync.crossMachineScope", "pinned");
  const pinnedUpserts = [];
  WindowSyncModel.applyIncomingRecords(
    [
      {
        id: "tab_remote-unpinned",
        cleartext: {
          id: "tab_remote-unpinned",
          kind: "tab",
          syncId: "remote-unpinned",
          url: "https://ignore.example.com/",
          title: "Ignore",
          pinned: false,
          pinnedList: false,
          spaceId: "default",
          order: 1000,
        },
      },
      {
        id: "tab_remote-pinned",
        cleartext: {
          id: "tab_remote-pinned",
          kind: "tab",
          syncId: "remote-pinned",
          url: "https://keep.example.com/",
          title: "Keep",
          pinned: true,
          pinnedList: false,
          spaceId: "default",
          order: 2000,
        },
      },
    ],
    {
      upsertTab(data) {
        pinnedUpserts.push(data.syncId);
      },
    }
  );
  Assert.deepEqual(
    pinnedUpserts,
    ["remote-pinned"],
    "Pinned cross-machine mode ignores incoming regular tabs"
  );

  WindowSyncModel.setProvider(null);
  Services.prefs.clearUserPref("browser.windowSync.crossMachineScope");
  Services.prefs.clearUserPref("browser.windowSync.lastUploadedHashes");
});

add_task(function test_incoming_spaces_preserve_synced_order_and_emoji() {
  WindowSyncModel.resetForTesting();
  Services.prefs.setStringPref("browser.windowSync.crossMachineScope", "all");

  // 1. Initial merge: local [Personal, test] + remote [Aviary (1000), Personal (2000)]
  //    must converge to [Aviary, Personal, test], not [Personal, test, Aviary].
  let localSpaces = [
    { id: "default", name: "Personal", icon: "circle", color: "pink" },
    { id: "test-id", name: "test", icon: "fingerprint", color: "gray" },
  ];
  Services.prefs.setStringPref("browser.spaces.list", JSON.stringify(localSpaces));
  WindowSyncModel.setProvider(() => ({
    spaces: localSpaces,
    tabs: [],
    groups: [],
    splitViews: [],
  }));

  const applySpaces = merged => {
    localSpaces = merged;
    Services.prefs.setStringPref("browser.spaces.list", JSON.stringify(merged));
  };

  let failed = WindowSyncModel.applyIncomingRecords(
    [
      {
        id: "sp_default",
        cleartext: {
          id: "sp_default",
          kind: "space",
          spaceId: "default",
          name: "Personal",
          icon: "fingerprint",
          color: "purple",
          order: 2000,
          container: null,
        },
      },
      {
        id: "sp_aviary-id",
        cleartext: {
          id: "sp_aviary-id",
          kind: "space",
          spaceId: "aviary-id",
          name: "Aviary",
          icon: "briefcase",
          color: "blue",
          emoji: "\u{1F426}",
          order: 1000,
          container: null,
        },
      },
    ],
    { applySpaces }
  );
  Assert.deepEqual(failed, [], "Initial space merge succeeded");
  Assert.deepEqual(
    localSpaces.map(s => s.id),
    ["aviary-id", "default", "test-id"],
    "Merged spaces follow remote order with local-only space placed after"
  );
  Assert.equal(localSpaces[0].emoji, "\u{1F426}", "Space emoji preserved on apply");

  const projectedAfterMerge = WindowSyncModel.projectRecord("sp_aviary-id");
  Assert.equal(
    projectedAfterMerge.emoji,
    "\u{1F426}",
    "Space emoji preserved on projection"
  );

  // Only the local-only test space should be pending upload; Aviary and Personal
  // must not echo back.
  const changedAfterMerge = WindowSyncModel.computeChangedIDs();
  Assert.deepEqual(
    Object.keys(changedAfterMerge),
    ["sp_test-id"],
    "Only local-only space queued for upload after ordered merge"
  );

  // 2. Partial reorder: remote swaps Personal (2000) and test (3000).
  WindowSyncModel.markUploaded(["sp_test-id"]);
  failed = WindowSyncModel.applyIncomingRecords(
    [
      {
        id: "sp_test-id",
        cleartext: {
          id: "sp_test-id",
          kind: "space",
          spaceId: "test-id",
          name: "test",
          icon: "fingerprint",
          color: "gray",
          order: 2000,
          container: null,
        },
      },
      {
        id: "sp_default",
        cleartext: {
          id: "sp_default",
          kind: "space",
          spaceId: "default",
          name: "Personal",
          icon: "fingerprint",
          color: "purple",
          order: 3000,
          container: null,
        },
      },
    ],
    { applySpaces }
  );
  Assert.deepEqual(failed, [], "Partial space reorder succeeded");
  Assert.deepEqual(
    localSpaces.map(s => s.id),
    ["aviary-id", "test-id", "default"],
    "Partial reorder preserves untouched first space and reorders remaining"
  );

  // 3. Remote delete of test-id + full reorder back to [default, aviary-id].
  failed = WindowSyncModel.applyIncomingRecords(
    [
      { id: "sp_test-id", deleted: true },
      {
        id: "sp_default",
        cleartext: {
          id: "sp_default",
          kind: "space",
          spaceId: "default",
          name: "Personal",
          icon: "fingerprint",
          color: "purple",
          order: 1000,
          container: null,
        },
      },
      {
        id: "sp_aviary-id",
        cleartext: {
          id: "sp_aviary-id",
          kind: "space",
          spaceId: "aviary-id",
          name: "Aviary",
          icon: "briefcase",
          color: "blue",
          emoji: "\u{1F426}",
          order: 2000,
          container: null,
        },
      },
    ],
    { applySpaces }
  );
  Assert.deepEqual(failed, [], "Space deletion and reorder succeeded");
  Assert.deepEqual(
    localSpaces.map(s => s.id),
    ["default", "aviary-id"],
    "Deleted space removed and remaining spaces ordered per remote"
  );

  WindowSyncModel.setProvider(null);
  Services.prefs.clearUserPref("browser.spaces.list");
  Services.prefs.clearUserPref("browser.windowSync.crossMachineScope");
  Services.prefs.clearUserPref("browser.windowSync.lastUploadedHashes");
});
