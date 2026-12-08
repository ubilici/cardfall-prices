// MTGJSON price extraction for the daily price files (scripts/fetch-prices.mjs). Pure functions + a streaming
// reader, unit-tested in test/mtgjsonPrices.test.ts.
//
// MTGJSON layout: data[uuid].paper.<provider>.{retail|buylist}.{normal|foil|etched} = { "YYYY-MM-DD": price }
// Providers used: cardmarket (EUR), tcgplayer (USD), cardkingdom (USD).

export const FINISHES = ['normal', 'foil', 'etched'];
/** Short keys of the series in the output files. */
export const SERIES = {
  c: ['cardmarket', 'retail'],
  t: ['tcgplayer', 'retail'],
  k: ['cardkingdom', 'retail'],
  b: ['cardkingdom', 'buylist'],
};
/** Series kept in the history files (buylist history is not shown). */
export const HISTORY_SERIES = ['c', 't', 'k'];

const round2 = (v) => Math.round(v * 100) / 100;

/** Latest price of a { date: price } map, or null. */
export function latest(byDate) {
  if (!byDate || typeof byDate !== 'object') return null;
  let best = null;
  let bestDate = '';
  for (const [d, v] of Object.entries(byDate)) {
    const n = Number(v);
    if (d > bestDate && Number.isFinite(n)) {
      best = n;
      bestDate = d;
    }
  }
  return best == null ? null : round2(best);
}

/** Drops trailing nulls; null when nothing is left. */
export function trim(row) {
  const r = row.map((v) => (v === undefined ? null : v));
  while (r.length && r[r.length - 1] === null) r.pop();
  return r.length ? r : null;
}

/** Today's row of one MTGJSON uuid: { c, t, k, b } each [normal, foil, etched] (trimmed), or null. */
export function todayRow(entry) {
  const paper = entry?.paper;
  if (!paper) return null;
  const out = {};
  for (const [key, [provider, kind]] of Object.entries(SERIES)) {
    const byFinish = paper[provider]?.[kind];
    if (!byFinish) continue;
    const row = trim(FINISHES.map((f) => latest(byFinish[f])));
    if (row) out[key] = row;
  }
  return Object.keys(out).length ? out : null;
}

/** Fills nulls of `a` from `b` (several MTGJSON uuids can share a Scryfall id). */
export function mergeRows(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  for (const [k, row] of Object.entries(b)) {
    if (!out[k]) out[k] = row;
    else if (Array.isArray(row)) {
      const n = Math.max(out[k].length, row.length);
      out[k] = trim(Array.from({ length: n }, (_, i) => out[k][i] ?? row[i] ?? null));
    }
  }
  return out;
}

const DAY = 86_400_000;
export const dayIndex = (from, date) => Math.round((Date.parse(date) - Date.parse(from)) / DAY);
export const addDays = (date, n) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);

/**
 * History of one MTGJSON uuid over [from, from + days): { c, t, k } each [normal, foil, etched] of day arrays in
 * cents (null = no price that day); finishes and series without any price are left out. Null when empty.
 */
export function historyRow(entry, from, days) {
  const paper = entry?.paper;
  if (!paper) return null;
  const out = {};
  for (const key of HISTORY_SERIES) {
    const [provider, kind] = SERIES[key];
    const byFinish = paper[provider]?.[kind];
    if (!byFinish) continue;
    const finishes = FINISHES.map((f) => {
      const byDate = byFinish[f];
      if (!byDate) return null;
      const arr = new Array(days).fill(null);
      let any = false;
      for (const [d, v] of Object.entries(byDate)) {
        const i = dayIndex(from, d);
        const n = Number(v);
        if (i >= 0 && i < days && Number.isFinite(n)) {
          arr[i] = Math.round(n * 100);
          any = true;
        }
      }
      return any ? arr : null;
    });
    const row = trim(finishes);
    if (row) out[key] = row;
  }
  return Object.keys(out).length ? out : null;
}

/** Merges two history rows (first non-null per day). */
export function mergeHistory(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  for (const [k, fins] of Object.entries(b)) {
    if (!out[k]) {
      out[k] = fins;
      continue;
    }
    const n = Math.max(out[k].length, fins.length);
    out[k] = Array.from({ length: n }, (_, i) => {
      const x = out[k][i], y = fins[i];
      if (!x) return y ?? null;
      if (!y) return x;
      return x.map((v, j) => v ?? y[j]);
    });
  }
  return out;
}

/**
 * Delta-encodes a day array for the history files: the first price, then the change from the previous price
 * (null days stay null and don't reset the running value). Unchanged days become 0, which keeps files small.
 */
export function encodeDeltas(arr) {
  let prev = null;
  return arr.map((v) => {
    if (v == null) return null;
    const d = prev == null ? v : v - prev;
    prev = v;
    return d;
  });
}

/** Inverse of encodeDeltas. */
export function decodeDeltas(arr) {
  let run = null;
  return arr.map((d) => {
    if (d == null) return null;
    run = run == null ? d : run + d;
    return run;
  });
}

/** History row with every day array delta-encoded. */
export function encodeHistoryRow(row) {
  return Object.fromEntries(Object.entries(row).map(([k, fins]) => [k, fins.map((a) => (a ? encodeDeltas(a) : null))]));
}

/** Last known value of a day array at or before index `i` (looking back at most `maxBack` days), in cents. */
export function valueAt(arr, i, maxBack = 3) {
  if (!arr) return null;
  for (let j = Math.min(i, arr.length - 1); j >= 0 && j >= i - maxBack; j--) if (arr[j] != null) return arr[j];
  return null;
}

/** All dates that appear in a uuid entry (to find the history window). */
export function entryDates(entry, into) {
  const paper = entry?.paper;
  if (!paper) return;
  for (const key of HISTORY_SERIES) {
    const [provider, kind] = SERIES[key];
    const byFinish = paper[provider]?.[kind];
    if (!byFinish) continue;
    for (const f of FINISHES) for (const d of Object.keys(byFinish[f] ?? {})) into.add(d);
  }
}

/**
 * Streams the members of the top-level `data` object of a large MTGJSON file without parsing the whole file:
 * calls onEntry(key, value) for each `"<uuid>": { ... }`. Works on Buffers; JSON structure characters are ASCII.
 */
export async function streamDataEntries(readable, onEntry) {
  let depth = 0;
  let inString = false;
  let escape = false;
  let strBuf = null; // collects the bytes of a key string at depth 1 or 2
  let lastString = '';
  let topKey = '';
  let entryKey = '';
  let capture = null; // Buffer chunks of the current entry value
  let captureStart = -1;
  for await (const chunk of readable) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (capture && captureStart < 0) captureStart = 0;
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === 0x5c) escape = true;
        else if (ch === 0x22) {
          inString = false;
          if (strBuf) {
            lastString = Buffer.from(strBuf).toString('utf8');
            strBuf = null;
          }
          continue;
        }
        if (strBuf) strBuf.push(ch);
        continue;
      }
      if (ch === 0x22) {
        inString = true;
        strBuf = depth <= 2 && !capture ? [] : null;
      } else if (ch === 0x3a) {
        // ':' after a key
        if (depth === 1) topKey = lastString;
        else if (depth === 2) entryKey = lastString;
      } else if (ch === 0x7b || ch === 0x5b) {
        depth++;
        if (depth === 3 && topKey === 'data' && ch === 0x7b) {
          capture = [];
          captureStart = i;
        }
      } else if (ch === 0x7d || ch === 0x5d) {
        depth--;
        if (depth === 2 && capture) {
          capture.push(buf.subarray(captureStart, i + 1));
          const text = Buffer.concat(capture).toString('utf8');
          capture = null;
          captureStart = -1;
          await onEntry(entryKey, JSON.parse(text));
        }
      }
    }
    if (capture && captureStart >= 0) {
      capture.push(buf.subarray(captureStart));
      captureStart = -1;
    }
  }
}
