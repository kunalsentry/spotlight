// Spotlight — cues.
//
// A cue turns the spotlight on automatically when a specific element is
// clicked on a page whose URL matches a pattern, placed over a recorded area.
// Cues only run while armed (a per-browser-session switch kept by the service
// worker). After a cue places it, the spotlight is an ordinary placed
// spotlight; content.js does the drawing, through globalThis.__spotlight.
//
// Elements are identified by a fingerprint: a list of strategies (a CSS
// selector, optionally plus an accessible name), each of which matched exactly
// that one element when the cue was recorded. The first strategy that still
// finds exactly one element wins.
//
// The spotlight's area is stored relative to an anchor element (or the
// viewport), one rule per axis, so it adapts to other window sizes:
//   stretch  both edges follow the anchor's edges (a = inset from the start
//            edge, b = from the end edge; negative = outside the anchor)
//   start    fixed size, `inset` from the anchor's start edge
//   end      fixed size, `inset` from the anchor's end edge
//   center   fixed size, `offset` from the anchor's centre
// A cue whose two axes both stretch simply fits its anchor, plus padding.
//
// Its triggers and ends (each a list; any one counts) are described in
// cue-model.js, which also converts cues saved by earlier versions.

(() => {
  'use strict';

  const api = globalThis.__spotlight;
  if (!api) return; // content.js didn't start (shouldn't happen)

  const TEARDOWN_EVENT = 'spotlight:teardown';
  const PENDING_KEY = 'spotlight:pendingCue';  // a cue whose click loaded a new page
  const RECORDING_KEY = 'spotlight:recording'; // a recording whose trigger click loaded a new page
  const PENDING_MAX_AGE = 10000;  // ms
  const RECORDING_MAX_AGE = 30000;
  const FIT_TOLERANCE = 24;       // px: an edge this close to the anchor's edge follows it
  const POLL_MS = 50;             // how often to look for the anchor while a cue runs
  const STABLE_POLLS = 3;         // its box must stay put this many polls in a row
  const DEFAULT_TIMEOUT = 3000;
  const TEST_ATTRS = ['data-test-id', 'data-testid', 'data-test', 'data-cy', 'data-qa'];
  // TEMP: explain failed element picks: the reason on the HUD, and every
  // strategy tried (with match counts) in the page's DevTools console.
  const PICK_DEBUG = true;
  const INTERACTIVE = 'a[href], button, input, select, textarea, summary, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="treeitem"], [onclick]';

  let cues = [];
  let armed = false;
  let run = null;      // the cue being carried out: { cue, timer, ... }
  let shown = null;    // the cue whose spotlight is on now: { cue, timer }
  let rec = null;      // recording state: { step, trigger, name, page }
  let ui = null;       // recording bar and picker highlight

  // ------------------------------------------------------------ fingerprints

  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();

  // Elements whose visible text is their name (buttons, links, tabs,
  // headings...). Other elements are only named by aria-label/title, so name
  // matching never has to read the text of every <div> on the page.
  const NAMED_BY_TEXT = `${INTERACTIVE}, h1, h2, h3, h4, h5, h6, [role="heading"], li, td, th`;

  // Close enough to an accessible name for matching: the label a person sees.
  function accName(el) {
    const label = el.getAttribute('aria-label');
    if (label) return clean(label).slice(0, 80);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const text = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(' ');
      if (clean(text)) return clean(text).slice(0, 80);
    }
    const sources = [el.getAttribute('title'), el.getAttribute('alt'), el.getAttribute('placeholder')];
    if (el.matches(NAMED_BY_TEXT)) sources.unshift(el.textContent);
    for (const text of sources) {
      if (clean(text)) return clean(text).slice(0, 80);
    }
    return '';
  }

  // A short label for showing an element to a person (not used for matching).
  function describe(el) {
    const testAttr = TEST_ATTRS.find((a) => el.hasAttribute(a));
    const heading = el.querySelector('h1, h2, h3, h4, [role="heading"]');
    const text = accName(el) || (testAttr && el.getAttribute(testAttr)) || (stableId(el.id) && el.id) || clean(heading?.textContent) || clean(el.textContent);
    return (text || el.localName).slice(0, 40);
  }

  // Ids that look generated (React useId, Ember, hashes, long numbers) change
  // between page loads, so they're not used.
  const stableId = (id) => !!id && /^[A-Za-z][\w-]*$/.test(id) && !/\d{3,}|[0-9a-f]{8,}|^(ember|react|radix|headlessui|mui|rc-|downshift)/i.test(id);

  function roleSelector(el) {
    const role = el.getAttribute('role');
    return role ? `[role="${CSS.escape(role)}"]` : el.localName;
  }

  // nth-of-type path up from the nearest ancestor with a stable id or test id
  // (`anchored`), or all the way from <html>, which always finds just this
  // element (for when the anchoring ancestor itself isn't unique).
  function cssPath(el, anchored = true) {
    const parts = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      const testAttr = anchored && TEST_ATTRS.find((a) => node.hasAttribute(a));
      if (node !== el && testAttr) { parts.unshift(`[${testAttr}="${CSS.escape(node.getAttribute(testAttr))}"]`); break; }
      if (anchored && node !== el && stableId(node.id)) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
      let part = node.localName;
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.localName === node.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
    }
    return parts.join(' > ');
  }

  // Hidden duplicates (a collapsed and an expanded sidebar, desktop and
  // mobile copies of a toolbar) don't count when a visible one matches.
  const isVisible = (el) => (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0);

  function queryAll(strategy) {
    let found;
    try { found = [...document.querySelectorAll(strategy.sel)]; } catch { return null; } // invalid selector
    return strategy.name == null ? found : found.filter((el) => accName(el) === strategy.name);
  }

  function query(strategy) {
    const found = queryAll(strategy) ?? [];
    return found.length > 1 ? found.filter(isVisible) : found;
  }

  // Every strategy that finds exactly this element, best first. Empty when
  // the element can't be told apart from others. `explain`: log why not.
  function fingerprint(el, { explain = false } = {}) {
    const name = accName(el);
    const testAttr = TEST_ATTRS.find((a) => el.hasAttribute(a));
    const testSel = testAttr && `[${testAttr}="${CSS.escape(el.getAttribute(testAttr))}"]`;
    const candidates = [];
    if (testSel) candidates.push({ kind: 'test id', sel: testSel });
    if (stableId(el.id)) candidates.push({ kind: 'id', sel: `#${CSS.escape(el.id)}` });
    if (name) {
      if (testSel) candidates.push({ kind: 'test id + name', sel: testSel, name });
      const roleSel = roleSelector(el);
      if (el.getAttribute('role') || !['div', 'span'].includes(roleSel)) candidates.push({ kind: 'role + name', sel: roleSel, name });
      if (el.getAttribute('role') && !['div', 'span'].includes(el.localName)) candidates.push({ kind: 'tag + name', sel: el.localName, name });
    }
    const path = cssPath(el);
    candidates.push({ kind: 'path', sel: path });
    const fullPath = cssPath(el, false);
    if (fullPath !== path) candidates.push({ kind: 'full path', sel: fullPath });
    const unique = candidates.filter((s) => {
      const found = query(s);
      return found.length === 1 && found[0] === el;
    });
    if (!unique.length && explain && PICK_DEBUG) report(el, candidates);
    return unique.slice(0, 4);
  }

  // TEMP (PICK_DEBUG): why an element couldn't be identified.
  function whyNot(el, candidates) {
    if (!el.isConnected) return 'it was removed from the page as you clicked (the page re-rendered it)';
    if (el.getRootNode() !== document) return 'it’s inside a shadow root, which selectors can’t reach';
    const counts = candidates.map((s) => query(s));
    if (counts.every((f) => f.length > 1)) return `${Math.min(...counts.map((f) => f.length))}+ visible elements look the same`;
    if (counts.every((f) => !f.includes(el))) return 'none of its selectors find it again';
    return 'every selector finds a different or extra element';
  }

  function report(el, candidates) {
    const reason = whyNot(el, candidates);
    /* eslint-disable no-console */
    console.groupCollapsed(`[Spotlight cues] Can’t identify element: ${reason}`);
    console.log('Element:', el, { connected: el.isConnected, inShadowRoot: el.getRootNode() !== document, visible: isVisible(el), tag: el.localName, id: el.id, attributes: [...el.attributes].map((a) => `${a.name}="${a.value.slice(0, 60)}"`) });
    console.table(candidates.map((s) => {
      const all = queryAll(s);
      const found = query(s);
      return {
        kind: s.kind,
        selector: s.sel,
        name: s.name ?? '',
        matches: all == null ? 'invalid selector' : all.length,
        visibleMatches: all == null ? '' : all.filter(isVisible).length,
        includesElement: !!all?.includes(el),
        used: found.length === 1 && found[0] === el,
      };
    }));
    console.groupEnd();
    /* eslint-enable no-console */
    lastFailure = reason;
  }
  let lastFailure = '';

  // The element a fingerprint identifies now, or null.
  function resolve(fp) {
    for (const strategy of fp || []) {
      const found = query(strategy);
      if (found.length === 1) return found[0];
    }
    return null;
  }

  // ------------------------------------------------------------- page match

  // Wildcard rules are in CueModel.pagePattern.
  const pageMatches = (cue) => CueModel.pageMatches(cue.page, location.href);

  // Suggest a pattern from the current URL: segments that look like ids or
  // slugs (numbers, hashes, uuids, and whatever follows organizations/,
  // projects/ and the like) become named wildcards.
  function suggestPage() {
    const segs = location.pathname.split('/');
    const used = new Set();
    const name = (base) => {
      let n = base;
      for (let i = 2; used.has(n); i++) n = `${base}${i}`;
      used.add(n);
      return `:${n}`;
    };
    const OWNERS = { organizations: 'org', orgs: 'org', projects: 'project', teams: 'team', users: 'user', accounts: 'account', workspaces: 'workspace' };
    const out = segs.map((seg, i) => {
      if (!seg) return seg;
      const prev = segs[i - 1];
      if (OWNERS[prev]) return name(OWNERS[prev]);
      if (/^\d+$/.test(seg) || /^[0-9a-f]{8,}$/i.test(seg) || /^[0-9a-f-]{32,36}$/i.test(seg) || (/\d/.test(seg) && /[a-z]/i.test(seg) && seg.length >= 12)) return name('id');
      return seg.replace(/[:*?+(){}\\]/g, (c) => `\\${c}`);
    });
    return { hostname: location.hostname, pathname: out.join('/') || '/' };
  }

  // ------------------------------------------------------------ geometry

  function pageRect(r) {
    const { ox, oy, s } = api.view();
    return { l: (r.left - ox) / s, t: (r.top - oy) / s, r: (r.right - ox) / s, b: (r.bottom - oy) / s };
  }

  const viewportRect = () => ({ l: 0, t: 0, r: innerWidth, b: innerHeight });

  // One axis of a spotlight [s0, s1] inside a container [c0, c1].
  function axisRule(s0, s1, c0, c1, canStretch) {
    const a = s0 - c0;
    const b = c1 - s1;
    if (canStretch && Math.abs(a) <= FIT_TOLERANCE && Math.abs(b) <= FIT_TOLERANCE) return { pin: 'stretch', a: Math.round(a), b: Math.round(b) };
    const size = Math.round(s1 - s0);
    const offset = (s0 + s1) / 2 - (c0 + c1) / 2;
    if (Math.abs(offset) <= FIT_TOLERANCE) return { pin: 'center', offset: Math.round(offset), size };
    return a <= b ? { pin: 'start', inset: Math.round(a), size } : { pin: 'end', inset: Math.round(b), size };
  }

  function applyAxis(rule, c0, c1) {
    switch (rule.pin) {
      case 'stretch': return [c0 + rule.a, c1 - rule.b];
      case 'start': return [c0 + rule.inset, c0 + rule.inset + rule.size];
      case 'end': return [c1 - rule.inset - rule.size, c1 - rule.inset];
      default: { const m = (c0 + c1) / 2 + rule.offset; return [m - rule.size / 2, m + rule.size / 2]; }
    }
  }

  // The spotlight rect (page coordinates) for a cue, from its anchor's box
  // now (a getBoundingClientRect(), measured through the zoom if any).
  function cueRect(spec, anchorBox) {
    const c = anchorBox ? pageRect(anchorBox) : viewportRect();
    const [x0, x1] = applyAxis(spec.x, c.l, c.r);
    let [y0, y1] = applyAxis(spec.y, c.t, c.b);
    if (spec.shape === 'circle') { // a circle keeps its width as its height
      const m = (y0 + y1) / 2;
      [y0, y1] = [m - (x1 - x0) / 2, m + (x1 - x0) / 2];
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  const isOurs = (el) => el?.localName === 'spotlight-overlay';

  // Pick what the recorded spotlight (page rect R) should be anchored to:
  //  1. an element it fits (each edge within FIT_TOLERANCE), so it follows
  //     that element's size;
  //  2. else the smallest element that contains it;
  //  3. else the viewport.
  // Only elements that can be found again (a non-empty fingerprint) count.
  function chooseAnchor(R, shapeName) {
    const { ox, oy, s } = api.view();
    const sx = ox + s * (R.l + R.r) / 2;
    const sy = oy + s * (R.t + R.b) / 2;
    const deepest = document.elementsFromPoint(sx, sy).find((el) => !isOurs(el));
    const chain = [];
    for (let el = deepest; el && el !== document.body && el !== document.documentElement; el = el.parentElement) chain.push(el);

    const box = shapeName !== 'circle';
    let best = null;
    if (box) {
      for (const el of chain) {
        const P = pageRect(el.getBoundingClientRect());
        const d = [R.l - P.l, R.t - P.t, P.r - R.r, P.b - R.b].map(Math.abs);
        if (Math.max(...d) > FIT_TOLERANCE) continue;
        const score = d.reduce((x, y) => x + y, 0);
        if (best && best.score <= score) continue;
        const fp = fingerprint(el);
        if (fp.length) best = { el, fp, P, score };
      }
      if (best) return best;
    }
    for (const el of chain) {
      const P = pageRect(el.getBoundingClientRect());
      if (P.l > R.l + 1 || P.t > R.t + 1 || P.r < R.r - 1 || P.b < R.b - 1) continue;
      const fp = fingerprint(el);
      if (fp.length) return { el, fp, P };
    }
    return null;
  }

  // ------------------------------------------------------------ running cues

  function stopRun() {
    if (!run) return;
    clearTimeout(run.timer);
    run = null;
  }

  // Wait for the anchor to exist and stop moving (a drawer sliding in, a
  // zoom finishing), scroll it into view if needed, then place. A spotlight
  // that's already on stays on, zoomed or not, and glides to the new area
  // (or stays put if it's already there; see glideTo in content.js).
  // `ending`: the click that started this also ended the cue showing now, so
  // if this one can't be shown, that spotlight still turns off.
  function runCue(cue, { ending = false } = {}) {
    stopRun();
    const spec = cue.spotlight;
    const r = { cue, last: null, stable: 0, scrolled: false, deadline: performance.now() + (spec.timeoutMs || DEFAULT_TIMEOUT) };
    run = r;
    const poll = () => {
      if (run !== r) return;
      const anchor = spec.anchor ? resolve(spec.anchor) : null;
      const box = anchor?.getBoundingClientRect();
      if (spec.anchor && (!box || box.width < 1 || box.height < 1)) return retry('Cue: its target isn’t on the page at this window size');
      const key = box ? `${box.left},${box.top},${box.width},${box.height}` : `${innerWidth},${innerHeight}`;
      r.stable = key === r.last ? r.stable + 1 : 0;
      r.last = key;
      if (r.stable < STABLE_POLLS) return retry();
      const rect = cueRect(spec, box);
      if (anchor && spec.scroll !== false && !r.scrolled && (rect.y < 0 || rect.y + rect.h > innerHeight || rect.x < 0 || rect.x + rect.w > innerWidth)) {
        // Scroll only at the normal view: zoom out first, then measure again.
        const v = api.view();
        if (v.s !== 1 || v.ox || v.oy) {
          api.setZoom(false);
          r.stable = 0;
          return retry();
        }
        r.scrolled = true;
        r.stable = 0;
        r.deadline += 1500;
        anchor.scrollIntoView({ block: rect.h > innerHeight ? 'start' : 'nearest', inline: 'nearest', behavior: 'smooth' });
        return retry();
      }
      // Present but out of sight (a closed drawer parked off-screen, or a
      // spot scrolling couldn't reach): showing it would spotlight nothing.
      const seen = Math.max(0, Math.min(rect.x + rect.w, innerWidth) - Math.max(rect.x, 0)) * Math.max(0, Math.min(rect.y + rect.h, innerHeight) - Math.max(rect.y, 0));
      if (seen < 0.5 * rect.w * rect.h) return retry('Cue: its target is off-screen');
      run = null;
      clearPending();
      api.place(rect, { shape: spec.shape || 'rounded', zoom: !!spec.zoom });
      setShown(cue);
    };
    const retry = (failure) => {
      if (performance.now() > r.deadline) {
        run = null;
        clearPending();
        if (ending) api.setSpotlight(false);
        api.showHud(failure || 'Cue: couldn’t find its target', 2200);
        return;
      }
      r.timer = setTimeout(poll, POLL_MS);
    };
    r.timer = setTimeout(poll, POLL_MS);
  }

  // ------------------------------------------------------------ ending cues

  function setShown(cue) {
    clearShown();
    shown = { cue, timer: 0 };
    // The soonest of its timer ends, if any.
    const ms = Math.min(...cue.ends.filter((end) => end.on === 'timer' && end.ms > 0).map((end) => end.ms));
    if (Number.isFinite(ms)) {
      const mine = shown;
      shown.timer = setTimeout(() => { if (shown === mine) api.setSpotlight(false); }, ms);
    }
  }

  function clearShown() {
    if (!shown) return;
    clearTimeout(shown.timer);
    shown = null;
  }

  // Whether this click ends the cue that's showing (any of its ends).
  // Overlay clicks (toolbar, handles, edge) never do.
  function endsCue(e) {
    if (!shown || api.isOverlay(e)) return false;
    return shown.cue.ends.some((end) => clickEnds(end, e));
  }

  function clickEnds(end, e) {
    if (end.on === 'element') {
      const el = end.element && resolve(end.element);
      return !!el && el.contains(e.target);
    }
    if (end.on === 'outside') {
      // A click on a scrollbar (outside the page's client area) isn't one.
      const doc = document.documentElement;
      if (e.clientX >= doc.clientWidth || e.clientY >= doc.clientHeight) return false;
      const s = api.getSpot();
      const { ox, oy, s: k } = api.view();
      const x = ox + k * s.x;
      const y = oy + k * s.y;
      return Math.abs(e.clientX - x) > (k * s.w) / 2 || Math.abs(e.clientY - y) > (k * s.h) / 2;
    }
    return false;
  }

  function clearPending() {
    try { sessionStorage.removeItem(PENDING_KEY); } catch { /* storage blocked */ }
  }

  // The cue with a trigger that is (or contains) the clicked element, if any.
  function cueForClick(target) {
    for (const cue of cues) {
      if (!cue.enabled || !pageMatches(cue)) continue;
      for (const trigger of cue.triggers) {
        const el = trigger.element?.length && resolve(trigger.element);
        if (el && el.contains(target)) return cue;
      }
    }
    return null;
  }

  // Capture phase on window, registered after content.js's listeners: the
  // click that places a following spotlight is swallowed there and never
  // reaches us. Never prevents the page's own handling of the click.
  // A press: what pointerdown saw, finished by the click. Some pages
  // re-render the pressed element on mousedown/pointerdown; then the element
  // the click lands on isn't the one that was pressed, or (when it was
  // replaced) no click arrives at all. So pointerdown, which runs before the
  // page's handlers, notes the element, its trigger match and so on, and
  // pointerup finishes the press itself if no click follows.
  let press = null; // { t, x, y, timer, el, fp } (picking) or { ..., cue, ends }
  const PRESS_SLOP = 10;    // px the pointer may move and still be a click
  const CLICK_WAIT = 120;   // ms after pointerup to wait for the click
  const PRESS_MAX_AGE = 2000;

  function onPress(e) {
    if (press) clearTimeout(press.timer);
    press = null;
    if (!e.isTrusted || e.button !== 0 || !(e.target instanceof Element) || api.isOverlay(e)) return;
    press = { t: performance.now(), x: e.clientX, y: e.clientY, timer: 0 };
    if (picking()) {
      press.el = triggerElement(e.target);
      press.fp = fingerprint(press.el);
    } else if (!rec) {
      press.ends = !!shown && endsCue(e);
      press.cue = armed && !api.isBlocked(e) ? cueForClick(e.target) : null;
    }
  }

  function onRelease(e) {
    const p = press;
    if (!p) return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > PRESS_SLOP) { press = null; return; }
    p.timer = setTimeout(() => {
      if (press !== p) return; // the click arrived
      press = null;
      act(null, p);
    }, CLICK_WAIT);
  }

  function onClick(e) {
    if (!e.isTrusted || e.button !== 0 || api.isOverlay(e)) return;
    const p = press;
    press = null;
    if (p) clearTimeout(p.timer);
    act(e, p && performance.now() - p.t < PRESS_MAX_AGE ? p : null);
  }

  // A click (e), or a press whose click never came (e null).
  function act(e, p) {
    const target = e?.target instanceof Element ? e.target : null;
    if (rec) {
      if (picking()) pickElement(e, target, p);
      return;
    }
    const ends = !!shown && ((e && target && endsCue(e)) || !!p?.ends);
    // A click the spotlight kept from the page (blockOutside) triggers nothing.
    const cue = armed && !api.isBlocked(e) ? (target && cueForClick(target)) || p?.cue : null;
    if (!cue) {
      if (ends) api.setSpotlight(false);
      return;
    }
    // This click triggers a cue (and may end the one showing): the new cue
    // takes the spotlight over rather than it turning off and on again.
    // If this click loads another page, the new page finishes the cue.
    try { sessionStorage.setItem(PENDING_KEY, JSON.stringify({ id: cue.id, t: Date.now() })); } catch { /* storage blocked */ }
    runCue(cue, { ending: ends });
  }

  // ------------------------------------------------------------- recording

  const UI_CSS = `
    .cue-bar {
      position: fixed; left: 50%; top: 14px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 10px; padding: 6px 6px 6px 14px;
      background: rgba(31, 22, 51, 0.96); border: 1px solid #fd44b0; border-radius: 999px;
      box-shadow: 0 4px 14px rgba(24, 18, 37, 0.45); pointer-events: auto;
      font: 500 13px/1 Rubik, system-ui, -apple-system, sans-serif; color: #fff; white-space: nowrap;
    }
    /* Moves to the bottom while the cursor is near the top, so it never hides
       what you want to click. */
    .cue-bar.low { top: auto; bottom: 64px; }
    .cue-bar [hidden] { display: none; }
    .cue-bar .dot { width: 8px; height: 8px; border-radius: 50%; background: #fd44b0; animation: cue-pulse 1.2s ease-in-out infinite; }
    @keyframes cue-pulse { 50% { opacity: 0.3; } }
    .cue-bar .hint { color: #c6becf; font-weight: 400; }
    .cue-bar button {
      all: unset; cursor: pointer; padding: 6px 11px; border-radius: 999px; font-size: 12px;
      background: #362d59; color: #fff;
    }
    .cue-bar button:hover { background: #4a3e78; }
    .cue-bar button.save { background: #7553ff; }
    .cue-bar button.save:hover { background: #6a5fc1; }
    .cue-bar button:disabled { opacity: 0.4; cursor: default; background: #362d59; }
    .cue-bar button:focus-visible { outline: 2px solid #fd44b0; outline-offset: 2px; }
    .cue-bar input {
      all: unset; box-sizing: border-box; width: 190px; padding: 6px 10px; border-radius: 999px;
      background: #181225; border: 1px solid #362d59; color: #fff; font-size: 12px; cursor: text;
    }
    .cue-bar input:focus { border-color: #fd44b0; }
    .cue-pick {
      position: fixed; left: 0; top: 0; display: none; pointer-events: none; box-sizing: border-box;
      border: 2px solid #fd44b0; border-radius: 4px; background: rgba(253, 68, 176, 0.12);
    }
    .cue-pick span {
      position: absolute; left: -2px; bottom: 100%; margin-bottom: 4px; max-width: 320px; overflow: hidden; text-overflow: ellipsis;
      font: 500 11px/1 Rubik, system-ui, sans-serif; color: #fff; background: #fd44b0; padding: 4px 6px; border-radius: 4px; white-space: nowrap;
    }`;

  function ensureUi() {
    if (ui?.root.isConnected) return;
    const root = document.createElement('div');
    root.innerHTML = `<style>${UI_CSS}</style>
      <div class="cue-pick"><span></span></div>
      <div class="cue-bar" role="dialog" aria-label="Recording a cue">
        <i class="dot"></i><span class="msg"></span><span class="hint"></span>
        <input class="name" type="text" aria-label="Cue name" placeholder="Cue name" maxlength="80" hidden>
        <button class="save" hidden>Save cue</button>
        <button class="cancel">Cancel</button>
      </div>`;
    api.mount(root);
    ui = {
      root,
      pick: root.querySelector('.cue-pick'),
      pickLabel: root.querySelector('.cue-pick span'),
      msg: root.querySelector('.msg'),
      hint: root.querySelector('.hint'),
      save: root.querySelector('.save'),
      name: root.querySelector('.name'),
      bar: root.querySelector('.cue-bar'),
    };
    // Typing a name shouldn't reach the page's own shortcuts. Enter and Esc
    // are handled before this, by onKeyDown.
    for (const type of ['keydown', 'keyup', 'keypress']) ui.name.addEventListener(type, (e) => e.stopPropagation());
    ui.save.addEventListener('click', saveRecording);
    root.querySelector('.cancel').addEventListener('click', () => endRecording('Recording cancelled'));
  }

  function syncUi() {
    if (!rec) return;
    ensureUi();
    if (picking()) {
      ui.msg.textContent = rec.step === 'trigger' ? 'Recording a cue: click the element that triggers it'
        : rec.what === 'trigger' ? 'Click the element that should trigger this cue' : 'Click the element that ends this cue';
      ui.hint.textContent = rec.step === 'trigger' ? 'Esc to cancel' : `${rec.name} · Esc to cancel`;
      ui.save.hidden = true;
      ui.name.hidden = true;
    } else {
      const s = api.getSpot();
      ui.pick.style.display = 'none';
      const verb = rec.replaceId ? 'Redrawing a cue: size' : 'Size';
      ui.msg.textContent = !s.spotlight ? 'Turn the spotlight back on (⌥S) to place it' : s.pinned ? `${verb} and place the spotlight, then save` : 'Click to place the spotlight';
      ui.hint.textContent = s.pinned ? (s.zoomed ? 'Zoomed: the cue will zoom too' : 'Not zoomed (🔍 to zoom)') : 'Trigger saved';
      ui.save.hidden = false;
      ui.save.disabled = !s.pinned;
      // A new cue is named as it's saved (a redrawn one keeps its name).
      ui.name.hidden = !!rec.replaceId;
      if (!rec.replaceId && !ui.named) {
        ui.name.value = defaultName(rec.name);
        ui.named = true;
      }
      ui.save.textContent = rec.replaceId ? 'Save area' : 'Save cue';
    }
  }

  const defaultName = (triggerName) => `Click “${(triggerName || '').slice(0, 40)}”`;

  function startRecording() {
    stopRun();
    api.setSpotlight(false);
    rec = { step: 'trigger' };
    syncUi();
  }

  // Choosing an element: a new cue's trigger, or (step 'pick') a new trigger
  // or end element for an existing cue.
  const picking = () => rec?.step === 'trigger' || rec?.step === 'pick';

  // The element to treat as the trigger: the interactive element around the
  // click target, or the target itself.
  const triggerElement = (target) => target.closest(INTERACTIVE) || target;

  const BAR_REACH = 60; // px around the recording bar where it won't dodge

  function onRecordMove(e) {
    if (!rec || !ui) return;
    // The bar dodges a cursor near its edge of the screen, but holds still
    // while the cursor is on or heading to it, so its controls stay reachable.
    const b = ui.bar.getBoundingClientRect();
    const near = e.clientX > b.left - BAR_REACH && e.clientX < b.right + BAR_REACH
      && e.clientY > b.top - BAR_REACH && e.clientY < b.bottom + BAR_REACH;
    const low = ui.bar.classList.contains('low');
    if (!near && !low && e.clientY < 90) ui.bar.classList.add('low');
    else if (!near && low && e.clientY > innerHeight - 150) ui.bar.classList.remove('low');
    if (!picking()) return;
    if (!(e.target instanceof Element) || api.isOverlay(e)) {
      ui.pick.style.display = 'none';
      return;
    }
    const el = triggerElement(e.target);
    const r = el.getBoundingClientRect();
    Object.assign(ui.pick.style, { display: 'block', transform: `translate(${r.left}px, ${r.top}px)`, width: `${r.width}px`, height: `${r.height}px` });
    ui.pickLabel.textContent = describe(el);
  }

  // The element picked: the one clicked, or else the one pressed (see onPress).
  function pickElement(e, target, p) {
    let el = target && triggerElement(target);
    let fp = el ? fingerprint(el, { explain: !p?.fp?.length }) : [];
    if (!fp.length && p?.fp?.length) ({ el, fp } = p);
    if (!fp.length) {
      if (!el && p?.el) fingerprint(p.el, { explain: true });
      // Can't tell it apart from similar elements: don't click it, try again.
      e?.preventDefault();
      e?.stopImmediatePropagation();
      api.showHud(PICK_DEBUG && lastFailure ? `Can’t identify that element: ${lastFailure}. Details in the console.` : 'Can’t identify that element. Try a nearby one.', PICK_DEBUG ? 5000 : 2200);
      return;
    }
    if (rec.step === 'pick') {
      // The click goes through here too (to open what the trigger opens, or
      // because an end element is usually a Close button).
      // `index`: the trigger or end to replace; none adds one.
      const name = describe(el);
      const { cueId, what, index } = rec;
      const replacing = index != null;
      updateStoredCue(cueId, (c) => {
        const list = what === 'end' ? c.ends : c.triggers;
        const item = what === 'end' ? { on: 'element', element: fp, name } : { event: 'click', element: fp, name };
        if (!replacing || !list[index]) {
          list.push(item);
          return;
        }
        // A name still made from the first trigger follows a new first trigger.
        if (what === 'trigger' && index === 0) {
          const old = list[0];
          const oldName = old.name || old.element?.find((st) => st.name)?.name || '';
          if (c.name === defaultName(oldName)) c.name = defaultName(name);
        }
        list[index] = { ...list[index], ...item };
      }).then(() => endRecording(what === 'end'
        ? `Cue ${replacing ? 'now ends' : 'also ends'} on a click on “${name}”`
        : `Cue ${replacing ? 'now' : 'also'} triggered by “${name}”`));
      return;
    }
    // The click goes through, so the page shows whatever it opens.
    rec = { step: 'spotlight', trigger: fp, name: describe(el), page: suggestPage() };
    try { sessionStorage.setItem(RECORDING_KEY, JSON.stringify({ ...rec, t: Date.now() })); } catch { /* storage blocked */ }
    setTimeout(beginSpotlightStep, 300);
  }

  async function updateStoredCue(id, fn) {
    const { cues: stored = [] } = await chrome.storage.local.get('cues');
    const cue = stored.find((c) => c.id === id);
    if (cue) {
      fn(CueModel.normalize(cue));
      await chrome.storage.local.set({ cues: stored });
    }
  }

  // Pick a trigger or end element for a cue: replacing the one at `index`,
  // or adding one (index null).
  function startPick(cue, what, index = null) {
    stopRun();
    api.setSpotlight(false);
    rec = { step: 'pick', what, index, cueId: cue.id, name: cue.name };
    syncUi();
  }

  // Briefly outline an element on the page (the cue editor's Check button).
  function flash(el) {
    const box = document.createElement('div');
    const r = el.getBoundingClientRect();
    box.style.cssText = `position:fixed;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;`
      + 'box-sizing:border-box;border:2px solid #fd44b0;border-radius:5px;background:rgba(253,68,176,.12);pointer-events:none;'
      + 'transition:opacity 400ms ease 1200ms;';
    api.mount(box);
    requestAnimationFrame(() => requestAnimationFrame(() => { box.style.opacity = '0'; }));
    setTimeout(() => box.remove(), 1700);
  }

  // Place and size an existing cue's spotlight again: straight to the
  // spotlight step, starting from where the cue puts it now (if it can).
  function startRedraw(cue) {
    stopRun();
    rec = { step: 'spotlight', trigger: cue.triggers[0]?.element, name: cue.name, page: cue.page, replaceId: cue.id };
    beginSpotlightStep();
    const anchor = cue.spotlight.anchor ? resolve(cue.spotlight.anchor) : null;
    const box = anchor?.getBoundingClientRect();
    if (!cue.spotlight.anchor || box?.width) api.place(cueRect(cue.spotlight, box), { shape: cue.spotlight.shape || 'rounded', instant: true });
  }

  function beginSpotlightStep() {
    if (rec?.step !== 'spotlight') return;
    api.setSpotlight(true);
    api.setShape('rounded'); // a cue has a width and a height
    syncUi();
  }

  async function saveRecording() {
    const s = api.getSpot();
    if (rec?.step !== 'spotlight' || !s.pinned) return;
    const R = { l: s.x - s.w / 2, t: s.y - s.h / 2, r: s.x + s.w / 2, b: s.y + s.h / 2 };
    const anchor = chooseAnchor(R, s.shape);
    const C = anchor?.P ?? viewportRect();
    const circle = s.shape === 'circle';
    const cue = {
      v: 1,
      id: `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: ui?.name.value.trim() || defaultName(rec.name),
      enabled: true,
      page: rec.page,
      triggers: [{ event: 'click', element: rec.trigger, name: rec.name }],
      spotlight: {
        anchor: anchor?.fp ?? null,
        anchorName: anchor ? describe(anchor.el) : null,
        shape: s.shape,
        x: axisRule(R.l, R.r, C.l, C.r, !circle),
        y: axisRule(R.t, R.b, C.t, C.b, !circle),
        zoom: s.zoomed,
        scroll: true,
        timeoutMs: DEFAULT_TIMEOUT,
      },
      ends: [{ ...CueModel.DEFAULT_END }],
      createdAt: Date.now(),
    };
    const { cues: stored = [] } = await chrome.storage.local.get('cues');
    const old = rec.replaceId && stored.find((c) => c.id === rec.replaceId);
    if (old) {
      // Redrawn: keep everything but the area (and what's on screen: shape, zoom).
      const { scroll, timeoutMs } = old.spotlight;
      old.spotlight = { ...cue.spotlight, scroll, timeoutMs };
      await chrome.storage.local.set({ cues: stored });
    } else {
      await chrome.storage.local.set({ cues: [...stored, cue] });
    }
    const where = !anchor ? 'placed on the window' : cue.spotlight.x.pin === 'stretch' && cue.spotlight.y.pin === 'stretch' ? `fits ${cue.spotlight.anchorName}` : `inside ${cue.spotlight.anchorName}`;
    endRecording(old ? `Cue updated (${where})` : `Cue saved (${where})${armed ? '' : ' · arm cues to use it'}`);
  }

  function endRecording(message) {
    rec = null;
    try { sessionStorage.removeItem(RECORDING_KEY); } catch { /* storage blocked */ }
    ui?.root.remove();
    ui = null;
    api.setSpotlight(false);
    if (message) api.showHud(message, 2600);
  }

  function onKeyDown(e) {
    if (!rec) return;
    if (e.key === 'Escape') endRecording('Recording cancelled');
    else if (e.key === 'Enter' && rec.step === 'spotlight' && api.getSpot().pinned) saveRecording();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  // ------------------------------------------------- extension integration

  function setCues(list) {
    cues = Array.isArray(list) ? list.filter((c) => c?.spotlight && c?.page).map((c) => CueModel.normalize(c)) : [];
  }

  function onStorageChanged(changes, area) {
    if (area === 'local' && changes.cues) setCues(changes.cues.newValue);
  }

  function setArmed(value, { announce = false } = {}) {
    armed = !!value;
    if (!armed) stopRun();
    if (announce && document.visibilityState === 'visible') {
      const n = cues.filter((c) => c.enabled && pageMatches(c)).length;
      api.showHud(armed ? `Cues armed · ${n} on this page` : 'Cues off', 1600);
    }
  }

  function onMessage(msg, _sender, sendResponse) {
    switch (msg?.action) {
      case 'cuesArmed':
        setArmed(msg.value, { announce: true });
        sendResponse(api.getState());
        return;
      case 'pageCues':
        sendResponse({
          armed,
          recording: !!rec,
          cues: cues.filter(pageMatches).map(({ id, name, enabled }) => ({ id, name, enabled })),
        });
        return;
      case 'recordCue':
        startRecording();
        sendResponse({ ok: true });
        return;
      case 'testCue': {
        // The popup sends the cue it's editing, which may be newer than ours.
        const cue = CueModel.normalize(msg.cue) ?? cues.find((c) => c.id === msg.id);
        if (cue && !rec) runCue(cue);
        sendResponse({ ok: !!cue });
        return;
      }
      case 'cueGeometry': {
        // The size of the cue's anchor (or the window) right now, so the
        // editor can switch area modes without moving the spotlight.
        const cue = CueModel.normalize(msg.cue) ?? cues.find((c) => c.id === msg.id);
        const anchor = cue?.spotlight.anchor ? resolve(cue.spotlight.anchor) : null;
        const box = anchor?.getBoundingClientRect();
        const { s: k } = api.view();
        sendResponse(!cue ? null : !cue.spotlight.anchor ? { w: innerWidth, h: innerHeight } : box?.width ? { w: box.width / k, h: box.height / k } : null);
        return;
      }
      case 'pickCueElement': { // msg.what: 'trigger' | 'end'; msg.index: which (none: add)
        const cue = cues.find((c) => c.id === msg.id);
        if (cue) startPick(cue, msg.what === 'end' ? 'end' : 'trigger', Number.isInteger(msg.index) ? msg.index : null);
        sendResponse({ ok: !!cue });
        return;
      }
      case 'checkElement': {
        // How many elements each strategy finds now, and which one the
        // fingerprint resolves to (outlined on the page).
        const counts = (msg.element || []).map((st) => query(st).length);
        const el = resolve(msg.element);
        if (el) flash(el);
        sendResponse({ counts, found: el ? describe(el) : null });
        return;
      }
      case 'redrawCue': {
        const cue = cues.find((c) => c.id === msg.id);
        if (cue) startRedraw(cue);
        sendResponse({ ok: !!cue });
        return;
      }
      default:
    }
  }

  // Finish what a click on the previous page started.
  function resumeAfterLoad() {
    try {
      const recording = JSON.parse(sessionStorage.getItem(RECORDING_KEY) || 'null');
      if (recording && Date.now() - recording.t < RECORDING_MAX_AGE) {
        rec = { step: 'spotlight', trigger: recording.trigger, name: recording.name, page: recording.page };
        beginSpotlightStep();
        return;
      }
      sessionStorage.removeItem(RECORDING_KEY);
      const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
      clearPending();
      const cue = pending && Date.now() - pending.t < PENDING_MAX_AGE && cues.find((c) => c.id === pending.id);
      if (cue && armed) {
        sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending)); // still pending until placed
        runCue(cue);
      }
    } catch { /* storage blocked or bad JSON */ }
  }

  const listeners = [
    [window, 'click', onClick, { capture: true }],
    [window, 'mousemove', onRecordMove, { capture: true, passive: true }],
    [window, 'pointerdown', onPress, { capture: true, passive: true }],
    [window, 'pointerup', onRelease, { capture: true, passive: true }],
    [window, 'keydown', onKeyDown, { capture: true }],
  ];

  function teardown() {
    document.removeEventListener(TEARDOWN_EVENT, teardown);
    for (const [target, type, fn, opts] of listeners) target.removeEventListener(type, fn, opts);
    stopRun();
    clearShown();
    if (press) clearTimeout(press.timer);
    ui?.root.remove();
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch {
      // extension context already gone
    }
  }

  for (const [target, type, fn, opts] of listeners) target.addEventListener(type, fn, opts);
  document.addEventListener(TEARDOWN_EVENT, teardown);
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);
  api.onState(syncUi);
  api.outsidePaused = () => !!rec; // setting up a cue's spotlight: outside clicks act normally
  api.onState((state) => { if (!state.spotlight) clearShown(); });

  Promise.all([
    chrome.storage.local.get({ cues: [] }).then(({ cues: list }) => setCues(list)),
    chrome.runtime.sendMessage({ type: 'getCuesArmed' }).then((v) => setArmed(v)).catch(() => {}),
  ]).then(resumeAfterLoad).catch(() => {});
})();
