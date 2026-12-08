// build-wasm.mjs: compile a Go command to WebAssembly, and copy the Go
// runtime's own loader for it (wasm_exec.js) from the same Go installation,
// so that the two match. Both go to web/wasm/, which Git ignores.
//  - With no argument: the retriever (collector/cmd/aftergreen-wasm), as
//    retrieve.wasm, for the GitHub Pages build. npm runs this before dev,
//    build and test.
//  - With "bundle": the hosted site's bundle producer
//    (collector/cmd/aftergreen-hosted-bundle), as bundle.wasm, for the hosted
//    build. npm runs this before build:worker and test:bundle.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("..", import.meta.url));
const collector = join(web, "..", "collector");
const out = join(web, "wasm");
const targets = {
  retrieve: { pkg: "./cmd/aftergreen-wasm", file: "retrieve.wasm" },
  bundle: { pkg: "./cmd/aftergreen-hosted-bundle", file: "bundle.wasm" },
};
const target = targets[process.argv[2] ?? "retrieve"];
if (!target || process.argv.length > 3) {
  process.stderr.write("usage: node scripts/build-wasm.mjs [bundle]\n");
  process.exit(2);
}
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
execFileSync(go, ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s", "-o", join(out, target.file), target.pkg], {
  cwd: collector,
  env: { ...env, GOOS: "js", GOARCH: "wasm" },
  stdio: "inherit",
});
copyFileSync(join(goroot, "lib", "wasm", "wasm_exec.js"), join(out, "wasm_exec.js"));
