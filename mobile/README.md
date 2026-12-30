# Phone and web

Follow the [quick start](../README.md#run-locally) and [configuration guide](../README.md#configuration). Expo SDK 54 serves a common mobile and web client. Search for 210, open Maple Court and expand Bedroom to see a missing historical score.

| File | Responsibility |
| --- | --- |
| `App.tsx`, `Workspace.tsx` | Navigation, Home, Search, apartment history, inspection steps, sync and Excel downloads |
| `Inspection.tsx`, `Capture.tsx`, `picker.ts`, `Voice.tsx` | Capture, manual observations, media and targeted retakes |
| `ReviewScreen.tsx`, `Repairs.tsx` | Comparison, human decisions and repair selection |
| `Contractors.tsx`, `Email.tsx`, `Inbox.tsx`, `Thread.tsx` | Directory, contact, replies and expenses in CAD cents |
| `work.ts`, `workflow.ts`, `storage.ts`, `sync.ts` | Tasks, local drafts, evidence, outgoing writes, conflicts and change feed |
| `native.ts`, `native.web.ts` | Device storage, connectivity and alerts |
| `data.ts`, `api.ts` | HTTP clients, report validation, email journal and workbook links |

The fixture reference day is December 29, 2026. The live queue uses each building's current day. The bundled data includes the index, tasks, contacts and Maple Court move-in observations. Load other checklists online before going offline. After Android recreates the activity during image selection, retry the same photo action on the original item and date to retrieve a pending result.

On Home, tap **Move-in** and **Move-out** to see all 97 apartments with an open move. Add **Overdue** to restrict both types to overdue tasks. Tap **All types** or **Any urgency** to reset a group, or **Clear filters** to reset both. A unit appears once, ranked by its top matching task. See [D4](../PLAN.md#home-filters-and-urgency-d4) for the ordering rules. Run `npm test` from this folder to check the filters and Inbox.

## Offline design

1. Components call a local repository. Store structured records in SQLite on native and supply a web adapter for the phone-sized demo. Keep a repository interface for loading a unit, saving observations, linking evidence, reading pending work and queuing changes. Separate local storage from the network client.
2. Store the index, work, contacts, move history, replies and all active inspection records locally. Copy camera and microphone results into durable app-owned files before saving the reference. Download active evidence before visits. Show missing files and last sync. Never evict an unsent original.
3. Each edit and its outgoing operation share one local transaction. Use an operation ID, entity ID, revision and optional media dependencies. Persist draft step and room. Retry interrupted file transfer, then submit dependent edits. Retain pending edits until acknowledgement.
4. On launch, reconnect, foreground or manual refresh, upload pending changes and pull pages after the last server cursor. Commit a page and cursor together. Ignore duplicates. Preserve local pending changes if a stale version returns. Reconcile before retrying a conflict. One manager needs no collaborative document merge.
5. While offline, allow capture, manual edits, repair selection and draft correspondence. Show unavailable AI actions and keep explicit Send online-only. Reconnection never initiates a model request or sends a draft automatically.
6. Schedule move reminders on the previous calendar day and the move day in the building's time zone. Cancel obsolete reminders on completion or rescheduling. A remote notification points to a stored reply. Pull the actual message when opened or on next sync. If push is denied, retain the unread event locally.

For new stages use one file per stage and keep navigation in one owner’s hands. Test permissions denied, small screens, large fonts, app restarts, offline failures and delayed responses on both platforms.
