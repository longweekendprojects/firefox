/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* global gBrowser, isBlankPageURL, MozXULElement, SessionStore */

const { Tabbrowser } = ChromeUtils.importESModule(
  "moz-src:///browser/components/tabbrowser/Tabbrowser.sys.mjs"
);
const { DeferredTask } = ChromeUtils.importESModule(
  "resource://gre/modules/DeferredTask.sys.mjs"
);

const { XPCOMUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/XPCOMUtils.sys.mjs"
);
const lazy = XPCOMUtils.declareLazy({
  hasUsedSplitView: { pref: "browser.tabs.splitview.hasUsed", default: false },
});

/**
 * A shared task which updates the urlbar indicator whenever:
 * - A split view is activated or deactivated.
 * - The active tab of a split view changes.
 * - The order of tabs in a split view changes.
 */
const updateUrlbarButton = new DeferredTask(() => {
  const { activeSplitView, selectedTab } = gBrowser;
  const button = /** @type {XULElement} */ (
    document.getElementById("split-view-button")
  );
  if (activeSplitView) {
    const activeIndex = activeSplitView.tabs.indexOf(selectedTab);
    button.hidden = false;
    button.setAttribute("data-active-index", String(activeIndex));
  } else {
    button.hidden = true;
    button.removeAttribute("data-active-index");
  }
}, 0);

// Pane counts at which a split folds in the collapsed sidebar, and in the
// expanded sidebar too, where five panes still fit in one row.
const FOLD_COLLAPSED = 3;
const FOLD_ALWAYS = 6;

// Session values that let a reopened pane find its old neighbor.
const PANE_KEY = "splitPaneKey";
const CLOSED_PANE = "splitPaneClosed";

// The recursive layout model and the pane renderer load on first use, so
// windows without a split view pay nothing for them.
let LayoutModel = null;
function layoutModel() {
  return (LayoutModel ??= ChromeUtils.importESModule(
    "moz-src:///browser/components/tabbrowser/splitview/SplitLayoutModel.sys.mjs"
  ));
}
let Panes = null;
function panes() {
  return (Panes ??= ChromeUtils.importESModule(
    "chrome://browser/content/tabbrowser/splitview-panes.mjs",
    { global: "current" }
  ));
}

/**
 * State of a tab splitview inside of an open window.
 *
 * @typedef {object} TabSplitViewStateData
 * @property {number} id
 *   Unique ID of the tab splitview.
 * @property {number} numberOfTabs
 *   Number of expected tabs in the splitview.
 * @property {object} [layout]
 *   Serialized recursive layout whose leaf ids are tab positions.
 */

export class MozTabSplitViewWrapper extends MozXULElement {
  /** @type {MutationObserver} */
  #tabChangeObserver;

  /** @type {MozTabbrowserTab[]} */
  #tabs = [];

  #isClosing = false;

  #isUnsplitting = false;

  #shouldMoveAllTabsAtOnce = true;

  #storedPanelWidths = new WeakMap();

  constructor() {
    super();

    // Assigned by the tab strip.
    /** @type {number} */
    this.elementIndex;
  }

  /**
   * Recursive pane layout whose leaf ids are member tabs. Null until needed.
   */
  #layout = null;

  /**
   * @returns {boolean}
   */
  get hasActiveTab() {
    return this.hasAttribute("hasactivetab");
  }

  get shouldMoveAllTabsAtOnce() {
    return this.#shouldMoveAllTabsAtOnce;
  }

  /**
   * @returns {MozTabbrowserTabGroup}
   */
  get group() {
    return Tabbrowser.isTabGroup(this.parentElement)
      ? this.parentElement
      : null;
  }

  get syncId() {
    return this.getAttribute("sync-id") || null;
  }

  set syncId(val) {
    if (val) {
      this.setAttribute("sync-id", val);
    } else {
      this.removeAttribute("sync-id");
    }
  }

  /**
   * Collect data related to a single tab splitview, synchronously.
   *
   * @returns {TabSplitViewStateData}
   *   Serialized splitview data
   */
  get state() {
    const tabs = this.tabs;
    const state = {
      id: this.splitViewId,
      numberOfTabs: tabs.length,
    };
    if (this.syncId) {
      state.syncId = this.syncId;
    }
    if (tabs.length > 1) {
      const M = layoutModel();
      state.layout = M.serialize(
        M.mapIds(M.reconcile(this.#layout, tabs), tab => tabs.indexOf(tab))
      );
    }
    return state;
  }

  /**
   * The recursive pane layout, reconciled with current membership.
   */
  get layout() {
    this.#layout = layoutModel().reconcile(this.#layout, this.#tabs);
    return this.#layout;
  }

  /**
   * @param {boolean} val
   */
  set hasActiveTab(val) {
    this.toggleAttribute("hasactivetab", val);
    if (!val) {
      // A split unfolded in the collapsed sidebar folds again once the user
      // leaves it.
      this.removeAttribute("unfolded");
    }
  }

  /**
   * Updates the pane count that a folded split shows in the vertical tab
   * strip. Splits of three or more panes fold in the collapsed sidebar, and
   * splits too many for one row also fold in the expanded sidebar.
   */
  #updatePaneCount() {
    const tabs = this.tabs;
    const count = tabs.length;
    if (!tabs.some(tab => tab.hasAttribute("foldshown"))) {
      this.#setFoldShown(tabs.find(tab => tab.selected) ?? tabs[0]);
    }
    this.setAttribute("hiddenpanes", `+${count - 1}`);
    if (count >= FOLD_ALWAYS) {
      this.setAttribute("foldable", "always");
    } else if (count >= FOLD_COLLAPSED) {
      this.setAttribute("foldable", "collapsed");
    } else {
      this.removeAttribute("foldable");
    }
  }

  get multiselected() {
    return this.hasAttribute("multiselected");
  }

  connectedCallback() {
    // Set up TabSelect listener, as this gets
    // removed in disconnectedCallback
    this.documentGlobal.addEventListener("TabSelect", this);
    this.addEventListener("click", this);
    this.#updatePaneCount();

    this.#observeTabChanges();
    this.#restorePanelWidths();

    if (this.hasActiveTab) {
      this.#activate();
    }

    if (this._initialized) {
      return;
    }

    if (!lazy.hasUsedSplitView) {
      Services.prefs.setBoolPref("browser.tabs.splitview.hasUsed", true);
    }

    this._initialized = true;

    this.textContent = "";

    // Mirroring MozTabbrowserTab
    this.container = gBrowser.tabContainer;
  }

  disconnectedCallback() {
    this.#tabChangeObserver?.disconnect();
    this.documentGlobal.removeEventListener("TabSelect", this);
    this.removeEventListener("click", this);
    this.#deactivate();
    this.#resetPanelWidths();
    this.container.dispatchEvent(
      new CustomEvent("SplitViewRemoved", {
        bubbles: true,
        composed: true,
      })
    );
  }

  #observeTabChanges() {
    if (!this.#tabChangeObserver) {
      this.#tabChangeObserver = new window.MutationObserver(mutations => {
        const children = this.tabs;
        const removed = this.#tabs.filter(tab => !children.includes(tab));
        const wasActive = this.hasActiveTab;
        if (removed.length) {
          // Drop tabs that left the wrapper so no stale references remain,
          // and clear their panels' split view state.
          this.#tabs = this.#tabs.filter(tab => children.includes(tab));
          removed.forEach(tab => tab.removeAttribute("foldshown"));
          gBrowser.tabpanels.removeTabsFromSplitview(removed);
          Panes?.clear(removed);
        }
        if (children.length) {
          this.#updatePaneCount();
          this.hasActiveTab = this.tabs.some(tab => tab.selected);
          this.toggleAttribute(
            "hascontainertab",
            this.tabs.some(tab => tab.hasAttribute("usercontextid"))
          );
          this.tabs.forEach((tab, index) => {
            // Renumber tabs so that a11y tools can tell users that a given
            // tab is "1 of 2" in the split view, for example.
            tab.setAttribute("aria-posinset", String(index + 1));
            tab.setAttribute("aria-setsize", String(this.tabs.length));
            tab.updateSplitViewAriaLabel(index, children.length);
          });
          this.dispatchEvent(
            new CustomEvent("SplitViewTabChange", {
              bubbles: true,
            })
          );
        } else {
          this.remove();
        }

        if (
          children.length == 1 &&
          mutations.some(mutation => mutation.removedNodes.length)
        ) {
          // A split view with one tab left is no longer a split view.
          this.unsplitTabs("tab_close");
        } else if (removed.length && children.length > 1 && this.isConnected) {
          if (this.hasActiveTab) {
            this.#activate();
          } else if (wasActive) {
            // The selected tab left the split, for example by pinning it.
            this.#suspend();
          }
        }
        if (removed.length) {
          gBrowser.deactivateHiddenSplitViewBrowsers(removed);
        }
      });
    }
    this.#tabChangeObserver.observe(this, {
      childList: true,
    });
  }

  get splitViewId() {
    return parseInt(this.getAttribute("splitViewId"));
  }

  set splitViewId(val) {
    this.setAttribute("splitViewId", String(val));
  }

  /**
   * @returns {MozTabbrowserTab[]}
   */
  get tabs() {
    return Array.from(this.children).filter(node => Tabbrowser.isTab(node));
  }

  get visible() {
    return this.tabs.every(tab => tab.visible);
  }

  get pinned() {
    return false;
  }

  /**
   * A split view can be handed to code that also takes tabs, which reads
   * this off whatever it was given.
   *
   * @returns {null}
   */
  get splitview() {
    return null;
  }

  /**
   * Get the list of tab panels from this split view.
   *
   * @returns {XULElement[]}
   */
  get panels() {
    const panels = [];
    for (const { linkedPanel } of this.#tabs) {
      const el = /** @type {XULElement} */ (
        document.getElementById(linkedPanel)
      );
      if (el) {
        panels.push(el);
      }
    }
    return panels;
  }

  /**
   * Show all Split View tabs in the content area.
   */
  #activate() {
    updateUrlbarButton.arm();
    gBrowser.showSplitViewPanels(this.#tabs);
    panes().render(this);
    this.container.dispatchEvent(
      new CustomEvent("TabSplitViewActivate", {
        detail: { tabs: this.#tabs, splitview: this },
        bubbles: true,
      })
    );
  }

  /**
   * Remove Split View tabs from the content area, which in turn resets
   * various attributes on tabpanels.
   */
  #deactivate() {
    const tabs = this.#tabs.filter(
      tab => !tab.splitview || tab.splitview === this
    );
    Panes?.detach(this, tabs);
    gBrowser.tabpanels.removeTabsFromSplitview(tabs);
    updateUrlbarButton.arm();
    this.container.dispatchEvent(
      new CustomEvent("TabSplitViewDeactivate", {
        detail: { tabs: this.#tabs, splitview: this },
        bubbles: true,
      })
    );
  }

  /**
   * Temporarily hide Split View panels when switching to a non-split-view tab,
   * preserving split-view panel attributes so panels re-enter the flex layout at
   * their correct size on reactivation, avoiding content reflow inside split-view
   * browser elements.
   */
  #suspend() {
    const tabs = this.#tabs.filter(
      tab => !tab.splitview || tab.splitview === this
    );
    Panes?.detach(this, tabs);
    gBrowser.tabpanels.suspendSplitViewPanels(tabs);
    updateUrlbarButton.arm();
    this.container.dispatchEvent(
      new CustomEvent("TabSplitViewDeactivate", {
        detail: { tabs: this.#tabs, splitview: this },
        bubbles: true,
      })
    );
  }

  /**
   * Remove customized panel widths. Cache width values so that they can be
   * restored if this Split View is later reactivated.
   */
  #resetPanelWidths() {
    for (const panel of this.panels) {
      const width = panel.getAttribute("width");
      if (width) {
        this.#storedPanelWidths.set(panel, width);
        panel.removeAttribute("width");
        panel.style.removeProperty("width");
      }
    }
  }

  /**
   * Resize panel widths back to cached values.
   */
  #restorePanelWidths() {
    for (const panel of this.panels) {
      const width = this.#storedPanelWidths.get(panel);
      if (width) {
        panel.setAttribute("width", width);
        panel.style.setProperty("width", width + "px");
      }
    }
  }

  /**
   * Reset custom width on the right panel, allowing it to fill the rest of
   * the available space.
   */
  resetRightPanelWidth() {
    const panel = this.panels[1];
    this.#storedPanelWidths.delete(panel);
    panel.removeAttribute("width");
    panel.style.removeProperty("width");
  }

  /**
   * add tabs to the split view wrapper
   *
   * @param {MozTabbrowserTab[]} tabs
   * @param {object} [options]
   * @param {boolean} [options.isSessionRestore]
   * @param {number} [options.indexOfReplacedTab] [optional] Used if replacing a tab in the split view
   * @param {object} [options.layout] Serialized layout whose leaf ids are
   *   positions in `tabs`.
   */
  addTabs(
    tabs,
    { isSessionRestore = false, indexOfReplacedTab = -1, layout = null } = {}
  ) {
    for (let tab of tabs) {
      if (tab.pinned) {
        return;
      }
      let tabToMove =
        this.documentGlobal === tab.documentGlobal
          ? tab
          : gBrowser.adoptTab(tab, {
              tabIndex: gBrowser.tabs.at(-1).index + 1,
              selectTab: tab.selected,
            });
      if (indexOfReplacedTab > -1 && indexOfReplacedTab < this.#tabs.length) {
        this.#tabs[indexOfReplacedTab] = tabToMove;
      } else {
        this.#tabs.push(tabToMove);
      }
      isSessionRestore
        ? this.appendChild(tab)
        : gBrowser.moveTabToSplitView(tabToMove, this, indexOfReplacedTab);
      if (tab === gBrowser.selectedTab) {
        this.hasActiveTab = true;
      }
    }

    if (layout) {
      const M = layoutModel();
      this.#layout = M.mapIds(
        M.deserialize(layout, [...tabs.keys()]),
        index => tabs[index]
      );
    }

    if (this.hasActiveTab) {
      this.#activate();
    }
    // Attempt to update uriCount metric using the resulting tabs collection,
    // as tabs may not be added to the splitview if they are pinned etc.
    for (let tab of this.tabs) {
      let tabURI = tab.linkedBrowser.currentURI.spec;
      if (!isBlankPageURL(tabURI) && tabURI !== "about:opentabs") {
        // Add to the counter which tracks the number of URIs loaded into splitview tabs
        const index = tabs.indexOf(tab);
        // The metric only defines labels for the first two panes.
        if (index > -1 && index < 2) {
          const label = String(index + 1); // 0 -> "1" (LTR left), 1 -> "2" (LTR right)
          Glean.splitview.uriCount[label].add(1);
        }
      }
    }
  }

  /**
   * Close about:openTabs and move all tabs out of the split view wrapper;
   * splitview removal is handled by #observeTabChanges.
   *
   * @param {string} [trigger]
   *   The trigger method for ending the split view. Used for telemetry.
   *   Valid values: "menu_separate", "icon_separate", "icon_close", "tab_close", "footer_separate", "mini_window".
   */
  unsplitTabs(trigger = null) {
    if (this.#isUnsplitting) {
      return;
    }
    this.#isUnsplitting = true;
    let telemetryTrigger = this.#isClosing ? null : trigger;
    // Record telemetry for split view end
    if (telemetryTrigger) {
      const tab_layout = gBrowser.tabContainer.verticalMode
        ? "vertical"
        : "horizontal";

      Glean.splitview.end.record({
        tab_layout,
        trigger: telemetryTrigger,
      });
    }

    // If the split view has about:opentabs open, remove that tab
    let aboutOpenTabs = this.#tabs.filter(
      tab => tab?.linkedBrowser?.currentURI?.spec === "about:opentabs"
    );
    aboutOpenTabs.forEach(aboutOpenTab => {
      gBrowser.removeTab(aboutOpenTab);
    });

    for (let i = this.tabs.length - 1; i >= 0; i--) {
      gBrowser.handleTabMove(this.tabs[i], () =>
        gBrowser.tabContainer.insertBefore(
          this.tabs[i],
          this.nextElementSibling
        )
      );
    }
  }

  /**
   * Takes one pane out of the split view and shows it as its own tab. A split
   * view left with one pane becomes a plain tab.
   *
   * @param {MozTabbrowserTab} tab
   * @param {object} [options]
   * @param {Element} [options.before]
   *   The tab strip element to put the tab before. Defaults to the element
   *   after this split view.
   */
  separatePane(tab, { before = this.nextElementSibling } = {}) {
    if (!this.#tabs.includes(tab)) {
      return;
    }
    const container = before?.parentNode ?? this.parentNode;
    gBrowser.handleTabMove(tab, () => container.insertBefore(tab, before));
    gBrowser.selectedTab = tab;
  }

  /**
   * Replace a tab in the split view with another tab
   */
  replaceTab(tabToReplace, newTab) {
    let indexOfReplacedTab = this.tabs.indexOf(tabToReplace);

    // Select the adopted tab BEFORE removing the old one to prevent Firefox
    // from auto-selecting the wrong tab when the old selected tab is removed.
    if (tabToReplace.selected) {
      gBrowser.selectedTab = newTab;
    }
    this.#layout = layoutModel().replace(this.layout, tabToReplace, newTab);
    gBrowser.removeTab(tabToReplace);
    this.addTabs([newTab], { isSessionRestore: false, indexOfReplacedTab });

    // We need to re-activate after removing one of the split view tabs
    this.#activate();
  }

  /**
   * Reverse order of the tabs in the split view wrapper.
   *
   * @param {string} [trigger]
   *   The trigger method for reversing tabs. Used for telemetry.
   */
  reverseTabs(trigger = null) {
    if (this.#tabs.length != 2) {
      // With more than two panes, reversing mirrors the whole layout.
      this.#setLayout(layoutModel().mirror(this.layout));
      if (trigger) {
        Glean.splitview.reverse.record({ trigger });
      }
      return;
    }
    const [firstTab, secondTab] = this.#tabs;
    this.#layout = layoutModel().swap(this.layout, firstTab, secondTab);
    this.#shouldMoveAllTabsAtOnce = false;
    gBrowser.moveTabBefore(secondTab, firstTab);
    this.#shouldMoveAllTabsAtOnce = true;
    this.#tabs = [secondTab, firstTab];
    if (this.hasActiveTab) {
      this.#activate();
    }
    this.#notifyLayoutChanged();

    // Record telemetry
    if (trigger) {
      Glean.splitview.reverse.record({ trigger });
    }
  }

  /**
   * Close all tabs in the split view wrapper and delete the split view.
   *
   * @param {string} [trigger]
   *   The trigger method for ending the split view. Used for telemetry.
   */
  close(trigger = null) {
    // Record telemetry before closing
    if (trigger) {
      const tab_layout = gBrowser.tabContainer.verticalMode
        ? "vertical"
        : "horizontal";
      Glean.splitview.end.record({
        tab_layout,
        trigger,
      });
    }
    this.#isClosing = true;
    // Read current members: a pane closed moments ago may still be listed in
    // #tabs, and passing it on can make this look like closing every tab in
    // the window, which closes the window.
    gBrowser.removeTabs(
      this.tabs.filter(tab => !tab.closing),
      { animate: !gBrowser.tabContainer.verticalMode }
    );
  }

  #setLayout(layout) {
    this.#layout = layout;
    if (this.hasActiveTab) {
      panes().render(this);
    }
    this.#notifyLayoutChanged();
  }

  #notifyLayoutChanged() {
    this.dispatchEvent(
      new CustomEvent("SplitViewLayoutChanged", { bubbles: true })
    );
  }

  /**
   * Splits the pane of `target`, placing `newTab` in `direction`.
   * `newTab` joins the split view if it is not a member yet.
   *
   * @param {MozTabbrowserTab} target
   * @param {"left"|"right"|"up"|"down"} direction
   * @param {MozTabbrowserTab} newTab
   */
  splitPane(target, direction, newTab) {
    const M = layoutModel();
    this.#layout = M.split(
      M.remove(this.layout, newTab),
      target,
      direction,
      newTab
    );
    if (this.#tabs.includes(newTab)) {
      this.#setLayout(this.#layout);
    } else {
      this.addTabs([newTab]);
      this.#notifyLayoutChanged();
    }
  }

  /**
   * Whether the pane of `tab` can move to `zone` of the pane of `target`.
   *
   * @param {MozTabbrowserTab} tab
   * @param {MozTabbrowserTab} target
   * @param {"left"|"right"|"up"|"down"|"swap"} zone
   */
  canMovePane(tab, target, zone) {
    if (
      tab === target ||
      !this.#tabs.includes(tab) ||
      !this.#tabs.includes(target)
    ) {
      return false;
    }
    if (zone == "swap") {
      return true;
    }
    const M = layoutModel();
    const { width, height } = gBrowser.tabpanels.getBoundingClientRect();
    return M.canSplit(
      M.remove(this.layout, tab),
      target,
      zone,
      { x: 0, y: 0, width, height },
      panes().MIN_PANE_WIDTH,
      panes().MIN_PANE_HEIGHT
    );
  }

  /**
   * Moves the pane of `tab` to `zone` of the pane of `target`.
   *
   * @param {MozTabbrowserTab} tab
   * @param {MozTabbrowserTab} target
   * @param {"left"|"right"|"up"|"down"|"swap"} zone
   */
  movePane(tab, target, zone) {
    if (!this.canMovePane(tab, target, zone)) {
      return;
    }
    this.#setLayout(layoutModel().move(this.layout, tab, target, zone));
  }

  /**
   * Whether the pane of `tab` has room to split in `direction`.
   */
  canSplitPane(tab, direction) {
    const { width, height } = gBrowser.tabpanels.getBoundingClientRect();
    return layoutModel().canSplit(
      this.layout,
      tab,
      direction,
      { x: 0, y: 0, width, height },
      panes().MIN_PANE_WIDTH,
      panes().MIN_PANE_HEIGHT
    );
  }

  /**
   * The pane at the left or right edge of the layout.
   *
   * @param {"left"|"right"} side
   */
  edgePane(side) {
    const ids = layoutModel().leafIds(this.layout);
    return side == "left" ? ids[0] : ids.at(-1);
  }

  /**
   * Selects the pane next to the selected one in `direction`.
   */
  focusPane(direction) {
    const next = layoutModel().findNeighbor(
      this.layout,
      gBrowser.selectedTab,
      direction
    );
    if (next) {
      gBrowser.selectedTab = next;
    }
  }

  /**
   * The pane to select when the pane of `tab` closes, or null.
   */
  paneToSelectAfterClose(tab) {
    if (!this.#tabs.includes(tab)) {
      return null;
    }
    // Skip panes that are already closing or gone.
    const M = layoutModel();
    let layout = this.layout;
    for (const other of this.#tabs) {
      if (other !== tab && (other.closing || !other.linkedBrowser)) {
        layout = M.remove(layout, other);
      }
    }
    return M.focusAfterRemove(layout, tab);
  }

  /**
   * Records where the pane of `tab` sits, so reopening the closed tab puts it
   * back beside the same neighbor. Panes are matched by a key kept with each
   * tab's session data, which survives the neighbor closing and reopening.
   *
   * @param {MozTabbrowserTab} tab A member tab that is about to close.
   */
  notePaneClosing(tab) {
    const M = layoutModel();
    const layout = this.layout;
    const path = M.parentPath(layout, tab);
    const neighbor = M.focusAfterRemove(layout, tab);
    if (path === null || !neighbor) {
      return;
    }
    const split = M.nodeAt(layout, path);
    const first = split.first.axis === undefined && split.first.id === tab;
    const sides = split.axis == "row" ? ["left", "right"] : ["up", "down"];
    const direction = first ? sides[0] : sides[1];
    const key = t => {
      let value = SessionStore.getCustomTabValue(t, PANE_KEY);
      if (!value) {
        value = Services.uuid.generateUUID().toString();
        SessionStore.setCustomTabValue(t, PANE_KEY, value);
      }
      return value;
    };
    key(tab);
    SessionStore.setCustomTabValue(
      tab,
      CLOSED_PANE,
      JSON.stringify({ neighbor: key(neighbor), direction })
    );
  }

  /**
   * Sets the ratio of one split in the layout.
   *
   * @param {string} path
   * @param {number} ratio
   * @param {boolean} [persist] Notify session store of the change.
   */
  setLayoutRatio(path, ratio, persist = true) {
    this.#layout = layoutModel().setRatio(this.layout, path, ratio);
    if (this.hasActiveTab) {
      panes().render(this);
    }
    if (persist) {
      this.#notifyLayoutChanged();
    }
  }

  applySerializedLayout(serializedLayout, { notify = false } = {}) {
    if (!serializedLayout || this.#tabs.length < 2) {
      return;
    }
    const M = layoutModel();
    this.#layout = M.mapIds(
      M.deserialize(serializedLayout, [...this.#tabs.keys()]),
      index => this.#tabs[index]
    );
    if (this.hasActiveTab) {
      panes().render(this);
    }
    if (notify) {
      this.#notifyLayoutChanged();
    }
  }

  /**
   * Opens the address bar over a visible pane as a command bar.
   *
   * @param {MozTabbrowserTab} [tab] The pane's tab; the selected tab if unset.
   * @returns {boolean} Whether the command bar opened.
   */
  focusLocation(tab = gBrowser.selectedTab) {
    return !!Panes?.focusLocation(tab);
  }

  /**
   * Marks the pane that a folded split shows: the pane the user last
   * selected, so the split keeps its icon after the user leaves it.
   *
   * @param {MozTabbrowserTab} [tab]
   */
  #setFoldShown(tab) {
    for (const other of this.tabs) {
      other.toggleAttribute("foldshown", other === tab);
    }
  }

  /**
   * A click on the split itself, outside its tabs, is a click on the pane
   * count of the collapsed sidebar. It folds or unfolds the split.
   *
   * @param {MouseEvent} event
   */
  on_click(event) {
    if (event.target !== this || event.button != 0) {
      return;
    }
    this.toggleAttribute("unfolded");
  }

  /**
   * @param {CustomEvent} event
   */
  on_TabSelect(event) {
    const wasActive = this.hasActiveTab;
    let tab = /** @type {MozTabbrowserTab} */ (event.target);
    this.hasActiveTab = tab.splitview === this;
    if (this.hasActiveTab) {
      this.#setFoldShown(event.target);
      this.#activate();
      // This check ensures we don't call suspend for every tab selection
      // or for a selected tab in a splitview that is being dragged to another window,
      // as this event fires as part of updateCurrentBrowser.
    } else if (wasActive && !event.detail.previousTabInAdoptedSplitView) {
      this.#suspend();
    }
  }
}

customElements.define("tab-split-view-wrapper", MozTabSplitViewWrapper);
