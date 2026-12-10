#!/usr/bin/env node
/**
 * build-fonts.mjs  ::  serve Inter, Manrope and the icon subset from maximautos.com.
 *
 * WHY
 * The two Google Fonts style sheets held the first paint about 0.8 s on a phone (site
 * audit, 2026-12-10): a DNS lookup and a connection to fonts.googleapis.com, the style
 * sheet, then a second connection to fonts.gstatic.com for the files. Served from the
 * site's own host the font rules are inline in the page and the files ride the
 * connection that is already open.
 *
 * HOW
 * Runs last in the site prebuild, after build-icons.mjs, because the icon subset is cut
 * from the list that script writes. It asks Google Fonts for the same two style sheets
 * Layout.astro used to link, keeps the latin and latin-ext faces (Spanish needs nothing
 * more), downloads each woff2 once into web_assets/fonts/ under a name that carries a
 * hash of its bytes, and writes site/src/data/fonts.json: the font rules with local
 * URLs, and the files worth a preload. Layout.astro inlines those rules.
 *
 * SAFE BY CONSTRUCTION
 * Any failure (no network at build, Google answers something unexpected, a file comes
 * back empty) writes { "ok": false } and exits 0. Layout then links the Google style
 * sheets exactly as before. A broken run can make the page slower, never fontless.
 * The committed fonts.json is that fallback, so `npm run dev` needs no network.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'web_assets', 'fonts');
const OUT_JSON = join(ROOT, 'site', 'src', 'data', 'fonts.json');
const ICONS_JSON = join(ROOT, 'site', 'src', 'data', 'icon-names.json');

// A current Chrome user agent: Google Fonts answers it with woff2 and unicode-range.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const TEXT_CSS = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Manrope:wght@600;700;800&display=swap';
const KEEP_SUBSETS = new Set(['latin', 'latin-ext']);
const TIMEOUT_MS = 15000;

function iconCssUrl() {
  let names = [];
  try { names = JSON.parse(readFileSync(ICONS_JSON, 'utf8')).names || []; } catch (_) { /* full font */ }
  return 'https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1'
    + (names.length > 0 ? `&icon_names=${[...names].sort().join(',')}` : '')
    + '&display=swap';
}

async function get(url, as) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status} for ${url.slice(0, 90)}`);
  return as === 'text' ? res.text() : Buffer.from(await res.arrayBuffer());
}

/** Split a Google Fonts style sheet into faces: { subset, family, style, weight, src, range }. */
function parseFaces(css) {
  const faces = [];
  const re = /(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const body = m[2];
    const pick = (prop) => (body.match(new RegExp(`${prop}\\s*:\\s*([^;]+);`)) || [])[1]?.trim();
    const src = (body.match(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)\s*format\('woff2'\)/) || [])[1];
    if (!src) throw new Error('a font face without a woff2 file');
    faces.push({
      subset: m[1] || '',
      family: (pick('font-family') || '').replace(/['"]/g, ''),
      style: pick('font-style') || 'normal',
      weight: pick('font-weight') || '400',
      display: pick('font-display') || 'swap',
      range: pick('unicode-range') || '',
      src,
    });
  }
  if (faces.length === 0) throw new Error('no font faces in the style sheet');
  return faces;
}

/** One rule per file: Google repeats the same variable file once per weight. */
function mergeByFile(faces) {
  const byKey = new Map();
  for (const f of faces) {
    const key = [f.family, f.style, f.src, f.range].join('|');
    const nums = f.weight.split(/\s+/).map(Number).filter(Number.isFinite);
    const g = byKey.get(key);
    if (!g) byKey.set(key, { ...f, lo: Math.min(...nums), hi: Math.max(...nums) });
    else { g.lo = Math.min(g.lo, ...nums); g.hi = Math.max(g.hi, ...nums); }
  }
  return [...byKey.values()];
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function main() {
  const textFaces = mergeByFile(parseFaces(await get(TEXT_CSS, 'text')).filter(f => KEEP_SUBSETS.has(f.subset)));
  const iconCss = await get(iconCssUrl(), 'text');
  const iconFaces = mergeByFile(parseFaces(iconCss));
  // The icon style sheet also carries the .material-symbols-outlined class (the ligature
  // switches); without it the icon names would show as words. Keep it, minified.
  const iconClass = iconCss.replace(/@font-face\s*\{[^}]+\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ').replace(/\s*([{};:,])\s*/g, '$1').trim();
  if (!/\.material-symbols-outlined\{/.test(iconClass)) throw new Error('icon class rule missing');
  if (textFaces.length === 0) throw new Error('no latin faces for Inter or Manrope');

  mkdirSync(OUT_DIR, { recursive: true });
  const rules = [];
  const preload = [];
  for (const f of [...textFaces, ...iconFaces]) {
    const bytes = await get(f.src, 'bytes');
    if (bytes.length < 1000 || bytes.subarray(0, 4).toString('latin1') !== 'wOF2') throw new Error(`not a woff2 file: ${f.src}`);
    const hash = createHash('sha1').update(bytes).digest('hex').slice(0, 10);
    const name = `${slug(f.family)}${f.subset ? '-' + f.subset : ''}-${hash}.woff2`;
    const file = join(OUT_DIR, name);
    if (!existsSync(file)) writeFileSync(file, bytes);
    const weight = f.lo === f.hi ? String(f.lo) : `${f.lo} ${f.hi}`;
    rules.push(`@font-face{font-family:'${f.family}';font-style:${f.style};font-weight:${weight};font-display:${f.display};`
      + `src:url(__BASE__/fonts/${name}) format('woff2');${f.range ? `unicode-range:${f.range};` : ''}}`);
    // Preload what every page paints with at once: the latin text faces and the icons.
    if (f.subset === 'latin' || f.subset === '') preload.push(`fonts/${name}`);
    console.log(`  ${name.padEnd(52)} ${String(bytes.length).padStart(7)} bytes  ${f.family} ${weight}`);
  }
  writeFileSync(OUT_JSON, JSON.stringify({ ok: true, css: rules.join('') + iconClass, preload }, null, 2) + '\n');
  console.log(`build-fonts: ${rules.length} font files served from the site`);
}

main().catch((err) => {
  console.warn(`build-fonts: falling back to the Google style sheets (${err.message})`);
  writeFileSync(OUT_JSON, JSON.stringify({ ok: false }, null, 2) + '\n');
});
