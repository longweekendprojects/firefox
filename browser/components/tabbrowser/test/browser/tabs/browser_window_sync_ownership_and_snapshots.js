/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { WindowSync } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs"
);
const { WindowSyncSnapshot } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSyncSnapshot.sys.mjs"
);

const PAGE_A = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?a";
const PAGE_B = "https://example.com/browser/browser/components/tabbrowser/test/browser/tabs/dummy_page.html?b";

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["browser.windowSync.enabled", true],
      ["browser.windowSync.scope", "all"],
    ],
  });
  registerCleanupFunction(() => {
    Services.prefs.clearUserPref("browser.tabs.splitview.hasUsed");
    WindowSync.reconcileAllWindows();
  });
});

add_task(async function test_live_ownership_swap_without_reload() {
  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const tabB = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_B);

  // Set live DOM state on tabA while tabB is active so tabA is a live background tab.
  await SpecialPowers.spawn(tabA.linkedBrowser, [], () => {
    content.wrappedJSObject.__windowSyncMarker = "live-state-a";
  });

  const win2 = await BrowserTestUtils.openNewBrowserWindow();
  await TestUtils.waitForCondition(
    () =>
      win2.gBrowser.tabs.some(
        t => t.getAttribute("sync-id") == tabA.getAttribute("sync-id")
      ),
    "tabA mirrored into win2"
  );

  const syncIdA = tabA.getAttribute("sync-id");
  const mirrorA = win2.gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdA
  );
  Assert.ok(
    !mirrorA.linkedPanel,
    "Unselected mirror tab stays lazy with no mounted browser"
  );
  Assert.ok(
    mirrorA.hasAttribute("window-sync-mirror"),
    "Mirror tab is marked as a mirror"
  );

  // Selecting mirrorA in win2 should move the live docShell without reloading.
  win2.gBrowser.selectedTab = mirrorA;
  await TestUtils.waitForCondition(
    () => !mirrorA.hasAttribute("window-sync-mirror") && mirrorA.linkedPanel,
    "mirrorA became the live owner"
  );

  const marker = await SpecialPowers.spawn(mirrorA.linkedBrowser, [], () => {
    return content.wrappedJSObject.__windowSyncMarker;
  });
  Assert.equal(
    marker,
    "live-state-a",
    "Live JS state transferred across windows without reload"
  );
  Assert.ok(
    tabA.hasAttribute("window-sync-mirror"),
    "Old owner in win1 became a mirror"
  );
  Assert.ok(
    !tabA.linkedPanel,
    "Non-visible old owner in win1 was demoted back to lazy"
  );

  await BrowserTestUtils.closeWindow(win2);
  BrowserTestUtils.removeTab(tabA);
  BrowserTestUtils.removeTab(tabB);
});

add_task(async function test_dual_selected_tab_snapshot_and_reclaim() {
  const tabA = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  await SpecialPowers.spawn(tabA.linkedBrowser, [], () => {
    content.wrappedJSObject.__windowSyncMarker = "dual-state";
  });

  const win2 = await BrowserTestUtils.openNewBrowserWindow();
  const syncIdA = tabA.getAttribute("sync-id");
  await TestUtils.waitForCondition(
    () =>
      win2.gBrowser.tabs.some(t => t.getAttribute("sync-id") == syncIdA),
    "tabA mirrored into win2"
  );
  const mirrorA = win2.gBrowser.tabs.find(
    t => t.getAttribute("sync-id") == syncIdA
  );

  // Opening win2 while tabA is selected in window 1 resumes tabA in win2,
  // claiming live ownership in win2 and snapshotting window 1.
  Assert.equal(gBrowser.selectedTab, tabA, "tabA is selected in window 1");
  Assert.equal(
    win2.gBrowser.selectedTab,
    mirrorA,
    "win2 resumed active tabA from window 1"
  );

  await TestUtils.waitForCondition(
    () => !mirrorA.hasAttribute("window-sync-mirror") && mirrorA.linkedPanel,
    "win2 claimed live ownership of dual-selected tab"
  );

  const markerInWin2 = await SpecialPowers.spawn(
    mirrorA.linkedBrowser,
    [],
    () => content.wrappedJSObject.__windowSyncMarker
  );
  Assert.equal(markerInWin2, "dual-state", "Live page moved to win2");
  Assert.equal(
    gBrowser.selectedTab,
    tabA,
    "Background window stays on the same tab"
  );
  Assert.ok(
    WindowSyncSnapshot.hasSnapshot(tabA),
    "Background window shows a frozen snapshot overlay"
  );

  // Clicking/activating window 1 reclaims live ownership back from win2.
  const canvas = gBrowser
    .getPanel(tabA.linkedBrowser)
    .querySelector(".browserStack > canvas.window-sync-snapshot");
  Assert.ok(canvas, "Snapshot canvas element is mounted in background window");
  canvas.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));

  await TestUtils.waitForCondition(
    () => !tabA.hasAttribute("window-sync-mirror") && !WindowSyncSnapshot.hasSnapshot(tabA),
    "window 1 reclaimed live ownership"
  );

  const markerBackInWin1 = await SpecialPowers.spawn(
    tabA.linkedBrowser,
    [],
    () => content.wrappedJSObject.__windowSyncMarker
  );
  Assert.equal(
    markerBackInWin1,
    "dual-state",
    "Live page returned to window 1 intact"
  );
  Assert.ok(
    WindowSyncSnapshot.hasSnapshot(mirrorA),
    "win2 now displays frozen snapshot while in background"
  );

  await BrowserTestUtils.closeWindow(win2);
  BrowserTestUtils.removeTab(tabA);
});

add_task(async function test_recursive_split_view_atomic_swap() {
  const tab1 = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_A);
  const tab2 = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE_B);
  await SpecialPowers.spawn(tab1.linkedBrowser, [], () => {
    content.wrappedJSObject.__splitMarker = "pane-1";
  });
  await SpecialPowers.spawn(tab2.linkedBrowser, [], () => {
    content.wrappedJSObject.__splitMarker = "pane-2";
  });

  const sv = gBrowser.addTabSplitView([tab1, tab2], { insertBefore: tab1 });
  sv.setLayoutRatio("", 0.35);

  const win2 = await BrowserTestUtils.openNewBrowserWindow();
  await TestUtils.waitForCondition(
    () => win2.gBrowser.splitViews.some(s => s.syncId == sv.syncId),
    "Split view mirrored into win2"
  );
  const sv2 = win2.gBrowser.splitViews.find(s => s.syncId == sv.syncId);
  Assert.deepEqual(
    sv2.state.layout,
    sv.state.layout,
    "Recursive split layout mirrored accurately"
  );

  // Switch win1 away from split, then select split in win2: both panes swap.
  gBrowser.selectedTab = gBrowser.tabs[0];
  win2.gBrowser.selectedTab = sv2.tabs[0];

  await TestUtils.waitForCondition(
    () =>
      sv2.tabs.every(
        t => !t.hasAttribute("window-sync-mirror") && Boolean(t.linkedPanel)
      ),
    "Both split panes became live in win2 together"
  );

  const m1 = await SpecialPowers.spawn(
    sv2.tabs[0].linkedBrowser,
    [],
    () => content.wrappedJSObject.__splitMarker
  );
  const m2 = await SpecialPowers.spawn(
    sv2.tabs[1].linkedBrowser,
    [],
    () => content.wrappedJSObject.__splitMarker
  );
  Assert.equal(m1, "pane-1", "Pane 1 transferred intact");
  Assert.equal(m2, "pane-2", "Pane 2 transferred intact");

  await BrowserTestUtils.closeWindow(win2);
  BrowserTestUtils.removeTab(tab1);
  BrowserTestUtils.removeTab(tab2);
});
