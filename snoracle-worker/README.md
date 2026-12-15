# snoracle-proxy

Tiny Cloudflare Worker between the Snöracle page (`/snoracle.html`) and the NWAC SnowObs API.
It reads NWAC's public widget token from nwac.us itself (cached 12 h, re-read if rejected), so no
token lives in this repo or on the page. It serves one route, `GET /data/timeseries/`, validates the
query, caches answers for 15 minutes, and only answers browsers on the origins listed in `src/index.js`.

## Deploy

```bash
cd snoracle-worker
npx wrangler login      # once
npx wrangler deploy     # prints https://snoracle-proxy.<your-subdomain>.workers.dev
```

Then set that URL as `API_BASE` in `snoracle.html` (the non-localhost branch).

## Local dev

```bash
cd snoracle-worker && npx wrangler dev --local --port 8799
```

`snoracle.html` automatically uses `http://localhost:8799` when served from localhost.
