// Spotlight — technology hover cards on sentry.io.
//
// Hover a platform icon and a small card shows the framework or language, its
// version, and the Sentry SDK version. Design, behaviour and the reasons behind
// them: docs/adr/0001-sentry-technology-hover-cards.md. Keep that ADR current.
//
// Fast and reliable comes first (this runs in live demos): two API calls per
// org per page session (both made when the page is idle), per-event lookups
// only on hover, everything cached, and any failure falls back to a card with
// just the name. Nothing here ever throws into the page.

(() => {
  'use strict';

  // If an older copy is still in the page (extension reloaded), have it clean up.
  const TEARDOWN_EVENT = 'spotlight:sentry-cards-teardown';
  document.dispatchEvent(new CustomEvent(TEARDOWN_EVENT));

  // ===========================================================================
  // SENTRY-SPECIFIC DEPENDENCIES — everything that breaks when Sentry changes
  // lives in this block. See "Maintenance" in
  // docs/adr/0001-sentry-technology-hover-cards.md for how to recheck each one.
  // ===========================================================================

  // 1. Icon detection. Most icons: <img data-test-id="platform-icon-<slug>">.
  //    Direct PlatformIcon: <img alt="<slug>"> or <div role="img" aria-label="<slug>">.
  //    alt/aria-label only count when the value is a slug we know (PLATFORM_NAMES),
  //    so avatars and other images never match. "default" gets no card.
  const ICON_SELECTOR = 'img[data-test-id^="platform-icon-"], img[alt], [role="img"][aria-label]';
  const ICON_TEST_ID_PREFIX = 'platform-icon-';
  //    Some views cover their icons with a transparent, empty link and make the
  //    icons themselves `pointer-events: none` (the issue details trace preview does,
  //    via IssuesTraceOverlayContainer), so the icons never receive pointer events.
  //    An empty <a> under the pointer is treated as such an overlay, and the icon is
  //    found by position in the markup near it (see iconAt()).
  const OVERLAY_SELECTOR = 'a:empty';
  function iconSlug(el) {
    const testId = el.getAttribute('data-test-id') || '';
    if (testId.startsWith(ICON_TEST_ID_PREFIX)) {
      const slug = testId.slice(ICON_TEST_ID_PREFIX.length);
      return slug && slug !== 'default' ? slug : null;
    }
    const label = (el.getAttribute('alt') || el.getAttribute('aria-label') || '').trim();
    return Object.hasOwn(PLATFORM_NAMES, label) ? label : null;
  }

  // 2. Project / event resolution.
  //    Project: the icon sits inside a link to /projects/<slug>/ (project cards,
  //    issue stream, ...); otherwise the slug in Sentry's own open tooltip (3).
  //    Event: issue details has a link to the event's raw JSON,
  //    <host>/api/0/projects/<org>/<project>/events/<32 hex>/json/ ; an icon whose
  //    project matches that link's project is bound to that event.
  const PROJECT_LINK_SELECTOR = 'a[href*="/projects/"]';
  const PROJECT_LINK_RE = /\/projects\/([^/?#]+)\//;
  const EVENT_JSON_LINK_SELECTOR = 'a[href*="/events/"][href$="/json/"]';
  const EVENT_JSON_LINK_RE = /\/api\/0\/projects\/[^/]+\/([^/]+)\/events\/([0-9a-f]{32})\/json\/$/;

  // 3. Sentry's own tooltip on an icon (shows only the project slug). While open,
  //    the trigger (an ancestor of the icon) has aria-describedby -> a
  //    role="tooltip" container, which holds the content element carrying
  //    data-tooltip. The container is what gets hidden; the content has the slug.
  const TOOLTIP_CONTENT_SELECTOR = '[data-tooltip]';

  // 4. API (same origin as the page, using the logged-in session). The page host
  //    (customer domain, region host or sentry.io) serves all of these.
  const ORG_PATH_RE = /^\/organizations\/([^/]+)\//;
  const NOT_ORG_HOSTS = new Set(['www', 'us', 'de', 'docs', 'blog', 'help', 'status', 'develop', 'sentry']);
  //   Org-wide SDK query (same as organization_sdk_updates.py). Rows: one per
  //   project + SDK name + SDK version seen in the window.
  const sdkQueryUrl = (origin, org) => `${origin}/api/0/organizations/${enc(org)}/events/?` + new URLSearchParams([
    ['field', 'project'], ['field', 'sdk.name'], ['field', 'sdk.version'], ['field', 'last_seen()'],
    ['query', 'has:sdk.version'], ['statsPeriod', '24h'], ['project', '-1'], ['dataset', 'errors'],
    ['per_page', '100'], ['sort', '-last_seen()'],
  ]);
  const SDK_ROW = { project: 'project', name: 'sdk.name', version: 'sdk.version' };
  //   SDK index: { "<sdk name>": { version: "<latest>", ... }, ... }
  const sdkIndexUrl = (origin, org) => `${origin}/api/0/organizations/${enc(org)}/sdks/`;
  //   One event: top-level `sdk` {name, version}, `contexts.<key>.version`,
  //   `contexts.runtime` {name, version}, `packages` { "<package>": "<version>" }.
  const eventUrl = (origin, org, project, eventId) =>
    `${origin}/api/0/organizations/${enc(org)}/events/${enc(project)}:${eventId}/`;

  // 5. Platform slug -> display name. Unknown slugs fall back to a readable slug.
  const PLATFORM_NAMES = {
    'javascript': 'JavaScript', 'javascript-react': 'React', 'javascript-nextjs': 'Next.js',
    'javascript-vue': 'Vue', 'javascript-angular': 'Angular', 'javascript-svelte': 'Svelte',
    'javascript-sveltekit': 'SvelteKit', 'javascript-remix': 'Remix', 'javascript-astro': 'Astro',
    'javascript-nuxt': 'Nuxt', 'javascript-solid': 'Solid', 'javascript-ember': 'Ember',
    'javascript-gatsby': 'Gatsby', 'javascript-electron': 'Electron', 'javascript-tanstackstart-react': 'TanStack Start',
    'react': 'React', 'react-native': 'React Native', 'node': 'Node.js', 'node-express': 'Express',
    'node-koa': 'Koa', 'node-fastify': 'Fastify', 'node-nestjs': 'NestJS', 'node-connect': 'Connect',
    'node-hapi': 'Hapi', 'node-awslambda': 'AWS Lambda (Node.js)', 'node-gcpfunctions': 'Google Cloud Functions (Node.js)',
    'bun': 'Bun', 'deno': 'Deno', 'nextjs': 'Next.js',
    'python': 'Python', 'python-django': 'Django', 'python-flask': 'Flask', 'python-fastapi': 'FastAPI',
    'python-celery': 'Celery', 'python-starlette': 'Starlette', 'python-aiohttp': 'aiohttp', 'python-tornado': 'Tornado',
    'python-pyramid': 'Pyramid', 'python-bottle': 'Bottle', 'python-sanic': 'Sanic', 'python-quart': 'Quart',
    'python-awslambda': 'AWS Lambda (Python)', 'python-gcpfunctions': 'Google Cloud Functions (Python)',
    'python-rq': 'RQ', 'python-asgi': 'ASGI', 'python-wsgi': 'WSGI', 'python-litestar': 'Litestar',
    'ruby': 'Ruby', 'ruby-rails': 'Ruby on Rails', 'ruby-rack': 'Rack', 'ruby-sinatra': 'Sinatra',
    'php': 'PHP', 'php-laravel': 'Laravel', 'php-symfony': 'Symfony', 'php-symfony2': 'Symfony',
    'java': 'Java', 'java-spring': 'Spring', 'java-spring-boot': 'Spring Boot', 'java-android': 'Android (Java)',
    'java-log4j2': 'Log4j 2', 'java-logback': 'Logback', 'java-appengine': 'App Engine (Java)',
    'kotlin': 'Kotlin', 'android': 'Android', 'apple': 'Apple', 'apple-ios': 'iOS', 'apple-macos': 'macOS',
    'cocoa': 'Cocoa', 'cocoa-swift': 'Swift', 'cocoa-objc': 'Objective-C', 'swift': 'Swift',
    'dart': 'Dart', 'dart-flutter': 'Flutter', 'flutter': 'Flutter',
    'dotnet': '.NET', 'dotnet-aspnetcore': 'ASP.NET Core', 'dotnet-aspnet': 'ASP.NET', 'dotnet-maui': '.NET MAUI',
    'dotnet-wpf': 'WPF', 'dotnet-winforms': 'Windows Forms', 'dotnet-blazor': 'Blazor', 'dotnet-xamarin': 'Xamarin',
    'csharp': 'C#', 'unity': 'Unity', 'unreal': 'Unreal Engine', 'godot': 'Godot',
    'go': 'Go', 'go-echo': 'Echo', 'go-fasthttp': 'FastHTTP', 'go-fiber': 'Fiber', 'go-gin': 'Gin',
    'go-http': 'Go net/http', 'go-iris': 'Iris', 'go-martini': 'Martini', 'go-negroni': 'Negroni',
    'rust': 'Rust', 'native': 'Native', 'c': 'C', 'cpp': 'C++', 'native-qt': 'Qt',
    'elixir': 'Elixir', 'perl': 'Perl', 'powershell': 'PowerShell', 'groovy': 'Groovy', 'scala': 'Scala',
    'minidump': 'Minidump', 'electron': 'Electron', 'capacitor': 'Capacitor', 'cordova': 'Cordova', 'ionic': 'Ionic',
    'nintendo-switch': 'Nintendo Switch', 'playstation': 'PlayStation', 'xbox': 'Xbox',
  };

  // 6. Platform slug -> the `contexts` key holding that framework's version (step 1
  //    of the framework lookup). Unity may not send a version; it then falls through.
  const FRAMEWORK_CONTEXT = {
    'javascript-react': 'react', 'react': 'react', 'javascript-angular': 'angular',
    'php-laravel': 'laravel', 'java-spring': 'spring', 'java-spring-boot': 'spring',
    'unity': 'unity', 'react-native': 'react_native', 'dart-flutter': 'flutter', 'flutter': 'flutter',
  };

  // 7. Platform slug -> package name in the event's `packages` (step 2). A missing
  //    entry only means the card falls back to the runtime version.
  const FRAMEWORK_PACKAGE = {
    'python-django': 'django', 'python-flask': 'flask', 'python-fastapi': 'fastapi',
    'python-celery': 'celery', 'python-starlette': 'starlette', 'python-aiohttp': 'aiohttp',
    'python-tornado': 'tornado', 'python-pyramid': 'pyramid', 'python-bottle': 'bottle',
    'python-sanic': 'sanic', 'python-quart': 'quart', 'python-litestar': 'litestar',
    'ruby-rails': 'rails', 'ruby-sinatra': 'sinatra', 'ruby-rack': 'rack',
    'php-laravel': 'laravel/framework', 'php-symfony': 'symfony/symfony',
    'node-express': 'express', 'node-koa': 'koa', 'node-fastify': 'fastify',
    'node-nestjs': '@nestjs/core', 'javascript-nextjs': 'next', 'nextjs': 'next',
  };

  // ===========================================================================
  // End of Sentry-specific block.
  // ===========================================================================

  const SETTING = 'techCards';
  const HOVER_DELAY_MS = 300;
  const FETCH_TIMEOUT_MS = 6000;
  const enc = encodeURIComponent;

  let enabled = true;
  let host = null;       // shadow host for the card
  let card = null;
  let current = null;    // { icon, token } for the card being shown
  let hoverTimer = 0;
  let hoverIcon = null;
  const tooltipsHidden = [];

  // ---- org + page-load prefetch ---------------------------------------------

  const orgState = new Map(); // org -> { origin, sdks: Promise<rows|null>, index: Promise<index|null> }
  const events = new Map();   // `${org}/${project}:${id}` -> Promise<info|null>
  const eventValues = new Map(); // same keys -> resolved info, for one-pass rendering
  const aborters = new Set();
  let lastOrg = null;

  function currentOrg() {
    const m = ORG_PATH_RE.exec(location.pathname);
    if (m) return m[1];
    const sub = location.hostname.endsWith('.sentry.io') ? location.hostname.slice(0, -'.sentry.io'.length) : '';
    return sub && !sub.includes('.') && !NOT_ORG_HOSTS.has(sub) ? sub : null;
  }

  async function getJson(url) {
    const ctrl = new AbortController();
    aborters.add(ctrl);
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { credentials: 'include', signal: ctrl.signal });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      aborters.delete(ctrl);
    }
  }

  // Starts the two page-load calls for this org, once per page session.
  function prefetch() {
    if (!enabled) return null;
    const org = currentOrg();
    if (!org) return null;
    lastOrg = org;
    let st = orgState.get(org);
    if (!st) {
      const origin = location.origin;
      st = { origin };
      orgState.set(org, st);
      // Both calls wait until the page is idle and share one idle slot; a null
      // result (failure) is cached too, so a broken API is never retried per hover.
      st.ready = new Promise((resolve) => {
        const run = () => resolve([
          getJson(sdkQueryUrl(origin, org)).then(summarizeSdkRows),
          getJson(sdkIndexUrl(origin, org)),
        ]);
        if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 4000 });
        else setTimeout(run, 1500);
      });
      // `*Value` are set when resolved, so repeat hovers can render in one pass.
      st.sdks = st.ready.then((p) => p[0]).then((v) => (st.sdksValue = v, v));
      st.index = st.ready.then((p) => p[1]).then((v) => (st.indexValue = v, v));
    }
    return st;
  }

  // rows -> Map(project slug -> { name, version, others })
  function summarizeSdkRows(data) {
    const rows = data && Array.isArray(data.data) ? data.data : null;
    if (!rows) return null;
    const byProject = new Map();
    for (const r of rows) {
      const project = r[SDK_ROW.project], name = r[SDK_ROW.name], version = r[SDK_ROW.version];
      if (!project || !name || !version) continue;
      if (!byProject.has(project)) byProject.set(project, new Map());
      byProject.get(project).set(`${name}@${version}`, { name, version });
    }
    const out = new Map();
    for (const [project, seen] of byProject) {
      const all = [...seen.values()].sort((a, b) => compareVersions(b.version, a.version));
      out.set(project, { name: all[0].name, version: all[0].version, others: all.length - 1 });
    }
    return out;
  }

  // ---- version helpers ------------------------------------------------------

  function compareVersions(a, b) {
    const pa = String(a).split(/[.\-+]/), pb = String(b).split(/[.\-+]/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = parseInt(pa[i], 10), y = parseInt(pb[i], 10);
      if (Number.isNaN(x) || Number.isNaN(y)) break;
      if (x !== y) return x - y;
    }
    return 0;
  }
  const cleanVersion = (v) => (v == null ? '' : String(v).trim().replace(/^v(?=\d)/i, ''));

  function displayName(slug) {
    if (PLATFORM_NAMES[slug]) return PLATFORM_NAMES[slug];
    return slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  // ---- event lookup ---------------------------------------------------------

  const eventKey = (org, project, id, slug) => `${org}/${project}:${id}/${slug}`;

  function loadEvent(org, origin, project, eventId, slug) {
    const key = eventKey(org, project, eventId, slug);
    let p = events.get(key);
    if (!p) {
      p = getJson(eventUrl(origin, org, project, eventId)).then((ev) => {
        const info = ev ? parseEvent(ev, slug) : null;
        if (info) eventValues.set(key, info);
        else events.delete(key); // a failed lookup is retried on the next hover
        return info;
      });
      events.set(key, p);
    }
    return p;
  }

  function parseEvent(ev, slug) {
    const sdk = ev.sdk && ev.sdk.name && ev.sdk.version ? { name: ev.sdk.name, version: cleanVersion(ev.sdk.version) } : null;
    const contexts = ev.contexts && typeof ev.contexts === 'object' ? ev.contexts : {};
    const packages = (ev.packages && typeof ev.packages === 'object' ? ev.packages : null) || (ev.modules && typeof ev.modules === 'object' ? ev.modules : {});
    const rt = contexts.runtime || {};
    const runtime = rt.name && rt.version ? { name: String(rt.name), version: cleanVersion(rt.version) } : null;
    let framework = null; // version string
    const ctxKey = FRAMEWORK_CONTEXT[slug];
    if (ctxKey && contexts[ctxKey] && contexts[ctxKey].version != null) framework = cleanVersion(contexts[ctxKey].version);
    if (!framework && FRAMEWORK_PACKAGE[slug] && packages[FRAMEWORK_PACKAGE[slug]] != null) framework = cleanVersion(packages[FRAMEWORK_PACKAGE[slug]]);
    return { sdk, framework: framework || null, runtime };
  }

  // ---- project / event resolution ------------------------------------------

  function openTooltipText(icon) {
    for (let el = icon; el && el !== document.documentElement; el = el.parentElement) {
      const id = el.getAttribute && el.getAttribute('aria-describedby');
      if (!id) continue;
      const box = document.getElementById(id);
      const content = box && box.querySelector(TOOLTIP_CONTENT_SELECTOR);
      if (content) return { box, text: content.textContent.trim() };
    }
    return null;
  }

  function projectFromLink(icon) {
    const a = icon.closest(PROJECT_LINK_SELECTOR);
    const m = a && PROJECT_LINK_RE.exec(a.getAttribute('href') || '');
    return m ? decodeURIComponent(m[1]) : null;
  }

  function pageEvent() {
    const a = document.querySelector(EVENT_JSON_LINK_SELECTOR);
    const m = a && EVENT_JSON_LINK_RE.exec(a.getAttribute('href') || '');
    return m ? { project: decodeURIComponent(m[1]), id: m[2] } : null;
  }

  // Slugs that are plausible project slugs (the tooltip text is free text).
  const looksLikeSlug = (s) => /^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(s);

  // ---- card -----------------------------------------------------------------

  function ensureCard() {
    if (card) return card;
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;display:block;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .card{position:fixed;left:0;top:0;max-width:340px;box-sizing:border-box;padding:8px 10px;border-radius:6px;
        background:#2b2233;color:#fff;font:12px/1.45 Rubik,system-ui,-apple-system,"Segoe UI",sans-serif;
        box-shadow:0 4px 14px rgba(0,0,0,.35);pointer-events:none;opacity:0;visibility:hidden;
        transition:opacity .08s;overflow-wrap:anywhere}
      .card.on{opacity:1;visibility:visible}
      .project{color:#b9b3c9;font-size:11px;margin-bottom:2px}
      .name{font-weight:600}
      .dim{color:#b9b3c9}
      .hint{color:#8bd48b}
      div.line{margin-top:1px}
    </style><div class="card" role="tooltip"></div>`;
    card = root.querySelector('.card');
    document.documentElement.appendChild(host);
    return card;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // lines: [{ cls, parts: [[text, cls?], ...] }]
  function render(model) {
    const c = ensureCard();
    c.textContent = '';
    if (model.project) c.append(el('div', 'project', model.project));
    c.append(el('div', 'name', model.name));
    for (const line of model.lines) {
      const d = el('div', 'line');
      for (const [text, cls] of line) d.append(cls ? el('span', cls, text) : document.createTextNode(text));
      c.append(d);
    }
  }

  function place(icon) {
    const r = icon.getBoundingClientRect();
    card.style.transform = 'none';
    const w = card.offsetWidth, h = card.offsetHeight;
    const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    let top = r.top - h - 8;
    if (top < 4) top = r.bottom + 8;
    top = Math.max(4, Math.min(top, vh - h - 4));
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(4, Math.min(left, vw - w - 4));
    card.style.transform = `translate(${Math.round(left)}px,${Math.round(top)}px)`;
  }

  function show(icon, model, token) {
    if (!current || current.token !== token) return;
    render(model);
    card.classList.add('on');
    place(icon);
  }

  function hide() {
    clearTimeout(hoverTimer);
    hoverTimer = 0;
    hoverIcon = null;
    current = null;
    watcher.disconnect();
    if (card) card.classList.remove('on');
    for (const t of tooltipsHidden.splice(0)) t.style.removeProperty('visibility');
  }

  // Hides Sentry's own tooltip for the hovered icon (only that one).
  function hideSentryTooltip(box) {
    if (!box || !box.isConnected || tooltipsHidden.includes(box)) return;
    box.style.setProperty('visibility', 'hidden', 'important');
    tooltipsHidden.push(box);
  }

  // ---- hover flow -----------------------------------------------------------

  function summarizeLatest(index, sdk) {
    const latest = index && index[sdk.name] && index[sdk.name].version;
    return latest && compareVersions(latest, sdk.version) > 0 ? cleanVersion(latest) : null;
  }

  function sdkLine(sdk, latest, others) {
    const parts = [[`${sdk.name} ${sdk.version}`]];
    if (others > 0) parts.push([` and ${others} other${others === 1 ? '' : 's'}`, 'dim']);
    if (latest) parts.push([` (latest ${latest})`, 'hint']);
    return parts;
  }

  // Lines for an event-bound icon.
  function eventLines(base, slug, info, index) {
    const lines = [];
    if (slug.includes('-')) { // a framework
      if (info.framework) lines.push([[`${base.name} ${info.framework}`]]);
      else {
        const parts = [[`${base.name} · version unknown`, 'dim']];
        if (info.runtime) parts.push([` · ${info.runtime.name} ${info.runtime.version}`]);
        lines.push(parts);
      }
    } else if (info.runtime) { // a language
      lines.push([[`${info.runtime.name} ${info.runtime.version}`]]);
    }
    if (info.sdk) lines.push(sdkLine(info.sdk, summarizeLatest(index, info.sdk), 0));
    return lines;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stale = (token) => !current || current.token !== token;

  // The card is rendered once when everything is cached, or twice at most
  // (a "Loading…" line, then the result), and never goes back to a lesser state.
  async function onHover(icon, slug, token) {
    const base = { project: null, name: displayName(slug), lines: [] };
    try {
      let project = projectFromLink(icon);
      let tip = openTooltipText(icon);
      // Sentry's tooltip normally opens before our delay is up; give it a short grace
      // (100 ms) before settling for the name-only card.
      for (let i = 0; !project && !tip && i < 2 && !stale(token); i++) {
        await sleep(50);
        tip = openTooltipText(icon);
      }
      if (stale(token)) return;
      if (tip) hideSentryTooltip(tip.box);
      if (!project && tip && looksLikeSlug(tip.text)) project = tip.text;
      if (!project) { show(icon, base, token); return; }
      base.project = project;

      const st = prefetch();
      if (!st) { show(icon, base, token); return; }
      const org = lastOrg;
      const ev = pageEvent();

      if (ev && ev.project === project) {
        const key = eventKey(org, project, ev.id, slug);
        if (eventValues.has(key) && 'indexValue' in st) {
          const info = eventValues.get(key);
          show(icon, info ? { ...base, lines: eventLines(base, slug, info, st.indexValue) } : base, token);
          return;
        }
        show(icon, { ...base, lines: [[['Loading…', 'dim']]] }, token);
        const [info, index] = await Promise.all([loadEvent(org, st.origin, project, ev.id, slug), st.index]);
        show(icon, info ? { ...base, lines: eventLines(base, slug, info, index) } : base, token);
        return;
      }

      // Project-level: SDK only, from the page-load query.
      const fromRows = (sdks, index) => {
        const sdk = sdks && sdks.get(project);
        return sdk ? { ...base, lines: [sdkLine(sdk, summarizeLatest(index, sdk), sdk.others)] } : base;
      };
      if ('sdksValue' in st && 'indexValue' in st) { show(icon, fromRows(st.sdksValue, st.indexValue), token); return; }
      show(icon, { ...base, lines: [[['Loading…', 'dim']]] }, token);
      const [sdks, index] = await Promise.all([st.sdks, st.index]);
      show(icon, fromRows(sdks, index), token);
    } catch {
      show(icon, { project: null, name: displayName(slug), lines: [] }, token);
    }
  }

  function findIcon(target) {
    const icon = target instanceof Element ? target.closest(ICON_SELECTOR) : null;
    if (!icon) return null;
    const slug = iconSlug(icon);
    return slug ? { icon, slug } : null;
  }

  let tokenSeq = 0;

  function startHover(hit) {
    hide();
    hoverIcon = hit.icon;
    watcher.observe(document.documentElement, { childList: true, subtree: true });
    const token = ++tokenSeq;
    hoverTimer = setTimeout(() => {
      hoverTimer = 0;
      current = { icon: hit.icon, token };
      onHover(hit.icon, hit.slug, token);
    }, HOVER_DELAY_MS);
  }

  // The icon (if any) at a point, found by position inside the overlay's view. Those
  // views are display-only (`pointer-events: none`), so hit testing can't see the
  // icons; the icons sit near the overlay, a level or two up.
  function iconAt(x, y) {
    let scope = overlay && overlay.parentElement;
    for (let depth = 0; scope && depth < 3; depth++, scope = scope.parentElement) {
      const icons = scope.querySelectorAll(ICON_SELECTOR);
      if (!icons.length) continue;
      for (const el of icons) {
        const r = el.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          const hit = findIcon(el);
          if (hit) return hit;
        }
      }
      return null;
    }
    return null;
  }

  let overlay = null;   // the empty overlay link the pointer is currently over
  let moveFrame = 0;
  let moveX = 0, moveY = 0;

  function onPointerOver(e) {
    if (!enabled) return;
    try {
      let hit = findIcon(e.target);
      if (hit) overlay = null;
      else if (e.target instanceof Element && e.target.matches(OVERLAY_SELECTOR)) {
        overlay = e.target;
        hit = iconAt(e.clientX, e.clientY);
      } else overlay = null;
      if (!hit || hit.icon === hoverIcon) return;
      startHover(hit);
    } catch { /* never disturb the page */ }
  }

  // Over an overlay, pointerover fires only once, so follow the pointer (one hit
  // test per frame, and only while over an overlay).
  function onPointerMove(e) {
    if (!overlay || !enabled) return;
    moveX = e.clientX; moveY = e.clientY;
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      try {
        const hit = overlay && iconAt(moveX, moveY);
        if (!hit) { if (hoverIcon) hide(); return; }
        if (hit.icon !== hoverIcon) startHover(hit);
      } catch { /* ignore */ }
    });
  }

  function onPointerOut(e) {
    if (overlay && e.target === overlay) { overlay = null; hide(); return; }
    if (!hoverIcon) return;
    const to = e.relatedTarget;
    if (to instanceof Node && hoverIcon.contains(to)) return;
    if (e.target instanceof Node && (e.target === hoverIcon || hoverIcon.contains(e.target))) hide();
  }

  // Scrolling anywhere dismisses the card (it would drift away from its icon).
  function onScroll() { if (hoverIcon || current) hide(); }

  function onMutation() {
    if (!hoverIcon) return;
    if (!hoverIcon.isConnected) { hide(); return; }
    // Sentry's tooltip opens a moment after the pointer arrives; hide it the
    // moment it appears so it never flashes next to our card.
    const t = openTooltipText(hoverIcon);
    if (t) hideSentryTooltip(t.box);
  }
  const watcher = new MutationObserver(onMutation);

  // ---- setting + lifecycle --------------------------------------------------

  function applySetting(value) {
    enabled = value !== false;
    if (!enabled) {
      hide();
      for (const a of aborters) a.abort();
      // Aborted requests would otherwise stay cached as failures after re-enabling.
      orgState.clear();
      events.clear();
      eventValues.clear();
    } else {
      prefetch();
    }
  }

  function onStorageChanged(changes, area) {
    if (area === 'local' && changes[SETTING]) applySetting(changes[SETTING].newValue);
  }

  function onNavigate() {
    if (enabled && currentOrg() !== lastOrg) prefetch();
  }

  function teardown() {
    hide();
    for (const a of aborters) a.abort();
    document.removeEventListener('pointerover', onPointerOver, true);
    document.removeEventListener('pointerout', onPointerOut, true);
    document.removeEventListener('pointermove', onPointerMove, true);
    cancelAnimationFrame(moveFrame);
    document.removeEventListener('scroll', onScroll, true);
    document.removeEventListener(TEARDOWN_EVENT, teardown);
    if (window.navigation) window.navigation.removeEventListener('navigatesuccess', onNavigate);
    window.removeEventListener('popstate', onNavigate);
    watcher.disconnect();
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* context gone */ }
    if (host) host.remove();
  }

  document.addEventListener(TEARDOWN_EVENT, teardown);
  document.addEventListener('pointerover', onPointerOver, true);
  document.addEventListener('pointerout', onPointerOut, true);
  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  if (window.navigation) window.navigation.addEventListener('navigatesuccess', onNavigate);
  window.addEventListener('popstate', onNavigate);
  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.storage.local.get({ [SETTING]: true }).then((s) => applySetting(s[SETTING])).catch(() => applySetting(true));
})();
