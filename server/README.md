# Python API

Run commands from the repo root using the [quick start](../README.md). The Flask server defaults to loopback. The [contract](../shared/README.md) covers inspections, evidence, reports, contractor workflows, sync, reminders, imports and exports. See [configuration](../README.md#configuration) for optional root `.env` settings and adapters. Use only fictional data. No login, mail delivery or production deployment is configured.

- `gemini.py` uses Google's [generateContent API](https://ai.google.dev/api/generate-content) for explicit label, room and email draft requests. Set `GEMINI_API_KEY` on the server. The model defaults to [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite). The client sends selected verified room photos and voice clips directly as inline media. Contractor drafts include photo bytes only when the caller requests `includeImageData`.
- To intentionally use an existing custom installation, set `INSPECTION_AI_PROVIDER=custom` with its `INSPECTION_MODEL*`, `INSPECTION_ROOM_MODEL*`, `INSPECTION_MAIL_MODEL*` and optional `INSPECTION_TRANSCRIBE_*` settings. Custom endpoints never receive the Gemini key.

- `api.py` owns routing and local web access. The Expo web origin is port 8081.
- `seed.py` reads trusted demo workbooks, creates the disposable SQLite read model and writes the bundled index when run as a module. Starting the server initializes a missing database. Re-run the seed command after regenerating data.
- `test_starter.py` checks workbook integrity, record links, sample isolation and API responses. Tests use a temporary database.

## System boundary

```mermaid
flowchart LR
  UI[Expo phone or web] --> Local[Local records and media]
  Local <-->|Retryable sync| API[Python API]
  API --> DB[(SQLite)]
  API --> Files[Private media and reports]
  API --> AI[Optional AI provider]
  API <-->|Draft, send, receive| Mail[Mail provider]
  API --> Push[Reply notifications]
  Excel[Excel] <-->|Import and export| API
```

Provider connections in the diagram are optional. Keep one deployable service with modules for storage, comparison, AI, reports, mail and exports. Use a database-backed jobs table for retries. No separate message broker is needed for one manager. Keep provider credentials and outbound API calls on the backend. Before real data, add authenticated access, private transport and storage, file limits, retention, backups and restore tests.

## Durable records

The `demo` table is a rebuildable snapshot. Never put manager edits in it. Keep durable tables alongside it. Preserve a versioned checklist so adding a room or item cannot change a historical report.

| Relationship | What belongs there |
| --- | --- |
| Building → apartment → tenancy | Stable IDs, display number, dates, checklist version and reminder IDs |
| Tenancy → inspections → observations | Kind, baseline, step, revision, item ID, rating, note, inspection state, manager’s label and human edits |
| Evidence ↔ observations | Private object key, MIME type, size, checksum, capture time, room, item links and verified upload state. One photo can support multiple items. |
| Suggestion → observation | Purpose, evidence references, revision, model, reason, proposed value and disposition. Keep separate from final decisions. |
| Apartment → tasks and orders → lines | Due date, priority, status, selected item IDs, repair or replace, contractor and per-line estimates |
| Contractor → thread → messages | Contact snapshot, order ID, provider message/thread IDs, recipients, attachments, reply source and timestamps |
| Operations, changes, jobs, reports | Unique operation keys, monotonic sync cursor, tombstones, job attempts, snapshot revision, export event and private output key |

Finishing an inspection, updating the task list, creating an optional order and writing change records happen in one transaction. Enqueue external side effects only after durable intent is stored. Give each retry a stable key. Keep unverified media pending. Never return local file paths to devices.

## Review suggestions (D5)

On an explicit online request, use the selected declined items, confirmed before/after ratings, age and written notes. No photo or audio upload is required. Return evidence-based labels, explanations and abstentions for review. Skip AI, sync and draft saves never trigger a model call. Preserve manual decisions and reject stale revisions.

## Contractor loop

1. Start a draft for the selected contractor and order lines. Include the email address, item names, rooms, condition descriptions and a request for an itemized cost estimate. The manager can write or edit the text.
2. For AI drafting, check that each line has a clear linked photo. Ask for targeted retakes first. Only pass relevant evidence to the provider. The application attaches the verified images and checks the cost request. Preview recipients, text and attachments before an explicit online Send.
3. Store a unique send request and provider ID. If transmission times out, reconcile with the provider before retrying. Never mark an uncertain delivery as sent. Calls open the dialer only.
4. Verify incoming provider events, deduplicate by message ID and match by thread ID or unique reply address. Keep unmatched mail for review. Store the message and unread event before notifying. Treat message content as untrusted text.
5. On “Analyze estimate”, propose amounts for matched lines with exact source excerpts. Reject unknown items and currencies. Keep taxes and lump sums separate. Do not divide an overall quote across items. The manager can edit, accept or enter per-item amounts manually. Reanalysis preserves confirmed amounts.

## Excel and reports

Keep the bundled template reader limited to trusted fixtures. For general uploads, use a maintained workbook library. Validate sheet names, required columns, tenancy mapping, unique IDs and ratings before committing. Preview errors by sheet, row and column. Preserve blanks and notes. Deduplicate imports by source fingerprint and tenancy. Prevent exported text from becoming a spreadsheet formula.

D6 requires **both** a new XLSX file per completed inspection and a monthly workbook aggregating completed inspections. Enqueue the completion job in the same transaction as the saved inspection. A worker writes the file after commit. Give completion and monthly jobs distinct unique keys (completion event ID and reporting month respectively). Retries return the same export. A draft save or contractor contact never triggers a completion export. The judging report is a separate portable HTML export. Embed paired photos and final labels. Never embed private storage links, credentials or real contact data.
