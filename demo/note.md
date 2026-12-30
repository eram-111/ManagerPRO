# ManagerPRO submission note

Open the [PDF](report.pdf) or download the [offline HTML report](report.html) for Maple Court 210. All data is fictional.

## Run locally

Use Python 3.10+ with time zone data and Node.js 22.13+ with npm. For live AI only, set `GEMINI_API_KEY` in the ignored root `.env` before starting Flask. From the repository root on macOS or Linux, run these commands in two terminals.

```sh
# Terminal 1
python3 -m venv .venv && . .venv/bin/activate
python -m pip install -r server/requirements.txt
python -m server.api

# Terminal 2
cd mobile && npm ci && npm run web -- --port 8081
```

Open `http://localhost:8081` at phone width. Choose **Search → Maple Court · 210 → Start move-out**. The API loads the move-in sheet. Enter move-out observations from `demo/sample.xlsx` and attach dated photos. For the balcony floor, enter “Covered in snow, not checked” and select **Not inspected**. In Review, tap **Suggest labels from notes** if online with a key. Confirm or correct each decline label, then choose **Report → Generate report → Download report**. The inspection stays open.

## AI and human review

We used OpenAI Codex and Google Antigravity with Gemini for development and testing. On request, Gemini (`gemini-3.1-flash-lite`) assesses room evidence, suggests repairs and labels, or drafts contractor email.

**Suggest labels from notes** produced 16 suggestions and two abstentions on the first run. The report run yielded 18 suggestions. The manager’s labels match 17. For the missing smoke alarm, the manager chose Maintenance over Damage. The note gives no cause. Saving the decisions marks the earlier AI advice as stale. In a separate photo test, Gemini missed the loose railing and rated it 4/5. The inspection records 1/5.

## Code and photos

We used an Expo, React Native and TypeScript starter, React, React Native Web, Expo media, storage and notification modules, NetInfo, safe-area-context, vector icons, Flask, SQLite, openpyxl and python-dotenv. Google Fonts supplies Plus Jakarta Sans and IBM Plex Mono. See [mobile dependencies](../mobile/package.json).

We made all seven synthetic pairs and two test images with Gemini image generation (Nano Banana) and Python Pillow. Pillow edits cover the move-out wall, ceiling and carpet in pairs 3–5 and the dark test image. The [inventory](cases.md) credits each file.
