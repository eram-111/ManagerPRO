# Phone and web

See the [quick start](../README.md). The current shell browses read-only records. Search for 210, open Maple Court and expand Bedroom for a missing historical score. Search for 101 to see why the building name matters.

| File | Responsibility |
| --- | --- |
| `index.ts`, `app.json`, `metro.config.js` | Expo entry, settings and access to the shared fixtures outside this folder |
| `App.tsx` | Four tabs, queue filters, apartment and contractor search, upcoming and overdue move dates |
| `Apartment.tsx` | Unit details, tasks, quotes and room history |
| `data.ts` | API read boundary, bundled fixtures, types, sorting and dates |
| `theme.ts` | Shared layout and colors |

The demo clock is December 29, 2026. The web client tries `http://127.0.0.1:8000`. Native starts with the bundled data unless `EXPO_PUBLIC_API_URL` is set to a reachable server origin before Expo starts. A phone's loopback address points to the phone. Use only a trusted development endpoint with fake data. Never put a secret in an Expo public variable.

The index, tasks, contacts and Maple Court move-in observations ship in the bundle. Generated apartments' room-level observations require the API. Alerts is a temporary move-date list. The directory has no editing yet. The tabs use the supplied demo priorities then due dates. See [open decisions](../PLAN.md) for proposed changes.

## Planned offline design

1. Components call a local repository. Store structured records in SQLite on native and supply a web adapter for the phone-sized demo. Keep a repository interface for loading a unit, saving observations, linking evidence, reading pending work and queuing changes. Separate local storage from the network client.
2. Store the index, work, contacts, move history, replies and all active inspection records locally. Copy camera and microphone results into durable app-owned files before saving the reference. Download active evidence before visits. Show missing files and last sync. Never evict an unsent original.
3. Each edit and its outgoing operation share one local transaction. Use an operation ID, entity ID, revision and optional media dependencies. Persist draft step and room. Retry interrupted file transfer, then submit dependent edits. Retain pending edits until acknowledgement.
4. On launch, reconnect, foreground or manual refresh, upload pending changes and pull pages after the last server cursor. Commit a page and cursor together. Ignore duplicates. Preserve local pending changes if a stale version returns. Reconcile before retrying a conflict. One manager needs no collaborative document merge.
5. While offline, allow capture, manual edits, repair selection and draft correspondence. Show unavailable AI actions and keep explicit Send online-only. Reconnection never initiates a model request or sends a draft automatically.
6. Schedule local move reminders from stored dates and cancel them on completion or rescheduling. A remote notification points to a stored reply. Pull the actual message when opened or on next sync. If push is denied, retain the unread event locally.

For new stages use one file per stage and keep navigation in one owner’s hands. Test permissions denied, small screens, large fonts, app restarts, offline failures and delayed responses on both platforms.
