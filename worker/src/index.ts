// The Worker that runs: the API (src/app.ts) with GitHub sign-in through
// GitHub itself (src/github.ts) and reads of public runs and job logs from
// GitHub's API (src/actions.ts).
//
// AFTERGREEN_LOG_DIAGNOSTIC is replaced when the Worker is built.
// wrangler.jsonc defines it false, so `npm run dev` and the bundle a
// deployment would upload are the app alone, and the bundler drops the
// diagnostic (scripts/check-bundles.mjs checks that bundle). Only
// `npm run diagnostic`, a local wrangler dev, defines it true, for the job-log check in
// src/log-diagnostic.ts.
import { gitHubReads } from "./actions.ts";
import { createApp, type Dependencies } from "./app.ts";
import { gitHubProvider } from "./github.ts";
import { logDiagnosticWorker } from "./log-diagnostic.ts";

declare const AFTERGREEN_LOG_DIAGNOSTIC: boolean;

const deps: Dependencies = { provider: (env) => gitHubProvider(env), reads: gitHubReads(), now: () => Date.now() };

export default AFTERGREEN_LOG_DIAGNOSTIC ? logDiagnosticWorker(deps) : createApp(deps);
