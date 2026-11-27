package bundle

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// The success artifact cases in contracts/cases-success-v0/manifest.json
// (contracts/success-v0.md). There is no TypeScript validator for this
// contract yet. The case files' digests were derived by
// cases-success-v0/derive.py, which shares no code with this package. The
// accept cases' digests are checked by TestConformanceCasesSuccessV0, and
// every case file's stored digest by TestSuccessCaseFilesCarryTheirDigest.

const casesDirSuccess = "../../cases-success-v0"

func loadManifestSuccess(t *testing.T) manifestV1 {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(casesDirSuccess, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var m manifestV1
	if err := dec.Decode(&m); err != nil {
		t.Fatalf("manifest.json: %v", err)
	}
	if m.Schema != "aftergreen.success-cases.v0" || m.Contract != SchemaVersionSuccessV0 {
		t.Fatalf("unexpected manifest schema %q / contract %q", m.Schema, m.Contract)
	}
	return m
}

func TestConformanceCasesSuccessV0(t *testing.T) {
	m := loadManifestSuccess(t)
	seen := map[string]bool{}
	accepts := 0
	for _, c := range m.Cases {
		if seen[c.ID] {
			t.Fatalf("duplicate case id %q", c.ID)
		}
		seen[c.ID] = true
		switch c.Expect.Result {
		case "accept":
			accepts++
			if c.Expect.Code != "" || c.Expect.Pointer != "" || len(c.Expect.EvidenceSHA256) != 64 {
				t.Fatalf("%s: an accept case needs only evidence_sha256", c.ID)
			}
		case "reject":
			if !contains(Codes, c.Expect.Code) || c.Expect.EvidenceSHA256 != "" {
				t.Fatalf("%s: unknown expected code %q or stray digest", c.ID, c.Expect.Code)
			}
		default:
			t.Fatalf("%s: unknown expected result %q", c.ID, c.Expect.Result)
		}
		t.Run(c.ID, func(t *testing.T) {
			raw := buildInputFrom(t, casesDirSuccess, c.Input)
			got := ValidateSuccessV0(raw)
			if c.Expect.Result == "accept" {
				if !got.Accepted() {
					t.Fatalf("rejected with %s at %q (%s); want accept", got.Code, got.Pointer, got.Detail)
				}
				if got.EvidenceSHA256 != c.Expect.EvidenceSHA256 {
					t.Fatalf("digest %s; want %s (derive.py)", got.EvidenceSHA256, c.Expect.EvidenceSHA256)
				}
				if d, r := DigestSuccessV0(raw); d != got.EvidenceSHA256 || !r.Accepted() {
					t.Fatalf("DigestSuccessV0 %s (%s); want %s", d, r.Code, got.EvidenceSHA256)
				}
				return
			}
			if got.Accepted() {
				t.Fatalf("accepted with digest %s; want %s at %q", got.EvidenceSHA256, c.Expect.Code, c.Expect.Pointer)
			}
			if got.Code != c.Expect.Code || got.Pointer != c.Expect.Pointer {
				t.Fatalf("got %s at %q (%s); want %s at %q", got.Code, got.Pointer, got.Detail, c.Expect.Code, c.Expect.Pointer)
			}
		})
	}
	if accepts < 2 {
		t.Errorf("%d accept cases; want at least 2", accepts)
	}
}

// TestSuccessCaseFilesCarryTheirDigest: every case file stores the digest of
// its own evidence members, except in a digest_mismatch case, where the
// digest is wrong on purpose. A rejected file carries one too, so that it
// breaks only the rule its case names. Its case compares only the code and
// pointer, so without this test an edit made without a new digest would go
// unnoticed. A case whose file cannot be parsed, or whose evidence members
// cannot be encoded, such as one with a boolean, belongs in the
// base-and-replace or raw form, as reject-boolean-jobs-listed is.
func TestSuccessCaseFilesCarryTheirDigest(t *testing.T) {
	files := 0
	for _, c := range loadManifestSuccess(t).Cases {
		if c.Input.File == "" || c.Expect.Code == CodeDigestMismatch {
			continue
		}
		files++
		raw, err := os.ReadFile(filepath.Join(casesDirSuccess, c.Input.File))
		if err != nil {
			t.Fatal(err)
		}
		root, f := parseStrict(raw)
		if f != nil {
			t.Fatalf("%s: %s at %q", c.Input.File, f.code, f.pointer)
		}
		stored := ""
		for _, m := range root.members {
			if m.name == "evidence_sha256" && m.value.kind == kindString {
				stored = m.value.str
			}
		}
		got, err := successDigestOf(root)
		switch {
		case err != nil:
			t.Errorf("%s: its evidence members cannot be encoded (%v); give such a case as base and replace edits", c.Input.File, err)
		case got != stored:
			t.Errorf("%s: stored digest %q, but its evidence members hash to %s; run derive.py --write", c.Input.File, stored, got)
		}
	}
	if files < 4 {
		t.Errorf("%d case files; want at least 4", files)
	}
}

// successDigestOf is the success artifact's evidence digest of root, with an
// error instead of evidenceDigestFor's panic for a value that has no
// canonical encoding.
func successDigestOf(root *value) (digest string, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%v", r)
		}
	}()
	return evidenceDigestFor(root, digestTagSuccessV0, evidenceMembersSuccess), nil
}

// A success artifact is not a bundle, and a bundle is not a success
// artifact: each validator rejects the others' accepted cases.
func TestSuccessAndBundlesRejectEachOther(t *testing.T) {
	for _, c := range loadManifestSuccess(t).Cases {
		if c.Expect.Result != "accept" {
			continue
		}
		raw := buildInputFrom(t, casesDirSuccess, c.Input)
		if r := Validate(raw); r.Accepted() {
			t.Errorf("%s: the v0 validator accepted a success artifact", c.ID)
		}
		if r := ValidateV1(raw); r.Accepted() {
			t.Errorf("%s: the v1 validator accepted a success artifact", c.ID)
		}
	}
	for _, c := range loadManifestV1(t).Cases {
		if c.Expect.Result != "accept" {
			continue
		}
		if r := ValidateSuccessV0(buildInputFrom(t, casesDirV1, c.Input)); r.Accepted() || r.Code != CodeUnknownField {
			t.Errorf("%s: the success validator gave %q at %q for a v1 bundle; want unknown_field", c.ID, r.Code, r.Pointer)
		}
	}
	for _, c := range loadManifest(t).Cases {
		if c.Expect.Result != "accept" {
			continue
		}
		if r := ValidateSuccessV0(buildInput(t, c.Input)); r.Accepted() {
			t.Errorf("%s: the success validator accepted a v0 bundle", c.ID)
		}
	}
}

// FuzzValidateSuccessV0 checks that no input makes the validator panic.
// Without -fuzz it runs the seeds.
func FuzzValidateSuccessV0(f *testing.F) {
	for _, name := range []string{"valid-collected-success.json", "valid-simulated-success.json"} {
		data, err := os.ReadFile(filepath.Join(casesDirSuccess, name))
		if err != nil {
			f.Fatal(err)
		}
		f.Add(data)
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		r := ValidateSuccessV0(data)
		if r.Accepted() {
			if !reDigest.MatchString(r.EvidenceSHA256) {
				t.Fatalf("accepted without a valid digest: %q", r.EvidenceSHA256)
			}
		} else if !contains(Codes, r.Code) {
			t.Fatalf("unknown code %q", r.Code)
		}
	})
}
