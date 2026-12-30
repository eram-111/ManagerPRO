# P1–P4 engineering review

**Ready for integration review** · Local branch `review/p1-p4` · December 29, 2026 ET · Owner alias, workflow review

The reviewed workflow runs against SQLite and a fake mail transport. The starter still opens its read-only screens. I1 and I2 own the navigation, route registration and provider adapters. No provider credentials, outbound mail, device pushes or remote Git changes were used.

## Which P1 to integrate

Use the P1 schema in this branch, based on `origin/work/P1` at `ab979ba`. The local `work/P1` at `b0c24e2` passes 13 standalone tests but has a different database contract. It lacks `inspection_completions`, `order_changes`, `apartment_workflow_state`, the contractor and priority columns on orders, and the media IDs on lines. P3, P4, P6, P7 and P8 depend on the shared schema. Preserve the original branch separately. An existing database built with the divergent schema would need a migration before use. Tests used fresh temporary databases.

This branch combines P1 with P2 `86f149b`, P3 `bde98d7` and P4 `67486ca` at merge `334a9d1`. Merge `74f0007` includes the existing B1 and B4 dependencies unchanged. The review commits are `048be3a`, `3c3e938`, `3f274d8` and `e3e7c67`. Keep the shared mobile timeout helper and cross-module tests with these changes.

## Findings and fixes

| Priority | Failure | Fix and regression coverage |
| --- | --- | --- |
| Critical | An old rejected send could contact the provider again after another request succeeded. SQLite rejected the second message only after the external call. | Check the current draft, revision and unresolved attempts before dispatch, including retries and competing drafts. Replay confirmed delivery independently of photo retention. |
| Critical | The HTTP client confirmed only the revision. The saved recipient, message or attachments could differ from the preview. | Send the preview with the confirmation. Reject a mismatch with 409 before contacting the provider. Save edits with PUT and review again. The mobile client validates the returned receipt and recovers a pending request ID after restart. |
| High | Confirmed email updated the database but left Home and offline clients at pending contact. | Write the work order and applicable apartment changes in the same transaction as the confirmed message. Timeouts leave contact pending. |
| High | A later inspection with zero repairs hid an open urgent repair. Automatic completion dates changed on retry after midnight. | Project outstanding work by urgency and due date independently of the new order. Reuse the original implicit date on replay. Long inspection IDs produce mail-compatible order IDs. |
| High | Retakes and AI evidence could point to another selected item. A late retake could change a sent draft. | Validate both old and new photo links, match evidence to each line and recheck draft status after the model returns. AI drafting defaults to preview. |
| High | A quote followed by a withdrawal, range or currency change could still be accepted. | Withhold disputed prices, verify the item and amount in the mobile excerpt and recheck the source on save. Totals stay separate. |
| Medium | A removed contact could remain actionable. Phone-only contacts could not reach the editable recipient. A stalled callback could leave controls locked. | Respect the active directory, allow a blank recipient in the connected composer, block delivery to removed contacts, search unformatted digits and bound asynchronous waits. |

## Verification

- The final branch passed 88 Python tests, the demo check, strict TypeScript and 39 mobile tests including the five starter tests. The four components also rendered to static markup with React Native Web and a stub for icons. No physical device, browser interaction or screen reader was exercised.
- An isolated copy of I1 `a2b8e48` including I2, with the reviewed modules, B1/B4, P6 `8ee7aa9`, P7 `09503d1` and P8 `a767b3a`, passed 191 Python tests. This wider count includes the branch suites.
- A separate Maple Court 210 walkthrough used Flask's test client for the actual inspection and photo routes, then direct service calls for P1–P4. Replayed completion, simulated a timeout after provider acceptance, reconciled one send, delivered the same reply three times, acknowledged it, accepted CAD 79.99 and ran both Excel jobs twice. Home retained urgent priority and progressed from pending contact to awaiting estimate to estimate received. There was one alert, one synced reply, two exports and no SQLite foreign key violations.
- [Cross-module tests](../server/test_contractor_flow.py) exercise retry, soft deletion, caller-supplied snapshots, edited previews, manual zero pricing, reply replay and unchanged export jobs.

Run from the repository root with the README dependencies installed. The starter npm script alone includes only five tests.

```sh
python3 demo/check.py
python3 -m unittest discover -s server -q
cd mobile
npm run typecheck
./node_modules/.bin/tsc *.test.ts* Repairs.tsx Email.tsx Contractors.tsx --outDir .expo/p1234 --module commonjs --target es2022 --jsx react-jsx --resolveJsonModule --esModuleInterop --skipLibCheck --strict
node --test .expo/p1234/mobile/*.test.js
```

## Integration checks still required

1. I1 should mount Repairs, picker, Email and Thread. Pass the saved draft and verified photo receipts. Forward only supported fields to P3. Request AI with `applyToDraft: false` so cancelling replacement keeps manual text. Persist draft and operation IDs across app shutdown through the offline repository.
2. I2 should register the routes listed in the four task handoffs, use trusted database records and require the mobile preview at the public send boundary. The service retains compatibility with internal callers that confirm a saved revision without a preview. Verify provider events using the original authenticated bytes. Use provider deduplication by send request ID and reply ID across workers and process restarts.
3. Wire P7's `readReplyIds` refresh when importing P4 arrivals. P6 alone marks newly imported inbound messages unread even if another device read them. Exercise a clean-device sync and the subsequent read acknowledgement.
4. P9 should run walkthroughs 4 and 5 on iOS and Android with the mounted stack. Include offline restart, failed saves, cancelled dialer and send, delayed AI, and lost provider acknowledgements.
