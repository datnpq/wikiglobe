# AGENTS.md

Project guidance for **WikiGlobe** — a zero-build, zero-backend 3D interactive Wikipedia & EV charging globe.

## Philosophy & Constraints

- **No build step / works over `file://`:** Keep [index.html](index.html) and [xr.html](xr.html) self-contained vanilla HTML/CSS/JS using CDN ESM/UMD libraries (`maplibre-gl@5`, `@phosphor-icons/web`, `three@0.160.0`). Do not introduce a bundler unless explicitly requested.
- **Static data as `<script defer>` globals:** Browser `fetch()` fails on local `file://` URLs, so static datasets are emitted as `window.WIKIGLOBE_*` assignments in root `.js` files and loaded via `<script defer src="...">` in both [index.html](index.html) and [xr.html](xr.html).
- **No secrets in repo:** API keys (e.g., `RAPIDAPI_KEY` for [ev-proxy/src/worker.js](ev-proxy/src/worker.js)) live only in Cloudflare Worker secrets (`npx wrangler secret put ...`), never in client files or `wrangler.toml`.

## Repository Layout

- [index.html](index.html) — Main 2D/3D MapLibre GL v5 globe app: global + live Wikipedia geosearch tiers, theme legend filters, density heatmap, historical time slider, onboarding, search (Nominatim), EV charging layer, and i18n (`vi`, `en`, `fr`, `ja`).
- [xr.html](xr.html) — WebXR (Three.js) proof-of-concept for VR headsets (Meta Quest 3 / Pico) with controller & hand-tracking support and desktop `OrbitControls` fallback. Reuses the static `.js` data layers.
- Static data files (generated, committed at repo root):
  - [cities.js](cities.js) → `window.WIKIGLOBE_CITIES` (settlements `pop > 80000`)
  - [places.js](places.js) → `window.WIKIGLOBE_PLACES` (notable places `sitelinks >= 7` with theme codes `h`/`c`/`n`/`s`)
  - [events.js](events.js) → `window.WIKIGLOBE_EVENTS` (dated historical events `P585` + `P625`, `-1830`–`2026`)
  - [vn-events.js](vn-events.js) → `window.WIKIGLOBE_VN_EVENTS` (curated Vietnamese historical events)
  - [people.js](people.js) → `window.WIKIGLOBE_PEOPLE` (curated notable figures at birthplaces)
  - [community-ev.js](community-ev.js) → `window.WIKIGLOBE_COMMUNITY` (community BYD charging stations)
- `scripts/` — Node ESM (`node:fs`, global `fetch`, no npm dependencies) generators for the static datasets:
  - [scripts/build-cities.mjs](scripts/build-cities.mjs)
  - [scripts/build-places.mjs](scripts/build-places.mjs)
  - [scripts/build-events.mjs](scripts/build-events.mjs)
  - [scripts/build-people.mjs](scripts/build-people.mjs)
  - [scripts/build-vn-events.mjs](scripts/build-vn-events.mjs)
- `ev-proxy/` — Cloudflare Worker (`wikiglobe-ev`) proxying EV station queries with a 0.5° KV tile cache (`EV_CACHE` in [ev-proxy/wrangler.toml](ev-proxy/wrangler.toml)) and nightly cron (`0 3 * * *`).
  - [ev-proxy/src/worker.js](ev-proxy/src/worker.js) — Routes `/stations?bbox=...`, `/availability`, `/custommap`; blends NREL AFDC (US, capped by `AFDC_BUDGET = 900`) and OpenStreetMap Overpass.
  - [ev-proxy/extract_mymaps.mjs](ev-proxy/extract_mymaps.mjs) — Parses Google My Maps viewer HTML (`_pageData`) into [community-ev.js](community-ev.js).
- [README.md](README.md) & [ROADMAP.md](ROADMAP.md) — Product overview and phased checklist.

## Common Commands

### Run the Web App Locally
- Open [index.html](index.html) or [xr.html](xr.html) directly in a browser (`file://`), or serve statically:
  ```powershell
  npx serve .
  ```

### Regenerate Static Data Files
Run with Node.js (requires network access to Wikidata SPARQL / Wikipedia REST API):
```powershell
node scripts/build-cities.mjs
node scripts/build-places.mjs
node scripts/build-events.mjs
node scripts/build-people.mjs
node scripts/build-vn-events.mjs
```
To rebuild [community-ev.js](community-ev.js) from a saved Google My Maps viewer HTML file:
```powershell
node ev-proxy/extract_mymaps.mjs <viewer.html>
```

### EV Proxy (Cloudflare Worker)
Run inside `ev-proxy/`:
```powershell
cd ev-proxy
npx wrangler dev
npx wrangler deploy
```
See [ev-proxy/README.md](ev-proxy/README.md) for KV namespace setup and `RAPIDAPI_KEY` secret provisioning.

## Implementation Notes & Gotchas

- **Wikipedia `gsbbox` area limit:** Wikipedia GeoSearch enforces an empirical bounding-box area limit (~0.033 deg²). [index.html](index.html) works around this via grid-sampling (`CELL = 0.16`, `MAX_CELLS = 28`) and cancels stale requests with `AbortController`.
- **i18n coverage:** Supported languages in `LANGS` are `['vi', 'en', 'fr', 'ja']`. New UI strings in [index.html](index.html) should be added to all four locales in `I18N`.
- **EV fallback behavior:** In [index.html](index.html), `EV_PROXY` points to the deployed Worker (`https://wikiglobe-ev.dat-ngo2994.workers.dev`); setting `EV_PROXY = ''` falls back to direct Overpass `GET ?data=...` calls across three mirrors. Both `index.html` and `xr.html` merge `window.WIKIGLOBE_COMMUNITY` into the EV layer.
- **No automated test suite exists:** Verify UI changes manually in a browser (desktop & narrow mobile viewports such as 390px) and check console/network behavior for both `index.html` and `xr.html`.
