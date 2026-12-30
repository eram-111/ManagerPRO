# ManagerPRO

ManagerPRO is an Expo and Flask prototype for apartment inspections, repairs and contractor follow-up. The demo contains **241 fictional apartments across nine buildings**. Use fictional data on a trusted development machine. The API has no user authentication. Keep it private and never call or email a fixture.

## Run locally

Use Python 3.10+ with time zone data, Node.js 22.13+ and npm. The integration checks used Python 3.13.7 and Node 22.14.0. No credentials or environment variables are required for the local manual web walkthrough.

Start the backend from the repository root in terminal one.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r server/requirements.txt
python -m server.api
```

On Windows PowerShell, create the environment with `py -m venv .venv` and activate it with `.venv\Scripts\Activate.ps1`. The API imports the trusted demo workbooks on first launch. [Check API health](http://127.0.0.1:8000/v1/health) for version 1 and `ok: true`.

Start Expo from the repository root in terminal two.

```sh
cd mobile
npm ci
npm run web -- --port 8081
```

Open [the web app](http://localhost:8081) in a phone-sized window. The API allows web requests from `localhost` and `127.0.0.1` on port 8081. Use the same browser and origin to resume local drafts. If installation on another platform reports a missing native optional package, run `npm install --no-save --package-lock=false --include=optional` in `mobile`.

## Walk through an inspection

1. Open **Search → Maple Court · 210 → Start move-out**. Choose a room, enter current ratings and attach permitted [fictional photo pairs](demo/cases.md) to their matching dates. **Skip AI** asks for confirmation. A saved draft can be resumed after a restart.
2. In **Review**, check notes and ratings. A current item marked **Not inspected** needs a reason and stays in the draft until rated. A missing historical score does not block progress. A decline can receive a manager label. Online **Suggest labels from notes** requires a configured model and an explicit tap, including after Skip AI.
3. For a portable comparison, rate every current item, confirm a label for each decline, then choose **Report → Generate report → Download report**. The HTML embeds uploaded photos. This action leaves the inspection open. The proposal to allow explicitly uninspected items in this report is [pending](PLAN.md#open-decisions). Keep the organizer's snow-covered floor unscored in the original scenario. Use a separate fictional fully rated walkthrough for report and completion testing.
4. Choose **Save & Next** and review the repair selection. Finishing with zero repairs ends the flow. Otherwise a single pending order opens the contractor picker. **Skip** leaves it pending. Drafting and opening the dialer do not confirm contact. Only a configured transport can confirm a send. Contractor replies open their threads in Inbox. Review estimate suggestions and enter per-item CAD amounts. Zero is a valid price.
5. After completion syncs, tap the Home status indicator **Sync and reminders → Show Excel downloads**. Choose the inspection workbook or current monthly roll-up. Drafts and report generation create no completion workbooks. The [artifact list](http://127.0.0.1:8000/v1/exports/artifacts) also provides API-relative download paths. Workbook import preview and commit are [API operations](shared/README.md#workbook-imports-and-d6-excel-exports).

**Home** ranks each apartment once using the highest-priority matching task. Work-type and urgency filters apply to the same task. **Inbox** combines move reminders, replies and work updates independently of Home filters. Apartment details support to-dos, move rescheduling and inspection history. Try Alder Place 101 for move-in and a blank checklist.

## Offline use and storage

Open the app and load each required apartment while connected. The bundled index and Maple Court baseline are available without the API. Other checklists need a first online load. Native storage uses SQLite and app files. Web uses IndexedDB and localStorage. The web bundle still needs a web server to load or refresh.

Capture and edit offline, then reconnect or tap **Sync now**. Sync uploads queued evidence before dependent edits, reconciles completion receipts and pulls changes. It never requests AI or sends a draft automatically. Check conflicts before discarding edits. If the API confirms the draft is missing, **Keep my edits** retries from revision zero with cached files. Discarding removes local edits and any provisional finish.

The backend keeps its SQLite database, evidence and exports under ignored `server/runtime/`. Clearing app data can lose unsynced records. Keep the original workbooks and generated fixtures together. [Regeneration instructions](demo/README.md#regenerate-and-verify) describe which files are rebuilt.

## Configuration

**Server** — Optionally copy `.env.example` to `.env` at the repository root before starting the API. The default app loads this file automatically. Existing process variables take precedence. Restart the API after changes. Keep keys on the server only.

| Setting | Use |
| --- | --- |
| `INSPECTION_HOST`, `INSPECTION_PORT` | Defaults are `127.0.0.1` and `8000`. |
| `INSPECTION_BUILDING_ZONES` | Optional JSON object keyed by unit ID or building name, with IANA time zone strings. Used for local completion dates and reminder calculations. |
| `GEMINI_API_KEY` | Create a [Google AI Studio key](https://aistudio.google.com/apikey) and paste it into the ignored root `.env`. Never put it in the mobile app. |
| `GEMINI_MODEL` | Defaults to `gemini-3.1-flash-lite`. Supply a model ID without a URL or `models/` prefix to override it. |
| `INSPECTION_AI_PROVIDER` | Defaults to `gemini`. The older endpoint settings only apply if you explicitly select `custom`. |

Restart `python -m server.api` after setting the key. In Review, save a decline with a written observation and tap **Suggest labels from notes**. Check the explanation before accepting or correcting the suggestion.

Gemini receives only explicit requests for note labels, room ratings, repair recommendations or email drafts. Room requests can send selected photos and voice clips directly to Gemini. No separate transcription key is needed. Drafting an email never sends it. Use only fictional evidence. A missing key leaves manual entry available and a failed Gemini request never retries through another service.

Missing providers leave manual workflows available. The server factory accepts `mail_transport`, `reply_verifier` and `reply_notifier` adapters. Live mail delivery, authenticated inbound webhooks and reply push delivery are unconfigured. Tests use local doubles. Provider, hosting, retention and reminder-time choices remain with the owners.

**Expo** — Put only public settings in `mobile/.env`. Expo includes them in client bundles. Restart Metro with `npm start -- --clear` after changing them.

| Setting | Use |
| --- | --- |
| `EXPO_PUBLIC_API_URL` | API origin without `/v1`. Web defaults to `http://127.0.0.1:8000`. Native needs a reachable origin to sync. |
| `EXPO_PUBLIC_BUILDING_ZONES` | JSON mapping of unit IDs or building names to IANA zones. Match the server configuration. Unit overrides take precedence. |
| `EXPO_PUBLIC_REMINDER_TIME` | Owner-chosen local time in 24-hour `HH:mm` format. Native move alerts require all buildings covered, a valid time and permission in **Sync and reminders**. In-app reminders remain available with device-local fallback dates. |

For native testing use an Expo SDK 54-compatible environment. Run `npm start` in `mobile`, or `npm run android` / `npm run ios` with a local emulator or simulator. iOS Simulator requires macOS. A phone's loopback address points to the phone. Use a trusted development HTTPS endpoint or an isolated network with a reachable API bind address. Android cleartext rules and iOS transport restrictions may block LAN HTTP. The app identifiers in `mobile/app.json` are local demo values. Native camera, microphone, notification delivery and Android activity recovery still need [device checks](demo/device-tests.md#5-physical-device-execution-checklists-ios--android).

## Checks

Run from the root with the Python environment active and mobile dependencies installed.

```sh
python demo/check.py
python -m unittest discover -s server -v
python -m unittest demo.test_device_tests -v
cd mobile
npm run typecheck
npm test
npx expo export --platform web --platform android --platform ios
```

Expo export verifies JavaScript and Hermes bundles. It does not sign or install native applications. See the [integration report](handoffs/final-merge.md) for tested flows and limitations.

## Project guide

- [Approved decisions and open proposals](PLAN.md), [tasks](TASKS.md) and [collaboration instructions](AGENTS.md)
- [Mobile client](mobile/README.md), [server](server/README.md) and [HTTP contract](shared/README.md)
- [Demo data and submission checklist](demo/README.md) and [device testing](demo/device-tests.md)

Owners control publishing and submission. Freeze the submission repository and video by noon ET on December 30, 2026. Keep later development separate.

## Commit privacy

Before the first commit on each PC, use your own GitHub handle and the exact noreply address in [GitHub email settings](https://github.com/settings/emails). Set `user.name` and `user.email` with `git config --local` in your clone. Local settings do not follow a clone. Keep your name, school and employer out of the submission and check what your public profile displays.

Run `python3 demo/check_identity.py` before committing and pushing. It checks both the effective author and committer, including environment overrides, and all commits reachable from HEAD. It reports only commit IDs and affected fields. Check older commits separately if the scan fails. Changing Git settings only affects future commits.

Before making the repository public, refresh the remote branches and tags in a full clone and check all local refs.

```sh
git fetch --all --prune --tags
python3 demo/check_identity.py --all
```

This is a format check. It cannot verify account ownership, identify real names embedded in handles, or inspect messages, file contents, pull requests or recordings. Review those separately using the [submission checklist](demo/README.md#submission-gate).
