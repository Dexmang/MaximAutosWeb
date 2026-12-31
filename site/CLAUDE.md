# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> ## ⚠️ COMPLIANCE HARD RULES — read before ANY change
> Anything touching maximautos.com, the Google Business Profile, or Maxim ad copy MUST follow
> **`businesses/maxim-autos/operations/compliance-guardrails.md`**. Non-negotiables:
> - **Never render a `VehicleCard` payment ("$X/mo est.") without the Reg Z footnote on that page**
>   (down payment + APR + term). Canonical text is in the guardrails doc §D3.
> - **Never imply guaranteed financing/approval.** Keep "all credit levels" conditional.
> - **Never call a car "certified"** (no CPO program). **Keep the all-in zero-doc-fee price.**
> - **No overpromise:** never "Total Protection"/"total/complete/full protection"/"guaranteed" (cars are AS-IS). Powertrain claims must always say **"qualifying"** — never "on every sale" or unqualified.
> - **NAP must match exactly:** Maxim Autos · 9101 Terminal Ave, Skokie, IL 60077 · (847) 510-8947 · lic. DL7667.
> - **GBP is no longer frozen** (verified 2026-07-24, day-0 audit; support case 3-6365000041662 is moot and retired). New rule: **every GBP mutation needs Jerry's explicit per-change approval first**, capped at 2 touches/week in the cooling window (one per session, 48-72h apart). No badge-graphic images ever. See `businesses/maxim-autos/operations/compliance-guardrails.md` Part A and `businesses/maxim-autos/operations/google-local-domination-2026-07/design/SPEC.md`.
> If a change would break a rule, STOP and flag it.

## Commands

```bash
npm run dev       # Start dev server (default port 4321; PKA launch config uses --port 4324 via "maxim-dev")
npm run build     # Production build (outputs to dist/)
npm run preview   # Serve the production build locally
```

Dev server is launched from the PKA root via `.claude/launch.json` config named `maxim-dev`, pointing to `businesses/maxim-autos/website/site` on port 4324.

## Architecture

**Stack:** Astro 5 (static output) + Tailwind CSS 3 + vanilla JS only. No React/Vue/Svelte — everything is `.astro` files or inline `<script is:inline>` blocks.

**Base URL:** `astro.config.mjs` sets `base: isVercel ? '/' : '/MaximAutosWeb'`. Every internal link and asset reference must use `const base = import.meta.env.BASE_URL.replace(/\/$/, '')` and prefix with `${base}/`. Forgetting this breaks dev but works on Vercel — always use the prefix.

**Public assets:** `publicDir: '../web_assets'` — the public directory is one level up from the site root, at `businesses/maxim-autos/website/web_assets/`. Brand assets live in `web_assets/brand/`, vehicle photos in `web_assets/vehicles/`.

**Deployment:** GitHub → Vercel auto-deploy on push to `main` at `github.com/Dexmang/MaximAutosWeb`. Vercel sets `VERCEL=1`, which switches the site/base config to production values.

## Data Layer

`src/data/vehicles.json` is the data file the site renders, but it is GENERATED, not
hand-edited. **DealerCenter is the single source of truth** (cars + price + photos +
copy): the committed `dc-inventory.json` snapshot of the latest OAP feed IS the
in-stock list. `scripts/build-inventory.js` writes `vehicles.json` from that snapshot;
CarGurus is only a VIN-keyed `dealRating`/`priceSavings` overlay (best-effort scrape)
and can never add or remove a car. Feed-absent = sold immediately (VDP kept for SEO),
guarded so a bad feed can't wipe the lot. Full pipeline:
`businesses/maxim-autos/operations/inventory-pipeline.md`. Key vehicle fields: `slug`,
`status` (`available`/`sold`), `price`, `photoPath`, `photoPrefix`, `primaryPhotoUrl`,
`dealRating`, `priceSavings`, `stockNumber`.

DealerCenter snapshot files (exported from `pka_hub.db` by the OAP pull, read by the
sync — `pka_hub.db` is unreachable from CI, hence the committed snapshots):
- `dc-photos.json` — VIN → DealerCenter CDN photo URLs (photos for cars CarGurus knows)
- `dc-inventory.json` — VIN → full DC record + VIN-decoded specs (adds new cars)
- `vin-trims.json` — VIN → cleaned trim fallback
- `inventory-meta.json` — feed heartbeat. `lastUpdated` drives the footer's
  `IUlive`/`IUverify` flip; `recent` is a newest-first list of successful publishes
  (capped at 5) and the footer renders the top two as the last two feed updates.
  Written by `operations/pull_oap_sftp.py` on publish only, never by a no-op poll.

**Owner-excluded stock:** units whose stock number starts with **E** (e.g. E613770)
belong to Choni, not Maxim Autos, and must NEVER appear on the site or in the Google
feed — no card, no VDP (live or SOLD), no feed row. The single predicate lives in
`scripts/stock-rules.mjs` and is applied by BOTH `build-inventory.js` (drops them
from the DC set, purges strays from `vehicles.json`) and `build-gmc-feed.js`
(drops them from the parity book of record so a photo-less E-unit can't fail
`--strict` and freeze the sync). Owner's standing rule, 2026-08-31.

Other data files:
- `hold-vins.json` — "web hold" list. VINs here are OMITTED from `vehicles.json`
  entirely (no card, no SOLD VDP, absent from the Google feed) instead of being
  marked sold when they leave the DC feed. For DealerCenter "Inbound" units: the OAP
  feed has no status, so a pulled car looks identical to a sold one. The hold
  auto-releases when the VIN returns to the DC feed. Maintain with
  `operations/hold_unit.py`; full rationale in `operations/inventory-pipeline.md`.
- `sold-override.json` — owner-declared SOLD list, the bridge between a car selling and
  DealerCenter being updated that evening. `build_vehicles_json.py` subtracts these VINs
  from the active feed set, so the car drops out of `dc-inventory.json` and is soldified
  normally: off the grid, SOLD VDP kept for SEO, out of the Google feed. Entries prune
  themselves once the VIN really leaves the feed. Unlike `hold-vins.json` this keeps a
  SOLD page; unlike the retired `manual_sold` flag it works while the VIN is still in the
  feed, so use it ONLY for a sale Jerry has confirmed. Rationale:
  `operations/inventory-pipeline.md`.
- `reviews.json` — on-page review content, MIXED platforms, newest first. Every entry needs a
  `source` (`"Google"`, `"Cars.com"`, ...) and a real `rating`; both drive rendering (see
  `ReviewRotator.astro`). An optional `lang` (`"es"`) marks a review written in Spanish, and an optional
  `"home": false` keeps a review that needs its context off the home pages. The
  home pages show six: the newest with 300 characters or fewer (a review is picked or not,
  never trimmed), English on `/`, Spanish first on `/es`. `/testimonials` shows all, under a
  line that says it is a selection. `PriceVoices` ranks by how many price words a review uses.
  Hand-curated, not scraped — the scraper was retired 2026-05-25. Refresh recipe (2026-11-26):
  text copied from the Google Maps "Newest" list in the owner's Chrome (clipboard, checksum
  checked, never retyped), `date` = the Chicago date of Google's "left a review" email, and
  every name checked against `reviews-excluded.json` first. A review under 4 stars is held
  for the owner's decision, not published and not silently dropped.
- `reviews_meta.json` — aggregate rating + count. **Must equal the LIVE Google figure**
  (guardrail A9/D2), Google-only regardless of what platforms `reviews.json` mixes in.
  Also mirrored in prose in `web_assets/llms.txt` — update both together.
- `suburbs.json` — powers the `used-cars-[city]-il.astro` dynamic SEO pages
- `cargurus-vin-stats.json` / `cargurus-dealer-stats.json` — VDP view counts + dealer stats
- `faq.json` — FAQ page content
- `zip-states.json`: GENERATED by `scripts/build-zip-states.mjs` (with `web_assets/brand/us-map.svg`), ZIP to state for the delivered price `OtdEstimate` shows outside Illinois (Jerry, 2026-12-31). The shipping bands and the ST-58 pickup tax rates live in `OUT_OF_STATE` in `scripts/facts-core.mjs`; recheck ST-58 every January and July. A state with no band says Jerry quotes it: never fill one with a guess.
- `icon-names.json` — GENERATED by `scripts/build-icons.mjs` in the prebuild: the Material Symbols glyphs the source and data use. `Layout.astro` passes them to Google Fonts as `icon_names`, so the icon font is a few tens of KB, not 1.14 MB. An icon that arrives through data is picked up by the build that first renders it; `node scripts/build-icons.mjs --check` after a build proves every rendered icon is in the list.
- `fonts.json`: GENERATED by `scripts/build-fonts.mjs`, last in the prebuild (2026-12-10). The script downloads Inter, Manrope and the icon subset into `web_assets/fonts/` (not committed, hashed names) and writes the font rules here; `Layout.astro` inlines them and preloads three files. The committed file says `ok: false`, which makes Layout link the Google style sheets as before; a build with no network does the same. Restore it with the other generated data files before committing.
- `hero-seasons.json` — which home page hero picture shows on which dates (Chicago time), read at build time by `src/lib/hero-season.ts`. Since 2026-11-26: `hero-family-winter` from Nov 1 to Mar 31, `hero-family` the rest of the year. Each name is a `.jpg` and a `.webp` in `web_assets/brand`, 1024 by 572; a season whose files are missing is skipped. The default share image (`og:image`) follows it. `HERO_DATE=2027-04-15 npm run build` shows another date. A new season is one more picture pair and one more line here.
- `holiday.json`: the temporary holiday look of the whole site (Jerry, 2026-12-18): the full look in the hero of the two home pages, a slim band under the trust strip on every other page (`Layout.astro`), dated periods with an English and a Spanish greeting and a plain note for closures; a period with `santa: true` also shows Santa in place of the family photo. The visitor's browser picks the period in Chicago time (`components/Holiday.astro`), so it changes and ends at midnight without a build; after the last date `src/lib/holiday.ts` renders none of it. The band has its own height because lights hung over a vehicle page covered the car photo. Pictures: `web_assets/brand/holiday`. `HOLIDAY_DATE=2026-12-24 npm run build` shows another build date. Delete nothing in January; new dates bring it back.
- `hours.json` — store hours for `OpenToday.astro` (the "open today" line on the vehicle page): the weekly table plus dated `special` entries (closed, custom hours, or `unconfirmed` for a holiday Jerry has not answered yet). Confirmed `special` days also print by themselves in the footer, on both contact pages and in the LocalBusiness schema, from three weeks ahead (`src/lib/holiday-hours.ts`). The footer, the contact page and the LocalBusiness schema still type the weekly hours themselves; change all of them together, and the Google Business Profile with them.

## Page & Component Structure

`src/layouts/Layout.astro` — the universal shell. Handles `<head>`, GA4 (pageview + `generate_lead` events), and the trust strip that appears on every page (white on navy below lg, white on orange from lg up, since 2026-12-11). Accepts named slots: `header`, `footer`, `structured-data`.

`src/components/Header.astro` — sticky nav with mobile menu. Nav links are defined as arrays (`primaryLinks`, `secondaryLinks`) at the top of the frontmatter.

`src/components/ReviewRotator.astro` — rotating review card, rendered TWICE per homepage (desktop card absolutely positioned over the hero photo, plus a mobile card in the hero content flow — the desktop one can't just be unhidden because on mobile the photo is a clipped 176px strip). Because it renders more than once, everything is scoped via `data-*` on the card, never ids; one hoisted script self-wires every `[data-review-rotator]`. `lang` prop switches EN/ES copy. **Compliance: attribution is driven by each review's `source` — the Google logo + "Google Review" label render ONLY for `source === 'Google'`. Never hardcode a platform label, and never emit non-Google reviews as `Review` JSON-LD.**

`src/components/VehicleCard.astro` — inventory card used on the inventory page and homepage. Uses a stretched `<a>` link pattern. Since 2026-11-26: the photo box is 4:3, the shape of the photo, so the whole picture and its baked overlay show; the picture is a self hosted WebP at 400, 640 and 1024 px cut from the DealerCenter 1024/768 file (`src/lib/dc-image.ts`), with the CDN JPG list and `window.maximImgFallback` behind it; the CarGurus badge shows for Good and Great only, never Fair (same rule on the vehicle page); `headingTag` lets the inventory grid render the car name as an h2.

`src/components/CarfaxButton.astro` — the "SHOW ME THE CARFAX" report row that opens the car's free CARFAX report in a new tab. VEHICLE PAGE ONLY (Jerry, 2026-11-27): it sits right under the name, price and facts line on every screen, and the report link never appears where a car is listed. `VehicleCard` carries no CARFAX label and no CARFAX link at all (Jerry, 2026-11-27, removed both); do not add either back. The design is the report row Jerry picked from three options: soft panel, report icon, "SHOW ME THE" in `orange-ink` beside the black tile wordmark, one plain line under it, chevron. Its top line cannot wrap, so it steps down a size under 390 px and drops the icon box under 340 px; check any change at 320, 360, 375, 390 and 412 px, because an earlier fixed width version pushed the page sideways on a 360 px phone. The URL and the on/off switch live in `src/lib/carfax.ts` (partner `DVW_1`). No VIN or a sold car: a plain "Free CARFAX" label, never a dead link.

`src/components/credit-app/CreditAppForm.astro` — the full credit application (Jerry, 2026-12-09), one component for `/apply` and `/es/aplicacion-de-credito` (`lang` prop). Four steps (You, Home, Work and income, Finish); each step checks its own fields before Next, and fields in a hidden block are disabled, never silently required. Field names and option values are the contract in `businesses/maxim-autos/operations/finance/credit-app-fields.md`; option values are DealerCenter labels. Progress is kept in `sessionStorage` (`maxim_credit_draft`), never the SSN or DL number. `/apply?stock=J10284` picks the car; the prequal form on `/financing` hands name, email and phone over through `sessionStorage` (`maxim_prefill`), never the URL. Below lg, `Header.astro` shows a band inside the sticky nav on every page except the application itself, split since 2026-12-31 into an orange "Credit application" half and a navy "We ship nationwide" half that opens the ZIP box on the shipping page (Jerry, 2026-12-09; since 2026-12-10 it slides away while the visitor scrolls down and comes back on the first scroll up, and a pinned row under it carries the class `pinned-under-band`), and the phone sticky bar's fourth cell and the vehicle page's sticky bar both say Credit App (Solicitud in Spanish). Backend: `api/credit-app.py` (encrypted blob plus alert) and `api/credit-app-view.py` (escaped viewer plus a `maxim-app-export` JSON block, no SSN or DL number, for `db_tools/db_credit_apps.py import`).

`src/components/OpenToday.astro` — one line in the vehicle page call ahead box: open now, opens later today, closed, by appointment, or holiday hours, computed in the visitor's browser in Chicago time from `hours.json`.

`src/components/LocationBar.astro`: the address with the pin and a Directions pill, under the header on every page below lg (Jerry, 2026-12-30). The Google Maps link for every tappable address is `src/lib/location.ts`. The holiday look takes an optional `look: "newyear"` per period in `holiday.json` (gold garland and fireworks instead of colored lights and snow).

`src/components/TextJerryDialog.astro` — vehicle page only. On a device with a mouse, a click on any `sms:` link opens this dialog instead (the switch lives in Layout's click listener): the number, a build time QR code (`src/lib/qr-svg.ts`) that opens a text naming the car, and a question form posting to the contact Formspree endpoint with a subject starting `Vehicle Question:`. Phones are untouched.

`src/pages/vehicle/[slug].astro` — vehicle detail page. Has two separate slider-based payment calculators: mobile (prefix `m-fin-`) and desktop sidebar (prefix `sb-fin-`). The page reads vehicle price from `data-vehicle-price` on a DOM element.

The full screen photo viewer is `src/lib/photo-viewer.ts` (Jerry, 2026-11-26), built on PhotoSwipe 5 (pinned in `package.json`): swipe left and right, pinch or double tap to zoom, swipe down or up to close, and the Back button closes it and stays on the page. Arrows stay visible on touch screens on purpose, and a one line hint names the gestures on the first open (`localStorage` key `maxim_photo_hint`). The module, its styles included, is fetched on the first touch of the gallery through `window.maximOpenPhotos`; the page itself carries a 2 KB script and no viewer style sheet. The old `<dialog id="lightbox">` stays in the page as the fallback when that fetch fails. GA4: `photo_viewer_open` and `photo_viewer_close` (`photos_seen`, `photos_total`).

Two layouts share one source (Jerry, 2026-11-26). **Desktop, lg and up:** header card, photo grid, two columns with the sidebar; unchanged apart from the 4:3 main photo. **Below lg:** photos first (the gallery section is shown ahead of the header card with CSS `order`, so the h1 stays first in the source), on phones as a swipe strip whose slides after the first load on approach; then name and price, the facts line with MPG, the estimate folded to its total (`OtdEstimate collapsible`, a `<details>` that opens in place), the cap line (`TrustPair vdp-cap`), the call ahead box, the features as chips (`VdpFeatures variant="chips"`), then specs and description, and `Price and payment` (fee chip, fee sentence, Google row, payment estimate with its Reg Z line, payment calculator) ahead of the FAQ. The vehicle price must stay the largest dollar figure on the page: 30 px in the header against 18 px for the folded total and 20 px open.

## Design Tokens

Defined in `tailwind.config.mjs`:
- `navy` (#0a2540) — primary dark color
- `orange` (#f08010) — brand accent / CTAs
- `surface` (#f8f9fa) — page background
- `font-headline` — Manrope (bold headings)
- `font-body` — Inter (body text)

Icons: Google Material Symbols font (`material-symbols-outlined` class), not SVG. Use `style="font-variation-settings:'FILL' 1;"` for filled variants. The font is subset to the glyphs in use (`icon-names.json`, above); a new icon needs nothing beyond using it in a template or in data.

`orange-ink` (#a85400) is the orange for TEXT on a light background; the brand `orange` is 2.69:1 on white. Text ON an orange bar (the phone credit band, and the differentiator strip from lg up) is WHITE since 2026-12-11: Jerry does not like navy type on orange and chose white after seeing both, knowing white on brand orange is 2.69:1 against the 4.5:1 line. Do not switch it back to navy for a contrast score; raise it with him first. (Navy, 5.77:1, ran 2026-12-10 to 2026-12-11.) **Orange budget (Jerry, 2026-12-11, after the orange audit):** one full width orange bar per screen at most. Below lg that bar is the credit band, so the strip is white on navy there. No section has an orange background: a closing call to action is a navy block with one orange button. Check a new page by eye against that; the audit measured 10 to 18 percent orange at the top of phone pages and 22 to 35 percent in full orange sections before this. Brand orange stays for fills, icons, text on navy, the CARFAX "SHOW ME THE" lockup (Jerry, 2026-10-15).

## Spanish

Spanish copy carries its accents, ñ and opening question marks (Jerry, 2026-12-10; the earlier no accent convention is retired). URLs and slugs stay unaccented (`/es/aplicacion-de-credito`), and so do field names, option values and form subjects.

## SEO Pages

Suburb landing pages at `used-cars-[city]-il.astro` are generated from `suburbs.json`. Additional static SEO pages target specific makes (`used-toyota-skokie.astro`, etc.) and price brackets (`used-cars-under-10000-skokie.astro`). All pages include inline JSON-LD structured data via the `structured-data` slot.

A sold VDP leaves the sitemap the day it sells (since 2026-11-26; it was a 14 day window that left noindex pages listed) and stays live with `noIndex: true` passed to Layout. `<lastmod>` is real, never the build time: a car page carries its newest `added` or `back_on_market` event from `url-events.jsonl` (else `dateAdded`), pages whose content is the inventory carry `inventory-meta.json`'s `lastUpdated`, and every other page carries none. See the sitemap block in `astro.config.mjs`.

## Integrations

- **Live chat** — NOT installed. Tawk.to was never added (a GHL widget is present but commented out in Layout.astro). Layout.astro ships a defensive `Tawk_API.onChatStarted` hook that fires a `generate_lead` chat event if a Tawk widget is ever installed.
- **GA4** — Measurement ID `G-H05CD3EHE9`, loaded in every page `<head>` via Layout. Layout also fires `generate_lead` events (lead_channel: phone / sms / contact_form / financing_form / credit_app / sell_trade_form / form / chat).
- **Formspree** — contact, financing prequalification, sell or trade, and the vehicle page question form. A script at the end of `Layout.astro` adds hidden context fields to every Formspree form: `form_page`, `lang`, and when known `car_viewed`, `car_viewed_stock`, `car_viewed_page`. The hub's lead ingest (`operations/ingest_lead_email.py`, source `website`) reads those names and the form subjects; change both or neither. GA4: the question form reports `generate_lead` with `lead_channel` `vehicle_question_form`; a desktop click on a text link on a vehicle page reports `cta_click` `text_dialog_open` instead of an sms lead.
- **CarGurus** — deal ratings and VIN badge widget (`cg-vin-badge`) on VDPs.
