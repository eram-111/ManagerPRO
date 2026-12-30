# ManagerPRO — Submission Note

Prototype for apartment move-in/move-out inspections, comparison review, repair triage, and contractor follow-up using **241 fictional apartments across nine buildings** (reference date: December 29, 2026). All records, contacts, and prices are fictional; never call or email a fixture.

## Run locally

Requires Python 3.10+ (with time zone data) and Node.js 22.13+. No keys are needed for manual walkthroughs.

```sh
# Terminal 1 — API (repository root)
python3 -m venv .venv && . .venv/bin/activate
python -m pip install -r server/requirements.txt
# Optional AI: put GEMINI_API_KEY=<key> in ignored root .env
# On macOS Python 3.13 without linked root CAs, prepend SSL_CERT_FILE=/etc/ssl/cert.pem
python -m server.api

# Terminal 2 — Expo web app
cd mobile && npm ci && npm run web -- --port 8081
```

Open `http://localhost:8081` (phone-sized window) and check `http://127.0.0.1:8000/v1/health` (`ok: true`, version 1). First launch seeds `server/runtime/` from the bundled fictional workbooks. Demo path: `Search → Maple Court · 210 → Start move-out`.

## AI tools disclosure

- **Development:** OpenAI Codex (starter, earlier branches, handoffs) and Google Antigravity / Gemini (reviews, UI refinement, fixes, synthetic demo photos, verification).
- **Product runtime:** Google Gemini Developer API (`gemini-3.1-flash-lite` default in `server/gemini.py`; override via `GEMINI_MODEL` or `INSPECTION_AI_PROVIDER=custom`). Runs only on explicit taps and never overwrites manual ratings or choices.

## Starter stack and libraries

- **Mobile / Web:** Expo (`54.0.13`), React Native (`0.81.4`), React (`19.1.0`), TypeScript (`5.9.3`), `@expo/vector-icons` (`15.0.2`), `react-native-web` (`0.21.1`), `react-native-safe-area-context` (`5.6.1`), `@expo/metro-runtime` (`6.1.2`), `expo-sqlite`, `expo-audio`, `expo-image-picker`, `expo-file-system`, `expo-crypto`, `expo-font`, `expo-notifications`, `@react-native-community/netinfo`.
- **Backend & fonts:** Flask (`>=3.1,<4`), `openpyxl` (`>=3.1,<4`), `python-dotenv` (`>=1.0,<2`), SQLite; Google Fonts (`Plus Jakarta Sans`, `IBM Plex Mono`) on web with native fallbacks.

## Photo sources and privacy

All 16 images in `demo/photos/` (7 pairs + 2 negative tests; 1,729,545 bytes, `1024×768` RGB JPEGs) are synthetic — no real apartments, tenants, cameras, or stock photos. Base scenes/edits used Nano Banana (Gemini image generation); four files used local Python Pillow (`pair-03-living-walls-2026-12-15.jpg`, `pair-04-bathroom-ceiling-2026-12-15.jpg`, `pair-05-bedroom-carpet-2026-12-15.jpg`, `neg-01-unclear-dark.jpg`). All passed visual privacy review and EXIF/XMP/IPTC/ICC/COM metadata stripping (checksums in `demo/cases.md`).

## Measured live Gemini results (`gemini-3.1-flash-lite`)

- **18 `maple-210` declines — note-based labels** (isolated Flask test client, temp SQLite, `purpose: "label"`, `evidenceIds: []`, HTTP 200; 26 items = 18 worse, 1 better `#12`, 5 same incl. `#16`, 2 uncomparable `#22` / `#26` `not_inspected`): Run 1 returned **16 suggested, 2 abstained** (`normal_wear`: 5 — `#2, #13, #14, #19, #24`; `damage`: 6 — `#3, #4, #6, #9, #17, #20`; `maintenance`: 5 — `#7, #11, #18, #23, #25`; abstained: 2 — `#5` nail holes, `#15` ceiling stain from unit 310 leak above). Run 2 (used to export [report.html](report.html) with 14 embedded paired photos) returned **18 suggested, 0 abstained** (`#5` → `normal_wear`, `#15` → `maintenance`; manager manually overrode `#3` smoke alarm from `damage` to `maintenance`).
- **Room photo analysis** (7 pairs + `neg-01`, live browser UI on `Alder Place · 103` + isolated API): flagged `#2` scuffs (`3/5`), `#3` missing smoke alarm (`2/5`), `#5` nail holes (`3/5`), `#15` ceiling stain (`2/5`), `#16` sink chip (`3/5`), and abstained on `neg-01` (`poor_visibility`). Real-model limits observed: `#25` balcony railing rated `4/5` (missed lifted flange/backed-out bolt), and `#19` carpet varied between `4/5` (browser UI) and `3/5` (API run).

## Known limitations

- No authentication or TLS (local loopback prototype only).
- Live mail sending, signed inbound webhooks, and remote push alerts are unconfigured (test doubles only).
- Physical iOS/Android checks (`demo/device-tests.md`) are pending; browser `AI skipped` state persists in `localStorage` until site data is cleared.
