# Data contract • v1

The files in this folder connect the phone, API, report and test work. Change a shared shape in a small, coordinated commit with an example and a test. Preserve existing fields during integration. Use stable string IDs, ISO dates for local calendar days, UTC instants for events and integer CAD cents for money. Missing values are null. Distinguish a zero-dollar quote from no quote.

## Running now

| GET route | Response |
| --- | --- |
| `/v1/health` | `{"ok":true,"version":1}` |
| `/v1/portfolio` | [Bundled index](portfolio.json), including the reference date, apartments with open tasks, and directory. Units with no tasks are included. |
| `/v1/units/{unitId}` | One unit from the index plus an `items` list. Each entry has the shape in [move-in.json](move-in.json), optionally extended by `moveOut: {rating, note}` for completed synthetic records. Unknown unit returns HTTP 404. |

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

`PUT /v1/inspections/{inspectionId}` saves a partial draft. The body ID must match the route. Start at revision 0 and send the last acknowledged revision thereafter. Give each new edit a unique operation ID. Replay the identical body after a lost acknowledgement to recover the original response, even after newer saves.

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

### Suggest labels from notes (D5)

Only an explicit online tap from saved Review calls `POST /v1/inspections/{inspectionId}/suggestions`. Skip, saving and reconnecting never call it. Supply the saved revision and selected unreviewed declines. Omit `evidenceIds` or send an empty array.

```json
{"purpose":"label","revision":1,"itemIds":["2"],"evidenceIds":[]}
```

The server loads the saved scores, item metadata and notes and checks for changes after inference. The following is a test double response. No provider is selected by default. See [B3 configuration](../handoffs/B3.md#server-configuration).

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

Abstentions include `{itemId, prompt}` in `unresolved`. Check the inspection, revision and unsaved edits again on the client. The API records suggestions separately without changing the draft revision. Comparison and reports retain earlier advice as stale after another save. Only a manager edit via PUT changes the final decision.

### Upload and retrieve evidence

`PUT /v1/media/{mediaId}` accepts raw photo or voice bytes with the MIME type in `Content-Type`. Set `X-Media-Metadata` to `encodeURIComponent(JSON.stringify(metadata))`. This example matches the 48-byte WAV fixture in `server.test_media.fake_wav()`.

```json
{
  "owner":{"unitId":"b1-103","tenancyId":"stay:b1-103:2025-03-29","inspectionId":"move_out:b1-103:2025-03-29:T0004"},
  "room":"Entrance","itemIds":["2"],"observationDate":"2027-01-07","capturedAt":null,
  "checksum":"3e9bdf4cffd0b09b1ce550cf199542cd54fdaf69bf4f53d2e1b8be88c02f5aa3"
}
```

- Use the unit's move-in day and baseline ID for historical evidence, or the current inspection's move day and ID for current evidence. All linked items must be in the specified room. Use a UTC instant for `capturedAt` or null when unknown.
- The verified receipt includes `mediaId`, `verified`, `mediaKind`, `contentType`, `sizeBytes`, `sha256`, `createdAt` and the owner, room, items and dates above. Reuse identical bytes and metadata on retries. Use a new ID for a replacement. See [B4 formats](../handoffs/B4.md) for the 15 MiB photo and 25 MiB voice limits.
- Include only verified current IDs linked to that item in the draft's `mediaIds`. The comparison and report look up linked baseline evidence separately. Keep paths and device metadata out of the draft.
- `GET /v1/media/{mediaId}?unitId=…&tenancyId=…&inspectionId=…` checks all three owner fields and returns verified bytes with their stored MIME type.

### Export a reviewed report

`POST /v1/inspections/{inspectionId}/reports` accepts the current reviewed revision and local observation date. For this example first save the remaining ratings and a human decision for every decline in revision 2.

```json
{"revision":2,"observationDate":"2027-01-07"}
```

HTTP 201 returns `reportId`, `downloadPath`, `filename`, `contentType`, `sizeBytes`, `sha256`, `metadata` and `summary`. GET the relative `downloadPath` on the same API origin to download the immutable HTML, including embedded photos. Later edits leave the saved bytes unchanged.

Save Review before export. All current ratings and all declined-item decisions are required. The [proposal for explicitly uninspected items](../PLAN.md#open-decisions) remains pending. Export never advances a stage, finishes an inspection or queues an Excel workbook.

### Errors and checks

Errors return JSON with `error` and, where applicable, `field`, `itemId`, `mediaId` or `unresolvedItemIds`. HTTP 403 indicates an owner mismatch, 404 a missing resource, 409 a conflict or wrong step, 413 a size limit, 415 a missing JSON content type and 422 invalid input or unresolved items. Model failures return 502 and unavailable configuration returns 503. Keep manual review available and preserve the local draft on failures.

Run `python -m unittest server.test_api -v` for the examples and `python -m unittest discover -s server -v` for the integrated suite.

## Planned interfaces

| Planned action | Input and output |
| --- | --- |
| POST `/v1/inspections/{id}/finish` | Operation ID, confirmed revision and selected item IDs. Return inspection ID and optional work order ID. Schedule the D6 completion export once. Replay returns the same result without another export. |
| GET `/v1/changes?after={cursor}` | Ordered upserts and deletions with operation IDs, next cursor and hasMore. Push pending changes to their ordinary resource endpoints before pulling. |

Rating and repair AI, contractors, messages, estimates and Excel exports remain with their task owners. Extend this contract when agreeing on them.
