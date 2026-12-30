/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { WindowSync } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs"
);

const PAGE_A = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?u1";
const PAGE_B = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?u2";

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

add_task(async function test_drag_tab_out_creates_unsynced_window() {
  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const tabB = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_B);
  const syncIdB = tabB.getAttribute("sync-id");

  const syncedWin2 = await BrowserTestUtils.openNewBrowserWindow();
  await TestUtils.waitForCondition(
    () => syncedWin2.gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdB),
    "tabB mirrored into syncedWin2"
  );

  // Detach tabB via replaceTabWithWindow (same path as dragging a tab out).
  const delayedStartup = BrowserTestUtils.waitForNewWindow();
  const detachedWin = gBrowser.replaceTabWithWindow(tabB);
  await delayedStartup;

  Assert.ok(
    detachedWin.document.documentElement.hasAttribute("unsynced-window"),
    "Detached window is marked unsynced-window"
  );
  Assert.ok(
    !WindowSync.isSyncedWindow(detachedWin),
    "Detached window is not registered in WindowSync"
  );
  Assert.ok(
    !detachedWin.gBrowser.selectedTab.hasAttribute("sync-id"),
    "Detached tab cleared its sync-id"
  );
  await TestUtils.waitForCondition(
    () =>
      !syncedWin2.gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdB),
    "Detached tab removed from sibling synced window"
  );

  await BrowserTestUtils.closeWindow(detachedWin);
  await BrowserTestUtils.closeWindow(syncedWin2);
  BrowserTestUtils.removeTab(tabA);
});

add_task(async function test_explicit_unsynced_and_private_windows_isolated() {
  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const syncIdA = tabA.getAttribute("sync-id");

  const unsyncedPromise = BrowserTestUtils.waitForNewWindow();
  OpenBrowserWindow({ unsynced: true });
  const unsyncedWin = await unsyncedPromise;

  Assert.ok(
    unsyncedWin.document.documentElement.hasAttribute("unsynced-window"),
    "Explicit unsynced window has unsynced-window attribute"
  );
  Assert.ok(
    !WindowSync.isSyncedWindow(unsyncedWin),
    "Explicit unsynced window is excluded from WindowSync"
  );
  Assert.ok(
    !unsyncedWin.gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdA),
    "Synced tabs did not mirror into unsynced window"
  );

  const privateWin = await BrowserTestUtils.openNewBrowserWindow({
    private: true,
  });
  Assert.ok(
    !WindowSync.isSyncedWindow(privateWin),
    "Private window is excluded from WindowSync"
  );

  await BrowserTestUtils.closeWindow(unsyncedWin);
  await BrowserTestUtils.closeWindow(privateWin);
  BrowserTestUtils.removeTab(tabA);
});
