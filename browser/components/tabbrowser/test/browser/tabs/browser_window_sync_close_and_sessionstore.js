/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { WindowSync } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs"
);

const PAGE_A = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?s1";
const PAGE_B = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?s2";
const PAGE_C = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?s3";
const PAGE_D = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?s4";

async function setBrowserStateAndWait(state) {
  const restored = TestUtils.topicObserved("sessionstore-browser-state-restored");
  SessionStore.setBrowserState(
    typeof state == "string" ? state : JSON.stringify(state)
  );
  await restored;
}

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["browser.windowSync.enabled", true],
      ["browser.windowSync.scope", "all"],
    ],
  });
  registerCleanupFunction(() => {
    WindowSync.reconcileAllWindows();
  });
});

add_task(async function test_closing_window_hands_off_live_pages_and_deduplicates_session() {
  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const win2 = await BrowserTestUtils.openNewBrowserWindow();

  // Open a live page inside win2 so win2 is the live owner of tabB.
  const tabBInWin2 = await BrowserTestUtils.openNewForegroundTab(
    win2.gBrowser,
    PAGE_B
  );
  await SpecialPowers.spawn(tabBInWin2.linkedBrowser, [], () => {
    content.wrappedJSObject.__handoffMarker = "from-win2";
  });

  const syncIdA = tabA.getAttribute("sync-id");
  const syncIdB = tabBInWin2.getAttribute("sync-id");
  await TestUtils.waitForCondition(
    () => gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdB),
    "tabB mirrored into win1"
  );

  // Verify SessionStore.getCurrentState deduplicates synced tabs across windows.
  const state = SessionStore.getCurrentState(true);
  const syncedWindowEntries = state.windows.filter(
    w => !w.isPrivate && !w.isPopup
  );
  Assert.equal(
    syncedWindowEntries.length,
    2,
    "Both synced windows recorded in session state"
  );
  const allSavedSyncIds = syncedWindowEntries.flatMap(w =>
    (w.tabs || [])
      .map(t => t.attributes?.["sync-id"])
      .filter(Boolean)
  );
  Assert.equal(
    allSavedSyncIds.filter(id => id == syncIdA).length,
    1,
    "syncIdA saved exactly once across both windows"
  );
  Assert.equal(
    allSavedSyncIds.filter(id => id == syncIdB).length,
    1,
    "syncIdB saved exactly once across both windows"
  );
  Assert.ok(
    syncedWindowEntries.some(w => Boolean(w.syncedView)),
    "Secondary synced window saved lightweight syncedView"
  );

  // Closing win2 must hand off tabB's live docShell to win1 without reload
  // and must not add a duplicate closed window entry.
  const closedCountBefore = SessionStore.getClosedWindowCount();
  await BrowserTestUtils.closeWindow(win2);

  const tabBInWin1 = gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdB
  );
  Assert.ok(tabBInWin1, "tabB survived in win1 after win2 closed");
  Assert.ok(
    !tabBInWin1.hasAttribute("window-sync-mirror") && tabBInWin1.linkedPanel,
    "win1 took live ownership of tabB on win2 close"
  );

  const marker = await SpecialPowers.spawn(
    tabBInWin1.linkedBrowser,
    [],
    () => content.wrappedJSObject.__handoffMarker
  );
  Assert.equal(
    marker,
    "from-win2",
    "Live DOM state from closing window survived handoff without reload"
  );
  Assert.equal(
    SessionStore.getClosedWindowCount(),
    closedCountBefore,
    "Secondary synced window close did not pollute closed windows list"
  );

  BrowserTestUtils.removeTab(tabA);
  BrowserTestUtils.removeTab(tabBInWin1);
});

add_task(async function test_multi_window_session_restore_no_duplicates() {
  await SpecialPowers.pushPrefEnv({
    set: [
      [
        "browser.spaces.list",
        JSON.stringify([
          { id: "space-1", name: "Work", icon: "briefcase", color: "blue" },
          { id: "default", name: "Personal", icon: "circle", color: "purple" },
        ]),
      ],
      ["browser.spaces.active", "space-1"],
      ["browser.tabs.insertAtStart", true],
      ["browser.tabs.splitview.hasUsed", true],
    ],
  });

  const backupState = SessionStore.getBrowserState();
  const makeCanonicalWinData = () => ({
    zIndex: 2,
    selected: 5,
    tabs: [
      {
        entries: [{ url: PAGE_A, title: "Pin 1" }],
        index: 1,
        pinned: true,
        attributes: { space: "space-1", "sync-id": "sync-pin-1" },
      },
      {
        entries: [{ url: PAGE_B, title: "Pin 2" }],
        index: 1,
        pinned: true,
        attributes: { space: "default", "sync-id": "sync-pin-2" },
      },
      {
        entries: [{ url: PAGE_C, title: "Pin 3" }],
        index: 1,
        pinned: true,
        attributes: { "sync-id": "sync-pin-3" },
      },
      {
        entries: [{ url: PAGE_A, title: "Pinned List 1" }],
        index: 1,
        attributes: {
          space: "space-1",
          "pinned-list": "true",
          "pinned-url": PAGE_A,
          "sync-id": "sync-pl-1",
        },
      },
      {
        entries: [{ url: PAGE_B, title: "Regular 1" }],
        index: 1,
        attributes: { space: "space-1", "sync-id": "sync-reg-1" },
      },
      {
        entries: [{ url: PAGE_C, title: "Split 1" }],
        index: 1,
        splitViewId: 10,
        attributes: { space: "space-1", "sync-id": "sync-sp-1" },
      },
      {
        entries: [{ url: PAGE_D, title: "Split 2" }],
        index: 1,
        splitViewId: 10,
        attributes: { space: "space-1", "sync-id": "sync-sp-2" },
      },
    ],
    splitViews: [{ id: 10, numberOfTabs: 2, syncId: "sync-sv-10" }],
  });

  try {
    const restoreState = {
      windows: [
        makeCanonicalWinData(),
        {
          zIndex: 1,
          selected: 1,
          tabs: [
            {
              entries: [{ url: "about:newtab" }],
              index: 1,
              attributes: { space: "space-1" },
            },
          ],
          syncedView: {
            activeSpace: "space-1",
            selectedSyncId: "sync-reg-1",
            scope: "all",
          },
        },
      ],
    };

    await setBrowserStateAndWait(restoreState);

    const wins = BrowserWindowTracker.orderedWindows.filter(
      w => !w.closed && WindowSync.isSyncedWindow(w)
    );
    Assert.equal(wins.length, 2, "Two synced windows restored");

    for (const [idx, win] of wins.entries()) {
      const pinned = win.gBrowser.tabs.filter(t => t.pinned);
      const unpinned = win.gBrowser.tabs.filter(t => !t.pinned);
      info(
        `Window ${idx}: total=${win.gBrowser.tabs.length}, pinned=${pinned.length}, unpinned=${unpinned.length}, syncIds=${win.gBrowser.tabs.map(t => `${t.pinned ? "P:" : ""}${t.getAttribute("sync-id") || "NONE"}(${t.label})`).join(", ")}`
      );
      Assert.equal(
        pinned.length,
        3,
        `Window ${idx} has exactly 3 pinned tabs (no duplicates)`
      );
      Assert.equal(
        unpinned.length,
        4,
        `Window ${idx} has exactly 4 unpinned tabs (no duplicates or leftover placeholder)`
      );
      Assert.equal(
        win.gBrowser.splitViews.length,
        1,
        `Window ${idx} has exactly 1 split view`
      );
    }

    // Close the secondary window before restoring legacy overlap state.
    for (const w of wins) {
      if (w !== window) {
        await BrowserTestUtils.closeWindow(w);
      }
    }

    // Legacy / crash-recovered 2-window restore where secondary window has
    // overlapping tabs (no syncedView) and lower zIndex (restores first).
    const legacyState = {
      windows: [
        makeCanonicalWinData(),
        {
          zIndex: 1,
          selected: 1,
          tabs: [
            {
              entries: [{ url: PAGE_B, title: "Regular 1" }],
              index: 1,
              attributes: { space: "space-1", "sync-id": "sync-reg-1" },
            },
          ],
        },
      ],
    };

    await setBrowserStateAndWait(legacyState);
    const legacyWins = BrowserWindowTracker.orderedWindows.filter(
      w => !w.closed && WindowSync.isSyncedWindow(w)
    );
    Assert.equal(legacyWins.length, 2, "Two synced windows restored (legacy)");
    for (const [idx, win] of legacyWins.entries()) {
      const pinned = win.gBrowser.tabs.filter(t => t.pinned);
      const unpinned = win.gBrowser.tabs.filter(t => !t.pinned);
      Assert.equal(
        pinned.length,
        3,
        `Legacy window ${idx} has exactly 3 pinned tabs`
      );
      Assert.equal(
        unpinned.length,
        4,
        `Legacy window ${idx} has exactly 4 unpinned tabs`
      );
      Assert.equal(
        win.gBrowser.splitViews.length,
        1,
        `Legacy window ${idx} has exactly 1 split view`
      );
    }

    // Undo-closing a pinned tab with two synced windows open must not create
    // blank duplicate pinned tabs and must mirror the reopened tab cleanly.
    const primaryWin = window;
    const secondaryWin = legacyWins.find(w => w !== window);
    const pinToClose = primaryWin.gBrowser.tabs.find(
      t => t.getAttribute("sync-id") == "sync-pin-1"
    );
    Assert.ok(pinToClose?.pinned, "Found pinned tab to close");
    BrowserTestUtils.removeTab(pinToClose);
    await TestUtils.waitForCondition(
      () => secondaryWin.gBrowser.tabs.filter(t => t.pinned).length == 2,
      "Closing pinned tab removed mirror in secondary window"
    );

    SessionStore.undoCloseTab(primaryWin, 0);
    await TestUtils.waitForCondition(
      () => secondaryWin.gBrowser.tabs.filter(t => t.pinned).length == 3,
      "Undo-closed pinned tab mirrored back into secondary window"
    );
    Assert.equal(
      primaryWin.gBrowser.tabs.filter(t => t.pinned).length,
      3,
      "Primary window has exactly 3 pinned tabs after undoCloseTab"
    );
    Assert.equal(
      secondaryWin.gBrowser.tabs.filter(t => t.pinned).length,
      3,
      "Secondary window has exactly 3 pinned tabs after undoCloseTab"
    );

    for (const w of legacyWins) {
      if (w !== window) {
        await BrowserTestUtils.closeWindow(w);
      }
    }
  } finally {
    await setBrowserStateAndWait(backupState);
    await SpecialPowers.popPrefEnv();
  }
});

add_task(async function test_remote_mirror_tabs_survive_session_restore() {
  const { WindowSyncModel } = ChromeUtils.importESModule(
    "moz-src:///browser/components/tabbrowser/WindowSyncModel.sys.mjs"
  );
  const backupState = SessionStore.getBrowserState();
  WindowSyncModel.resetForTesting();
  await SpecialPowers.pushPrefEnv({
    set: [["browser.windowSync.crossMachineScope", "all"]],
  });

  try {
    const failed = WindowSync.applyRemoteBatch([
      {
        id: "tab_remote-persist-1",
        cleartext: {
          id: "tab_remote-persist-1",
          kind: "tab",
          syncId: "remote-persist-1",
          url: PAGE_A,
          title: "Remote Persist",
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
    ]);
    Assert.deepEqual(failed, [], "Remote mirror tab applied cleanly");

    const saved = JSON.parse(SessionStore.getBrowserState());
    const savedTab = saved.windows
      .flatMap(w => w.tabs || [])
      .find(t => t.attributes?.["sync-id"] == "remote-persist-1");
    Assert.ok(savedTab, "Remote mirror tab persisted in SessionStore state");
    Assert.equal(
      savedTab.entries?.[0]?.url,
      PAGE_A,
      "Persisted remote mirror tab keeps its real URL instead of about:blank"
    );

    // Simulate a full browser restart by restoring the saved session state.
    await setBrowserStateAndWait(saved);
    const restoredTab = gBrowser.tabs.find(
      t => t.getAttribute("sync-id") == "remote-persist-1"
    );
    Assert.ok(restoredTab, "Remote mirror tab restored after restart");

    WindowSyncModel.invalidate();
    Assert.equal(
      WindowSyncModel.projectRecord("tab_remote-persist-1")?.url,
      PAGE_A,
      "Restored remote mirror tab still projects with its real URL"
    );
    const changed = WindowSyncModel.computeChangedIDs();
    Assert.ok(
      WindowSyncModel.projectRecord("tab_remote-persist-1") !== null,
      "Restored remote mirror tab never projects as a deletion tombstone"
    );
    Assert.ok(
      !("tab_remote-persist-1" in changed) ||
        WindowSyncModel.projectRecord("tab_remote-persist-1")?.url == PAGE_A,
      "Restored remote mirror tab does not queue a tombstone deletion"
    );
  } finally {
    await setBrowserStateAndWait(backupState);
    Services.prefs.clearUserPref("browser.windowSync.lastUploadedHashes");
    await SpecialPowers.popPrefEnv();
  }
});
