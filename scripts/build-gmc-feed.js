#!/usr/bin/env node
/**
 * Google Merchant Center — Vehicle Listings feed generator
 *
 * 2026 context: Google deprecated organic Vehicle Listings panels populated
 * from on-site Car schema. The only remaining path for "Cars for Sale"
 * surfaces on Search + Maps is a Merchant Center automotive feed registered
 * as a Vehicle Ads / Vehicle Listings program.
 *
 * Reads:   site/src/data/vehicles.json
 * Writes:  web_assets/feeds/vehicles.xml
 *
 * Submit by hosting at https://www.maximautos.com/feeds/vehicles.xml and
 * registering the URL as a "Vehicle inventory feed" inside Merchant Center.
 * Daily fetch cadence is the recommended minimum.
 *
 * Spec reference:
 *   https://support.google.com/merchants/answer/9080793   (vehicle ads spec)
 *   https://support.google.com/merchants/answer/9136320   (feed attributes)
 *
 * 2026 rejection-reason watchlist (avoid these or the whole account gets
 * disapproved, not just the affected row, per March 2026 enforcement
 * tightening):
 *   - Price / mileage / VIN mismatch between feed and live VDP landing page
 *   - Used vehicle accidentally tagged build_to_order
 *   - Duplicate VIN across rows (each row must be unique by id)
 *   - Missing required image (image_link must be ≥250x250, publicly reachable)
 *   - Condition mismatch (used inventory must declare condition=used)
 *
 * Run: node scripts/build-gmc-feed.js
 *      node scripts/build-gmc-feed.js --strict
 *
 * --strict: exit 2 when any active (non-sold) vehicle is skipped or when the
 * feed would be empty. Used by CI so a partial/empty feed never gets
 * committed silently — the workflow's failure alert fires instead.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { isExcludedStock } from "./stock-rules.mjs";
import { notReadyReasons } from "./listing-readiness.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const STRICT = process.argv.includes("--strict");

const SITE_HOST = "https://www.maximautos.com";
const DEALER_NAME = "Maxim Autos";
const DEALER_PHONE = "+18475108947";
const DEALER_ADDRESS_LOCALITY = "Skokie";
const DEALER_ADDRESS_REGION = "IL";
const DEALER_POSTAL = "60077";

const VEHICLES_PATH = join(__dirname, "../site/src/data/vehicles.json");
// dc-inventory.json is the committed snapshot of the NEWEST DealerCenter OAP
// (SFTP) feed. It is the book of record for what is for sale.
const DC_INVENTORY_PATH = join(__dirname, "../site/src/data/dc-inventory.json");
// Optional per-VIN hero overrides: { VIN: photoUrls index }. Used only when a
// gallery does not follow the standard shoot order, so the default hero pick
// (photoUrls[2]) would land on a rear angle. See the file's _comment.
const HERO_OVERRIDES_PATH = join(__dirname, "../site/src/data/gmc-hero-overrides.json");
const FEED_DIR = join(__dirname, "../web_assets/feeds");
const FEED_PATH = join(FEED_DIR, "vehicles.xml");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Escape XML entities. Mandatory for any text we drop into element bodies.
 */
function xmlEscape(s) {
  if (s === undefined || s === null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Build an opening + closing tag pair around an escaped value.
 * Returns an empty string when the value is missing — Google rejects
 * empty-string required attributes, but unset attributes are tolerated
 * for everything that isn't strictly required.
 */
function tag(name, value) {
  if (value === undefined || value === null || value === "") return "";
  return `    <g:${name}>${xmlEscape(value)}</g:${name}>\n`;
}

/**
 * Map our internal condition string to Google's enum.
 */
function mapCondition(v) {
  const c = (v.condition || "Used").toLowerCase();
  if (c === "new") return "new";
  if (c === "certified" || c === "cpo") return "certified_pre_owned";
  return "used";
}

// Note: drivetrain, transmission, and fuel_type mappers were removed —
// none of those attributes are in the Vehicle Ads feed spec. Google was
// rejecting them as "unrecognized attributes". The closest Vehicle Ads
// attribute is `<g:engine>` (gasoline|diesel|electric|hybrid) but it's only
// required for DE/IT/ES, optional for US, so we don't emit it.

/**
 * Body style → Vehicle Ads spec enum.
 * Accepted passenger-car values, verified against the live attribute table at
 * https://support.google.com/merchants/answer/11192663 on 2026-07-25:
 *   city_car | compact_suv | convertible | coupe | crossover | full_size_van |
 *   hatchback | limousine | minivan | notchback | sedan | station_wagon | suv |
 *   truck | ute
 * (the table also carries ATV/UTV/RV values we never emit).
 *
 * NOTE: multi-word values are UNDERSCORE separated. This function previously
 * emitted "station wagon" and "full size van" with spaces, which the Vehicle Ads
 * parser rejects as "Invalid value".
 *
 * Anything outside this list is rejected as "Invalid value" by Vehicle Ads parser.
 * Returns null when no spec value fits → caller omits the tag rather than
 * emitting an unknown value.
 */
function mapBodyStyle(v) {
  const b = (v.bodyStyle || "").toLowerCase();
  if (b.includes("convert")) return "convertible";
  if (b.includes("coupe")) return "coupe";
  if (b.includes("hatch")) return "hatchback";
  if (b.includes("minivan")) return "minivan";
  if (b.includes("crossover")) return "crossover";
  if (b.includes("suv")) return "suv";
  if (b.includes("truck") || b.includes("pickup")) return "truck";
  if (b.includes("wagon")) return "station_wagon";
  // Maxim retails passenger minivans only (Pacifica, Mazda5, Town and Country);
  // the builder normalizes both "Minivan" and "Van" to "Van", so a plain "van"
  // is a minivan here. Cargo vans would be the exception (none retailed).
  if (b.includes("cargo")) return "full_size_van";
  if (b.includes("van")) return "minivan";
  if (b.includes("sedan")) return "sedan";
  return null;
}

/**
 * Days in stock bucket for custom_label_0. dateAdded is YYYY-MM-DD, the day the
 * car first appeared in site data (preserved across syncs by
 * build_vehicles_json.py). Buckets are coarse on purpose so the label changes
 * at most twice in a car's life and the 6h CI rebuild does not churn commits.
 */
function ageBucket(dateAdded) {
  if (!dateAdded) return null;
  const added = Date.parse(`${dateAdded}T00:00:00Z`);
  if (Number.isNaN(added)) return null;
  const days = Math.floor((Date.now() - added) / 86400000);
  if (days < 0) return null;
  if (days <= 30) return "age_0_30";
  if (days <= 60) return "age_31_60";
  return "age_61_plus";
}

// ---------------------------------------------------------------------------
// custom_label_2..4 and the conversational attributes (2026-09-24, Rethink
// Retail items 3 and 5, second pass). Every value below is derived from data
// the site already renders, so nothing here can drift from the VDP.
// ---------------------------------------------------------------------------

/**
 * custom_label_2: price band. Coarse on purpose (three buckets) so a $200 price
 * drop does not churn the label. Used for product group splits and PVO rules.
 */
function priceBand(price) {
  const p = Number(price);
  if (!(p > 0)) return null;
  if (p < 8000) return "price_under_8k";
  if (p < 12000) return "price_8k_to_12k";
  return "price_12k_plus";
}

/**
 * custom_label_3: CarGurus deal rating (the VIN keyed overlay in vehicles.json).
 * Never shown to shoppers; lets a bid rule favor the units CarGurus already
 * calls a good deal, or throttle an overpriced one until it is repriced.
 */
function dealLabel(v) {
  const r = String(v.dealRating || "").toUpperCase();
  const map = {
    GREAT_PRICE: "cg_great_deal",
    GOOD_PRICE: "cg_good_deal",
    FAIR_PRICE: "cg_fair_deal",
    HIGH_PRICE: "cg_high_price",
    OVERPRICED: "cg_overpriced",
    POOR_PRICE: "cg_overpriced",
  };
  return map[r] || "cg_unrated";
}

/**
 * custom_label_4 plus the drivetrain Q&A. Values seen live 2026-09-24: FWD, AWD,
 * 4WD, 4x2, blank. Chicago winters make AWD/4WD its own demand pool, so it gets
 * its own label for a seasonal bid split.
 */
function driveInfo(v) {
  const d = String(v.drivetrain || "").toUpperCase().replace(/[\s-]+/g, "");
  if (!d) return null;
  if (d === "AWD" || d.includes("ALLWHEEL")) return { label: "awd_4wd", text: "all wheel drive (AWD)", yes: true };
  if (d === "4WD" || d === "4X4" || d.includes("FOURWHEEL")) return { label: "awd_4wd", text: "four wheel drive (4WD)", yes: true };
  if (d === "FWD" || d.includes("FRONT")) return { label: "two_wheel_drive", text: "front wheel drive", yes: false };
  if (d === "RWD" || d.includes("REAR")) return { label: "two_wheel_drive", text: "rear wheel drive", yes: false };
  if (d === "4X2" || d === "2WD") return { label: "two_wheel_drive", text: "two wheel drive", yes: false };
  return null;
}

/** EPA figures as the DealerCenter description states them ("22 city and 35 highway MPG"). */
function mpgFromDescription(desc) {
  const m = /(\d{2,3})\s*city\s*(?:and|\/|,)\s*(\d{2,3})\s*highway/i.exec(desc || "");
  return m ? { city: m[1], hwy: m[2] } : null;
}

function transmissionText(v) {
  const t = String(v.transmission || "").trim();
  if (!t) return null;
  const u = t.toUpperCase();
  if (u === "CVT") return "continuously variable automatic (CVT)";
  if (u.startsWith("AUTO")) return "automatic";
  if (u.startsWith("MAN")) return "manual";
  return t.toLowerCase();
}

/**
 * question_and_answer (support.google.com/merchants/answer/17085211): up to 30
 * pairs, 1,000 chars each, 10,000 total, no pricing, no dates, nothing that
 * duplicates another attribute. Wording is the VDP FAQ wording, which is the
 * July 2026 compliance set: inspection claim verbatim, financing never
 * guaranteed, no doc fee, plates same visit for Illinois buyers. Car specific
 * pairs (drive, transmission, MPG, engine) come from fields the vehicle ads spec
 * has no attribute for, so they duplicate nothing.
 */
function buildQuestionAnswers(v, title) {
  const mm = `${v.make} ${v.model}`;
  const pairs = [
    {
      q: `Is this used ${mm} inspected before sale?`,
      a: `Every car is inspected before it goes on the lot, and a free CARFAX comes with it. Ask Jerry what was checked on any car before you decide.`,
    },
    {
      q: `Does this ${mm} come with a CARFAX report?`,
      a: `Yes. A CARFAX vehicle history report is included with every used vehicle at Maxim Autos at no extra cost.`,
    },
    {
      q: `Can I get financing on this ${mm}?`,
      a: `Yes. Maxim Autos offers financing for all credit levels, including first time buyers and those rebuilding credit. Start with the short financing form or a call to Jerry: neither touches your credit. A full application does include a credit check, and approval is never guaranteed.`,
    },
    {
      q: `Are there dealer fees or doc fees on this ${mm}?`,
      a: `No. Maxim Autos never charges dealer fees. No doc fee, no processing fee, no surprise extras at signing. The listed price is what you pay plus standard Illinois tax, title and license.`,
    },
    {
      q: `Can I drive this ${mm} home the same day?`,
      a: `Yes. Maxim Autos is an authorized Illinois CVR (Computer Vehicle Registration) electronic registration dealer. Metal plates are issued the same visit for cars registered in Illinois. Buyers registering in another state receive an Illinois drive away permit and plate the car at home.`,
    },
  ];
  const drive = driveInfo(v);
  if (drive) {
    pairs.push({
      q: `Is this ${mm} all wheel drive?`,
      a: drive.yes ? `Yes. This ${title} is ${drive.text}.` : `No. This ${title} is ${drive.text}.`,
    });
  }
  const trans = transmissionText(v);
  if (trans) {
    const art = /^[aeiou]/i.test(trans) ? "an" : "a";
    pairs.push({ q: `What transmission does this ${mm} have?`, a: `This ${title} has ${art} ${trans} transmission.` });
  }
  const mpg = mpgFromDescription(v.description);
  if (mpg) {
    pairs.push({
      q: `What is the fuel economy of this ${mm}?`,
      a: `EPA estimated ${mpg.city} city and ${mpg.hwy} highway MPG for this ${title}.`,
    });
  }
  if (v.engine) {
    const eng = String(v.engine).trim();
    const engArt = /^[aeiou]/i.test(eng) ? "an" : "a";
    pairs.push({ q: `What engine is in this ${mm}?`, a: `This ${title} has ${engArt} ${eng} engine.` });
  }
  pairs.push(
    {
      q: `Where can I see this ${mm} in person?`,
      a: `At Maxim Autos, 9101 Terminal Ave, Skokie, IL 60077, serving Evanston, Niles, Morton Grove, Lincolnwood, Des Plaines, Glenview, Wilmette and Park Ridge. Hours: Monday, Tuesday, Thursday and Friday 3 PM to 7 PM, Saturday 10 AM to 3 PM, Wednesday by appointment, Sunday closed. Call or text (847) 510-8947.`,
    },
    {
      q: `Can I trade in my current car toward this ${mm}?`,
      a: `Yes. Maxim Autos accepts trade ins and also buys cars outright. Text the VIN of your car to (847) 510-8947 for a quick offer, no obligation.`,
    }
  );
  // Spec limits, enforced rather than assumed.
  let total = 0;
  const out = [];
  for (const p of pairs) {
    if (out.length >= 30) break;
    if (p.q.length > 1000 || p.a.length > 1000) continue;
    if (total + p.q.length + p.a.length > 10000) break;
    total += p.q.length + p.a.length;
    out.push(p);
  }
  return out;
}

function questionAnswerXml(pairs) {
  return pairs
    .map(
      (p) =>
        `    <g:question_and_answer>\n` +
        `      <g:question>${xmlEscape(p.q)}</g:question>\n` +
        `      <g:answer>${xmlEscape(p.a)}</g:answer>\n` +
        `    </g:question_and_answer>\n`
    )
    .join("");
}

/**
 * related_product (support.google.com/merchants/answer/17085213). The enum has
 * no "similar vehicle" value; the honest fit is "substitute" ("product that this
 * product can be substituted for"). Up to three in stock units of the same
 * mapped body style, nearest by price, identified by the same id the feed uses
 * (the VIN, alphanumeric so it passes the identifier character rule).
 */
function buildRelatedXml(v, pool, bodyStyle) {
  if (!bodyStyle) return "";
  const self = (v.vin || "").toUpperCase();
  const near = pool
    .filter((o) => (o.vin || "").toUpperCase() !== self && mapBodyStyle(o) === bodyStyle && Number(o.price) > 0)
    .map((o) => ({ vin: (o.vin || "").toUpperCase(), diff: Math.abs(Number(o.price) - Number(v.price)) }))
    .filter((o) => /^[A-Z0-9_-]+$/.test(o.vin))
    .sort((a, b) => a.diff - b.diff)
    .slice(0, 3);
  return near
    .map(
      (o) =>
        `    <g:related_product>\n` +
        `      <g:relationship_type>substitute</g:relationship_type>\n` +
        `      <g:identifier_type>id</g:identifier_type>\n` +
        `      <g:identifier>${o.vin}</g:identifier>\n` +
        `    </g:related_product>\n`
    )
    .join("");
}

/**
 * Build a single <item> for a vehicle row.
 * Returns null for vehicles that lack the minimum required fields.
 * `pool` is every photo-ready row in the newest DC feed, for related_product.
 */
function buildItem(v, pool = []) {
  // Required field gate. Any of these missing → skip the row to avoid
  // tripping account-level disapproval.
  // mileage and color are REQUIRED by the Vehicle Ads spec, not recommended —
  // the older note in google-vehicle-ads-ops.md listing them as recommended was
  // wrong. Emitting an item without them ships a spec-incomplete offer, and
  // item-level rejections escalate to account-level issues. Skipping the row is
  // strictly safer than shipping it incomplete.
  // Ref: https://support.google.com/merchants/answer/11192663
  if (!v.slug || !v.vin || v.vin === "TBD" || !v.year || !v.make || !v.model) {
    console.warn(`SKIP ${v.slug || "(no slug)"} — missing required field (vin/year/make/model)`);
    return null;
  }
  if (!(Number(v.mileage) > 0)) {
    console.warn(`SKIP ${v.slug} — missing required field (mileage)`);
    return null;
  }
  if (!v.exteriorColor) {
    console.warn(`SKIP ${v.slug} — missing required field (color)`);
    return null;
  }

  // NO TRAILING SLASH. astro.config.mjs sets trailingSlash: 'never', so the VDP
  // canonical and the Offer.url both read /vehicle/<slug> with no slash. Both forms
  // return 200 (verified live 2026-07-26), so a slashed g:link sends Merchant Center to
  // a duplicate URL whose canonical points somewhere else. That landing page versus
  // canonical mismatch is the disapproval pattern behind DB tasks #114, #132 and #154.
  // This string must stay byte identical to the canonical the VDP emits.
  const link = `${SITE_HOST}/vehicle/${v.slug}`;

  // ---------------------------------------------------------------------------
  // IMAGES — the feed must never carry the branded lead photo.
  //
  // DealerCenter burns a promotional overlay into the FIRST photo of every unit:
  // the Maxim Autos logo, feature callout pills, "NO DEALER FEES. EVER.", a
  // "CALL / TEXT 847-510-8947" button, a CARFAX Advantage Dealer badge, and a
  // Google 5.0/5 stars graphic (which also reuses Google's own logo).
  //
  // Google's Vehicle Ads image guidelines disapprove images with overlaid
  // watermarks or superimposed logos/text, and promotional-overlay images are
  // the CONFIRMED trigger of the 2026-07-11 GBP suspension (guardrail A2).
  // Ref: https://support.google.com/merchants/answer/11190670
  //
  // Verified 2026-07-25 by downloading every image_link in the live feed (7/7
  // branded) plus all 10 additional_image_link entries for two units (20/20
  // clean). The overlay is applied to photo[0] only; photos[1..] are genuine
  // unedited photographs.
  //
  // So Google gets the clean set only. The website and Facebook Marketplace keep
  // the branded lead, where overlays are permitted and convert well — do not
  // propagate this change to those surfaces.
  //
  // Hero angle: DealerCenter's shoot order is consistent across all 7 units —
  // [0] branded lead, [1] straight-on front, [2] front-to-side ~45°. Google
  // recommends a front-to-side ~45° main image and explicitly warns against a
  // rear angle, so the hero is photo[2] when it exists. Verified by eye on all
  // 7 units. Falls back to the first clean photo for short galleries.
  //
  // Gallery slot 9 (photo[8]) is the "Maxim Autos Difference" text slide, a
  // promotional graphic Jerry approved for that slot on 2026-11-30. It is kept
  // out of the feed for the same reason as photo[0]. DealerCenter photo URLs are
  // opaque GUIDs, so the slide can only be recognized by its position. On a unit
  // that does not carry the slide, Google simply gets one genuine photo fewer.
  // ---------------------------------------------------------------------------
  const PROMO_SLOTS = new Set([0, 8]); // photo[0] hero overlay, photo[8] Difference slide
  const HERO_OFFSET = 1; // within cleanPhotos: the front-to-side ~45° shot
  const cleanSlots = (v.photoUrls || [])
    .map((url, i) => ({ url, i }))
    .filter((p) => !PROMO_SLOTS.has(p.i));
  const cleanPhotos = cleanSlots.map((p) => p.url);
  let heroIndex = cleanPhotos.length > HERO_OFFSET ? HERO_OFFSET : 0;
  // Per-VIN override (gmc-hero-overrides.json), expressed as a photoUrls index.
  // A promotional slot is refused; out-of-range values are ignored with a
  // warning so a stale entry can never blank a hero.
  const override = HERO_OVERRIDES[(v.vin || "").toUpperCase()];
  if (override !== undefined) {
    const idx = cleanSlots.findIndex((p) => p.i === Number(override));
    if (Number.isInteger(Number(override)) && idx >= 0) {
      heroIndex = idx;
    } else {
      console.warn(`WARN ${v.slug} — hero override ${override} ignored (promotional slot or out of range)`);
    }
  }
  const imageLink = cleanPhotos[heroIndex];
  if (!imageLink) {
    console.warn(`SKIP ${v.slug} — no unbranded image available for image_link`);
    return null;
  }

  const title = `${v.year} ${v.make} ${v.model} ${v.trim || ""}`.trim();
  const description = (v.description || `${title} — ${v.mileage > 0 ? v.mileage.toLocaleString() + " miles" : ""} ${v.engine || ""} ${v.transmission || ""} ${v.drivetrain || ""}. Fully inspected. CARFAX included. Maxim Autos, Skokie IL.`).slice(0, 5000);

  // Extra image_link entries (Google accepts up to 10 additional images).
  // Drawn from the same clean set, skipping the one already used as image_link.
  const extraImages = cleanPhotos
    .filter((_, i) => i !== heroIndex)
    .slice(0, 10)
    .map((u) => `    <g:additional_image_link>${xmlEscape(u)}</g:additional_image_link>\n`)
    .join("");

  // -------------------------------------------------------------------------
  // VEHICLE ADS SPEC — only emit attributes that are listed in the Vehicle Ads
  // feed spec. Anything else (drivetrain, fuel_type, transmission, vehicle_id,
  // vehicle_color) was shown by Google as "unrecognized attributes" and just
  // creates noise without helping.
  // Refs:
  //   - Vehicle Ads attribute spec: https://support.google.com/merchants/answer/11190480
  //   - link_template: https://support.google.com/merchants/answer/13871172
  //   - mileage:       https://support.google.com/google-ads/answer/14156166
  //   - vehicle_fulfillment: https://support.google.com/google-ads/answer/14154094
  //   - store_code:    https://support.google.com/merchants/answer/13869896
  //   - VIN:           https://support.google.com/google-ads/answer/14154510
  // -------------------------------------------------------------------------
  let item = "  <item>\n";

  // Universal product fields (also used by Vehicle Ads)
  item += tag("id", v.vin); // unique offer id; VIN is naturally unique
  item += tag("title", title);
  item += tag("description", description);
  item += tag("link", link);
  // link_template MUST include {store_code} ValueTrack placeholder, must start
  // with http(s)://. At serve time {store_code} is replaced with the actual
  // store_code value for the matching Business Profile location.
  item += tag("link_template", `${link}?store={store_code}`);
  item += tag("image_link", imageLink);
  item += extraImages;
  item += tag("condition", mapCondition(v));
  item += tag("price", `${v.price} USD`);
  // Membership is decided by presence in the newest DC feed (see buildFeed), and
  // a VIN in that feed is for sale by definition — so every row written here is
  // in_stock. Deriving this from the local status flag would let a stale flag
  // advertise a live car as out_of_stock.
  item += tag("availability", "in_stock");
  // brand and google_product_category — Google's per-product evaluator
  // flagged BOTH as required after I removed them. The Vehicle Ads attribute
  // spec table I read didn't list them but the actual Vehicle Ads policy
  // checker treats them as required. Re-added.
  item += tag("brand", v.make);
  item += tag("google_product_category", "Vehicles & Parts > Vehicles > Motor Vehicles > Cars, Trucks & Vans");

  // Destination targeting — vehicles MUST target the Vehicle ads program ONLY.
  // Google bans cars from standard Shopping ads + Free listings ("Unsupported
  // Shopping content (vehicles)"), which triggered the Jun 2026 suspension
  // warning (account 5555218279, deadline 2026-06-21). Explicitly excluding
  // these destinations at the feed level keeps the vehicles out of Shopping/Free
  // listings even if the MC data source defaults back to all destinations on a
  // refetch. Ref: support.google.com/merchants/answer/6150006 (Unsupported
  // Shopping content) + answer/11189169 (Vehicle ads overview).
  item += `    <g:excluded_destination>Shopping_ads</g:excluded_destination>\n`;
  item += `    <g:excluded_destination>Free_listings</g:excluded_destination>\n`;

  // Vehicle Ads required attributes
  item += tag("vin", v.vin);
  item += tag("year", v.year);
  item += tag("model", v.model);
  // mileage: value+unit in same field. Only "Miles/MILES/miles" or
  // "Km/KM/km" accepted as units — "MI" is rejected.
  item += tag("mileage", `${v.mileage} Miles`);

  // store_code — must match the Business Profile location's code. The GBP
  // for Maxim Autos auto-assigned 08861907241419503398 (visible at
  // business.google.com/locations). Top-level store_code is sufficient when
  // vehicle_fulfillment uses option=in_store (per spec the inner store_code
  // sub-attribute is optional in that case).
  item += tag("store_code", "08861907241419503398");

  // vehicle_fulfillment is a STRUCTURED/nested field, not a simple string.
  // Accepted option values: in_store | ship_to_store | online.
  // "own_inventory" (which I had before) is NOT a valid value — that was
  // confused with the Performance Max for Vehicle Ads fulfillment_type field.
  item += `    <g:vehicle_fulfillment>\n`;
  item += `      <g:option>in_store</g:option>\n`;
  item += `    </g:vehicle_fulfillment>\n`;

  // color is REQUIRED (gated above), so emit unconditionally.
  item += tag("color", v.exteriorColor);

  // Vehicle Ads optional but recommended attributes
  if (v.trim) item += tag("trim", v.trim);
  const bodyStyle = mapBodyStyle(v);
  if (bodyStyle) item += tag("body_style", bodyStyle);

  // Custom labels are STANDARD Merchant Center product attributes
  // (support.google.com/merchants/answer/6324473), not vehicle specific ones, so
  // the vehicle data source recognizes them the same way it recognizes brand and
  // google_product_category above. Two uses: (1) Standard Shopping product group
  // splits, so aged units can carry their own bid; (2) Product Value
  // Optimization keys on custom labels (Rethink Retail 2026, task #292).
  // custom_label_0 = days in stock bucket. custom_label_1 = mapped body style.
  const age = ageBucket(v.dateAdded);
  if (age) item += tag("custom_label_0", age);
  if (bodyStyle) item += tag("custom_label_1", bodyStyle);
  // custom_label_2..4 (2026-09-24): price band, CarGurus deal rating, drive.
  // Five labels is the Merchant Center maximum (custom_label_0 to _4).
  item += tag("custom_label_2", priceBand(v.price));
  item += tag("custom_label_3", dealLabel(v));
  const drive = driveInfo(v);
  if (drive) item += tag("custom_label_4", drive.label);

  // Conversational attributes (2026-09-24). Optional, universal product
  // attributes for AI Mode answers; Google states they never change approval.
  // document_link is deliberately absent: it accepts PDF only, the CARFAX link
  // is an HTML page, and Maxim publishes no per car inspection PDF (July rule 8).
  item += questionAnswerXml(buildQuestionAnswers(v, title));
  item += buildRelatedXml(v, pool, bodyStyle);

  item += "  </item>\n";
  return item;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
/**
 * Load the optional hero override map. Missing file or a non-object is an
 * empty map; keys are upper-cased VINs, the `_comment` key is dropped.
 */
function loadHeroOverrides() {
  if (!existsSync(HERO_OVERRIDES_PATH)) return {};
  try {
    const raw = JSON.parse(readFileSync(HERO_OVERRIDES_PATH, "utf-8"));
    const out = {};
    for (const [k, val] of Object.entries(raw || {})) {
      if (k.startsWith("_")) continue;
      out[k.toUpperCase()] = val;
    }
    return out;
  } catch (err) {
    console.warn(`WARN could not read ${HERO_OVERRIDES_PATH}: ${err.message}; ignoring overrides`);
    return {};
  }
}
const HERO_OVERRIDES = loadHeroOverrides();

function buildFeed() {
  const vehicles = JSON.parse(readFileSync(VEHICLES_PATH, "utf-8"));

  // ---------------------------------------------------------------------------
  // MEMBERSHIP RULE (owner's standing instruction, 2026-07-25):
  // "The Google feed units should always match the latest FTP from DealerCenter,
  //  no matter sold or not."
  //
  // So membership is decided by PRESENCE IN THE NEWEST DC OAP FEED — never by a
  // status flag we keep on our side. DealerCenter is the book of record: a VIN in
  // the feed is for sale, a VIN that drops out is gone. Selecting on
  // `status !== "sold"` (the previous behaviour) let any stale or erroneous local
  // flag silently add or drop a car. That is exactly how J10210 ended up marked
  // sold in ma_vehicles while sitting live in tonight's feed and on the site.
  //
  // Anything not in the newest DC feed is excluded, which keeps the 20 sold VDPs
  // (kept live for SEO) out of the feed automatically.
  // ---------------------------------------------------------------------------
  const dcRaw = JSON.parse(readFileSync(DC_INVENTORY_PATH, "utf-8"));
  const dcByVinAll = dcRaw.by_vin || dcRaw;
  // Owner-excluded stock (E-prefix = Choni's units, scripts/stock-rules.mjs) is
  // not this site's inventory. It leaves the book of record BEFORE parity is
  // counted, so a photo-less E-unit cannot fail --strict and freeze the sync
  // (E613770 did exactly that, 2026-08-30).
  const ownerExcluded = Object.entries(dcByVinAll).filter(([, r]) => isExcludedStock(r?.stockNumber));
  if (ownerExcluded.length) {
    console.log(
      `Owner-excluded stock left out of the book of record: ` +
        ownerExcluded.map(([vin, r]) => `${r?.stockNumber || "?"} [${vin}]`).join(", ")
    );
  }
  const dcByVin = Object.fromEntries(
    Object.entries(dcByVinAll).filter(([, r]) => !isExcludedStock(r?.stockNumber))
  );
  const dcVins = new Set(Object.keys(dcByVin).map((k) => k.toUpperCase()));
  if (dcVins.size === 0) {
    throw new Error("dc-inventory.json carries zero VINs — refusing to build an empty feed");
  }
  const available = vehicles.filter((v) => dcVins.has((v.vin || "").toUpperCase()));

  // Every VIN in the DC feed is for sale by definition, so nothing here can be
  // out_of_stock. A row whose local status still says sold is a local-flag bug,
  // not a signal — report it rather than letting it change the feed.
  const staleSold = available.filter((v) => v.status === "sold");

  // Readiness hold, first net: a DC VIN with no price or no photos has not passed the
  // go-live checklist, and build-inventory.js holds it off the site (no row in
  // vehicles.json at all; scripts/listing-readiness.mjs is the one predicate shared by
  // both builders and the parity audit). It is expected to be absent here too, so it
  // leaves the parity count before "missing from the site" is judged. Without this the
  // first build after the hold landed failed --strict on the very unit it had just
  // held (J10280EV, 2026-10-27 22:03 UTC) and nothing was committed.
  const dcNotReady = Object.entries(dcByVin).filter(([, r]) => notReadyReasons(r).length > 0);
  const dcNotReadyVins = new Set(dcNotReady.map(([vin]) => vin.toUpperCase()));
  if (dcNotReady.length) {
    console.warn(
      `  NOT READY in the DC feed (held off the site and the feed until DealerCenter has a price and photos): ` +
        dcNotReady.map(([vin, r]) => `${r?.stockNumber || vin} (${notReadyReasons(r).join(", ")})`).join(", ")
    );
  }

  // Parity check in the other direction: a DC VIN we cannot represent (no row in
  // vehicles.json yet) would silently shrink the feed. A not ready VIN is not missing,
  // it is held.
  const vehicleVins = new Set(vehicles.map((v) => (v.vin || "").toUpperCase()));
  const dcMissingFromSite = [...dcVins].filter((vin) => !vehicleVins.has(vin) && !dcNotReadyVins.has(vin));

  // A DC VIN whose row has no price or no photos is not a skip, it is a car that has
  // not passed the go-live checklist (scripts/listing-readiness.mjs, the one predicate
  // shared with build-inventory.js and the parity audit). Photos land in the OAP feed a
  // few hours after the Media tab is saved (J10252 and J10253, 2026-09-15, uploaded the
  // evening before, still photo-less in the 00:51 feed), and a unit flipped to In
  // Inventory early carries SpecialPrice 0 (J10280EV, 2026-10-27). Google would
  // disapprove either item, so it waits for the next feed drop. build-inventory.js
  // already omits such a unit from vehicles.json; this is the second net.
  // Leaving it out must not fail --strict: that froze the inventory commit and
  // kept every other new car off the site while the emails piled up.
  const awaitingPhotos = available.filter((v) => notReadyReasons(v).length > 0);
  const ready = available.filter((v) => notReadyReasons(v).length === 0);
  if (awaitingPhotos.length) {
    console.warn(
      `  NOT READY (left out of the feed until DealerCenter has a price and photos): ` +
        awaitingPhotos.map((v) => `${v.slug || v.stockNumber || v.vin} (${notReadyReasons(v).join(", ")})`).join(", ")
    );
  }
  // Every DC VIN held for readiness, whichever net caught it.
  const heldVins = new Set([...dcNotReadyVins, ...awaitingPhotos.map((v) => (v.vin || "").toUpperCase())]);

  const now = new Date().toISOString();
  const skippedRows = [];
  const items = [];
  for (const v of ready) {
    const item = buildItem(v, ready);
    if (item === null) {
      skippedRows.push(v.slug || v.vin || v.stockNumber || "(unidentified row)");
    } else {
      items.push(item);
    }
  }
  const itemsXml = items.join("");

  const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
  <title>${xmlEscape(DEALER_NAME)} Vehicle Inventory</title>
  <link>${SITE_HOST}/</link>
  <description>Used vehicles for sale at ${xmlEscape(DEALER_NAME)} in ${xmlEscape(DEALER_ADDRESS_LOCALITY)}, ${xmlEscape(DEALER_ADDRESS_REGION)} ${xmlEscape(DEALER_POSTAL)}. Phone ${xmlEscape(DEALER_PHONE)}.</description>
  <lastBuildDate>${now}</lastBuildDate>
${itemsXml}</channel>
</rss>
`;

  if (!existsSync(FEED_DIR)) {
    mkdirSync(FEED_DIR, { recursive: true });
  }
  writeFileSync(FEED_PATH, feed, "utf-8");

  const written = items.length;
  console.log(`GMC feed written to ${FEED_PATH}`);
  console.log(`  VINs in newest DC feed (book of record): ${dcVins.size}`);
  console.log(`  total rows in vehicles.json: ${vehicles.length}`);
  console.log(`  matched to a DC VIN: ${available.length}`);
  console.log(`  held, not ready (no price or no photos) in the DC feed: ${heldVins.size}`);
  console.log(`  written to feed: ${written}`);

  // Parity must be exact: feed VINs == DC feed VINs. Anything else is drift.
  if (dcMissingFromSite.length) {
    console.warn(
      `  WARNING: ${dcMissingFromSite.length} DC VIN(s) have no row in vehicles.json ` +
        `and are therefore missing from the Google feed: ${dcMissingFromSite.join(", ")}`
    );
  }
  if (staleSold.length) {
    console.warn(
      `  WARNING: ${staleSold.length} row(s) are in the DC feed but flagged sold locally ` +
        `(local-flag bug; included anyway per the DC-is-authoritative rule): ` +
        staleSold.map((v) => `${v.stockNumber || v.vin}`).join(", ")
    );
  }
  if (written === dcVins.size) {
    console.log(`  PARITY OK: feed matches the newest DC feed exactly (${written}/${dcVins.size})`);
  } else if (written === dcVins.size - heldVins.size && !dcMissingFromSite.length) {
    console.log(
      `  PARITY OK: feed has ${written} of ${dcVins.size} DC VINs; the other ${heldVins.size} ` +
        `held, not ready (no price or no photos), by design`
    );
  } else {
    console.warn(`  PARITY DRIFT: feed has ${written} of ${dcVins.size} DC VINs`);
  }

  if (STRICT && (written === 0 || written < ready.length || dcMissingFromSite.length)) {
    console.error(
      `STRICT FAILURE: wrote ${written} of ${ready.length} ready vehicles` +
        (heldVins.size ? ` (${heldVins.size} held, not ready, not counted)` : "") +
        (written === 0 ? " (feed is empty)" : "")
    );
    if (skippedRows.length > 0) {
      console.error(`  skipped rows: ${skippedRows.join(", ")}`);
    }
    process.exit(2);
  }
}

try {
  buildFeed();
} catch (err) {
  console.error("Feed build failed:", err);
  process.exit(1);
}
