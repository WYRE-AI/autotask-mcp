# autotask-mcp

Task management: Task Master (`task-master` CLI; config in `.taskmaster/`).
Workflow defaults (commits, changelog, memory) come from the global `~/.claude/CLAUDE.md`.

## Things agents get wrong here

- **No top-level `anyOf` / `oneOf` / `allOf` in tool input schemas** (`src/handlers/tool.definitions.ts`). Anthropic's API rejects them. Express alternatives in the description or validate in the handler.
- **Commit prefixes drive semantic-release** (`.releaserc.json`, `.github/workflows/release.yml`). `feat:` cuts a minor and `fix:` a patch; `docs:`, `chore:`, `test:`, `ci:` and `refactor:` do not release unless the commit has a `BREAKING CHANGE:` footer, which cuts a major. Pick the prefix deliberately and never add a `BREAKING CHANGE:` footer to a non-breaking change. Write your change under `## [Unreleased]` in `CHANGELOG.md`; never hand-edit released sections or version fields (semantic-release writes those).
- **No customer names** in code, tests, fixtures, commits or PR text. Use neutral placeholders.
- **New or renamed tools also need entries in the Conduit repo**: `src/proxy/result-cache.ts` and `tests/mcp/manifests/container-tools.json` (neither lives here). Say so in the PR body so the Conduit follow-up is not lost.
- **Verify before reporting done.** Run all of these and paste the output. When a test fails, fix the code; change a test only when it encodes behavior the PR intentionally changes, and never weaken a valid assertion or drop coverage to get green:
  - `npm run lint`
  - `node scripts/lint-destructive-warnings.mjs src` (a separate CI step)
  - `npm run build` (also runs as `pretest`)
  - `npm run test:coverage` (or `npm test`)

## Learnings
<!-- Record non-obvious discoveries as dated entries: "## Learnings - YYYY-MM-DD" -->

## Learnings - 2026-10-11

- Autotask HTTP 429 is two limits. A body that mentions both "thread" and "threshold" is the concurrent-thread gate (rejected before the request is processed) and must not arm `rateLimitCooldowns` (`DEFAULT_RETRY_AFTER_SECONDS = 60`). The hourly "API threshold" 429 is the one that arms it. `AUTOTASK_MAX_INFLIGHT` (default 3) queues inside `request()`. `rawRequest()` must pass the relative path into `request()` — an absolute URL skips the 401 stale-zone retry.

## Learnings - 2026-10-07

- Ticket **note** attachment bytes are on the parent-scoped child `GET /TicketNotes/{id}/Attachments/{id}` (Autotask's documented retrieve-attachment call, confirmed live in #315). That is the opposite of the ticket-attachment split, where only `GET /TicketAttachments/{id}` populates `data`. `ticketNoteID` is optional on `TicketNoteAttachments`, so fail-closed `!== ticketNoteId` on the top-level row turns a real attachment into null — and `buildNotFoundMessage` then reports the first `*id` argument (`ticketNoteId`) as "not found".

## Learnings - 2026-08-10

- Issue asks can be stale: #237 claimed "no Contracts tools" but search/create/update already existed (added after the issue was filed). Always scope against `src/handlers/tool.definitions.ts` before implementing "missing" tools.
- `TOOL_CATEGORIES` in `tool.definitions.ts` is hand-maintained and drifts from `TOOL_DEFINITIONS` — nothing enforces parity (the contract write tools were absent from `financial` for months). A parity test would prevent this class of drift.
- The intent router's entity regexes (`tool.handler.ts` `routeIntent`) matched only singular nouns (`\bcontract\b` missed "contracts") until #238 added `s?`; check the other entity branches if router misses are reported.
- `exactOptionalPropertyTypes` is on: optional result-object fields need explicit `| undefined` in their type when assigned from possibly-undefined sources.

## Learnings - 2026-09-19

- `autotask_search_tickets.searchTerm` is a **ticket-number prefix** (`beginsWith` on `ticketNumber`), not a company name or free-text title filter. `autotask_router` / `routeIntent()` must never put a company name there: resolve via `searchCompanies` onto `companyID`, and map WYRE / WYRE Technology to Autotask root company id `0` with no API call. Date words like "today" belong on `createdAfter` (UTC `YYYY-MM-DD`). That's WYREAI-368.

## Learnings - 2026-09-07

- **Auditing `childCreate()` call sites:** every Autotask entity doc page carries a **Parent Entity** field, and the Tasks page states the rule — *"If this entity has a Parent relationship, you must perform all Create, Update, and Delete actions on the parent entity."* That field is the discriminator for whether `POST /{Parent}/{id}/{Child}` exists. TimeEntries says **Parent: None**, so its child routes never existed and every ticket-scoped time entry 404'd (#277). Audited all other `childCreate` callers at that time — all have documented parents.
- **Never add a 404 → `POST /{Child}` fallback inside `childCreate()`.** On a write, a 404 is ambiguous between "route doesn't exist" and "parent id doesn't exist", so a silent retry turns *"project 12345 doesn't exist"* into a successfully created, mis-scoped record. `childQuery`'s 404 → GET fallback is safe only because it's an idempotent read; do not extend that precedent to writes.
- **Removing a parameter from a tool's `inputSchema` does not stop callers sending it.** There is no zod/ajv layer, `additionalProperties` is always `true`, and `tool.handler.ts` passes the whole args object into the service. Deprecating a parameter needs an explicit guard at the top of the handler closure (before any network call). Two now exist (`projectID` on create, `projectId` on search time entries) — if a third becomes necessary, that's the signal to add `additionalProperties: false` plus real validation instead of another `if`.
- **A bad query clause fails differently depending on which half is wrong**, and the difference decides how dangerous it is:
  - **Bad operator → silently dropped.** `{ op: 'ne', … }` (no such operator; it's `noteq`) was discarded and the call returned *everything*, reading as a filtered result. That's #193 — wrong data, no error.
  - **Bad field name → hard error.** `{ op: 'eq', field: 'projectID' }` against `TimeEntries` returns `HTTP 500: Unable to find projectID in the TimeEntry Entity`. That's #277 — loud, and comparatively safe.

  Verified live against production on 2026-09-07, correcting an earlier version of this entry that generalized #193's silent-drop behaviour to unknown field names too. Either way the filter is broken, so when touching one, assert on the **query body actually sent** rather than on the return value — a test that only checks results passes against both failure modes.
