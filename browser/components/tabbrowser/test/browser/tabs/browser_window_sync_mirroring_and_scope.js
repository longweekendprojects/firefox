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

add_task(async function test_new_window_starts_on_local_blank_newtab_and_promotes_on_nav() {
  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const syncIdA = tabA.getAttribute("sync-id");
  Assert.ok(syncIdA, "Navigated tab gets a sync-id");

  const win2 = await BrowserTestUtils.openNewBrowserWindow();
  await TestUtils.waitForCondition(
    () => win2.gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdA),
    "Existing tab mirrored into new window"
  );

  const initialTab = win2.gBrowser.selectedTab;
  Assert.ok(
    !initialTab.hasAttribute("sync-id"),
    "Fresh New Tab in new window starts local without polluting sibling windows"
  );
  const win1CountBefore = gBrowser.tabs.length;

  // Navigating the fresh New Tab promotes it into the synced set.
  BrowserTestUtils.startLoadingURIString(initialTab.linkedBrowser, PAGE_B);
  await BrowserTestUtils.browserLoaded(initialTab.linkedBrowser, false, PAGE_B);

  await TestUtils.waitForCondition(
    () => initialTab.hasAttribute("sync-id"),
    "Navigated New Tab promoted to synced tab"
  );
  const syncIdB = initialTab.getAttribute("sync-id");
  await TestUtils.waitForCondition(
    () => gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdB),
    "Promoted tab mirrored back to win1"
  );
  Assert.equal(
    gBrowser.tabs.length,
    win1CountBefore + 1,
    "win1 gained exactly one mirrored tab"
  );

  // Rename and pin mutations mirror across windows.
  const mirrorBInWin1 = gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdB
  );
  initialTab.setAttribute("custom-label", "My Custom Name");
  win2.gBrowser._tabAttrModified(initialTab, ["custom-label"]);
  Assert.equal(
    mirrorBInWin1.getAttribute("custom-label"),
    "My Custom Name",
    "Custom tab label mirrored"
  );

  win2.gBrowser.pinTab(initialTab);
  Assert.ok(mirrorBInWin1.pinned, "Pin state mirrored to win1");

  // Closing a synced tab closes its mirror across windows.
  BrowserTestUtils.removeTab(initialTab);
  Assert.ok(
    !gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdB),
    "Closed tab removed from win1"
  );

  await BrowserTestUtils.closeWindow(win2);
  BrowserTestUtils.removeTab(tabA);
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
