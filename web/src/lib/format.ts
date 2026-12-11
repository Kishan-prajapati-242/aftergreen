// How the hosted pages write times, sizes, durations and GitHub's outcome
// words. Times are shown in the reader's own time zone by the browser's own
// formatting; everything else is fixed English text.

// A time the server or GitHub gave, or a fixed phrase if it is not one.
export function moment(iso: string): string {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "an unknown time";
}

// An exact count of bytes, and a rounded size beside it from 1 KiB up.
export function bytesText(n: number): string {
  const exact = `${n.toLocaleString("en")} byte${n === 1 ? "" : "s"}`;
  if (n < 1024) return exact;
  const [size, unit] = n < 1024 * 1024 ? [n / 1024, "KiB"] : [n / (1024 * 1024), "MiB"];
  return `${exact} (${size < 10 ? size.toFixed(1) : Math.round(size).toString()} ${unit})`;
}

// The time between two of GitHub's times, or "" if either is not a time or
// the second is before the first.
export function duration(from: string, to: string): string {
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

// GitHub's status and conclusion as one word or two: the conclusion once a
// run or job has completed, its status before. The server passes only words
// of lowercase letters and "_", or "unrecognized" (contracts/ts/account-api-v0.ts).
export function outcome(status: string, conclusion: string | null): string {
  if (status !== "completed") return status.replace(/_/g, " ");
  if (conclusion === null) return "completed";
  if (conclusion === "success") return "succeeded";
  if (conclusion === "failure") return "failed";
  return conclusion.replace(/_/g, " ");
}

// When GitHub said a rate-limited request may be tried again, as a sentence,
// or "" if it did not say.
export function retryText(retryAt: string | undefined, now = Date.now()): string {
  if (retryAt === undefined) return "";
  const at = Date.parse(retryAt);
  if (!Number.isFinite(at)) return "";
  if (at - now < 60_000) return "GitHub says to wait about a minute.";
  return `GitHub says to try again after ${new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" })}.`;
}
