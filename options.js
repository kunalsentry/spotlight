// Spotlight — settings page: keyboard shortcuts and the cue manager. Each cue
// is edited with the same editor as the popup's Cues tab (cue-editor.js).
// Testing and redrawing need the cue's page, so they're only in the popup.

const $ = (id) => document.getElementById(id);
const openIds = new Set(); // editors left open survive a re-render

async function render() {
  const cues = await CueStore.all();
  const list = $('list');
  for (const ed of list.querySelectorAll('details[open]')) openIds.add(ed.dataset.id);
  list.textContent = '';
  if (!cues.length) {
    list.innerHTML = '<div class="empty">No cues yet. Open the Spotlight popup on a page, go to <b>Cues</b> and click <b>Record cue</b>.</div>';
    return;
  }
  // Grouped by site.
  const groups = new Map();
  for (const cue of cues) {
    const host = !cue.page.hostname || cue.page.hostname.trim() === '*' ? 'Any site' : cue.page.hostname.trim();
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(cue);
  }
  for (const [host, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const h = document.createElement('h2');
    h.textContent = host;
    list.append(h);
    for (const cue of group) {
      const ed = CueEditor.create(cue, { deleted: render });
      ed.dataset.id = cue.id;
      ed.open = openIds.has(cue.id);
      ed.addEventListener('toggle', () => { if (ed.open) openIds.add(cue.id); else openIds.delete(cue.id); });
      list.append(ed);
    }
  }
}

function say(text) {
  $('message').textContent = text;
  setTimeout(() => { if ($('message').textContent === text) $('message').textContent = ''; }, 4000);
}

$('export').addEventListener('click', async () => {
  const blob = new Blob([JSON.stringify({ spotlightCues: 1, cues: await CueStore.all() }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `spotlight-cues-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

// Imported cues replace ones with the same id, and are added otherwise.
$('import').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const incoming = (Array.isArray(data) ? data : data.cues || []).filter(CueEditor.isCue);
    if (!incoming.length) throw new Error('no cues');
    await CueStore.add(incoming);
    say(`Imported ${incoming.length} cue${incoming.length === 1 ? '' : 's'}.`);
  } catch {
    say('That file doesn’t contain any Spotlight cues.');
  }
});

// Re-render when cues are added or removed elsewhere (recorded, imported,
// deleted in the popup), but not for edits, so an editor keeps its focus.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.cues) return;
  const ids = (list) => (list || []).map((c) => c.id).join();
  if (ids(changes.cues.newValue) !== ids(changes.cues.oldValue)) render();
});

// ------------------------------------------------------------- shortcuts
//
// Spotlight and cues are Chrome commands, which only the user can rebind (at
// chrome://extensions/shortcuts), so they're shown with a link there. The
// draw shortcut is recorded here.

const COMMANDS = { 'toggle-spotlight': 'Toggle spotlight', 'toggle-cues': 'Arm or disarm cues' };
let commands = [];
let hotkeys = Hotkeys.resolve();
let listening = null; // the action whose shortcut is being recorded

const openBrowserShortcuts = () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });

function sayKeys(text) {
  $('keysMessage').textContent = text;
  setTimeout(() => { if ($('keysMessage').textContent === text) $('keysMessage').textContent = ''; }, 4000);
}

function row(label, ...controls) {
  const el = document.createElement('div');
  el.className = 'key-row';
  const name = document.createElement('span');
  name.textContent = label;
  el.append(name, ...controls);
  return el;
}

function renderKeys() {
  const box = $('keys');
  box.textContent = '';
  for (const [name, label] of Object.entries(COMMANDS)) {
    const key = commands.find((c) => c.name === name)?.shortcut;
    const chip = document.createElement('button');
    chip.className = `rec${key ? '' : ' empty'}`;
    chip.textContent = key || 'None';
    chip.title = 'Set in Chrome’s shortcut settings';
    chip.addEventListener('click', openBrowserShortcuts);
    const change = document.createElement('button');
    change.className = 'reset';
    change.textContent = 'Change';
    change.title = 'Opens chrome://extensions/shortcuts';
    change.addEventListener('click', openBrowserShortcuts);
    box.append(row(label, chip, change));
  }
  for (const [action, label] of Object.entries(Hotkeys.ACTIONS)) {
    const rec = document.createElement('button');
    rec.className = 'rec';
    rec.dataset.action = action;
    const hk = hotkeys[action];
    if (listening === action) {
      rec.textContent = 'Press keys…';
      rec.classList.add('listening');
    } else {
      rec.textContent = hk ? Hotkeys.format(hk) : 'None';
      rec.classList.toggle('empty', !hk);
    }
    rec.title = 'Click, then press the new shortcut';
    rec.addEventListener('click', () => {
      listening = listening === action ? null : action;
      renderKeys();
      if (listening) box.querySelector(`[data-action="${action}"]`).focus();
    });
    rec.addEventListener('blur', () => {
      // A re-render removes this button, which can blur it; that's not a cancel.
      if (listening !== action || !rec.isConnected) return;
      listening = null;
      renderKeys();
    });
    const reset = document.createElement('button');
    reset.className = 'reset';
    reset.textContent = 'Reset';
    reset.title = `Back to ${Hotkeys.format(Hotkeys.DEFAULTS[action])}`;
    reset.hidden = Hotkeys.same(hk, Hotkeys.DEFAULTS[action]);
    reset.addEventListener('click', () => assign(action, { ...Hotkeys.DEFAULTS[action] }));
    box.append(row(label, rec, reset));
  }
}

function assign(action, hk) {
  listening = null;
  hotkeys[action] = hk;
  chrome.storage.local.set({ hotkeys }); // content scripts listen and update live
  renderKeys();
}

// Capture phase, so the keys never reach anything else on the page.
window.addEventListener('keydown', (e) => {
  if (!listening) return;
  e.preventDefault();
  e.stopPropagation();
  const plain = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
  if (plain && e.key === 'Escape') {
    listening = null;
    renderKeys();
    return;
  }
  if (plain && (e.key === 'Backspace' || e.key === 'Delete')) {
    assign(listening, null);
    return;
  }
  const hk = Hotkeys.fromEvent(e);
  if (!hk) return; // only modifiers so far
  if (Hotkeys.needsModifier(hk)) {
    sayKeys('Add Ctrl, Alt/Option or ⌘, so the shortcut doesn’t fire while you type.');
    return;
  }
  // Chrome handles its own shortcuts first, so the page would never see these.
  const taken = commands.find((c) => c.shortcut && c.shortcut.replace(/\s/g, '') === Hotkeys.format(hk));
  if (taken) {
    const what = COMMANDS[taken.name] ? `Chrome’s shortcut to ${COMMANDS[taken.name].toLowerCase()}` : 'a Chrome shortcut';
    sayKeys(`${Hotkeys.format(hk)} is already ${what}, so Chrome would take it first.`);
    return;
  }
  const focused = listening;
  assign(listening, hk);
  $('keys').querySelector(`[data-action="${focused}"]`)?.focus();
}, { capture: true });

$('browserShortcuts').addEventListener('click', (e) => {
  e.preventDefault();
  openBrowserShortcuts();
});

// Coming back from chrome://extensions/shortcuts: show what was set there.
async function loadCommands() {
  commands = await chrome.commands.getAll();
  renderKeys();
}
window.addEventListener('focus', loadCommands);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadCommands(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.hotkeys) return;
  hotkeys = Hotkeys.resolve(changes.hotkeys.newValue);
  renderKeys();
});

Hotkeys.load().then((stored) => { hotkeys = stored; renderKeys(); });
loadCommands();
render();
