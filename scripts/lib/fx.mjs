// Daily exchange rates for Cardfall's currency setting: the European Central Bank's euro reference rates
// (https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html),
// published on working days around 16:00 CET. Written into v2/meta.json as
//   fx: { date, base: 'EUR', rates: { USD, JPY, GBP, TRY, … } }   (units of each currency per euro)

export const ECB_DAILY = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
/** Currencies the app offers besides the euro; rates without all of them are not used. */
export const REQUIRED = ['USD', 'JPY', 'GBP', 'TRY'];

const attr = (tag, name) => new RegExp(`\\b${name}\\s*=\\s*['"]([^'"]*)['"]`).exec(tag)?.[1];

/** True for a usable { date, base, rates } object. */
export function validRates(fx) {
  return Boolean(fx && typeof fx.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fx.date) && fx.base === 'EUR' && fx.rates &&
    REQUIRED.every((c) => Number.isFinite(fx.rates[c]) && fx.rates[c] > 0));
}

/** The ECB's daily XML as { date, base: 'EUR', rates }, or null when it is not in the expected shape. */
export function parseEcbDaily(xml) {
  let date = null;
  const rates = {};
  for (const [tag] of String(xml).matchAll(/<Cube\b[^>]*>/g)) {
    const time = attr(tag, 'time');
    if (time) date ??= time;
    const code = attr(tag, 'currency');
    const rate = Number(attr(tag, 'rate'));
    if (code && /^[A-Z]{3}$/.test(code) && Number.isFinite(rate) && rate > 0) rates[code] = rate;
  }
  const fx = { date, base: 'EUR', rates };
  return validRates(fx) ? fx : null;
}

/**
 * Today's rates from the ECB; when that fails, the rates published last time (from `previousUrl`, the live
 * meta.json), so a bad day keeps the last known rates; null when neither works. Never throws.
 */
export async function fetchRates({ previousUrl, ua = 'cardfall-price-sync', fetchFn = fetch, log = console.log } = {}) {
  const headers = { 'User-Agent': ua };
  try {
    const res = await fetchFn(ECB_DAILY, { headers });
    if (res.ok) {
      const fx = parseEcbDaily(await res.text());
      if (fx) return fx;
      log('  ECB rates: unexpected format');
    } else {
      log(`  ECB rates: HTTP ${res.status}`);
    }
  } catch (e) {
    log(`  ECB rates: ${e.message}`);
  }
  if (!previousUrl) return null;
  try {
    const res = await fetchFn(previousUrl, { headers });
    const fx = res.ok ? (await res.json())?.fx : null;
    if (validRates(fx)) {
      log(`  kept the previous rates of ${fx.date}`);
      return fx;
    }
  } catch (e) {
    log(`  previous rates: ${e.message}`);
  }
  return null;
}
