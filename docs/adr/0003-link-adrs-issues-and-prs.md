# ADR 0003: Link ADRs, issues and PRs

- **Status:** Accepted (implemented in `.github/scripts/adr.mjs` and `.github/workflows/adr.yml`)
- **Date:** 2026-12-18
- **Last updated:** 2026-12-18
- **Issue:** [#7](https://github.com/kunalsentry/spotlight/issues/7)
- **PRs:** [#5](https://github.com/kunalsentry/spotlight/pull/5)

## Context

Decisions are recorded as ADRs in `docs/adr/` (0001 from #3, 0002 from #4). Nothing tied an ADR to
the issue that asked for it or to the PRs that built it, and #3 had no issue at all. Without those
links, you can't tell why something was built or where it was discussed.

### Constraints

- The repo is plain MV3 JavaScript: no build step, no `package.json`, no dependencies. Keep it that
  way.
- Contributors (the author included) can't push to `kunalsentry/spotlight`, can't triage, and can't
  label. PRs come from forks. So the system can't rely on write access: issues are only closed by
  closing keywords when a maintainer merges.
- Secure: nothing that runs untrusted PR content, and no secrets or write tokens.

## Decision

### The links

- **Issue → PR:** the PR description closes its issue (`Closes #N`). GitHub then shows the PR on the
  issue and closes the issue on merge.
- **PR → ADR:** the PR description names the ADR it adds or changes.
- **ADR → issue and PRs:** two header lines in every ADR: **Issue** (exactly one, the issue it
  addresses) and **PRs** (every PR that added or changed it), as full links, because `#N` doesn't
  link inside repository files.
- One issue per feature, and new issues follow the existing style (`Feat: ...`, a sentence or two). A
  feature request template sets that up.
- An index table in `docs/adr/README.md` (ADR, decision, status, issue, PRs) is generated from the
  headers, so there's one place to see everything.

### Automation: a check, not a bot

- `.github/scripts/adr.mjs`: zero dependencies (Node built-ins only), so no `package.json`, install
  step or Vite+ setup. It checks each ADR's file name, heading, status, Issue and PRs lines (each
  link's text and URL must name the same number in this repo). It also checks that the index is up
  to date; `--write` regenerates it.
- `.github/workflows/adr.yml` runs it on every PR (opened, edited, pushed, reopened) and on pushes
  to `main`. On PRs it also checks that the description closes an issue (or says
  `No issue: <reason>`, so trivial fixes don't need an issue) and that every ADR the PR adds or
  changes lists the PR.
- Security: `pull_request` (not `pull_request_target`), `permissions: contents: read`, no secrets,
  `persist-credentials: false`, and the checkout action pinned to a commit SHA. The PR description
  goes to the script through an environment variable and is only matched with regular expressions.
  It never reaches a shell.
- Rejected: an Action that comments on issues or commits index updates. It would need write
  permissions and can't push to fork branches anyway. A check that tells the author what to fix
  keeps the links just as well.

### Bringing the repo in line (this PR, #5)

Order mattered, because issues and PRs share numbers and links need the numbers:

1. Stack this PR on #3 and #4 (merged locally in that order), and open it as a draft first, so it
   gets #5.
2. Create the missing issues: #6 for the hover cards (#3) and #7 for this system (#5). #4 already
   closes #2.
3. Fill in the links: ADR 0001 → #6, PRs #3 and #5; ADR 0002 → #2, PRs #4 and #5; this ADR → #7, PR
   #5. Add `Closes #6` to #3's description.
4. This PR's description closes #7, and also #6 and #2, in case it's merged in place of #3 and #4.

No open issue can be closed yet: #2, #6 and #7 close when their PRs merge.

## Consequences

- Every new PR needs an issue (or a `No issue:` reason), and any PR that changes an ADR must add
  itself to the ADR's **PRs** line. That's a little work per PR, and it's what keeps the links
  complete.
- The index has to be regenerated (`--write`) when ADRs change; CI says so if you forget.
- The repo URL is a constant at the top of the script. Change it if the repository moves.
- Fork PRs from first-time contributors need a maintainer to approve the workflow run before the
  check runs.

## Change log

- 2026-12-18: Created and accepted (#5): header links, generated index, read-only CI check,
  templates. Linked ADRs 0001 and 0002, created issues #6 and #7.
