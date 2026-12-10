import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import * as F from '../scripts/lib/fx.mjs';

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
	<gesmes:subject>Reference rates</gesmes:subject>
	<gesmes:Sender><gesmes:name>European Central Bank</gesmes:name></gesmes:Sender>
	<Cube>
		<Cube time='2026-12-09'>
			<Cube currency='USD' rate='1.0512'/>
			<Cube currency='JPY' rate='158.31'/>
			<Cube currency='GBP' rate='0.83045'/>
			<Cube currency='TRY' rate='36.8712'/>
			<Cube currency='CHF' rate='0.9301'/>
		</Cube>
	</Cube>
</gesmes:Envelope>`;

const rates = { date: '2026-12-09', base: 'EUR', rates: { USD: 1.0512, JPY: 158.31, GBP: 0.83045, TRY: 36.8712, CHF: 0.9301 } };
const response = (body: string, ok = true) => ({ ok, status: ok ? 200 : 503, text: async () => body, json: async () => JSON.parse(body) });

describe('ECB exchange rates', () => {
  it('parses the daily XML', () => {
    expect(F.parseEcbDaily(xml)).toEqual(rates);
    expect(F.parseEcbDaily(xml.replace(/'/g, '"'))).toEqual(rates);
    expect(F.parseEcbDaily(xml.replace("currency='USD' rate='1.0512'", "rate='1.0512' currency='USD'"))).toEqual(rates);
  });

  it('refuses rates without the currencies the app offers', () => {
    expect(F.parseEcbDaily(xml.replace(/<Cube currency='TRY'[^>]*>/, ''))).toBeNull();
    expect(F.parseEcbDaily(xml.replace("rate='36.8712'", "rate='0'"))).toBeNull();
    expect(F.parseEcbDaily(xml.replace("time='2026-12-09'", ''))).toBeNull();
    expect(F.parseEcbDaily('<html>maintenance</html>')).toBeNull();
  });

  it('keeps the previous rates when the ECB fails', async () => {
    const log = () => {};
    const ok = await F.fetchRates({ fetchFn: async () => response(xml), log });
    expect(ok).toEqual(rates);
    const previous = { date: '2026-12-08', count: 1, fx: { ...rates, date: '2026-12-08' } };
    const kept = await F.fetchRates({
      previousUrl: 'prev',
      fetchFn: async (url: string) => (url === 'prev' ? response(JSON.stringify(previous)) : response('', false)),
      log,
    });
    expect(kept?.date).toBe('2026-12-08');
    const none = await F.fetchRates({
      previousUrl: 'prev',
      fetchFn: async (url: string) => {
        if (url === 'prev') return response(JSON.stringify({ date: '2026-12-08', count: 1, history: null }));
        throw new Error('offline');
      },
      log,
    });
    expect(none).toBeNull();
  });
});
