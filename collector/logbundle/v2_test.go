package logbundle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"aftergreen/contracts/bundle"
)

// Bundle v2 (contracts/go/bundle/validate_v2.go): the hosted read's shape. Offline, with
// invented sentinels only (logbundle_test.go).

var updateGoldenV2 = flag.Bool("update-golden", false, "rewrite contracts/cases-v2/valid-producer-hosted.json")

const goldenV2 = "../../contracts/cases-v2/valid-producer-hosted.json"

var hostedOpt = Options{EvidenceClass: "collected_public", Tool: "aftergreen-hosted", APIVersion: "2026-03-10",
	CreatedAt: time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)}

// hostedInput is logInput as the hosted site gives it: metadata and the
// log's link requested with a GitHub App user access token, the bytes
// relayed by its server, the job's labels not obtained.
func hostedInput(raw []byte) Input {
	in := logInput(raw)
	in.MetadataAuthentication = "github_app_user"
	in.JobLabels, in.LabelsNotObtained = nil, true
	in.Log.Authentication, in.Log.Transfer = "github_app_user", "relayed"
	return in
}

func mustBuildV2(t *testing.T, in Input, opt Options) ([]byte, *Summary, jobLogOut) {
	t.Helper()
	raw, sum, err := BuildV2(in, opt)
	if err != nil {
		t.Fatalf("BuildV2: %v", err)
	}
	if r := bundle.ValidateV2(raw); !r.Accepted() || r.EvidenceSHA256 != sum.EvidenceSHA256 {
		t.Fatalf("the bundle does not validate as v2: %s at %s (%s)", r.Code, r.Pointer, r.Detail)
	}
	if r := bundle.ValidateV1(raw); r.Accepted() || r.Pointer != "/schema" {
		t.Fatalf("a v2 bundle passed v1's schema check: %+v", r)
	}
	if len(raw) > bundle.MaxInputBytes || sum.Bytes != len(raw) {
		t.Fatalf("bundle is %d bytes (summary says %d)", len(raw), sum.Bytes)
	}
	var doc struct {
		Sources []jobLogOut `json:"sources"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if in.Log.Obtained {
		checkReasons(t, in, opt, doc.Sources[0])
	}
	return raw, sum, doc.Sources[0]
}

func TestBuildV2HostedShape(t *testing.T) {
	raw, sum, j := mustBuildV2(t, hostedInput(secretLog()), hostedOpt)
	if l := leaked(raw); len(l) > 0 {
		t.Fatalf("the bundle holds sentinels %q", l)
	}
	for _, want := range []string{
		`"schema":"aftergreen.bundle.v2"`,
		`"metadata_authentication":"github_app_user"`,
		`"authentication":"github_app_user","transfer":"relayed","line_count":`,
		`"labels":[]`,
		`"tool":"aftergreen-hosted"`,
	} {
		if !bytes.Contains(raw, []byte(want)) {
			t.Errorf("the bundle lacks %s", want)
		}
	}
	if sum.JobLog.Transfer != "relayed" || sum.JobLog.Authentication != "github_app_user" || j.Extent != "complete" {
		t.Errorf("summary %+v, extent %q", sum.JobLog, j.Extent)
	}
	note := strings.Join(sum.Unresolved, "\n")
	if !strings.Contains(note, "runner.labels is empty because the job's labels were not obtained, not because the job had none") {
		t.Errorf("the summary does not say the labels were not obtained: %q", note)
	}
	if len(sum.MissingSources) != 3 {
		t.Errorf("missing sources %q", sum.MissingSources)
	}
}

// The numbering, cleaning, redaction and selection are v1's: for an input
// both versions can hold, the job log's lines, ranges and counts are the
// same, and only the version's own members differ. (Both bundles are far
// under the size limit here; within a few bytes of it, v2's longer members
// could leave one line fewer.)
func TestBuildV2SharesV1Selection(t *testing.T) {
	for name, raw := range map[string][]byte{"secrets": secretLog(), "failure": joinLines(failureLog())} {
		in := logInput(raw)
		v1, s1, j1 := mustBuild(t, in, testOpt)
		in.Log.Transfer = "direct"
		v2, s2, j2 := mustBuildV2(t, in, testOpt)
		a, _ := json.Marshal(j1)
		b, _ := json.Marshal(j2)
		if !bytes.Equal(a, b) || s1.JobLog.IncludedLines != s2.JobLog.IncludedLines {
			t.Errorf("%s: the job logs differ between v1 and v2", name)
		}
		stripped := bytes.Replace(bytes.Replace(v2, []byte(`"transfer":"direct",`), nil, 1), []byte(bundle.SchemaVersionV2), []byte(bundle.SchemaVersionV1), 1)
		if !bytes.Equal(stripped[:bytes.Index(stripped, []byte(`"evidence_sha256"`))], v1[:bytes.Index(v1, []byte(`"evidence_sha256"`))]) {
			t.Errorf("%s: the bundles differ in more than schema and transfer", name)
		}
		if s1.EvidenceSHA256 == s2.EvidenceSHA256 {
			t.Errorf("%s: v1 and v2 have the same digest", name)
		}
	}
}

func TestBuildV2Refusals(t *testing.T) {
	good := hostedInput(joinLines(failureLog()))
	for name, c := range map[string]struct {
		edit       func(*Input)
		incomplete bool
	}{
		"no transfer":           {func(in *Input) { in.Log.Transfer = "" }, true},
		"unknown transfer":      {func(in *Input) { in.Log.Transfer = "carrier" }, true},
		"installation token":    {func(in *Input) { in.MetadataAuthentication = "github_app_installation" }, true},
		"gh_cli metadata":       {func(in *Input) { in.MetadataAuthentication = "gh_cli" }, true},
		"pull request":          {func(in *Input) { in.Event = "pull_request" }, true},
		"labels not obtained":   {func(in *Input) { in.JobLabels = []string{"ubuntu-latest"} }, false},
		"relayed hash mismatch": {func(in *Input) { in.Log.SHA256 = strings.Repeat("0", 64) }, false},
		"relayed byte mismatch": {func(in *Input) { in.Log.ReceivedBytes-- }, false},
		"cut branch":            {func(in *Input) { in.Branch = "feature/" + strings.Repeat("x", 40) + "[cut]" }, true},
		"marked branch":         {func(in *Input) { in.Branch = "main[U+202E]" }, true},
		"no job name":           {func(in *Input) { in.JobName = "" }, true},
	} {
		in := good
		c.edit(&in)
		raw, sum, err := BuildV2(in, hostedOpt)
		if err == nil || raw != nil || sum != nil || errors.Is(err, ErrIncomplete) != c.incomplete {
			t.Errorf("%s: err %v (incomplete %v), bundle %d bytes", name, err, errors.Is(err, ErrIncomplete), len(raw))
		}
		if strings.Contains(fmt.Sprint(err), "L0001") {
			t.Errorf("%s: the error shows log text: %v", name, err)
		}
	}
}

// v1 cannot hold the hosted read, so Build refuses it rather than mislabel
// the credential or the transfer.
func TestBuildV1RefusesHostedValues(t *testing.T) {
	for name, edit := range map[string]func(*Input){
		"app user metadata": func(in *Input) { in.MetadataAuthentication = "github_app_user" },
		"app user log link": func(in *Input) { in.Log.Authentication = "github_app_user" },
		"relayed":           func(in *Input) { in.Log.Transfer = "relayed" },
		"direct":            func(in *Input) { in.Log.Transfer = "direct" },
	} {
		in := logInput(joinLines(failureLog()))
		edit(&in)
		if raw, _, err := Build(in, testOpt); !errors.Is(err, ErrIncomplete) || raw != nil || !strings.Contains(err.Error(), "bundle v1") {
			t.Errorf("%s: err %v, bundle %d bytes", name, err, len(raw))
		}
	}
}

func TestBuildV2MissingLog(t *testing.T) {
	in := hostedInput(nil)
	in.Log = Log{MissingReason: "transfer_failed"}
	raw, sum, j := mustBuildV2(t, in, hostedOpt)
	if j.Status != "missing" || j.MissingReason != "transfer_failed" || bytes.Contains(raw, []byte(`"transfer"`)) {
		t.Errorf("job log %+v", j)
	}
	if len(sum.MissingSources) != 4 {
		t.Errorf("missing sources %q", sum.MissingSources)
	}
}

// hostedShapedLog is a synthetic stand-in for one failed browser-test job's
// log, the shape of a real log received in a local trial (about 1,930 lines
// and 198,000 bytes) without any of its text: timestamps, step groups,
// terminal colours, a dependency install's bulk output, a test reporter's
// passes and one failure with its code frame, lines over the 2,048-byte
// line limit, CRLF endings, bytes that are not UTF-8, a direction-changing
// character, invented secrets including a private-key block, and a last line
// without a newline. Each token shape is printed early, where no rule selects
// it, and again beside the failure line, where the selection includes it, so
// that only redaction keeps it out of the bundle. seed picks the varying
// details. web/scripts/shaped-log.ts is the same shape in TypeScript.
func hostedShapedLog(seed uint64) []byte {
	r := rand.New(rand.NewPCG(seed, 11))
	rlo := string(rune(0x202E)) // RIGHT-TO-LEFT OVERRIDE
	var lines []string
	clock := time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC)
	add := func(format string, a ...any) {
		clock = clock.Add(time.Duration(1+r.IntN(900)) * time.Millisecond)
		lines = append(lines, clock.Format("2006-01-02T15:04:05.0000000Z")+" "+fmt.Sprintf(format, a...))
	}
	add("Current runner version: '2.330.0'")
	add("##[group]Runner Image")
	add("Image: ubuntu-24.04")
	add("##[endgroup]")
	add("##[group]Run actions/checkout@v4")
	add("with:")
	add("  repository: example-org/example-repo")
	add("  token: ***")
	add("##[endgroup]")
	add("env: GITHUB_TOKEN=%s", fakeGitHubToken)
	add("##[group]Run npm ci")
	for i := 0; i < 40; i++ {
		add("npm http fetch GET 200 https://registry.npmjs.org/package-%03d %dms (cache miss)", i, 20+r.IntN(400))
	}
	add("//registry.npmjs.org/:_authToken=%s", fakeNPM)
	add("added 1203 packages, and audited 1204 packages in 45s")
	add("##[endgroup]")
	add("##[group]Run npx playwright install --with-deps")
	for i := 0; i < 1097; i++ {
		if i%3 == 0 {
			add("Get:%d http://archive.example.invalid/ubuntu noble/main amd64 libexample%d amd64 1.%d.%d [%d kB]", i+1, i, r.IntN(20), r.IntN(10), 10+r.IntN(900))
		} else {
			add("Setting up libexample%d:amd64 (1.%d.%d-1build%d) ...", i, r.IntN(20), r.IntN(10), r.IntN(4))
		}
	}
	add("Downloading Chromium 140.0.7339.16 (playwright build v1187) from %s", fakeSignedURL)
	add("DEBUG pw:install => %s", strings.Repeat(`{"k":"v","n":12345},`, 120)) // over the line limit
	add("##[endgroup]")
	add("##[group]Run npm run test -- --project=chromium")
	add("Running 747 tests using 2 workers")
	for i := 1; i <= 747; i++ {
		switch {
		case i == 233:
			add("  \x1b[31m✘\x1b[39m  %d [chromium] › tests/page/page-goto.spec.ts:45:3 › should navigate %swithout a reload (30.0s)", i, rlo)
		case i%97 == 0:
			add("  \x1b[33m-\x1b[39m  %d [chromium] › tests/page/page-%03d.spec.ts:%d:5 › skipped on this platform", i, i, 10+r.IntN(200))
		default:
			add("  \x1b[32m✓\x1b[39m  %d [chromium] › tests/page/page-%03d.spec.ts:%d:5 › case %d (%d.%ds)", i, i, 10+r.IntN(200), i, r.IntN(4), r.IntN(10))
		}
	}
	add("-----BEGIN OPENSSH PRIVATE KEY-----")
	add("%s", fakeKeyBody)
	add("%s", fakeKeyBody)
	add("-----END OPENSSH PRIVATE KEY-----")
	add("  1) [chromium] › tests/page/page-goto.spec.ts:45:3 › should navigate %swithout a reload ──────", rlo)
	add("    Error: expect(received).toBe(expected) // Object.is equality")
	add("    Expected: 2")
	add("    Received: 3")
	add("    Call log: GET /api with Authorization: Bearer %s", fakeBearer)
	add("      43 |   await page.goto(server.EMPTY_PAGE);")
	add("      44 |   const count = await page.evaluate(() => window.loads);")
	add("    > 45 |   expect(count).toBe(2);")
	add("         |                 ^")
	add("        at /home/runner/work/example-repo/tests/page/page-goto.spec.ts:45:17")
	add("    attachment #1: trace (application/zip) %s", strings.Repeat("x", 2100)) // over the line limit
	add("  1 failed")
	add("    [chromium] › tests/page/page-goto.spec.ts:45:3 › should navigate %swithout a reload", rlo)
	add("  7 skipped")
	add("  739 passed (5.2m)")
	add("  Uploading the trace to %s", fakeSignedURL)
	add("  npm notice //registry.npmjs.org/:_authToken=%s", fakeNPM)
	add("  GITHUB_TOKEN=%s", fakeGitHubToken)
	add("##[error]Process completed with exit code 1.")
	add("Post job cleanup.")
	add("Cleaning up orphan processes")

	var b bytes.Buffer
	for i, l := range lines {
		b.WriteString(l)
		switch {
		case i == len(lines)-1: // the last line ends without a newline
		case i%41 == 7:
			b.WriteString("\r\n")
		default:
			b.WriteByte('\n')
		}
		if i == 30 {
			b.Write([]byte{0xff, 0xfe, ' ', 'n', 'o', 't', ' ', 'U', 'T', 'F', '-', '8', '\n'})
		}
	}
	return b.Bytes()
}

func TestHostedShapedLog(t *testing.T) {
	raw := hostedShapedLog(1)
	if !bytes.Equal(raw, hostedShapedLog(1)) {
		t.Fatal("the generator is not deterministic")
	}
	orig := splitLines(raw)
	// The generator's own shape, not a result: near the real log's size.
	if len(orig) < 1850 || len(orig) > 2000 || len(raw) < 180_000 || len(raw) > 220_000 {
		t.Fatalf("the stand-in has %d lines and %d bytes", len(orig), len(raw))
	}
	in := hostedInput(raw)
	out, sum, j := mustBuildV2(t, in, hostedOpt)
	if l := leaked(out); len(l) > 0 {
		t.Fatalf("the bundle holds sentinels %q", l)
	}
	if j.LineCount != int64(len(orig)) || sum.JobLog.ReceivedBytes != int64(len(raw)) {
		t.Fatalf("line_count %d for %d lines; %d bytes received", j.LineCount, len(orig), sum.JobLog.ReceivedBytes)
	}
	fate := account(t, j)
	// Every included line keeps its original number and its cleaned,
	// redacted text.
	texts := make([]string, len(orig))
	for i, l := range orig {
		texts[i] = cleanLine(l, i == 0)
	}
	blocks := keyBlocks(texts)
	for _, l := range j.Lines {
		want, _ := redactLine(texts[l.N-1])
		if blocks[l.N-1] || l.Text != want {
			t.Fatalf("line %d is %q, want %q", l.N, l.Text, want)
		}
	}
	// The failure markers are included at their own numbers.
	for _, marker := range []string{"##[error]Process completed with exit code 1.", "Error: expect(received).toBe(expected)", "    > 45 |   expect(count).toBe(2);"} {
		found := false
		for i, text := range texts {
			if strings.Contains(text, marker) {
				found = true
				if fate[int64(i+1)] != "included" {
					t.Errorf("line %d (%q) is %s", i+1, marker, fate[int64(i+1)])
				}
			}
		}
		if !found {
			t.Fatalf("the stand-in lacks %q", marker)
		}
	}
	// The secrets beside the failure are included, each redacted in place
	// by its rule: selection does not keep them out.
	for _, rule := range []string{"authorization", "url-query", "npm-token", "github-token"} {
		if sum.JobLog.Redactions[rule] < 1 {
			t.Errorf("no %s replacement; redactions %d, by rule %v", rule, j.Redactions, sum.JobLog.Redactions)
		}
		found := false
		for _, l := range j.Lines {
			found = found || strings.Contains(l.Text, "[REDACTED:"+rule+"]")
		}
		if !found {
			t.Errorf("no included line holds [REDACTED:%s]", rule)
		}
	}
	// The key block is withheld, and the long attachment line is not
	// included.
	for i, text := range texts {
		n := int64(i + 1)
		if blocks[i] && fate[n] != "redacted" {
			t.Errorf("key-block line %d is %s", n, fate[n])
		}
		if strings.HasPrefix(text[min(len(text), 29):], "    attachment #1") && fate[n] == "included" {
			t.Errorf("the over-long line %d is included", n)
		}
	}
	t.Logf("stand-in: %d lines, %d bytes; bundle: %d bytes, %d lines included, omitted %v, redactions %v, ranges %d, dropped to fit %d",
		len(orig), len(raw), len(out), sum.JobLog.IncludedLines, sum.JobLog.OmittedLines, sum.JobLog.Redactions, sum.JobLog.OmittedRanges, sum.JobLog.DroppedToFitRanges)
}

// The shared case contracts/cases-v2/valid-producer-hosted.json is this
// producer's output for secretLog in the hosted shape, marked simulated.
// Run with -update-golden to rewrite it after a deliberate change.
func TestProducerGoldenV2(t *testing.T) {
	opt := hostedOpt
	opt.EvidenceClass = "simulated"
	raw, _, _ := mustBuildV2(t, hostedInput(secretLog()), opt)
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, raw, "", "  "); err != nil {
		t.Fatal(err)
	}
	pretty.WriteByte('\n')
	if *updateGoldenV2 {
		if err := os.WriteFile(filepath.FromSlash(goldenV2), pretty.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(filepath.FromSlash(goldenV2))
	if err != nil {
		t.Fatalf("%v (run with -update-golden to create it)", err)
	}
	if !bytes.Equal(want, pretty.Bytes()) {
		t.Fatalf("%s differs from the producer's output (run with -update-golden after a deliberate change)", goldenV2)
	}
	if l := leaked(want); len(l) > 0 {
		t.Fatalf("the golden file holds sentinels %q", l)
	}
	sum := sha256.Sum256(want)
	t.Logf("golden %s: %d bytes, sha256 %s", goldenV2, len(want), hex.EncodeToString(sum[:]))
}
