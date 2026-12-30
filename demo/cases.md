# QA cases and anonymized photo pairs (Q1)

> **QA reference only — do not import into the app.**
> This file documents anonymized demo photo pairs, expected comparison outcomes, ambiguous review scenarios, and negative test cases for manual QA and automated tests. It intentionally contains **no prefilled move-out ratings** and **no prefilled AI label decisions** (`normal_wear`, `damage`, or `maintenance`). Enter move-out observations manually through the app (using [sample.xlsx](sample.xlsx) as the reference sheet), obtain label suggestions only from a live backend model request, and keep every final label as an explicit human choice.

## 1. Photo inventory and provenance

All files in `demo/photos/` are `1024×768` baseline RGB JPEGs totaling **1,729,545 bytes (1,689.0 KB)**. Each image was visually reviewed for anonymity and re-encoded to strip all metadata (`APP1`/EXIF/XMP, `APP2`/ICC, `APP13`/IPTC, and `COM` segments removed; only `APP0` JFIF and core image decoding markers remain).

### Paired inspection photos (7 items · 14 images)

These pairs cover Entrance walkthrough items, ambiguous review cases (nail holes, leak from above, older carpet traffic wear), and an equal-score note check (sink chip). Move-in dates (`2024-09-01`) and move-out dates (`2026-12-15`) match [move-in.json](../shared/move-in.json).

| Pair | File | Date | Unit / room / item (`move-in.json`) | Move-in context | Bytes | SHA-256 | Source |
| --- | --- | --- | --- | --- | ---: | --- | --- |
| P1 | [pair-01-smoke-alarm-2024-09-01.jpg](photos/pair-01-smoke-alarm-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Entrance · `#3` Smoke alarm | Age: `2 years`, note: `"Tested, working"` | 73,468 | `e18b64d49c978352a4802be0b6e5f824d1638a747afa235be8834c5f971375d0` | Synthetic AI-generated (Nano Banana) |
| P1 | [pair-01-smoke-alarm-2026-12-15.jpg](photos/pair-01-smoke-alarm-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Entrance · `#3` Smoke alarm | Alarm unit removed; only empty mounting bracket and tucked wires remain | 80,093 | `a81166d89beebe87c58fac3144fef1713aad48cc2c17abfd0d05a4a00437bba6` | Synthetic AI edit of P1 move-in (Nano Banana) |
| P2 | [pair-02-entrance-walls-2024-09-01.jpg](photos/pair-02-entrance-walls-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Entrance · `#2` Walls | Age: `Painted before move-in`, note: `"Fresh paint"` | 48,832 | `b0e86cf2bb76b15bf19f92b6f7309a8dbb00439075c78acda3f32736c6e0102d` | Synthetic AI-generated (Nano Banana) |
| P2 | [pair-02-entrance-walls-2026-12-15.jpg](photos/pair-02-entrance-walls-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Entrance · `#2` Walls | Same wall and coat hooks with light scuff marks below the hooks | 57,677 | `427b506daec4aad73ed73963aa6f860f8a0dc155e8de7629fd4a653adf418539` | Synthetic AI edit of P2 move-in (Nano Banana) |
| P3 | [pair-03-living-walls-2024-09-01.jpg](photos/pair-03-living-walls-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Living room · `#5` Walls | Age: `Painted before move-in`, note: `"Fresh paint"` | 52,633 | `2dd5c641f2a67d29427de97a6ad5835b8f1c3f4a6e15f2d83d0a33bd5ff4475d` | Synthetic AI-generated (Nano Banana) |
| P3 | [pair-03-living-walls-2026-12-15.jpg](photos/pair-03-living-walls-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Living room · `#5` Walls | Same bare wall with six small picture-nail holes | 52,882 | `3d8a1adcbfefb5ceae41ac8c08bd371a3afe63b719ff4bf06293a99e4aa265bc` | Local Python Pillow composite on P3 move-in |
| P4 | [pair-04-bathroom-ceiling-2024-09-01.jpg](photos/pair-04-bathroom-ceiling-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Bathroom · `#15` Ceiling | Age: `10 years`, dry flat white ceiling above shower tile | 52,758 | `23a30ee9cea2b67c87798299a97b7835fbba41400b5e62001b6bdf892a7f225f` | Synthetic AI-generated (Nano Banana) |
| P4 | [pair-04-bathroom-ceiling-2026-12-15.jpg](photos/pair-04-bathroom-ceiling-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Bathroom · `#15` Ceiling | Same ceiling corner with yellowish-brown dried water stain ring (upstream leak context, Case A2) | 53,847 | `906ea7719336ca772a347cee99de6c44068a9ed5208ab658a4de313571c33d6c` | Local Python Pillow composite on P4 move-in |
| P5 | [pair-05-bedroom-carpet-2024-09-01.jpg](photos/pair-05-bedroom-carpet-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Bedroom · `#19` Flooring, carpet | Age: `9 years`, note: `"Older carpet, some fading"` | 273,146 | `2ee61a3bcc8da3b33039a042a22d372b51265d01777ebf3cc8d1653695f63161` | Synthetic AI-generated (Nano Banana) |
| P5 | [pair-05-bedroom-carpet-2026-12-15.jpg](photos/pair-05-bedroom-carpet-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Bedroom · `#19` Flooring, carpet | Same carpet with subtle darkened foot-traffic wear path (Case A3) | 268,302 | `d239ba935347d706c084b7aed4e985f9cd51cdd5ae72ad34da27e510ad6ea7f1` | Local Python Pillow composite on P5 move-in |
| P6 | [pair-06-bathroom-sink-2024-09-01.jpg](photos/pair-06-bathroom-sink-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Bathroom · `#16` Sink and mirror | Age: `10 years`, undamaged white ceramic basin and blank mirror reflection | 139,987 | `34ed0c5b2ad967b10ff85dda608f4c1a7abbce459ca03bfcdb64089564372f75` | Synthetic AI-generated (Nano Banana) |
| P6 | [pair-06-bathroom-sink-2026-12-15.jpg](photos/pair-06-bathroom-sink-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Bathroom · `#16` Sink and mirror | Same sink with small dime-sized porcelain chip on right inner rim (equal-score note check, Case A4) | 152,278 | `fb8041504d9771934e9b2f7038096d42649d920fb21273918c0c6121dc479b62` | Synthetic AI edit of P6 move-in (Nano Banana) |
| P7 | [pair-07-balcony-railing-2024-09-01.jpg](photos/pair-07-balcony-railing-2024-09-01.jpg) | `2024-09-01` | `maple-210` · Balcony · `#25` Railing | Age: `9 years`, matte-black metal railing bolted securely to concrete slab against blank fog | 127,020 | `b611ff1ee34883d542b340fa0d4463bb51a76d89039ddf5f497d47f9a80f074a` | Synthetic AI-generated (Nano Banana) |
| P7 | [pair-07-balcony-railing-2026-12-15.jpg](photos/pair-07-balcony-railing-2026-12-15.jpg) | `2026-12-15` | `maple-210` · Balcony · `#25` Railing | Same post with front-left flange lifted, bolt backed out, concrete dust, and light rust (safety hazard check) | 134,016 | `2d1a20c6793eae4dc13108d28a9b38ffd5cb8b0ae3678cda12b7631bc7e9a2ea` | Synthetic AI edit of P7 move-in (Nano Banana) |

### Negative-case test photos (2 images)

| ID | File | Suggested negative use | Bytes | SHA-256 | Source |
| --- | --- | --- | ---: | --- | --- |
| NG1 | [neg-01-unclear-dark.jpg](photos/neg-01-unclear-dark.jpg) | Poor visibility: severely underexposed, motion-blurred, grainy interior shot (cannot inspect surface condition; triggers retake prompt) | 87,842 | `392ff52fca652039f97f7e1c94a44de8b15742cfe5db0e7e0a394dd7ee424469` | Local Python Pillow degradation of P2 move-in |
| NG2 | [neg-02-appliance-exterior.jpg](photos/neg-02-appliance-exterior.jpg) | Appliance exterior only (closed unbranded dishwasher front; cannot verify whether it runs) **and** wrong-room attachment test when linked outside Kitchen | 74,764 | `14927ccd85a5a83ac4ab8c6db5c128112cdd21922e15037de5c8c7afec6250c9` | Synthetic AI-generated (Nano Banana) |

### Source disclosure, permission, and anonymization check

- **Origin and permission**: All 16 files are synthetic demonstration images created specifically for this fictional hackathon repository. No real apartments, tenants, personal cameras, or third-party stock assets were used. Images were generated with Nano Banana (Gemini image generation) and, where noted above, locally derived with Python Pillow (`pair-03-living-walls-2026-12-15.jpg`, `pair-04-bathroom-ceiling-2026-12-15.jpg`, `pair-05-bedroom-carpet-2026-12-15.jpg`, and `neg-01-unclear-dark.jpg`).
- **Submission note disclosure**: Include this provenance summary in the one-page form note (`demo/note.md` in `D1-demo`). If the team prefers live camera photographs before the freeze, replace these files in place and update the checksums above while preserving the anonymization and metadata checks.
- **Visual privacy audit (passed on all 16 files)**:
  - No people, faces, hands, silhouettes, or mirror reflections.
  - No brand logos, readable labels, serial numbers, text overlays, mail, or watermarks.
  - No unit numbers, signage, window exteriors, skylines, or street-level identifying landmarks.
- **Metadata audit (passed on all 8 files)**: No EXIF, GPS, XMP, IPTC, ICC profile, or JPEG comment segments; no original camera filenames or local filesystem paths.

## 2. Expected comparison checks (`maple-210`)

These checks match [demo/README.md](README.md) and `python3 demo/check.py` after a tester manually enters all move-out observations from [sample.xlsx](sample.xlsx). Move-out ratings and AI label decisions are deliberately omitted here.

| Comparison outcome | Expected count | Item IDs | What to verify |
| --- | ---: | --- | --- |
| `worse` | 18 | `2, 3, 4, 5, 6, 7, 9, 11, 13, 14, 15, 17, 18, 19, 20, 23, 24, 25` | Eligible for a live AI label request and explanation. All 18 require human review before finalizing a report. Items `#3` (smoke alarm) and `#25` (railing) represent safety-critical urgent work independent of contractor contact. |
| `better` | 1 | `12` | Kitchen dishwasher counts as a change (`19` total changes with `18` worse), but must **not** receive a change label (`normal_wear`, `damage`, or `maintenance`). |
| `same` | 5 | `1, 8, 10, 16, 21` | No change label allowed. Equal-score move-out notes and photos must be retained (verify `#16` sink and mirror preserves its note about a new chip). |
| `uncomparable` | 2 | `22, 26` | Displayed as **Can't compare**. `#22` (bedroom walls) lacks a historical move-in rating (`null`); never require inventing a baseline score. `#26` (balcony floor) is uninspected at move-out; D2 keeps it in draft with a reason, blocks progression until rated, and exports it as **Can't compare** if not yet scored. |

### Checklist flexibility check

- **Reordered rows**: Shuffle the order of entered observations before calling comparison. Output must join on exact string `itemId` and stay in baseline order.
- **Variable checklist size**: Test a copy with a different room count and item count (for example, 3 rooms / 5 items or 8 rooms / 30 items). No screen, validator, or report template may assume 7 rooms or 26 items.

## 3. Ambiguous and boundary cases for Review and AI labeling

AI suggestions must come from a real model call scoped to known item IDs, confirmed ratings, age at move-in, notes, and any linked evidence. No hard-coded answers are listed below.

| Case | Fixture / scope | Scenario | What to verify |
| --- | --- | --- | --- |
| A1 | `maple-210` · Living room · `#5` Walls (Pair P3) | Six small picture-nail holes on a wall painted before move-in | Explanation quotes the nail-hole note and notes ambiguity where local guidelines vary. Overriding the suggestion updates `finalLabel` while keeping the original suggestion and reason intact after reload and in the report. |
| A2 | `maple-210` · Bathroom · `#15` Ceiling (Pair P4) | Water stain with note referencing a leak reported in the unit above | Explanation cites the upstream leak note rather than blaming the departing tenant based solely on the lower score. Never assign financial liability. |
| A3 | `maple-210` · Bedroom · `#19` Flooring, carpet (Pair P5) | Worn walkway on older carpet (`9 years` at move-in, baseline note `"Older carpet, some fading"`) | Explanation references both age/baseline condition and traffic-pattern wear rather than inferring a cause from a low score alone. |
| A4 | `maple-210` · Bathroom · `#16` Sink and mirror (Pair P6) | Equal score (`change: "same"`) accompanied by a move-out note describing a new chip | Item stays `same` with `finalLabel: null` and `suggestion: null`. The move-out note and any attached photos remain visible in Review and the final report. |
| A5 | Synthetic `unit-qa-1` · `qa-1` (non-Maple) | Declined rating with empty or vague note (e.g., `"Condition worse"`) and no photo | Model abstains or flags uncertainty instead of fabricating a cause. A low rating alone never determines wear, damage, or maintenance. |
| A6 | Synthetic `unit-qa-1` · `qa-2` (non-Maple) | Contradiction between rating and text (e.g., note `"Clean, no marks"` paired with a rating drop, or `"Broken latch"` paired with `same`/high rating) | Model flags the contradiction / abstains and prompts for human verification or clarification. |
| A7 | Synthetic `unit-qa-1` · `qa-3` (non-Maple) | Ambiguous spoken/voice observation (e.g., `"Scuff near the door — wait no, that's the bedroom"`) | Rejects or abstains with a targeted prompt asking which room/item the observation belongs to. |
| A8 | `move_in` inspections and non-`worse` rows | Move-in baseline items, plus `better`, `same`, and `uncomparable` move-out items | Label controls stay hidden/disabled; API rejects any attempt to attach `normal_wear`, `damage`, or `maintenance` to a non-`worse` row or a `move_in` inspection (`HTTP 422`). |

## 4. Negative and error-handling cases

Use synthetic IDs (`unit-qa-1`, `walk-qa-1`, `op-qa-*`) or the listed `portfolio.json` IDs so `maple-210` demo data stays isolated.

| Case | Area | Input / action | Expected behavior |
| --- | --- | --- | --- |
| N1 | Capture / AI / Email (`M2`, `B3`, `P3`, `P5`) | Attach `photos/neg-01-unclear-dark.jpg` to an item | AI abstains due to poor visibility (dark, blurry, grainy) and requests a targeted retake. In contractor email drafting (walkthrough #5), unclear evidence prompts a retake before drafting. |
| N2 | Media-to-rating AI (`B3`, `P5`) | Attach `photos/neg-02-appliance-exterior.jpg` to Kitchen `#12` Dishwasher or `#10` Fridge and stove | Closed exterior photo does not prove operational status. Model abstains on functional rating and asks for a specific spoken/written operational check (e.g., door latch, noise, cycle run). |
| N3 | Room mismatch (`B3`, `B4`, `P5`) | Attach `photos/neg-02-appliance-exterior.jpg` to Entrance `#3` Smoke alarm or Bathroom `#18` Exhaust fan (or attach P1 smoke-alarm photo to Living room `#4`) | Model detects mismatched room/item context, rejects/abstains, and asks for a photo of the named item. |
| N4 | Missing baseline (`B2`, `M3`, D2) | `maple-210` `#22` (or synthetic `unit-qa-1` item with baseline `rating: null`) | Comparison returns `uncomparable`; `null` is never converted to `0`; manager is never forced to fabricate a missing historical rating. |
| N5 | Uninspected current item (`B1`, `B2`, `M3`, D2) | Record `state: "not_inspected"`, `rating: null`, non-empty reason (e.g., `"Access blocked"`) | `Save draft` succeeds and persists reason + optional `observationDate`. Review highlights the item with **Rate item** and keeps **Save & Next** disabled (`HTTP 422` when advancing to `repairs`). If later rated, original uninspected observation and date remain in revision history. |
| N6 | Invalid ratings & IDs (`B1`, `B2`, `I2`) | Send `rating` of `0`, `6`, `3.5`, `"4"`, or `true`; padded/empty/unknown/duplicate `itemId`; URL/path inside `mediaIds`; or unknown `unitId` | Rejected with `HTTP 422` (or `404` for unknown `unitId` / `inspectionId`). Values are never coerced to `0` or silently dropped. |
| N7 | Stale AI response (`B2`, `B3`, `M3`) | Delay an in-flight AI suggestion, manually change the item's rating or `finalLabel` (bumping revision), then deliver the delayed response | Delayed response is rejected or flagged stale by revision/rating check and **never** overwrites the manager's manual edit. |
| N8 | Skip AI & explicit trigger (`M1`, `M3`, `B3`, D5) | Confirm **Skip AI**, enter notes offline, save draft, and reconnect | Zero AI requests fire on Skip AI, draft save, or reconnect. Request fires **only** after explicitly tapping **Suggest labels from notes** online, and never fills missing ratings. |
| N9 | Provider failure / bad output (`B3`, `I2`) | Simulate API timeout, HTTP 5xx, malformed JSON, unsupported label string, hallucinated `itemId`, or unreferenced `evidenceIds` | Backend rejects invalid output cleanly without mutating saved observations or manual edits; UI surfaces retryable error and keeps manual review usable. |
| N10 | Media retry & conflict (`B4`, `M2`) | Upload `photos/pair-01-smoke-alarm-2024-09-01.jpg` twice with the same `mediaId` and checksum; then retry that `mediaId` with `photos/pair-02-entrance-walls-2024-09-01.jpg` | Identical retry deduplicates and returns the same verified receipt (single stored copy). Different payload under an existing `mediaId` is rejected (`HTTP 409`/`422`). |
| N11 | Duplicate unit numbers (`M1`, `M3`, `P7`) | Search `101` in [portfolio.json](../shared/portfolio.json) (8 distinct units including `b1-101` Alder Place, `b2-101` Marigold Lofts, `b3-101` Cedar & Finch). Open two units with the same display number, delay AI on the first, edit manually, switch to the second and back. | Display always pairs building + unit number. Observations, photos, drafts, and delayed responses remain isolated by stable `unitId` and `inspectionId`. Also verify `b1-105` (urgent repair) and `b1-201` (quoted repair) resolve independently. |
| N12 | Report separation (`R1`, `B2`) | Export a report when one decline has a suggestion (`suggestion.value`) but `finalLabel: null`, and another has an override (`finalLabel != suggestion.value`) | Report displays the manager's `finalLabel` (never substitutes `suggestion.value`). Unresolved declines require review before finalizing. Exporting never advances repair workflow, closes the inspection task, or fills missing ratings. |
| N13 | Cancel dialogs & safe failure (`M1`, `P1`, `P2`, `P3`) | Cancel **Skip AI** dialog; cancel repair-suggestion replacement dialog; cancel dialer or fail email send | Cancelling Skip AI stays in Capture. Cancelling repair replacement preserves manual checkbox selection. Cancelling dialer or failing email send never marks the contractor contacted and never rolls back the finished inspection. |

## 5. Integration guide for downstream tasks

- **M2 / B4 (media capture & upload)**: Use `demo/photos/pair-01-*` through `pair-07-*` to test dated attachments for both `2024-09-01` and `2026-12-15`, and run N10 checksum deduplication.
- **B3 (AI suggestions)**: Exercise A1–A8 and N1–N3, N7–N9. Remember D5 tests notes-only label requests with `mediaIds: []`.
- **R1 (portable report)**: Embed at least the three pairs `pair-01`, `pair-02`, and `pair-03` (up to all seven pairs `pair-01`–`pair-07`) using relative or inlined assets so the report opens offline with no server running. Confirm all four comparison outcomes render and `finalLabel` matches the manager's saved choice.
- **D1-demo (submission gate)**: Copy the provenance disclosure from Section 1 into `demo/note.md` (along with development and product AI tools and library credits). Verify the rendered report opens offline from a clean checkout.

## 6. Re-verify photo integrity

Run from the repository root (requires Python 3.10+ and Pillow, or standard `sha256sum` for checksums):

```sh
sha256sum demo/photos/*.jpg
python3 -c '
from pathlib import Path
from PIL import Image
for p in sorted(Path("demo/photos").glob("*.jpg")):
    data = p.read_bytes()
    assert data[:2] == b"\xff\xd8"
    i, markers = 2, []
    while i < len(data):
        m = data[i + 1]; i += 2
        if m == 0xDA: break
        markers.append(m)
        i += int.from_bytes(data[i:i + 2], "big")
    forbidden = [hex(m) for m in markers if (0xE1 <= m <= 0xEF) or m == 0xFE]
    assert not forbidden, f"{p}: {forbidden}"
    with Image.open(p) as im:
        assert not im.getexif(), f"{p}: EXIF present"
        print(f"OK {p.name:40} {im.size[0]}x{im.size[1]}  {p.stat().st_size:6d} B")
'
```
