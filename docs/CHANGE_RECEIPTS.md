# WYRE change receipts — connector contract v1 (Option B)

## Opt-in
- Env CHANGE_RECEIPTS = "off" (default) | "header" | "on".
  - off: never emit receipts, never do extra before/after GETs.
  - header: emit only when BOTH (a) the request came through the gateway path whose S2S header was verified (same trust condition already used for X-Conduit-Acting-User-Email) AND (b) request header X-Conduit-Change-Receipts equals exactly "1". The header is ignored on any request that is not S2S-verified.
  - on: always emit (stdio / self-hosted single tenant only).
  - Any other value is treated as off (log a warning once).
- Revert tools are always listed and always work, regardless of CHANGE_RECEIPTS. The pre-write guard always reads the ticket. Receipt emission and its post-write read are gated.

## Where
Write-tool results carry result._meta["ai.wyre/receipt"]. The model-facing content text is unchanged. isError results never carry a receipt. A receipt failure must never fail or block the write: catch, log at debug/warn, and omit or degrade the receipt.

## Shape (Option B: NO field values at top level)
{
  "version": 1,
  "receiptId": "<uuid v4, crypto.randomUUID()>",
  "vendor": "autotask" | "halopsa",
  "tool": "<tool name as called>",
  "at": "<ISO-8601 UTC timestamp of completion>",
  "operation": "create" | "update" | "delete" | "action",
  "entity": { "type": "Ticket", "id": 123, "parentType"?: "Ticket", "parentId"?: 456 },
  "changedFields": ["status", "priority"],          // field NAMES only, sorted ascending, never values
  "reversible": true,
  "reason": null,                                   // string code, REQUIRED (non-null) when reversible=false
  "warnings": [],                                   // string codes
  "undo": { "tool": "autotask_revert_ticket_update", "args": { ... } } | null,
  "undoDigest": "sha256:<64 lowercase hex>" | null  // non-null iff undo is non-null
}
Field values (restore/expect) appear ONLY inside undo.args. Conduit encrypts undo.args as the undo blob and keeps only names/ids at rest.
Invariants: reversible=true <=> undo!=null <=> undoDigest!=null. reversible=false => reason non-null, undo=null, undoDigest=null.

## undoDigest (exact)
undoDigest = "sha256:" + lowercase hex( SHA-256( UTF-8( canonicalJson(undo.args) ) ) )
canonicalJson(v):
- null, boolean, string: JSON.stringify(v)
- number: must be finite; JSON.stringify(v)
- array: "[" + elements.map(canonicalJson).join(",") + "]" (order preserved)
- object: keys whose value is undefined are dropped; remaining keys sorted with default JS sort (UTF-16 code unit order); "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}"
- no whitespace anywhere. Any other type (undefined at top, function, bigint, NaN, Infinity) throws.
Conduit recomputes the digest over the undo.args it received (after sanitizeJsonRpcResult); mismatch disables undo.
Test vector: canonicalJson({"b":1,"a":[true,null,"x"],"c":{"z":"é","y":2}}) === '{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":"é"}}'

## Caps and redaction (apply to undo.args values)
- Any string value in restore/expect longer than 1024 characters => no undo: reversible=false, reason "too_large".
- canonicalJson(undo.args) longer than 16384 bytes (UTF-8) => reversible=false, reason "too_large".
- A string value matching a secret pattern => reversible=false, reason "redacted_field" (never emit the value):
  JWT /eyJ[\w-]+\.[\w-]+\.[\w-]+/, key prefixes /(?:sk-|pk_|ghp_|gho_|xox[baprs]-)[\w-]{12,}/, long base64/base64url run /(?<![\w+/-])(?=[\w+/-]*[A-Za-z0-9])[\w+/-]{40,}={0,2}(?![\w+/-])/, long hex /\b[A-Fa-f0-9]{32,}\b/.
  A field NAME matching /(?:password|secret|token|api[_-]?key|authorization|credential|client[_-]?secret|private[_-]?key|passphrase|cookie|session)/i is never revertible (reason "redacted_field").
  (Emails are not treated as secrets: the blob is encrypted by Conduit.)
- changedFields contains names only, so it needs no value redaction.

## Reason codes
"notification_may_have_sent", "time_logged", "not_reversible_operation", "before_state_unavailable", "after_state_unavailable", "concurrent_change", "field_not_revertible", "too_large", "redacted_field", "undo_disabled_zone", "no_expect_guard", "revert_tool_pending", "no_change"

`concurrent_change` means the post-write read found an unexpected value in a field needed for undo or redo, so the receipt has no undo.

## Warning codes
"status_change_may_notify", "assignment_change_may_notify"

## Autotask pilot tools

- `autotask_update_ticket` compares the fields sent in the final payload with the full ticket state before and after the write. The undo allowlist is `status`, `priority`, `queueID`, `assignedResourceID`, `assignedResourceRoleID`, `dueDateTime`, `title`, `ticketType`, `ticketCategory`, `issueType`, `subIssueType`, and `contactID`. A change to either assignment field includes both fields in undo. Date strings for fields ending in `DateTime` or `Date` compare by parsed instant.
- `autotask_update_ticket_checklist_item` emits an update receipt with reason `no_expect_guard`.
- `autotask_create_ticket_note` emits a create receipt with reason `notification_may_have_sent`.

Use `CHANGE_RECEIPTS=header` on a deployment with gateway S2S verification. The Cloudflare Worker reads `CHANGE_RECEIPTS` from its bindings. Its current route has no S2S verification, so header mode leaves receipt emission off on that route.

## Reverting a ticket update

Call `autotask_revert_ticket_update` with the receipt's `undo.args`. The tool takes a required numeric `ticketId`, an optional string `receiptId`, and required `restore` and `expect` objects. Both objects must contain the same non-empty set of allowlisted ticket fields. Values may be strings up to 1024 characters, finite numbers, booleans, or null. Invalid maps return `invalid_restore`.

Assignment resource and role must be restored together. If either assignment field appears, both `assignedResourceID` and `assignedResourceRoleID` are required in each object.

The tool reads the ticket and returns `not_found` if it is missing. If all requested fields already match `restore`, it returns `{ "noop": true, "ticketId": 123 }` without a write. Otherwise, a mismatch with `expect` returns `conflict` and structured field details (`field`, `expected`, `current`) without a write. The guard compares the values read immediately before the PATCH. The check and the write are not atomic, so a change made between them can be overwritten.

If the guard passes, the tool PATCHes the restore fields with PUT fallback disabled and returns `noop: false`, `ticketId`, `restoredFields`, and `verified`. With receipts enabled, the tool reads the ticket again. When every restored field matches, `verified` is `true` and the tool builds a redo receipt subject to the same caps and redaction rules. If any value differs, `verified` is `false` and the receipt has reason `concurrent_change`. If receipts are disabled or the read fails, `verified` is `null`. A failed read normally yields a receipt with reason `after_state_unavailable`.

DE1 is Autotask zone 18, identified by the resolved API hostname `webservices18.autotask.net`. Ticket updates there emit receipts with reason `undo_disabled_zone`. The revert tool returns an error with that code before reading or writing the ticket. Its ticket reads and PATCH are also refused if a stale-zone retry resolves to DE1 mid-call. If this happens during the verification read, the revert returns success with `verified: null` and omits the receipt.

## Limits

Autotask has no ETag/If-Match, so neither the update receipt nor the revert is atomic. `concurrent_change` only catches another writer's change if it is visible on the post-write read. If our PATCH overwrites a change made between the pre-read and our PATCH, the receipt cannot detect it and may restore the pre-read value.

Undo relies on the revert tool's guard. Before writing, it re-reads the ticket and refuses with `conflict` unless every field matches `expect`. The guard compares field values without checking revision history, so if later edits return those fields to the values in `expect`, a delayed repeat using the same receipt can write again.

A verified revert confirms the values observed after the PATCH. If another writer edits a guarded field between the guard read and the PATCH, the revert can overwrite that edit and still verify. The redo receipt restores the value from the guard read, so it cannot recover the intervening edit.

The connector builds receipts after the write. If the result is lost in transit, the undo data is lost too. Conduit stores the receipts it receives. The connector has no recovery store.
