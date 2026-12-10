// Builds the daily price files from MTGJSON, keyed by Scryfall id. Runs daily in the Prices workflow.
//
//   node scripts/fetch-prices.mjs <outDir> [--today AllPricesToday.json(.gz)] [--all AllPrices.json(.gz)]
//                                           [--ids cardIdentifiers.csv(.gz)] [--urls cardPurchaseUrls.csv(.gz)]
//                                           [--no-history]
//
// Output (prices in the site's currency: Cardmarket EUR, TCGplayer and Card Kingdom USD; NM):
//   <outDir>/v2/meta.json      { date, count, generatedAt, history: { from, days } | null,
//                                fx: { date, base: 'EUR', rates: { USD, JPY, GBP, TRY, … } } | null }
//                              fx: the European Central Bank's euro reference rates (scripts/lib/fx.mjs), for the
//                              app's currency setting; the previous day's rates are kept when the ECB fails
//   <outDir>/v2/<0-f>.json     { "<scryfallId>": { c, t, k, b: [normal, foil, etched], t7: [...], u: [...] } }
//                              c Cardmarket, t TCGplayer, k Card Kingdom retail, b Card Kingdom buylist,
//                              t7 TCGplayer 7 days ago, u Card Kingdom link codes (https://mtgjson.com/links/<code>)
//   <outDir>/hist/<00-ff>.json { from, days, cards: { "<scryfallId>": { c, t, k: [normal[], foil[], etched[]] } } }
//                              day arrays in cents, delta-encoded (first price, then the change from the previous
//                              price; null = no price that day)
//
// Today's prices come from AllPricesToday; the 90-day history from AllPrices (large, streamed). A failed history
// leaves the other files intact.

import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gunzipSync } from 'node:zlib';
import { fetchRates } from './lib/fx.mjs';
import { addDays, encodeHistoryRow, historyRow, mergeHistory, mergeRows, streamDataEntries, todayRow, trim, valueAt } from './lib/mtgjson-prices.mjs';

const API = 'https://mtgjson.com/api/v5';
const UA = 'cardfall-price-sync (GitHub Actions)';
const MIN_EXPECTED = 5000;
const HISTORY_DAYS = 90;
const HEX = '0123456789abcdef';
/** The live meta.json: its exchange rates are kept when today's cannot be fetched. */
const PUBLISHED_META = 'https://ubilici.github.io/cardfall-prices/v2/meta.json';

const args = process.argv.slice(2);
const flagsWithValue = ['--today', '--all', '--ids', '--urls'];
const outDir = args.find((a, i) => !a.startsWith('--') && !flagsWithValue.includes(args[i - 1]));
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
if (!outDir) {
  console.error('usage: fetch-prices.mjs <outDir> [--today file] [--all file] [--ids file] [--urls file] [--no-history]');
  process.exit(2);
}
const local = Boolean(opt('today'));
const work = join(tmpdir(), 'cardfall-prices');
mkdirSync(work, { recursive: true });

async function download(urls, dest) {
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!res.ok) {
        console.log(`  ${url} → HTTP ${res.status}`);
        continue;
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
      console.log(`  ${url} → ok`);
      return url;
    } catch (e) {
      console.log(`  ${url} → ${e.message}`);
    }
  }
  return null;
}

const isGzip = (path) => {
  const head = readFileSync(path).subarray(0, 2);
  return head[0] === 0x1f && head[1] === 0x8b;
};
const readMaybeGzip = (path) => (isGzip(path) ? gunzipSync(readFileSync(path)) : readFileSync(path));
const streamMaybeGzip = (path) => (isGzip(path) ? createReadStream(path).pipe(createGunzip()) : createReadStream(path));

/** Minimal CSV line splitter (quoted fields, doubled quotes). */
function splitCsv(line) {
  const out = [];
  let cur = '',
    q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Reads a CSV with a `uuid` column into Map(uuid → row object of the wanted columns). */
async function readCsv(path, columns) {
  const map = new Map();
  let idx = null;
  for await (const line of createInterface({ input: streamMaybeGzip(path), crlfDelay: Infinity })) {
    if (!idx) {
      const h = splitCsv(line).map((s) => s.trim());
      idx = { uuid: h.indexOf('uuid'), cols: columns.map((c) => h.indexOf(c)) };
      if (idx.uuid < 0) throw new Error(`CSV lacks a uuid column: ${h.slice(0, 12).join(',')}`);
      continue;
    }
    const f = splitCsv(line);
    if (!f[idx.uuid]) continue;
    map.set(
      f[idx.uuid],
      Object.fromEntries(columns.map((c, i) => [c, idx.cols[i] >= 0 ? f[idx.cols[i]] || null : null])),
    );
  }
  return map;
}

/** Downloads one CSV of MTGJSON's CSV set (single file, else from the archive). */
async function csvFile(name) {
  const dest = join(work, `${name}.csv.gz`);
  if (await download([`${API}/csv/${name}.csv.gz`, `${API}/csv/${name}.csv`], dest)) return dest;
  const tar = join(work, 'AllPrintingsCSVFiles.tar.gz');
  if (!(await download([`${API}/AllPrintingsCSVFiles.tar.gz`], tar))) return null;
  const member = execFileSync('tar', ['-tzf', tar]).toString().split('\n').find((m) => m.endsWith(`${name}.csv`));
  if (!member) return null;
  execFileSync('tar', ['-xzf', tar, '-C', work, member]);
  return join(work, member);
}

const linkCode = (url) => (url ? (url.match(/\/links\/([0-9a-f]+)/i)?.[1] ?? null) : null);

function writeShards(dir, byKey, keyOf, keys, wrap = (x) => x) {
  mkdirSync(dir, { recursive: true });
  const shards = new Map(keys.map((k) => [k, {}]));
  for (const [sid, v] of byKey) shards.get(keyOf(sid))[sid] = v;
  let bytes = 0;
  for (const [k, obj] of shards) {
    const s = JSON.stringify(wrap(obj));
    bytes += s.length;
    writeFileSync(join(dir, `${k}.json`), s);
  }
  return bytes;
}

const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

async function main() {
  const t0 = Date.now();
  // ---- today's prices
  let todayPath = opt('today');
  if (!todayPath) {
    console.log('Downloading AllPricesToday…');
    todayPath = join(work, 'AllPricesToday.json.gz');
    if (!(await download([`${API}/AllPricesToday.json.gz`, `${API}/AllPricesToday.json`], todayPath))) throw new Error('could not download AllPricesToday');
  }
  const todayJson = JSON.parse(readMaybeGzip(todayPath).toString('utf8'));
  const todayData = todayJson.data ?? todayJson;
  const date = todayJson.meta?.date ?? new Date().toISOString().slice(0, 10);
  console.log(`Today: ${Object.keys(todayData).length} uuids, date ${date}`);

  // ---- identifiers (uuid → Scryfall id) and Card Kingdom links
  const idsPath = opt('ids') ?? (await csvFile('cardIdentifiers'));
  if (!idsPath) throw new Error('could not download cardIdentifiers');
  const ids = new Map([...(await readCsv(idsPath, ['scryfallId']))].filter(([, r]) => r.scryfallId).map(([u, r]) => [u, r.scryfallId]));
  console.log(`Identifiers: ${ids.size} uuid → scryfallId`);
  let urls = new Map();
  try {
    const urlsPath = opt('urls') ?? (local ? null : await csvFile('cardPurchaseUrls'));
    if (urlsPath) urls = await readCsv(urlsPath, ['cardKingdom', 'cardKingdomFoil', 'cardKingdomEtched']);
  } catch (e) {
    console.log(`Purchase links skipped: ${e.message}`);
  }
  console.log(`Purchase links: ${urls.size} uuids`);

  // ---- today rows by Scryfall id
  const today = new Map();
  for (const [uuid, entry] of Object.entries(todayData)) {
    const sid = ids.get(uuid);
    if (!sid) continue;
    const row = todayRow(entry);
    const link = urls.get(uuid);
    const u = link ? trim([linkCode(link.cardKingdom), linkCode(link.cardKingdomFoil), linkCode(link.cardKingdomEtched)]) : null;
    if (!row && !u) continue;
    today.set(sid, mergeRows(today.get(sid), { ...(row ?? {}), ...(u ? { u } : {}) }));
  }
  const count = (k) => [...today.values()].filter((r) => r[k]).length;
  console.log(`Mapped: ${today.size} Scryfall ids · Cardmarket ${count('c')} · TCGplayer ${count('t')} · CK ${count('k')} (buylist ${count('b')}) · CK links ${count('u')}`);
  if (today.size < MIN_EXPECTED && !local) throw new Error(`only ${today.size} prices — format changed?`);

  // ---- history (streamed: AllPrices is too large to parse at once)
  let history = null;
  if (!args.includes('--no-history')) {
    try {
      let allPath = opt('all');
      if (!allPath && !local) {
        console.log('Downloading AllPrices…');
        allPath = join(work, 'AllPrices.json.gz');
        if (!(await download([`${API}/AllPrices.json.gz`], allPath))) throw new Error('could not download AllPrices');
      }
      if (allPath) {
        const from = addDays(date, -(HISTORY_DAYS - 1));
        const hist = new Map();
        let n = 0;
        await streamDataEntries(streamMaybeGzip(allPath), (uuid, entry) => {
          n++;
          const sid = ids.get(uuid);
          if (!sid) return;
          const row = historyRow(entry, from, HISTORY_DAYS);
          if (row) hist.set(sid, mergeHistory(hist.get(sid), row));
        });
        console.log(`History: ${n} uuids streamed, ${hist.size} Scryfall ids, ${from} … ${date} (${((Date.now() - t0) / 1000).toFixed(0)} s so far)`);
        // TCGplayer 7 days ago, for the "movers" list without loading every history file.
        for (const [sid, h] of hist) {
          if (!h.t) continue;
          const t7 = trim(h.t.map((arr) => {
            const v = valueAt(arr, HISTORY_DAYS - 1 - 7);
            return v == null ? null : v / 100;
          }));
          if (t7 && today.has(sid)) today.get(sid).t7 = t7;
        }
        for (const [sid, h] of hist) hist.set(sid, encodeHistoryRow(h));
        const bytes = writeShards(join(outDir, 'hist'), hist, (sid) => sid.slice(0, 2).toLowerCase(),
          [...HEX].flatMap((a) => [...HEX].map((b) => a + b)), (cards) => ({ from, days: HISTORY_DAYS, cards }));
        console.log(`Wrote history of ${hist.size} cards: ${mb(bytes)} in 256 files`);
        history = { from, days: HISTORY_DAYS };
      }
    } catch (e) {
      console.log(`::warning::Price history skipped: ${e.message}`);
    }
  }

  // ---- exchange rates (never fails the run)
  console.log('Exchange rates (ECB)…');
  const fx = await fetchRates({ previousUrl: PUBLISHED_META, ua: UA });
  console.log(fx ? `Rates of ${fx.date}: ${Object.keys(fx.rates).length} currencies, 1 EUR = ${fx.rates.USD} USD = ${fx.rates.TRY} TRY` : '::warning::No exchange rates today');

  // ---- today files (v2)
  const v2bytes = writeShards(join(outDir, 'v2'), today, (sid) => sid[0].toLowerCase(), [...HEX]);
  writeFileSync(join(outDir, 'v2', 'meta.json'), JSON.stringify({ date, count: today.size, generatedAt: new Date().toISOString(), history, fx }));
  console.log(`Wrote today's prices of ${today.size} cards (${mb(v2bytes)}) in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

main().catch((e) => {
  console.error(`fetch-prices failed: ${e.message}`);
  process.exit(1);
});
