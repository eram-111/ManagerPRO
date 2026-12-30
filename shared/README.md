# Data contract • v1

The files in this folder connect the phone, API, report and test work. Change a shared shape in a small, coordinated commit with an example and a test. Preserve existing fields during integration. Use stable string IDs, ISO dates for local calendar days, UTC instants for events and integer CAD cents for money. Missing values are null. Distinguish a zero-dollar quote from no quote.

## Running now

| GET route | Response |
| --- | --- |
| `/v1/health` | `{"ok":true,"version":1}` |
| `/v1/portfolio` | [Bundled index](portfolio.json), including the reference date, apartments with open tasks, and directory. Units with no tasks are included. |
| `/v1/units/{unitId}` | One unit with current open tasks, rescheduled dates, workflow stage and an `items` list. Each entry has the shape in [move-in.json](move-in.json), optionally extended by `moveOut: {rating, note}` for completed synthetic records. Unknown unit returns HTTP 404. |

`maple-210` has the organizer's baseline only. `b1-101` has a future or due move-in, `b1-105` has an urgent repair, and `b1-201` has a quoted repair. The sample uses one tenancy per unit. Never treat a checklist number or a unit number alone as globally unique. Use unit details for inspection IDs. The bundled index stays unchanged.

### Work queue and Inbox

The demo index carries open tasks. Interpret `due` as a local ISO calendar day, or null for undated work. In this fixture `Urgent` means an unsafe repair linked to a score of 1. Use the portfolio's `asOf` for the demo. P7 needs building-local dates for live reminders and ranking. Apply [D4 filters](../PLAN.md#home-filters-and-urgency-d4) locally without changing source records. Keep the Inbox independent of Home filters. Demo replies come from `task.quote.reply`.

## Inspection routes

Run `python -m server.api` from the repo root. This loopback service is for fictional data only. Owner checks prevent accidental mismatches. There is no user authentication. The two allowed web origins are `http://localhost:8081` and `http://127.0.0.1:8081`. Encode each path ID with `encodeURIComponent`. Send JSON objects as `application/json` except for raw media. All successes use HTTP 200 unless specified below.

### Identify the inspection

Read `GET /v1/units/{unitId}` first. These additional fields from `b1-103` match M1/M2's offline IDs.

```json
{
  "unitId": "b1-103",
  "tenancyId": "stay:b1-103:2025-03-29",
  "baselineId": "move_in:b1-103:2025-03-29",
  "inspectionId": "move_out:b1-103:2025-03-29:T0004",
  "inspectionKind": "move_out"
}
```

- S0 derives the tenancy and move-in IDs from the unit ID and move-in day. The move-out ID also includes the open task ID. Both `inspectionId` and `inspectionKind` are null without an open move. Only open moves can start new drafts.
- For an upcoming move-in, `baselineId` is null and historical `items` is empty. Use the extra `checklist` array of `itemId`, `room` and `name`. The service uses the same template as the portfolio generator and copies no sample observations. For a move-out use `items`.
- Prefer the IDs above, especially for uploads before first save. Clients generating another opaque draft ID must save first. The `move_in:` and `move_out:` prefixes are reserved for the matching task. IDs cannot be paths, URLs, dot segments or contain whitespace, control or invisible format characters.

### Save and reload

`PUT /v1/inspections/{inspectionId}` saves a partial draft and its sync event atomically. New inspection IDs must fit the 128-character finish limit. The body ID must match the route. Start at revision 0 and send the last acknowledged revision thereafter. Give each new edit a unique operation ID. Replay the identical body after a lost acknowledgement to recover the original response, even after newer saves or completion. New edits to a completed move return HTTP 409.

```json
{
  "operationId": "op-demo-17",
  "inspectionId": "move_out:b1-103:2025-03-29:T0004",
  "unitId": "b1-103",
  "tenancyId": "stay:b1-103:2025-03-29",
  "kind": "move_out",
  "baselineId": "move_in:b1-103:2025-03-29",
  "revision": 0,
  "step": "review",
  "observations": [
    {"itemId":"2","state":"rated","rating":3,"note":"Surface scuffing","mediaIds":[],"finalLabel":null,"observationDate":"2027-01-07"},
    {"itemId":"1","state":"not_inspected","rating":null,"note":"Access blocked","mediaIds":[],"finalLabel":null,"observationDate":"2027-01-07"}
  ]
}
```

The response and `GET /v1/inspections/{inspectionId}` return the inspection identity, `step`, saved `revision` (1 here), UTC `savedAt`, frozen `checklist`, ordered `observations` and `unresolvedItemIds`. Use `?revision=1` on GET to read a previous observation and date after a later rating. Omitted items retain previous edits. New items start as `pending`. Optional item `observationDate` is the actual local visit day or null.

A `rated` row requires an integer 1–5. A `not_inspected` row requires a reason in `note`. Both pending and uninspected rows have null ratings and can be saved in `capture` or `review`. Entering `repairs` requires ratings for **all current items**, including omitted ones. Missing historical ratings never block advancement. No draft save triggers AI, completion or Excel export.

On a revision conflict, GET the latest inspection before offering recovery. Only HTTP 404 with `{"code":"missing_draft","inspectionId":"…"}` on that latest GET confirms the draft is absent. A stale save or finish against a reset server returns 409. The manager may restore cached evidence and the full draft from revision zero, or explicitly discard local edits and the provisional finish. Connection failures and unrelated 404s leave the conflict queued.

### Compare

`GET /v1/inspections/{inspectionId}/comparison` returns `inspectionId`, `revision`, `step`, `rows` in checklist order and `summary`. The second row after the example save is

```json
{
  "itemId":"2","room":"Entrance","name":"Walls","ageAtMoveIn":"9 years",
  "before":{"rating":4,"note":"Good condition","mediaIds":[]},
  "after":{"rating":3,"note":"Surface scuffing","mediaIds":[]},
  "change":"worse","suggestion":null,"finalLabel":null,"selectedForRepair":false
}
```

`summary.counts` covers `worse`, `better`, `same` and `uncomparable`. Use `unratedCurrentItemIds` for the D2 gate and `unresolvedDeclineItemIds` for human review. Only a decline can receive a manager's `finalLabel` of `normal_wear`, `damage` or `maintenance`. Suggestions remain separate. A missing rating on either side gives `uncomparable`.

### Suggest labels, ratings and repairs

Only an explicit online tap calls `POST /v1/inspections/{inspectionId}/suggestions`. Skip, saving and reconnecting never call it.

- **D5 label suggestions from notes (`purpose: "label"`)**: Supply the saved revision and selected unreviewed declines. Omit `evidenceIds` or send an empty array.

```json
{"purpose":"label","revision":1,"itemIds":["2"],"evidenceIds":[]}
```

The server loads the saved scores, item metadata and notes and checks for changes after inference. The following is a test double response. Real requests use [server-side Gemini configuration](../README.md#configuration) by default.

```json
{
  "inspectionId":"move_out:b1-103:2025-03-29:T0004","revision":1,
  "suggestions":[{
    "itemId":"2","revision":1,"purpose":"label","value":"normal_wear",
    "reason":"Surface scuffing suggests everyday use.","source":"after.note",
    "observation":"Surface scuffing","model":"test","evidenceIds":[],
    "beforeRating":4,"afterRating":3
  }],
  "unresolvedItemIds":[],"unresolved":[]
}
```

Abstentions include `{itemId, prompt}` in `unresolved`. Check the inspection, revision and unsaved edits again on the client. The API records label suggestions separately without changing the draft revision. Comparison and reports retain earlier advice as stale after another save. Only a manager edit via PUT changes the final decision.

- **P5 room media suggestions (`purpose: "rating"` or `"repair"`)**: Supply `revision`, optional `room`, `itemIds` (from a single room), and verified `evidenceIds` (photos and/or voice clips linked to those items). Missing or uncertain items return targeted retake prompts in `unresolved` and `resubmitItemIds` without mutating the draft. Gemini accepts the selected media directly. A missing key returns HTTP 503 when inference is required. A draft changed mid-flight returns HTTP 409.

### Upload, retrieve and delete evidence

`PUT /v1/media/{mediaId}` accepts raw photo or voice bytes with the MIME type in `Content-Type`. Set `X-Media-Metadata` to `encodeURIComponent(JSON.stringify(metadata))`. This example matches the 48-byte WAV fixture in `server.test_media.fake_wav()`.

```json
{
  "owner":{"unitId":"b1-103","tenancyId":"stay:b1-103:2025-03-29","inspectionId":"move_out:b1-103:2025-03-29:T0004"},
  "room":"Entrance","itemIds":["2"],"observationDate":"2027-01-07","capturedAt":null,
  "checksum":"3e9bdf4cffd0b09b1ce550cf199542cd54fdaf69bf4f53d2e1b8be88c02f5aa3"
}
```

- Use the unit's move-in day and baseline ID for historical evidence, or the current inspection's move day and ID for current evidence. When a move task is rescheduled via `PUT /v1/tasks/{taskId}`, `GET /v1/units/{unitId}` and `PUT /v1/media/{mediaId}` overlay the rescheduled move date while preserving `tenancyId`, `baselineId` and `inspectionId`; exact retries of previously uploaded media remain idempotent. All linked items must be in the specified room. Use a UTC instant for `capturedAt` or null when unknown.
- The verified receipt includes `mediaId`, `verified`, `mediaKind`, `contentType`, `sizeBytes`, `sha256`, `createdAt` and the owner, room, items and dates above. Reuse identical bytes and metadata on retries. Use a new ID for a replacement. Uploading under a previously deleted `mediaId` returns HTTP 409. See [B4 formats](../handoffs/B4.md) for the 15 MiB photo and 25 MiB voice limits.
- Include only verified current IDs linked to that item in the draft's `mediaIds`. The comparison and report look up linked baseline evidence separately. Keep paths and device metadata out of the draft.
- `GET /v1/media/{mediaId}?unitId=…&tenancyId=…&inspectionId=…` checks all three owner fields and returns verified bytes with their stored MIME type.
- `DELETE /v1/media/{mediaId}` accepts `{operationId, mediaId, owner, reason}` as JSON, verifies ownership, removes the blob and records a sync tombstone idempotently. Deleting an unknown `mediaId` returns HTTP 404.

### Export a reviewed report

`POST /v1/inspections/{inspectionId}/reports` accepts the current reviewed revision and local observation date. For this example first save the remaining ratings and a human decision for every decline in revision 2.

```json
{"revision":2,"observationDate":"2027-01-07"}
```

HTTP 201 returns `reportId`, `downloadPath`, `filename`, `contentType`, `sizeBytes`, `sha256`, `metadata` and `summary`. GET the relative `downloadPath` on the same API origin to download the immutable HTML, including embedded photos. Later edits leave the saved bytes unchanged.

Save Review before export. A move-out report accepts rated items and explicit `not_inspected` items with a nonblank reason. Pending items and declines without a final label block export. With documented omissions, `summary.readiness` is `reviewed_with_uninspected` and the HTML shows “Can't compare” with the reason. Move-in baseline reports still require all ratings. Export never advances a stage, finishes an inspection or queues an Excel workbook.

## Workflow, sync and Excel routes

All write routes below persist to durable SQLite tables outside `demo`, survive reseeding, and project order, task and matched-reply updates into `/v1/changes`.

### Finish inspection and work orders (P1)

Advance the saved draft to `step: "repairs"` (requiring all current items rated under D2), then call `POST /v1/inspections/{inspectionId}/finish`. Replay the identical body after a lost acknowledgement to receive the original receipt without duplicate work orders or D6 exports.

```json
{
  "operationId":"op-finish-demo",
  "revision":3,
  "selectedItemIds":["2"],
  "itemActions":{"2":"repair"},
  "completionDate":"2027-01-07"
}
```

| Route | Behavior |
| --- | --- |
| `POST /v1/inspections/{inspectionId}/finish` | Atomically commits completion, resolves the unit's move task, creates zero or one `Pending contractor contact` work order (`Urgent` when any selected item is 1/5), queues D6 completion and monthly roll-up jobs, projects sync/task updates and runs pending export jobs. |
| `GET /v1/inspections/{inspectionId}/completion` | Returns the durable completion receipt or HTTP 404. |
| `GET /v1/work-orders?unitId=&status=` | Lists durable work orders (`{"workOrders":[...]}`). |
| `GET /v1/work-orders/{workOrderId}` | Returns one work order and its checklist-ordered lines or HTTP 404. |
| `GET /v1/units/{unitId}/state` | Returns durable apartment workflow state (`openWorkOrderId`, `stage`, `lastCompletedInspectionId`, `updatedAt`). |

### Contractor directory (P2)

Seeded once from `demo` without overwriting manager edits or soft deletes. Removing a contractor keeps `active: false` and `deletedAt` so historical orders and threads stay intact.

```json
{
  "operationId":"op-contractor-demo",
  "contractorId":"contractor-demo",
  "name":"Harbor Repairs",
  "trade":"General",
  "phone":"555-0199",
  "email":"harbor@demo.invalid"
}
```

| Route | Behavior |
| --- | --- |
| `GET /v1/contractors?q=&trade=&includeDeleted=0` | Multi-word search across name, trade, phone and email (`{"contractors":[...]}`). |
| `GET /v1/contractors/{contractorId}?includeDeleted=1` | Fetches one contractor; pass `includeDeleted=1` for historical thread/quote lookups. |
| `POST /v1/contractors` | Creates a contractor (HTTP 201), idempotent on `operationId`. |
| `PATCH` or `PUT /v1/contractors/{contractorId}` | Updates fields with optimistic `revision` check (HTTP 409 on stale revision). |
| `DELETE /v1/contractors/{contractorId}` | Soft-deletes with `{operationId, revision}` and records a sync tombstone. |

### Contractor email (P3)

| Route | Behavior |
| --- | --- |
| `POST /v1/mail/drafts` | Starts or resumes a contractor email draft using trusted DB work-order and contractor records (rejects client-supplied `order`/`contractor` snapshots with HTTP 422). |
| `GET /v1/mail/drafts/{draftId}` | Returns draft state, revision, photo readiness and attachments. |
| `PUT /v1/mail/drafts/{draftId}` | Saves manual edits (`operationId`, `revision`, `recipientEmail`, `subject`, `body`, `attachmentMediaIds`). |
| `POST /v1/mail/drafts/{draftId}/photos` | Swaps in a retaken verified photo while preserving manual text edits. |
| `POST /v1/mail/drafts/{draftId}/ai-draft` | Explicit online AI draft request; returns `retake_required` if any line lacks a clear photo, or `ready` with `aiDraft`. Returns HTTP 503 if no model is configured. |
| `POST /v1/mail/drafts/{draftId}/send` | Explicit online send requiring `{sendRequestId, revision, confirmed: true, preview}`. Rejects missing `preview` (HTTP 422), preview/saved mismatch (HTTP 409), unconfigured transport (HTTP 503), and provider timeout (HTTP 504 with `deliveryState: "uncertain"`, leaving contact pending). Confirmed send advances the work order to `Awaiting estimate`. |
| `POST /v1/mail/drafts/{draftId}/reconcile` | Checks provider status for `{sendRequestId}` without blindly resending, projecting confirmed contact on reconciliation. |
| `GET /v1/mail/threads?workOrderId=&unitId=&contractorId=` | Lists contractor correspondence threads (`{"threads":[...]}`). |
| `GET /v1/mail/threads/{threadId}` | Returns thread metadata, frozen contact snapshot, drafts and messages. |

### Replies, Inbox and estimates (P4)

| Route | Behavior |
| --- | --- |
| `POST /v1/replies/webhook` | Accepts raw provider bytes and authenticates via the server-configured verifier (HTTP 503 if unconfigured, HTTP 403 if unverified). Deduplicates by `providerMessageId`, matches sent threads, projects matched replies into `/v1/changes` and drains optional push notifications. Unmatched mail stays in a private review queue. |
| `GET /v1/replies/unmatched` | Lists private unmatched inbound receipts (`{"unmatched":[...]}`). |
| `POST /v1/replies/unmatched/{providerId}/retry` | Retries matching an unmatched receipt after send reconciliation. |
| `GET /v1/replies/inbox?after=0&limit=100` | Pages matched inbound Inbox events (`{"items":[...],"readReplyIds":[...]}`). |
| `GET /v1/replies/read-ids` | Returns acknowledged reply IDs (`{"replyIds":[...]}`) for cross-device read refresh. |
| `POST /v1/replies/notifications/drain` | Drains pending push alerts via the configured notifier (`{"delivered":n}`; HTTP 503 if unconfigured). |
| `GET /v1/replies/threads/{threadId}` | Returns the Thread screen projection (`lines`, `revision`, `editable`, `messages` with `unread`). |
| `POST /v1/replies/threads/{threadId}/messages/{replyId}/read` | Marks one inbound reply read without advancing or modifying the work order. |
| `POST /v1/replies/threads/{threadId}/messages/{replyId}/analyze` | Read-only explicit CAD price extraction returning per-item `suggestions` and unallocated `separate` totals/taxes. |
| `POST` or `PUT /v1/replies/threads/{threadId}/estimates` | Saves reviewed per-item `amountCents` (integer CAD cents, `0` distinct from `null`, optional `replyId` source check) with optimistic `revision` and `operationId` replay; advances `Awaiting estimate` to `Estimate received` without creating exports. |

### Sync feed, tasks and move reminders (P6, P7)

```json
{
  "operationId":"op-todo-demo",
  "unitId":"b1-103",
  "revision":0,
  "task":{
    "taskId":"todo-demo-1",
    "kind":"To-do",
    "description":"Verify corridor bulb",
    "due":"2027-01-06",
    "status":"Open",
    "priority":"Normal",
    "itemId":null
  }
}
```

| Route | Behavior |
| --- | --- |
| `GET /v1/changes?after=0&limit=100&entityTypes=&unitId=` | Projects pending order/reply updates and returns ordered upserts/deletions, `nextCursor`, `latestCursor` and `hasMore`. Returns HTTP 409 with `resetRequired: true` when `after > latestCursor`. |
| `GET /v1/tasks?unitId=` | Lists open tasks (`{"tasks":[...]}`). |
| `PUT /v1/tasks/{taskId}` | Creates/updates a to-do or reschedules an open move date only (cannot close or bypass inspection finish). Publishes task and rescheduled apartment date changes to `/v1/changes`. |
| `DELETE /v1/tasks/{taskId}` | Deletes a to-do with `{operationId, unitId, taskId, revision, reason?}`. |
| `GET /v1/tasks/history?after=0&limit=100&unitId=` | Pages immutable non-seed task revisions (`{"events":[...]}`). |
| `GET /v1/tasks/reminders?timeZone=` | Computes previous-day and move-day local reminders for open moves using configured building time zones or optional query fallback (`{"reminders":[...]}`). |
| `POST /v1/tasks/reminders` | Computes open-move reminder days from `{"zones":{"unitId":"IANA/Zone"}}`. |

### Workbook imports and D6 Excel exports (P8)

Upload raw `.xlsx` bytes (`Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, 10 MiB limit) with optional percent-encoded JSON metadata in `X-Workbook-Metadata` (`workbookFormat`, `filename`, `unitId`, `tenancyId`, `tenancyMap`, `includeMoveOut`) or query parameters.

| Route | Behavior |
| --- | --- |
| `POST /v1/workbooks/imports/preview` | Validates sheets, columns, dates, ratings, IDs and duplicates with row/column feedback without writing to SQLite. |
| `POST /v1/workbooks/imports` | Atomically commits a validated baseline import (HTTP 201, or HTTP 200 with `duplicate: true` on exact repeat; HTTP 409 on baseline overwrite conflict). |
| `GET /v1/workbooks/imports?unitId=&tenancyId=` | Lists durable workbook imports (`{"imports":[...]}`). |
| `GET /v1/workbooks/imports/{importId}` | Returns one committed workbook import receipt and parsed items. |
| `GET /v1/exports/jobs?reportingMonth=&jobKind=&status=` | Lists D6 completion and monthly roll-up jobs (`{"jobs":[...]}`). |
| `GET /v1/exports/jobs/{jobKey}` | Returns one export job record. |
| `POST /v1/exports/jobs/run` | Executes up to `limit` (default 50) pending export jobs idempotently (`{"results":[...]}`). |
| `POST /v1/exports/jobs/{jobKey}/run` | Executes or verifies one export job idempotently. |
| `POST /v1/exports/jobs/{jobKey}/retry` | Resets a failed job to `pending` while keeping its `jobKey` and revision. |
| `POST /v1/exports/jobs/reclaim` | Reclaims stale `running` jobs older than `olderThanSeconds` (default 300). |
| `GET /v1/exports/artifacts?jobKey=&includeSuperseded=0` | Lists generated XLSX artifact metadata with relative `downloadPath` (`{"artifacts":[...]}`). |
| `GET /v1/exports/artifacts/{outputKey}` | Streams SHA-256 verified XLSX bytes as `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` with `Content-Disposition: attachment`. |

### Errors and checks

Errors return JSON with `error` and, where applicable, `field`, `itemId`, `mediaId`, `unresolvedItemIds`, `deliveryState`, `sendRequestId`, `errors` or `resetRequired`. HTTP 403 indicates an owner or signature failure, 404 a missing resource, 409 a conflict or wrong step, 413 a size limit, 415 a missing JSON content type and 422 invalid input or unresolved items. Model failures return 502, unavailable provider configuration returns 503 and uncertain mail delivery timeouts return 504. Keep manual workflows available and preserve local drafts on failures.

Run `python -m unittest server.test_api -v` for the contract examples and HTTP routes, and `python -m unittest discover -s server -v` for the full server suite.

## Open provider configuration

Gemini is the default AI provider. Credentials, outbound mail delivery, webhook verification, push delivery, building time zones and reminder time are configured separately. See [configuration](../README.md#configuration).
