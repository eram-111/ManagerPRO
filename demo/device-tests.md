# P9 • Device & Acceptance Verification

Verification report for [Acceptance Walkthroughs 1–8](../PLAN.md#acceptance-walkthroughs) and [Approved Decisions D1–D6](../PLAN.md#approved-decisions) across the integrated mobile client (`origin/work/I1`, commit `d833749`) and Python API (`origin/work/I2`, commit `c81fbba`), covering tasks M1–M3, B1–B4, R1, Q1, and P1–P8.

> **Verification date:** December 30, 2026
> **Overall gate status:** **NOT READY FOR FULL-PRODUCT SIGN-OFF** — 4 **Blocker** and 4 **High** defects require fixes before merging `I1` and `I2` for full-product device sign-off, and physical iOS/Android hardware runs remain **PENDING** (this Linux verification environment has no physical devices, Xcode/iOS Simulator, or Android Emulator).

---

## 1. Test Environment & Scope

| Layer | Verified revision / runtime | Coverage achieved | Hardware / provider limit |
| --- | --- | --- | --- |
| Base repository | `origin/main` (`4b8c246`), branch `work/P9` | Starter checks, fixture invariants, link & anonymity checks | Starter alone lacks P1–P8 routes and screens |
| Integrated mobile (`I1`) | `origin/work/I1` (`d833749`), Expo SDK 54 (`expo 54.0.13`, `react-native 0.81.4`, `react-native-web 0.21.1`), Node `20.19.2` | TypeScript strict check, 125/125 mobile unit tests, iOS/Android/web Expo exports, live phone-sized browser UI (`390×844`, `360×800`, `320×568`), SDK 54 native API audit | No physical iOS or Android device/emulator in this environment |
| Integrated server (`I2`) | `origin/work/I2` (`c81fbba`), Python `3.13.7`, `Flask 3.1.3`, `openpyxl 3.1.5` | `demo/check.py`, 221/221 server unit tests, live loopback HTTP walkthroughs 1–8 | External AI, STT, SMTP/mail, webhook, and push providers remain unconfigured per [open decisions](../PLAN.md#open-decisions); verified with deterministic local test doubles and a loopback OpenAI-compatible mock server |

### Baseline Automated & Build Gates (Combined `I1 + I2` Snapshot)

| Gate | Command | Result | Details |
| --- | --- | --- | --- |
| Judging sample check | `python3 demo/check.py` | **PASS** | 7 rooms, 26 items (`worse`: 18, `better`: 1, `same`: 5, `uncomparable`: 2) |
| Server starter & API tests | `python3 -m unittest server.test_starter server.test_api -v` | **PASS** | 22/22 passed |
| Full server test discovery | `python3 -m unittest discover -s server -q` | **PASS** | 221/221 passed (`35.3s`) |
| Mobile strict TypeScript | `cd mobile && npm run typecheck` | **PASS** | 0 errors under `strict: true` |
| Mobile unit test suites | `cd mobile && npm test` | **PASS** | 125/125 passed across 15 suites |
| Expo web bundle export | `expo export --platform web` | **PASS** | 399 modules (`1.16 MB`) |
| Expo iOS Hermes export | `expo export --platform ios` | **PASS** | 782 modules (`2.93 MB` `.hbc`) |
| Expo Android Hermes export | `expo export --platform android` | **PASS** | 802 modules (`2.94 MB` `.hbc`) |

---

## 2. Approved Decisions D1–D6 Verification Matrix

| Decision | Requirement summary | Automated / Live HTTP & Browser | iOS Physical | Android Physical | Notes & linked defects |
| --- | --- | --- | --- | --- | --- |
| **D1** | Expo/RN TypeScript (iOS, Android, phone-sized web) + Python Flask/SQLite API with server-owned files | **PASS** | PENDING | PENDING | All 3 Expo bundles compile cleanly; server stores media/exports privately behind API. See `DEF-12` for native build IDs & cleartext dev transport notes. |
| **D2** | `Not inspected` recorded with reason, null score; Review highlights it, disables Save & Next until every current item is rated; missing baseline never blocks; historical observation & date retained separately | **PASS** | PENDING | PENDING | Verified live on `Maple Court · 210`: `PUT step="repairs"` blocked with HTTP 422 while `#26` was `not_inspected`, `?revision=1` retained `"Covered in snow"` after later rating, `#22` missing baseline never blocked, and browser UI disabled `Save & Next` while unrated. |
| **D3** | Inbox as 4th tab combining move reminders, contractor replies, and work updates; each opens its apartment or thread; stays visible when device alerts are disabled | **PARTIAL FAIL** | BLOCKED | BLOCKED | UI tabs (`Moves`, `Replies`, `Work updates`), property/all grouping, and sample reply routing work in browser. **Blocked on live server integration** by `DEF-01`–`DEF-06` (`mobile/api.ts` thread/read/history mismatches) and minor badge count gap (`DEF-13`). |
| **D4** | Home sorted by urgency with single/multi-select type & urgency filters (same-task match, 1 card/unit, Clear filters, preserved across navigation); building-local reminders day before & move day; cancel stale reminders | **PARTIAL PASS** | PENDING | PENDING | Core `workQueue` ranking, multi-select same-task intersection, cross-year `2026-12-31`/`2027-01-01` reminders, and post-completion cancellation passed. UI defects: `DEF-08` (`Undated` grouped under `"Upcoming"` header), `DEF-10` (missing foreground notification handler), `DEF-13` (stale header date pill). |
| **D5** | Explicit online **Suggest labels from notes** in Review (including after Skip AI); Skip, draft saves, and reconnecting never trigger AI | **PASS** | PENDING | PENDING | Verified both via HTTP counter assertions (`0` AI calls on Skip/save/sync, `1` on explicit tap) and live in browser on `http://localhost:8081` (`390×844`): suggestions rendered with reasons, human override to `Damage` persisted across reload, unentered items remained blank. |
| **D6** | New XLSX workbook per completed inspection + monthly roll-up; retry-safe without duplicates; draft saves and HTML report export never create Excel exports | **PASS** | PENDING | PENDING | Verified live via `I2` + `openpyxl`: 0 export jobs after draft saves & HTML report; completing `b1-101` twice produced exactly 1 `completion_workbook` XLSX and 1 `monthly_rollup` XLSX (`2027-01`), both downloaded with valid `PK` ZIP/XLSX headers. No mobile download UI yet (`DEF-15`). |

---

## 3. Acceptance Walkthroughs 1–8 Results

### Walkthrough 1 — Demo script, room order, 3+ photo pairs, override & portable report
- **Automated HTTP + Browser (`390×844`) status:** **PASS**
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE**
- **What was executed and verified:**
  - Loaded `maple-210` (`Maple Court · 210`): confirmed 7 rooms (`Entrance`, `Living room`, `Kitchen`, `Bathroom`, `Bedroom`, `Laundry closet`, `Balcony`) and 26 items in checklist order, with `#22` (`Bedroom` Walls) showing missing historical baseline (`—` / `Not inspected`).
  - Uploaded all 3 anonymized Q1 photo pairs (`pair-01` Smoke alarm, `pair-02` Entrance walls, `pair-03` Living room walls) for both `2024-09-01` and `2026-12-15` with SHA-256 verification.
  - Verified D2 gating with `#26` marked `not_inspected` (`"Covered in snow"`): draft saved at revision 1, `step="repairs"` rejected with HTTP 422 (`unresolvedItemIds: ["26"]`), and after rating `#26` at revision 2, `GET ?revision=1` retained the original uninspected observation and date.
  - Requested explicit D5 note labels for declined items (`#2`, `#3`, `#5`), overrode `#5` from AI-suggested `damage` to `normal_wear`, reloaded `/comparison` (confirming `#5` `finalLabel: "normal_wear"`, `#12` `better`, `#22` `uncomparable`), and exported a portable HTML report (`HTTP 201`) with `pairedPhotoItemCount: 3`, embedded inline base64 JPEGs, human override text, and `0` D6 Excel jobs queued.
  - Exercised in live browser (`http://localhost:8081`, `390×844`): rated Entrance `#2` (`3/5`) and `#3` (`1/5`), tapped **Suggest labels from notes**, verified AI suggestions & reasons rendered, overrode `#2` to `Damage`, saved draft, reloaded browser completely, tapped **Resume move-out**, and confirmed `3/5`, note, and `Final label · Manager override` (`Damage`) survived reload.
- **Open decision note:** Per [PLAN.md open decisions](../PLAN.md#open-decisions), exporting a report with explicitly uninspected `#26` remains pending approval; the server currently requires all 26 rows rated before report generation (`require_all_rated=True`).

### Walkthrough 2 — Airplane mode, kill halfway, reopen, finish manually & double lost-ACK reconnect
- **Automated HTTP + P6 Storage/SyncEngine status:** **PASS**
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE** (see `DEF-09`)
- **What was executed and verified:**
  - Cached `b3-103` (`Cedar & Finch · 103`) locally, disconnected network, started move-out, captured a Q1 JPEG (`p9-w2-photo-1`) and 48-byte PCM WAV (`p9-w2-voice-1`), and rated item 1 (`1/5`, unsafe) offline.
  - Simulated full process kill and restart by instantiating a brand-new `LocalRepository` over persisted state and binary stores; confirmed partial ratings, photo bytes, and voice bytes all survived intact.
  - Completed remaining items manually offline and queued `finish` with item 1 selected (`replace`).
  - Reconnected through `phoneTransport` with injected lost acknowledgements after server acceptance of both `PUT /v1/inspections/...` and `POST .../finish`. After reconnect retries: `pendingCount: 0`, `conflictCount: 0`, exactly **1** `Urgent` work order on the server, and both photo and voice blobs verified via `GET /v1/media/{id}`.

### Walkthrough 3 — Same unit number isolation (`103`), delayed Room AI & mid-flight manual edit
- **Automated HTTP + Room AI reconciliation status:** **PASS**
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE**
- **What was executed and verified:**
  - Selected two distinct buildings sharing display unit number `103`: `b1-103` (`Alder Place · 103`) and `b2-103` (`Marigold Lofts · 103`).
  - Uploaded Entrance photo to `b1-103`, saved revision 1, started a delayed Room AI request (`purpose: "rating"`, 400ms delay), immediately saved a manual human edit (`rating: 2`) on `b1-103` (advancing to revision 2), and edited `b2-103` (`rating: 5`).
  - Confirmed server rejected the delayed Room AI response with **HTTP 409**; confirmed client `reconcileRoomAIResponse` rejected a cross-unit payload aimed at `b2-103`; confirmed both `103` units retained their exact manual ratings (`2` and `5`).

### Walkthrough 4 — Cancel dialogs, mixed room selection, zero repairs, Skip, dialer & failed send
- **Automated HTTP + Mobile models + Browser status:** **PASS**
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE**
- **What was executed and verified:**
  - **Skip AI confirmation (live browser, `390×844` on `Harbour Mews · 406`):** Tapping `Skip AI` opened `"Are you sure you want to skip AI and enter ratings manually?"`; tapping `Cancel` kept the user in Capture; confirming `Skip AI` advanced to Review (`0 of 26 rated`).
  - **Mixed room selection & replace confirmation (`repairsModel`):** Single Entrance item toggle yielded room state `mixed`; tapping the `mixed` room selected all (`checked`); tapping `checked` cleared all (`empty`); applying AI suggestions after manual edits returned `needsConfirmation: true` without altering manual selection until explicitly confirmed, and remained blocked offline (`reason: "offline"`).
  - **Zero repairs finish (`b4-103`):** Finishing with `selectedItemIds: []` returned `workOrderId: null` and left 0 work orders for `b4-103`.
  - **Failed send & dialer (`b3-103`):** Simulated mail transport rejection (`HTTP 502`) left the work order at `Pending contractor contact` and kept inspection completion intact (`GET /completion` returned `200`). Unit tests verified `buildTelUri` strips/validates numbers and `openSystemDialer` invokes `tel:` without marking contact sent.

### Walkthrough 5 — Unclear photo retake, AI email draft, timeout reconcile, 2x reply replay & estimate review
- **Automated HTTP + `I1` client vs `I2` server status:** **PARTIAL FAIL** (**Blocked by `DEF-01`–`DEF-05`**)
- **iOS / Android physical status:** **BLOCKED** (by `DEF-01`–`DEF-05` + hardware run)
- **What passed:**
  - `I1` `emailApi` talking to live `I2` `/v1/mail/drafts*` on `b2-103`: creating draft without photos triggered `retake_required` on `/ai-draft`; uploading a clear Q1 retake photo via `PUT /v1/media/...` and saving via `POST /v1/mail/drafts/{id}/photos` cleared the gate; `/ai-draft` with `applyToDraft: false` returned `ready` without mutating the draft; injecting `timeout_after_accept` produced HTTP `504` (`deliveryState: "uncertain"`), and `POST .../reconcile` confirmed single delivery (`deliveryState: "sent"`) and moved the work order to `Awaiting estimate`.
  - Live `I2` `/v1/replies/*` endpoints: replaying the signed inbound contractor reply webhook twice returned the same `replyId`, created exactly **1** inbound message and **1** notification delivery; `POST .../analyze` extracted itemized CAD amounts while keeping HST and overall lump sum unallocated in `separate[]`; saving a manual `$295.00` CAD (`29500` cents) price via `PUT .../estimates` moved the order to `Estimate received`, and re-running `/analyze` preserved the manual `29500` cents untouched.
- **What failed (Blocker integration gap):**
  - Calling `I1`'s `mobile/api.ts` `workApi` directly against `I2`'s `server/api.py` failed on **all 5 P4 reply/thread endpoints with HTTP 404** (`DEF-01`–`DEF-05`), plus `workApi.history` returned an unwrapped `{events: [...]}` object (`DEF-06`). Opening any live reply thread, marking it read, analyzing estimates, or saving CAD prices fails end-to-end until `I1` aligns `mobile/api.ts` with `shared/README.md`.

### Walkthrough 6 — Cross-year reschedule, local reminders, completion sync, D6 XLSX & duplicate workbook import
- **Automated HTTP + P6/P7/P8 status:** **PASS** (with client history/notification caveats `DEF-06`, `DEF-10`, `DEF-15`)
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE**
- **What was executed and verified:**
  - Rescheduled `b1-101` (`Alder Place · 101`) Move-in from `2026-12-29` across the month/year boundary to `2027-01-01` through `LocalRepository.saveTaskEdit` + `SyncEngine.syncNow` (`PUT /v1/tasks/T0001 -> 200`).
  - Verified both server (`GET /v1/tasks/reminders`) and mobile (`moveReminders` + `reconcileReminders` in `America/Toronto`) replaced `2026-12-28`/`2026-12-29` with previous local day `2026-12-31` and move day `2027-01-01`.
  - Completed `b1-101` Move-in on `2027-01-01`, replayed `POST .../finish` twice, and re-ran `POST /v1/exports/jobs/run`: obsolete reminders for `b1-101` disappeared (`0` remaining on both server and device alert adapter); exactly **1** `completion_workbook` XLSX and **1** `monthly_rollup` XLSX (`2027-01`) existed and downloaded with valid `PK` headers.
  - Imported `demo/sample.xlsx` twice via `POST /v1/workbooks/imports` (`move_in_baseline`): first returned `HTTP 201`, second returned `HTTP 200` with `duplicate: true`, and `maple-210`'s baseline (`26` items) and earlier Walkthrough 1 report remained intact.

### Walkthrough 7 — D4 multi-select Home filters, same-task matching, one card per unit & independent Inbox
- **Automated Mobile Logic + Live Browser (`390×844`, `360×800`, `320×568`) status:** **PARTIAL PASS** (see `DEF-08`, `DEF-13`)
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE**
- **What was executed and verified:**
  - Verified synthetic unit with an overdue repair (`2026-12-20`) + upcoming move-out (`2027-01-10`): visible under `Move-in` + `Move-out`, **disappeared** when adding `Overdue`, and restored on `Clear filters`. Confirmed 1 card per apartment (`193` open units on bundled data; `194` with synthetic unit) and independent Inbox replies (`24` sample replies unaffected by Home filters).
  - Verified live in browser (`390×844`): Home loaded `193 open apartments`; `Move-in` + `Move-out` filtered queue; adding `Overdue` narrowed further; `Clear filters` restored `193 apartments`; Inbox `Moves`, `Replies` (`By property`/`All messages`, `Urgency`, `Price: Low`, `Price: High`), and `Work updates` functioned and tapped through to `Orchard Walk · Unit 305`.
  - **Live UI defect reproduced (`DEF-08`):** After adding undated To-do `"Check mailbox lock"` on `Maple Court · 210` and filtering Home Urgency → `Undated`, the apartment appeared under section header **`"Upcoming"`** instead of **`"Undated"`**.

### Walkthrough 8 — D5 Skip room AI, manual notes, reconnect 0-AI boundary & explicit label suggestions
- **Automated HTTP + Clean-Origin Browser (`390×844`) status:** **PASS**
- **iOS / Android physical status:** **PENDING PHYSICAL DEVICE**
- **What was executed and verified:**
  - On `b5-103`, saved manual review notes after Skip AI and checked server AI counters: `label_ai_calls: 0`, `room_ai_calls: 0`.
  - Triggered explicit `POST /v1/inspections/{id}/suggestions` (`purpose: "label"`, `evidenceIds: []`, `itemIds: ["2"]`): `label_ai_calls` incremented to `1`, `room_ai_calls` stayed `0`.
  - Reloaded draft: unentered item `#4` stayed `state: "pending"` with `rating: null`; human decision on `#3` (`damage`) survived; suggestion on `#2` remained unapplied (`finalLabel: null`) awaiting manager confirmation.
  - Confirmed live in browser on `http://localhost:8081` (`Maple Court · 210`): Skip AI → manual notes → explicit **Suggest labels from notes** → manager override → reload persistence with 0 console errors.

---

## 4. Defect Register

| ID | Severity | Owner | File(s) | Summary & Verified Evidence |
| --- | --- | --- | --- | --- |
| **DEF-01** | **Blocker** | `I1` | `mobile/api.ts:12,21` | `workApi.thread` calls `GET /v1/threads/{threadId}` instead of I2's `GET /v1/replies/threads/{threadId}`. Live HTTP returned **404**. Blocks opening live contractor reply threads from Inbox/Apartment. |
| **DEF-02** | **Blocker** | `I1` | `mobile/api.ts:12,18-19` | `workApi.acknowledge` calls `POST /v1/threads/{threadId}/replies/{replyId}/read` instead of I2's `POST /v1/replies/threads/{threadId}/messages/{replyId}/read`. Live HTTP returned **404**. |
| **DEF-03** | **Blocker** | `I1` | `mobile/api.ts:12,25-26` | `workApi.analyze` calls `POST /v1/threads/{threadId}/analyze` with `{ replyId }` instead of I2's `POST /v1/replies/threads/{threadId}/messages/{replyId}/analyze`. Live HTTP returned **404**. Blocks "Analyze estimate". |
| **DEF-04** | **Blocker** | `I1` | `mobile/api.ts:12,27-28` | `workApi.save` calls `PUT /v1/threads/{threadId}/estimates` instead of I2's `PUT /v1/replies/threads/{threadId}/estimates`. Live HTTP returned **404**. Blocks saving CAD estimates. |
| **DEF-05** | **High** | `I1` | `mobile/api.ts:17` | `workApi.readReplyIds` calls `GET /v1/replies/read` (expecting `string[]`) instead of I2's `GET /v1/replies/read-ids` (returning `{ replyIds: string[] }`). Reproduced live on every browser sync cycle (`GET /v1/replies/read 404`). |
| **DEF-06** | **High** | `I1` | `mobile/api.ts:16` | `workApi.history` returns the raw `{ events: HistoryEvent[] }` envelope instead of unwrapping `.events`. Because `mobile/work.ts:397` checks `if (!page.length) break`, history never caches and live browser logs showed `GET /v1/tasks/history?after=0&limit=100` repeating indefinitely with `after=0`. |
| **DEF-07** | **High** | `P6` / `I1` | `mobile/storage.ts:3308-3313`, `mobile/sync.ts:927-942` | When a local `inspection_upsert` conflict hits a server where the draft returns `404` (e.g., server reset/reseed), `reconcileConflict` throws `MISSING_SNAPSHOT` on **both** `accept_server` and `keep_local`. Reproduced live in browser on **Sync and reminders**: clicking `"Discard edits and use server copy"` displayed `"Could not sync. Your local copy is still available."` and permanently stranded the unit's queue. |
| **DEF-08** | **Medium** | `I1` | `mobile/App.tsx:690-704` | Home `homeSections` defines only 4 groups (`Unsafe`, `Overdue`, `Due today`, `Upcoming`), collapsing `Undated` tasks under the **`Upcoming`** header instead of a dedicated **`Undated`** section required by D4. Reproduced live in browser with an undated To-do on `Maple Court · 210`. |
| **DEF-09** | **High** | `I1` / `M2` / `P5` | `mobile/native.ts:23`, `mobile/media.ts:183`, `mobile/voiceModel.ts:660` | Expo SDK 54 `expo-file-system` v19 `File.create()` defaults to `overwrite: false` and throws if the file already exists. `NativeFileBinaryStore.writeBytes`, `storePhoto`, and `storeVoiceBytes` call `file.create()` without `{ overwrite: true }`, risking native iOS/Android failures during interrupted-write retries or preview re-hydration in `openVisit`. |
| **DEF-10** | **Medium** | `I1` | `mobile/native.ts` | `Notifications.setNotificationHandler(...)` is not registered. On iOS and Android, scheduled D4 local move reminders will not display when the app is foregrounded. |
| **DEF-11** | **Medium** | `M2` / `I1` | `mobile/Capture.tsx`, `mobile/Workspace.tsx`, `mobile/App.tsx:552` | (a) `ImagePicker.getPendingResultAsync()` is not wired to recover camera captures if Android kills `MainActivity` under memory pressure. (b) Move-in (`App.tsx:552`) only offers `launchImageLibraryAsync` (`Attach photo`) with no `Take photo` camera option, unlike Move-out (`Capture.tsx`). |
| **DEF-12** | **Medium** | `I1` / Owners | `mobile/app.json`, `mobile/Workspace.tsx:55` | `app.json` omits `ios.bundleIdentifier` and `android.package` (required for native dev builds / `expo prebuild`), and omits dev-transport guidance for iOS ATS / Android 9+ cleartext HTTP restrictions when pointing `EXPO_PUBLIC_API_URL` at a LAN IP. Native move alerts also stay inactive unless `EXPO_PUBLIC_BUILDING_ZONES` covers every building and `EXPO_PUBLIC_REMINDER_TIME` is set. |
| **DEF-13** | **Low** | `I1` | `mobile/App.tsx:706-709,865` | (a) Top-right status pill shows `shortDate(asOf)` (`Dec 29`) while Home urgency uses live device date `unit.localDay` (`Dec 30`), causing Dec 29 due tasks to rank `Overdue` next to a `Dec 29` pill. (b) Floating tab dock Inbox unread badge counts only `Replies`, omitting unread `Moves` reminders and `Work updates`. |
| **DEF-14** | **Low** | `P2` / `P1` / `I1` | `mobile/Contractors.tsx`, `mobile/Repairs.tsx`, `mobile/Inbox.tsx`, `mobile/Review.tsx` | At `320×568` compact width, Contractors `Add contractor` modal wraps `"Save contractor"` onto two left-aligned lines with tight top padding while `"Cancel"` stays centered. Also retaining I1 narrow-width notes: `Repairs` header `Save draft` crowding, `Inbox` tab accessible names, and disabled `Review` button ARIA role. |
| **DEF-15** | **Low** | `I1` / `P8` | `mobile/App.tsx`, `mobile/Workspace.tsx` | Server `I2` exposes D6 Excel artifact downloads (`GET /v1/exports/artifacts`) and P8 workbook import preview/commit (`POST /v1/workbooks/imports*`), but no mobile screen surfaces Excel import or export downloads yet (API-only). |

---

## 5. Physical Device Execution Checklists (iOS & Android)

Execute these checks on real hardware (one physical iPhone running iOS 17+ and one physical Android phone running Android 13+) **after** `I1` resolves `DEF-01`–`DEF-10` and `I1` + `I2` are merged together. Point `EXPO_PUBLIC_API_URL` at a reachable HTTPS or LAN development API URL (never loopback `127.0.0.1` on a phone), and configure `EXPO_PUBLIC_BUILDING_ZONES` and `EXPO_PUBLIC_REMINDER_TIME` for D4 device alert testing.

### 5.1 Pre-flight Build & Permissions

| Check | iOS (Physical) | Android (Physical) | Expected behavior |
| --- | --- | --- | --- |
| Fresh native dev build (`expo prebuild` / dev client) | PENDING | PENDING | Launches cleanly, connects to `/v1/health`, loads 241 fictional apartments without redbox/warnings. |
| Camera permission **Deny** (`Capture.tsx`) | PENDING | PENDING | Shows plain-language denial notice; manual ratings, notes, and photo library remain usable. |
| Camera permission **Allow** + retake photo | PENDING | PENDING | Captures photo into app-owned `Paths.document`, shows preview, survives restart, uploads with verified SHA-256. |
| Android low-memory `MainActivity` kill ("Don't keep activities") | N/A | PENDING | Verify camera return preserves captured photo (currently flagged in `DEF-11`). |
| Microphone permission **Deny** (`Voice.tsx`) | PENDING | PENDING | Shows plain-language denial notice; manual entry and audio file attach remain usable. |
| Microphone permission **Allow** — record, playback, stop, cancel (`expo-audio`) | PENDING | PENDING | Records `.m4a` clip, plays back cleanly, releases `AVAudioSession` on iOS (silent switch respected) and `MediaRecorder` on Android; survives app restart. |
| Notification permission **Deny** (`Sync and reminders`) | PENDING | PENDING | Shows `"Alerts disabled. Check the Inbox for updates."`; in-app Inbox `Moves` reminders remain visible (D3). |
| Notification permission **Allow** + foreground & background alert tap | PENDING | PENDING | Local reminders schedule for previous local day and move day; tapping an alert deep-links to its apartment (verify `DEF-10` fix for foreground presentation). |

### 5.2 Platform-Specific Acceptance Walkthrough Execution

| Walkthrough | iOS (Physical) | Android (Physical) | Device-specific verification steps |
| --- | --- | --- | --- |
| **W1** Demo + 3 photo pairs + HTML report | PENDING | PENDING | Complete Entrance on `Maple Court · 210` with camera/attached photo pairs, tap **Suggest labels from notes**, override 1 label, force-quit & relaunch to verify override, export HTML report, enable Airplane Mode, and open the saved report offline in Safari/Files (iOS) and Chrome/Files (Android) verifying 3+ photo pairs render. |
| **W2** Airplane mode + force-kill + double lost-ACK reconnect | PENDING | PENDING | Enable OS Airplane Mode halfway through a room, take photo + voice note, swipe-kill the app from OS app switcher, relaunch in Airplane Mode, finish manually, disable Airplane Mode while dropping ACKs on proxy/server, verify 0 duplicates and single work order. |
| **W3** Same unit number (`b1-103` vs `b2-103`) + delayed Room AI | PENDING | PENDING | Trigger Room AI on `Alder Place · 103`, edit manually and switch to `Marigold Lofts · 103` before response returns; confirm neither unit receives stale or cross-unit advice. |
| **W4** Dialog cancels, mixed rooms, zero repairs, Skip, dialer, failed send | PENDING | PENDING | Cancel both Skip AI and Replace-selection modals; tap **Call** on a fictional contractor and confirm OS dialer opens with number only; cancel dialer and confirm work order stays `Pending contractor contact`; test failed send and hardware Back button on Android across all 4 stages. |
| **W5** Photo retake, AI email, timeout reconcile, 2x reply, estimates | PENDING | PENDING | Requires `DEF-01`–`DEF-05` fix. Attach `neg-01-unclear-dark.jpg`, observe retake loop, retake clear photo, inspect attachment preview, confirm send/reconcile, replay inbound reply twice, tap Inbox unread reply, tap **Analyze estimate**, confirm lump sum stays unallocated, save manual CAD price, re-analyze and confirm manual price survives. |
| **W6** Cross-year reschedule, local reminders, completion & D6 XLSX | PENDING | PENDING | Reschedule `b1-101` across month/year boundary, verify OS scheduled notifications for previous local day and move day, complete inspection, sync, confirm obsolete OS alerts cancel, verify 1 completion XLSX + 1 monthly roll-up XLSX open cleanly in mobile Excel/Numbers/Sheets, and confirm duplicate import leaves baseline intact. |
| **W7** D4 Home filters, tab persistence & Inbox | PENDING | PENDING | Combine `Move-in` + `Move-out` + `Overdue`, switch tabs and open/close an apartment confirming filters persist, test `Undated` section header after `DEF-08` fix, clear filters, and open an Inbox reply. |
| **W8** D5 Skip AI + manual notes + reconnect 0-AI boundary | PENDING | PENDING | Confirm Skip AI, enter notes offline, reconnect and foreground app twice checking server logs for 0 AI calls, then tap **Suggest labels from notes** and confirm only declined items receive suggestions while blank items stay blank and human edits survive. |

### 5.3 Accessibility, Ergonomics & Display Checks

| Check | iOS (Physical) | Android (Physical) | Verification criteria |
| --- | --- | --- | --- |
| Dynamic Type / Font scaling (`130%`–`150%`) | PENDING | PENDING | No overlapping headers, clipped labels, or unreachable sticky primary actions across Home, Capture, Review, Repairs, Contractors, and Inbox. |
| Small-screen portrait (`iPhone SE` / `320dp` Android) | PENDING | PENDING | Verify `DEF-14` fixes on Contractors add modal and Repairs header; confirm all touch targets remain >= `44pt` / `48dp`. |
| Screen reader (`VoiceOver` / `TalkBack`) | PENDING | PENDING | All tabs, filter pills, room accordions, rating controls, status badges, and modals announce clear labels and disabled/selected states. |
| Keyboard avoidance & dismissal | PENDING | PENDING | Note fields in Capture/Review, To-do date inputs, Contractor add modal, Email composer, and Thread CAD inputs scroll cleanly above the soft keyboard without hiding Save buttons. |
| Hardware Back button (Android) & swipe-back (iOS) | PENDING | PENDING | Hardware Back on Android steps backward cleanly (`Repairs` → `Review` → `Capture` → saves draft → `Unit` → `Home`) without losing unsaved edits. |

---

## 6. How to Reproduce Verification

1. **Starter & P9 report integrity checks (on `work/P9` / `main`):**
   ```sh
   python3 demo/check.py
   python3 -m unittest server.test_starter demo.test_device_tests -v
   cd mobile && npm run typecheck && npm test
   ```
2. **Combined `I1 + I2` full-stack verification (in a temporary clean merge of `origin/work/I1` and `origin/work/I2`):**
   - Install `server/requirements.txt` (`Flask`, `openpyxl`) in a Python 3.10+ virtual environment and run `python -m unittest discover -s server -v`.
   - In `mobile/`, run `npm ci`, `npm run typecheck`, `npm test`, and `npx expo export --platform web --platform ios --platform android`.
   - Start `python -m server.api` on `127.0.0.1:8000` (with test provider doubles for Walkthroughs 1, 3, 5, 6, 8) and serve the exported web build on `127.0.0.1:8081` or `localhost:8081` at `390×844`, `360×800`, and `320×568` viewports.
   - Re-run `python3 -m unittest demo.test_device_tests -v` on the merged `I1 + I2` tree to verify that `DEF-01`–`DEF-06` route/envelope parity checks pass once `I1` updates `mobile/api.ts`.
