# D1-demo • Judging report and submission note

- Status — ready for review
- Owner alias and date — Demo reviewer, 2026-12-30
- Branch and last code commit — `work/D1-demo`, code `afc9ee0`, claim `b35ea33`, base `ef5c5a1`
- Files owned — [HTML](../demo/report.html), [PDF](../demo/report.pdf), [form note](../demo/note.md), [delivery tests](../demo/test_submission.py) and this handoff
- Integration — I1, I2 and Q1 were already integrated on the base. No API, client, fixture or contract changes are needed.

## Completed work

Kept the reviewed HTML from `8d8eb4d` and its printable copy from `ef5c5a1`. Both show the same 26 items, seven rooms, 19 rating changes (18 declines and one improvement), five unchanged ratings and two missing comparisons. The dishwasher improved. The sink chip remains visible at 4/5. The bedroom walls lack a baseline. The balcony floor stays unscored with its snow note. The report leaves the inspection open.

The saved report contains 18 Gemini suggestions with reasons from revision 1. Revision 2 records 17 matching decisions and one correction. For the missing alarm, the manager chose Maintenance over Damage. The earlier advice is marked stale after saving. The walkthrough reproduced the final decisions manually and preserved the existing live-model report. No fresh provider request was made. The earlier model runs and separate photo trials are documented in the original note at `0d0660f`.

Shortened the form note and linked both reports, the mobile dependencies and the [photo inventory](../demo/cases.md). Checked the rendered note on one US Letter page at 11 pt. All 16 synthetic JPEGs match the inventory hashes and passed the metadata checks. Only the 14 dated photos appear in the report.

## Verification

- A clean Git archive of `afc9ee0` passed `python3 demo/check.py`, `python3 -m unittest demo.test_submission -v` (5 tests), and the starter and device checklist suites (9 tests). Install optional `pypdf` to run the PDF text and image comparison. The other delivery tests use the standard library.
- `python -m unittest discover -s server -q` passed 234 tests with loopback enabled. In `mobile`, offline npm installation, `npm run typecheck`, `npm test` (140 tests) and Expo web export passed.
- Chrome opened the checked-in HTML offline at 390 and 1280 px. All 14 JPEGs decoded, internal links resolved and there was no horizontal overflow. Rendered and inspected all 12 PDF pages. All 26 item texts matched the HTML and the PDF contained 14 images.
- Rehearsed the exported web client in headless Chrome at 390 × 844 with isolated storage, a temporary Flask database and local request routing. Opened the Entrance baseline, entered all seven rooms through the controls, uploaded both dates for seven items, confirmed Skip AI, changed the alarm label, saved, reloaded and resumed. Save & Next stayed disabled. Generated and downloaded a fresh manual report. All 52 rating fields and dates, observation notes, outcomes, 18 decisions and photo bytes matched the reviewed copy. No automatic suggestion or finish request occurred. No native device test or video recording was performed.
- After fetching branches and tags, the all-ref identity format check passed (188 commits before the code commit). A targeted history scan found no credential patterns or personal email patterns checked. Home-directory matches were test fixtures. No open-source licence was found. These checks cannot verify public profiles or video content.

## Remaining owner actions

Review the branch before integration. For the recording, start from a clean local demo using the [run instructions](../README.md#run-locally). Show the move-in rooms, enter Entrance with a photo, tap **Suggest labels from notes** with a configured server, check the returned explanations and show a real correction. Reopen the report and show that decision and the dated pair. Model responses may vary. The [walkthrough and submission gate](../demo/README.md#submission-gate) cover the recording and links.

Owners retain the 1–3 minute camera-off recording, final anonymity review, public visibility, signed-out link checks and submission through the emailed form. Complete these before noon ET on December 30, 2026 and freeze the repository and video at the deadline. No publication, submission or main-branch merge was performed here.
