# ManagerPRO submission note

Open the [PDF](report.pdf) or download the [offline HTML report](report.html) for Maple Court 210. All data is fictional.

## Run locally

Use Python 3.10+ with time zone data and Node.js 22.13+ with npm. For live AI only, set `GEMINI_API_KEY` in the ignored root `.env` before starting Flask. From the repository root on macOS or Linux, run these commands in two terminals.

```sh
# Terminal 1
python3 -m venv .venv && . .venv/bin/activate
python -m pip install -r server/requirements.txt
# On macOS Python 3.13 without linked root CAs, prepend SSL_CERT_FILE=/etc/ssl/cert.pem
python -m server.api

# Terminal 2
cd mobile && npm ci && npm run web -- --port 8081
```

Open `http://localhost:8081` at phone width (API health: `http://127.0.0.1:8000/v1/health`). Choose **Search → Maple Court · 210 → Start move-out**. The API loads the move-in sheet. Enter move-out observations from `demo/sample.xlsx` and attach dated photos. For the balcony floor, enter “Covered in snow, not checked” and select **Not inspected**. In Review, tap **Suggest labels from notes** if online with a key. Confirm or correct each decline label, then choose **Report → Generate report → Download report**. The inspection stays open.

## AI and human review

We used OpenAI Codex and Google Antigravity with Gemini for development and testing. On request, Gemini (`gemini-3.1-flash-lite`) assesses room evidence, suggests repairs and labels, or drafts contractor email. AI never runs automatically or overwrites manual choices.

**Suggest labels from notes** produced 16 suggestions and two abstentions (`#5` nail holes, `#15` unit 310 leak) on the first run. The report run yielded 18 suggestions. The manager’s labels match 17; for the missing smoke alarm (`#3`), the manager chose Maintenance for a safety check/replacement over Damage because the note records missing hardware without stating cause. Saving decisions marks earlier AI advice stale. In photo tests, Gemini abstained on dark/blurred `neg-01`, missed the loose balcony railing (`#25`, rated 4/5 vs. recorded 1/5), and varied on `#19` carpet (4/5 browser vs. 3/5 API).

## Code and photos

We used an Expo, React Native and TypeScript starter, React, React Native Web, Expo media, storage and notification modules, NetInfo, safe-area-context, vector icons, Flask, SQLite, openpyxl and python-dotenv. Google Fonts supplies Plus Jakarta Sans and IBM Plex Mono on web, with system fallbacks offline and on native. See [mobile dependencies](../mobile/package.json).

We made all seven synthetic pairs and two test images with Gemini image generation (Nano Banana) and Python Pillow. Pillow edits cover the move-out wall, ceiling and carpet in pairs 3–5 and the dark test image. The [inventory](cases.md) credits each file.

## Limitations

Local loopback prototype with no authentication or TLS. Live email, signed inbound webhooks, and remote push alerts are unconfigured (test doubles only). Physical iOS/Android checks ([device-tests.md](device-tests.md)) are pending; browser `AI skipped` draft state persists in `localStorage` until site data is cleared.
