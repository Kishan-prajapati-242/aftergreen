// The Worker's settings, read from its bindings on each request. A setting
// that is missing or malformed fails closed: the API answers "misconfigured"
// and signs no one in.

export type Config = {
  // The one origin the site is served from, such as https://example.com
  // (no path), or http://localhost:PORT for local development.
  appOrigin: string;
  // GitHub sends the browser back here after sign-in.
  callbackUrl: string;
};

export function readConfig(env: { APP_ORIGIN?: unknown }): Config | null {
  const origin = env.APP_ORIGIN;
  if (typeof origin !== "string" || origin.length > 200) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  // Exactly an origin: no path, query, fragment or credentials, already in
  // its serialized form.
  if (url.origin !== origin) return null;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
  return { appOrigin: origin, callbackUrl: `${origin}/api/auth/callback` };
}

// A GitHub App's client ID: "Iv" and letters, digits and dots, as GitHub
// shows it (for example Iv23li...). Anything else is treated as unset.
export const CLIENT_ID = /^Iv[A-Za-z0-9.]{8,40}$/;
