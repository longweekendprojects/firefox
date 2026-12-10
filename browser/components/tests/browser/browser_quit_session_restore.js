/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/**
 * Quitting does not ask to close tabs when the next start restores them,
 * but still asks when a private window, which is never restored, is open.
 */
add_task(async function test_no_prompt_when_session_restores() {
  let tab = BrowserTestUtils.addTab(gBrowser);
  let dialogOpened = false;
  let onDialog = () => (dialogOpened = true);
  Services.obs.addObserver(onDialog, "common-dialog-loaded");

  let cases = [
    { startupPage: 3, privateWindow: false, expectPrompt: false },
    { startupPage: 1, privateWindow: false, expectPrompt: true },
    { startupPage: 3, privateWindow: true, expectPrompt: true },
  ];
  for (let { startupPage, privateWindow, expectPrompt } of cases) {
    await SpecialPowers.pushPrefEnv({
      set: [
        ["browser.startup.page", startupPage],
        ["browser.sessionstore.resume_session_once", false],
        ["browser.tabs.warnOnClose", true],
        ["browser.warnOnQuitShortcut", false],
        ["browser.warnOnQuit", true],
      ],
    });
    let pbWin = privateWindow
      ? await BrowserTestUtils.openNewBrowserWindow({ private: true })
      : null;
    dialogOpened = false;
    let dialog = expectPrompt
      ? BrowserTestUtils.promiseAlertDialogOpen("cancel")
      : null;
    let label = `startup page ${startupPage}, private window ${privateWindow}`;
    is(
      !canQuitApplication(),
      expectPrompt,
      `Quitting is ${expectPrompt ? "" : "not "}held by a prompt with ${label}`
    );
    await dialog;
    is(dialogOpened, expectPrompt, `Prompt shown matches with ${label}`);
    if (pbWin) {
      await BrowserTestUtils.closeWindow(pbWin);
    }
    await SpecialPowers.popPrefEnv();
  }

  Services.obs.removeObserver(onDialog, "common-dialog-loaded");
  BrowserTestUtils.removeTab(tab);
});
