// Requests that change something need this origin, a same-origin fetch and
// the session's own CSRF token, and a JSON body; reads need none of these
// but are only ever readable by this origin's page (no CORS).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ORIGIN, harness, newUser } from "./helpers.ts";

const h = harness();
const alice = h.browser();
const bob = h.browser();
let created = "";

beforeAll(async () => {
  await alice.signIn(newUser("alice"));
  await bob.signIn(newUser("bob"));
  const r = await alice.json("POST", "/api/investigations", { title: "kept", runUrl: "https://github.com/octo/repo/actions/runs/42" });
  expect(r.status).toBe(201);
  created = ((await r.json()) as { investigation: { id: string } }).investigation.id;
});

afterAll(() => {
  expect(h.expectNoSecrets()).toBeGreaterThan(20);
});

const writes = () =>
  [
    ["POST", "/api/investigations", JSON.stringify({ title: "t", runUrl: "https://github.com/octo/repo/actions/runs/7" })],
    ["PATCH", "/api/profile", JSON.stringify({ displayName: "New name" })],
    ["DELETE", `/api/investigations/${created}`, undefined],
    ["POST", "/api/auth/logout", undefined],
  ] as const;

async function unchanged() {
  // Nothing above changed anything: the investigation and the session are
  // still there, and the name is unchanged.
  const me = await alice.me();
  expect(me.signedIn).toBe(true);
  expect(me).toMatchObject({ user: { displayName: "Test alice" }, investigations: { count: 1 } });
  expect((await alice.get(`/api/investigations/${created}`)).status).toBe(200);
}

describe("every request that changes something", () => {
  test("is refused without an Origin, or from another origin", async () => {
    for (const [method, path, body] of writes()) {
      for (const origin of [null, "https://evil.test", "null", `${ORIGIN}.evil.test`, ORIGIN.replace("https", "http"), `${ORIGIN}:443`]) {
        const r = await alice.request(method, path, { body, origin });
        expect(r.status, `${method} ${path} from ${origin}`).toBe(403);
        expect(await r.json()).toMatchObject({ error: { code: "csrf" } });
      }
    }
    await unchanged();
  });

  test("is refused when the browser says it is cross-site or same-site but not same-origin", async () => {
    for (const [method, path, body] of writes()) {
      for (const site of ["cross-site", "same-site", "none"]) {
        const r = await alice.request(method, path, { body, headers: { "Sec-Fetch-Site": site } });
        expect(r.status, `${method} ${path} ${site}`).toBe(403);
      }
    }
    await unchanged();
  });

  test("is refused without the CSRF token, with a wrong one, or with another session's", async () => {
    for (const [method, path, body] of writes()) {
      for (const csrf of [null, "", "A".repeat(43), bob.csrf, alice.csrf.slice(1), `${alice.csrf}A`]) {
        const r = await alice.request(method, path, { body, csrf });
        expect(r.status, `${method} ${path}`).toBe(403);
        expect(await r.json()).toMatchObject({ error: { code: "csrf" } });
      }
    }
    await unchanged();
  });

  test("a form that another site posts is refused before its body is read", async () => {
    const r = await alice.request("POST", "/api/investigations", {
      body: "title=t&runUrl=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Factions%2Fruns%2F1",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      origin: "https://evil.test",
      csrf: null,
    });
    expect(r.status).toBe(403);
    await unchanged();
  });

  test("with the token, a body that is not JSON is refused", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/json5", "text/json", "application/json; charset=latin1"]) {
      const r = await alice.request("POST", "/api/investigations", { body: '{"title":"t","runUrl":"https://github.com/o/r/actions/runs/1"}', headers: { "Content-Type": type } });
      expect(r.status, type).toBe(415);
    }
    const none = await alice.request("POST", "/api/investigations", { body: "{}", headers: { "Content-Type": "" } });
    expect(none.status).toBe(415);
    await unchanged();
  });

  test("with the token, from this origin, each one works", async () => {
    expect((await alice.json("PATCH", "/api/profile", { displayName: "Alice A." })).status).toBe(200);
    const made = await alice.json("POST", "/api/investigations", { title: "second", runUrl: "https://github.com/octo/repo/actions/runs/8" });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { investigation: { id: string } }).investigation.id;
    expect((await alice.request("DELETE", `/api/investigations/${id}`)).status).toBe(204);
    // Sec-Fetch-Site: same-origin is what a browser sends with the page's
    // own fetch.
    const sameOrigin = await alice.json("PATCH", "/api/profile", { displayName: "Test alice" }, { headers: { "Sec-Fetch-Site": "same-origin" } });
    expect(sameOrigin.status).toBe(200);
    expect((await alice.request("POST", "/api/auth/logout")).status).toBe(204);
    expect((await alice.me()).signedIn).toBe(false);
  });
});

describe("reads", () => {
  test("need no token, carry no CORS header, and answer a preflight with nothing that allows it", async () => {
    const r = await bob.get("/api/investigations", { headers: { Origin: "https://evil.test" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const pre = await bob.request("OPTIONS", "/api/me", { headers: { "Access-Control-Request-Method": "GET" }, origin: "https://evil.test", csrf: null });
    expect(pre.status).toBe(404);
    expect([...pre.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
  });
});
