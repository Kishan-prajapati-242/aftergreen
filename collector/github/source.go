package github

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
)

// Source files at two revisions (contracts/source-context-v0.md sections 2
// and 3). Only the Git database API of api.github.com is used, without a
// credential: a repository check, one commit object per side, one tree
// listing per directory on a path, and one blob per file. The fetched bytes
// stay in memory and are never written, printed or put in an error.

// MaxSourceFileBytes is the most bytes of one file that are requested.
const MaxSourceFileBytes = 512 << 10

// SourceSpec names the files to read in one repository: the failed side
// first, then the baseline.
type SourceSpec struct {
	Owner, Repo string
	RepoID      int64
	Sides       []SourceSideSpec
}

// SourceSideSpec is one side: its head commit and the files to read there.
type SourceSideSpec struct {
	Name   string // "failed" or "baseline"
	Commit string // the run's head SHA
	Files  []SourceFileSpec
}

// SourceFileSpec is one file. Path is empty when the file was not requested.
type SourceFileSpec struct {
	Role, Path string
}

// SourceFetch is what the requests established.
type SourceFetch struct {
	Requests  []*Request `json:"requests"`
	Allowance *Allowance `json:"allowance,omitempty"`
	// Stop is set when the requests stopped before every file was decided.
	Stop *Stop `json:"stop,omitempty"`
	// Fatal is set for a stop after which nothing may be written: the
	// repository or a revision is not the one asked for, or a response does
	// not match the object it was requested by.
	Fatal bool `json:"fatal"`
	// RepositoryChecked is set once the repository's ID and visibility were
	// confirmed.
	RepositoryChecked bool               `json:"repository_checked"`
	Sides             []SourceSideResult `json:"sides"`
}

// SourceSideResult is one side's revision and files.
type SourceSideResult struct {
	Name     string       `json:"name"`
	Commit   string       `json:"commit"`
	Tree     string       `json:"tree,omitempty"`
	Revision string       `json:"revision"` // resolved, unavailable or not_fetched
	Files    []SourceFile `json:"files"`
}

// SourceFile is one file's outcome (section 3). Bytes is never serialized.
type SourceFile struct {
	Role    string `json:"role"`
	Path    string `json:"path,omitempty"`
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	At      int    `json:"at,omitempty"`
	Mode    string `json:"mode,omitempty"`
	BlobSHA string `json:"blob_sha,omitempty"`
	Size    int64  `json:"size,omitempty"`
	Bytes   []byte `json:"-"`
}

// FetchSources makes the requests of section 2 with the production
// transport.
func FetchSources(ctx context.Context, spec SourceSpec, lim Limits) *SourceFetch {
	return fetchSources(ctx, spec, lim, NewTransport())
}

var hexSHARE = regexp.MustCompile(`^[0-9a-f]{40}$`)

// The owner and repository patterns are runref.go's ownerRE and repoRE.
var (
	workflowPathRE = regexp.MustCompile(`^\.github/workflows/[A-Za-z0-9._-]{1,100}\.ya?ml$`)
	pathSegmentRE  = regexp.MustCompile(`^[A-Za-z0-9._@+-]{1,100}$`)
)

// ValidSourcePath reports whether p may be requested for role
// (contracts/source-context-v0.md section 1): a workflow path in the input
// contracts' pattern, or a manifest or lockfile path of 1 to 8 segments, at
// most 256 bytes, ending in package.json or package-lock.json.
func ValidSourcePath(role, p string) bool {
	if role == "workflow" {
		return workflowPathRE.MatchString(p)
	}
	last := map[string]string{"manifest": "package.json", "lockfile": "package-lock.json"}[role]
	if last == "" || len(p) > 256 {
		return false
	}
	segs := strings.Split(p, "/")
	if len(segs) > 8 || segs[len(segs)-1] != last {
		return false
	}
	for _, s := range segs {
		if !pathSegmentRE.MatchString(s) || s == "." || s == ".." || s == ".git" {
			return false
		}
	}
	return true
}

// ValidSourceSpec reports whether spec is a plan section 2 allows: an owner
// and repository name that keep the route fixed, a repository ID, the failed
// side then the baseline, each a commit SHA with the workflow, manifest and
// lockfile in that order, the workflow path given, and the manifest and
// lockfile paths each either absent on both sides or the same allowed path.
func ValidSourceSpec(spec SourceSpec) bool {
	if !ownerRE.MatchString(spec.Owner) || !repoRE.MatchString(spec.Repo) || spec.Repo == "." || spec.Repo == ".." ||
		spec.RepoID < 1 || len(spec.Sides) != 2 || spec.Sides[0].Name != "failed" || spec.Sides[1].Name != "baseline" {
		return false
	}
	for _, s := range spec.Sides {
		if !hexSHARE.MatchString(s.Commit) || len(s.Files) != 3 {
			return false
		}
		for i, role := range []string{"workflow", "manifest", "lockfile"} {
			f := s.Files[i]
			if f.Role != role || (f.Path == "" && role == "workflow") || (f.Path != "" && !ValidSourcePath(role, f.Path)) {
				return false
			}
		}
	}
	for i := 1; i < 3; i++ {
		if spec.Sides[0].Files[i].Path != spec.Sides[1].Files[i].Path {
			return false
		}
	}
	return true
}

type sourceFetcher struct {
	c     *collector
	spec  SourceSpec
	out   *SourceFetch
	base  string
	trees map[string]*treeDoc
	blobs map[string][]byte
	// commits maps a requested commit to its root tree, or "" when the
	// revision is unavailable.
	commits map[string]string
}

type treeDoc struct {
	SHA       string      `json:"sha"`
	Truncated *bool       `json:"truncated"`
	Tree      []treeEntry `json:"tree"`
}

type treeEntry struct {
	Path string `json:"path"`
	Mode string `json:"mode"`
	Type string `json:"type"`
	SHA  string `json:"sha"`
	Size *int64 `json:"size"`
}

type commitDoc struct {
	SHA  string `json:"sha"`
	Tree struct {
		SHA string `json:"sha"`
	} `json:"tree"`
}

type blobDoc struct {
	SHA      string `json:"sha"`
	Size     *int64 `json:"size"`
	Encoding string `json:"encoding"`
	Content  string `json:"content"`
}

func fetchSources(ctx context.Context, spec SourceSpec, lim Limits, rt http.RoundTripper) *SourceFetch {
	out := &SourceFetch{Requests: []*Request{}}
	for _, s := range spec.Sides {
		side := SourceSideResult{Name: s.Name, Commit: s.Commit, Revision: "not_fetched", Files: []SourceFile{}}
		for _, f := range s.Files {
			sf := SourceFile{Role: f.Role, Path: f.Path, Status: "not_fetched"}
			if f.Path == "" {
				sf.Status = "not_requested"
			}
			side.Files = append(side.Files, sf)
		}
		out.Sides = append(out.Sides, side)
	}
	if err := lim.check(); err != nil {
		out.Stop = &Stop{Stage: "limits", Code: "internal_error", Detail: "every limit must be positive"}
		return out
	}
	// A caller-made plan is checked here, before any request, whoever made it.
	if !ValidSourceSpec(spec) {
		out.Stop = &Stop{Stage: "input", Code: "invalid_spec",
			Detail: "the request plan is not one repository, a failed and a baseline commit, and the allowed paths; nothing was requested"}
		return out
	}
	// Go's HTTP/2 debug logging would print response bytes, and so pieces of
	// the files, through package log; nothing is requested while it is on.
	if http2DebugLogging() {
		out.Stop = &Stop{Stage: "input", Code: "unsafe_environment",
			Detail: "GODEBUG enables HTTP/2 debug logging, which can print response bytes; nothing was requested"}
		return out
	}
	ctx, cancel := context.WithTimeoutCause(ctx, lim.Deadline, errDeadline)
	defer cancel()
	f := &sourceFetcher{
		c: newCollector(ctx, lim, rt), spec: spec, out: out,
		base:  fmt.Sprintf("/repos/%s/%s", spec.Owner, spec.Repo),
		trees: map[string]*treeDoc{}, blobs: map[string][]byte{}, commits: map[string]string{},
	}
	if s := f.run(); s != nil {
		out.Stop = s
	}
	out.Requests = f.c.reqs
	return out
}

func (f *sourceFetcher) fatal(stage, code, detail string) *Stop {
	f.out.Fatal = true
	return &Stop{Stage: stage, Code: code, Detail: detail}
}

// need is the most requests the supplement can make after GET /rate_limit:
// the repository, each distinct commit, and per side its root tree, each
// distinct directory on its paths, and each file.
func (f *sourceFetcher) need() int64 {
	n := int64(1)
	commits := map[string]bool{}
	for _, s := range f.spec.Sides {
		if !commits[s.Commit] {
			commits[s.Commit] = true
			n++
		}
		dirs := map[string]bool{"": true}
		for _, file := range s.Files {
			if file.Path == "" {
				continue
			}
			segs := strings.Split(file.Path, "/")
			for i := 1; i < len(segs); i++ {
				dirs[strings.Join(segs[:i], "/")] = true
			}
			n++ // the blob
		}
		n += int64(len(dirs))
	}
	if max := int64(f.c.lim.MaxRequests - 1); n > max {
		n = max
	}
	return n
}

func (f *sourceFetcher) run() *Stop {
	// 1. The core allowance, which GET /rate_limit does not use up.
	var rl rateLimitDoc
	if s := f.c.getJSON("allowance", "/rate_limit", nil, &rl); s != nil {
		return s
	}
	core := rl.Resources.Core
	if core == nil {
		return &Stop{Stage: "allowance", Code: "invalid_response", Detail: "resources.core is missing"}
	}
	need := f.need()
	f.out.Allowance = &Allowance{Limit: core.Limit, Remaining: core.Remaining, Used: core.Used, ResetAt: epochText(core.Reset), Needed: need}
	if core.Remaining < need {
		return &Stop{Stage: "allowance", Code: "rate_limit_low", RateLimitResetAt: epochText(core.Reset),
			Detail: fmt.Sprintf("%d core requests remain and this supplement may need %d; nothing else was requested", core.Remaining, need)}
	}

	// 2. The repository: the pinned ID, and public.
	var repo repoDoc
	if s := f.c.getJSON("repository", f.base, nil, &repo); s != nil {
		if s.Code == "unexpected_redirect" {
			f.out.Fatal = true
		}
		return s
	}
	if repo.ID != f.spec.RepoID {
		return f.fatal("repository", "repository_mismatch", "the repository's id is not the inputs' repository id")
	}
	if repo.Private == nil || *repo.Private {
		return f.fatal("repository", "repository_private", "the repository is not stated to be public")
	}
	f.out.RepositoryChecked = true

	// 3 and 4. Each side's commit, then its files in role order.
	for i := range f.out.Sides {
		side := &f.out.Sides[i]
		tree, s := f.commit(side.Commit)
		if s != nil {
			return s
		}
		if tree == "" {
			side.Revision = "unavailable"
			for j := range side.Files {
				if side.Files[j].Status == "not_fetched" {
					side.Files[j].Status = "revision_unavailable"
				}
			}
			continue
		}
		side.Revision, side.Tree = "resolved", tree
		for j := range side.Files {
			if side.Files[j].Status == "not_requested" {
				continue
			}
			if s := f.file(tree, &side.Files[j]); s != nil {
				return s
			}
		}
	}
	return nil
}

// commit returns the root tree of the requested commit, or "" when the
// revision is unavailable (404, 409 or 422).
func (f *sourceFetcher) commit(sha string) (string, *Stop) {
	if tree, ok := f.commits[sha]; ok {
		return tree, nil
	}
	var doc commitDoc
	if s := f.c.getJSON("commit", f.base+"/git/commits/"+sha, nil, &doc); s != nil {
		switch {
		case s.Code == "unexpected_redirect":
			f.out.Fatal = true
			return "", s
		case s.Code == "http_error" && (s.HTTPStatus == 404 || s.HTTPStatus == 409 || s.HTTPStatus == 422):
			f.commits[sha] = ""
			return "", nil
		}
		return "", s
	}
	if doc.SHA != sha {
		return "", f.fatal("commit", "revision_mismatch", "the commit response names another commit")
	}
	if !hexSHARE.MatchString(doc.Tree.SHA) {
		return "", &Stop{Stage: "commit", Code: "invalid_response", Detail: "the commit's tree is not a SHA"}
	}
	f.commits[sha] = doc.Tree.SHA
	return doc.Tree.SHA, nil
}

// file walks one path from the root tree and fetches its blob.
func (f *sourceFetcher) file(root string, sf *SourceFile) *Stop {
	segs := strings.Split(sf.Path, "/")
	dir := root
	for i, seg := range segs {
		at := i + 1
		t, s := f.tree(dir)
		if s != nil {
			return s
		}
		var e *treeEntry
		for k := range t.Tree {
			if t.Tree[k].Path == seg {
				e = &t.Tree[k]
				break
			}
		}
		last := at == len(segs)
		switch {
		case *t.Truncated:
			// A truncated listing was not checked against its ID, so an
			// entry in it is not used, even when it is listed.
			sf.Status, sf.At = "tree_truncated", at
			return nil
		case e == nil:
			sf.Status, sf.At = "missing", at
			return nil
		case e.Mode == "120000":
			sf.Status, sf.Reason, sf.At = "not_regular", "symlink", at
			return nil
		case e.Mode == "160000":
			sf.Status, sf.Reason, sf.At = "not_regular", "submodule", at
			return nil
		case e.Mode == "040000" && !last:
			dir = e.SHA
			continue
		case e.Mode == "040000":
			sf.Status, sf.Reason, sf.At = "not_regular", "directory", at
			return nil
		case (e.Mode == "100644" || e.Mode == "100755") && !last:
			sf.Status, sf.At = "missing", at // a file where a directory was needed
			return nil
		case e.Mode == "100644" || e.Mode == "100755":
			return f.blobFile(e, sf)
		default:
			sf.Status, sf.Reason, sf.At = "not_regular", "other", at
			return nil
		}
	}
	return nil // unreachable: a path has at least one segment
}

func (f *sourceFetcher) blobFile(e *treeEntry, sf *SourceFile) *Stop {
	sf.Mode, sf.BlobSHA, sf.Size = e.Mode, e.SHA, *e.Size
	if *e.Size > MaxSourceFileBytes {
		sf.Status, sf.Mode = "too_large", ""
		return nil
	}
	if b, ok := f.blobs[e.SHA]; ok {
		sf.Status, sf.Bytes = "fetched", b
		return nil
	}
	var doc blobDoc
	if s := f.c.getJSON("blob", f.base+"/git/blobs/"+e.SHA, nil, &doc); s != nil {
		if s.Code == "unexpected_redirect" {
			f.out.Fatal = true
		}
		return s
	}
	if doc.SHA != e.SHA {
		return f.fatal("blob", "object_mismatch", "the blob response names another blob")
	}
	if doc.Encoding != "base64" {
		sf.Status = "unsupported_encoding"
		sf.Mode, sf.Size = "", 0
		return nil
	}
	data, err := base64.StdEncoding.DecodeString(strings.NewReplacer("\n", "", "\r", "").Replace(doc.Content))
	if err != nil {
		return f.fatal("blob", "object_mismatch", "the blob content is not base64")
	}
	if int64(len(data)) != *e.Size || (doc.Size != nil && *doc.Size != *e.Size) {
		return f.fatal("blob", "object_mismatch", "the blob's size is not the tree entry's size")
	}
	if gitObjectID("blob", data) != e.SHA {
		return f.fatal("blob", "object_mismatch", "the blob's bytes do not hash to its ID")
	}
	f.blobs[e.SHA] = data
	sf.Status, sf.Bytes = "fetched", data
	return nil
}

// tree returns one checked directory listing.
func (f *sourceFetcher) tree(sha string) (*treeDoc, *Stop) {
	if t, ok := f.trees[sha]; ok {
		return t, nil
	}
	var doc treeDoc
	if s := f.c.getJSON("tree", f.base+"/git/trees/"+sha, nil, &doc); s != nil {
		if s.Code == "unexpected_redirect" {
			f.out.Fatal = true
		}
		return nil, s
	}
	if doc.SHA != sha {
		return nil, f.fatal("tree", "object_mismatch", "the tree response names another tree")
	}
	if doc.Truncated == nil {
		return nil, &Stop{Stage: "tree", Code: "invalid_response", Detail: "the tree has no truncated flag"}
	}
	for _, e := range doc.Tree {
		if !validEntry(e) {
			return nil, &Stop{Stage: "tree", Code: "invalid_response", Detail: "a tree entry is not a valid entry"}
		}
	}
	if !*doc.Truncated {
		id, ok := treeObjectID(doc.Tree)
		if !ok || id != sha {
			return nil, f.fatal("tree", "object_mismatch", "the tree's entries do not hash to its ID")
		}
	}
	f.trees[sha] = &doc
	return &doc, nil
}

func validEntry(e treeEntry) bool {
	if e.Path == "" || strings.ContainsAny(e.Path, "/\x00") || !hexSHARE.MatchString(e.SHA) {
		return false
	}
	switch e.Mode {
	case "100644", "100755", "120000":
		return e.Type == "blob" && e.Size != nil && *e.Size >= 0
	case "040000":
		return e.Type == "tree"
	case "160000":
		return e.Type == "commit"
	}
	return len(e.Mode) == 6 && strings.Trim(e.Mode, "01234567") == "" // another mode: reported as other
}

// gitObjectID is the SHA-1 Git object ID of data as an object of kind.
func gitObjectID(kind string, data []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "%s %d\x00", kind, len(data))
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

// treeObjectID serializes entries as a Git tree object, in Git's order (a
// tree's name compares as if it ended in "/"), and returns its ID.
func treeObjectID(entries []treeEntry) (string, bool) {
	sorted := append([]treeEntry(nil), entries...)
	key := func(e treeEntry) string {
		if e.Mode == "040000" {
			return e.Path + "/"
		}
		return e.Path
	}
	sort.SliceStable(sorted, func(i, j int) bool { return key(sorted[i]) < key(sorted[j]) })
	var buf bytes.Buffer
	for _, e := range sorted {
		raw, err := hex.DecodeString(e.SHA)
		if err != nil {
			return "", false
		}
		buf.WriteString(strings.TrimLeft(e.Mode, "0"))
		buf.WriteByte(' ')
		buf.WriteString(e.Path)
		buf.WriteByte(0)
		buf.Write(raw)
	}
	return gitObjectID("tree", buf.Bytes()), true
}
