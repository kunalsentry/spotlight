// Spotlight — content script.
//
// The spotlight is a click-through layer (inside a closed shadow root
// attached to <html>) that applies the chosen effect — dim, blur, or both —
// to everything except a hole. The hole is an SVG shape used as a CSS mask
// layer, combined with a full-coverage layer via mask-composite: exclude, so
// any shape and an optional soft edge work with any effect.
//
// Performance: this runs while the tab is being screen-shared, and anything
// that makes Chrome repaint large areas each frame drops the shared video's
// frame rate. So the masked layer extends a full viewport past the hole on
// every side and is moved with a compositor-only transform; the mask itself is
// only rebuilt when the spotlight's on-screen size changes (in steps, while a
// zoom animates).
//
// Flow: activate -> the spotlight follows the cursor -> click to place it ->
// drag it by its edge or the toolbar handle; the page underneath stays fully
// usable (scroll, click, type). The toolbar also re-enables following, zooms
// the page so the spotlit area fills the screen, and closes the spotlight.
//
// Disappearing ink: hold the draw shortcut (⌥D / Alt+D unless changed on the
// settings page; see hotkeys.js) and move the mouse to draw, whether or not
// the spotlight is on; strokes disappear 1.5 s after they're drawn (like
// Google Meet's). They're drawn on a canvas above everything else.
//
// Zoom is a CSS transform on <body> (the overlay lives on <html>, so it isn't
// scaled), animated so the spotlight's centre glides to the middle of the
// viewport while the page scales up around it.

(() => {
  'use strict';

  // If an older copy of this script is still in the page (the extension was
  // reloaded, or we were re-injected), tell it to clean up before we start.
  // DOM events cross content-script worlds, so this reaches orphaned copies.
  const TEARDOWN_EVENT = 'spotlight:teardown';
  document.dispatchEvent(new CustomEvent(TEARDOWN_EVENT));

  const DEFAULTS = {
    shape: 'circle',   // circle | rounded
    width: 280,        // px (the diameter for a circle)
    height: 180,       // px (ignored for a circle)
    effect: 'dim',     // dim | blur | blur-dim
    strength: 100,     // 0..100, meaning depends on the effect (see applyEffect)
    autoZoomResize: true, // zoom in after resizing a placed spotlight with a handle
    autoZoomPlace: false, // zoom in as soon as the spotlight is placed (stops following)
    inkColor: '#fd44b0',  // disappearing-ink colour (Sentry hot pink)
    blockOutside: false,  // a placed spotlight keeps clicks and scrolling off the page around it
    closeOnOutside: false, // a click outside a placed spotlight turns it off
    outline: 'dashed',    // dashed | solid | none: the spotlight's edge outline
    outlineShow: 'hover', // hover (only with the cursor in or near the spotlight) | always
    zoomDuration: 280,    // ms; every frame of a zoom changes the whole screen, so keep it short
    zoomEasing: 'out',    // a key of EASINGS
  };
  const MIN_SIZE = 60;
  const ROUNDED_RADIUS = 18;
  const SOFT_EDGE = 6;      // px of feathering on the spotlight edge
  const GRAB_WIDTH = 18;    // px of the edge you can grab to drag
  const RING_MARGIN = 12;   // room around the shape inside the ring SVG
  // Easing is cut short once what's left is under a pixel: those last frames
  // barely move anything but still change pixels in a shared tab's video.
  const FOLLOW_EASE = 0.35; // per-frame easing toward the cursor…
  const FOLLOW_SNAP = 0.5;  // …until this close (px)
  const SIZE_EASE = 0.2;    // per-frame easing toward a new size…
  const SIZE_SNAP = 1;      // …until this close (px)
  const ZOOM_MAX_MS = 1000;
  // Zoom easing curves, t in 0..1.
  const EASINGS = {
    out: (t) => 1 - (1 - t) ** 3,                                       // cubic ease-out
    'in-out': (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2), // cubic ease-in-out
    linear: (t) => t,
    snap: (t) => (t === 1 ? 1 : 1 - 2 ** (-10 * t)),                    // exponential ease-out
  };
  const ZOOM_FILL = 0.8;    // preferred: the zoomed spotlight fills 80% of the window, keeping context
  const ZOOM_MIN_GAIN = 1.25; // large spotlights still zoom at least this much, if it fits
  const ZOOM_MARGIN = 12;   // px kept clear between a zoomed spotlight and the window edge
  const TOOLBAR_GAP = 16;   // px between the spotlight and its toolbar
  const MAX_ZOOM = 6;
  const ZOOM_MIN_SCALE = 1.05; // a zoom any smaller than this isn't worth doing
  const MASK_RESCALE = 0.02; // while zooming, rebuild the hole after this much size change
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const INK_WIDTH = 4;         // px
  const INK_HOLD = 1000;       // ms a stroke segment stays fully visible…
  const INK_FADE = 500;        // …then fades out: 1.5 s in all

  let settings = { ...DEFAULTS };
  let hotkeys = Hotkeys.resolve();
  const mouse = { x: innerWidth / 2, y: innerHeight / 2 };
  const spot = {
    active: false,
    pinned: false,
    x: mouse.x, y: mouse.y,       // rendered centre
    pinX: mouse.x, pinY: mouse.y, // placed centre
  };
  let painted = null;            // { key, w, h, Ew, Eh, … }: the hole size the mask on screen was built for, and the layer's size
  let pendingMask = null;        // the latest mask requested, while it decodes (see paintMask)
  let maskSeq = 0;
  let fadeInWaiting = false;     // turned on, waiting for its mask before fading in
  let ringKey = '';              // geometry the outline/handles were last laid out for
  let blurPx = 0;                // backdrop blur radius for the current effect (0: none)
  let backdropFilter = '';       // backdrop-filter currently applied to the mask layer
  let toolbarSize = { w: 0, h: 0 }; // cached so render() never forces a layout
  // Size set by the resize handles on a placed spotlight. It's
  // temporary: going back to following the cursor, or turning the spotlight
  // off, returns to the configured size from the popup.
  let sizeOverride = null;       // { w, h } or null
  // Shape set by a cue (a box, since a cue has a width and a height). Just as
  // temporary as sizeOverride, and cleared with it.
  let shapeOverride = null;      // 'circle' | 'rounded' or null
  let drawn = null;              // size currently on screen, eases toward shapeSize()
  // A cue moving an already active spotlight (see glideTo): the hole's
  // on-screen rect goes straight from where it was to where it ends up, in
  // step with the zoom view (same start, duration and easing), so the switch
  // is one motion. Screen rects { x, y (centre), w, h }; null when not gliding.
  let glide = null;              // { from, to, start }
  let drag = null;               // { pointerId, offX, offY } while dragging
  // The zoom is one view transform: a page point v (in normal, unzoomed
  // viewport coordinates) is shown at  screen = o + s·v.  `view` moves from
  // `from` to `goal` over settings.zoomDuration from `start`, all components by the same
  // fraction, so any point that starts and ends at the same screen spot stays
  // put throughout. The
  // spotlight's own coordinates (spot.*) are page coordinates.
  //   mode 'in'       zoomed in on the spotlight
  //   mode 'anchored' back at normal size, offset so the point under the
  //                   pointer when a drag started stays under it
  //   mode 'out'      returning to the normal view; ends the zoom
  // `base` is <body>'s unscaled top-left; `saved` its inline transform
  // styles, restored when the zoom ends.
  const IDENTITY = { ox: 0, oy: 0, s: 1 };
  const zoom = { mode: 'none', view: { ...IDENTITY }, from: { ...IDENTITY }, goal: { ...IDENTITY }, start: 0, el: null, base: null, saved: null, animating: false };
  let swallowClick = false;      // eat the rest of the click that placed the spotlight
  let swallowTimer = 0;
  let blockGesture = false;      // eat the rest of a press blocked outside the spotlight
  let blockTimer = 0;
  const blockedEvents = new WeakSet(); // events kept from the page (cues.js asks)
  let rafId = 0;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const shape = () => shapeOverride ?? settings.shape;

  // The spotlight can be as large as the viewport (a circle up to its longer
  // side). Stored sizes beyond that are kept, just drawn clamped.
  function maxSize() {
    const w = Math.max(MIN_SIZE, innerWidth);
    const h = Math.max(MIN_SIZE, innerHeight);
    return shape() === 'circle' ? { w: Math.max(w, h), h: Math.max(w, h) } : { w, h };
  }

  function shapeSize() {
    const max = maxSize();
    const src = sizeOverride ?? { w: settings.width, h: settings.height };
    const w = clamp(src.w, MIN_SIZE, max.w);
    const h = shape() === 'circle' ? w : clamp(src.h, MIN_SIZE, max.h);
    return { w, h };
  }

  function cornerRadii(w, h) {
    if (shape() === 'circle') return { rx: w / 2, ry: h / 2 };
    const r = Math.min(ROUNDED_RADIUS, w / 2, h / 2);
    return { rx: r, ry: r };
  }

  // Map settings saved by older versions (more shapes/effects) onto the
  // current options.
  function normalizeSettings() {
    if (!['circle', 'rounded'].includes(settings.shape)) {
      settings.shape = settings.shape === 'ellipse' ? 'circle' : 'rounded';
    }
    if (!['dim', 'blur', 'blur-dim'].includes(settings.effect)) settings.effect = 'dim';
    if (!['dashed', 'solid', 'none'].includes(settings.outline)) settings.outline = DEFAULTS.outline;
    if (!['hover', 'always'].includes(settings.outlineShow)) settings.outlineShow = DEFAULTS.outlineShow;
    if (!(settings.zoomEasing in EASINGS)) settings.zoomEasing = DEFAULTS.zoomEasing;
    const ms = Number(settings.zoomDuration);
    settings.zoomDuration = Number.isFinite(ms) ? clamp(ms, 0, ZOOM_MAX_MS) : DEFAULTS.zoomDuration;
  }

  // ---------------------------------------------------------------- overlay

  let host = null;
  let zoomBtn, rootEl, maskEl, ringEl, grabRect, lineRect, haloRect, handlesEl, handleEls, toolbarEl, hudEl;
  let hudTimer = 0;

  const ICONS = {
    move: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><circle cx="5" cy="3" r="1.4"/><circle cx="11" cy="3" r="1.4"/><circle cx="5" cy="8" r="1.4"/><circle cx="11" cy="8" r="1.4"/><circle cx="5" cy="13" r="1.4"/><circle cx="11" cy="13" r="1.4"/></svg>',
    follow: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="4.5"/><path d="M8 1v3M8 12v3M1 8h3M12 8h3"/></svg>',
    zoomIn: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.6"/><path d="M10.4 10.4L14 14M5 7h4M7 5v4"/></svg>',
    zoomOut: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.6"/><path d="M10.4 10.4L14 14M5 7h4"/></svg>',
    close: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  };

  function ensureOverlay() {
    if (host?.isConnected) return;
    host = document.createElement('spotlight-overlay');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:block;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        .root { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
        /* Much larger than the viewport (clipped by .root) and positioned by
           transform only; see paintMask(). */
        .mask {
          position: absolute; left: 0; top: 0; pointer-events: none;
          transform-origin: 0 0; will-change: transform;
          mask-repeat: no-repeat; mask-composite: exclude;
        }
        .mask, .ring {
          /* visibility (after the fade) so a turned-off spotlight costs
             nothing to draw, backdrop blur included. */
          opacity: 0; visibility: hidden; transition: opacity 180ms ease, visibility 0s 180ms;
        }
        .ring { position: fixed; left: 0; top: 0; overflow: visible; pointer-events: none; will-change: transform; }
        .on .mask, .on .ring { opacity: 1; visibility: visible; transition: opacity 180ms ease; }
        /* Dashed outline: hidden while the cursor is outside the spotlight,
           faint inside it, and clearly visible near the edge (where it can be
           grabbed) or while dragging/resizing. White dashes over a dark halo
           so it reads on both light and dark pages. */
        .ring .outline { opacity: 0; transition: opacity 160ms ease; }
        .ring .line, .ring .halo { fill: none; stroke-dasharray: 6 5; transition: stroke-width 160ms ease; }
        .ring .line { stroke: #fff; stroke-width: 1.5; }
        .ring .halo { stroke: rgba(0, 0, 0, 0.45); stroke-width: 3.5; }
        .ring .grab { fill: none; stroke: transparent; stroke-width: ${GRAB_WIDTH}; pointer-events: none; }
        .pinned .ring .grab { pointer-events: stroke; cursor: grab; }
        .inside .ring .outline { opacity: 0.55; }
        .edge .ring .outline { opacity: 1; }
        .edge .ring .line { stroke-width: 2; }
        .edge .ring .halo { stroke-width: 4; }
        /* The outline setting: a solid line instead of dashes, or none at all
           (the edge can still be grabbed, and the handles still show). */
        .outline-solid .ring .line, .outline-solid .ring .halo { stroke-dasharray: none; }
        .outline-none .ring .outline { display: none; }
        .outline-always .ring .outline { opacity: 1; }
        .dragging, .dragging * { cursor: grabbing !important; }

        .handles { position: fixed; left: 0; top: 0; display: none; pointer-events: none; will-change: transform; }
        .on.pinned .handles { display: block; }
        .handle {
          position: absolute; width: 12px; height: 12px; margin: -6px 0 0 -6px; box-sizing: border-box;
          border-radius: 3px; background: #fff; pointer-events: auto; cursor: nwse-resize;
          box-shadow: 0 0 0 1.5px #7553ff, 0 1px 3px rgba(24, 18, 37, 0.5);
          opacity: 0; transition: opacity 160ms ease, transform 120ms ease;
        }
        .handle:hover { transform: scale(1.25); }
        /* Same visibility as the outline. Hidden handles stay grabbable, and
           since they sit on the outline, reaching one counts as "near the edge"
           and reveals it. */
        .inside .handle { opacity: 0.55; }
        .edge .handle { opacity: 1; }

        .toolbar {
          position: fixed; left: 0; top: 0; display: none; gap: 2px; padding: 3px;
          background: rgba(31, 22, 51, 0.95); border: 1px solid #362d59; border-radius: 9px;
          box-shadow: 0 4px 14px rgba(24, 18, 37, 0.45);
          pointer-events: auto; will-change: transform;
        }
        .on.pinned .toolbar { display: flex; }
        /* When the toolbar has to sit over the spotlight area ("inset"), it
           goes nearly transparent so it doesn't hide what's being shown;
           fully visible on hover/keyboard focus, and briefly ("peek") when it
           first appears or the zoom changes, so it's easy to find. Above or
           below the spotlight it's always fully visible. */
        .toolbar { transition: opacity 180ms ease; }
        .toolbar.inset { opacity: 0.15; }
        .toolbar.inset:hover, .toolbar.inset:focus-within, .toolbar.inset.peek, .dragging .toolbar.inset { opacity: 1; }
        .toolbar button {
          all: unset; box-sizing: border-box; width: 28px; height: 26px; border-radius: 6px;
          display: grid; place-items: center; color: #ececf1; cursor: pointer;
        }
        .toolbar button:hover { background: #362d59; color: #fff; }
        .toolbar button:focus-visible { outline: 2px solid #7553ff; outline-offset: -2px; }
        .toolbar button.move { cursor: grab; }
        .toolbar button.close:hover { background: #c73852; color: #fff; }
        /* Keep "turn off" apart from everything else, and while zoomed make
           zoom-out its own labelled, accented button so the two can't be
           mistaken for each other. */
        .toolbar .sep { width: 1px; margin: 4px 3px; background: #362d59; }
        .toolbar button.zoom.active {
          width: auto; padding: 0 10px 0 8px; gap: 5px; display: flex; align-items: center;
          background: #7553ff; color: #fff; font: 500 12px/1 Rubik, system-ui, -apple-system, sans-serif;
        }
        .toolbar button.zoom.active:hover { background: #6a5fc1; }

        .ink { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; }
        .hud {
          position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%);
          font: 500 13px/1 Rubik, system-ui, -apple-system, sans-serif; white-space: nowrap;
          color: #fff; background: rgba(31, 22, 51, 0.92); border: 1px solid #362d59;
          padding: 9px 14px; border-radius: 999px;
          opacity: 0; transition: opacity 200ms ease; pointer-events: none;
        }
        .hud.show { opacity: 1; }
        .hud.top { top: 20px; bottom: auto; } /* out of the toolbar's way */
      </style>
      <div class="root">
        <div class="mask"></div>
        <svg class="ring" xmlns="${SVG_NS}">
          <rect class="grab"></rect>
          <g class="outline"><rect class="halo"></rect><rect class="line"></rect></g>
        </svg>
        <div class="handles">
          <div class="handle" data-corner="nw" title="Drag to resize"></div>
          <div class="handle" data-corner="se" title="Drag to resize"></div>
        </div>
        <canvas class="ink"></canvas>
        <div class="toolbar" role="toolbar" aria-label="Spotlight">
          <button class="move" title="Drag to move">${ICONS.move}</button>
          <button class="follow" title="Follow the cursor again">${ICONS.follow}</button>
          <button class="zoom" title="Zoom in to the spotlight">${ICONS.zoomIn}</button>
          <span class="sep" aria-hidden="true"></span>
          <button class="close" title="Turn off spotlight">${ICONS.close}</button>
        </div>
        <div class="hud"></div>
      </div>`;
    rootEl = root.querySelector('.root');
    maskEl = root.querySelector('.mask');
    ringEl = root.querySelector('.ring');
    grabRect = root.querySelector('.grab');
    lineRect = root.querySelector('.line');
    haloRect = root.querySelector('.halo');
    toolbarEl = root.querySelector('.toolbar');
    hudEl = root.querySelector('.hud');
    handlesEl = root.querySelector('.handles');
    handleEls = [...root.querySelectorAll('.handle')];
    inkCanvas = root.querySelector('.ink');
    inkCtx = inkCanvas.getContext('2d');
    inkCanvas.width = inkCanvas.height = 0; // sized only while there's ink (sizeInk)

    for (const el of [grabRect, root.querySelector('.move'), ...handleEls]) {
      el.addEventListener('pointerdown', onDragStart);
      el.addEventListener('pointermove', onDragMove);
      el.addEventListener('pointerup', onDragEnd);
      el.addEventListener('pointercancel', onDragEnd);
    }
    root.querySelector('.follow').addEventListener('click', () => setPinned(false));
    root.querySelector('.close').addEventListener('click', () => setSpotlight(false));
    zoomBtn = root.querySelector('.zoom');
    zoomBtn.addEventListener('click', () => setZoom(zoom.mode !== 'in'));

    document.documentElement.appendChild(host);
    applyShape();
    applyEffect();
    applyOutline();
  }

  function applyOutline() {
    if (!rootEl) return;
    for (const style of ['solid', 'none']) rootEl.classList.toggle(`outline-${style}`, settings.outline === style);
    rootEl.classList.toggle('outline-always', settings.outlineShow === 'always');
  }

  // The hole: an SVG of the shape (black on transparent), feathered with a
  // Gaussian blur, used as the top mask layer and excluded from a full layer.
  // Size changes (popup sliders, returning to the configured size) ease
  // toward the new size over a few frames; `instant` is for the resize handle,
  // which must track the pointer exactly, and for the first draw.
  function applyShape(instant = false) {
    if (!maskEl) return;
    const target = shapeSize();
    if (instant || !drawn || !spot.active) drawShape(target.w, target.h);
    else {
      drawShape(drawn.w, drawn.h); // pick up shape/softness changes right away
      startLoop();
    }
    render();
  }

  function drawShape(w, h) {
    drawn = { w, h };
    clampPin();
    paint();
  }

  // Where the spotlight is on screen: its own centre/size, or — while zoomed —
  // gliding toward the viewport centre and scaled up with the page.
  function visual() {
    if (!zoom.el) return { x: spot.x, y: spot.y, w: drawn.w, h: drawn.h };
    const { ox, oy, s: k } = zoom.view;
    return { x: ox + k * spot.x, y: oy + k * spot.y, w: drawn.w * k, h: drawn.h * k };
  }

  // Screen point -> page point under it, through the current zoom view.
  function toPage(x, y) {
    if (!zoom.el) return { x, y };
    const { ox, oy, s: k } = zoom.view;
    return { x: (x - ox) / k, y: (y - oy) / k };
  }


  // Bring the hole, outline and handle geometry up to date. Each part is only
  // rebuilt when its own geometry changed, so this is cheap to call per frame.
  function paint() {
    if (!maskEl || !drawn) return;
    const { w, h } = visual();
    // The hole is built at its on-screen size. While a zoom animates, it's
    // only rebuilt every MASK_RESCALE of size change, and render() scales the
    // layer by the small remainder. Never scale the layer (far larger than the
    // screen) up a lot: Chrome then rasters it at that higher resolution, can
    // run short of tile memory and drop parts of the mask, so the hole flickers.
    // A glide changes the hole's aspect too, so it checks the height as well.
    const last = pendingMask ?? painted; // the newest mask asked for
    const animating = zoom.animating || !!glide;
    if (!animating || !last || Math.abs(w / last.w - 1) > MASK_RESCALE || Math.abs(h / last.h - 1) > MASK_RESCALE) paintMask(w, h);
    paintRing(w, h);
  }

  // The hole's mask. The layer reaches a viewport past the hole on every side
  // (plus a margin for the small zoom remainder), so wherever render() moves
  // it, it still covers the screen. Moving is then a transform the compositor
  // applies; only a size change repaints the mask.
  //
  // Chrome decodes a newly referenced mask image asynchronously, and until
  // it has, the layer counts as empty: no hole at all for a frame or two, so
  // the spotlit area flickers dim (worst with cues, which nearly always bring
  // a new size). So each new mask is decoded first and swapped in once ready;
  // meanwhile render() keeps scaling the current one.
  function paintMask(w, h) {
    const key = `${w},${h},${shape()},${innerWidth},${innerHeight}`;
    if (painted?.key === key) {
      pendingMask = null; // back to the mask on screen: drop any still decoding
      return;
    }
    if (pendingMask?.key === key) return;
    const { rx, ry } = cornerRadii(w, h);
    const soft = SOFT_EDGE;
    const pad = soft * 2;
    const W = w + pad * 2;
    const H = h + pad * 2;
    // Even, so the hole sits a whole number of px from the layer's edge.
    const Ew = 2 * Math.ceil((2.1 * innerWidth + W) / 2);
    const Eh = 2 * Math.ceil((2.1 * innerHeight + H) / 2);
    const filter = soft
      ? `<filter id="f" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${soft / 2}"/></filter>`
      : '';
    const svg = `<svg xmlns="${SVG_NS}" width="${W}" height="${H}">${filter}`
      + `<rect x="${pad}" y="${pad}" width="${w}" height="${h}" rx="${rx}" ry="${ry}" fill="#000"${soft ? ' filter="url(#f)"' : ''}/></svg>`;
    const url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    const next = { key, w, h, W, H, Ew, Eh, url, seq: ++maskSeq };
    pendingMask = next;
    const img = new Image();
    img.src = url;
    // Once decoded, the CSS reference to the same URL finds it ready. Apply
    // it unless the request was dropped, or a later one already landed; one
    // that's since been superseded still lands, so a continuous resize keeps
    // updating rather than waiting for the pointer to stop.
    img.decode().catch(() => {}).then(() => {
      if (!pendingMask || next.seq <= (painted?.seq ?? 0)) return;
      if (pendingMask === next) pendingMask = null;
      applyMask(next);
    });
  }

  function applyMask(m) {
    if (!host?.isConnected) return; // torn down meanwhile
    const st = maskEl.style;
    st.width = `${m.Ew}px`;
    st.height = `${m.Eh}px`;
    st.maskImage = `url("${m.url}"), linear-gradient(#000, #000)`;
    st.maskSize = `${m.W}px ${m.H}px, 100% 100%`;
    st.maskPosition = `${(m.Ew - m.W) / 2}px ${(m.Eh - m.H) / 2}px, 0 0`;
    painted = m;
    render();
    if (fadeInWaiting && !pendingMask) fadeIn();
  }

  // Fade the spotlight in, once its mask is on: shown before that, it would
  // start out with no hole.
  function fadeIn() {
    fadeInWaiting = !!pendingMask || !painted;
    if (fadeInWaiting || !spot.active) return;
    maskEl.getBoundingClientRect(); // flush styles so the fade-in runs
    rootEl.classList.add('on');
  }

  // Outline, grab zone and resize handles, at the on-screen size so stroke
  // widths and handle sizes stay constant while zoomed.
  function paintRing(w, h) {
    const key = `${w},${h},${shape()}`;
    if (ringKey === key) return;
    ringKey = key;
    const { rx, ry } = cornerRadii(w, h);
    // Outline + grab zone share the shape's geometry.
    ringEl.setAttribute('width', w + RING_MARGIN * 2);
    ringEl.setAttribute('height', h + RING_MARGIN * 2);
    for (const rect of [grabRect, haloRect, lineRect]) {
      rect.setAttribute('x', RING_MARGIN);
      rect.setAttribute('y', RING_MARGIN);
      rect.setAttribute('width', w);
      rect.setAttribute('height', h);
      rect.setAttribute('rx', rx);
      rect.setAttribute('ry', ry);
    }
    // The resize handle sits on the outline at its bottom-right, 45° point.
    const inset = (r) => r * (1 - Math.SQRT1_2);
    for (const el of handleEls) {
      const se = el.dataset.corner === 'se';
      el.style.left = `${se ? w - inset(rx) : inset(rx)}px`;
      el.style.top = `${se ? h - inset(ry) : inset(ry)}px`;
    }
  }

  // Full strength is what 2% was on the earlier scale (which started far
  // stronger); 0% is no effect at all.
  function applyEffect() {
    if (!maskEl) return;
    const t = clamp(settings.strength, 0, 100) / 100;
    let background;
    switch (settings.effect) {
      case 'blur':
        background = `rgba(0, 0, 0, ${(0.1 * t).toFixed(3)})`;
        blurPx = 2.44 * t;
        break;
      case 'blur-dim':
        background = `rgba(0, 0, 0, ${(0.162 * t).toFixed(3)})`;
        blurPx = 8 * t;
        break;
      default: // dim
        background = `rgba(0, 0, 0, ${(0.215 * t).toFixed(3)})`;
        blurPx = 0;
    }
    maskEl.style.background = background;
    render(); // applies the blur
  }

  // Signed distance (px) from the cursor to the spotlight's outline:
  // negative inside, positive outside. Exact for circles and rounded boxes
  // (and close enough for the brief ellipse while morphing between them).
  function edgeDistance(px, py) {
    const { x, y, w, h } = visual();
    const dx = Math.abs(px - x);
    const dy = Math.abs(py - y);
    if (shape() === 'circle') {
      const a = w / 2;
      const b = h / 2;
      const d = Math.hypot(dx / a, dy / b);
      return (d - 1) * Math.min(a, b);
    }
    const { rx } = cornerRadii(w, h);
    const qx = dx - (w / 2 - rx);
    const qy = dy - (h / 2 - rx);
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rx;
  }

  function updateHover() {
    if (!rootEl) return;
    const dist = edgeDistance(mouse.x, mouse.y);
    const nearEdge = !!drag || (spot.pinned && Math.abs(dist) <= GRAB_WIDTH);
    rootEl.classList.toggle('edge', nearEdge);
    rootEl.classList.toggle('inside', !nearEdge && dist < 0);
  }

  function render() {
    if (!maskEl || !drawn || !painted) return;
    const { x, y, w, h } = visual();
    // Centre the layer (and its hole) on the spotlight; mid-zoom, scale it by
    // the small remainder since the hole was last rebuilt (see paint()).
    // While a new mask decodes, the current one can be far off the new size
    // (a cue jumping to another area). Scaled down much, the layer would no
    // longer cover the screen, so for those few frames the hole is drawn too
    // large instead.
    const k = Math.max(w / painted.w, 0.96);
    // Positions are rounded to device pixels: at a fractional offset Chrome
    // resamples the layer, so its soft edge would change on every frame of a
    // move and cost bitrate in a shared tab's video.
    const dpr = window.devicePixelRatio || 1;
    const px = (v) => Math.round(v * dpr) / dpr;
    maskEl.style.transform = `translate3d(${px(x - (k * painted.Ew) / 2)}px, ${px(y - (k * painted.Eh) / 2)}px, 0) scale(${k})`;
    // The backdrop blur scales with the layer, so counter that to keep the
    // blur constant. Only a compositor property change, no repaint.
    const filter = blurPx ? `blur(${(blurPx / k).toFixed(2)}px)` : 'none';
    if (filter !== backdropFilter) maskEl.style.backdropFilter = backdropFilter = filter;
    ringEl.style.transform = `translate3d(${px(x - w / 2 - RING_MARGIN)}px, ${px(y - h / 2 - RING_MARGIN)}px, 0)`;
    handlesEl.style.transform = `translate3d(${px(x - w / 2)}px, ${px(y - h / 2)}px, 0)`;

    if (spot.pinned) {
      // Sit above the spotlight, or below it when there's no room at the top.
      const { w: tw, h: th } = toolbarSize;
      // Above the spotlight (clear of the top resize handle), else below it,
      // else tucked just inside its top edge.
      const above = y - h / 2 - TOOLBAR_GAP - th;
      const below = y + h / 2 + TOOLBAR_GAP;
      let top;
      if (above >= 8) top = above;
      else if (below + th <= innerHeight - 8) top = below;
      else top = y - h / 2 + 8;
      top = clamp(top, 8, innerHeight - th - 8);
      const left = clamp(x - tw / 2, 8, innerWidth - tw - 8);
      toolbarEl.style.transform = `translate3d(${px(left)}px, ${px(top)}px, 0)`;
      const overlaps = left < x + w / 2 && left + tw > x - w / 2 && top < y + h / 2 && top + th > y - h / 2;
      toolbarEl.classList.toggle('inset', overlaps);
      hudEl.classList.toggle('top', top > innerHeight / 2);
    }
    updateHover();
  }

  // Reading layout forces Chrome to finish any pending style/layout work for
  // the whole page, so do it only when the toolbar's size can change: when it
  // appears, and when its zoom button changes.
  function measureToolbar() {
    toolbarSize = { w: toolbarEl.offsetWidth, h: toolbarEl.offsetHeight };
  }

  function showHud(text, ms = 1200) {
    ensureOverlay();
    hudEl.textContent = text;
    hudEl.classList.add('show');
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => hudEl.classList.remove('show'), ms);
  }

  // -------------------------------------------------------------- spotlight

  function setSpotlight(on) {
    if (on === spot.active) return;
    spot.active = on;
    if (on) {
      ensureOverlay();
      spot.pinned = false;
      rootEl.classList.remove('pinned');
      resetSize(true);
      spot.x = mouse.x;
      spot.y = mouse.y;
      render();
      fadeIn();
      showHud('Click to place the spotlight', 2200);
      startLoop();
    } else {
      endDrag();
      glide = null;
      if (zoom.el) setZoom(false);
      fadeInWaiting = false;
      rootEl?.classList.remove('on', 'pinned');
      spot.pinned = false;
      hudEl?.classList.remove('show');
    }
    reportState();
  }

  function resetSize(instant = false) {
    if (!sizeOverride && !shapeOverride) return;
    sizeOverride = null;
    shapeOverride = null;
    applyShape(instant);
  }

  // Turn the spotlight on already placed over `rect` (page coordinates), or
  // move an active one there, as a cue does. Afterwards it's an ordinary
  // placed spotlight: drag, resize, ⌖, zoom and ✕ all work as usual.
  // An active spotlight glides there (see glideTo) unless `instant`.
  function placeSpotlight(rect, { shape: s = 'rounded', zoom: zoomIn = false, instant = false } = {}) {
    ensureOverlay();
    endDrag();
    const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    const size = { w: Math.round(rect.w), h: Math.round(rect.h) };
    if (spot.active && !instant) {
      glideTo(c, size, s, zoomIn);
      return;
    }
    glide = null;
    if (zoom.el) setZoom(false);
    const wasActive = spot.active;
    spot.active = true;
    spot.pinned = true;
    shapeOverride = s;
    sizeOverride = size;
    spot.pinX = spot.x = c.x;
    spot.pinY = spot.y = c.y;
    rootEl.classList.add('pinned');
    clearTimeout(hudTimer);
    hudEl.classList.remove('show');
    measureToolbar();
    applyShape(true);
    if (!wasActive) fadeIn();
    peekToolbar();
    startLoop();
    if (zoomIn) setZoom(true, { quiet: true });
    reportState();
  }

  const PLACE_TOLERANCE = 2; // px (page): closer than this counts as the same place or size

  // Move the active spotlight to centre `c` and `size` (page coordinates) as
  // one motion: the zoom view goes straight from wherever it is to the new
  // goal (zoomed on the new area, or back to normal), and the hole travels
  // and resizes on screen alongside it. No zooming out first, no fading off
  // and on. If the spotlight is already placed there, with that shape and
  // zoom, nothing changes at all.
  function glideTo(c, size, s, zoomIn) {
    const before = { shape: shapeOverride, size: sizeOverride };
    const was = { shape: shape(), ...shapeSize(), x: spot.pinX, y: spot.pinY, zoomed: zoom.mode === 'in' };
    shapeOverride = s;
    sizeOverride = size;
    const to = shapeSize(); // as clamped to the window
    const plan = zoomIn ? zoomPlan(to) : null;
    const zoomed = !!plan && plan.scale >= ZOOM_MIN_SCALE;
    const near = (a, b) => Math.abs(a - b) <= PLACE_TOLERANCE;
    if (spot.pinned && was.shape === s && was.zoomed === zoomed
      && near(was.x, c.x) && near(was.y, c.y) && near(was.w, to.w) && near(was.h, to.h)) {
      shapeOverride = before.shape; // keep the exact size on screen
      sizeOverride = before.size;
      return;
    }

    const from = visual(); // where the hole is on screen now, mid-animation or not
    spot.pinned = true;
    spot.pinX = c.x;
    spot.pinY = c.y;
    rootEl.classList.add('pinned');
    clearTimeout(hudTimer);
    hudEl.classList.remove('show');
    if (zoomed) {
      beginZoom();
      zoomTo({ ox: plan.to.x - plan.scale * c.x, oy: plan.to.y - plan.scale * c.y, s: plan.scale });
      zoom.mode = 'in';
      rootEl.classList.add('zoomed');
      if (!was.zoomed) showHud(`Zoomed to ${Math.round(plan.scale * 100)}%`, 1400);
    } else if (zoom.el) {
      zoomTo({ ...IDENTITY });
      zoom.mode = 'out';
    }
    const v = zoomed ? zoom.goal : IDENTITY;
    glide = {
      from,
      to: { x: v.ox + v.s * c.x, y: v.oy + v.s * c.y, w: v.s * to.w, h: v.s * to.h },
      start: zoom.el ? zoom.start : performance.now(),
    };
    const { x, y } = spot;
    drawShape(drawn.w, drawn.h); // pick up a shape change right away…
    spot.x = x; // …without the snap to the new pin
    spot.y = y;
    syncZoomButton(); // also measures and shows the toolbar
    startLoop();
    reportState();
  }

  // One frame of a glide. Returns true while still gliding.
  function stepGlide() {
    const ms = settings.zoomDuration;
    const t = ms > 0 ? clamp((performance.now() - glide.start) / ms, 0, 1) : 1;
    if (t >= 1) {
      glide = null;
      const { w, h } = shapeSize();
      drawShape(w, h);
      spot.x = spot.pinX;
      spot.y = spot.pinY;
      return false;
    }
    const e = EASINGS[settings.zoomEasing](t);
    const { from: a, to: b } = glide;
    const mix = (p, q) => p + (q - p) * e;
    // The screen rect for this frame, through this frame's zoom view.
    const { ox, oy, s: k } = zoom.el ? zoom.view : IDENTITY;
    drawShape(mix(a.w, b.w) / k, mix(a.h, b.h) / k);
    spot.x = (mix(a.x, b.x) - ox) / k; // after drawShape, which snaps to the pin
    spot.y = (mix(a.y, b.y) - oy) / k;
    return true;
  }

  function setPinned(pinned) {
    if (!spot.active || pinned === spot.pinned) return;
    glide = null;
    setZoom(false); // any spotlight interaction zooms out first
    spot.pinned = pinned;
    rootEl.classList.toggle('pinned', pinned);
    if (pinned) {
      measureToolbar();
      clearTimeout(hudTimer);
      hudEl.classList.remove('show');
      const m = toPage(mouse.x, mouse.y);
      spot.pinX = spot.x = m.x;
      spot.pinY = spot.y = m.y;
      clampPin();
      render();
      peekToolbar();
      if (settings.autoZoomPlace) setZoom(true, { quiet: true });
    } else {
      endDrag();
      resetSize();
      showHud('Following the cursor · click to place', 1600);
      startLoop();
    }
    reportState();
  }

  function clampPin() {
    spot.pinX = clamp(spot.pinX, 0, innerWidth);
    spot.pinY = clamp(spot.pinY, 0, innerHeight);
    if (spot.pinned && !drag) {
      spot.x = spot.pinX;
      spot.y = spot.pinY;
    }
  }

  // ------------------------------------------------------------------- zoom

  // How far to zoom and where the zoomed spotlight goes.
  //
  // Scale: by default the spotlight fills ZOOM_FILL of the window, so some of
  // the surroundings stay visible. For large spotlights, where that would
  // barely zoom, go up to ZOOM_MIN_GAIN — but never past `fit`, the most that
  // keeps the whole spotlight on screen. Blending (rather than switching)
  // means a bigger spotlight always zooms a little less, never suddenly more.
  //
  // Position: centred when the toolbar fits above or below; otherwise shifted
  // down just enough to make room for the toolbar above (render() tucks the
  // toolbar inside the top edge if even that isn't possible).
  // `size`: the spotlight's (page) size to plan for; by default, its size now.
  function zoomPlan({ w, h } = drawn ?? shapeSize()) {
    const preferred = Math.min((innerWidth * ZOOM_FILL) / w, (innerHeight * ZOOM_FILL) / h);
    const fit = Math.min((innerWidth - 2 * ZOOM_MARGIN) / w, (innerHeight - 2 * ZOOM_MARGIN) / h);
    const scale = clamp(Math.max(preferred, Math.min(fit, ZOOM_MIN_GAIN)), 1, Math.min(fit, MAX_ZOOM));
    const zh = h * scale;
    const toolbarRoom = (toolbarSize.h || 34) + TOOLBAR_GAP + 8;
    const to = { x: innerWidth / 2, y: innerHeight / 2 };
    const top = (innerHeight - zh) / 2;
    if (top < toolbarRoom) {
      // No room above or below when centred: move down, staying on screen.
      const shifted = Math.min(toolbarRoom, innerHeight - ZOOM_MARGIN - zh);
      if (shifted > top) to.y = shifted + zh / 2;
    }
    return { scale, to };
  }

  function beginZoom() {
    if (zoom.el) return;
    const el = document.body || document.documentElement;
    const rect = el.getBoundingClientRect(); // unscaled: no transform yet
    zoom.el = el;
    zoom.base = { x: rect.left, y: rect.top };
    zoom.saved = ['transform', 'transform-origin', 'transition', 'will-change'].map((p) => [p, el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]);
    zoom.view = { ...IDENTITY };
    zoom.animating = false;
  }

  function restoreZoomStyle(prop) {
    const [, value, priority] = zoom.saved.find(([p]) => p === prop);
    if (value) zoom.el.style.setProperty(prop, value, priority);
    else zoom.el.style.removeProperty(prop);
  }

  let peekTimer = 0;
  function peekToolbar(ms = 1500) {
    toolbarEl.classList.add('peek');
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => toolbarEl?.classList.remove('peek'), ms);
  }

  function syncZoomButton() {
    const on = zoom.mode === 'in';
    zoomBtn.innerHTML = on ? `${ICONS.zoomOut}<span>Zoom out</span>` : ICONS.zoomIn;
    zoomBtn.title = on ? 'Zoom out' : 'Zoom in to the spotlight';
    zoomBtn.classList.toggle('active', on);
    measureToolbar();
    peekToolbar();
  }

  // Zoom in on the spotlight (on) or animate back to the normal view (off).
  // `quiet`: an automatic zoom skips the "make it smaller" notice. Returns
  // whether a zoom-in started.
  function setZoom(on, { quiet = false } = {}) {
    glide = null; // a cue's glide hands over to the ordinary easing
    if (on) {
      if (!spot.pinned || zoom.mode === 'in') return false;
      const plan = zoomPlan();
      if (plan.scale < ZOOM_MIN_SCALE) {
        if (!quiet) showHud('Make the spotlight smaller to zoom in', 1600);
        return false;
      }
      endDrag();
      beginZoom();
      // Spotlight centre (page coords) -> plan.to on screen, at plan.scale.
      zoomTo({ ox: plan.to.x - plan.scale * spot.pinX, oy: plan.to.y - plan.scale * spot.pinY, s: plan.scale });
      zoom.mode = 'in';
      rootEl.classList.add('zoomed');
      showHud(`Zoomed to ${Math.round(plan.scale * 100)}%`, 1400);
    } else {
      if (!zoom.el || zoom.mode === 'out') return false;
      zoomTo({ ...IDENTITY });
      zoom.mode = 'out';
    }
    syncZoomButton();
    startLoop();
    reportState();
    return on;
  }

  // Back to normal size around the screen point (px, py): the page point
  // under it stays exactly there, so a handle or edge grabbed while zoomed
  // stays under the pointer, at the spotlight's real size. The page is left
  // offset until the drag ends.
  function anchorZoomOut(px, py) {
    if (!zoom.el) return;
    const p = toPage(px, py);
    zoomTo({ ox: px - p.x, oy: py - p.y, s: 1 });
    zoom.mode = 'anchored';
    syncZoomButton();
    startLoop();
    reportState();
  }

  // Animate from wherever the view is now (possibly mid-animation) to `goal`.
  function zoomTo(goal) {
    zoom.from = { ...zoom.view };
    zoom.goal = goal;
    zoom.start = performance.now();
  }

  // Returns true while still animating.
  function stepZoom() {
    const v = zoom.view;
    const { from: f, goal: g } = zoom;
    const ms = settings.zoomDuration;
    const t = ms > 0 ? clamp((performance.now() - zoom.start) / ms, 0, 1) : 1;
    const moving = t < 1;
    const e = EASINGS[settings.zoomEasing](t);
    v.s = f.s + (g.s - f.s) * e;
    v.ox = f.ox + (g.ox - f.ox) * e;
    v.oy = f.oy + (g.oy - f.oy) * e;

    if (!moving && zoom.mode === 'out') {
      endZoom();
    } else if (moving || zoom.animating) {
      // screen = o + s·v  for page point v, applied to <body> scaled around
      // its own top-left: screen = base + t + s·(v − base)  =>  t = o + (s−1)·base
      const tx = v.ox + (v.s - 1) * zoom.base.x;
      const ty = v.oy + (v.s - 1) * zoom.base.y;
      const st = zoom.el.style;
      st.setProperty('transform-origin', '0 0', 'important');
      st.setProperty('transition', 'none', 'important');
      st.setProperty('transform', `translate(${tx}px, ${ty}px) scale(${v.s})`, 'important');
      // While animating, have the compositor scale the page as one layer
      // instead of repainting all of it every frame; once settled, drop that
      // so the page re-renders sharply at its final scale.
      if (moving) st.setProperty('will-change', 'transform', 'important');
      else restoreZoomStyle('will-change');
      zoom.animating = moving;
    }
    paint();
    return moving;
  }

  function endZoom() {
    const el = zoom.el;
    if (!el) return;
    for (const [prop, value, priority] of zoom.saved) {
      if (value) el.style.setProperty(prop, value, priority);
      else el.style.removeProperty(prop);
    }
    Object.assign(zoom, { mode: 'none', view: { ...IDENTITY }, from: { ...IDENTITY }, goal: { ...IDENTITY }, start: 0, el: null, base: null, saved: null, animating: false });
    rootEl?.classList.remove('zoomed');
  }

  // ------------------------------------------------- dragging and resizing

  // One pointer-capture gesture for both: the ring edge and the ⠿ handle move
  // the spotlight; the white square resizes it.
  function onDragStart(e) {
    if (!spot.pinned || e.button !== 0) return;
    glide = null;
    // Zoomed: return to normal size around the grabbed point, so the handle or
    // edge stays under the pointer and the spotlight keeps its size.
    if (zoom.el) anchorZoomOut(e.clientX, e.clientY);
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag = { el: e.currentTarget, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY };
    const corner = e.currentTarget.dataset?.corner;
    if (corner) {
      const { w, h } = drawn;
      drag.resize = {
        corner, w, h,
        left: spot.pinX - w / 2, top: spot.pinY - h / 2,
        right: spot.pinX + w / 2, bottom: spot.pinY + h / 2,
      };
    } else {
      const p = toPage(e.clientX, e.clientY);
      drag.offX = spot.pinX - p.x;
      drag.offY = spot.pinY - p.y;
      rootEl.classList.add('dragging');
    }
    updateHover();
  }

  function onDragMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.resize) {
      resizeTo(e.clientX, e.clientY);
      return;
    }
    const p = toPage(e.clientX, e.clientY);
    spot.pinX = p.x + drag.offX;
    spot.pinY = p.y + drag.offY;
    spot.x = spot.pinX; // no easing while dragging: it should feel attached
    spot.y = spot.pinY;
    render();
  }

  // Resize by the pointer's movement since the drag started, keeping the
  // opposite corner fixed. Using the delta (not the absolute position) means the
  // handle doesn't jump, wherever on the outline it sits.
  function resizeTo(px, py) {
    const { corner, left, top, right, bottom, w: w0, h: h0 } = drag.resize;
    // Bottom-right handle grows with +x/+y and keeps the top-left fixed;
    // top-left handle is the mirror image.
    const sign = corner === 'se' ? 1 : -1;
    // On a curved outline the handle sits at (0.5 + 0.5·cos45°) of the size,
    // so scale the movement up to keep the handle under the pointer.
    const k = shape() === 'circle' ? 2 / (1 + Math.SQRT1_2) : 1;
    const dx = (px - drag.startX) * k * sign;
    const dy = (py - drag.startY) * k * sign;
    const max = maxSize();
    let w = Math.round(clamp(w0 + dx, MIN_SIZE, max.w));
    let h = Math.round(clamp(h0 + dy, MIN_SIZE, max.h));
    if (shape() === 'circle') {
      w = h = Math.round(clamp(w0 + (dx + dy) / 2, MIN_SIZE, max.w));
    }
    spot.pinX = spot.x = corner === 'se' ? left + w / 2 : right - w / 2;
    spot.pinY = spot.y = corner === 'se' ? top + h / 2 : bottom - h / 2;
    sizeOverride = { w, h };
    drag.resized = true;
    applyShape(true);
    showHud(shape() === 'circle' ? `${w}px` : `${w} × ${h}px`, 900);
  }

  function onDragEnd(e) {
    if (!drag || (e && e.pointerId !== drag.pointerId)) return;
    // Finishing a resize of a placed spotlight zooms in to the new area.
    const zoomAfter = settings.autoZoomResize && !!drag.resized && e?.type === 'pointerup';
    endDrag();
    if (zoomAfter && setZoom(true, { quiet: true })) return;
    // Otherwise glide an anchored (offset) page back to its normal position;
    // the spotlight moves with it, still framing the same content.
    if (zoom.mode === 'anchored') setZoom(false);
  }

  function endDrag() {
    if (!drag) return;
    try { drag.el.releasePointerCapture(drag.pointerId); } catch { /* already released */ }
    drag = null;
    rootEl?.classList.remove('dragging');
    updateHover();
  }

  // ------------------------------------------------------------- frame loop

  function startLoop() {
    if (!rafId) rafId = requestAnimationFrame(tick);
  }

  function tick() {
    rafId = 0;
    let moving = false;
    if (zoom.el && stepZoom()) moving = true;
    if (!spot.active) {
      if (moving) { // let a zoom-out finish while fading
        render();
        startLoop();
      }
      return;
    }

    if (glide) {
      if (stepGlide()) moving = true;
      render();
      if (moving) startLoop();
      return;
    }

    const m = toPage(mouse.x, mouse.y);
    const tx = spot.pinned ? spot.pinX : m.x;
    const ty = spot.pinned ? spot.pinY : m.y;
    const dx = tx - spot.x;
    const dy = ty - spot.y;
    if (Math.abs(dx) > FOLLOW_SNAP || Math.abs(dy) > FOLLOW_SNAP) {
      spot.x += dx * FOLLOW_EASE;
      spot.y += dy * FOLLOW_EASE;
      moving = true;
    } else {
      spot.x = tx;
      spot.y = ty;
    }

    if (!drag) {
      const target = shapeSize();
      const dw = target.w - drawn.w;
      const dh = target.h - drawn.h;
      if (Math.abs(dw) > SIZE_SNAP || Math.abs(dh) > SIZE_SNAP) {
        drawShape(drawn.w + dw * SIZE_EASE, drawn.h + dh * SIZE_EASE);
        moving = true;
      } else if (dw || dh) {
        drawShape(target.w, target.h);
      }
    }

    render();
    if (moving) startLoop(); // idle once converged; input restarts it
  }


  // ------------------------------------------------------- disappearing ink

  let inkCanvas = null;
  let inkCtx = null;
  let inkStrokes = []; // each: array of { x, y, t } in screen coordinates
  let inkStroke = null; // the stroke being drawn while the draw shortcut is held
  let inkRaf = 0;

  // The canvas only has a backing store while there's ink to show: a
  // full-screen canvas at device resolution is a lot of memory and an extra
  // layer for Chrome to composite over the page. inkFrame() shrinks it again.
  function sizeInk() {
    if (!inkCanvas || !inkStrokes.length) return;
    const dpr = window.devicePixelRatio || 1;
    inkCanvas.width = Math.round(innerWidth * dpr);
    inkCanvas.height = Math.round(innerHeight * dpr);
    inkCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function startInk() {
    if (inkStroke) return;
    ensureOverlay();
    inkStroke = [{ x: mouse.x, y: mouse.y, t: performance.now() }];
    inkStrokes.push(inkStroke);
    if (!inkCanvas.width) sizeInk();
    startInkLoop();
  }

  function endInk() {
    inkStroke = null;
  }

  function addInkPoint(x, y) {
    const last = inkStroke[inkStroke.length - 1];
    if (Math.hypot(x - last.x, y - last.y) < 1) return;
    inkStroke.push({ x, y, t: performance.now() });
    startInkLoop();
  }

  function startInkLoop() {
    if (!inkRaf) inkRaf = requestAnimationFrame(inkFrame);
  }

  // Redraw every live stroke; each segment's opacity comes from its own age,
  // so a stroke disappears from its start, in the order it was drawn.
  function inkFrame() {
    inkRaf = 0;
    const now = performance.now();
    const life = INK_HOLD + INK_FADE;
    inkCtx.clearRect(0, 0, innerWidth, innerHeight);
    inkCtx.lineCap = 'round';
    inkCtx.lineJoin = 'round';
    inkCtx.lineWidth = INK_WIDTH;
    const color = /^#[0-9a-f]{6}$/i.test(settings.inkColor) ? settings.inkColor : DEFAULTS.inkColor;
    inkCtx.strokeStyle = color;
    inkCtx.fillStyle = color;

    // Fully opaque segments go into one path, stroked once at the end; only
    // fading segments need their own stroke (each has its own alpha).
    const opaque = new Path2D();
    for (const stroke of inkStrokes) {
      // Drop points that have fully faded (keep one to start the next segment).
      while (stroke.length > 1 && now - stroke[1].t > life) stroke.shift();
      if (stroke.length === 1) {
        // A dot (pressed without moving yet).
        const p = stroke[0];
        const a = 1 - clamp((now - p.t - INK_HOLD) / INK_FADE, 0, 1);
        if (a > 0) {
          inkCtx.globalAlpha = a;
          inkCtx.beginPath();
          inkCtx.arc(p.x, p.y, INK_WIDTH / 2, 0, Math.PI * 2);
          inkCtx.fill();
        }
        continue;
      }
      for (let i = 1; i < stroke.length; i++) {
        const a0 = stroke[i - 1];
        const a1 = stroke[i];
        const alpha = 1 - clamp((now - a1.t - INK_HOLD) / INK_FADE, 0, 1);
        if (alpha <= 0) continue;
        // Smooth through midpoints with quadratic curves.
        const m0 = i > 1 ? { x: (stroke[i - 2].x + a0.x) / 2, y: (stroke[i - 2].y + a0.y) / 2 } : a0;
        const m1 = { x: (a0.x + a1.x) / 2, y: (a0.y + a1.y) / 2 };
        const path = alpha < 1 ? new Path2D() : opaque;
        path.moveTo(m0.x, m0.y);
        path.quadraticCurveTo(a0.x, a0.y, m1.x, m1.y);
        if (i === stroke.length - 1) path.lineTo(a1.x, a1.y);
        if (alpha < 1) {
          inkCtx.globalAlpha = alpha;
          inkCtx.stroke(path);
        }
      }
    }
    inkCtx.globalAlpha = 1;
    inkCtx.stroke(opaque);

    // Forget strokes that have completely faded.
    inkStrokes = inkStrokes.filter((st) => st === inkStroke || now - st[st.length - 1].t <= life);
    if (inkStrokes.length) startInkLoop();
    else inkCanvas.width = inkCanvas.height = 0; // free the backing store
  }

  function onKeyDown(e) {
    if (!Hotkeys.matches(hotkeys.draw, e)) return;
    e.preventDefault(); // don't type "∂" or trigger the page's own shortcut
    e.stopImmediatePropagation();
    if (!e.repeat) startInk();
  }

  // Drawing stops when the key, or one of the modifiers it needs, is let go.
  const MODIFIER_FLAG = { Alt: 'alt', Shift: 'shift', Control: 'ctrl', Meta: 'meta' };

  function onKeyUp(e) {
    const hk = hotkeys.draw;
    if (inkStroke && (!hk || e.code === hk.code || hk[MODIFIER_FLAG[e.key]])) endInk();
  }

  // ------------------------------------------------------------ page events

  const fromOverlay = (e) => !!host && e.composedPath().includes(host);

  function onMouseMove(e) {
    mouse.x = e.clientX;
    mouse.y = e.clientY;
    if (inkStroke) addInkPoint(mouse.x, mouse.y);
    if (!spot.active) return;
    if (spot.pinned) updateHover();
    else startLoop();
  }

  function onPointerDown(e) {
    if (spot.pinned) {
      onOutsidePress(e);
      return;
    }
    if (!spot.active || e.button !== 0 || fromOverlay(e)) return;
    // This click places the spotlight; don't let it also click the page.
    mouse.x = e.clientX;
    mouse.y = e.clientY;
    setPinned(true);
    e.preventDefault();
    e.stopImmediatePropagation();
    swallowClick = true;
    clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => { swallowClick = false; }, 800);
  }

  function onSwallowable(e) {
    if (!swallowClick || fromOverlay(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === 'click') swallowClick = false;
  }

  // Whether (x, y) is page area around a placed spotlight. Not while a cue is
  // being recorded (its spotlight is being set up), and a scrollbar (outside
  // the page's client area) doesn't count.
  function isOutside(e) {
    if (!spot.active || !spot.pinned || drag || fromOverlay(e) || api.outsidePaused()) return false;
    const doc = document.documentElement;
    if (e.clientX >= doc.clientWidth || e.clientY >= doc.clientHeight) return false;
    return edgeDistance(e.clientX, e.clientY) > 0;
  }

  // A press outside a placed spotlight: kept from the page (blockOutside),
  // and/or turns the spotlight off (closeOnOutside, left button only).
  function onOutsidePress(e) {
    blockGesture = false;
    if (!isOutside(e)) return;
    if (settings.blockOutside) {
      blockGesture = true;
      clearTimeout(blockTimer);
      blockTimer = setTimeout(() => { blockGesture = false; }, 800);
      onBlockable(e);
    }
    if (settings.closeOnOutside && e.button === 0) setSpotlight(false);
  }

  // Keep the rest of a blocked press, and any wheel outside the spotlight,
  // from the page. stopPropagation, not stopImmediatePropagation, so cues.js
  // (also on window) still sees the click: it can end a cue, though it won't
  // trigger one.
  function onBlockable(e) {
    if (e.type === 'wheel' ? !(settings.blockOutside && isOutside(e)) : !blockGesture) return;
    if (e.type !== 'contextmenu') e.preventDefault(); // the browser's own menu still opens
    e.stopPropagation();
    blockedEvents.add(e);
    if (e.type === 'click' || e.type === 'contextmenu') blockGesture = false;
  }

  // A non-passive wheel listener makes every scroll wait for the page's main
  // thread, which slows scrolling (and the shared video) on busy pages. So
  // it's only there while it can block: blockOutside on a placed spotlight.
  const WHEEL_OPTS = { capture: true, passive: false };
  let wheelOn = false;
  function syncWheel() {
    const want = settings.blockOutside && spot.active && spot.pinned;
    if (want === wheelOn) return;
    wheelOn = want;
    if (want) window.addEventListener('wheel', onBlockable, WHEEL_OPTS);
    else window.removeEventListener('wheel', onBlockable, WHEEL_OPTS);
  }

  function onResize() {
    sizeInk();
    glide = null; // its end point was for the old window size
    clampPin();
    if (zoom.mode === 'in') {
      const plan = zoomPlan();
      zoomTo({ ox: plan.to.x - plan.scale * spot.pinX, oy: plan.to.y - plan.scale * spot.pinY, s: plan.scale });
    }
    if (zoom.el) startLoop();
    if (inkStrokes.length) startInkLoop(); // resizing the canvas cleared it
    if (spot.active) {
      paint();
      render();
    }
  }

  // ------------------------------------------------- extension integration

  const stateListeners = new Set();

  function getState() {
    return { spotlight: spot.active, pinned: spot.pinned, zoomed: zoom.mode === 'in', viewport: { w: innerWidth, h: innerHeight } };
  }

  function reportState() {
    syncWheel();
    for (const fn of stateListeners) fn(getState());
    try {
      chrome.runtime.sendMessage({ type: 'state', state: getState() }).catch(() => {});
    } catch {
      teardown(); // extension was reloaded/removed; this copy is orphaned
    }
  }

  function onMessage(msg, _sender, sendResponse) {
    switch (msg?.action) {
      case 'toggleSpotlight': setSpotlight(!spot.active); break;
      case 'setSpotlight': setSpotlight(!!msg.value); break;
      case 'getState': break;
      default: return;
    }
    sendResponse(getState());
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;
    if (changes.hotkeys) {
      hotkeys = Hotkeys.resolve(changes.hotkeys.newValue);
      endInk();
    }
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in DEFAULTS) settings[key] = newValue ?? DEFAULTS[key];
    }
    normalizeSettings();
    syncWheel();
    // A new size or shape from the popup replaces any handle resize, and
    // counts as a spotlight interaction, so it zooms out.
    if (changes.width || changes.height || changes.shape) {
      sizeOverride = null;
      shapeOverride = null;
      if (zoomBtn) setZoom(false);
    }
    applyShape();
    applyEffect();
    applyOutline();
  }

  const listeners = [
    [window, 'mousemove', onMouseMove, { capture: true, passive: true }],
    // Right-click menu: start the spotlight exactly where the menu was opened.
    [window, 'contextmenu', onMouseMove, { capture: true, passive: true }],
    [window, 'pointerdown', onPointerDown, { capture: true }],
    [window, 'mousedown', onSwallowable, { capture: true }],
    [window, 'pointerup', onSwallowable, { capture: true }],
    [window, 'mouseup', onSwallowable, { capture: true }],
    [window, 'click', onSwallowable, { capture: true }],
    ...['mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'].map((type) => [window, type, onBlockable, { capture: true }]),
    [window, 'resize', onResize, { passive: true }],
    [window, 'keydown', onKeyDown, { capture: true }],
    [window, 'keyup', onKeyUp, { capture: true }],
    [window, 'blur', endInk],
  ];

  function teardown() {
    document.removeEventListener(TEARDOWN_EVENT, teardown);
    for (const [target, type, fn, opts] of listeners) target.removeEventListener(type, fn, opts);
    window.removeEventListener('wheel', onBlockable, WHEEL_OPTS);
    cancelAnimationFrame(rafId);
    clearTimeout(hudTimer);
    clearTimeout(swallowTimer);
    clearTimeout(blockTimer);
    clearTimeout(peekTimer);
    cancelAnimationFrame(inkRaf);
    endZoom();
    host?.remove();
    stateListeners.clear();
    if (globalThis.__spotlight === api) delete globalThis.__spotlight;
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch {
      // extension context already gone
    }
  }

  // For cues.js, which runs in the same content-script world (never visible
  // to the page). Geometry is in page coordinates: the normal, unzoomed view.
  const api = {
    place: placeSpotlight,
    setSpotlight,
    setZoom: (on) => setZoom(on, { quiet: true }),
    setShape: (s) => { shapeOverride = s; applyShape(); },
    showHud,
    getState,
    // The placed spotlight's centre and size.
    getSpot: () => ({ ...getState(), shape: shape(), x: spot.pinX, y: spot.pinY, ...shapeSize() }),
    // The zoom transform: a page point v is shown at  o + s·v  on screen.
    view: () => (zoom.el ? { ...zoom.view } : { ...IDENTITY }),
    // Add cue UI to the overlay's shadow root, so the spotlight ignores clicks on it.
    mount: (node) => { ensureOverlay(); rootEl.appendChild(node); },
    isOverlay: fromOverlay,
    // Whether the spotlight kept this event from the page (blockOutside).
    isBlocked: (e) => !!e && blockedEvents.has(e),
    // cues.js replaces this: true while a cue is being recorded, when clicks
    // outside the spotlight are neither blocked nor close it.
    outsidePaused: () => false,
    onState: (fn) => { stateListeners.add(fn); },
  };
  globalThis.__spotlight = api;

  for (const [target, type, fn, opts] of listeners) target.addEventListener(type, fn, opts);
  document.addEventListener(TEARDOWN_EVENT, teardown);
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.storage.local.get(DEFAULTS).then((stored) => {
    settings = { ...DEFAULTS, ...stored };
    normalizeSettings();
    applyShape();
    applyEffect();
    applyOutline();
  }).catch(() => {});
  Hotkeys.load().then((stored) => { hotkeys = stored; }).catch(() => {});
})();
