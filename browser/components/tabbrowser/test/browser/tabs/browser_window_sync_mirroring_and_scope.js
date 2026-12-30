/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { WindowSync } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs"
);

const PAGE_A = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?m1";
const PAGE_B = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?m2";
const PAGE_C = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?m3";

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

add_task(async function test_cmd_n_resumes_window_preserves_order_and_mru_stack() {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["browser.tabs.insertAtStart", true],
      ["browser.tabs.selectMRUOnClose", true],
    ],
  });

  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const tabB = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_B);
  const tabC = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_C);

  // Visit order: tabB -> tabA -> tabC, so MRU stack is [tabC, tabA, tabB].
  tabB._lastAccessed = 1000;
  tabA._lastAccessed = 2000;
  gBrowser.selectedTab = tabC;

  const expectedOrder = gBrowser.tabs
    .map(t => t.getAttribute("sync-id"))
    .filter(Boolean);
  Assert.equal(expectedOrder.length, 3, "All three tabs have sync-ids");

  const win2Promise = BrowserTestUtils.waitForNewWindow();
  document.getElementById("cmd_newNavigator").doCommand();
  const win2 = await win2Promise;

  const syncIdA = tabA.getAttribute("sync-id");
  const syncIdB = tabB.getAttribute("sync-id");
  const syncIdC = tabC.getAttribute("sync-id");

  Assert.ok(
    WindowSync.isSyncedWindow(win2),
    "Cmd+N opens a synced window"
  );
  await TestUtils.waitForCondition(
    () =>
      win2.gBrowser.tabs.filter(t => t.hasAttribute("sync-id")).length == 3,
    "All existing tabs mirrored into new synced window"
  );

  // Verify sidebar order is identical to win1 (never reversed by insertAtStart).
  const win2Order = win2.gBrowser.tabs
    .map(t => t.getAttribute("sync-id"))
    .filter(Boolean);
  Assert.deepEqual(
    win2Order,
    expectedOrder,
    "New synced window preserves exact sidebar tab order with insertAtStart enabled"
  );

  // Moving a tab in win1 keeps exact order in win2 (both down and up).
  const firstTab = gBrowser.tabs[0];
  gBrowser.moveTabTo(firstTab, { tabIndex: 1 });
  Assert.deepEqual(
    win2.gBrowser.tabs.map(t => t.getAttribute("sync-id")).filter(Boolean),
    gBrowser.tabs.map(t => t.getAttribute("sync-id")).filter(Boolean),
    "Moving a tab down mirrors exact order to sibling synced window"
  );
  gBrowser.moveTabTo(firstTab, { tabIndex: 0 });
  Assert.deepEqual(
    win2.gBrowser.tabs.map(t => t.getAttribute("sync-id")).filter(Boolean),
    gBrowser.tabs.map(t => t.getAttribute("sync-id")).filter(Boolean),
    "Moving a tab up mirrors exact order to sibling synced window"
  );

  // Verify Cmd+N resumes win1's active tab without leaving a stray blank tab.
  Assert.equal(
    win2.gBrowser.selectedTab.getAttribute("sync-id"),
    syncIdC,
    "New synced window resumes the previous window's active tab"
  );
  Assert.equal(
    win2.gBrowser.tabs.length,
    3,
    "No extra blank New Tab left behind when resuming synced tabs"
  );

  // Verify MRU lastAccessed stack matches win1.
  const mirrorA = win2.gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdA
  );
  const mirrorB = win2.gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdB
  );
  const mirrorC = win2.gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdC
  );
  Assert.greater(
    mirrorA.lastAccessed,
    mirrorB.lastAccessed,
    "New synced window inherits lastAccessed MRU ordering from previous window"
  );

  await TestUtils.waitForCondition(
    () => !mirrorC.hasAttribute("window-sync-mirror") && mirrorC.linkedPanel,
    "New synced window claimed live ownership of resumed active tab"
  );

  // Closing the active tab in win2 should jump to mirrorA (next in MRU stack).
  BrowserTestUtils.removeTab(mirrorC);
  Assert.equal(
    win2.gBrowser.selectedTab,
    mirrorA,
    "Closing active tab in new synced window selects previous MRU tab"
  );
  Assert.ok(
    !gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdC),
    "Closed tab removed from win1"
  );

  // Opening a fresh local New Tab inside win2 stays local until navigated.
  const freshTab = win2.gBrowser.addTrustedTab("about:newtab", {
    skipAnimation: true,
  });
  win2.gBrowser.selectedTab = freshTab;
  Assert.ok(
    !freshTab.hasAttribute("sync-id"),
    "Fresh New Tab stays local without polluting sibling windows"
  );
  const win1CountBefore = gBrowser.tabs.length;

  BrowserTestUtils.startLoadingURIString(freshTab.linkedBrowser, PAGE_C);
  await BrowserTestUtils.browserLoaded(freshTab.linkedBrowser, false, PAGE_C);

  await TestUtils.waitForCondition(
    () => freshTab.hasAttribute("sync-id"),
    "Navigated New Tab promoted to synced tab"
  );
  const syncIdNew = freshTab.getAttribute("sync-id");
  await TestUtils.waitForCondition(
    () => gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdNew),
    "Promoted tab mirrored back to win1"
  );
  Assert.equal(
    gBrowser.tabs.length,
    win1CountBefore + 1,
    "win1 gained exactly one mirrored tab"
  );

  // Rename and pin mutations mirror across windows.
  const mirrorNewInWin1 = gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdNew
  );
  freshTab.setAttribute("custom-label", "My Custom Name");
  win2.gBrowser._tabAttrModified(freshTab, ["custom-label"]);
  Assert.equal(
    mirrorNewInWin1.getAttribute("custom-label"),
    "My Custom Name",
    "Custom tab label mirrored"
  );

  win2.gBrowser.pinTab(freshTab);
  Assert.ok(mirrorNewInWin1.pinned, "Pin state mirrored to win1");

  BrowserTestUtils.removeTab(freshTab);
  Assert.ok(
    !gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdNew),
    "Closed tab removed from win1"
  );

  await BrowserTestUtils.closeWindow(win2);
  BrowserTestUtils.removeTab(tabA);
  BrowserTestUtils.removeTab(tabB);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_pinned_only_scope_isolates_regular_tabs() {
  await SpecialPowers.pushPrefEnv({
    set: [["browser.windowSync.scope", "pinned"]],
  });

  const pinnedTile = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    PAGE_A
  );
  gBrowser.pinTab(pinnedTile);

  const pinnedListTab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    PAGE_B
  );
  pinnedListTab.setAttribute("pinned-list", "true");
  gBrowser._tabAttrModified(pinnedListTab, ["pinned-list"]);

  const regularTab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    PAGE_C
  );

  const win2 = await BrowserTestUtils.openNewBrowserWindow();
  const tileId = pinnedTile.getAttribute("sync-id");
  const listId = pinnedListTab.getAttribute("sync-id");
  Assert.ok(tileId, "Pinned tile has sync-id in pinned scope");
  Assert.ok(listId, "Pinned list tab has sync-id in pinned scope");
  Assert.ok(
    !regularTab.hasAttribute("sync-id"),
    "Regular tab has no sync-id in pinned scope"
  );

  await TestUtils.waitForCondition(
    () =>
      win2.gBrowser.tabs.some(t => t.getAttribute("sync-id") == tileId) &&
      win2.gBrowser.tabs.some(t => t.getAttribute("sync-id") == listId),
    "Both pinned tile and pinned list tab mirrored into win2"
  );
  Assert.ok(
    !win2.gBrowser.tabs.some(
      t =>
        t._windowSyncURL == PAGE_C ||
        t.linkedBrowser?.currentURI?.spec == PAGE_C
    ),
    "Regular unpinned tab did not mirror in pinned scope"
  );

  await BrowserTestUtils.closeWindow(win2);
  BrowserTestUtils.removeTab(pinnedTile);
  BrowserTestUtils.removeTab(pinnedListTab);
  BrowserTestUtils.removeTab(regularTab);
  await SpecialPowers.popPrefEnv();
});
