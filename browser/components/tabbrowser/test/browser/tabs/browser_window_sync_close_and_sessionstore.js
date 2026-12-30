/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { WindowSync } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs"
);

const PAGE_A = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?s1";
const PAGE_B = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?s2";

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
