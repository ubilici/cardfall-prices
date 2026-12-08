import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import * as M from '../scripts/lib/mtgjson-prices.mjs';

const entry = {
  paper: {
    cardmarket: { retail: { normal: { '2026-12-04': 1.2, '2026-12-05': 1.25 }, foil: { '2026-12-05': 3.5 } }, currency: 'EUR' },
    tcgplayer: { retail: { normal: { '2026-12-05': 1.4 } }, buylist: { normal: { '2026-12-05': 0.6 } }, currency: 'USD' },
    cardkingdom: { retail: { foil: { '2026-12-05': 4.99 } }, buylist: { normal: { '2026-12-05': 0.5 } }, currency: 'USD' },
  },
  mtgo: { cardhoarder: { retail: { normal: { '2026-12-05': 0.02 } } } },
};

describe('MTGJSON price extraction', () => {
  it('takes the latest price per site and finish', () => {
    expect(M.todayRow(entry)).toEqual({ c: [1.25, 3.5], t: [1.4], k: [null, 4.99], b: [0.5] });
    expect(M.todayRow({ mtgo: {} })).toBeNull();
  });

  it('merges rows of uuids that share a Scryfall id', () => {
    expect(M.mergeRows({ c: [1, null] }, { c: [2, 3], t: [4] })).toEqual({ c: [1, 3], t: [4] });
    expect(M.mergeRows(null, { u: ['abc'] })).toEqual({ u: ['abc'] });
  });

  it('builds day arrays in cents over the window', () => {
    const h = M.historyRow(entry, '2026-12-03', 3);
    expect(h.c).toEqual([
      [null, 120, 125],
      [null, null, 350],
    ]);
    expect(h.t).toEqual([[null, null, 140]]);
    expect(h.k).toEqual([null, [null, null, 499]]);
    expect(h.b).toBeUndefined(); // buylist history is not kept
  });

  it('delta-encodes day arrays losslessly', () => {
    const a = [null, 120, 120, null, 125, 125, 99];
    expect(M.encodeDeltas(a)).toEqual([null, 120, 0, null, 5, 0, -26]);
    expect(M.decodeDeltas(M.encodeDeltas(a))).toEqual(a);
  });

  it('reads the value a week ago, falling back a few days', () => {
    expect(M.valueAt([100, null, null, 130], 2)).toBe(100);
    expect(M.valueAt([null, null, null, null, null, 130], 4, 3)).toBeNull();
    expect(M.addDays('2026-12-05', -89)).toBe('2026-09-07');
  });

  it('streams the data members of a large file in small chunks', async () => {
    const json = JSON.stringify({
      meta: { date: '2026-12-05', version: '5.2' },
      data: { 'u-1': entry, 'u-2': { paper: { tcgplayer: { retail: { normal: { '2026-12-05': '2.5' } } } }, note: 'a "quoted" } brace' } },
    });
    // 7-byte chunks split strings, keys and braces across chunk borders.
    const chunks = [];
    for (let i = 0; i < json.length; i += 7) chunks.push(Buffer.from(json.slice(i, i + 7)));
    const seen: [string, unknown][] = [];
    await M.streamDataEntries(Readable.from(chunks), (k: string, v: unknown) => {
      seen.push([k, v]);
    });
    expect(seen.map(([k]) => k)).toEqual(['u-1', 'u-2']);
    expect(seen[0][1]).toEqual(entry);
    expect((seen[1][1] as { note: string }).note).toBe('a "quoted" } brace');
  });
});
