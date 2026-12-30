# P9 • Device and acceptance verification

**December 30, 2026 · P9-handoff · Tested through `69ea527`**

**Code ready for review. Physical sign-off pending.** The integrated branch addresses DEF-01 through DEF-15. The original report at `2241bdf` tested a pre-merge snapshot. Its four blocking reply failures no longer reproduce. The [integration log](../handoffs/final-merge.md) identifies the fixes on main. The [P9 handoff](../handoffs/P9.md) records the follow-up commits.

## 1. Test environment and results

A clean Git archive used macOS on Apple silicon, Python 3.13.14, Flask 3.1.3, openpyxl 3.1.5, Node 24.10.0 and the locked Expo SDK 54 dependencies. Tests used temporary databases and fictional records.

| Check | Result |
| --- | --- |
| Judging sample | Passed. Seven rooms and 26 items. 18 worse, one better, five unchanged, two uncomparable. |
| Python | 224 server tests and four P9 checks passed. The route check now fails if a required endpoint disappears. |
| Mobile | Strict TypeScript and 139 tests passed with zero skips. |
| Expo export | Web JavaScript and both Android and iOS Hermes bundles built. |
| Phone-sized web | Headless Chrome and WebKit passed the compact-screen checks at 320×568, 360×800 and 390×844. Each run used a fresh database and browser context. |
| Integrated web | Chrome at 390×844 exercised the local Flask API with fake mail, webhook, alert and label providers. No live delivery or model service was used. |
| Native | **PENDING PHYSICAL DEVICE** on both platforms. This checkout had no usable Xcode simulator, Android SDK or connected test target. Native adapter tests used doubles. No signed application was installed. |

## 2. Approved decisions

| Decision | Evidence | Remaining device check |
| --- | --- | --- |
| **D1** | All three exports and the local Expo web client passed. | Install and launch both native builds. |
| **D2** | An uninspected item retains a reason and no score. Review blocks progress until all current items have ratings. A missing historical score stays optional. | Check restart, focus and screen reader feedback. |
| **D3** | Moves, Replies and Work updates have independent counts. A duplicated inbound event led to one message and one notification callback. Its thread opened and the read receipt persisted. | Test cold and warm alert taps. |
| **D4** | Same-task filters, one card per apartment, Undated, building-local day boundaries and reminder replacement passed. | Verify OS scheduling, presentation and cancellation. |
| **D5** | Skip, save and reload produced zero label calls. One explicit tap produced one request. A manual override survived reload. | Repeat offline and after native foregrounding. |
| **D6** | Finish replay left one completion workbook and one monthly roll-up. Both files reopened and matched their expected checksums. Regeneration with unchanged inputs produced identical bytes. | Open both files in a phone spreadsheet viewer. |

## 3. Acceptance walkthroughs

The following results cover the [eight walkthroughs](../PLAN.md#acceptance-walkthroughs) at the layers named. Section 5 tracks physical execution separately.

### Walkthrough 1 — Baseline, correction and portable report

The demo and API tests verified room order, the missing baseline on item 22, the rating gate, three photo pairs, a corrected suggestion and an immutable HTML download. Chrome retained a manual Damage override after a reload. The label provider was a test double. Keep the organizer's snow-covered item 26 unscored. Use a separate fully rated visit for export while the [report proposal](../PLAN.md#open-decisions) remains pending.

### Walkthrough 2 — Offline restart and lost acknowledgements

Storage and sync tests reopened persisted drafts with photo and voice evidence, retried lost acknowledgements and checked for duplicate orders. A confirmed missing draft allowed either explicit discard or a revision-zero restore with cached evidence uploaded first. A failed lookup preserved the local changes. The native adapter test wrote each of the three file types twice.

### Walkthrough 3 — Matching unit numbers and delayed AI

Mobile tests rejected a delayed room response after an edit or a switch between apartments with the same display number. API tests rejected stale revisions. The manager's saved decision survived.

### Walkthrough 4 — Cancel, repairs and contact

Both browsers exercised Cancel and Confirm on Skip AI, manual ratings, Review, Repairs and Back. Tests covered mixed room selection, replacing suggestions, zero repairs, Skip, dialer intent and failed delivery. The inspection stays complete when contact fails.

### Walkthrough 5 — Replies and estimates

The API and mobile tests covered missing-photo retakes, attachment preview and a timeout after simulated provider acceptance. In Chrome the urgent reply appeared without scrolling. Opening, marking read, analyzing and saving returned HTTP 200. The CAD 96.62 total stayed unallocated. A manual CAD 295.00 item estimate survived another analysis. The server received the same inbound event twice and stored one reply.

### Walkthrough 6 — Rescheduling, reminders and Excel

Tests covered the local December 31 and January 1 reminder pair, obsolete alert cancellation, repeated finish, duplicate import and monthly replacement. Chrome displayed both active download links under **Sync and reminders**. Each download passed checksum verification and reopened with the expected sheets. A second generation over two seconds later produced identical completion and monthly files.

### Walkthrough 7 — Filters and Inbox

Chrome retained Move-in, Move-out and Overdue across a trip to Inbox. Clearing filters and selecting Undated listed the new Maple Court to-do under its own heading. Tests verified that an overdue repair cannot qualify a future move. Both reply views use the linked work order and building date when ranking urgency.

### Walkthrough 8 — Explicit suggestions after Skip AI

In Chrome, Skip AI, a manual note, Save draft and reload left the label call count at zero. Tapping **Suggest labels from notes** raised it to one. After selecting Damage, saving and reloading again, the selection remained checked and Save & Next stayed disabled for the remaining blank items. Sync tests separately covered reconnect and foreground events.

## 4. Defect register

| Finding | Original severity | Current result |
| --- | --- | --- |
| **DEF-01** | Blocker | Thread GET opens the selected live conversation under `/v1/replies/threads`. |
| **DEF-02** | Blocker | The message read POST returned a receipt for the selected reply. |
| **DEF-03** | Blocker | The message analysis POST returned per-item and unallocated amounts. |
| **DEF-04** | Blocker | The thread estimates POST saved the reviewed CAD price. |
| **DEF-05** | High | Read refresh requested `/v1/replies/read-ids` and unwrapped `replyIds`. |
| **DEF-06** | High | The client unwrapped `events`. History advanced from cursor 0 through 204, 205 and 206 in the browser run. |
| **DEF-07** | High | Recovery tests passed for keep, discard and unrelated HTTP failures. |
| **DEF-08** | Medium | The live Home queue displayed a separate Undated group. |
| **DEF-09** | High | Evidence, photo and voice writes passed simulated file retries. Native persistence remains pending. |
| **DEF-10** | Medium | The foreground handler requested banner and list presentation. OS delivery remains pending. |
| **DEF-11** | Medium | Move-in exposes camera and library actions. A simulated Android result returned once to the original item and action. Device recovery remains pending. |
| **DEF-12** | Medium | Both demo identifiers are present in [app.json](../mobile/app.json). [Setup](../README.md#configuration) covers transport and reminder settings. Native installation remains pending. |
| **DEF-13** | Low | Header used the current day. The fresh Inbox badge showed 58 unread across 34 reminders and 24 replies. The live fixture also included unread work updates. |
| **DEF-14** | Low | In both browser engines at 320×568, Save contractor fit on one line in a 158×48 button. Repairs showed full status and Save draft. Inbox tabs exposed names and selected state without overflow. Review buttons exposed disabled state until all 26 items were rated. Native accessibility remains pending. |
| **DEF-15** | Low | Active Excel downloads are available on mobile. Import preview and commit remain [API operations](../shared/README.md#workbook-imports-and-d6-excel-exports). |

## 5. Physical Device Execution Checklists (iOS & Android)

Use a physical iPhone running iOS 17+ and a physical Android phone running Android 13+. Record the commit, device model, OS version, local test time and observed result for each run. Leave unexecuted rows pending. Use [private development settings](../README.md#configuration) with a reachable API origin, building zones and a reminder time. Use fictional data and local provider doubles. Never place a call or send real mail.

### 5.1 Pre-flight Build & Permissions

| Check | iOS (Physical) | Android (Physical) | Expected behavior |
| --- | --- | --- | --- |
| Fresh native dev build (`expo prebuild` / dev client) | PENDING | PENDING | Launch without errors. Connect to `/v1/health` and load 241 fictional apartments. |
| Camera permission **Deny** (`Capture.tsx`) | PENDING | PENDING | Check the denial message. Enter a rating and a note, then attach a library photo. |
| Camera permission **Allow** + retake photo | PENDING | PENDING | Take and retake a photo on both move types. Check its preview, restart the app and verify the uploaded bytes. |
| Android low-memory `MainActivity` kill ("Don't keep activities") | N/A | PENDING | Interrupt a capture. Retry the same camera action for the original item and date. Recover the photo once. Check that another unit or item cannot claim it. |
| Microphone permission **Deny** (`Voice.tsx`) | PENDING | PENDING | Check the denial message. Verify manual entry and available file attachment controls. |
| Microphone permission **Allow** — record, playback, stop, cancel (`expo-audio`) | PENDING | PENDING | Record a clip, play it and cancel a second recording. Check that the microphone is released and that the saved clip survives restart. |
| Notification permission **Deny** (`Sync and reminders`) | PENDING | PENDING | Check for the alerts-disabled message and confirm that Inbox still lists the move reminders. |
| Notification permission **Allow** + foreground & background alert tap | PENDING | PENDING | Check foreground and background delivery on both scheduled days. Tap an alert to open the correct apartment. |

### 5.2 Platform-Specific Acceptance Walkthrough Execution

| Walkthrough | iOS (Physical) | Android (Physical) | Device-specific verification steps |
| --- | --- | --- | --- |
| **W1** Demo + 3 photo pairs + HTML report | PENDING | PENDING | Use a fully rated fictional visit with three dated photo pairs. Request note labels, override one and confirm it survives restart. Download the report and open it offline. Verify the override and all three photo pairs. |
| **W2** Airplane mode + force-kill + double lost-ACK reconnect | PENDING | PENDING | Enable airplane mode halfway through a room. Add a photo and voice note. Force-quit, reopen offline and finish manually with one repair. Drop the first save and finish responses after server acceptance. Reconnect twice and verify one inspection, one order and one copy of each file. |
| **W3** Same unit number (`b1-103` vs `b2-103`) + delayed Room AI | PENDING | PENDING | Delay Room AI on Alder Place 103. Edit manually and switch to Marigold Lofts 103 before the response returns. Check both units for stale or misdirected advice. |
| **W4** Dialog cancels, mixed rooms, zero repairs, Skip, dialer, failed send | PENDING | PENDING | Cancel Skip AI and Replace selection. Check mixed selection and a separate zero-repair finish. On an order with repairs, try Skip, open the dialer and cancel before calling. Simulate a failed send. Confirm the order stays pending. |
| **W5** Photo retake, AI email, timeout reconcile, 2x reply, estimates | PENDING | PENDING | Start with `neg-01-unclear-dark.jpg` and retake a clear photo. Preview the attachment, simulate a delivery timeout and reconcile. Replay the same inbound reply twice. Expect one alert and one message. Analyze the estimate, leave the total unallocated and save a manual price. Reanalyze and verify the price. |
| **W6** Cross-year reschedule, local reminders, completion & D6 XLSX | PENDING | PENDING | Reschedule `b1-101` across New Year. Verify both local alert dates, complete the inspection and sync twice. Check that obsolete alerts disappear. Open the one completion file and one monthly roll-up. Repeat the API import and verify the original baseline. |
| **W7** D4 Home filters, tab persistence & Inbox | PENDING | PENDING | Combine Move-in, Move-out and Overdue. Switch tabs and open an apartment. Confirm filters persist and only same-task matches appear. Check the Undated group, clear filters and open a reply. |
| **W8** D5 Skip AI + manual notes + reconnect 0-AI boundary | PENDING | PENDING | Confirm Skip AI and enter notes offline. Reconnect and foreground twice. Expect zero model requests until tapping Suggest labels from notes. Check that only declines receive suggestions and blank items and human edits are preserved. |

### 5.3 Accessibility, Ergonomics & Display Checks

| Check | iOS (Physical) | Android (Physical) | Verification criteria |
| --- | --- | --- | --- |
| Dynamic Type / Font scaling (`130%`–`150%`) | PENDING | PENDING | Look for overlapping headers, clipped labels and unreachable actions across Home, Capture, Review, Repairs, Contractors and Inbox. |
| Small-screen portrait (`iPhone SE` / `320dp` Android) | PENDING | PENDING | Check the contractor form and Repairs header. Measure touch targets against 44 pt on iOS and 48 dp on Android. |
| Screen reader (`VoiceOver` / `TalkBack`) | PENDING | PENDING | Check the names and selected, expanded or disabled states of tabs, filters, room headers, ratings, actions and dialogs. |
| Keyboard avoidance & dismissal | PENDING | PENDING | Edit a note, to-do date, contractor, email and CAD price. Verify the keyboard can be dismissed and Save stays reachable. |
| Hardware Back button (Android) & swipe-back (iOS) | PENDING | PENDING | Test Android Back and available iOS back gestures. Check Repairs → Review → Capture → apartment → Home. Verify a room closes before leaving Capture and no unsaved changes are lost. |

---

## 6. Reproduce the checks

Use the [setup instructions](../README.md#run-locally) with a fresh checkout and the Python environment active. Run the following from the repository root.

```sh
python demo/check.py
python -m unittest discover -s server -q
python -m unittest demo.test_device_tests -v
cd mobile
npm ci
npm run typecheck
npm test
npx expo export --platform web --platform ios --platform android
```

For the compact browser check, start the local API and web app. Use a fresh test database and browser profile per viewport. Open Contractors → Add contractor and scroll to the actions. Check the single-line labels, then cancel. Open Inbox → Replies, switch both modes and inspect tab names and selection. From Search open the featured walkthrough. Cancel Skip AI, then confirm it. Check Report and Save & Next while unrated. Rate every item in a separate fictional run, confirm both controls enable, advance to Repairs and verify the status, Save draft and Back.

The automated API scenarios in [test_api.py](../server/test_api.py) supply local doubles for provider-dependent flows. The [native tests](../mobile/native.test.ts) simulate Expo bindings. Record actual device results in section 5 before closing P9.
