# ADR 0001: Technology hover cards on Sentry

- **Status:** Accepted (implemented in `sentry-cards.js`)
- **Date:** 2026-12-17
- **Last updated:** 2026-12-18
- **Issue:** [#6](https://github.com/kunalsentry/spotlight/issues/6)
- **PRs:** [#3](https://github.com/kunalsentry/spotlight/pull/3), [#5](https://github.com/kunalsentry/spotlight/pull/5)

## Context

Solutions Engineers (SEs) use Spotlight while demoing Sentry over a screen share. When a customer
asks "what is this project running?", the SE should be able to hover the project's technology logo
and see the answer at once, without leaving the page they're presenting.

Sentry's platform icons only show a logo. The framework name, the version in use, and the Sentry SDK
version aren't on the page. Getting them by hand means opening event JSON or project settings in the
middle of a demo.

### Constraints

- **Fast and reliable comes first.** This runs during live customer demos. A slow, flickering, or
  broken card looks worse than no card. When there's a choice, pick the option that is faster, makes
  fewer requests, and has fewer ways to fail, even if it shows less.
- **Lightweight.** No build step, no dependencies, no new tooling (the repo is plain MV3 JS). No work
  on pages or icons the user doesn't hover.
- **Sentry's UI changes often.** Its DOM isn't a stable API. Keep everything that depends on Sentry's
  DOM or API in one clearly marked place, so it's easy to fix when Sentry changes (see
  [Maintenance](#maintenance-when-sentrys-ui-or-api-changes)).

## Decision

Add a separate content script that runs only on sentry.io. On hover it shows a small card for
Sentry's platform icons with the framework (or language) name, its version, and the SDK version.

### Where it runs

- Hosts: sentry.io SaaS only: `https://sentry.io/*` and `https://*.sentry.io/*`. Not self-hosted,
  not local dev.
- Separate content script entry in `manifest.json`. It is not added to the `<all_urls>` scripts, so it
  costs nothing on non-Sentry pages.
- Icons: every platform icon on every Sentry page (project list and cards, project picker, issue
  stream, issue details, traces, create-project/onboarding platform picker, etc.).
- Sentry is a React SPA. Icons come and go without page loads, so detection uses a single delegated
  `pointerover` listener on the document. No per-icon listeners, no polling.
- **Icons that already have a Sentry tooltip** (it only shows the project slug): we show our card,
  which includes the project slug, and hide that one Sentry tooltip, found through the hovered
  icon's `aria-describedby`. It is hidden (`visibility: hidden`) the moment it appears, so it never
  flashes next to our card. Nothing else of Sentry's is hidden. If the hiding stops working after a
  Sentry change, the fallback is both tooltips showing, never a broken card.

### What the card shows

| Line | Content | Example |
|---|---|---|
| Project | Project slug, when the icon belongs to a project (it replaces Sentry's own slug tooltip) | `checkout-frontend` |
| Name | Framework display name from the platform slug; the language when there's no framework | `javascript-nextjs` → **Next.js**; `python` → **Python** |
| Framework version | **Event-bound icons only.** The version, or "version unknown" plus the labelled runtime/language version (see [Framework version lookup](#framework-version-lookup)) | `Next.js 14.2.3`, or `Django · version unknown · Python 3.12.1` |
| SDK | SDK name and version, plus a subtle hint when Sentry knows of a newer SDK | `sentry.javascript.nextjs 8.12.0 (latest 9.3.0)` |

### Which version is shown

| Icon context | Versions shown |
|---|---|
| Tied to a specific event (issue details, event page) | The exact versions from that event: `sdk`, `contexts` (`react`, `angular`, `runtime`, …), and `packages`/`modules` when present |
| Tied to a project, no specific event | **SDK only:** the newest SDK version seen in the last 24 h, plus "and N others" if other SDK versions sent events in that window. No framework or runtime version. If there were no events in 24 h, name and project only |
| Not tied to a project (create-project/onboarding platform picker) | Name only. No API call |

### Framework version lookup

Event-bound icons only, using the event JSON already fetched (no extra requests). The first step that
finds something wins:

1. **Framework context** in `contexts`: `react`, `angular`, `laravel`, `spring`, `unity`,
   `react_native`, `flutter` (→ framework version).
2. **Installed packages** on the event (`packages`/`modules`, sent by Python, Node, Ruby and PHP
   SDKs), looked up with a slug-to-package map, e.g. `python-django` → `django`, `javascript-express`
   → `express`, `ruby-rails` → `rails` (→ framework version). Slugs not in the map skip this step.
3. **Runtime context** (`contexts.runtime`, e.g. `CPython 3.12.1`, `node v20.10.0`) → "version
   unknown" plus the labelled runtime version.
4. **Nothing** (common for browser JS such as Next.js, Vue and Svelte) → "version unknown". The SDK
   line still shows.

Field names confirmed against real event JSON on 2026-12-17 (see [Data source](#data-source)). Two
refinements made while implementing:

- Step 1 uses a **slug → context key** map (`FRAMEWORK_CONTEXT`), not "any framework context". An
  event from a Next.js project also carries a `react` context, and showing React's version as
  Next.js's would be wrong.
- A **language-only** icon (slug without a hyphen, e.g. `python`) skips steps 1–2 and shows the
  runtime directly (`CPython 3.12.1`), rather than "Python · version unknown · CPython 3.12.1".

### Failure behaviour

Any lookup failure (no events, no permission, network error, timeout, unexpected response shape)
shows the **name only**. No error text on the card and no console noise. The demo must never show a
broken state.

### Data source

- Sentry's API, called with the user's existing logged-in session (`credentials: 'include'`). No auth
  tokens and nothing to configure.
- **On page load:** the org-wide SDK query and the SDK index call (see below) run once in the
  background when a Sentry org page loads, so the first hover is instant. They run again only on a
  full reload, or when the org in the URL changes during SPA navigation. They wait until the page is
  idle and never block Sentry's own loading.
- **On hover only:** per-event lookups. Nothing else is fetched in advance.
- Results are cached in memory per project/event for the life of the page. Repeat hovers are instant.
- In-flight requests are aborted when nothing needs them anymore.
- **Endpoints, confirmed on a live org (demo.sentry.io, 2026-12-17):**
  - **Project-level SDK versions: one org-wide query, cached.**
    `GET /api/0/organizations/{org}/events/?field=project&field=sdk.name&field=sdk.version&field=last_seen()&query=has:sdk.version&statsPeriod=24h&project=-1&dataset=errors&per_page=100&sort=-last_seen()`.
    Same idea as Sentry's own `organization_sdk_updates.py`. Rows are
    `{ "project": "<slug>", "sdk.name", "sdk.version", "last_seen()" }`, one per project + SDK name +
    version. Gotchas found: `project=-1` is required (without it the query only covers the user's own
    projects, and returns nothing for users with no team); the sort field must also be selected, or
    the call is a 400. The `project` field returns the **slug**, so no project-id lookup is needed.
    Latency about 250–650 ms.
  - **Latest SDK versions: one call, cached.** `GET /api/0/organizations/{org}/sdks/` returns an
    object keyed by SDK name, each with a `version` (the newest). The extension compares versions
    itself, because `/sdk-updates/` only returns projects that are *already* outdated.
  - **Event-bound icons:** `GET /api/0/organizations/{org}/events/{projectSlug}:{eventId}/`, cached per
    event. Fields used: `sdk.{name,version}`, `contexts.runtime.{name,version}`,
    `contexts.<framework>.version` (`react: "17.0.2"`, `angular: 20` as a number), and top-level
    `packages` as `{ "<package>": "<version>" }` (Python, Ruby, PHP send it; versions may carry a
    leading `v`, e.g. `laravel/framework` → `v12.54.1`, which is stripped). Browser JavaScript events
    have no `packages`. The event's own `platform` is the language (`python`), not the icon's slug
    (`python-flask`), so the slug always comes from the icon.
- **API host: the page's own origin.** `demo.sentry.io`, `sentry.io` and the region host
  `us.sentry.io` all serve these endpoints with the session cookie, so there is no region lookup and
  no CORS to deal with. (Sentry's own app calls the region host; same-origin was verified to work.)
- **Org slug:** from `/organizations/<slug>/` in the path, else the customer-domain subdomain
  (`demo.sentry.io`). Reserved hosts (`www`, `us`, `de`, `docs`, `blog`, ...) are not orgs.
- **Which SDK at project level:** the highest version seen in the window (ties impossible, versions
  are distinct), plus "and N others" for the remaining name/version pairs.

### Card look and behaviour

- Small dark card in the style of Sentry's own tooltips.
- Appears after about 300 ms of hover, above the icon (below if there's no room), and disappears when
  the pointer leaves.
- Shows "Loading…" while fetching, then updates in place.
- Rendered in a closed shadow root on `<html>` so Sentry's CSS can't affect it. `pointer-events:
  none`, so it never blocks clicks.
- Sits alongside the spotlight overlay and zoom: same z-index as the overlay, appended later so it
  draws above it, and on `<html>` so the body zoom transform doesn't scale it.
- Rendered once when everything is cached; otherwise "Loading…" then the result. It never goes back
  to a lesser state. The card is dismissed on pointer-out, on scroll, and when its icon is removed
  from the page.
- **Project resolution (no extra requests).** The icon's project comes from the `/projects/<slug>/`
  link around it, else from the slug in Sentry's own tooltip once it's open (this is how Explore
  tables work, where icons have no link). If neither exists (trace waterfall rows, language icons in
  event details), the card shows the name only.

### Setting

- **Technology hover cards** switch on the popup's Spotlight tab. On by default, stored in
  `chrome.storage` with the other settings. Turning it off takes effect immediately on open Sentry
  tabs.

## Maintenance: when Sentry's UI or API changes

All of it is in `sentry-cards.js`, in the block at the top headed "SENTRY-SPECIFIC DEPENDENCIES". It is
injected only on `https://sentry.io/*` and `https://*.sentry.io/*` (separate entry in `manifest.json`).

| ADR item | In `sentry-cards.js` |
|---|---|
| 1. Icon detection | `ICON_SELECTOR`, `ICON_TEST_ID_PREFIX`, `iconSlug()`, `OVERLAY_SELECTOR`, `iconAt()` |
| 2. Project / event resolution | `PROJECT_LINK_SELECTOR` / `PROJECT_LINK_RE` (`projectFromLink()`), `EVENT_JSON_LINK_SELECTOR` / `EVENT_JSON_LINK_RE` (`pageEvent()`) |
| 3. Sentry's own tooltip | `TOOLTIP_CONTENT_SELECTOR`, `openTooltipText()`, `hideSentryTooltip()` |
| 4. Endpoints and fields | `sdkQueryUrl`, `SDK_ROW`, `sdkIndexUrl`, `eventUrl`, `ORG_PATH_RE`, `NOT_ORG_HOSTS`; fields read in `summarizeSdkRows()` and `parseEvent()` |
| 5. Slug → name | `PLATFORM_NAMES` (also gates `alt`/`aria-label` icon detection) |
| 6. Framework context keys | `FRAMEWORK_CONTEXT` |
| 7. Slug → package | `FRAMEWORK_PACKAGE` |

Everything else in the file (card, hover flow, caching) is Spotlight's own.

### How Sentry renders platform icons

Checked against the getsentry/sentry source at commit `f0ce39d` (2026-12-18) and the `platformicons`
npm package 9.11.0. Recheck these when cards stop appearing.

- **`PlatformList`** (`static/app/components/platformList.tsx`) renders most project icons. It's
  used by `ProjectAvatar`, and so by `ProjectBadge` and `IdBadge`. Each icon is an `<img>` with
  **`data-test-id="platform-icon-<slug>"`** (e.g. `platform-icon-javascript-nextjs`) and `alt=""`.
  With no platform it renders `data-test-id="platform-icon-default"`, which gets no card.
- **Direct `PlatformIcon`** (from `platformicons`) is used in about 55 places, e.g. trace waterfall
  rows (`views/performance/traceDetails/traceRow/*`). It renders an `<img>` whose **`alt` defaults to
  the platform slug**, with no `data-test-id`. Some callers pass `alt=""` (mostly onboarding and
  create-project pickers). Those have no slug and get no card; their name is in the text beside them.
  With `withLanguageIcon` it renders a `<div role="img" aria-label="<slug>">` around two `<img>`s.
- The icon `src` is a bundled SVG named after the *icon*, not the platform (e.g. `nextjs.svg`), so
  don't read the slug from `src`.
- So the extension finds a slug in this order: the `data-test-id` suffix, then `alt` /
  `aria-label` **only if it is a slug in `PLATFORM_NAMES`**. (Avatars and other images have `alt`
  text too, so "looks like a slug" isn't safe enough.) A platform missing from the map gets a card
  only when it uses the `data-test-id` form; add it to the map to cover the direct-`PlatformIcon`
  form.
- **Overlay-covered icons.** The issue details **Trace Preview** (`issuesTraceWaterfallOverlay.tsx`,
  `IssuesTraceOverlayContainer`) draws its span rows with `pointer-events: none` and lays a
  transparent, empty `<a>` over the whole preview, so the icons (direct `PlatformIcon`, `alt=<slug>`)
  never receive pointer events and hit testing (`elementsFromPoint`) can't see them. The extension
  treats an empty `<a>` under the pointer (`OVERLAY_SELECTOR = 'a:empty'`) as such an overlay, then
  follows the pointer (one check per animation frame, only while over an overlay) and finds the icon
  by comparing the pointer position with the bounding boxes of the icons near the overlay (`iconAt()`).
  If Sentry renames or restructures that overlay, the Trace Preview loses its cards; check
  `OVERLAY_SELECTOR` and the "a level or two up" search in `iconAt()` first. Those icons have no
  project, so the card shows the name only.
- Confirmed live: the issue stream and project links use the `data-test-id` form inside
  `<a href="/projects/<slug>/?project=<id>">`; the create-project picker's icons have `alt=""` and no
  test id, so they get no card.

### Sentry's own tooltips on platform icons

- `ProjectAvatar` wraps `PlatformList` in Sentry's `Tooltip`, but only when `hasTooltip` is set.
  Where it is, the tooltip shows only the **project slug**. Callers with `hasTooltip: true` include
  the issue details header breadcrumb (`views/issueDetails/header/issueIdBreadcrumb.tsx`), Explore
  tables and the traces table (`views/explore/tables/*`), feedback, the dashboard project list widget
  (`components/projectList.tsx`), symbolication errors, and Seer automations.
- Sentry's `Tooltip` (`static/packages/scraps/src/tooltip/tooltip.tsx`, logic in
  `useHoverOverlay.tsx`) renders into a portal. Confirmed live: while it's open, the trigger (an ancestor
  of the icon, e.g. a `<span>`) has **`aria-describedby`** pointing at a `<div role="tooltip">`
  container, which holds a child with the **`data-tooltip`** attribute whose text is the project slug.
  The extension reads the slug from that child and hides the container. (An earlier version of this
  note said `data-tooltip` was on the described element itself; it is on its child.)

Everything that depends on Sentry goes in one place at the top of the Sentry content script, with a
comment pointing back to this ADR:

1. **Icon detection:** how a platform icon is recognised in the DOM, and how its platform slug is read.
2. **Project/event resolution:** how an icon is linked to a project or event (URL, nearby links,
   etc.).
3. **"Already has a tooltip" check:** how Sentry's own tooltips are detected.
4. **API endpoints and response fields:** which fields hold the SDK, framework and runtime versions.
5. **Slug → display name map:** e.g. `javascript-nextjs` → "Next.js". Unknown slugs fall back to a
   readable form of the slug.
6. **Framework context keys:** which `contexts` keys hold a framework version (step 1 of the
   framework lookup).
7. **Slug → package name map:** e.g. `python-django` → `django` (step 2 of the framework lookup).
   Add entries as new frameworks come up; a missing entry only means the card falls back to the
   runtime version.

When something breaks:

- Icons get no card → check item 1 against the current DOM (DevTools → inspect a platform icon).
- Card shows name only everywhere → check items 2 and 4 (DevTools → Network, filter `api/0`, watch
  what Sentry's frontend calls).
- Card overlaps a Sentry tooltip → check item 3.

## Consequences

- SEs get framework, version and SDK info right where they're presenting, with no setup.
- Framework versions will often be unknown (many SDKs don't send one). The labelled runtime version
  is the fallback that keeps the card useful.
- Depends on Sentry's undocumented DOM and internal API, so it will need occasional fixes. The
  Maintenance section exists to make those quick.
- SaaS only. Self-hosted and local dev would need host settings later.

## Open decisions

Items 1–3 are resolved and kept for the reasoning. New open questions go here.

1. ~~Icons that already have a Sentry tooltip~~ **Resolved 2026-12-17: merge.** Our card includes
   the project slug and hides Sentry's tooltip for that icon only. Rejected: *skip*, which loses the
   issue details header, a key demo spot; *show both*, which puts two tooltips on the shared screen.
2. ~~Project-level version~~ **Resolved 2026-12-17: option A, SDK only at project level.** One cached
   org-wide query plus one cached SDK-index call, about two requests per page session. Framework and
   runtime versions only on event-bound icons. Rejected: *latest event per project*, which needs
   extra requests per project and still often finds no framework version; *aggregate query per
   project*, which is strictly heavier than one org-wide query.
   **Timing: on page load** (with the SDK index call) so the first hover during a demo is instant.
   Rejected: on first hover, which would show "Loading…" live on the first card.
3. ~~Framework version is often unknown~~ **Resolved 2026-12-17: option A, framework context →
   installed packages → runtime.** Best coverage at no extra requests. The cost is one small map to
   maintain. Rejected: *context → runtime*, where Python and Node backends would usually show only
   the runtime; *context only*, which is often "unknown" with no fallback.

4. **Open: trace waterfall rows and event-detail language icons have no project.** They show the
   name only. A fix would read the project from the row's text, which is more DOM to maintain, or
   fetch the trace's projects, which is another request. Not done, to keep it simple and fast.
5. **Open: the card has no project for icons that Sentry shows without a tooltip or link** (project
   picker rows, for example). Same trade-off as item 4.
6. **Open: SDK query only sees the errors dataset.** A project that sends only transactions has no
   SDK row in 24 h, so its card is name and project only. Adding a spans query would mean a third
   page-load request.
7. **Open: more than 100 project/SDK pairs in 24 h** are cut off at one page (`per_page=100`, newest
   first). Projects past the cut show name and project only. Pagination was rejected as extra
   requests.

## Change log

- 2026-12-17: Proposed. Initial behaviour captured from requirements discussion.
- 2026-12-17: Added Sentry source findings (icon DOM, tooltips) to Maintenance. Resolved item 1
  (merge with Sentry's tooltip).
- 2026-12-17: Resolved item 2 (SDK only at project level, from one org-wide query and the SDK index).
  Both run on page load.
- 2026-12-17: Resolved item 3 (framework version lookup: context → packages → runtime). No open
  decisions remain.
- 2026-12-17: Implemented (`sentry-cards.js`). Confirmed endpoints and fields against demo.sentry.io;
  corrected the tooltip description (`data-tooltip` is on a child of the `aria-describedby`
  container), added `project=-1` and sort requirements to the org query, switched the API host to
  the page's own origin, added the slug → context key map and the language-only rule, and opened
  items 4–7. Status set to Accepted.
- 2026-12-17: Fixed no cards in the issue details Trace Preview: its icons are `pointer-events: none`
  under a transparent overlay link. Added overlay handling (see Maintenance).
- 2026-12-17: Tried limiting the whole extension (spotlight and cues too) to Sentry hosts, then
  reverted it at the owner's request: the core spotlight's access and permissions stay as they were.
  Only the hover-card script is Sentry-only.
- 2026-12-17: Final review pass. A failed per-event lookup is no longer cached (the next hover retries
  it; the two page-load results are still cached as the ADR says). Turning the setting off now
  clears the caches, so requests aborted by the switch can't stay cached as failures after turning it
  back on. The scroll listener returns immediately unless a card is pending.
- 2026-12-18: Linked to its issue (#6) and PRs (#3, #5), per ADR 0003. No change to the decision.
