# Inspection app • build plan

One manager, many apartments, two phone platforms. The manager can finish a walkthrough without a network connection and later see the same record at a desk. The manager decides the condition, final labels, repair list and costs. The tool never assigns liability or decides who pays.

## Build order

The brief scores usefulness, working demo, quality of AI use and clarity equally. Each is worth 25%. With a noon ET December 30, 2026 deadline, protect the first release before expanding it. The order below is a recommendation. The later work stays in scope.

| Milestone | A working result | Exit check |
| --- | --- | --- |
| 1. Walkthrough | Import the Move-in sheet, open Maple Court 210 by room, enter Move-out on a phone, attach a photo and resume edits. | Change the item count in a test copy. No screen assumes a fixed room list or 26 items. |
| 2. Review and report | Compare by item, request AI labels and reasons for declines, let a person correct them, then generate a portable report. | Match the [sample checks](demo/README.md), demonstrate a real override and open the saved report with three or more pairs of photos. |
| 3. Submission | Record all four judging steps, prepare the run note and review the entire Git history for anonymity. | Reproduce from a clean checkout, verify public links before the deadline, then freeze. |
| 4. Full manager workflow | Add remaining navigation, repairs, contractor contact, replies, estimates, media AI, reminders, offline sync and Excel history. | Run the end-to-end cases below on Android and iOS. Develop separately from any frozen submission. |

If time remains before recording, show one useful extra after the four steps. My pick is an urgent work list with the missing smoke alarm and loose railing. The report should be accessible independently of contractor work.

## Approved decisions

**D1 · Approved December 29.** Expo / React Native with TypeScript for Android, iOS and a phone-sized web demo. Python API with SQLite. The starter uses Flask and keeps files on the server behind the API.

**D2 · Confirmed December 29.** “Not inspected” can be recorded with a reason. It has no numeric score. On Review, ask the manager to inspect and rate that item to continue. Highlight it, offer “Rate item” and “Save draft”, and keep Save & Next disabled until every current item is rated. Never require a new score for a missing historical baseline. If a manager later rates an item, retain the original observation and date separately.

**D3–D6 · Approved December 29, 2026.** These are implementation requirements. The [task list](TASKS.md) identifies the remaining work.

| ID | Approved behavior | Owners |
| --- | --- | --- |
| D3 | Use **Inbox** as the fourth tab. Combine move reminders, contractor replies and work updates. Each event opens its apartment or thread. | P4, P7 |
| D4 | Sort Home by urgency and support single or multiple categories. Remind the manager on the day before each move and on the move date, using the building's time zone. Cancel stale reminders after a date change or completion. | P7 |
| D5 | Add **Suggest labels from notes** to Review. When online, the manager can explicitly request suggestions even after skipping room AI. Skip, draft saves and reconnecting never trigger it. | M3, B3 |
| D6 | Create a new Excel workbook for **each completed inspection** and a **monthly roll-up**. Retry safely without duplicating files. Draft saves do not create exports. | P8 |

### Home filters and urgency (D4)

- Select one or more work types (Move-in, Move-out, Repair, Pending contact, To-do) and one or more urgency categories (Unsafe, Overdue, Due today, Upcoming, Undated). An empty group includes all its categories. Tap a selected option again to remove it. **Clear filters** restores the whole queue.
- Match any selected option within a group. Both groups must match the **same task**. For example, Move-in + Move-out with Overdue shows only overdue inspections of either kind. Pending contact is a subset of repairs. Unsafe work can also match a date category.
- Filter open tasks first. Show each apartment once, with its highest-priority matching task and count of additional matches. Sort Unsafe → Overdue → Due today → Upcoming → Undated. Break ties by earliest due time, then unit number and building. Preserve filters while navigating tabs and opening an apartment.
- Filtering Home only changes what the manager sees. It must never suppress reminders, hide Inbox events or change the apartment record.

## Open decisions

**Proposed report behavior for the workbook.** Make the comparison report available directly from the saved Review record. It can be finalized for the observation date after all rows are accounted for and all declines are reviewed, with explicit uninspected items shown as “Can't compare”. Exporting the report never advances the repair workflow, closes the inspection task or fills a missing score. This keeps the snow-covered floor unscored in the December 15 report and pending in the app.

Gemini is the selected AI provider. The server defaults to `gemini-3.1-flash-lite` and requires a private API key for live inference. The mail domain, hosting, retention window, exact reminder time and export columns remain open. Use only fictional data.

## Phone experience

Use four persistent, labeled bottom destinations at the top level. Preserve each tab's scroll and search state. Open an inspection as a focused stack with Back, progress, saved state and a sticky primary action. Returning to the apartment resumes the same draft.

| Destination | Content and action |
| --- | --- |
| Home | One card per apartment with work, ordered by the most urgent open task. Show the due date, reason, other pending count and a direct action such as “Resume move-out”. Include move-in, move-out, repairs, pending contact and general to-dos. |
| Search | Search local records by property, address and unit. Show building with unit number so two “210”s are distinct. Open dates, rooms, inspection history, paired evidence, reports, open tasks, contractor thread and item estimates. |
| Contractors | Search, add, edit and delete directory entries. Removing a contact preserves past correspondence and assignments. |
| Inbox (D3) | Unread reminders and replies link straight to the apartment, thread or estimate editor. Keep in-app events visible even if device alerts are disabled. |

Suggested visual direction is a warm white background, dark text, one teal action color, simple grouped lists and restrained dividers. Use legible labels with icons, large touch targets, text alongside status colors, screen-reader names and a visible offline/sync indicator. No dashboard charts are needed to start a walkthrough.

## The four stages

Both move-in and move-out use the apartment's checklist. A move-in establishes the baseline. A move-out compares against that tenancy's move-in. Never overwrite the earlier inspection.

1. **Capture by room.** Show rooms with covered/remaining counts. Open a room to take photos, record voice or do both. Attach evidence to the correct inspection and room immediately. Upload shows progress, retry and cancel. For every missing or uncertain item, list its name and request a targeted photo or a specific spoken observation. Resubmit only those items. Allow switching to manual entry at any time. “Skip AI” asks “Are you sure you want to skip AI and enter ratings manually?” Cancel stays put. Confirm keeps local evidence and advances without starting further AI. Offline, route directly to manual entry with local media capture available.
2. **Review.** Group all items by room, showing prior and current ratings, notes, evidence, any AI reason and editable labels. Show how many unresolved items remain and jump to the next one. Save & Next stays disabled while required ratings are missing, regardless of whether AI ran. D2 keeps an uninspected item in the draft and asks for its rating. Changing a rating recalculates the comparison and flags stale suggestions. When online, offer **Suggest labels from notes** for declined items, including after Skip AI. Never fill ratings through this action. Show only applicable labels. Save persists the manager's edits before advancing.
3. **Choose repairs.** Each item's checkbox updates its room's checked, mixed or empty state. Tapping a mixed or empty room selects all, tapping a checked room clears all. Show evidence-backed repair or replacement suggestions separately. Applying suggestions replaces the set. After any manual change ask “Are you sure? This will remove your selection.” Cancel leaves it intact. Disable the action offline or with no valid suggestions. Save & Next commits the inspection, updates the apartment, resolves the inspection task and queues the completion workbook once. No selection ends the workflow. Otherwise create one work order with the selected lines, initially “Pending contractor contact”.
4. **Contact a contractor.** List existing contractors, a bottom-right + to add one and Skip to leave the work order pending. Choosing a contact offers Call or Email. Call opens the system dialer with the number only. Opening the dialer, cancelling or leaving a draft does not prove contact. Email opens an editable recipient, subject, attachment preview and message. See [server responsibilities](server/README.md) for drafting, delivery and replies. Failure here never rolls back the inspection.

Once contacted, track awaiting estimate → estimate received → repair in progress → completed. Keep contact, quote and completion explicit. An estimate never marks a repair done. Apartment status is derived from all its open work, so one completed task cannot hide another.

## Comparison and AI boundaries

- Use the workbook scale of 5 excellent, 4 good, 3 fair, 2 poor, 1 unsafe. Compare integer ratings directly. Improvements count as changes. Equal scores retain notes and photos. Missing either rating means **Can't compare**, even with a compelling note.
- Only a decline is eligible for one of **Normal wear**, **Damage**, **Maintenance**. Use everyday aging, damage beyond ordinary use and landlord maintenance as the three categories. A low rating alone does not identify a cause. Move-in has no change label. Repair decisions are independent of these labels.
- Separate optional media-to-rating assistance from the comparison labeler. The latter can work from the confirmed scores, item age and notes without any photos. For the demo, obtain real tool suggestions with reasons for all 18 declines. No hard-coded labels or preloaded move-out answers.
- Scope each request to known items and evidence. Require structured output with item ID, supporting evidence reference, observation and uncertainty. Reject mismatched rooms, ambiguous speech, poor visibility, contradictions, invalid IDs or unsupported conclusions. A photo of an appliance says little about whether it runs. Abstain and ask for specific evidence. Never convert missing data to zero or trust a confidence number alone.
- Show suggestions and reasons beside the manager's choice. Keep the source, evidence revision, original suggestion and final decision separately. Late results must never overwrite edits. After a decline is resolved, show the final label in the report. Unresolved declines need human review before publishing.
- Before recording, review every explanation against the notes. Check a worn walkway, a leak from above and the ambiguous nail holes. Test wrong-room, missing-score and stale-response cases. Track how many suggestions were accepted, corrected or withheld. Claim only measured results.

## Acceptance walkthroughs

1. Run the [demo script](demo/README.md) from a clean checkout. Move-in items appear in room order. Correct a real label, refresh and export. Final report and saved choice agree.
2. Kill the app halfway through a room in airplane mode. Reopen and finish manually. Photos, voice and edits survive. Reconnect twice after a lost acknowledgement. Check for one copy of every file, inspection and work order.
3. Switch between two units with the same number. Delay a room AI response, edit the original manually and switch back. Neither apartment receives a wrong or stale suggestion.
4. Cancel both confirmation dialogs. Exercise mixed room selection, zero repairs, Skip, cancelled dialer and failed send. Confirm work and Home status after every branch.
5. Request an email draft with one unclear photo. Retake it, inspect the attachments and confirm the estimate request. Replay one inbound reply twice. Expect one message and one alert. A lump sum stays unallocated, a manual price survives reanalysis.
6. Reschedule a move across a month boundary. Verify reminders for the previous local day and the move day. Complete the inspection, then sync. Obsolete reminders disappear. Confirm one completion workbook and one monthly roll-up even after retries. Import a duplicate workbook and confirm the baseline and earlier reports remain intact.
7. Select Move-in and Move-out together, then add Overdue. A unit with only an overdue repair and an upcoming move must disappear. Clear filters, check one card per unit and open a reply in Inbox.
8. Skip room AI, enter notes manually and return online. Confirm no AI request until tapping Suggest labels from notes. Check that missing observations stay blank and human edits survive.

See [tasks and ownership](TASKS.md), [phone architecture](mobile/README.md), [server architecture](server/README.md) and the [shared contract](shared/README.md).
