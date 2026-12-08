package bundle

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The shared v2 conformance cases in contracts/cases-v2/manifest.json, built
// with the same input rules as v0's and v1's. The TypeScript suite
// (contracts/ts/bundle-v2.test.ts) reads the same file and must agree on
// acceptance, code, pointer and digest.

const casesDirV2 = "../../cases-v2"

func loadManifestV2(t *testing.T) manifestV1 {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(casesDirV2, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m manifestV1
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	if m.Schema != "aftergreen.bundle-cases.v1" || m.Contract != SchemaVersionV2 {
		t.Fatalf("unexpected manifest schema %q / contract %q", m.Schema, m.Contract)
	}
	return m
}

func TestConformanceCasesV2(t *testing.T) {
	m := loadManifestV2(t)
	seen := map[string]bool{}
	for _, c := range m.Cases {
		if seen[c.ID] {
			t.Fatalf("duplicate case id %q", c.ID)
		}
		seen[c.ID] = true
		switch c.Expect.Result {
		case "accept":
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
			raw := buildInputFrom(t, casesDirV2, c.Input)
			got := ValidateV2(raw)
			if c.Expect.Result == "accept" {
				if !got.Accepted() {
					t.Fatalf("rejected with %s at %q (%s); want accept", got.Code, got.Pointer, got.Detail)
				}
				if got.EvidenceSHA256 != c.Expect.EvidenceSHA256 {
					t.Fatalf("digest %s; want %s", got.EvidenceSHA256, c.Expect.EvidenceSHA256)
				}
				if d, r := DigestV2(raw); d != got.EvidenceSHA256 || !r.Accepted() {
					t.Fatalf("DigestV2 %s (%s); want %s", d, r.Code, got.EvidenceSHA256)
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
}

// Negative control: v2 is not v1. Every accepted v2 case is rejected by the
// v1 validator at /schema, and every accepted v1 case by the v2 validator.
// The v1 cases themselves are unchanged and still accepted by ValidateV1.
func TestV1AndV2DoNotAcceptEachOther(t *testing.T) {
	for _, c := range loadManifestV2(t).Cases {
		if c.Expect.Result != "accept" {
			continue
		}
		if r := ValidateV1(buildInputFrom(t, casesDirV2, c.Input)); r.Accepted() || r.Code != CodeSchemaViolation || r.Pointer != "/schema" {
			t.Errorf("%s: v1 validator gave %q at %q; want schema_violation at /schema", c.ID, r.Code, r.Pointer)
		}
	}
	for _, c := range loadManifestV1(t).Cases {
		if c.Expect.Result != "accept" {
			continue
		}
		if r := ValidateV2(buildInputFrom(t, casesDirV1, c.Input)); r.Accepted() || r.Code != CodeSchemaViolation || r.Pointer != "/schema" {
			t.Errorf("%s: v2 validator gave %q at %q; want schema_violation at /schema", c.ID, r.Code, r.Pointer)
		}
	}
}

// FuzzValidateV2 checks that no input makes ValidateV2 panic. Without -fuzz
// it runs the seeds.
func FuzzValidateV2(f *testing.F) {
	for _, name := range []string{"valid-hosted-relayed.json", "valid-direct-log-missing.json"} {
		data, err := os.ReadFile(filepath.Join(casesDirV2, name))
		if err != nil {
			f.Fatal(err)
		}
		f.Add(data)
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		r := ValidateV2(data)
		if r.Accepted() {
			if !reDigest.MatchString(r.EvidenceSHA256) {
				t.Fatalf("accepted without a valid digest: %q", r.EvidenceSHA256)
			}
		} else if !contains(Codes, r.Code) {
			t.Fatalf("unknown code %q", r.Code)
		}
	})
}
