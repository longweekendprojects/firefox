/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { Service } = ChromeUtils.importESModule(
  "resource://services-sync/service.sys.mjs"
);
const { WindowSyncEngine, WindowSyncRecord } = ChromeUtils.importESModule(
  "resource://services-sync/engines/windowsync.sys.mjs"
);
const { WindowSyncModel } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSyncModel.sys.mjs"
);
const { WindowSync } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/WindowSync.sys.mjs"
);

add_task(async function test_windowsync_engine_upload_and_download() {
  WindowSyncModel.resetForTesting();
  Services.prefs.setStringPref("browser.windowSync.crossMachineScope", "all");

  const localState = {
    spaces: [{ id: "default", name: "Main", icon: "circle", color: "blue" }],
    tabs: [
      {
        syncId: "sync-tab-1",
        url: "https://example.com/one",
        title: "One",
        pinned: true,
        pinnedList: false,
        pinnedUrl: "https://example.com/one",
        customLabel: "",
        spaceId: "default",
      },
    ],
    groups: [],
    splitViews: [],
  };
  WindowSyncModel.setProvider(() => localState);

  const engine = new WindowSyncEngine(Service);
  await engine.initialize();
  const server = await serverForFoo(engine);
  await SyncTestingInfrastructure(server);
  generateNewKeys(Service.collectionKeys);

  try {
    // 1. Upload local records to mock Sync server.
    await engine.sync();
    const collection = server.user("foo").collection("windowsync");
    Assert.ok(collection, "windowsync collection created on Sync server");
    Assert.ok(
      collection.wbo("tab_sync-tab-1"),
      "Pinned tab uploaded to windowsync collection"
    );
    Assert.ok(
      collection.wbo("sp_default"),
      "Space uploaded to windowsync collection"
    );

    // 2. Simulate a second machine uploading a new tab into the same collection.
    const incomingApplied = [];
    const origApply = WindowSync.applyRemoteBatch.bind(WindowSync);
    WindowSync.applyRemoteBatch = records => {
      incomingApplied.push(...records);
      return [];
    };

    const remoteRec = new WindowSyncRecord("windowsync", "tab_remote-2");
    remoteRec.cleartext = {
      id: "tab_remote-2",
      kind: "tab",
      syncId: "remote-2",
      url: "https://example.com/two",
      title: "Two",
      pinned: false,
      pinnedList: false,
      spaceId: "default",
      order: 2000,
    };
    await remoteRec.encrypt(
      Service.collectionKeys.keyForCollection("windowsync")
    );
    collection.insert("tab_remote-2", remoteRec.payload, Date.now() / 1000 + 10);

    await engine.sync();
    WindowSync.applyRemoteBatch = origApply;

    Assert.ok(
      incomingApplied.some(r => r.id == "tab_remote-2"),
      "Second machine record downloaded and handed to WindowSync.applyRemoteBatch"
    );

    // 3. When the provider reports not ready (e.g. startup before SessionStore
    //    finishes restoring), sync must skip and never emit tombstones.
    WindowSyncModel.setProvider(
      () => ({ spaces: [], tabs: [], groups: [], splitViews: [] }),
      { isReady: () => false }
    );
    Assert.ok(
      engine.shouldSkipSync(),
      "Engine skips sync while provider is not ready"
    );
    Assert.deepEqual(
      await engine.getChangedIDs(),
      {},
      "No tombstones emitted while provider is not ready"
    );
  } finally {
    WindowSyncModel.setProvider(null);
    Services.prefs.clearUserPref("browser.windowSync.crossMachineScope");
    Services.prefs.clearUserPref("browser.windowSync.lastUploadedHashes");
    await engine.finalize();
    await promiseStopServer(server);
  }
});
