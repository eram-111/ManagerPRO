# P5–P8 engineering review

**Ready for review** · Local branch `review/p5-p8` · December 29, 2026 ET · Owner alias, inspection workflow review

Merge `76facb0` combines `origin/review/p1-p4` at `dfed90e` with P5 `0f369f8`, P6 `8ee7aa9`, P7 `09503d1` and P8 `a767b3a`. It includes the reviewed P1 schema and B1/B4. Compare against `76facb0` to see only the review changes. The original task branches, shared integration files and main remain unchanged. No remote writes, real records, live provider calls, mail or notifications were used.

## Findings and fixes

| Priority | Failure and impact | Correction and regression coverage |
| --- | --- | --- |
| Critical · P6 | Capturing a duplicate media ID could overwrite the original and then delete it during rollback. Distinct IDs could also share a native filename. | Validate ownership and uniqueness before copying, verify the stored bytes and serialize rollback. Use distinct keys for new files. Preserve existing keys and block late downloads after deletion. |
| Critical · P8 | A worker whose job had been reclaimed could replace the successful worker's workbook before checking ownership. The database then described a different file. | Stage each file privately. Check the attempt and revision under the SQLite write lock before replacing the output. The race test checks the winner's bytes after the old worker returns. |
| High · P6 | P1 rejected the local order ID in finish requests. A lost acknowledgement could produce two visible orders. Accepting a server draft could still leave a finish queued, and keeping the phone copy could confirm someone else's ratings. | Keep temporary IDs and rollback details local, validate receipts, reconcile orders and drafts, and hold incoming orders until acknowledgement. Resolve conflicts against the chosen draft. Undo a discarded finish or save local observations before retrying. A failed snapshot fetch preserves the conflict for retry. |
| High · P6 | Advancing the cursor past a withheld change could lose it on restart. Single-operation deduplication also hid related changes. Contractor writes diverged from P2. | Persist withheld changes with the cursor, replay by operation and entity, and handle the P1 completion payload. Match P2 POST, PATCH and DELETE. Bound generated media operation IDs and validate receipt digests. |
| High · P5 | Late or superseded suggestions could survive edits or a unit switch. A repair retake could request ratings or send an empty scope. An intact appliance photo could justify replacement. | Bind requests to the active draft, item links, revision, purpose and evidence. Invalidate stale results, keep separate retry lists and require visible evidence for photo-only defect claims. Skip AI and reconnect leave analysis idle. |
| High · P5 | The optional native recorder called methods missing from SDK 54. A Node-only checksum dependency also reached mobile code. | Use Expo Audio recorder and player instances, permissions and cleanup. Reuse P6's portable checksum. Tests cover recorder startup, stop, cancel and failure with a stand-in. |
| High · P8 | A fully rated draft could be exported before finish. A later revision or different baseline could change the report. Stale worksheet dimensions could hide duplicate input. | Require the P1 completion, date and confirmed revision. Respect frozen checklist ratings including blanks. Check selected line counts, stream actual rows within limits and preserve field errors. |
| Medium · P7 | One failed read acknowledgement blocked later threads. An unavailable read service prevented history refresh. | Retry failed reads independently, preserve successful reads and continue history refresh. P6 also respects the initial server read flag and keeps rescheduled inspection IDs stable. |

## Reviewed code

| Area | Fix commits | Files |
| --- | --- | --- |
| P5 | `a971bef` | `mobile/Voice.tsx`, `mobile/voiceModel.ts`, `mobile/voiceModel.test.ts`, `server/room_ai.py`, `server/test_room_ai.py` |
| P6 | `577081d`, `d5ca950` | `mobile/storage.ts`, `mobile/storage.test.ts`, `mobile/sync.ts`, `mobile/sync.test.ts`, `server/sync.py`, `server/test_sync.py` |
| P7 | `5d4e26b` | `mobile/work.ts`, `mobile/work.test.ts` |
| P8 | `35a3c3d` | `server/jobs.py`, `server/test_jobs.py`, `server/workbooks.py`, `server/test_workbooks.py` |

## Verification

- This branch passed the demo comparison for 7 rooms and 26 items, 146 Python tests, strict TypeScript, the npm test script and all 77 mobile tests. The mobile total counts the 11 npm tests once.
- A separate copy of I1 `a2b8e48` including I2 `6856de6`, with the reviewed modules and Q1 sample photos, passed 215 Python tests, strict TypeScript and 112 mobile tests. These totals include the branch tests.
- A temporary walkthrough used the mobile sync transport, memory-backed phone storage, Flask's test client for B1/B4 and direct SQLite services for the remaining operations. It exercised contractor edits, a Q1 photo, a simulated room suggestion, a move rescheduled across New Year, a dropped finish acknowledgement, restart and a fresh client. Both clients showed one urgent order. The completed move had no remaining reminders. SQLite had one completion, one order and no foreign key errors. Both Excel jobs replayed successfully and both files reopened with verified checksums.
- A temporary React Native Web test in jsdom exercised offline behavior, separate retakes and a late response after changing units. Native modules and the model were simulated. No real browser, microphone, device notifications, live speech or vision provider, or desktop Excel session was exercised during this review.

Run the branch checks with the README dependencies and `openpyxl` installed. Review used Python 3.13 and openpyxl 3.1.5. Both mobile suites and the temporary walkthroughs passed on Node 22.14.0 and 20.19.2.

```sh
python3 demo/check.py
python3 -m unittest discover -s server -q
cd mobile
npm run typecheck
npm test
./node_modules/.bin/tsc *.test.ts* Voice.tsx Repairs.tsx Email.tsx Contractors.tsx --outDir .expo/review --module commonjs --target es2022 --jsx react-jsx --resolveJsonModule --esModuleInterop --skipLibCheck --strict
for file in .expo/review/mobile/*.test.js
do
  node "$file" || exit 1
done
```

## Remaining integration work

1. **I2** should add `openpyxl>=3.1,<4` to `server/requirements.txt`. Register the services listed in the task handoffs, including the room provider adapter, changes feed and workbook endpoints. Project task and reply changes after commits and before reads. Overlay rescheduled dates when validating evidence in `_upload_metadata` while preserving tenancy and inspection IDs. The existing fixture date can reject evidence for a rescheduled move.
2. **I1** should mount the reviewed components and wire one persistent repository, sync engine and work session into the app. Keep P5 with P6's checksum helper. Expose the two conflict choices, including that accepting the server copy discards the local inspection edits and provisional finish. Connect `readReplyIds` for reads made after a reply was first imported. Configure native audio, files, SQLite, notification permissions, building time zones and the selected reminder time.
3. **P9** should verify recording and permission denial, offline restart, rescheduled evidence upload, conflict resolution and replacement of move reminders on iOS and Android once I1 and I2 are connected. The starter application alone does not exercise those paths.
