# Data and judging walkthrough

The reference day is **December 29, 2026**. All apartments, events, observations, contacts and prices are fictional. Never call or email a fixture.

| File | Contents |
| --- | --- |
| [sample.xlsx](sample.xlsx) | Original organizer workbook for Maple Court 210. Read the first tab. The phone uses only the move-in baseline and dates. |
| [portfolio.xlsx](portfolio.xlsx) | 8 additional buildings, 240 apartments, 4,992 move-in rows and 2,496 move-out rows. Filter all three sheets by Unit ID. |
| [operations.xlsx](operations.xlsx) | 200 tasks, 24 contractors and 24 itemized quote examples. Link by Unit ID, Task ID and Contractor ID. Amounts are CAD cents. |

The portfolio includes 48 move-ins due, 48 move-outs due, 96 completed move-outs and 48 occupied units. Some scores are blank with reasons. A missing sheet row set for a future move-in means no observation exists yet. A unit number repeats across buildings. Each apartment has its own stable ID. Test an urgent repair with `b1-105` and a quoted repair with `b1-201`.

## Regenerate and verify

From the repository root, using Python 3.10 or newer, run the following. Only the server tests need Flask. The generator has a fixed seed and writes **over** the two generated workbooks. Keep experiments in separate files.

```sh
python3 demo/check.py
python3 demo/generate.py
python3 -m server.seed
python3 -m unittest server.test_starter -v
```

`check.py` independently checks the organizer workbook and the shared baseline. Use `python3 demo/check.py --write-baseline` only to rebuild that derived JSON. `generate.py` builds the two fictional workbooks. `excel.py` handles the template's inline strings, numbers, blanks and three sheets. It is intentionally limited to trusted, bundled data. The server seed command also refreshes the phone's bundled index. Do not manually edit generated JSON.

## Expected Maple Court results

The 7 rooms contain 26 items. Comparison by rating yields **19 changes**, 5 equal scores and 2 that cannot be compared.

| Outcome | Count | Check |
| --- | ---: | --- |
| Worse | 18 | Eligible for an AI label, an explanation and a human decision. The alarm and railing are rated 1. |
| Better | 1 | #12 dishwasher improves from 2 to 5. Count the change without a label. |
| Same | 5 | #1, #8, #10, #16, #21. Keep #16's note about the new chip even with equal scores. |
| Can't compare | 2 | #22 bedroom walls has no historical rating. #26 balcony floor was covered in snow at move-out. Do not guess either score. |

Keep the original move-out tab as a reference for **manual entry through the app**. Enter rooms other than the one demonstrated beforehand through the same interface. Never use the verification script as a source of app answers. The original sample has no photos. Obtain at least three permitted photo pairs, one image per item per date, with no people or identifying details. Track the source and permission for each pair. Remove identifying metadata.

## Suggested 2½-minute video

| Time | Show the real tool doing this |
| --- | --- |
| 0:00–0:20 | Load the move-in sheet and expand rooms at Maple Court 210. |
| 0:20–1:00 | Enter the Entrance move-out on a phone-sized screen, including at least one photo. |
| 1:00–1:40 | Show changes, real AI suggestions and reasons. Correct one. Show the dishwasher or a missing rating and explain the outcome. |
| 1:40–2:15 | Open the tool-generated report, verify the correction and show the paired photos from both dates. |
| 2:15–2:30 | If ready, show the most useful extra such as urgent repairs. |

## Submission gate

The organizer's two-page brief is the source of these rules. The report, video, photos and completed form are still outstanding.

- [ ] Record 1–3 minutes with the camera off, using an account that does not identify anyone. Verify the video link.
- [ ] Generate a finished PDF or web report in this repo. Confirm it opens from a clean checkout and all included photos work.
- [ ] Prepare a note of at most one page for the form. Include run instructions, AI tools used in development and in the product, ready-made code or libraries and all photo sources. Include Codex and the Expo, React Native and Flask starter.
- [ ] Remove names, school, employer, secrets and personal information, including prior commits, file paths, captured notifications and photo metadata. No open-source licence. Use the team's own GitHub account and check the public code and report links signed out.
- [ ] Use the emailed submission link. The repo must be public and the entry submitted **before noon ET on Wednesday, December 30, 2026**. Freeze the repo and video at the deadline. Leave a buffer for uploads and link checks.
- [ ] If shortlisted, rehearse a fresh run and adding a checklist item for the December 31 call. The brief asks winners to make the repo private after results.
