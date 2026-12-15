# Up8 FieldForge

**Geological Provenance & Lapidary Metrology** for Unique Perspective 8.

Single-file progressive web app for field specimen intake, dual-station photography, diagnostic tests, specimen ledger with lineage, AI copilot, printable labels, and Google Sheets export.

## Features
- **Station A — Field Mobile**: locality selector (PEN, PRI, OLI, SUM, SIM/TUL, OKAN, YEL, HED, custom), GPS capture, front + back photo upload (each file is checked to be a readable image; saving without one asks for confirmation), optional field video (≤30s; stored in IndexedDB, not localStorage), weight (grams), size L×W×H in inches, visual description
- **Station B — Workshop**: cabochon stencil / metrology notes, kerf guidance, dimensional tracking after slabbing
- Diagnostic protocol: Mohs (with value), SG (with value), streak (with color), acid, UV, magnet, candling, soundness + notes
- Master specimen ledger with front + back photos, optional video player, weights, dimensions, tests, appraisals, localStorage (v3) + IndexedDB video blobs, and v2→v3 migration
- AI assistant / copilot (rules-based, extensible to external model): suggests possible ID, rough value range, disposition (throw it back / educational / jewelry-lapidary / crush-process), plus SG formula and kerf reminders
- Export: JSON download, Google Sheets webhook (Apps Script), printable specimen drawer labels
- Branding and direct links to uniqueperspective8.com and the education hub
- Mobile-first, offline-capable for Okanagan field use

## Usage
Open `index.html` in a modern browser (or host on GitHub Pages / SiteGround / Vercel).

All data stays local in the browser unless you export. Ideal for offline field work.

For Google Sheets sync: deploy an Apps Script web app and paste the webhook URL in the Export tab. Exports send string metadata only (photo yes/no flags; `videoName`, `videoMime`, `videoSize`, `videoUrl`) — video bytes stay in the browser IndexedDB keyed by specimen `id`.

### Photos and the Drive intake inbox
- **Front and back photos** (these replace the old "rough" and "slab" slots) are re-encoded on the device to JPEG (max 2400 px) and kept in IndexedDB (`up8_fieldforge_photos`). New photos are written under both `<id>:front` / `<id>:back` and the legacy `<id>:rough` (front) / `<id>:slab` (back) keys, so older records and the Drive-bundle processor keep working. The ledger shows both thumbnails, and each ledger entry has an **Add / Replace front/back photo** button.
- Drive bundles keep `schema: up8-fieldforge-bundle/1` and the `photos.rough` (front) / `photos.slab` (back) keys, plus a `photoSides: { rough: "front", slab: "back" }` label. Exports also add `photoFront` / `photoBack` yes/no flags next to `photoRough` / `photoSlab`.
- Remembered on the device: last locality and the Sheets webhook URL. **Send to Sheets** reports "request sent, can't confirm" because a `no-cors` request hides the response.
- Optional **Rock ID** field (`UP8-<LOC>-NNN`); leave blank and the next free number for the locality is assigned when the bundle is processed.
- **Send photos to Drive inbox** (Export tab) packs every specimen not yet sent into one `up8-intake-<time>.json` (`schema: up8-fieldforge-bundle/1`, photos as data URLs) and opens the share sheet (or downloads). Save it to Google Drive › `01_Intake_Media/_Inbox`.
- A box-side job then removes backgrounds locally (no cloud AI), saves JPGs on brand black `#0B0D10`, files them under `UP8 Specimen Photos + Vids/<Rock_ID>/`, and logs a row in the **Field Intake** tab of the COMPLETE sheet. The app itself makes no network calls for this.

### Remove background (Front / Back photos)
- Each photo has a **Remove background** button (Station A once a photo is chosen, and the Ledger for saved specimens). It opens a before/after preview, lets you pick a **white** or **transparent** background, then **Use cut-out**, **Revert to original** or **Cancel**.
- It runs entirely in the browser (ONNX Runtime Web + the U²-Net-P model, both MIT/Apache-2.0 and self-hosted in `vendor/bgremove/`). No API key, nothing is uploaded.
- The engine (about 15 MB: 10.5 MB WebAssembly + 4.6 MB model) is downloaded the first time someone taps the button, then kept by the service worker (`fieldforge-bgremove-v1` cache) so it works offline. It is **not** precached, so installing the app stays small.
- Storage: the normal keys (`<id>:front` / `:back` and the legacy `:rough` / `:slab`) always hold the version to show and export, so the Ledger thumbnails and the Drive bundle use the cut-out. The photo you took is kept at `<id>:front:orig` / `<id>:back:orig` so it can be reverted. White cut-outs are JPEG, transparent ones are PNG; cut-outs are at most 1600 px on the long edge.
- Records get `bgFront` / `bgBack` (`white`, `transparent` or empty). Exports append `bgRemovedFront` / `bgRemovedBack` (`white` / `transparent` / `no`) at the end, so existing Sheet columns don't shift. The Drive bundle is still `bundle/1` with `photos.rough` / `photos.slab`; a transparent cut-out arrives as a PNG data URL.

### Specimen video notes
- Capture or upload via Station A (`accept="video/*"`, max duration 30s; warn if file > 50 MB).
- Blob stored in IndexedDB (`up8_fieldforge_videos`) under the specimen `id`; ledger plays it locally and can show an optional external `videoUrl`.
- Storage key: `up8_fieldforge_specimens_v3` (auto-migrates from `..._v2` and assigns missing ids).

### Dimensions in inches
- The Station A **Size L × W × H** field is in **inches**. New specimens are saved with `sizeUnit: "in"`. If the typed size names another unit (`cm`, `mm`), that unit is recorded instead.
- Specimens saved before this change were entered under a "(cm)" label and have no `sizeUnit`. They are **not rewritten**. The Ledger and printed labels show them converted to inches with the original next to it, for example `2.05 × 1.5 × 0.83 in (saved as 5.2 × 3.8 × 2.1 cm)`. A unit written in the saved text (`mm`, `cm`, `in`) is honoured.
- Exports (JSON, Sheets webhook, Drive bundle) keep the `size` column exactly as saved and append `sizeUnit`, `sizeInches`, `cabNotesInches` and `metrologyInches` at the end, so existing Sheet column positions don't shift. The Drive bundle stays `schema: up8-fieldforge-bundle/1`.
- Station B workshop placeholders and the assistant's kerf reminder use inches. In exports, workshop text is converted only where a quantity names `mm` or `cm`.

### Auto-fill with Gemini (Station A)
- **Auto-fill with Gemini** sits under the Front/Back photos. It sends the photos (resized to 1024 px, plus up to 3 small frames from the optional video) to a small Vercel function, `server/`, which holds the Gemini key. The key never reaches the app.
- Gemini's answer appears as **suggestions** with a confidence tag and a one-line reason. Nothing changes in the form until you press **Accept** (or **Accept all high/medium confidence**). Each value can be edited first, and **Dismiss** skips it. Nothing is saved until you press **Save Specimen**.
- Suggested: material (added to the start of the description), description, size (only if a ruler or coin is visible), Mohs, SG and streak **reference values for the material (not measurements; the test checkboxes are left alone)**, a locality guess (usually none), and quick confirm-tests. Disposition and alternative IDs are shown for information only.
- Needs a connection; offline it says so and the rest of the app works as before. GPS is never sent.
- Client code: `autofill.js` (one `<script>` tag in `index.html`). Server: `server/api/autofill.js`, deployed as Vercel project `up8-fieldforge-ai` (https://up8-fieldforge-ai.vercel.app/api/autofill). Env vars: `GEMINI_API_KEY` (sensitive), `FF_APP_TOKEN` (must match the token in `autofill.js`), optional `GEMINI_MODEL`, `GEMINI_THINKING`, `FF_EXTRA_ORIGINS`.
- Model: `gemini-3-flash-preview`, falling back to `gemini-3.1-flash-lite`. About $0.003 per specimen.
- Protection: Origin allow-list, shared app token (not secret), per-IP and daily rate limits, size caps. Set a monthly spend cap on the Gemini key in Google AI Studio.

## Integration with uniqueperspective8.com
- Header and footer link back to the main site and education hub.
- Specimens can later feed educational pages, "Know the cut" cabinet, or shop provenance stories.
- Hosting: GitHub Pages from `main` with the custom domain in `CNAME` (`fieldforge.uniqueperspective8.com`).

## Possible next refinements
- Real AI endpoint (prompt to Grok or local model) while keeping private data local
- MINFILE / claim reference fields and AR intake overlay
- Dual-image AI enhancement pipeline formulas for Sheets
- Vein Ledger direct sync

Part of the 1Unique8 ecosystem. Raw Origins. Refined Craft.