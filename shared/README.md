# Data contract • v1

The files in this folder connect the phone, API, report and test work. Change a shared shape in a small, coordinated commit with an example and a test. Preserve existing fields during integration. Use stable string IDs, ISO dates for local calendar days, UTC instants for events and integer CAD cents for money. Missing values are null. Distinguish a zero-dollar quote from no quote.

## Running now

| GET route | Response |
| --- | --- |
| `/v1/health` | `{"ok":true,"version":1}` |
| `/v1/portfolio` | [Bundled index](portfolio.json), including the reference date, apartments with open tasks, and directory. Units with no tasks are included. |
| `/v1/units/{unitId}` | One unit from the index plus an `items` list. Each entry has the shape in [move-in.json](move-in.json), optionally extended by `moveOut: {rating, note}` for completed synthetic records. Unknown unit returns HTTP 404. |

`maple-210` has the organizer's baseline only. `b1-101` has a future or due move-in, `b1-105` has an urgent repair, and `b1-201` has a quoted repair. The sample uses one tenancy per unit. Never treat a checklist number or a unit number alone as globally unique. No write endpoints exist yet.

### Work queue and Inbox

The demo index carries open tasks. Interpret `due` as a local ISO calendar day, or null for undated work. In this fixture `Urgent` means an unsafe repair linked to a score of 1. Use the portfolio's `asOf` for the demo. P7 needs building-local dates for live reminders and ranking. Apply [D4 filters](../PLAN.md#home-filters-and-urgency-d4) locally without changing source records. Keep the Inbox independent of Home filters. Demo replies come from `task.quote.reply`.

## Next interfaces to build against

The following are proposed interface examples for parallel development. Use them in local tests until the corresponding endpoints merge. All example values below are fictional and unrelated to the judged apartment.

**Save a draft** with `PUT /v1/inspections/{inspectionId}`. The client generates IDs before capture. Merge retry-safe edits with the same operation ID once. The service returns the saved inspection, its revision and unresolved item IDs.

```json
{
  "operationId": "op-demo-17",
  "inspectionId": "walk-demo",
  "unitId": "unit-demo",
  "tenancyId": "stay-demo",
  "kind": "move_out",
  "baselineId": "arrival-demo",
  "revision": 3,
  "step": "review",
  "observations": [
    {"itemId":"7","state":"rated","rating":3,"note":"Surface is scuffed","mediaIds":["photo-demo"],"finalLabel":null},
    {"itemId":"8","state":"not_inspected","rating":null,"note":"Access blocked","mediaIds":[],"finalLabel":null}
  ]
}
```

Unentered items have state `pending`. A rated row needs an integer 1–5. An uninspected row stores its reason. Both pending and uninspected current rows block progression. Partial saves are valid. The server validates the entire expected checklist when advancing, including omitted rows. The move-in inspection has no baseline ID. Store observations by inspection and item. Keep media IDs separate from local file paths and server URLs.

**Compare** the saved draft and its baseline using `GET /v1/inspections/{id}/comparison`. Return all rows in baseline order. Include item metadata from the checklist, the two observations with photo IDs, change, suggestion and final decision. Use this row shape for report and review tests.

```json
{
  "itemId":"7","room":"Hall","name":"Trim","ageAtMoveIn":"8 years",
  "before":{"rating":4,"note":"Light marks","mediaIds":[]},
  "after":{"rating":3,"note":"Surface is scuffed","mediaIds":["photo-demo"]},
  "change":"worse","suggestion":null,"finalLabel":null,"selectedForRepair":false
}
```

Change is one of `worse`, `better`, `same`, `uncomparable`. Label values are `normal_wear`, `damage`, `maintenance`. Only a worse row can have a label. A final label must come from user review. Never substitute the suggested label while exporting.

| Planned action | Input and output |
| --- | --- |
| PUT `/v1/media/{mediaId}` | Photo or voice bytes, type, owner, checksum. Return the same ID and verified receipt. Reject a different payload under an existing ID. |
| POST `/v1/inspections/{id}/suggestions` | Scope to item IDs, evidence IDs, revision and purpose (rating, label or repair). Return suggestions with itemId, value, reason, evidenceIds and revision, plus unresolved IDs with prompts. For D5, an explicit label request can use stored notes, age and confirmed scores with no media IDs. Reject unsupported labels and never apply suggestions in this endpoint. |
| POST `/v1/inspections/{id}/finish` | Operation ID, confirmed revision and selected item IDs. Return inspection ID and optional work order ID. Schedule the D6 completion export once. Replay returns the same result without another export. |
| POST `/v1/inspections/{id}/reports` | Reviewed revision and observation date. Return an immutable report ID with a download path. Export and finish have separate effects. |
| GET `/v1/changes?after={cursor}` | Ordered upserts and deletions with operation IDs, next cursor and hasMore. Push pending changes to their ordinary resource endpoints before pulling. |

Later endpoints for contractors, messages, estimates and exports belong to their task owners. Extend this document when agreeing on them. HTTP 422 describes invalid fields, 409 indicates a conflicting revision, and connection failures must leave the local draft untouched.
