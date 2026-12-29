# Phone and web

See the [quick start](../README.md). The current shell browses read-only records. Search for 210, open Maple Court and expand Bedroom for a missing historical score. Search for 101 to see why the building name matters.

| File | Responsibility |
| --- | --- |
| `index.ts`, `app.json`, `metro.config.js` | Expo entry, settings and access to the shared fixtures outside this folder |
| `App.tsx` | Four tabs, multi-select Home filters, apartment and contractor search |
| `work.ts`, `work.test.ts` | Task matching, urgency ordering, apartment grouping, Inbox entries and their tests |
| `Inbox.tsx` | Read-only lists of move dates, sample replies and work updates linked to apartments |
| `Apartment.tsx` | Unit details, tasks, quotes and room history |
| `data.ts` | API read boundary, bundled fixtures, types and date formatting |
| `theme.ts` | Shared layout and colors |

The demo clock is December 29, 2026. The web client tries `http://127.0.0.1:8000`. Native starts with the bundled data unless `EXPO_PUBLIC_API_URL` is set to a reachable server origin before Expo starts. A phone's loopback address points to the phone. Use only a trusted development endpoint with fake data. Never put a secret in an Expo public variable.

The index, tasks, contacts and Maple Court move-in observations ship in the bundle. Generated apartments' room-level observations require the API. The directory and Inbox are read-only. Inbox shows sample task dates, quote replies and work updates. Live messages, unread state and notifications are pending P4 and P7.

On Home, tap **Move-in** and **Move-out** to see all 97 apartments with an open move. Add **Overdue** to restrict both types to overdue tasks. Tap **All types** or **Any urgency** to reset a group, or **Clear filters** to reset both. A unit appears once, ranked by its top matching task. See [D4](../PLAN.md#home-filters-and-urgency-d4) for the ordering rules. Run `npm test` from this folder to check the filters and Inbox.

## Planned offline design

1. Components call a local repository. Store structured records in SQLite on native and supply a web adapter for the phone-sized demo. Keep a repository interface for loading a unit, saving observations, linking evidence, reading pending work and queuing changes. Separate local storage from the network client.
2. Store the index, work, contacts, move history, replies and all active inspection records locally. Copy camera and microphone results into durable app-owned files before saving the reference. Download active evidence before visits. Show missing files and last sync. Never evict an unsent original.
3. Each edit and its outgoing operation share one local transaction. Use an operation ID, entity ID, revision and optional media dependencies. Persist draft step and room. Retry interrupted file transfer, then submit dependent edits. Retain pending edits until acknowledgement.
4. On launch, reconnect, foreground or manual refresh, upload pending changes and pull pages after the last server cursor. Commit a page and cursor together. Ignore duplicates. Preserve local pending changes if a stale version returns. Reconcile before retrying a conflict. One manager needs no collaborative document merge.
5. While offline, allow capture, manual edits, repair selection and draft correspondence. Show unavailable AI actions and keep explicit Send online-only. Reconnection never initiates a model request or sends a draft automatically.
6. Schedule move reminders on the previous calendar day and the move day in the building's time zone. Cancel obsolete reminders on completion or rescheduling. A remote notification points to a stored reply. Pull the actual message when opened or on next sync. If push is denied, retain the unread event locally.

For new stages use one file per stage and keep navigation in one owner’s hands. Test permissions denied, small screens, large fonts, app restarts, offline failures and delayed responses on both platforms.
