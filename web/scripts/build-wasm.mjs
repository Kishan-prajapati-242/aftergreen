// build-wasm.mjs: compile the Go retriever (collector/cmd/aftergreen-wasm) to
// WebAssembly, and copy the Go runtime's own loader for it (wasm_exec.js)
// from the same Go installation, so that the two match. Both go to web/wasm/,
// which Git ignores. npm runs this before dev, build and test.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("..", import.meta.url));
const collector = join(web, "..", "collector");
const out = join(web, "wasm");
// The toolchain named in the Go modules, never a downloaded one.
const env = { ...process.env, GOTOOLCHAIN: "local" };

mkdirSync(out, { recursive: true });
const goroot = execFileSync("go", ["env", "GOROOT"], { env, encoding: "utf8" }).trim();
// The compiler is the go binary of that GOROOT, so the compiler and
// wasm_exec.js are one installation's, even where a version manager would
// pick go by folder (`go env` runs here in web/, the build in collector/).
const go = join(goroot, "bin", "go");
process.stdout.write(execFileSync(go, ["version"], { env, encoding: "utf8" }));
// -trimpath and -buildvcs=false keep local paths and the Git state out of the
// binary, so the same source and toolchain give the same bytes.
execFileSync(go, ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s", "-o", join(out, "retrieve.wasm"), "./cmd/aftergreen-wasm"], {
  cwd: collector,
  env: { ...env, GOOS: "js", GOARCH: "wasm" },
  stdio: "inherit",
});
copyFileSync(join(goroot, "lib", "wasm", "wasm_exec.js"), join(out, "wasm_exec.js"));
