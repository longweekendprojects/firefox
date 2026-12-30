/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const SNAPSHOT_CLASS = "window-sync-snapshot";
const SNAPSHOT_ATTR = "data-window-sync-snapshot";
const CAPTURE_TIMEOUT_MS = 150;

const reclaimHandlers = new WeakMap();

/**
 * Captures a frozen bitmap of `tab`'s visible browser and overlays it inside
 * its `.browserStack` so the background window stays visually intact while
 * another window owns the live docShell. Clicking the overlay invokes
 * `onReclaim(tab)` to transfer live ownership back.
 */
export const WindowSyncSnapshot = {
  /**
   * @param {MozTabbrowserTab} tab
   * @param {(tab: MozTabbrowserTab) => void} onReclaim
   */
  async captureAndShow(tab, onReclaim) {
    const win = tab?.documentGlobal;
    const browser = tab?.linkedBrowser;
    if (!win || win.closed || !browser || !tab.linkedPanel) {
      return;
    }
    const panel = win.gBrowser?.getPanel(browser);
    const stack = panel?.querySelector(".browserStack");
    if (!panel || !stack) {
      return;
    }

    const rect = browser.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const scale = Math.min(win.devicePixelRatio || 1, 2);

    let bitmap = null;
    if (rect.width > 0 && rect.height > 0 && typeof browser.drawSnapshot == "function") {
      try {
        bitmap = await Promise.race([
          browser.drawSnapshot(0, 0, width, height, scale, "white"),
          new Promise(resolve => win.setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS)),
        ]);
      } catch {
        bitmap = null;
      }
    }

    if (win.closed || !panel.isConnected) {
      bitmap?.close?.();
      return;
    }

    let canvas = stack.querySelector(`:scope > canvas.${SNAPSHOT_CLASS}`);
    if (!canvas) {
      canvas = win.document.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "canvas"
      );
      canvas.className = SNAPSHOT_CLASS;
      stack.appendChild(canvas);
    }

    const prevHandler = reclaimHandlers.get(canvas);
    if (prevHandler) {
      canvas.removeEventListener("pointerdown", prevHandler);
    }
    const handler = () => {
      onReclaim?.(tab);
    };
    reclaimHandlers.set(canvas, handler);
    canvas.addEventListener("pointerdown", handler, { once: true });

    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (bitmap) {
        try {
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        } catch {}
      }
    }
    bitmap?.close?.();
    panel.setAttribute(SNAPSHOT_ATTR, "true");
    tab.setAttribute("window-sync-snapshot", "true");
  },

  /**
   * Removes any snapshot overlay from `tab`.
   *
   * @param {MozTabbrowserTab} tab
   */
  clear(tab) {
    if (!tab) {
      return;
    }
    tab.removeAttribute("window-sync-snapshot");
    const win = tab.documentGlobal;
    const browser = tab.linkedBrowser;
    if (!win || win.closed || !browser || !tab.linkedPanel) {
      return;
    }
    const panel = win.gBrowser?.getPanel(browser);
    if (!panel) {
      return;
    }
    panel.removeAttribute(SNAPSHOT_ATTR);
    const canvas = panel.querySelector(
      `.browserStack > canvas.${SNAPSHOT_CLASS}`
    );
    if (canvas) {
      const prevHandler = reclaimHandlers.get(canvas);
      if (prevHandler) {
        canvas.removeEventListener("pointerdown", prevHandler);
        reclaimHandlers.delete(canvas);
      }
      canvas.remove();
    }
  },

  /**
   * @param {MozTabbrowserTab} tab
   * @returns {boolean}
   */
  hasSnapshot(tab) {
    return Boolean(tab?.hasAttribute?.("window-sync-snapshot"));
  },
};
