# Apartment inspections

A cross-platform property manager app in progress. Start with the [build plan and decisions](PLAN.md). Pick a [task](TASKS.md) and follow the [handoff guide](AGENTS.md) when working across machines.

**Current starter** — A read-only Expo app with Home, Search, Contractors and Inbox. Browse **241 fictional apartments** in nine buildings, combine work types and urgency filters, look up units and browse move dates, sample replies and work updates. A Python Flask API imports the demo workbooks into SQLite.

**Next** — Capture move-out observations, review AI labels, correct one and generate a report with paired photos. The [approved decisions](PLAN.md#approved-decisions) include optional AI suggestions from notes, move reminders and both completion and monthly Excel exports. Those integrations, the four-stage editor, contractor actions and offline write sync remain planned. See the [demo checklist](demo/README.md) for the December 30 deadline.

## Run locally

Use Node 22.13+ and Python 3.10+. From this repo's root, run the API in one terminal.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r server/requirements.txt
python -m server.api
```

On Windows use `py -m venv .venv`, then `.venv\Scripts\Activate.ps1` in PowerShell. The API loads the trusted workbooks on first run. Check [health](http://127.0.0.1:8000/v1/health).

In a second terminal from the root, start the client.

```sh
cd mobile
npm ci
npm run web
```

The lockfile was assembled from a Linux package cache. If another OS reports a missing native optional package such as Lightning CSS, run `npm install --no-save --package-lock=false --include=optional` in `mobile` with registry access.

Open [localhost:8081](http://localhost:8081) and use a phone-sized view. Tap **Search → Maple Court · 210 → Bedroom**. For the native client use `npm start` with a compatible Expo SDK 54 development environment, or `npm run android` and `npm run ios` with local emulators. See [mobile setup](mobile/README.md) for the API URL. Without a server the fixture index and Maple Court baseline still work.

## Repository map

| Location | Start here for |
| --- | --- |
| [mobile/](mobile/README.md) | Phone and web UI, navigation, local data and sync plan |
| [server/](server/README.md) | Flask routes, SQLite import, tests and backend design |
| [shared/](shared/README.md) | Data contract and phone fixtures |
| [demo/](demo/README.md) | Original and generated Excel files, checks and submission walkthrough |
| [handoffs/](handoffs/S0.md) | Completed work, current owners and exact next steps, one file per task |

## Checks

```sh
python demo/check.py
python -m unittest server.test_starter -v
cd mobile
npm run typecheck
npm test
```

## Share the repo

Create a private, empty GitHub repo with no licence, README or initial commit. From this Git root, replace `YOUR_REPOSITORY_URL` with its URL. The owners control publishing and submission.

```sh
git remote add origin YOUR_REPOSITORY_URL
git push -u origin main
```

Each contributor should use their own GitHub handle and the exact noreply address from [GitHub email settings](https://github.com/settings/emails). This lets GitHub credit commits without publishing a school or personal email. Local settings do not transfer when you clone. Check the effective identity before committing.

```sh
git var GIT_AUTHOR_IDENT
git var GIT_COMMITTER_IDENT
```

If either identity is wrong, [set your commit email for this repository](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address) and use `git config --local user.name` with your handle. Check that your public profile and work do not reveal your name, school or employer.

One teammate can begin M1 while the other starts B1. Additional agents can claim B2, B3, B4, R1 or Q1 against the shared examples. Do not commit credentials, actual tenant records or identifying photos.
