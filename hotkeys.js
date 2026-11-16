// Spotlight — the shortcuts set on the settings page, shared by the content
// scripts, the popup and the settings page.
//
// Only drawing is here: it's a key held down on the page, which Chrome's
// commands can't do. Toggling the spotlight and arming cues are
// chrome.commands, which work wherever focus is (the page only gets keys
// while it has focus, and closing the popup leaves focus in Chrome's
// toolbar); users set those at chrome://extensions/shortcuts.
//
// A shortcut is { code, alt, shift, ctrl, meta }, or null for none. It's
// matched on e.code (the physical key), since Option changes e.key on macOS
// (⌥D types "∂"). They're stored together under `hotkeys` in local storage.

// `var`, not `const`: as a content script this may run again in the same
// page (re-injected), and redeclaring a const would throw.
// eslint-disable-next-line no-var
var Hotkeys = (() => {
  const ACTIONS = {
    draw: 'Draw (hold)',
  };
  const DEFAULTS = {
    draw: { code: 'KeyD', alt: true, shift: false, ctrl: false, meta: false },
  };
  const MODIFIER_CODES = /^(Alt|Shift|Control|Meta|OS)(Left|Right)?$/;
  const NAMES = {
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`',
  };
  const isMac = /Mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');

  const valid = (hk) => !!hk && typeof hk.code === 'string' && !MODIFIER_CODES.test(hk.code);

  // Stored shortcuts, with defaults for any never set (null stays null: cleared).
  function resolve(stored) {
    const out = {};
    for (const action of Object.keys(DEFAULTS)) {
      const hk = stored?.[action];
      out[action] = hk === null ? null : valid(hk) ? { ...hk } : { ...DEFAULTS[action] };
    }
    return out;
  }

  const load = async () => resolve((await chrome.storage.local.get('hotkeys')).hotkeys);

  const matches = (hk, e) => !!hk && e.code === hk.code
    && e.altKey === !!hk.alt && e.shiftKey === !!hk.shift && e.ctrlKey === !!hk.ctrl && e.metaKey === !!hk.meta;

  // The shortcut a keydown would set, or null while only modifiers are held.
  const fromEvent = (e) => (MODIFIER_CODES.test(e.code) ? null
    : { code: e.code, alt: e.altKey, shift: e.shiftKey, ctrl: e.ctrlKey, meta: e.metaKey });

  // Without Ctrl, Alt or ⌘, a shortcut would fire while typing (F-keys are fine).
  const needsModifier = (hk) => !hk.alt && !hk.ctrl && !hk.meta && !/^F\d+$/.test(hk.code);

  const same = (a, b) => !!a && !!b && a.code === b.code
    && !!a.alt === !!b.alt && !!a.shift === !!b.shift && !!a.ctrl === !!b.ctrl && !!a.meta === !!b.meta;

  function keyName(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit\d$/.test(code)) return code.slice(5);
    if (/^Numpad/.test(code)) return `Num${code.slice(6)}`;
    return NAMES[code] || code;
  }

  // "⌥⇧S" on a Mac, "Alt+Shift+S" elsewhere.
  function format(hk) {
    if (!hk) return '';
    const key = keyName(hk.code);
    if (isMac) return `${hk.ctrl ? '⌃' : ''}${hk.alt ? '⌥' : ''}${hk.shift ? '⇧' : ''}${hk.meta ? '⌘' : ''}${key}`;
    return [hk.ctrl && 'Ctrl', hk.alt && 'Alt', hk.shift && 'Shift', hk.meta && 'Win', key].filter(Boolean).join('+');
  }

  return { ACTIONS, DEFAULTS, resolve, load, matches, fromEvent, needsModifier, same, format };
})();
