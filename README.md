# cardfall-prices

Daily price data for the Cardfall iPhone app. Its only job: every morning the **Prices** workflow
(`.github/workflows/prices.yml`) builds the price files from [MTGJSON](https://mtgjson.com/) and publishes them
on GitHub Pages: `https://ubilici.github.io/cardfall-prices/`.

- `v2/meta.json` — `{ date, count, generatedAt, history: { from, days } | null, fx }`; `fx` holds the day's
  exchange rates for the app's currency setting: the European Central Bank's euro reference rates,
  `{ date, base: "EUR", rates: { USD, JPY, GBP, TRY, … } }` (the last rates are kept when the ECB can't be reached).
- `v2/<0-f>.json` — today's prices per Scryfall id: Cardmarket (EUR), TCGplayer and Card Kingdom (USD), Card
  Kingdom buylist, TCGplayer 7 days ago, Card Kingdom link codes.
- `hist/<00-ff>.json` — 90-day price history per Scryfall id.

The format is described at the top of [`scripts/fetch-prices.mjs`](scripts/fetch-prices.mjs).

```bash
npm install && npm test
node scripts/fetch-prices.mjs out   # needs ~6 GB of memory
```

Setup (once): *Settings → Pages → Source: GitHub Actions*.

Card data © Wizards of the Coast; prices from MTGJSON; exchange rates from the European Central Bank. Unofficial fan software, not affiliated with or endorsed
by Wizards of the Coast, MTGJSON, Cardmarket, TCGplayer or Card Kingdom.
