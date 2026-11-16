// Spotlight — the cue format, shared by the content scripts, the popup and
// the cue manager.
//
// A cue has a list of triggers (a click on any of them starts it) and a list
// of ends (any of them ends it):
//   triggers: [{ event: 'click', element: Fingerprint, name }]
//   ends:     [{ on: 'outside' }                                a click outside the spotlight
//              { on: 'element', element: Fingerprint, name }   a click on that element
//              { on: 'timer', ms }]                            after a delay
// No ends means the spotlight only ends like any other: ✕ or ⌥S.
//
// Earlier versions saved one `trigger` and an optional `deactivate` (missing
// meant a click outside, null meant manual only). normalize() turns a cue
// in either format into the current one, in place.

// `var`, not `const`: as a content script this may run again in the same
// page (re-injected), and redeclaring a const would throw.
// eslint-disable-next-line no-var
var CueModel = (() => {
  const DEFAULT_END = { on: 'outside' };

  function normalize(cue) {
    if (!cue || typeof cue !== 'object') return cue;
    if (!Array.isArray(cue.triggers)) cue.triggers = cue.trigger ? [cue.trigger] : [];
    if (!Array.isArray(cue.ends)) {
      cue.ends = cue.deactivate === undefined ? [{ ...DEFAULT_END }] : cue.deactivate ? [cue.deactivate] : [];
    }
    delete cue.trigger;
    delete cue.deactivate;
    return cue;
  }

  // The page a cue runs on: { hostname, pathname }, compiled to a URLPattern
  // (so :name, * and the rest of its syntax work), plus a few wildcard rules
  // people expect from globs:
  //   host  ''                any site
  //         *.example.com     example.com and any subdomain of it
  //         sentry.*, acme-*  * matches anything, dots included
  //         localhost:3000    that port only (default: any port)
  //         https://…         a pasted scheme or trailing / is ignored
  //   path  '' or *           any page
  //         /issues/*         /issues itself and everything under it
  //         /a/**/b           ** is the same as *
  //         issues/:id        a missing leading / is added
  // A trailing slash is always optional. The query string and #hash are
  // ignored. Returns null if the pattern isn't valid.
  function pagePattern(page) {
    let host = String(page?.hostname ?? '').trim()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '');
    let port = '*';
    const withPort = host.match(/^(.*):(\d+|\*)$/);
    if (withPort) [, host, port] = withPort;
    if (!host) host = '*';
    else if (host.startsWith('*.')) host = `{*.}?${host.slice(2)}`;

    let path = String(page?.pathname ?? '').trim().replace(/\*{2,}/g, '*');
    if (!path || path === '*' || path === '/*') path = '*';
    else {
      if (!/^[/*]/.test(path)) path = `/${path}`;
      path = path.replace(/\/+$/, '');
      path = path.endsWith('/*') ? `${path.slice(0, -2)}{/*}?` : `${path}{/}?`;
    }
    try {
      return new URLPattern({ hostname: host, port, pathname: path });
    } catch {
      return null;
    }
  }

  const pageMatches = (page, url) => !!pagePattern(page)?.test(url);

  return { DEFAULT_END, normalize, pagePattern, pageMatches };
})();
