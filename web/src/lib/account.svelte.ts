// Who is signed in, as /api/me last said, shared by the header and the
// account screens. Nothing about the account is kept in the browser beyond
// this tab's memory: the session is an HttpOnly cookie that this page cannot
// read.
import type { Me } from "../../../contracts/ts/account-api-v0.ts";
import { request, requestLog, type Failure, type ReceivedLog, type Result } from "./account.ts";

export const account = $state<{ me: Me | null; failed: Failure | null }>({ me: null, failed: null });

let pending: Promise<void> | null = null;

// force: ask again even if the answer is known. A forced call made while a
// request is on its way waits for it and then asks once more, since that
// request may have left before the change the caller needs to see.
export function loadMe(force = false): Promise<void> {
  if (pending) return force ? pending.then(() => loadMe(true)) : pending;
  if (account.me && !force) return Promise.resolve();
  pending = request<Me>("GET", "/api/me")
    .then((r) => {
      if (r.ok) {
        account.me = r.data;
        account.failed = null;
      } else account.failed = r.code;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

// A request that changes something, with this session's CSRF token. If the
// server says the session has ended, /api/me is asked again, so the screens
// show the signed-out state.
export async function change<T>(method: "POST" | "PATCH" | "DELETE", path: `/api/${string}`, body?: unknown): Promise<Result<T>> {
  const me = account.me;
  const r = await request<T>(method, path, { csrf: me?.signedIn ? me.csrfToken : "", body });
  if (!r.ok && r.status === 401) await loadMe(true);
  return r;
}

export async function read<T>(path: `/api/${string}`): Promise<Result<T>> {
  const r = await request<T>("GET", path);
  if (!r.ok && r.status === 401) await loadMe(true);
  return r;
}

// Finishes a log read (POST .../jobs/JOB/log): the log's bytes, for this
// tab's memory only.
export async function finishLog(path: `/api/${string}`): Promise<Result<ReceivedLog>> {
  const me = account.me;
  const r = await requestLog(path, me?.signedIn ? me.csrfToken : "");
  if (!r.ok && r.status === 401) await loadMe(true);
  return r;
}
