/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const TABS_PANE = "paneTabsBrowsing";

add_task(async function test_window_sync_defaults() {
  const defaults = Services.prefs.getDefaultBranch("");
  Assert.ok(
    defaults.getBoolPref("browser.windowSync.enabled"),
    "local window sync is enabled by default"
  );
  Assert.equal(
    defaults.getStringPref("browser.windowSync.scope"),
    "all",
    "local window sync defaults to all tabs"
  );
  Assert.ok(
    defaults.getBoolPref("services.sync.engine.windowsync"),
    "cross-machine window sync engine is enabled by default"
  );
  Assert.equal(
    defaults.getStringPref("browser.windowSync.crossMachineScope"),
    "inherit",
    "cross-machine scope inherits local scope by default"
  );
});

add_task(async function test_window_sync_preferences_controls() {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["browser.windowSync.enabled", false],
      ["browser.windowSync.scope", "all"],
      ["services.sync.engine.windowsync", false],
      ["browser.windowSync.crossMachineScope", "inherit"],
    ],
  });

  await openPreferencesViaOpenPreferencesAPI(TABS_PANE, { leaveOpen: true });
  const doc = gBrowser.contentDocument;

  await TestUtils.waitForCondition(
    () =>
      doc.getElementById("windowSyncMode") &&
      doc.getElementById("windowSyncCrossMachineMode"),
    "Window Sync selectors rendered in Tabs preferences"
  );

  const localSelect = doc.getElementById("windowSyncMode");
  const remoteSelect = doc.getElementById("windowSyncCrossMachineMode");
  Assert.equal(localSelect.value, "off", "Local selector reflects off state");
  Assert.equal(remoteSelect.value, "off", "Cross-machine selector reflects off state");

  localSelect.value = "pinned";
  localSelect.dispatchEvent(new Event("change", { bubbles: true }));
  Assert.ok(
    Services.prefs.getBoolPref("browser.windowSync.enabled"),
    "Selecting pinned enables local window sync"
  );
  Assert.equal(
    Services.prefs.getStringPref("browser.windowSync.scope"),
    "pinned",
    "Selecting pinned sets local scope to pinned"
  );

  remoteSelect.value = "all";
  remoteSelect.dispatchEvent(new Event("change", { bubbles: true }));
  Assert.ok(
    Services.prefs.getBoolPref("services.sync.engine.windowsync"),
    "Selecting all enables cross-machine sync engine"
  );
  Assert.equal(
    Services.prefs.getStringPref("browser.windowSync.crossMachineScope"),
    "all",
    "Selecting all sets cross-machine scope to all"
  );

  await SpecialPowers.popPrefEnv();
  BrowserTestUtils.removeTab(gBrowser.selectedTab, { animate: false });
});
