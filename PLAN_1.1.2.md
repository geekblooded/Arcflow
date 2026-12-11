# Arcflow v1.1.2 — Implementation Context & Approved Plan

> **How to use this file:** Share or `@`-mention this file at the start of a new chat thread to begin implementing **Arcflow v1.1.2** immediately. All decisions below are **approved and locked in**.

---

## Project & Guardrails
- **Workspace:** `/Users/gauravsathe/Work/Upgrade Chrome`
- **Target Version:** **`1.1.2`** (bump `manifest.json` to `"1.1.2"` and package final ZIP as `store-submission/arcflow-1.1.2.zip`).
- **Core Guardrails:**
  - Keep explicit popup activation + full-screen Arc mode intact.
  - Keep Chrome's native New Tab page intact.
  - Do **not** add new user-warning permissions to `manifest.json`.
  - **Per-window tabs (Approved):** Each Chrome window's sidebar must display **only tabs belonging to that window** (`tab.windowId === currentWindowId`).

---

## Approved Tasks (7 Items)

### 1. Shared Cross-Tab Sidebar State & Canonical Per-Window Ordering
- **Problem:** Each tab runs an isolated `content/command-palette.js` instance. `collapsedFolders` (`new Set()`) and `scrollTop` live only in per-tab memory, `broadcastTabsUpdated()` only messages `active: true` tabs (causing stale-layout flashes on tab switch), and `customTabFolderAssignment = new Map()` in `background/service-worker.js` is wiped when MV3 suspends the service worker.
- **Changes (`background/service-worker.js` + `content/command-palette.js`):**
  - Persist `collapsedFolders` globally in `chrome.storage.local` (`arcflowCollapsedFolders`) and sync with `chrome.tabGroups.update(groupId, { collapsed })` via a new `DIA_SET_FOLDER_COLLAPSED` message handler.
  - Persist sidebar `scrollTop` per window in `chrome.storage.session` (`arcflowSidebarScrollByWindow`) via a debounced `DIA_SET_SIDEBAR_SCROLL` message handler.
  - Include `collapsedFolders` and `sidebarScrollTop` in `buildSidebarPayload(activeTabId, windowId)`.
  - Scope `getEnrichedOpenTabs(windowId)` to the **current window** (`chrome.tabs.query({ windowId })`), sort tabs strictly by `t.index`, sort folders by their lowest child tab `index`, and remove the volatile `customTabFolderAssignment = new Map()`.
  - Broadcast `DIA_TABS_UPDATED` to **all injectable tabs in the affected window** (not just `active: true`) + re-sync on `document.addEventListener('visibilitychange', ...)` when a tab becomes visible.

---

### 2. Instant Drag-and-Drop Into Folders
- **Problem:** Dragging a tab into a folder currently requires aiming specifically between/onto existing child tabs inside the folder instead of dropping anywhere on the folder header or body.
- **Changes (`content/command-palette.js`):**
  - Attach `dragenter`, `dragover` (`e.preventDefault(); e.dataTransfer.dropEffect = 'move'`), and `drop` handlers directly on both `groupHdr` and `folderWrap` with a clear full-folder `.is-drop-target` highlight.
  - Dropping a dragged tab anywhere on the folder header or body immediately calls `moveSidebarTab(draggedId, bucket.groupId, bucket.windowId)`—working cleanly on both open and collapsed folders.

---

### 3. Icon-Based Multi-Select Actions & Arc Active Folder Styling
- **Problem:** Multi-select bulk bar buttons (`Copy`, `Folder`, `Archive`, `×`) use text labels instead of icons, and active/expanded folder headers need a cleaner Arc-style visual treatment.
- **Changes (`content/command-palette.js`):**
  - In `renderBulkSelectionBar()`, replace text buttons with crisp **Iconly SVG icon buttons** (`copy`, `folder`, `archive`, `close`) with `title` / `aria-label` tooltips.
  - Refine active/expanded folder headers (`.dia-sb-folder` / `.dia-sb-group-header`) with a subtle Arc-style tinted surface highlight, clean count badge, and balanced hover affordances.

---

### 4. Fix Left/Right Page Content Cropping & 5. Fix Infinite Scroll / Blank / Overlapping Long Pages (Twitter/X, Dribbble, etc.)
- **Root Cause (`styles/dia-frame.css` lines 140–170):**
  ```css
  html[data-dia-bezel-active="true"][data-dia-inset-content="true"]:not([data-dia-edge-to-edge="true"]) body {
    height: calc(100vh - 2 * var(--dia-bezel-size)) !important;
    overflow: auto !important;
    transform: translateZ(0) !important;
  }
  ```
  - `height: calc(100vh - ...)` + `overflow: auto` on `<body>` traps scrolling inside `<body>` so `window.scrollY` stays `0` forever—breaking Twitter/X, Dribbble, and other virtualized/infinite-scroll feeds after 6–7 posts and causing blank/overlapping screens.
  - `transform: translateZ(0)` on `<body>` turns `<body>` into a containing block for all `position: fixed` elements, breaking fixed headers, sticky bars, and drawers.
  - Shifting only `body { margin-left }` leaves `position: fixed; left: 0; width: 100vw` elements cropped under the pinned sidebar and right bezel.
- **Changes (`styles/dia-frame.css`):**
  - **Remove** `height: calc(100vh - ...)`, `overflow: auto`, and `transform: translateZ(0)` from `body`.
  - Keep `window` / `document.documentElement` as the sole native document scroller so `window.scrollY`, `IntersectionObserver`, and `position: fixed/sticky` behave identically to stock Chrome.
  - Apply sidebar & bezel inset cleanly via `html` padding (`padding-left: var(--dia-sidebar-pinned-width)` when pinned, `padding-right: var(--dia-bezel-size)` when bezel is active and not edge-to-edge, `box-sizing: border-box`) with `body { margin-left: 0 !important; width: 100% !important; max-width: 100% !important; }`.

---

### 6. Arc-Style Mini Media Player Card & Inline Tab Audio Icon Size
- **Problem:** Current audio tray is a plain text row with a tiny volume icon, and the inline tab audio icon (`13px`) is much smaller than the close (`×`) icon.
- **Changes (`content/command-palette.js` + `background/service-worker.js`):**
  - Redesign `.dia-sb-audio-tray` as a crisp Arc-style floating card above the sidebar footer:
    - **Top row:** Site favicon + `▶` indicator + scrolling track/tab title (click to jump to tab) + `×` close button.
    - **Bottom row:** Control bar with **Jump to Tab**, **Prev (`⏮`)**, **Play/Pause (`⏸`/`▶`)**, **Next (`⏭`)**, and **Mute/Unmute (`🔊`/`🔇`)** buttons.
  - Add `DIA_MEDIA_CONTROL` in `background/service-worker.js` using `chrome.scripting.executeScript` for best-effort `playPause` / `prev` / `next` on HTML5 `<video>`/`<audio>` elements (gracefully keeping Mute/Unmute & Jump-to-Tab 100% reliable on all sites).
  - Resize `.dia-sb-tab-audio-btn` and its SVG icon to match `.dia-sb-tab-close` (`24px` button / `18px–20px` icon).

---

### 7. Fix Command Bar Refusing Keyboard Input After Idle
- **Problem:** After being idle on a tab, opening the Command Bar (`⌘K` / `+`) shows the blinking cursor in `inputEl`, but typing produces no characters until switching to another tab.
- **Root Cause (`content/command-palette.js`):**
  1. `inputEl.focus()` currently runs inside `requestAnimationFrame` *after* `await refreshSidebarTabs()` (losing the synchronous user-gesture focus window).
  2. `inputEl` does not call `e.stopPropagation()` on normal character `keydown` / `keypress` / `keyup` events, allowing host sites with global shortcut listeners (Twitter/X, GitHub, Gmail, Dribbble) to intercept and `preventDefault()` keystrokes.
- **Changes (`content/command-palette.js`):**
  - Call `inputEl.focus()` **synchronously** inside `openPalette()` *before* `await refreshSidebarTabs()`, plus a `requestAnimationFrame` + `setTimeout(30)` focus safeguard.
  - Call `e.stopPropagation()` on `keydown`, `keypress`, and `keyup` inside `inputEl` and `modalEl` for all typing keys.
  - While `isOpen` is `true`, redirect printable keystrokes back to `inputEl` if `shadow.activeElement !== inputEl`.

---

## Verification Checklist
1. **Syntax:**
   ```bash
   node -c background/service-worker.js && node -c content/fullscreen-frame.js && node -c content/command-palette.js && node -c popup/popup.js && python3 -m json.tool manifest.json > /dev/null
   ```
2. **Backend Integration Tests:** Verify `DIA_SET_FOLDER_COLLAPSED`, `DIA_SET_SIDEBAR_SCROLL`, per-window `DIA_GET_SIDEBAR_STATE`, `DIA_MOVE_TAB_TO_FOLDER` (header drop), and `DIA_MEDIA_CONTROL`.
3. **DOM Runtime Harness:** Verify `content/command-palette.js` boots with zero errors, `openPalette()` focuses synchronously and stops keystroke propagation, and `⌘S` toggles cleanly.
4. **Manual Chrome Checks:**
   - Collapse folders & scroll in Tab A → switch to Tab B → identical folder state, scroll position, zero flash.
   - Drag tab onto collapsed/open folder header → drops immediately into folder.
   - Scroll 20+ posts on Twitter/X & Dribbble with pinned sidebar → smooth infinite scroll, zero blanking, zero overlap, zero left/right cropping.
   - Play YouTube & switch tabs → Arc-style Mini Media Player card appears above footer; inline tab volume icon matches close icon size.
   - Stay idle on GitHub / Twitter/X → press `⌘K` → type immediately with zero dropped keystrokes.
5. **Packaging:** Bump `manifest.json` to `1.1.2` and build `store-submission/arcflow-1.1.2.zip`.
