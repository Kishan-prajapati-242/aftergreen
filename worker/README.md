# Worker

The server side of the hosted version, written as a Cloudflare Worker with Hono and a D1 database. It signs people in with a GitHub App, keeps their saved investigations, and fetches a run's metadata and a failed job's log from GitHub when asked. The log goes to the browser and isn't stored. It isn't deployed yet.

```sh
npm install
npm run check      # generates types, then runs tsc
npm test
npm run db:migrate # local D1 database
npm run assets     # builds the web app it serves
npm run dev        # http://localhost:8787
```

Sign-in needs a GitHub App. Put its client ID in `wrangler.jsonc` and its client secret in `.dev.vars` as `GITHUB_CLIENT_SECRET`. Never commit `.dev.vars`.
