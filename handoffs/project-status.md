# ManagerPRO project status · December 30, 2026

**Integration complete. Submission preparation remains open.** Main at
`dd626a7` includes `P9-handoff` (`a0dee11`) and `fix/non-p9-review` (`3a096f2`).
The Gemini integration followed in `54a2be9`. Live model verification still needs a server key.

## What works

- The app covers 241 fictional apartments across nine buildings. Managers can
  search, capture photos and voice, save offline, sync, compare inspections,
  review suggested labels, correct decisions and export portable HTML reports.
- Repairs, contractor selection, draft messages, replies, CAD estimates, Home
  filters, Inbox, move reminders and Excel exports are integrated. Workbook
  imports use the API. The [integration walkthrough](final-merge.md#verification)
  used simulated providers for AI and messaging.
- The latest backend fixes keep draft and sync writes together, protect finished
  inspections, refresh unit tasks and stage, avoid repair ID collisions and
  reject new inspection IDs that cannot be finished.
- The [P9 follow-up](P9.md) addresses the remaining compact layout issues,
  Inbox urgency, Android navigation, Review module naming and Excel retry
  consistency. The [defect register](../demo/device-tests.md#4-defect-register)
  records the evidence for DEF-01 through DEF-15.

## Checks after Gemini and the move-out report fix

| Check | Result |
| --- | --- |
| Backend | 234 passed, including a report download using the original workbook with item 26 unscored. Gemini responses were simulated. |
| Mobile | 140 passed, none skipped. TypeScript passed. |
| P9 automated checks | 4 passed, including registered API routes |
| Expo export | Web, Android and iOS bundles generated |
| Maple Court sample | 7 rooms, 26 items. 18 worse, 1 better, 5 unchanged, 2 uncomparable. |

The exports do not establish physical device behavior. The earlier browser
walkthroughs and [local model trial](B3.md) were on earlier revisions.

## Next steps in order

1. **Rehearse the original sample.** The [move-out report](../PLAN.md#move-out-report-and-completion)
   now accepts the snow-covered balcony floor (item 26) as **Not inspected**
   with its reason. Keep it unscored. Check that it appears as “Can't compare”
   in the report and that repairs remain blocked.
2. **Rehearse with a real model.** Configure the server privately and request
   explanations for the 18 declines. Review questionable causes such as the
   loose railing, correct a label, reload and verify the saved decision.
3. **Prepare the judging materials.** Generate the reviewed report with the
   [three dated photo pairs](../demo/cases.md). Verify it offline. Add the
   one-page run and disclosure note, then record the 1–3 minute camera-off demo.
4. **Complete the [submission checklist](../demo/README.md#submission-gate).**
   Review identities, history, media and links. The owners handle publication,
   signed-out link checks and submission before noon ET on December 30, 2026.
   Freeze the repository and video at the deadline.

## Separate device and deployment work

Run the [eight walkthroughs](../demo/device-tests.md#5-physical-device-execution-checklists-ios--android)
on physical iPhone and Android hardware. Record the device, OS, commit and
results for permissions, camera and microphone, offline restart, notifications,
activity recovery, navigation and accessibility. Set building time zones and
the reminder time before checking scheduled alerts.

Keep the unauthenticated API private and use fictional data. Live speech,
mail, webhook and push services still require configuration and verification.
Production use also needs access controls, private storage, retention and
backup and restore procedures.
