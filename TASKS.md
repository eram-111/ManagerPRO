# Pick a task

This is the work breakdown. Live ownership and progress belong in [handoffs](handoffs/), one file per task. Read [AGENTS.md](AGENTS.md) before claiming work. **S0 is done.** [D3–D6](PLAN.md#approved-decisions) are approved. The [starter update](handoffs/D3-D6.md) covers Home filters and a read-only Inbox. The remaining tickets below cover the full workflows. A dependency indicates when to integrate. Start independently against the [contract examples](shared/README.md).

## First two people

| Owner | Start here | Then |
| --- | --- | --- |
| Person A, phone | M1 and M2. Open an inspection from the apartment, enter a room manually and keep a draft. | M3, then integrate uploads and corrections. |
| Person B, server | B1 and B2. Persist observations, calculate changes and expose the comparison. | B3 and R1, then integrate the phone. |
| Additional agents | B2, B3, B4, R1, Q1 and the individual mobile screens can start separately. Take one available ticket. | Share an example payload or test early. Leave the app entry file and API registration to the integration owners. |

Collect **six permitted photos** early. Choose at least three items with one image per date. Keep the originals out of Git until checked. Record sources in the submission note.

## Judging path

All paths below are relative to the repo root. Each owner also owns the matching test file. Keep the first end-to-end checkpoint small. Save one room, reload it, request one real label, correct it and see the correction in a report. Then cover all rooms.

| ID | Owner's files | Integrate after | Done when |
| --- | --- | --- | --- |
| M1 | `mobile/Inspection.tsx`, `mobile/Apartment.tsx`, `mobile/drafts.ts` | S0 | A move-out launches from a unit. Room progress survives restart. Back, resume and confirmed Skip AI work. Show current step and pending work. |
| M2 | `mobile/Capture.tsx`, `mobile/media.ts` | M1, B4 | Capture or attach a dated item photo, preview, retake and retry. Support both inspection dates. Permission denial leaves manual entry usable. |
| M3 | `mobile/ReviewScreen.tsx` | M1, B2, B3 | Render every item by room. Edit scores, notes and labels. Not inspected saves a draft and prompts for a rating before advancing. A correction survives reload. D5 adds an online **Suggest labels from notes** button even after Skip AI. Only tapping it makes a request. |
| B1 | `server/inspections.py`, `server/schema.sql` | S0 | Durable drafts and revisioned observations are separate from demo seed data. A retry does not double-write. Validate the gate on the server. |
| B2 | `server/compare.py` | S0 | Join on stable item IDs, handle reordered rows and new items. Return all four outcomes, preserve equal-score notes and pass the workbook checks. |
| B3 | `server/suggestions.py` | B2 | Call a real model on the server. D5 supports labeling declines using notes and confirmed ratings without media. Validate evidence, return reasons or abstain. Test bad IDs, uncertainty, stale output and provider failure. Never overwrite a correction. |
| B4 | `server/media.py` | B1 | Upload private photos and voice, verify bytes, link to the right item and date, deduplicate a retry and retrieve the evidence. |
| R1 | `server/report.py`, `server/report.html` | B1, B2, B4 | Export a portable reviewed comparison. Show all outcomes, final decisions, missing evidence and at least three photo pairs. Validate offline with no server running. |
| Q1 | `demo/cases.md`, `demo/photos/` | S0 | Prepare anonymized photo pairs with sources, expected comparisons, ambiguous and negative cases. Never prefill move-out ratings or AI decisions. |
| I1 | `mobile/App.tsx`, `mobile/data.ts`, `mobile/theme.ts`, mobile package files | M1–M3 | Phone integrator connects screen props, API calls and report action. Run the walkthrough on a phone-sized view and test a restart. |
| I2 | `server/api.py`, `server/requirements.txt`, `shared/README.md` | B1–B4, R1 | Server integrator registers routes, checks request/response examples and runs tests in a clean environment. |
| D1-demo | `demo/report.html` or `demo/report.pdf`, `demo/note.md` | I1, I2, Q1 | Generate the real report from reviewed entries. Rehearse and verify the [submission checklist](demo/README.md). The owners control recording, publishing and submission. |

## Full product

**P1–P9 are nine product tasks** that extend the judging workflow. The numbers identify tasks. Use the dependency column to decide when each can integrate.

Here is one possible order once the judging workflow is working. Tasks in the same row can run in parallel. You can start a task earlier when its own dependencies are ready.

| Group | Parallel tasks |
| --- | --- |
| A | P1 Repairs, P2 Contractor directory, P5 Room AI, P6 Offline sync, P8 Excel |
| B | P3 Contractor email |
| C | P4 Replies and estimates |
| D | P7 Live Home and Inbox |
| E | P9 Device verification |

| ID | Owner's files | Integrate after | Done when |
| --- | --- | --- | --- |
| P1 | `mobile/Repairs.tsx`, `server/orders.py` | M3, B1 | Room and item selection synchronize. Replacing manual choices asks first. Zero items finishes, otherwise a single pending order is created. |
| P2 | `mobile/Contractors.tsx`, `server/contractors.py` | S0 | Add, edit, search and delete contractors. Pick a contractor, add with +, skip or open only the dialer. History remains intact. |
| P3 | `mobile/Email.tsx`, `server/mail.py` | P1, P2, B4 | Missing-photo loop, editable AI or manual draft, cost request, attachment preview, confirmed send and retry reconciliation. Test with a fake transport. |
| P4 | `mobile/Thread.tsx`, `server/replies.py` | P3 | D3 stores one copy of each reply, notifies once and links the Inbox entry to its thread. Review extracted costs and edit manually. Leave ambiguous totals unallocated. |
| P5 | `mobile/Voice.tsx`, `server/room_ai.py` | M2, B3, B4 | Photo, voice and combined evidence produce grounded ratings, repair suggestions and targeted retakes. Manual and offline paths work without AI. |
| P6 | `mobile/storage.ts`, `mobile/sync.ts`, `server/sync.py` | B1, B4 | Durable local copies, outgoing queue, changed records, deletions and media synchronize after airplane mode and app restart. Lost acknowledgements are safe. |
| P7 | `mobile/work.ts`, `mobile/Inbox.tsx`, `server/tasks.py` | P1, P4, P6 | D3 and D4 connect live tasks, history, to-dos, unread replies and work updates to the existing queue and Inbox. Preserve multi-select filters and one card per apartment. Schedule both building-local move reminders and cancel stale ones. Test edits and offline sync. |
| P8 | `server/workbooks.py`, `server/jobs.py` | B1 | Preview imports with row-level feedback and prevent duplicates. D6 produces both an XLSX file per completed inspection and a monthly roll-up. Verify retries, month boundaries and no export on draft save. |
| P9 | `demo/device-tests.md` | P1–P8 | Verify all [acceptance walkthroughs](PLAN.md#acceptance-walkthroughs), including D3–D6, on iOS and Android. Record results and remaining defects. |

Shared files have a single writer. I1 owns mobile dependencies and navigation. I2 owns API registration and contract edits. Others hand off the required integration in their own task file. When someone else has claimed a task, choose another or agree on a new, disjoint ticket.
