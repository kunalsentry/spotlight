# ADR 0002: Esc turns off the spotlight

- **Status:** Accepted (implemented in `content.js`, `onKeyDown` / `onKeyUp`)
- **Date:** 2026-12-18
- **Last updated:** 2026-12-18
- **Issue:** [#2](https://github.com/kunalsentry/spotlight/issues/2)
- **PRs:** [#4](https://github.com/kunalsentry/spotlight/pull/4), [#5](https://github.com/kunalsentry/spotlight/pull/5)

## Context

Users asked to be able to turn off the spotlight with the Esc key. Before this change it could only be
turned off with **⌥S**, the toolbar's **✕**, the popup switch, the right-click menu, or a cue's
ending. Esc is the key people reach for to dismiss an overlay, so it should do the same here.

Things that already use Esc:

- **Recording a cue** (`cues.js`): Esc cancels the recording. `cues.js` and `content.js` both listen
  for `keydown` on `window` in the capture phase, and `content.js` is registered first, so its
  listener runs first.
- **The page itself**: many web apps (Sentry included) close a dialog, drawer or menu on Esc.

### Constraints

- Fast and lightweight: no new listeners, permissions, settings or storage.
- Minimal change, and no conflicts with the open PRs (#1 Instant Zoom, #3 technology hover cards),
  which change `popup.html`, `popup.js`, `manifest.json`, `background.js` and parts of `README.md`.

## Decision

1. **Esc turns the spotlight off in one press**, whether it's following the cursor, placed, being
   dragged or zoomed in. It goes through the existing `setSpotlight(false)`, so it behaves exactly like
   **✕** and **⌥S**: the page zooms back out, a showing cue's spotlight is cleared, and the badge and
   menu update through the existing `reportState` message. Zoom-out-first-then-off was rejected: Esc
   would do different things depending on the zoom.
2. **The page doesn't get that Esc.** When Esc turns the spotlight off, its `keydown` (and its key
   repeats while held) and the matching `keyup` get `preventDefault()` and `stopImmediatePropagation()`.
   One press does one thing: turning off a spotlight over a Sentry drawer doesn't also close the drawer.
   When the spotlight is already off, Esc goes to the page as usual.
3. **Always on, no setting.** A popup toggle was rejected. It's more code and storage for little gain,
   and it would edit the popup files the open PRs also change.
4. **Not handled** (Esc goes to the page, or to `cues.js`, unchanged):
   - while a cue is being recorded (`api.outsidePaused()`). There, `cues.js` cancels the recording,
     which also turns the spotlight off;
   - during IME composition (`e.isComposing`), where Esc cancels the composition;
   - with any modifier held (Shift, Ctrl, Alt/Option, Cmd), so shortcuts that include Esc aren't
     taken over.
5. Discoverability: the toolbar's ✕ tooltip reads "Turn off spotlight (Esc)", and the README mentions
   Esc with ⌥S and ✕.

### Implementation notes

- It reuses the existing `keydown` / `keyup` capture listeners on `window` (the ones for disappearing
  ink). Nothing new is registered.
- `escHeld` records whether the current Esc press turned the spotlight off. It's set on the first
  (non-repeat) `keydown`, so held-key repeats and the release are kept from the page only for that
  press. It's cleared on the release.

## Consequences

- Pages don't see Esc while the spotlight is on. To close a page dialog under the spotlight, press Esc
  twice: the first press turns the spotlight off, the second closes the dialog.
- Esc pressed while focus is inside an iframe (embedded editors, some widgets) doesn't reach the
  spotlight, because the content script only runs in the top frame. ⌥S and ✕ still work. This is
  already true of the ink shortcut.
- A page that listens for Esc on `window` in the capture phase, and was registered before the content
  script (`document_idle`), sees Esc first and may stop it. That's rare. ⌥S and ✕ still work.
- The repo has no automated tests. The change was checked by loading the real `content.js` into a
  page with a stubbed `chrome` API and sending key events (see the PR description).

## Change log

- 2026-12-18: Created (issue #2). One-press off, the Esc is kept from the page, no setting, not while
  recording a cue.
- 2026-12-18: Linked to its PRs (#4, #5), per ADR 0003. No change to the decision.
