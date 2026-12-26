## [Unreleased]

### Security

- **Keys kept in general-purpose custom fields are hidden too.** A BitLocker recovery key or Windows product key in a field such as "User-defined field 9" was still returned, because only the field's name was checked. The numbered fields that Datto RMM fills with keys (3, 4, 7, 9, 22 and 28) are now hidden, and so is any custom field whose value has the shape of one of those keys. "Credential Guard" holds a status and is shown.

- **Passwords and keys in custom fields are hidden.** Reads returned every user-defined field in full, including a device's local admin password, BitLocker key or Windows product key. A field whose name says it holds a password, key or other secret now shows `[hidden]` in every tool, and so do the `secretKey` and `password` properties of any record. Empty fields stay empty. An update that would save `[hidden]` over the real value is refused.

### Fixed

- **A primary company location without a phone number is refused before it is sent.** Autotask answers one with HTTP 500, which only showed after the change was approved. `autotask_create_company_location`, its check and `autotask_update_company_location` now say a phone number is needed. The new read-only `autotask_check_company_location_update` takes the update's arguments and reports `canUpdate` and the problems, so a host can refuse the change before anyone is asked to approve it.

- **The ticket card shows a note as added only when it was added.** The card showed the note after any answer from `autotask_create_ticket_note`, including an error or a gateway reply that only queued it for approval. It now keeps the typed text and says whether approval was requested, the change must be confirmed in the chat, nothing was sent, or the outcome is unknown.

- **An unknown ID is reported as not found.** Autotask answers a by-ID read for a missing record with HTTP 200 and `{ "item": null }`. That was returned as if it were the record (`found: true`, "retrieved successfully"). By-ID reads of records and child records (notes, attachments) now report it as not found.

- **A failed lookup is no longer reported as "not found".** Single-record and child-record lookups, and the child query's GET fallback, now check for an HTTP 404 status. Before, a 500 whose text mentioned "HTTP 404" was treated as a missing record.

- **Recurring lines: prorated terms and $0 lines.** A contract line whose price matches the catalog rate scaled to the part of the billing period it covers (for example an 11-month first term of a yearly service) is now `priceBasis: "prorated"`, with `monthsCovered`, and its monthly price and cost are spread over those months instead of a full period, which understated it. A $0 line (a donated licence) is no longer flagged `assumed-extended`. Each line also shows `catalogUnitPrice`, the rate it was checked against. Applies to `autotask_get_contract_recurring_lines` and `autotask_get_contracts_recurring_lines`.

### Changed

- **Node.js 22 or later.** `engines.node` is now `>=22.0.0` (was `>=20.0.0`; Node 20 is end of life, and several dependencies already require 22). CI tests on Node 22.x and 26.x; the Docker image already runs on Node 26.

### Added

- **Update company locations.** `autotask_update_company_location` changes only the fields given on a location (by its ID) through `PATCH /Companies/{companyID}/Locations`. Fields already holding the given value are left out, and a call that would change nothing is refused. A new name must not clash with another location at the same company. The result lists each field's old and new value. `autotask_get_company_location` (read-only) returns one location by ID.

- **Company locations.** `autotask_create_company_location` creates a location (name, address, city, state, postcode, country, phones, primary flag) under a company through `POST /Companies/{id}/Locations`. It checks first: an existing location at that company with the same name (any case, active or not) means nothing is created and that location is returned. Without `countryID` the location takes the company's country. `autotask_check_company_location` is the read-only check (`canCreate`, problems, the existing location, the body it would send), for approval guards and previews.

- **`autotask_get_contracts_recurring_lines`: the recurring-lines roll-up for many contracts in one call.** Give `contractIDs` (up to 100) or a `companyID` (its In Effect contracts, up to 100). Each contract is priced exactly as `autotask_get_contract_recurring_lines` prices it and keeps its own `monthlyTotal`, `monthlyCost`, `lines` and `unresolvedPeriodTypes`, with `lineCount`; the result adds the grand totals, `contractCount`, the combined `unresolvedPeriodTypes` and `notFound` (requested IDs Autotask did not return). Contracts sort by monthly total. `includeLines: false` returns totals only. Contracts, contract service and bundle lines, active unit rows, catalog services and bundles, and company names are each read once with an `in` filter (catalog and names only for what is not cached), so 50 contracts cost about eight requests instead of five or more per contract. More than 5,000 rows of one entity is refused rather than cut short. `autotask_get_contract_recurring_lines` is unchanged; it now shares the pricing code.
- **Products and configuration items: give an asset a real manufacturer and model.** Documentation tools that sync from Autotask take a configuration item's manufacturer and model from its product, so items on a generic product sync with neither.
  - `autotask_create_product` creates a product with `name`, `manufacturerName` and `manufacturerProductName`, copying `productBillingCodeID`, `chargeBillingCodeID`, `productCategory`, `billingType`, `priceCostMethod`, `periodType` and `isSerialized` from `templateProductId` (an explicit `productBillingCodeID` wins). It first looks for a product with the same name, or the same manufacturer and manufacturer product name (any case, extra spaces ignored, active or not); if one exists nothing is created and it is returned with `created: false`. Bad arguments and a missing template are refused before anything is written.
  - `autotask_check_product` (read-only) runs the same check and returns `canCreate`, `problems`, `existing` and the body it would send, so an approval step can refuse a duplicate before it is proposed.
  - `autotask_update_configuration_item` changes a configuration item's `productID`, `serialNumber` or `referenceTitle`. It reads the item (and the product, which must exist and be active) first, sends only the fields whose value changes (a PATCH, never retried as a PUT, which would clear the fields not sent), and returns each change's old and new value. When nothing would change, nothing is sent.
- **Generic read-only tools for any Autotask entity.** `autotask_list_entities` lists the entity names the other three accept (optionally filtered by text). `autotask_query_entity` returns rows of any listed entity in ID order: a filter in Autotask's own syntax (`eq`, `noteq`, `gt`, `gte`, `lt`, `lte`, `beginsWith`, `endsWith`, `contains`, `exist`, `notExist`, `in`, `notIn`, `and`/`or` groups nested once, `udf: true` for user-defined fields), checked before anything is sent (at most 25 conditions); `includeFields` (id always added); `maxRecords` 1 to 500, default 50; when more rows match, `nextAfterId` is returned and `afterId` continues from it. `autotask_count_entities` counts matching rows (`/query/count`). `autotask_get_entity` gets one row by ID and says `found: false` on a 404. Rows are returned as Autotask sends them, without the company and resource name lookups the typed tools add. There is no generic create, update or delete. These reach fields no typed tool shows (costs, margins, staff records), so offer them only to people allowed to see everything the API user can.
- **`autotask_get_field_info` takes `includeEntityInfo`.** With it the result also has the entity's information (`canQuery`, `canCreate`, ...) and its user-defined fields; two more requests.
- **`autotask_add_attachments`: upload files to a ticket, a ticket note or a time entry.** A new write tool takes `parentType` (`ticket`, `ticket_note` or `time_entry`), `parentId`, 1 to 10 `files` (`title` and base64 `data`, optional `fullPath` and `contentType`) and `publish` (1 = all Autotask users, the default; 2 = internal users only). Each file becomes its own attachment: one `POST /Tickets/{id}/Attachments`, `/TicketNotes/{id}/Attachments` or `/TimeEntries/{id}/Attachments` per file, in order, never retried. Every argument is checked before anything is sent and the whole call is refused on one bad value: base64, at most 3 MB per file (decoded), at most 5,000,000 bytes per call (so the base64 request stays under the 8 MB a host or gateway may accept; Autotask itself refuses attachment uploads for five minutes after 10,000,000 bytes in five minutes), titles without folders or line breaks. The parent is read first and a missing one is refused. A file that fails does not stop the rest; the result lists each file's title, size, outcome and attachment ID or error, with counts, and never the file content. Not idempotent: sending it again adds the files again. `autotask_create_ticket_attachment` is unchanged and now shares the same upload code.
- **File content is not logged.** The debug log of tool arguments replaces any `data` string (base64 file content) with its length.
- **Find tickets by words in the title or description.** `autotask_search_tickets` and `autotask_count_tickets` take two new filters. `title` matches tickets whose title contains every given word, in any order and case-insensitive ("vpn problems" finds "Problems with the VPN"). `text` does the same over the title or the description: each word must appear in one of them. Both combine with every other filter (company, assignee, queue, status, dates). `searchTerm` is unchanged: it is still a ticket number prefix, and its description now says so. A `text` search scans descriptions, so it is slower than `title`; the description says to try `title` first. More than 10 words is refused rather than cut short.

### Bug Fixes

- **`autotask_create_ticket` no longer fails for a missing status or priority.** Autotask requires both on every new ticket and refused the whole request ("Missing Required Field: status"), which a caller only found out after the write was approved. When either is omitted (or null), the server now uses Autotask's own default for that field (the active picklist value marked as the default), with New (1) as the fallback for status. An explicit value always wins, and the success message lists any defaults used. If the priority is omitted and Autotask has no default priority, the call is refused before anything is sent, saying to pass `priority`. The `status` and `priority` descriptions now say this.

### Fixed

- **A ticket time entry with both `startDateTime` and `endDateTime` is checked.** Before, giving both skipped every check on the times and on `hoursWorked`, so `autotask_check_time_entry` answered `canCreate: true` for an end before the start, times without a zone or `hoursWorked` of 0, and `autotask_create_time_entry` sent them to Autotask. Both tools now refuse, before anything is sent: a time without `Z` or an offset, an end that is not after the start, `hoursWorked` that is not above 0 and at most 24, and `hoursWorked` more than the time between start and end (a minute of slack for rounding; less, for a break, is fine). A valid pair is still sent exactly as given. Callers that sent both times without a zone must now add one.
- **A failed default-role lookup is a tool error, not a role problem.** For a resource with several roles and none named, a failed read of the resource's default Service Desk role was reported as "the resource has no default Service Desk role", so `autotask_check_time_entry` answered `canCreate: false` for what was an API failure. It is now an ordinary error ("Could not read resource ...'s default Service Desk role ..."), so the check is a tool error ("could not check"). A successful read that finds no usable default role is still refused with the roles listed.
- **Inline note images** (#316). The note-attachment tool descriptions and docs no longer claim that images pasted into a note are reachable. Autotask's REST API returns only the plain text of a Rich Text note, and pasted images get no attachment record. `autotask_search_ticket_notes` now adds `contentMayBeInlineOnly: true` to notes whose `description` is empty or whitespace-only, with no extra API calls.

### Documentation

- **Impersonation docs** ([WYREAI-791](https://linear.app/wyre-ai/issue/WYREAI-791)). The README's acting-user section now has:
  - a precedence table: explicit resource ID, then acting-user email (opt-in), then the API user;
  - the permission-500 retry as the API user;
  - a note on the v2.40.0 regression;
  - `AUTOTASK_IMPERSONATE_ACTING_USER` in the environment-variable table.

  The docs site has a new **Impersonation** reference page, and its configuration page lists the impersonation variables.

### Impersonation release notes (v2.40.0 to v2.42.0)

- **v2.40.0: regression, don't use.** Acting-user impersonation was on for every gateway request. Tenants whose API user can't impersonate got HTTP 500 "The logged in Resource does not have the adequate permissions to create this entity type." on every ticket note, with no fallback.
- **v2.41.1: fix.** Acting-user impersonation is opt-in (`AUTOTASK_IMPERSONATE_ACTING_USER`), and that 500 retries once as the API user (#384).
- **v2.42.0: per-connection opt-in.** `X-Autotask-Impersonate-Acting-User: on`, trusted only after `X-Gateway-S2S` verifies (#385).

### Fixed

- **A malformed `AUTOTASK_DEFAULT_QUEUE_ID` no longer breaks gateway mode.** Gateway mode never applies the default queue, but the Worker parsed the variable on every request and the Node entry point at startup, so a typo failed every Worker request or stopped the server. In gateway mode it is now ignored with a warning and not parsed. Env mode still refuses a malformed value.

- **The ticket title is no longer in the `autotask_create_ticket` message.** The title is tenant free text (email-to-ticket and workflow rules set it), so it is returned only in the structured `ticket` field. The message is `Created ticket T... (ID ...) in <queue>, status <status>`, and `(default queue)` follows the queue when the default was used. If the read-back deadline fires after the ticket GET, the result keeps the ticket number and title and shows the queue and status by ID (`ticket.error: "labels timed out"`).

- **`autotask_create_ticket` read-back is bounded by a 5-second deadline.** The read-back after a create (the ticket, then the queue and status labels) inherited the HTTP client's 60-second timeout per request, so a slow Autotask API could hold the success response past a client's tool-call timeout and invite a retry of a create that had already succeeded (a duplicate ticket). The whole read-back now has one 5-second, cancellable deadline, the budget `autotask_get_company` uses for its labels. On expiry the requests are aborted and the call returns the created ID with `the ticket number could not be read back (timed out)`.

- **`queueID: null` is valid in the `autotask_create_ticket` schema.** With `AUTOTASK_DEFAULT_QUEUE_ID` set, `null` is the way to create a ticket without the default queue, but the schema allowed only a number, so schema-validating clients rejected it. `queueID` is now `type: ["number", "null"]` (still optional), and the static description says what `null` does.

### Added

- **Company, contract and queue on `autotask_update_ticket`.** `companyID`, `contractID` and `queueID` are now in the schema. Autotask's API does not pick a contract when a ticket's company changes (the UI does), so on a move the server sets the new company's default contract (its active contract with `isDefaultContract`), or no contract when the company has none, and says so. An explicit `contractID` must be an active contract of the ticket's (new) company. A contact, configuration item or company location of the old company is removed (pass `contactID` to set a contact of the new company), as are the old contract's service links. Inactive companies, inactive or unknown queues and project tickets are refused before anything is written. The message states old and new company, contract, queue and contact by name; the structured `changes` field has the same.

- **`autotask_merge_ticket`.** A merge-equivalent, since the Autotask REST API has no ticket merge (it is not Autotask's native merge: Autotask shows no merge link). One call checks both tickets (not the same, not Problem or Change Request tickets, source not already Complete), moves the source to the target's company when they differ (same rules as above), adds a "Merged from <number>: <title>" note to the target with the source description and every source note (author and date each, split across notes at the note length limit), copies the source's ticket file attachments (links and files over 3 MB are skipped and listed; note attachments are not copied), then adds a "Merged into <number>" note to the source and sets it to Complete (the status ID comes from the picklist). The notes use the tenant's default note type and "Internal ..." visibility unless `noteType` / `publish` are given. Copied files are titled `<name> (from <source number> #<attachment id>)`. Every copied note ends with a `[source note #<id>]` line. A re-run skips what is already done: the description when a note with the header is on the target, each source note whose marker is there, copied files by their title. Source notes added since a failed run are copied in a `Merged from <number> (more): <title>` note. A file Autotask returns no content for is a failure, so the source stays open. Notes and attachments come from one child-query page each, so a ticket with 500 or more of either is refused rather than merged in part. A partial run is an error result listing what was done and what failed, and the source is not closed.

- **`autotask_preview_ticket_merge`** (read-only): what `autotask_merge_ticket` would do (company move and contract, notes, attachments) or why it would refuse (`canMerge`, `blockers`). **`autotask_get_company_default_contract`** (read-only): a company's default contract, the contract a ticket gets when it moves there. **`autotask_get_ticket_details`** now includes the contract name (`contract`).

- **Default work type for new tickets (`AUTOTASK_DEFAULT_BILLING_CODE_ID`).** In env mode, `autotask_create_ticket` sets this work type (billing code) when the call has no `billingCodeID`. The rules match `AUTOTASK_DEFAULT_QUEUE_ID`: an explicit `billingCodeID` (including `null`) always wins, `autotask_update_ticket` never applies it, the success message says when the default was used, and in env mode a value that is not a positive integer stops the server at startup (Node) or fails the Worker request. Gateway mode ignores it with a warning and does not parse it (Node and Worker), so a typo there cannot stop the server, because a billing code ID belongs to one tenant. `billingCodeID` is now `type: ["number", "null"]`, with a static description.

- **`autotask_list_billing_codes`** (read-only). Lists billing codes, including work types, with `id`, `name`, `useType` (plus `useTypeName` when the picklist label is known) and `isActive`. Filters: `name` (contains), `useType`, and `isActive` (default `true`; `false` for inactive, `null` for all). Use it to find the ID for `AUTOTASK_DEFAULT_BILLING_CODE_ID` or a ticket's `billingCodeID`.

- **Readable create results.** After `autotask_create_ticket` succeeds, the server reads the ticket back and the message names it the way people do: `Created ticket T20261124.0135 (ID 441588) in Level II Support: "Printer offline", status New` (queue and status labels from the picklist cache, falling back to the IDs). `data` is still the numeric ID; the read-back is a new `ticket` field (`id`, `ticketNumber`, `title`, `queueID`, `queue`, `statusID`, `status`). If the read-back fails, the call still succeeds with the ID and says the ticket number could not be read back: a created ticket is never reported as failed. `autotask_create_contact` now says `Created contact Jane Doe (ID 77)` (from its arguments, no extra call) and `autotask_create_ticket_note` names the ticket ID.

- **Default queue for new tickets (`AUTOTASK_DEFAULT_QUEUE_ID`).** In env mode, `autotask_create_ticket` puts a ticket in this queue when the call has no `queueID`. An explicit `queueID` (including `null`) always wins, `autotask_update_ticket` never applies it, and the success message says when the default was used. The value must be a positive integer: anything else stops the server at startup (Node) or fails the Worker request, rather than being ignored. Gateway mode ignores it with a warning, because a queue ID belongs to one tenant. The `queueID` description is static ("If omitted, the server's configured default queue is used, if any."), so the tool list does not change with the environment.

- **Per-connection opt-in to acting-user impersonation** ([WYREAI-791](https://linear.app/wyre-ai/issue/WYREAI-791)). In gateway mode, `X-Autotask-Impersonate-Acting-User: on` (also `true`/`1`) turns on acting-user impersonation for that request's connection, alongside the global `AUTOTASK_IMPERSONATE_ACTING_USER`. Conduit sets it from the Autotask connection's stored setting. Like `X-Conduit-Acting-User-Email`, it is honored only after `X-Gateway-S2S` verifies. Without it (and without the env flag) writes run as the API user. The permission-500 retry as the API user still applies.

- **Company classification in `autotask_search_companies`.** Compact company results now include `companyType` and `classification` (picklist IDs, resolvable with `autotask_get_field_info` for entity `Companies`), and a new optional `classification` argument filters by classification ID (including 0). Previously the compact format kept only id, name, active, phone, city and state, so classifications could not be read through the MCP.

- **Acting-user impersonation by email.** In gateway mode, `X-Conduit-Acting-User-Email` (honored only after `X-Gateway-S2S` verifies, never on the Worker) makes writes impersonate the single active Autotask resource with that exact email. Notes, time entries and other writes are then attributed to the person instead of the API user. The lookup runs as the API user, only on writes, and is cached per tenant and email (15 min hits, 5 min misses, 1 min errors; raw emails are never stored). No match, an ambiguous match or an inactive match falls back to the API user. If Autotask refuses the impersonation, it is switched off for that user and operation for 6 hours. A 4xx refusal (403, or an impersonation-mentioning 4xx) retries the write once as the API user. A structured 500 that mentions impersonation is not retried, because a 500 may have been applied; the call fails with a hint, and the next attempt runs as the API user. Suppression is rechecked after waiting for an in-flight slot so queued writes fall back to the API user. An explicit `X-Impersonation-Resource-Id` still wins and stays strict.

### Fixed

- **Rate-limit errors say how long to wait.** Every HTTP 429 error now includes `Try again in N s.`: the thread-limit error (after its retries) says 1 s, the hourly-threshold error says the `Retry-After` (60 s without one), and calls refused during the per-tenant cooldown say the time left. Rate-limit monitors that read tool errors can then pause for the right time. When Autotask sends a `Retry-After` longer than the 5-minute local cap, the gate still opens after 5 minutes, but refused calls and `retry_after_seconds` report Autotask's own wait. The rate-limit tool result's `instruction` now says not to retry immediately or in a loop and to wait `retry_after_seconds`, instead of "Do not retry this call", which contradicted the stated wait. `Retry-After: 0`, or an HTTP-date in the past, is reported as 1 s in `retry_after_seconds`, the message and the cooldown, so all three agree.
- **`autotask_create_contact` failed on every call.** `createContact()` sent `POST /Contacts`, which is not a create route: Autotask answers with an IIS HTML 404 ("404 - File or directory not found."). Contacts are created through their parent company, so the create now goes to `POST /Companies/{companyID}/Contacts` via `childCreate()`, the same route pattern as tasks, phases, notes and charges. `isActive` is a required integer on the Contact entity and was never sent; it now defaults to `1`, and the tool accepts an optional boolean `isActive`. `companyID` is checked before any network call: a missing, empty or non-integer value fails with a clear error instead of being coerced to `0`, the root company. There is no fallback to `POST /Contacts`: on a write, a 404 can mean the parent company doesn't exist. Adds `tests/contact-create-child-route.test.ts`.

- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- **Ticket notes failed for tenants whose API user can't impersonate.** v2.40.0 turned acting-user impersonation on for every gateway request, so note creates carried `ImpersonationResourceId` for the signed-in user. Autotask answers that with HTTP 500 "The logged in Resource does not have the adequate permissions to create this entity type." when the API user's security level doesn't allow impersonation, and that 500 was neither retried nor suppressed, so every note failed. Acting-user impersonation is now opt-in with `AUTOTASK_IMPERSONATE_ACTING_USER=true` (default off: writes run as the API user, as before v2.40.0). When it is on, that permission 500 is treated as a rejection and the write is retried once as the API user. An explicit `X-Impersonation-Resource-Id` is unchanged.

- **Rate-limit errors say how long to wait.** Every HTTP 429 error now includes `Try again in N s.`: the thread-limit error (after its retries) says 1 s, the hourly-threshold error says the `Retry-After` (60 s without one), and calls refused during the per-tenant cooldown say the time left. Rate-limit monitors that read tool errors can then pause for the right time. When Autotask sends a `Retry-After` longer than the 5-minute local cap, the gate still opens after 5 minutes, but refused calls and `retry_after_seconds` report Autotask's own wait. The rate-limit tool result's `instruction` now says not to retry immediately or in a loop and to wait `retry_after_seconds`, instead of "Do not retry this call", which contradicted the stated wait. `Retry-After: 0`, or an HTTP-date in the past, is reported as 1 s in `retry_after_seconds`, the message and the cooldown, so all three agree.

- **`AUTOTASK_IMPERSONATION_RESOURCE_ID` was ignored in env mode** ([#364](https://github.com/WYRE-AI/autotask-mcp/issues/364)). `loadEnvironmentConfig()` parsed it, but `mergeWithMcpConfig()` rebuilt the Autotask config from username, secret, integration code and API URL only, so writes ran as the API user with no `ImpersonationResourceId` header and no warning. The value is now carried through (an explicit MCP arg still overrides it), the Cloudflare Worker reads it too, and env-mode Node HTTP (which requires `X-Gateway-S2S`) accepts a per-request `X-Impersonation-Resource-Id` that overrides it for that request only. The Cloudflare Worker has no S2S check on `/mcp`, so it ignores that header and uses only the env default. Invalid IDs from headers or env vars are logged as warnings. Gateway mode is unchanged: it uses only the request header and never an env default, because resource IDs are tenant-specific. Tests cover the merge, the per-request override, the no-bleed rule in gateway mode, and the header on ticket, project and company note creates.

- **`autotask_get_ticket_details` showed the assistant only the title, status and priority** ([WYREAI-527](https://linear.app/wyre-ai/issue/WYREAI-527)). Since the MCP Apps ticket card shipped, the tool's text content was a one-line summary and the ticket itself sat only in `structuredContent`, which assistants such as Claude don't read. That happened whenever the card was attached, with or without the note-writing defaults, and regardless of `fullDetails`. The text now has a readable header (status, priority, queue, company, contact name, assignee, dates, linked configuration item, description, resolution, custom fields (UDFs) with values, and recent notes) followed by the full ticket record as JSON. Tickets that can't get a card (no title or ticket number) get the same text, with raw status/priority/queue IDs and their notes fetched separately. The contact and configuration item are looked up best-effort: a failed lookup falls back to the ID and logs a warning with the vendor HTTP status. A failed notes lookup is shown as "Recent notes: unavailable" with the HTTP status, never as "none", and is logged the same way. With `fullDetails: false`, non-empty UDFs are now kept, with each value capped at 200 characters (including the `... [truncated]` marker), instead of being blanked. The card and `structuredContent` are unchanged.

- **`autotask_search_time_entries` dropped `internalNotes`** ([WYREAI-527](https://linear.app/wyre-ai/issue/WYREAI-527)). The compact search format kept only `summaryNotes`. Each entry now includes `internalNotes` too.

- **Parallel `autotask_raw_request` bursts no longer lock a tenant for 60s.** A thread-threshold HTTP 429 (Autotask's concurrent-thread limit) was treated as the hourly API quota, so one burst armed the per-tenant cooldown and every following call failed locally with "this call was NOT sent upstream". `request()` now caps in-flight calls per tenant (`AUTOTASK_MAX_INFLIGHT`, default 3) and queues the rest. A thread-threshold 429 on an idempotent call (GET, DELETE, or `POST /{Entity}/query`, including `/query/next`) backs off briefly and retries, and does not arm the cooldown. Hourly 429s still do. Create/update POST/PATCH/PUT are not retried: a thread-limit 429 is rejected before Autotask processes the request, but only idempotent calls are retried automatically. `rawRequest()` passes the relative path into `request()` so a 401 can drop a stale zone URL and retry once. The `autotask_raw_request` description now says searches are `POST /{Entity}/query` with `{"filter":[...]}` and that the path must not start with `/v1.0`.

- **`autotask_get_ticket_note_attachment` reported a real attachment as missing when `includeData` was true** ([#315](https://github.com/WYRE-AI/autotask-mcp/issues/315)). The flag followed the ticket-attachment split and read `GET /TicketNoteAttachments/{id}`, then rejected the row unless `ticketNoteID` matched. That field is optional and is often absent, so the tool returned null and the not-found rewriter said the attachment did not exist — while the default call already had the bytes. `includeData: true` now reads `GET /TicketNotes/{ticketNoteId}/Attachments/{attachmentId}` (parent-scoped, and the call that populates `data` for note attachments). If that response omits `data`, it falls back to the top-level entity and uses those bytes only when `ticketNoteID` or `parentID` matches the note; otherwise it errors and names both endpoints. The default path still returns metadata only, and drops bytes when Autotask included them.

- **`autotask_router` returned empty params for ticket search intents** ([WYREAI-368](https://linear.app/wyre-ai/issue/WYREAI-368/autotask-router-returns-empty-params-for-ticket-intents)). `routeIntent()` suggested `autotask_search_tickets` but left `suggestedParams` blank — "tickets today" / "tickets at WYRE today" produced `{}`, and "tickets for Amaero" stuffed the company name into `searchTerm` (which is a ticket-number prefix only: `beginsWith` on `ticketNumber`). The router now fills `createdAfter` for "today" (UTC `YYYY-MM-DD`), maps WYRE / WYRE Technology to root `companyID` 0 without an API call, resolves other company names via `searchCompanies`, and only sets `searchTerm` for prefixes like `T20260917`. If a company name cannot be resolved, `searchTerm` is omitted and `companyID` is listed in `requiredParams`. `autotask_search_tickets` treats `companyID: 0` as a real filter (the previous truthiness check entered the zero-filter date elicitation). Company-search API failures propagate instead of being reported as an unresolved name.

### Added

- **`queueID`, `ticketCategory`, `ticketType` and `source` on `autotask_update_ticket`.** An agent triaging a ticket could not move it to another queue: `queueID` was already in `TICKET_WRITABLE_FIELDS`, so the payload builder would have sent it, but the update tool's input schema didn't advertise it, so MCP clients never offered or sent it. The same gap hid the other triage picklists. All four are now optional numbers with the same descriptions as on `autotask_create_ticket`. `companyID`, `billingCodeID` and `projectID` stay off the update schema on purpose: they re-home or re-bill an existing ticket, which is not a triage step. `tests/update-ticket-queue.test.ts` pins the schema and asserts the fields reach the `PATCH /Tickets` body.

- **`autotask_get_company`** ([WYREAI-584](https://linear.app/wyre-ai/issue/WYREAI-584)). `autotask_search_companies` returns only a compact summary, and there was no way to read one company in full. The new read-only tool does `GET /Companies/{companyID}` (0 is the root company) and returns the whole record, including `classification`, `companyType`, `ownerResourceID`, address and custom fields (UDFs). A `picklistLabels` object adds the label for each picklist value on the record (e.g. `{ "companyType": "Customer", "classification": "Gold" }`), including inactive values; raw IDs are kept. The label lookup is best-effort and capped at 5 seconds: if it fails or stalls, the call still returns the raw record, and an empty field-info result is not cached. A timed-out label lookup is cancelled (it aborts its HTTP request, including the zone lookup when the zone isn't cached yet, and frees its concurrency slot) and is not cached. `autotask_execute_tool` now applies the same `companyId` alias normalization and not-found handling to nested calls as direct calls do.
- **`autotask_update_opportunity`**. Opportunities could be created and read but not changed, so a deal's stage, status, revenue, cost or custom fields could only be corrected in the Autotask UI. The new tool PATCHes `/Opportunities` with only the fields provided. It exposes the per-period revenue and cost fields (`onetimeRevenue`, `monthlyCost`, …) alongside `amount`/`cost`, and takes `userDefinedFields`. Verified live: Autotask derives the totals from the per-period fields, and setting `amount` or `cost` directly collapses the breakdown into one-time and clears recurring revenue/cost, so the schema steers callers to the per-period fields. `useQuoteTotals: true` is accepted even with no quote attached and zeroes every revenue and cost field; the schema says so. Zero is kept as a real value (status 0 is Not Ready To Buy), the `ownerResourceId`/`contactId` spellings from `autotask_create_opportunity` are accepted, and a call with no updatable fields fails before reaching Autotask.
- **Ticket note attachments (read-only)**. Attachments and pasted images on a ticket **note** — files and screenshots pasted directly into an internal note in the Autotask UI — were previously invisible: only ticket-level attachments were reachable, and a note carrying one or more images looked like an empty note (`description: ""`). `autotask_get_ticket_note_attachment` / `autotask_search_ticket_note_attachments` mirror the existing ticket-attachment tool pair exactly, including the `includeData`/`maxInlineBase64Bytes`/`dataOmittedReason` contract, against the `TicketNoteAttachments` entity (verified live against Autotask's own `/TicketNoteAttachments/entityInformation/fields` — the top-level endpoint populates `data`, the child endpoint does not, same split as ticket attachments). Fixes #297.
- **Contract service lines and billed units (read-only)**. Five tools close the gap between a contract header and what is actually invoiced:
  - `autotask_search_contract_services` / `autotask_search_contract_service_bundles` — the service and bundle line items on a contract, with contract-specific unit price.
  - `autotask_search_contract_service_units` / `autotask_search_contract_service_bundle_units` — the billed quantity and price per line over a date range, defaulting to rows active today.
  - `autotask_get_contract_recurring_lines` — one-call roll-up per contract: every active line joined to the catalog (service name, vendor, billing period) and normalized to a monthly total, for MRR reporting and licensing reconciliation. Period types that cannot be resolved from the `Services.periodType` picklist are reported in `unresolvedPeriodTypes` instead of guessed.

### Changed

- **Migrated from `@modelcontextprotocol/sdk` v1 to the v2 SDK (`@modelcontextprotocol/server` + `@modelcontextprotocol/node` 2.0.0-beta.5) with dual-era serving.** All three entrypoints now consume one shared per-request server factory (`AutotaskMcpServer.requestFactory()`), so the tool/resource/prompt surface can never drift between protocol eras:
  - **stdio** is served via `serveStdio(factory)` — the opening handshake pins the connection to its era (classic 2025 `initialize` or modern 2026-07-28).
  - **Node HTTP** is served via `createMcpHandler(factory, { legacy: 'stateless' })` wrapped with `toNodeHandler`. Modern 2026-07-28 envelope traffic is served natively; 2025-era traffic is served by the SDK's default stateless legacy fallback — a fresh server per request, the same per-request stateless idiom this server has always used. CORS, `/health`, and the gateway 401 credential gate are unchanged.
  - **Cloudflare Workers** uses the same `createMcpHandler` (memoized per isolate) through its web-standard `fetch` face, replacing the hand-wired `WebStandardStreamableHTTPServerTransport` per-request plumbing.
  - The gateway credential contract is byte-identical: `X-API-Key`, `X-API-Secret`, `X-Integration-Code`, and optional `X-API-Url` headers are read per request (now from the handler's `ctx.requestInfo`) and bind an isolated per-tenant `AutotaskService`; missing credentials in gateway mode still answer 401 before any MCP processing.
  - The tool surface is unchanged: same 98 tool names and input schemas from `tool.definitions.ts` served to both eras (pinned by `scripts/smoke-dual-era.mjs`).
  - Wire-visible behavior notes for legacy (2025-era) clients: successful POST responses now arrive as single-message `text/event-stream` SSE frames instead of plain JSON bodies (both are canonical Streamable HTTP; every spec-conforming client accepts SSE), and GET/DELETE session operations on `/mcp` answer 405 from inside the SDK's stateless fallback rather than from hand-rolled routing.
  - Internal API renames: `McpError`/`ErrorCode` → `ProtocolError`/`ProtocolErrorCode`, `setRequestHandler(SomeRequestSchema, …)` → `setRequestHandler('method/name', …)`. Local result types tightened to the v2 SDK's literal-typed wire shapes (`inputSchema.type: 'object'`, content `type: 'text'`, resource contents text-xor-blob).

### Added

- **Contract management tools** ([#237](https://github.com/WYRE-AI/autotask-mcp/issues/237)). Contract coverage now spans the full read/report/create lifecycle:
  - `autotask_get_contract` — single contract header by ID (the service method existed but was never exposed as a tool).
  - `autotask_search_contracts` gained `contractType` and `endDateFrom`/`endDateTo` filters alongside the existing name/company/status ones.
  - `autotask_list_expiring_contracts` — dedicated expiring/expired-contracts report: contracts whose end date falls within the next `daysAhead` days (default 60), optionally including already-lapsed contracts (`includeExpired`), scoped to one company or the whole org.
  - `autotask_create_contracts_bulk` — create up to 50 contract shells (header records, no service lines) in one call, e.g. onboarding a customer with several location-based contracts. Shells POST sequentially (Autotask has no batch endpoint and bursts risk 429 thresholds); a failed shell doesn't abort the batch — each item reports its own `success`/`id`/`error` so callers can retry just the failures.
  - The `financial` tool category now lists every contract tool (the previously-added write tools were missing from it), and the intent router recognizes "expiring/renewing contract" phrasing.

- **Dual-era smoke test** (`scripts/smoke-dual-era.mjs`): boots the built HTTP server with dummy credentials and proves a hand-crafted 2025-era JSON-RPC client (classic `initialize` → `notifications/initialized` → `tools/list`) and a modern `@modelcontextprotocol/client@2` StreamableHTTP session both see the identical non-empty tool surface. Exits non-zero on any failure.

- **Interactive ticket card via MCP Apps (SEP-1865).** `autotask_get_ticket_details` results now render as an interactive card in MCP Apps hosts (Claude Desktop/web, and other hosts advertising the `io.modelcontextprotocol/ui` extension), instead of a wall of JSON. The card shows status/priority/queue as human-readable labels, company and assignee names, dates, and recent notes — and includes a working "Add note" round-trip that calls `autotask_create_ticket_note` from inside the card. Non-App hosts are unaffected: the tool's JSON payload is unchanged apart from a new `_card` field.
  - The card is **brand-neutral by default** (system fonts, neutral palette, no baked-in identity — this is a published server) and brandable without rebuilding: `MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, and `MCP_BRAND_TEXT` env vars are injected as `window.__BRAND__` at serve time (a gateway can inject the same object per-org). A test pins the default bundle to zero brand identity and zero external font fetches.
  - The two renderable tools advertise the UI via `_meta` (`ui/resourceUri`, plus the nested `ui.resourceUri` form) pointing at a new `ui://autotask/ticket-card.html` resource served as `text/html;profile=mcp-app`. The card HTML is a self-contained vite single-file bundle embedded at build time (`src/generated/ticket-card-html.ts`, committed), so it serves identically from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime.
  - The card's "Add note" defaults are resolved server-side from the tenant's `TicketNotes` picklists and only ever use an internal-visibility `publish` value; if no internal option exists the card renders read-only rather than risk a client-visible note (`src/handlers/card.builder.ts`).
  - The card payload builder is best-effort: picklist or note-fetch failures degrade the card (or drop it) without affecting the tool result. 10 new contract tests in `tests/mcp-apps.test.ts` pin the `_meta` advertisement, the `ui://` resource wire shape, and the card/note-default normalization.
  - New `npm run build:ui` regenerates the embedded HTML after editing `ui/` (requires the new `vite`, `vite-plugin-singlefile`, and `@modelcontextprotocol/ext-apps` devDependencies); plain `npm run build` and CI are unaffected.

### Changed

- **Migrated to ESLint 9/10 flat config** ([#141](https://github.com/WYRE-AI/autotask-mcp/issues/141)). ESLint 9 dropped support for the legacy `.eslintrc.json` format, and `@typescript-eslint` v6 can't run under it — so the `eslint`, `@typescript-eslint/parser`, and `@typescript-eslint/eslint-plugin` Dependabot bumps were three coupled breaking changes that could only land together. Replaced `.eslintrc.json` with `eslint.config.mjs` (flat config) using the unified `typescript-eslint` package (bundles parser + plugin in version-lockstep), bumped `eslint` 8 → 10 and typescript-eslint 6 → 8, and added `@eslint/js` + `globals`. The ruleset is unchanged (`no-explicit-any`/`no-unused-vars` as warnings, `no-console` off, same ignores); lint output is identical at 0 errors / 193 warnings. `lint` script simplified from `eslint src --ext .ts` to `eslint src` (flat config infers extensions).
  - ESLint 10's `preserve-caught-error` rule surfaced three `catch` blocks that re-threw without preserving the original error. Fixed by attaching `{ cause: err }` to the rethrown `Error` in `autotask-http.ts` (network errors) and `config.ts` (zone-detection network + malformed-response errors), improving error chains for debugging. This required adding `ES2022.Error` to the tsconfig `lib` for the `Error(message, { cause })` constructor overload (emit target unchanged at ES2020; Node 18+ supports `Error.cause` at runtime).
  - Supersedes Dependabot PRs #113 (incorporated), #114 and #124 (parser/plugin replaced by the unified package). TypeScript 6 (#122) remains tracked separately in #141.

### Removed

- **Dropped Node.js 18 support.** ESLint 10 requires Node `^20.19 || ^22.13 || >=24`, and Node 18 reached end-of-life on 2025-04-30. Bumped `engines.node` to `>=20.0.0` and removed Node 18 from the CI test matrix and release pipeline (the Docker image already targets Node 22). Supported runtimes are now Node 20 and 22.

- **Published to GitHub Packages.** The npm package is now scoped to `@wyre-ai/autotask-mcp` (GitHub Packages rejects unscoped names) and `@semantic-release/npm` `npmPublish` is enabled. The release workflow now configures an authenticated `.npmrc` for `npm.pkg.github.com` and grants `packages: write`. The unscoped `bin` command name (`autotask-mcp`), the `io.github.WYRE-AI/autotask-mcp` MCP Registry identifier, and the GHCR image name are unchanged.

### Added

- **`issueType` and `subIssueType` on `autotask_update_ticket`** ([#109](https://github.com/WYRE-AI/autotask-mcp/issues/109)). Both fields are already accepted by the underlying payload builder (and have always been exposed on `autotask_create_ticket`), but the update tool's input schema didn't advertise them — so triage workflows couldn't change ticket issue classification on an existing ticket without falling back to `autotask_raw_request`. Added them as optional numeric picklist IDs with the same descriptions used on `autotask_create_ticket`. New tests in `tests/lazy-loading.test.ts` pin the schema shape and assert the handler forwards both fields to `updateTicket()`.

- **Structured rate-limit handling for Autotask API thresholds** ([#69](https://github.com/WYRE-AI/autotask-mcp/issues/69), [#91](https://github.com/WYRE-AI/autotask-mcp/issues/91)). Previously, when Autotask returned HTTP 429 (per-integration API threshold exceeded — ~10k req/hr soft, ~20k hard), the response bubbled up as a generic `Error` indistinguishable from a 500 or any other failure. LLM-driven workflows that fan out (e.g. "status report for all open projects with notes" — the canonical scenario @faspina reported) kept retrying the same expensive path while the user got threshold-exceeded emails from Autotask and saw disconnects.
  - New `AutotaskRateLimitError` (exported from `src/services/autotask-http.ts`) is thrown specifically on HTTP 429. Carries `retryAfterSeconds` parsed from the `Retry-After` response header (RFC 7231 — integer seconds or HTTP-date supported, falls back to 60s when missing/unparseable).
  - `AutotaskToolHandler.callTool` recognizes the typed error and returns a structured tool result with `error_type: "rate_limited"`, `retry_after_seconds`, and an explicit `instruction` field telling the LLM not to retry. Belt-and-suspenders for clients that don't parse `error_type` programmatically.
  - 5 new tests in `tests/rate-limit.test.ts` cover Retry-After parsing (integer, missing, garbage), non-429 errors staying as generic `Error`, and end-to-end propagation to the structured tool envelope.

- **Rate-limit scoping hints on fan-out tool descriptions.** Tools that LLMs commonly loop over (`autotask_search_ticket_notes`, `autotask_search_project_notes`, `autotask_search_company_notes`, `autotask_search_time_entries`, `autotask_search_ticket_attachments`) now include a "RATE LIMIT TIP" reminding the model to scope the parent record list before fanning out. The project_notes hint cites #69 by issue number so the model knows this is a known failure mode.

- **README "Rate limits" section** documents the per-integration thresholds, how to raise them in Autotask Admin (dedicated API user + Workflow Rules → API Tracking Identifier), and recommended scoping patterns.

- **Ticket history audit-trail tools** (`autotask_get_ticket_history`, `autotask_search_ticket_history`). Exposes the Autotask `/TicketHistory` entity (GET-only) so callers can answer "when did this ticket transition from status X to status Y", "who changed the priority", etc. `search` requires a `ticketId` (Autotask does not support unscoped history queries) and fails fast with a friendly error before any network round-trip if it's missing. Surfaced via the `tickets` category bundle.

### Fixed

- **`autotask_create_time_entry` returned 404 for every ticket- and task-scoped entry** ([#277](https://github.com/WYRE-AI/autotask-mcp/issues/277), [#278](https://github.com/WYRE-AI/autotask-mcp/pull/278)). `createTimeEntry()` branched on the payload and routed parent-scoped entries through child collection routes — `POST /Tickets/{id}/TimeEntries`, `POST /Tasks/{id}/TimeEntries`, `POST /Projects/{id}/TimeEntries`. None of those routes exist: `TimeEntries` is a top-level entity, and the Autotask REST API exposes only `POST /TimeEntries`. Logging time against a ticket — the tool's most common use — therefore always 404'd. The parent belongs in the *payload*, not the URL, so the branching is gone and all three shapes (ticket, task, Regular Time) are one unconditional `POST /TimeEntries`.
  - **Breaking (input schema):** `projectID` is no longer an accepted property. Autotask has no project-scoped time entry at all — time is logged against a ticket, against a task, or as Regular Time — so the parameter never had a working endpoint behind it. Because it was advertised until now, a stray `projectID` is rejected with a message pointing at `taskID` rather than forwarded to Autotask as an unknown field. `projectID` is also dropped from the `AutotaskTimeEntry` type and the time-entry response field list.
  - **The same false premise was live on the read path.** `autotask_search_time_entries` advertised a `projectId` filter, and `searchTimeEntries()` turned it into `{ op: 'eq', field: 'projectID' }` against `POST /TimeEntries/query` — a field the entity does not have. Autotask rejects the query outright with `HTTP 500: Unable to find projectID in the TimeEntry Entity` (confirmed live on 2026-09-07), so every project-filtered search failed. The filter is gone, and a `projectId` argument is now rejected before the call with a pointer to the real route — `autotask_search_tasks` with that `projectID`, then filter by the returned `taskId` values.
    - An earlier revision of this entry claimed the clause was *silently dropped*, returning unfiltered results the way the `ne`/`noteq` bug in #193 did. That was wrong, and the distinction is worth keeping straight: Autotask silently discards an unknown **operator**, but hard-errors on an unknown **field name**. Both leave the filter broken; only the first returns plausible-looking wrong data.
  - Adds `tests/create-time-entry-endpoint.test.ts`: route-level assertions that ticket-, task-, and parentless entries all hit `POST /TimeEntries` with the parent carried in the body, that `searchTimeEntries()` never emits a `projectID` clause, and that both tools reject a stale `projectID`/`projectId` — all pinned against a fetch mock that names any URL and query body actually sent. Each was verified failing against the pre-fix code: the create path requested `POST /ATServicesRest/v1.0/Tickets/48231/TimeEntries` (exactly the 404 in the report) and the search path emitted `{"op":"eq","field":"projectID","value":55}`. Thanks to @andrewheberle (Andrew Heberle) for the report and the original fix in [#278](https://github.com/WYRE-AI/autotask-mcp/pull/278).

- **Releases shipped no `autotask-mcp.mcpb` bundle since v2.30.0** ([#244](https://github.com/WYRE-AI/autotask-mcp/issues/244)). The README tells users to "download `autotask-mcp.mcpb` from the latest release", but every release from `v2.30.0` (2026-07-17) onward carried source archives only — `v2.28.8` was the last with the bundle attached. Root cause: [#183](https://github.com/WYRE-AI/autotask-mcp/pull/183) (`d3d7402`) replaced this repo's hand-rolled release workflow with the shared org-level `mcp-server-release.yml`, and the old workflow's `Pack and upload MCPB bundle` step (`npm run pack:mcpb` + `gh release upload`) was not carried over. The shared workflow had no MCPB handling at all, so the bundle simply stopped being built — this was never a documentation error.
  - Fixed upstream rather than per-repo, since the same regression hit **25 of the 26 org repos with a `pack:mcpb` script**: [WYRE-AI/.github#43](https://github.com/WYRE-AI/.github/pull/43) adds an `mcpb` job to the shared workflow, auto-detected from the presence of a `pack:mcpb` script so affected repos recover by bumping their pin alone. This repo's pin moves to `ebbdf5a`.
  - The new job stamps the released version into `package.json` before packing. This is load-bearing: `scripts/pack-mcpb.js` copies `pkg.version` into the bundle's `manifest.json`, and semantic-release never commits its bump back, so `package.json` at the release tag still reads `2.18.0`. Verified against the `v2.32.2` tag — packing as-is produced a bundle stamped `2.18.0`, stamping first produced the correct `2.32.2`.
  - The job `needs` only `release`, never `docker`, so a pack failure cannot cascade into skipping the Docker/registry/deploy chain. Thanks to @dhulsmaninfodatek for the report.

- **`autotask_get_field_info` crashed with a bare `TypeError` when called without `entityType`** ([#243](https://github.com/WYRE-AI/autotask-mcp/pull/243)). Production logs showed `Cannot read properties of undefined (reading 'toLowerCase')` — the handler called `a.entityType.toLowerCase()` unguarded, so a call missing the argument died with an opaque stack instead of a usable message. The handler now throws a clear `entityType is required` error (with an example call), accepts `entity`/`field` as aliases for `entityType`/`fieldName`, and guards `f.name` during field matching.
  - Root cause of the miscalls was our own tooling: hint text phrased the follow-up as *call `autotask_get_field_info` with entity "TicketNotes" and field "noteType"*, teaching callers parameter names that do not match the schema (`entityType`/`fieldName`). All 10 such hints are now corrected — 2 in the picklist error messages in `tool.handler.ts`, and **8 in `tool.definitions.ts` tool descriptions** (`create_ticket`: `ticketCategory`/`issueType`/`subIssueType`/`source`; `update_ticket`: `issueType`/`subIssueType`; `create_ticket_note`: `noteType`/`publish`). The schema descriptions matter more than the error strings: they are read on every call, not only after a failure, so they were the dominant source of the wrong-parameter calls.

- **Contact updates failed on zones where both PATCH and PUT are unavailable** ([#197](https://github.com/WYRE-AI/autotask-mcp/pull/197), follow-up to [#133](https://github.com/WYRE-AI/autotask-mcp/issues/133)). On some Autotask zone hosts, `updateContact()` had no working route: the collection-level `PATCH /Contacts` returns an HTML 404 (the Zone DE1 behaviour from #133) *and* the `PUT /Contacts/{id}` fallback is rejected with 405, so every contact update died with no workaround through `autotask_update_contact`. Contacts are a child entity of Companies, so `updateContact()` now retries through the documented child route `PATCH /Companies/{companyID}/Contacts` (via the existing `childUpdate()` helper) — resolving the parent `companyID` from the update payload when supplied, otherwise via `getContact(id)`. The retry is gated strictly on 404/405, so genuine 400/422 validation errors still surface unchanged, and it runs last so zones where `update()` already works (including DE1's PUT fallback) keep their existing behaviour. Verified in production against a US zone: 51 consecutive contact updates via the child route, plus an end-to-end smoke of the typed tool exercising the `getContact` fallback. Adds `tests/contact-update-child-route.test.ts`. Thanks to @pdlaskbis (Phillip Long).

- **Open-ticket searches returned Completed tickets** ([#193](https://github.com/WYRE-AI/autotask-mcp/pull/193)). `searchTickets()`'s default "open tickets only" filter used `{ op: 'ne', field: 'status', value: 5 }`, but Autotask's REST query API has no `ne` operator — it uses `noteq`. Autotask silently dropped the invalid clause, so any `autotask_search_tickets` call without an explicit `status` returned tickets of every status, including Complete (status 5). Changed the operator to `noteq`. Verified against a live tenant: `ne` returned 500 rows (100% Complete — filter dropped); `noteq` returned only open tickets. Explicit `status` filters (which correctly use `eq`) were never affected. Two regression tests pin that the status-less default emits `noteq` (not `ne`) and that an explicit `status` uses `eq` without the default. Thanks to @sk1tt1sh (Troy Harshberger) for the fix and live verification.

- **`queueID` (and `priority`) were silently ignored by `autotask_search_tickets`** ([#208](https://github.com/WYRE-AI/autotask-mcp/issues/208)). The [tool reference](website/src/content/docs/reference/tools.md) documented `queueID` and `priority` as searchable filters, but neither was declared in the tool's input schema, defined on `AutotaskQueryOptionsExtended`, nor translated into a query filter by `searchTickets()`. A call like `{ "queueID": 1, "pageSize": 5 }` dropped the filter entirely and fell through to the default `status ne 5` query — returning unrelated open tickets, or (as reported) an empty result the client surfaced as "No tickets found matching search criteria: queueID=1".
  - `searchTickets()` now pushes `{ op: 'eq', field: 'queueID' }` and `{ op: 'eq', field: 'priority' }` filters when those options are provided; both fields were added to the `autotask_search_tickets` input schema and to `AutotaskQueryOptionsExtended`.
  - The handler's zero-filter elicitation guard (`hasFilters`) now also counts `queueID`, `priority`, and `contactID` — previously a search filtered solely by any of those was treated as filterless and triggered the interactive date-range prompt. `contactID` was already a supported filter with the same latent gap.
  - 2 new tests in `tests/autotask-service.test.ts` assert `searchTickets` emits the `queueID` and `priority` `eq` filters in the query body.

- **Contact updates were completely broken on Autotask Zone 18 / DE1** ([#133](https://github.com/WYRE-AI/autotask-mcp/issues/133)). `autotask_update_contact` (and every other `update()` caller) issues a collection-level `PATCH /{Entity}` with the id in the body — the only update route Autotask documents. On the European DE1 zone (`webservices18.autotask.net`) that route is not registered in IIS and returns an HTML **404**, while item-level `PATCH /{Entity}/{id}` is rejected with 405, so updates failed on every attempt with no workaround.
  - `AutotaskHttpClient.update()` now falls back to `PUT /{Entity}/{id}` (universally supported across zones) **only** when the collection PATCH returns a 404. The fallback is gated strictly on the numeric status, so genuine 400/422 validation errors still surface to the caller unchanged.
  - `AutotaskHttpClient.request()` now attaches the numeric `status` to thrown HTTP errors so callers branch on it reliably instead of substring-matching the message (the message embeds the response body, which can coincidentally contain a status-like number).
  - **`autotask_update_contact` now exposes `userDefinedFields`** (`[{name, value}]`), matching `autotask_update_ticket`. Contacts are `hasUserDefinedFields: true`, but the schema previously omitted the field, so custom-field updates were impossible. The handler already forwarded all args, so only the schema needed the addition.
  - **`autotask_raw_request` now allows `PUT`** — added to both the runtime method allowlist *and* the advertised `method` enum in the tool schema (they were inconsistent before this would have surfaced), so the item-level update route is reachable via the raw escape hatch and the LLM is actually told it exists.
  - 6 new tests in `tests/contact-update-zone18.test.ts`: PATCH→PUT fallback on 404, no-fallback on 400 (incl. a 400 whose body contains "404"), no spurious PUT when PATCH succeeds, the `userDefinedFields` schema shape, the `rawRequest` PUT enum/runtime consistency, and PUT acceptance through `rawRequest`.
  - Out of scope (no DE1 evidence, untested): `AutotaskHttpClient.childUpdate()` issues the same collection-style PATCH on nested `/{parent}/{id}/{child}` routes and would also 404 on DE1 if those routes are likewise unregistered. The top-level `update()` covers all 10 entity update paths in the service; nested child updates are a separate, unverified route shape and were intentionally left alone.

- **`listAllCompanies` and other `query()` callers now clamp the per-page `MaxRecords` body param to the Autotask API limit (500).** `AutotaskHttpClient.query()` previously passed the caller's `opts.maxRecords` value directly as the per-page `MaxRecords` field in the request body. `MappingService.refreshCompanyCache()` calls `listAllCompanies(20_000)`, which produced `MaxRecords: 20000` in the request — Autotask responds with HTTP 500 "maxCountOfRecordsToReturn must be between 1 and 500". The cache pre-warm worked fine on the legacy static-singleton MappingService because it ran exactly once per process and the failure was silently absorbed into an empty cache; once the cache was made per-request the same call ran on every request and surfaced the API error on every call.
  - Introduced an exported `AUTOTASK_MAX_PAGE_SIZE = 500` constant in `src/services/autotask-http.ts`.
  - `query()` now treats `opts.maxRecords` as the **total cap** (how many rows to collect across the whole pagination walk) and derives the **per-page size** as `min(totalCap, AUTOTASK_MAX_PAGE_SIZE)`. The cursor walk continues to follow `pageDetails.nextPageUrl` until the total cap is reached.
  - `childQuery()` clamps its per-page `MaxRecords` to `AUTOTASK_MAX_PAGE_SIZE` for the same reason. `childQuery` does not walk `nextPageUrl`, so only the clamp matters there.
  - 2 new regression tests in `tests/autotask-service.test.ts` under `Per-page MaxRecords clamping`:
    - `listAllCompanies` with the default 20_000 cap captures the actual `MaxRecords` value sent and asserts it is `<= 500`, while still returning all 700 records from a multi-page tenant.
    - `query()` honors a small caller cap (25) by sending exactly `MaxRecords: 25` — small queries don't pay the full 500-row page cost.

- **Per-instance `MappingService` for proper tenant isolation in gateway mode.** Aligns the `MappingService` lifecycle with the per-request `AutotaskToolHandler` introduced in the worker refactor so each request gets its own mapping cache scoped to the request's credentials.
  - Removed `static initPromise` and `private constructor`. Replaced the static `getInstance()` factory with a per-call `MappingService.create(autotaskService, logger, options)` that constructs a fresh instance bound to the supplied `AutotaskService` and awaits its cache initialization. Concurrent inits on the same instance still coalesce via a new per-instance `initPromise`.
  - `AutotaskToolHandler.getMappingService()` now calls `MappingService.create(...)`. Because `AutotaskToolHandler` is already constructed per-request in gateway mode (via `McpServer.buildPerRequestHandlers`, added in the worker refactor), each request now ends up with its own isolated `MappingService`.
  - Gateway-mode `/mcp` now rejects requests missing any of `X-API-Key` / `X-API-Secret` / `X-Integration-Code` with HTTP 401 (JSON-RPC error `-32001`) instead of falling through to the env-configured `this.toolHandler`.
  - 4 new regression tests in `tests/mapping.test.ts` under `tenant isolation`: independent instances per tenant, no cross-pollution under concurrent init, isolated cache-clear semantics, and a 10-tenant high-fan-out parallel-init each-sees-only-own-data assertion. The `should return the same instance on subsequent calls` test was inverted to `should return a DISTINCT instance on each call` to guard against re-introducing the previous singleton shape.

- **deploy:** clarified that the one-click DigitalOcean deploy needs **no**
  GitHub Packages token. Unlike the other WYRE MCP servers, `autotask-mcp` has
  no private `@wyre-ai/*` GitHub Packages dependency — its only WYRE
  dependency is the `autotask-node` SDK, declared as a git dependency on the
  **public** `WYRE-AI/autotask-node` repo, which `npm install` resolves
  anonymously. Added a README note so operators don't add an unnecessary build
  variable. (No `.npmrc` is created, because the package is not on the GitHub
  Packages npm registry.)

- **`autotask_create_ticket_note` exposed internal notes to clients via wrong picklist labels** ([#126](https://github.com/WYRE-AI/autotask-mcp/issues/126)). The tool's `noteType` and `publish` descriptions hardcoded labels like `1=Internal Only, 2=All Autotask Users, 3=Everyone` — but Autotask picklist IDs are tenant-configurable, and in many tenants `1` actually maps to *All Autotask Users* (the opposite of "Internal Only"). The handler also silently defaulted both fields to `1` when the LLM omitted them. Notes intended to be internal were being published externally.
  - Fix: replaced the hardcoded labels with descriptions that direct the caller to `autotask_get_field_info` (entity `TicketNotes`, fields `noteType` and `publish`) — same pattern used by every other picklist field in the codebase. Made both fields `required` in the schema and added explicit handler-side guards so omission fails fast with an actionable error message instead of silently defaulting.
  - 4 new tests in `tests/create-ticket-note-picklist.test.ts` pin the schema's `required` array, the absence of the wrong baked-in labels, and the discovery-hint error messages.
  - Out of scope (same bug pattern, separate fix): `autotask_create_project_note` has identical hardcoded labels at `tool.definitions.ts:1309-1316`. Flagged but not changed here.

- **Four `search*` tools advertised filter params they silently dropped** ([#104](https://github.com/WYRE-AI/autotask-mcp/issues/104), [#105](https://github.com/WYRE-AI/autotask-mcp/issues/105)). `searchContracts`, `searchConfigurationItems`, `searchInvoices`, and `searchTasks` all published `inputSchema` properties like `companyID`, `searchTerm`, `status`, `assignedResourceID` — every property described as "Filter by …" — but the service methods read only `options.filter` and `options.pageSize`. The advertised properties were accepted, logged at debug level, then discarded. Callers got the same MATCH_ALL page-1 slice regardless of what they passed.
  - Effect: typed search tools were useless for any non-trivial query. Workaround was `autotask_raw_request`, which defeats the purpose of having schema-typed tools and isn't discoverable by MCP clients reading the catalog.
  - Fix: each method now mirrors the `searchProjects` pattern that was already in place — translates schema-shaped args into `QueryFilter[]` entries, with the `options.filter` escape hatch preserved for advanced callers. Field-name mappings per Autotask REST entity:
    - **Contracts**: `companyID`, `status`, `contractName` (for `searchTerm`)
    - **ConfigurationItems**: `companyID`, `isActive`, `productID`, `referenceTitle` (for `searchTerm`)
    - **Invoices**: `companyID`, `invoiceNumber`, `isVoided`
    - **Tasks**: `projectID`, `status`, `assignedResourceID`, `title` (for `searchTerm`)
  - `searchTasks` also dropped its advertised `page` argument — same bug class as the #101 fix to `searchCompanies`. Applied the same fetch-and-slice pattern over `http.query`'s cursor pagination.
  - 6 new tests in `tests/autotask-service.test.ts` mock `fetch` directly and assert the request body's `filter` array reflects each translated property. The "no filter args sends MATCH_ALL" test pins the no-regression case.
  - Defensive grep confirmed the contained scope: no other `search*` method on this service has the broken `Array.isArray(options.filter)`-only pattern. `getTimeEntries` has the same shape but isn't exposed via a search tool (`searchTimeEntries` is the real handler at line 2078).

- **`serverInfo.version` reported hardcoded `"1.0.0"` regardless of the running release** ([#94](https://github.com/WYRE-AI/autotask-mcp/issues/94)). Both `src/utils/config.ts` and `src/mcp/server.ts` fell back to a literal `'1.0.0'` string instead of the actual build version. Effect: every release through `v2.x.x` reported `1.0.0` in the MCP `initialize` handshake. Clients that surface `serverInfo.version` (Claude Code's `claude mcp list`, etc.) showed `1.0.0` regardless of which image was actually running, making operator triage / bug-report attribution unreliable.
  - Fix:
    - Both fallback chains now read from the bundled `package.json` (TypeScript's `resolveJsonModule` was already enabled). Priority order: `MCP_SERVER_VERSION env > packageJson.version > 'unknown'`.
    - The Dockerfile patches `package.json`'s `version` field at build time using the existing `VERSION` build arg before `npm run build`. This is necessary because branch protection silently drops `@semantic-release/git`'s push-back on this repo — `package.json` on `main` stays stale, so the release pipeline has to inject the real version at image-build time. Local builds (where `VERSION="unknown"`) skip the patch so the checked-in `package.json` version is preserved.
    - Production stage now copies `package.json` from the builder (with the patch) rather than the build context.
  - `/health` endpoint now includes a `version` field so operators can `curl` for the running build without going through the MCP handshake.

- **`searchCompanies` silently dropped the `page` parameter** ([#101](https://github.com/WYRE-AI/autotask-mcp/issues/101)). The method's `AutotaskQueryOptions` interface accepts `page`, but the implementation only forwarded `pageSize` to `http.query` — every call returned the first page regardless. `MappingService.refreshCompanyCache` looped 1..100 expecting offset pagination, hammered the same page 100×, and ended up with at most 200 companies cached after burning ~100 pagination API calls.
  - Effect: every tool call hung ~80s on first invocation (and every 30 min on TTL expiry) while the broken loop ran. On tenants with more than 200 companies, IDs past the first page fell through to single-record `getCompany(id)` direct-get. Symptom from the user side: `autotask_test_connection`, `autotask_search_companies` etc. hung on first call; only meta-tools worked.
  - Fix:
    - `searchCompanies` now honors `page` by fetching up to `page * pageSize` records via `http.query` (which already walks Autotask's cursor pagination internally) and slicing the target window. Wasteful at high page numbers, but Autotask's REST API is cursor-based — there is no native offset, and this matches what callers expect.
    - New `listAllCompanies(maxRecords = 20_000)` method for bulk pre-warm: single `http.query` call with no filtering and a large `maxRecords`, letting `http.query`'s built-in `nextPageUrl` walker do its job. Logs a warning if the cap is hit.
    - `MappingService.refreshCompanyCache` now calls `listAllCompanies()` once instead of looping. Atomic-swap-on-success semantics from the prior fix are preserved.
  - Test layer up: the previous pagination tests in `tests/mapping.test.ts` mocked `searchCompanies` directly and asserted call signatures — they passed because the mock observed the `page` argument production was dropping. New tests in `tests/autotask-service.test.ts` mock `fetch` and prove pagination behavior end-to-end through `http.query`.

- **`LAZY_LOADING` env var was dead code in `MappingService`** ([#101](https://github.com/WYRE-AI/autotask-mcp/issues/101)). The flag is parsed in `src/utils/config.ts` and passed to `AutotaskToolHandler`, where it filters the `listTools()` output to hide non-meta tools. It never reached `MappingService.initializeCache`, so the eager company/resource cache pre-warm ran on every server start regardless. There was no documented way to opt out of the 80-second startup cost.
  - Fix: `MappingService.getInstance` now accepts `{ lazyLoading }` and forwards it to the constructor. When set, `initializeCache()` returns immediately and `refreshCacheIfNeeded()` is a no-op. `getCompanyName()` and `getResourceName()` fall through to their existing per-record direct-get paths. Trade-off: one extra API call per unique ID per response, no startup hang.
  - Wired through from `tool.handler.ts` so the env var flows: `LAZY_LOADING=true` → `AutotaskMcpServer` → `AutotaskToolHandler` → `MappingService`.

- **`autotask_get_ticket_attachment` silently dropped the `includeData` flag** — the tool advertised an `includeData` parameter and the service method accepted it, but the implementation always called the child endpoint `GET /Tickets/{id}/Attachments/{aid}` which **never** populates the `data` field. Callers asking for the binary got back metadata with `data: undefined` 100% of the time, which surfaced in the community as "issues pulling attachments consistently."
  - Root cause: two distinct Autotask endpoints. The child endpoint (`/Tickets/{id}/Attachments/{aid}`) returns metadata only; the top-level entity endpoint (`/TicketAttachments/{id}`) returns metadata **plus** the base64 binary in `data`. The service was hardcoded to the former regardless of `includeData`.
  - Fix: `getTicketAttachment` now routes to `/TicketAttachments/{id}` when `includeData=true`, with three safety nets: (1) the returned attachment's `ticketID` is verified to match the requested `ticketId` (returns null on mismatch — defense against cross-ticket reads if a caller passes a wrong parent), (2) oversized binaries are stripped before return with a `dataOmittedReason` field explaining why (default cap 1,000,000 base64 bytes ≈ 750 KB raw, configurable per call via `maxInlineBase64Bytes`), and (3) the metadata-only path still uses the cheaper child endpoint when `includeData` is false/omitted.
  - Why the size cap: Autotask attachments can be up to 3 MB raw (~4 MB base64). MCP client tool-result limits are typically ~1 MB. Without the cap, large attachments would arrive truncated/garbled at the client even with the correct endpoint, reproducing the "didn't work" outcome through a different failure mode.
  - Test coverage: 5 new endpoint-routing tests in `tests/autotask-service.test.ts` covering metadata-only path, data-returning path, size guard, cross-ticket isolation, and explicit size override.

- **`MappingService` company cache was silently truncated to 25 entries** — `refreshCompanyCache()` called `searchCompanies({})` assuming "no pageSize = fetch all pages", but the underlying `searchCompanies` defaults to `pageSize: 25, page: 1` and returns only the first page. The cache was then logged as `"COMPLETE dataset"`, which was incorrect.
  - Effect: for any company whose ID wasn't on the first page (~everything past ID ~198 in a typical tenant), `getCompanyName()` fell through to a single-record `getCompany(id)` direct-lookup. When the Autotask REST direct-get returned a stale or renamed name (observed for at least one merged/renamed company in the wild), that wrong name was written into the cache and served to every downstream consumer — `autotask_search_tickets`, `autotask_search_projects`, notes, time entries, etc. — for a 30-minute cache window. Surface: the `company` field on enriched responses displayed the wrong tenant name, which looks like cross-tenant data leakage even though the underlying IDs and ownership were correct.
  - Fix: `refreshCompanyCache()` now actually paginates — loops `searchCompanies({page, pageSize: 200})` until a short page is returned, building a fresh `Map` and atomic-swapping it into the cache only after full success (partial failures keep the prior cache rather than replacing it with a shorter one). Safety cap of 100 pages (20k companies) logs a warning rather than running forever.
  - Hardening: `getCompanyName()` still falls back to single-record `getCompany(id)` for companies added between refresh windows, but the fallback result is no longer written to the cache. This prevents a stale/wrong direct-get from poisoning the cache and being served to every subsequent caller.
  - Added `tests/mapping.test.ts` coverage: multi-page pagination, early-stop on short page, and fallback-does-not-poison-cache.

# [2.18.0](https://github.com/WYRE-AI/autotask-mcp/compare/v2.17.2...v2.18.0) (2026-04-08)


### Features

* **attachments:** add autotask_create_ticket_attachment tool ([#55](https://github.com/WYRE-AI/autotask-mcp/issues/55)) ([#62](https://github.com/WYRE-AI/autotask-mcp/issues/62)) ([8ff325e](https://github.com/WYRE-AI/autotask-mcp/commit/8ff325e1f11d24097aab0f1a5c7a5968bc4d409d))
* **billing:** add invoice details tool and billing item filters ([#55](https://github.com/WYRE-AI/autotask-mcp/issues/55)) ([#61](https://github.com/WYRE-AI/autotask-mcp/issues/61)) ([cc9354f](https://github.com/WYRE-AI/autotask-mcp/commit/cc9354f9703e23c9dde3eaed3dee0e9f065e3a88))
* **checklist:** add ticket checklist items CRUD tools ([#55](https://github.com/WYRE-AI/autotask-mcp/issues/55)) ([#59](https://github.com/WYRE-AI/autotask-mcp/issues/59)) ([78e0f78](https://github.com/WYRE-AI/autotask-mcp/commit/78e0f7805e36ce9c69e0ecd3b6c7326e95d51615)), closes [#33](https://github.com/WYRE-AI/autotask-mcp/issues/33) [#32](https://github.com/WYRE-AI/autotask-mcp/issues/32)
* **config:** auto-detect Autotask API zone from username ([#55](https://github.com/WYRE-AI/autotask-mcp/issues/55)) ([#60](https://github.com/WYRE-AI/autotask-mcp/issues/60)) ([01a3bae](https://github.com/WYRE-AI/autotask-mcp/commit/01a3bae888c6cb3cb45d91afb50e83b2f0eed6c1))
* **projects:** add autotask_update_project tool ([#55](https://github.com/WYRE-AI/autotask-mcp/issues/55)) ([#57](https://github.com/WYRE-AI/autotask-mcp/issues/57)) ([1efeead](https://github.com/WYRE-AI/autotask-mcp/commit/1efeead572b60b1513bd7c773ca684eb774e36c0))
* **tickets:** expand create/update_ticket field coverage ([#55](https://github.com/WYRE-AI/autotask-mcp/issues/55)) ([#58](https://github.com/WYRE-AI/autotask-mcp/issues/58)) ([16614ff](https://github.com/WYRE-AI/autotask-mcp/commit/16614ff2209e5b82d57fbc83bbfbef0cc8e24080))

## [Unreleased]

### Added

- **tickets:** expanded field coverage on `autotask_create_ticket` and `autotask_update_ticket`. Both tools now accept `ticketCategory`, `ticketType`, `issueType`, `subIssueType`, `source`, `billingCodeID`, `queueID`, `serviceLevelAgreementID`, `estimatedHours`, `projectID`, `ticketAdditionalContacts`, `resolution`, and `userDefinedFields` (REST-native `{name, value}[]` shape). `autotask_update_ticket` is now exposed as a first-class tool. (#55)

## [2.7.3](https://github.com/WYRE-AI/autotask-mcp/compare/v2.7.2...v2.7.3) (2026-02-23)


### Bug Fixes

* rename duplicate step id 'version' to 'release-version' in docker job ([5e093cb](https://github.com/WYRE-AI/autotask-mcp/commit/5e093cb019b5fdc457b91c67efb807ce00207cd2))

## [2.7.2](https://github.com/WYRE-AI/autotask-mcp/compare/v2.7.1...v2.7.2) (2026-02-17)


### Bug Fixes

* **docker:** drop arm64 platform to fix QEMU build failures ([038f21c](https://github.com/WYRE-AI/autotask-mcp/commit/038f21cfc547e3c915db6bb13f3324702f53b44b))

## [2.7.1](https://github.com/WYRE-AI/autotask-mcp/compare/v2.7.0...v2.7.1) (2026-02-15)


### Bug Fixes

* use stateless per-request server pattern for HTTP transport ([e8c6326](https://github.com/WYRE-AI/autotask-mcp/commit/e8c6326e3bc26aa6eba773b298ae4a72336b8ba5))

# [2.7.0](https://github.com/WYRE-AI/autotask-mcp/compare/v2.6.0...v2.7.0) (2026-02-13)


### Features

* add DigitalOcean and Cloudflare deploy infrastructure and badges ([b68bad5](https://github.com/WYRE-AI/autotask-mcp/commit/b68bad5b7406ea17a0de4fe16ce65d75f7cb14d0))

# [2.6.0](https://github.com/WYRE-AI/autotask-mcp/compare/v2.5.3...v2.6.0) (2026-02-10)


### Bug Fixes

* **security:** address code scanning vulnerabilities ([9fba187](https://github.com/WYRE-AI/autotask-mcp/commit/9fba1879186a4c4c31482776a9a26152e163d7fe))
* use autotask-node v2.1.0 parent-child URL pattern for note/time entry creates ([6397094](https://github.com/WYRE-AI/autotask-mcp/commit/6397094fad52f2afef72f0f92d4e523af65b1f1a))
* use correct parent-child URL patterns for child entity creation ([#24](https://github.com/WYRE-AI/autotask-mcp/issues/24)) ([47f2a75](https://github.com/WYRE-AI/autotask-mcp/commit/47f2a75b16de3af6b0f7581079f22fde575fe9d9))


### Features

* Add gateway mode for hosted MCP deployments ([14d5682](https://github.com/WYRE-AI/autotask-mcp/commit/14d568223c9269de2d5e3e2eba5056351ca3e82d))
* **billing:** Add BillingItems and BillingItemApprovalLevels support ([4c88034](https://github.com/WYRE-AI/autotask-mcp/commit/4c880348d7a930b5277a810b89a3c54cddedb509)), closes [#21](https://github.com/WYRE-AI/autotask-mcp/issues/21)
* **time-entries:** add approvalStatus filter for un-posted entries ([d27f0ab](https://github.com/WYRE-AI/autotask-mcp/commit/d27f0ab1fe8ba169069e3fb7de7010ead4b26636)), closes [#21](https://github.com/WYRE-AI/autotask-mcp/issues/21)

## [Unreleased] - Wyre Technology Fork

### Added

* **Gateway Mode**: Support for hosted MCP Gateway deployments with header-based credential injection
  - New `AUTH_MODE` environment variable (`env` or `gateway`)
  - Per-request credential extraction from `X-API-Key`, `X-API-Secret`, `X-Integration-Code` headers
  - Health endpoint now reports `authMode` in gateway mode
* **Migration Guide**: Documentation for migrating from local to hosted deployment (`docs/MIGRATION_GUIDE.md`)

### Changed

* Docker image registry changed to `ghcr.io/wyre-ai/autotask-mcp`
* GitHub repository moved to `WYRE-AI/autotask-mcp`
* Container labels updated for Wyre Technology branding

---

## [2.7.2](https://github.com/asachs01/autotask-mcp/compare/v2.7.1...v2.7.2) (2026-02-10)


### Bug Fixes

* use autotask-node v2.1.0 parent-child URL pattern for note/time entry creates ([6397094](https://github.com/asachs01/autotask-mcp/commit/6397094fad52f2afef72f0f92d4e523af65b1f1a))

## [2.7.1](https://github.com/asachs01/autotask-mcp/compare/v2.7.0...v2.7.1) (2026-02-10)


### Bug Fixes

* use correct parent-child URL patterns for child entity creation ([#24](https://github.com/asachs01/autotask-mcp/issues/24)) ([47f2a75](https://github.com/asachs01/autotask-mcp/commit/47f2a75b16de3af6b0f7581079f22fde575fe9d9))

# [2.7.0](https://github.com/asachs01/autotask-mcp/compare/v2.6.1...v2.7.0) (2026-02-06)


### Features

* **time-entries:** add approvalStatus filter for un-posted entries ([d27f0ab](https://github.com/asachs01/autotask-mcp/commit/d27f0ab1fe8ba169069e3fb7de7010ead4b26636)), closes [#21](https://github.com/asachs01/autotask-mcp/issues/21)

## [2.6.1](https://github.com/asachs01/autotask-mcp/compare/v2.6.0...v2.6.1) (2026-02-05)


### Bug Fixes

* **security:** address code scanning vulnerabilities ([9fba187](https://github.com/asachs01/autotask-mcp/commit/9fba1879186a4c4c31482776a9a26152e163d7fe))

# [2.6.0](https://github.com/asachs01/autotask-mcp/compare/v2.5.3...v2.6.0) (2026-02-05)


### Features

* **billing:** Add BillingItems and BillingItemApprovalLevels support ([4c88034](https://github.com/asachs01/autotask-mcp/commit/4c880348d7a930b5277a810b89a3c54cddedb509)), closes [#21](https://github.com/asachs01/autotask-mcp/issues/21)

## [Unreleased]

### Features

* **time-entries:** Add `approvalStatus` filter to find un-posted time entries ([#21](https://github.com/asachs01/autotask-mcp/issues/21))
  - Use `approvalStatus: "unapproved"` to find labor items not yet posted
  - Use `approvalStatus: "approved"` to find already-posted entries
  - Also added `billable` filter for billable/non-billable filtering
  - Added `billingApprovalDateTime`, `billingApprovalLevelMostRecent`, `billingApprovalResourceID` to TimeEntry interface

### Security

* **deps:** Add npm override for @isaacs/brace-expansion@^5.0.1 to fix CVE-2026-25547
* **docker:** Add explicit npm update in Dockerfile to fix base image CVEs (CVE-2026-24842, CVE-2026-0775, CVE-2026-23950, CVE-2026-23745, CVE-2025-64756)

## [2.5.3](https://github.com/asachs01/autotask-mcp/compare/v2.5.2...v2.5.3) (2026-01-27)


### Security

* **deps:** Update @modelcontextprotocol/sdk to 1.25.3 for CVE-2026-0621 (ReDoS) and CVE-2025-66414 (DNS rebinding)
* **deps:** Add npm override for tar@^7.0.0 to fix CVE-2026-23950 and CVE-2026-23745 (arbitrary file overwrite)
* **deps:** Add npm override for lodash@^4.17.23 to fix CVE-2025-13465 (prototype pollution)
* **deps:** Add npm override for brace-expansion@^2.0.1 to fix CVE-2025-5889 (ReDoS)
* **deps:** Add npm override for diff@^7.0.0 to fix CVE-2026-24001 (jsdiff vulnerability)
* **docker:** Update base image from node:20-alpine to node:22-alpine for CVE-2025-64756 (glob) and CVE-2024-21538 (cross-spawn)

## [2.5.2](https://github.com/asachs01/autotask-mcp/compare/v2.5.1...v2.5.2) (2026-01-24)


### Bug Fixes

* **docs:** Use npx for Claude Code instructions instead of bundle extraction ([e5c7a01](https://github.com/asachs01/autotask-mcp/commit/e5c7a01937ba323ce2463c2ce3c9e9c6eae65bd3))

## [2.5.1](https://github.com/asachs01/autotask-mcp/compare/v2.5.0...v2.5.1) (2026-01-24)


### Bug Fixes

* **docs:** Add base path prefix to content links for GitHub Pages ([be4b661](https://github.com/asachs01/autotask-mcp/commit/be4b66172c2f000e09a8d887b051d4bd2bb8ad05))

# [2.5.0](https://github.com/asachs01/autotask-mcp/compare/v2.4.0...v2.5.0) (2026-01-24)


### Features

* **docs:** Add Astro Starlight documentation site with prompt examples and GitHub Pages deployment ([71a5a88](https://github.com/asachs01/autotask-mcp/commit/71a5a88))


### Code Refactoring

* Simplify codebase with dispatch table, schema extraction, and DRY patterns ([c1eff86](https://github.com/asachs01/autotask-mcp/commit/c1eff86))
  - Extract 39 tool schemas to declarative tool.definitions.ts
  - Replace 300-line switch with dispatch table Map
  - Merge enhanced handler into base handler (single class)
  - Generic note methods (9 methods → 3 generic + 9 thin wrappers)
  - Simplify MappingService singleton to cached-promise pattern
  - Delete unused wrapper.ts and dead code
  - tool.handler.ts reduced from 1,616 → 445 lines (72%)

# [2.4.0](https://github.com/asachs01/autotask-mcp/compare/v2.3.4...v2.4.0) (2026-01-24)


### Features

* **search:** Add compact response format, smart defaults, and pagination ([00aa4b9](https://github.com/asachs01/autotask-mcp/commit/00aa4b91e7329e833c60545d9d5e081f5a8f374c))

## [2.3.4](https://github.com/asachs01/autotask-mcp/compare/v2.3.3...v2.3.4) (2026-01-24)


### Bug Fixes

* **test:** Run all MCPB tests in single server session to avoid rate limits ([7b425cf](https://github.com/asachs01/autotask-mcp/commit/7b425cfbbba7a0ceeb0d6681dc84fb4a22ea421a))

## [2.3.3](https://github.com/asachs01/autotask-mcp/compare/v2.3.2...v2.3.3) (2026-01-24)


### Bug Fixes

* **mcpb:** Fix bundle runtime errors and add automated test harness ([c3beb22](https://github.com/asachs01/autotask-mcp/commit/c3beb221bdacf949aa543d846188ab1fb85639d2))

## [2.3.2](https://github.com/asachs01/autotask-mcp/compare/v2.3.1...v2.3.2) (2026-01-23)


### Bug Fixes

* **mcpb:** Add bundle signing, size reduction, and Claude Desktop compatibility ([89a4711](https://github.com/asachs01/autotask-mcp/commit/89a471172a7486f56aadffaa8881a7ff96c87930))

## [2.3.1](https://github.com/asachs01/autotask-mcp/compare/v2.3.0...v2.3.1) (2026-01-23)


### Bug Fixes

* **docker:** Fix build and runtime failures in Dockerfile ([c6e37e2](https://github.com/asachs01/autotask-mcp/commit/c6e37e266c1eccf531247bd6110bfc7e06f75819))

# [2.3.0](https://github.com/asachs01/autotask-mcp/compare/v2.2.13...v2.3.0) (2026-01-23)


### Features

* Add picklist discovery tools and elicitation support ([93c68f2](https://github.com/asachs01/autotask-mcp/commit/93c68f20acf31c0a8cc661689f820bf7e3518393))

## [2.2.13](https://github.com/asachs01/autotask-mcp/compare/v2.2.12...v2.2.13) (2026-01-23)


### Bug Fixes

* **deps:** Update package-lock.json with correct autotask-node v2.0.6 hash ([7c0ff90](https://github.com/asachs01/autotask-mcp/commit/7c0ff90eb5623734c9f09643cccd46582d8c9568))

## [2.2.12](https://github.com/asachs01/autotask-mcp/compare/v2.2.11...v2.2.12) (2026-01-23)


### Bug Fixes

* **deps:** Update autotask-node to v2.0.6 ([1a2e08e](https://github.com/asachs01/autotask-mcp/commit/1a2e08e3f9d808b0e424ea4c8bcc46a07727d784))

## [2.2.11](https://github.com/asachs01/autotask-mcp/compare/v2.2.10...v2.2.11) (2026-01-23)


### Bug Fixes

* upgrade autotask-node to v2.0.4 (graceful logger) ([213db40](https://github.com/asachs01/autotask-mcp/commit/213db40377852ab3dfe6971daf57cbf9f71f5e02))
* upgrade autotask-node to v2.0.5 (stderr-only logging) ([a01588b](https://github.com/asachs01/autotask-mcp/commit/a01588b1144bcb2adfae44c102dd7879225000c3))

## [2.2.10](https://github.com/asachs01/autotask-mcp/compare/v2.2.9...v2.2.10) (2026-01-23)


### Bug Fixes

* **ci:** add GITHUB_TOKEN to version detection step ([99e2b29](https://github.com/asachs01/autotask-mcp/commit/99e2b29c772e1fd80995888126b849629d8cb088))

## [2.2.9](https://github.com/asachs01/autotask-mcp/compare/v2.2.8...v2.2.9) (2026-01-23)


### Bug Fixes

* resolve .env relative to script location as fallback ([367eb0d](https://github.com/asachs01/autotask-mcp/commit/367eb0d9a4bbcf0ec2b73e95ab96737145f586ac))

## [2.2.8](https://github.com/asachs01/autotask-mcp/compare/v2.2.7...v2.2.8) (2026-01-23)


### Bug Fixes

* load .env file at startup for credential configuration ([192c52c](https://github.com/asachs01/autotask-mcp/commit/192c52c5b324ee485c07c73367f7d80da236f73d))

## [2.2.7](https://github.com/asachs01/autotask-mcp/compare/v2.2.6...v2.2.7) (2026-01-23)


### Bug Fixes

* don't crash on missing credentials, return tool-level errors instead ([cd9294c](https://github.com/asachs01/autotask-mcp/commit/cd9294c900350eab5f91ce6152121e5571abb88c))

## [2.2.6](https://github.com/asachs01/autotask-mcp/compare/v2.2.5...v2.2.6) (2026-01-23)


### Bug Fixes

* **ci:** pack MCPB bundle after semantic-release version bump ([53c952e](https://github.com/asachs01/autotask-mcp/commit/53c952ea61c6b3f16b5f4405d5b9143e214d4b53))

## [2.2.5](https://github.com/asachs01/autotask-mcp/compare/v2.2.4...v2.2.5) (2026-01-23)


### Bug Fixes

* sync manifest.json version from package.json at pack time ([c7a9724](https://github.com/asachs01/autotask-mcp/commit/c7a97241777c47f28bfcaf3cb4a4f6392d68d3b3))

## [2.2.4](https://github.com/asachs01/autotask-mcp/compare/v2.2.3...v2.2.4) (2026-01-23)


### Bug Fixes

* upgrade autotask-node to v2.0.3 (removes dotenv dependency) ([1a5727b](https://github.com/asachs01/autotask-mcp/commit/1a5727b709a84a3741adf15b51f26502d9a4c5c7))

## [2.2.3](https://github.com/asachs01/autotask-mcp/compare/v2.2.2...v2.2.3) (2026-01-23)


### Bug Fixes

* prevent stdout pollution from autotask-node's dotenv.config() ([abc61fd](https://github.com/asachs01/autotask-mcp/commit/abc61fdcd46f3891fe4501d226986163fe0dec95))

## [2.2.2](https://github.com/asachs01/autotask-mcp/compare/v2.2.1...v2.2.2) (2026-01-23)


### Bug Fixes

* prevent dotenv stdout pollution in MCP stdio transport ([8818749](https://github.com/asachs01/autotask-mcp/commit/8818749b2ec6979eddca0d45f7dd13a3c7c60756))

## [2.2.1](https://github.com/asachs01/autotask-mcp/compare/v2.2.0...v2.2.1) (2026-01-23)


### Bug Fixes

* **ci:** replace dist file uploads with MCPB bundle in releases ([280127f](https://github.com/asachs01/autotask-mcp/commit/280127f8f4541549b7f44fc68c0cd67807a91c5b))

# [2.2.0](https://github.com/asachs01/autotask-mcp/compare/v2.1.0...v2.2.0) (2026-01-23)


### Features

* add MCPB (MCP Bundle) packaging for desktop distribution ([e7601b1](https://github.com/asachs01/autotask-mcp/commit/e7601b1d158c261a6607530f59267dff99b06ba8))

# [2.1.0](https://github.com/asachs01/autotask-mcp/compare/v2.0.3...v2.1.0) (2026-01-23)


### Features

* add HTTP Streamable transport for remote MCP access ([2d31853](https://github.com/asachs01/autotask-mcp/commit/2d3185348cb4387c5726892bb15d9c432279afa3)), closes [#7](https://github.com/asachs01/autotask-mcp/issues/7)

## [2.0.3](https://github.com/asachs01/autotask-mcp/compare/v2.0.2...v2.0.3) (2026-01-23)


### Bug Fixes

* add CLI bin entry and enforce test failures in CI ([10ce1c7](https://github.com/asachs01/autotask-mcp/commit/10ce1c71324f5b301a6b41e151f187f377cd6793)), closes [#4](https://github.com/asachs01/autotask-mcp/issues/4) [#4](https://github.com/asachs01/autotask-mcp/issues/4)

## [2.0.2](https://github.com/asachs01/autotask-mcp/compare/v2.0.1...v2.0.2) (2026-01-23)


### Bug Fixes

* **tests:** Resolve ESM compatibility and rewrite mapping tests ([a294a7c](https://github.com/asachs01/autotask-mcp/commit/a294a7c390a5ae56b70c269f5f6aaf0c3ff224e5))

## [2.0.1](https://github.com/asachs01/autotask-mcp/compare/v2.0.0...v2.0.1) (2026-01-21)


### Bug Fixes

* **ci:** Add proper permissions for release and security scan jobs ([d60e138](https://github.com/asachs01/autotask-mcp/commit/d60e138684c214dcab6196cffe977fb581bc20eb))
* **ci:** Disable npm publishing in semantic-release ([ae11880](https://github.com/asachs01/autotask-mcp/commit/ae118800add292aaf5aa626aef29cc61e9d8cff9))
* **ci:** Replace local file dependency with git dependency for autotask-node ([828bf1a](https://github.com/asachs01/autotask-mcp/commit/828bf1abb4872ecc40c0b64ea080c6126ecee2ed)), closes [asachs01/autotask-node#v2](https://github.com/asachs01/autotask-node/issues/v2)

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **License**: Changed from MIT to Apache 2.0

### Added
- **CLA**: Added Contributor License Agreement for contributors

## [2.0.0] - 2026-01-21

### Breaking Changes
- **Tool Namespacing**: All 35 MCP tools now use `autotask_` prefix to prevent naming collisions when multiple MCP servers are connected
  - `search_companies` → `autotask_search_companies`
  - `create_ticket` → `autotask_create_ticket`
  - `test_connection` → `autotask_test_connection`
  - All other tools follow the same pattern: `autotask_<original_name>`
- **Migration Required**: Update all tool calls in your MCP client configuration to use the new namespaced names

### Changed
- All tool definitions in `tool.handler.ts` updated with `autotask_` prefix
- Documentation updated to reflect new tool names

## [1.0.2] - 2026-01-21

### Fixed
- **Issue #9: Inaccurate Endpoints, Excessive Calls**: Upgraded to `autotask-node` v2.0.2 which fixes the critical `maxRecords` casing bug. The Autotask REST API is case-sensitive and was silently ignoring `MaxRecords` (uppercase M), causing all records to be returned instead of paginated results.
- **Issue #8: Claude Desktop and Docker unable to return results**: Added `searchTerm` → filter transformation for Companies, Contacts, and Resources
  - Company searches now filter on `companyName` field instead of fetching all companies
  - Contact searches now filter across `firstName`, `lastName`, and `emailAddress` fields
  - Resource searches now filter across `email`, `firstName`, and `lastName` fields
  - When searching with `searchTerm`, limits pagination to 100 results for efficiency
- **Issue #3: Autotask MCP out of sync with REST schema**: Fixed by upgrading to `autotask-node` v2.0.2 which corrects:
  - `MaxRecords` → `maxRecords` (lowercase m) across all 214 entity files
  - Proper POST `/query` endpoint usage for all list operations

### Changed
- **Dependency Upgrade**: Updated `autotask-node` to v2.0.2 with critical pagination fix
- **Search Efficiency**: When `searchTerm` is provided, searches return filtered results directly from API instead of paginating through all records

### Fixed (Previous)
- **🚨 CRITICAL DATA ACCURACY FIX**: Implemented pagination-by-default to eliminate massive ticket undercounts
  - **Root Cause**: Default page size was limited to 25-50 tickets, causing severe data accuracy issues
  - **Solution**: All search tools now paginate through ALL results by default for complete datasets
  - **Impact**: Fixes undercounting from 26 tickets to actual counts (e.g., 97+ tickets)
  - **User Control**: Only specify `pageSize` parameter when you actually want to limit results
- **CRITICAL: Massive Ticket Undercount**: Fixed automatic company filter that was severely limiting ticket search results (was showing only ~10 tickets instead of 97+)
- **Critical Unassigned Ticket Search Issue**: Fixed inability to search for unassigned tickets that was causing discrepancies between UI and API results
- **Parameter Mapping Issue**: Fixed `companyID` to `companyId` parameter mapping in `search_tickets` tool handler
- Enhanced ticket filtering logic to properly handle all filter parameters including assignment status

### Changed
- **Default Behavior**: `search_tickets` and all search tools now return complete datasets via automatic pagination
- **Performance**: Increased page size to 500 tickets per API request for efficiency while paginating
- **Safety**: Added pagination safety limit of 100 pages (50,000 tickets) to prevent infinite loops
- **Tool Descriptions**: Updated all search tool descriptions to clarify pagination-by-default behavior
- **Status Filtering**: Improved open ticket definition (status < 5) for accurate filtering

### Added
- **Data Accuracy Guarantee**: All search operations now provide complete, paginated results by default
- **Enhanced ID-to-Name Mapping**: Comprehensive mapping service with intelligent caching
  - New tools: `get_company_name`, `get_resource_name`, `get_mapping_cache_stats`, `clear_mapping_cache`, `preload_mapping_cache`
  - Automatic enhancement of search results with `_enhanced` field containing resolved names
  - 30-minute cache expiry with graceful fallback for missing data
- **Pagination Testing**: Added test scripts to verify complete data retrieval (`npm run test:pagination`)
- **Unassigned Ticket Support**: Added `unassigned` boolean parameter to `search_tickets` tool to search for tickets without assigned resources
- **Enhanced Tool Handler**: `EnhancedAutotaskToolHandler` with automatic ID-to-name resolution

### Fixed (Additional)
- **CRITICAL: Incomplete Company/Resource Mapping**: Fixed mapping cache that was limited to 500 records, causing "Customer 624" style names instead of proper company names
- **All Search Methods Now Complete**: Applied pagination-by-default to `searchCompanies`, `searchContacts`, and `searchResources` to ensure mapping cache includes ALL entities
- **Graceful Mapping Fallback**: Enhanced mapping service to not throw errors on cache failures, allowing direct API lookups as fallback

## [1.1.1] - 2025-06-10

### Fixed
- **Critical**: Resolved "result exceeds maximum length" errors in ticket searches by implementing aggressive data optimization
- Limited ticket search results to maximum 3 tickets per query to stay under 1MB MCP response limit
- Reduced ticket data from 76 fields (~2KB per ticket) to 18 essential fields (~685 characters per ticket)
- Added service-level result limiting as safety measure since Autotask API may ignore pageSize parameter
- Improved null handling in ticket data optimization to prevent runtime errors

### Changed
- Updated `search_tickets` tool description to clarify field limitations and recommend `get_ticket_details` for full data
- Reduced maximum pageSize for ticket searches from 100 to 3 due to API response size constraints
- Enhanced ticket data truncation with clear indicators to use `get_ticket_details` for full content

### Added
- N/A

### Fixed
- N/A

## [1.1.0] - 2024-12-10

### Added
**Phase 1: High-Priority Entity Support**
- **Notes Management**: Support for ticket, project, and company notes
  - New tools: `get_ticket_note`, `search_ticket_notes`, `create_ticket_note`
  - New tools: `get_project_note`, `search_project_notes`, `create_project_note`
  - New tools: `get_company_note`, `search_company_notes`, `create_company_note`
- **Attachments Management**: Support for ticket attachments
  - New tools: `get_ticket_attachment`, `search_ticket_attachments`
- **Expense Management**: Support for expense reports
  - New tools: `get_expense_report`, `search_expense_reports`, `create_expense_report`
- **Quotes Management**: Support for sales quotes
  - New tools: `get_quote`, `search_quotes`, `create_quote`
- **Extended Type Definitions**: New interfaces for all supported entities
  - `AutotaskNote`, `AutotaskTicketNote`, `AutotaskProjectNote`, `AutotaskCompanyNote`
  - `AutotaskAttachment`, `AutotaskTicketAttachment`
  - `AutotaskExpenseReport`, `AutotaskExpenseItem`
  - `AutotaskQuote`, `AutotaskBillingCode`, `AutotaskDepartment`
  - Extended query options with `AutotaskQueryOptionsExtended`
- **Comprehensive Testing**: Full test coverage for all new entity methods

### Enhanced
- **Tool Count**: Expanded from 18 to 27 total MCP tools
- **Entity Support**: Now supports 10+ Autotask entities with comprehensive CRUD operations
- **Error Handling**: Improved error messages for unsupported operations
- **API Coverage**: Enhanced coverage of autotask-node library capabilities

### Notes
- Expense items, billing codes, and departments marked as not directly supported in current autotask-node version
- All new tools follow existing pagination and optimization patterns
- Backward compatibility maintained with all existing functionality

## [1.0.4] - 2025-01-09

### Added
- **Data Optimization for Large Responses**: Implemented comprehensive data optimization to prevent "result exceeds maximum length" errors
  - Added field filtering for ticket searches to return only essential fields
  - Implemented automatic text truncation for large description fields (tickets: 500 chars, tasks: 400 chars)
  - Added pagination limits with sensible defaults (tickets/projects/tasks: 25 default, 100 max; companies/contacts: 50 default, 200 max)
  - Created `get_ticket_details` tool for retrieving full ticket data when needed
  - Added data optimization for projects and tasks with similar field filtering

### Changed
- **Ticket Search Optimization**: `search_tickets` now returns optimized data by default
  - Essential fields only: id, ticketNumber, title, description (truncated), status, priority, etc.
  - Removed large arrays like userDefinedFields
  - Truncated resolution and description fields to prevent oversized responses
- **Project and Task Search Optimization**: Applied similar optimization strategies
  - Field filtering for essential data only
  - Description truncation with "... [truncated]" indicators
  - Reduced pagination limits for better performance
- **Tool Descriptions**: Updated tool descriptions to clarify optimization behavior
- **Pagination Limits**: Reduced maximum page sizes across all entity searches for better performance

### Fixed
- **TypeScript Compilation**: Fixed type compatibility issues with optimization functions
- **Response Size Management**: Eliminated "result exceeds maximum length" errors for ticket searches

### Technical Details
- Added `optimizeTicketData()`, `optimizeProjectData()`, and `optimizeTaskData()` methods
- Implemented field filtering using `includeFields` parameter where supported
- Enhanced error handling and logging for optimization processes

## [1.0.3] - 2025-06-09

### Added
- **Major Entity Expansion**: Added support for 8 additional Autotask entities:
  - **Projects**: Search, create, and update project records
  - **Resources**: Search for users/employees in Autotask
  - **Configuration Items**: Search for managed assets and devices
  - **Contracts**: Search for service contracts (read-only)
  - **Invoices**: Search for billing invoices (read-only)
  - **Tasks**: Search, create, and update project tasks
- **Enhanced Tool Coverage**: Expanded from 9 to 17 available MCP tools
- **Comprehensive Type Definitions**: Added TypeScript interfaces for all new entities
- **Status Enums**: Added helpful enums for project, task, opportunity, and contract statuses

### Improved
- **Better Error Handling**: Enhanced type casting for compatibility with autotask-node library
- **Code Organization**: Structured service methods by entity type for better maintainability

## [1.0.2] - 2025-06-09

### Fixed
- **Critical MCP Protocol Fix**: Enhanced stdout wrapper to completely filter all non-JSON-RPC output, eliminating "invalid union" errors in Claude Desktop
- **Critical Authentication Fix**: Removed extra quotes from AUTOTASK_SECRET in .env file that were causing 401 Unauthorized errors
- **Environment Variable Loading**: Updated docker-compose.yml to explicitly use `env_file` directive for proper environment variable handling
- **Lazy Initialization**: Implemented lazy initialization of Autotask client to prevent MCP timeout issues during server startup
- **Container Restart Issues**: Fixed Docker container to start quickly without blocking on Autotask API connection
- **Winston Logger Output**: Fixed Winston logs leaking to stdout by implementing comprehensive stdout interception

### Improved
- **MCP Compliance**: Now fully compliant with JSON-RPC protocol - only valid MCP messages on stdout
- **Error Diagnostics**: Enhanced credential validation and error reporting
- **Development Experience**: Faster development iteration with immediate container startup

## [1.0.1] - 2024-12-09

### Fixed
- **Stdout Interference**: Added TypeScript wrapper script to redirect all non-MCP stdout output to stderr
- **Logger Output**: Fixed logging to use stderr instead of stdout for Claude Desktop compatibility  
- **Third-party Library Output**: Prevented autotask-node library output from interfering with MCP JSON-RPC protocol
- **Build Process**: Fixed wrapper compilation by converting to TypeScript (.ts) for proper build inclusion
- **Docker Image Tag**: Updated documentation to use correct Docker image tag
- **MCP Protocol**: Resolved JSON-RPC parsing errors when connecting to Claude Desktop

### Documentation
- Enhanced Quick Start guide with system-specific configuration examples
- Added troubleshooting section for common Claude Desktop connection issues

## [1.0.0] - 2024-12-09

### Added
- Initial project setup and architecture
- MCP server implementation with full protocol compliance
- Autotask service layer with comprehensive API coverage
- Docker and docker-compose configuration for easy deployment
- Comprehensive test suite with 80%+ coverage requirement
- Structured logging with configurable levels and formats
- TypeScript types for all Autotask entities and MCP protocol
- Complete CI/CD ready setup

### Changed
- N/A (initial release)

### Deprecated
- N/A (initial release)

### Removed
- N/A (initial release)

### Fixed
- N/A (initial release)

### Security
- Implemented secure credential handling through environment variables
- Added non-root user in Docker container for security
- Configured proper resource limits for container deployment

## [1.0.0] - 2024-12-09

### Added
- **🔌 MCP Protocol Compliance**: Full Model Context Protocol implementation
- **🛠️ Autotask Integration**: Complete integration with Kaseya Autotask PSA via autotask-node
- **📚 Resource Access**: Read-only access to companies, contacts, tickets, and time entries
- **🔧 Tool Operations**: CRUD operations for core Autotask entities
- **🔍 Advanced Search**: Powerful search capabilities with filters
- **🐳 Container Support**: Docker and docker-compose configuration
- **📊 Logging System**: Winston-based structured logging
- **🧪 Test Framework**: Jest-based testing with coverage requirements
- **📝 Documentation**: Comprehensive README and API documentation
- **⚙️ Configuration**: Environment-based configuration management

### Core Features
- **Autotask Entities**: Companies, Contacts, Tickets, Time Entries
- **MCP Resources**: Structured read access to Autotask data
- **MCP Tools**: Interactive operations for data manipulation
- **Authentication**: Secure API credential management
- **Error Handling**: Comprehensive error handling with proper MCP error codes
- **Type Safety**: Full TypeScript implementation

### Development Features
- **Hot Reload**: Development server with hot reload capability
- **Testing**: Unit, integration, and API tests
- **Linting**: ESLint configuration with TypeScript support
- **Building**: TypeScript compilation pipeline
- **Docker**: Multi-stage Dockerfile for optimized containers

### Security
- Non-root container execution
- Environment variable credential management
- Input validation and sanitization
- Resource limits and health checks

---

## Release Process

### Version Numbering
This project follows [Semantic Versioning](https://semver.org/):
- **MAJOR**: Incompatible API changes
- **MINOR**: New functionality in a backwards compatible manner
- **PATCH**: Backwards compatible bug fixes

### Release Notes Format
Each release includes:
- **NEW FEATURES**: Major new functionality
- **IMPROVEMENTS**: Enhancements to existing features
- **FIXES**: Bug fixes and stability improvements
- **BREAKING CHANGES**: Any breaking changes and migration guides

### Upcoming Features (Roadmap)
- HTTP transport option for MCP
- Additional Autotask entities (Projects, Assets, etc.)
- Webhook support for real-time updates
- Advanced filtering and sorting options
- Bulk operations for data manipulation
- Performance optimizations and caching
- GraphQL interface for advanced queries
