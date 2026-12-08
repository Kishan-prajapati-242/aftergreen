package bundle

import (
	"strconv"
	"unicode/utf8"
)

// Contract v2 (contracts/bundle-v2.md): v1, with what a read made through
// Aftergreen's hosted site needs to say truthfully. Run, attempt and job
// metadata, and a job log's download link, may have been requested with a
// GitHub App user access token issued for that read, and a present source
// says whether the producer received its bytes itself or from a server that
// relayed them. Everything else is v1's: this file reuses v1's run,
// redaction and cross-checks (validate_v1.go, which is unchanged) and holds
// what differs.

// SchemaVersionV2 is the v2 version string.
const SchemaVersionV2 = "aftergreen.bundle.v2"

const digestTagV2 = "aftergreen.bundle.evidence.v2\n"

// ValidateV2 checks raw bytes against contract v2 and reports the first
// failing check, or the evidence digest on acceptance.
func ValidateV2(raw []byte) Result {
	root, b, f := checkV2(raw)
	if f != nil {
		return rejected(f)
	}
	digest := evidenceDigestFor(root, digestTagV2, evidenceMembersV1)
	if digest != b.digest {
		return rejected(failAt(CodeDigestMismatch, "/evidence_sha256", "recomputed evidence digest is %s", digest))
	}
	return Result{EvidenceSHA256: digest}
}

// DigestV2 runs every v2 check except the digest comparison and returns the
// evidence digest, so a producer can fill in evidence_sha256. On a failed
// check it returns "" and the rejection.
func DigestV2(raw []byte) (string, Result) {
	root, _, f := checkV2(raw)
	if f != nil {
		return "", rejected(f)
	}
	return evidenceDigestFor(root, digestTagV2, evidenceMembersV1), Result{}
}

func checkV2(raw []byte) (*value, *bundleDocV1, *failure) {
	if len(raw) > MaxInputBytes {
		return nil, nil, failAt(CodeInputTooLarge, "", "input is %d bytes; the limit is %d", len(raw), MaxInputBytes)
	}
	if !utf8.Valid(raw) {
		return nil, nil, failAt(CodeInvalidUTF8, "", "input is not well-formed UTF-8")
	}
	root, f := parseStrict(raw)
	if f != nil {
		return nil, nil, f
	}
	if f := findEvaluatorField(root, ""); f != nil {
		return nil, nil, f
	}
	b, f := checkBundleV2(root)
	if f != nil {
		return nil, nil, f
	}
	// The cross-checks are v1's: required sources, the workflow path,
	// redaction of collected evidence, line maps and spans.
	if f := crossCheckV1(b); f != nil {
		return nil, nil, f
	}
	return root, b, nil
}

// checkBundleV2 is checkBundleV1 with v2's schema, its metadata
// authentication and its sources.
func checkBundleV2(root *value) (*bundleDocV1, *failure) {
	o, f := object(root, "", bundleMembersV1, bundleMembersV1)
	if f != nil {
		return nil, f
	}
	b := &bundleDocV1{pathGiven: map[*sourceDoc]bool{}}
	if _, f := o.enum("schema", SchemaVersionV2); f != nil {
		return nil, f
	}
	if _, f := o.match("case_id", reCaseID); f != nil {
		return nil, f
	}
	if b.evidenceClass, f = o.enum("evidence_class", "collected_public", "simulated"); f != nil {
		return nil, f
	}
	if _, f := o.timestamp("created_at"); f != nil {
		return nil, f
	}
	col, f := o.child("collection", collectionMembersV1, collectionMembersV1)
	if f != nil {
		return nil, f
	}
	if _, f := col.match("tool", reID); f != nil {
		return nil, f
	}
	if _, f := col.date("api_version"); f != nil {
		return nil, f
	}
	if _, f := col.enum("metadata_authentication", "none", "github_app_user"); f != nil {
		return nil, f
	}
	if b.redactionStatus, f = checkRedaction(o); f != nil {
		return nil, f
	}

	runs, f := o.array("runs")
	if f != nil {
		return nil, f
	}
	if len(runs) != 1 {
		return nil, schemaErr(o.at("runs"), "expected exactly 1 run, found %d", len(runs))
	}
	if b.run, f = checkRunV1(runs[0], o.at("runs")+"/0"); f != nil {
		return nil, f
	}

	sources, f := o.array("sources")
	if f != nil {
		return nil, f
	}
	if len(sources) > MaxSources {
		return nil, failAt(CodeTooManySources, o.at("sources"), "%d sources; the limit is %d", len(sources), MaxSources)
	}
	for i, sv := range sources {
		s, given, f := checkSourceV2(sv, o.at("sources")+"/"+strconv.Itoa(i))
		if f != nil {
			return nil, f
		}
		b.sources = append(b.sources, s)
		b.pathGiven[s] = given
	}
	for i := 1; i < len(b.sources); i++ {
		if b.sources[i-1].id >= b.sources[i].id {
			return nil, schemaErr(b.sources[i].ptr+"/id", "source ids must be strictly ascending")
		}
	}
	if b.digest, f = o.match("evidence_sha256", reDigest); f != nil {
		return nil, f
	}
	return b, nil
}

// checkSourceV2 is v1's source check (checkSourceRole with role "failed")
// with v2's authentication values and its transfer member, which comes
// right after authentication. pathGiven reports whether a path member was
// present.
func checkSourceV2(v *value, ptr string) (s *sourceDoc, pathGiven bool, f *failure) {
	members := []string{"id", "kind", "run_role", "status", "path", "revision", "missing_reason", "extent",
		"received_bytes", "received_sha256", "authentication", "transfer", "line_count", "redactions", "lines", "omitted"}
	presentOnly := []string{"extent", "received_bytes", "received_sha256", "authentication", "transfer", "line_count", "redactions", "lines", "omitted"}
	o, f := object(v, ptr, members, []string{"id", "kind", "run_role", "status"})
	if f != nil {
		return nil, false, f
	}
	s = &sourceDoc{ptr: ptr}
	if s.id, f = o.match("id", reID); f != nil {
		return nil, false, f
	}
	if s.kind, f = o.enum("kind", requiredKinds...); f != nil {
		return nil, false, f
	}
	if s.runRole, f = o.enum("run_role", "failed"); f != nil {
		return nil, false, f
	}
	status, f := o.enum("status", "present", "missing")
	if f != nil {
		return nil, false, f
	}
	s.present = status == "present"

	if s.kind == "job_log" {
		for _, name := range []string{"path", "revision"} {
			if o.has(name) {
				return nil, false, schemaErr(o.at(name), "%s is not allowed for a job_log source", name)
			}
		}
	} else {
		if s.present || o.has("path") {
			if s.path, f = o.str("path"); f != nil {
				return nil, false, f
			}
			pathGiven = true
			ok := validRelativePath(s.path)
			switch s.kind {
			case "workflow_file":
				ok = ok && reWorkflowPath.MatchString(s.path)
			case "manifest":
				ok = ok && lastSegment(s.path) == "package.json"
			case "lockfile":
				ok = ok && lastSegment(s.path) == "package-lock.json"
			}
			if !ok {
				return nil, false, schemaErr(o.at("path"), "%q is not a valid %s path", s.path, s.kind)
			}
		}
		if s.present {
			if _, f = o.match("revision", reSHA); f != nil {
				return nil, false, f
			}
		} else if o.has("revision") {
			return nil, false, schemaErr(o.at("revision"), "revision is not allowed for a missing source")
		}
	}

	if !s.present {
		if _, f := o.enum("missing_reason", missingReasonsV1...); f != nil {
			return nil, false, f
		}
		for _, name := range presentOnly {
			if o.has(name) {
				return nil, false, schemaErr(o.at(name), "%s is not allowed for a missing source", name)
			}
		}
		return s, pathGiven, nil
	}

	if o.has("missing_reason") {
		return nil, false, schemaErr(o.at("missing_reason"), "missing_reason is not allowed for a present source")
	}
	if s.extent, f = o.enum("extent", "complete", "prefix", "partial"); f != nil {
		return nil, false, f
	}
	if _, f = o.integer("received_bytes", 0); f != nil {
		return nil, false, f
	}
	if _, f = o.match("received_sha256", reDigest); f != nil {
		return nil, false, f
	}
	if _, f = o.enum("authentication", "none", "gh_cli", "github_app_user"); f != nil {
		return nil, false, f
	}
	if _, f = o.enum("transfer", "direct", "relayed"); f != nil {
		return nil, false, f
	}
	if s.lineCount, f = o.integer("line_count", 0); f != nil {
		return nil, false, f
	}
	if _, f = o.integer("redactions", 0); f != nil {
		return nil, false, f
	}
	lines, f := o.array("lines")
	if f != nil {
		return nil, false, f
	}
	if len(lines) > MaxLinesPerSource {
		return nil, false, failAt(CodeTooManyLines, o.at("lines"), "%d lines; the limit is %d", len(lines), MaxLinesPerSource)
	}
	for i, lv := range lines {
		ln, f := object(lv, o.at("lines")+"/"+strconv.Itoa(i), lineMembers, lineMembers)
		if f != nil {
			return nil, false, f
		}
		n, f := ln.integer("n", 0)
		if f != nil {
			return nil, false, f
		}
		text, f := ln.str("text")
		if f != nil {
			return nil, false, f
		}
		if len(text) > MaxLineBytes {
			return nil, false, failAt(CodeLineTooLong, ln.at("text"), "line text is %d UTF-8 bytes; the limit is %d", len(text), MaxLineBytes)
		}
		if hasControlV1(text, true) {
			return nil, false, schemaErr(ln.at("text"), "line text contains a control character other than tab")
		}
		s.lines = append(s.lines, n)
	}
	omitted, f := o.array("omitted")
	if f != nil {
		return nil, false, f
	}
	if len(omitted) > MaxOmittedPerSource {
		return nil, false, schemaErr(o.at("omitted"), "%d omitted ranges; the limit is %d", len(omitted), MaxOmittedPerSource)
	}
	for i, ov := range omitted {
		om, f := object(ov, o.at("omitted")+"/"+strconv.Itoa(i), omittedMembers, omittedMembers)
		if f != nil {
			return nil, false, f
		}
		start, f := om.integer("start", 0)
		if f != nil {
			return nil, false, f
		}
		end, f := om.integer("end", 0)
		if f != nil {
			return nil, false, f
		}
		reason, f := om.enum("reason", omittedReasonsV1...)
		if f != nil {
			return nil, false, f
		}
		s.omitted = append(s.omitted, rangeDoc{start: start, end: end, reason: reason})
	}
	return s, pathGiven, nil
}
