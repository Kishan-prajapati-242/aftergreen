// The Worker writes nothing to the console, so nothing it handles can reach
// a log through it. Every console method is replaced for each test file, and
// the file fails if anything was written.
import { afterAll, expect, vi } from "vitest";

const written: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir", "table"] as const) {
  vi.spyOn(console, method).mockImplementation(() => {
    written.push(method);
  });
}
afterAll(() => {
  expect(written, "console calls during this file").toEqual([]);
});
