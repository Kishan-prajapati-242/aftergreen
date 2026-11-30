package github

import (
	"context"
	"encoding/base64"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// Offline tests of the source requests (contracts/source-context-v0.md
// section 2). The repository, commits and files are invented. Object IDs are
// computed here, by functions pinned to IDs that git itself computed.

const (
	sOwner        = "source-test"
	sRepo         = "fixture"
	sRepoID       = int64(4242)
	sFailedCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	sBaseCommit   = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	wfPath        = ".github/workflows/ci.yml"
	sBase         = api + "/repos/" + sOwner + "/" + sRepo
)

func size(n int64) *int64 { return &n }

// The IDs below were computed with git hash-object and git mktree --missing
// for the same entries.
func TestGitObjectIDs(t *testing.T) {
	hi := gitObjectID("blob", []byte("hi\n"))
	if hi != "45b983be36b73c0788dc9cbcb76cbb80fc7bb057" || gitObjectID("blob", []byte("x")) != "c1b0730e0133447badcfd47fd144e254807b06e1" {
		t.Fatalf("blob IDs %s", hi)
	}
	sub, _ := treeObjectID([]treeEntry{{Path: "b", Mode: "100644", Type: "blob", SHA: "c1b0730e0133447badcfd47fd144e254807b06e1", Size: size(1)}})
	// Listed out of order: the ID uses Git's order, in which the tree "d"
	// sorts as "d/", after "d.txt".
	root, _ := treeObjectID([]treeEntry{
		{Path: "mod", Mode: "160000", Type: "commit", SHA: "1234567890abcdef1234567890abcdef12345678"},
		{Path: "d", Mode: "040000", Type: "tree", SHA: sub},
		{Path: "link", Mode: "120000", Type: "blob", SHA: "8d14cbf983b3fad683171c9418998d9f68340823", Size: size(5)},
		{Path: "d.txt", Mode: "100755", Type: "blob", SHA: hi, Size: size(3)},
		{Path: "a.txt", Mode: "100644", Type: "blob", SHA: hi, Size: size(3)},
	})
	empty, _ := treeObjectID(nil)
	if sub != "da981995a0f17908b3f6795c1e0c28a7e96b8a11" || root != "abad233fb21ead77944897a6c954cc1997de3731" || empty != "4b825dc642cb6eb9a060e54bf8d69288fbee4904" {
		t.Errorf("tree IDs %s %s %s", sub, root, empty)
	}
}

type fakeFile struct {
	mode string // 100644 when empty
	data []byte
	sub  string // a submodule's commit
}

type fakeRepo struct {
	trees map[string][]treeEntry
	blobs map[string][]byte
}

func newFakeRepo() *fakeRepo {
	return &fakeRepo{trees: map[string][]treeEntry{}, blobs: map[string][]byte{}}
}

// tree stores the tree of files, by paths relative to it, and returns its ID.
func (r *fakeRepo) tree(files map[string]fakeFile) string {
	var entries []treeEntry
	dirs := map[string]map[string]fakeFile{}
	for p, f := range files {
		if d, rest, ok := strings.Cut(p, "/"); ok {
			if dirs[d] == nil {
				dirs[d] = map[string]fakeFile{}
			}
			dirs[d][rest] = f
			continue
		}
		mode := f.mode
		if mode == "" {
			mode = "100644"
		}
		if mode == "160000" {
			entries = append(entries, treeEntry{Path: p, Mode: mode, Type: "commit", SHA: f.sub})
			continue
		}
		id := gitObjectID("blob", f.data)
		r.blobs[id] = f.data
		entries = append(entries, treeEntry{Path: p, Mode: mode, Type: "blob", SHA: id, Size: size(int64(len(f.data)))})
	}
	for d, sub := range dirs {
		entries = append(entries, treeEntry{Path: d, Mode: "040000", Type: "tree", SHA: r.tree(sub)})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	id, _ := treeObjectID(entries)
	r.trees[id] = entries
	return id
}

func treeBody(id string, entries []treeEntry, truncated bool) map[string]any {
	list := []map[string]any{}
	for _, e := range entries {
		x := map[string]any{"path": e.Path, "mode": e.Mode, "type": e.Type, "sha": e.SHA, "url": "https://api.github.com/x"}
		if e.Size != nil {
			x["size"] = *e.Size
		}
		list = append(list, x)
	}
	return map[string]any{"sha": id, "url": "https://api.github.com/x", "tree": list, "truncated": truncated}
}

// blobBody encodes data as the API does: base64, with a line break every 60
// characters.
func blobBody(id string, data []byte) map[string]any {
	enc := base64.StdEncoding.EncodeToString(data)
	var b strings.Builder
	for len(enc) > 60 {
		b.WriteString(enc[:60] + "\n")
		enc = enc[60:]
	}
	b.WriteString(enc + "\n")
	return map[string]any{"sha": id, "node_id": "B_x", "size": len(data), "url": "https://api.github.com/x", "content": b.String(), "encoding": "base64"}
}

// serve answers for the repository, the commits, and every tree and blob.
func (r *fakeRepo) serve(m *mockGH, commits map[string]string) {
	m.handle(api+"/rate_limit", jsonReply(50, 200, rateLimitBody(50)))
	m.handle(sBase, jsonReply(50, 200, map[string]any{"id": sRepoID, "full_name": sOwner + "/" + sRepo, "private": false}))
	for c, tree := range commits {
		m.handle(sBase+"/git/commits/"+c, jsonReply(50, 200, map[string]any{"sha": c, "tree": map[string]any{"sha": tree}, "parents": []any{}}))
	}
	for id, entries := range r.trees {
		m.handle(sBase+"/git/trees/"+id, jsonReply(50, 200, treeBody(id, entries, false)))
	}
	for id, data := range r.blobs {
		m.handle(sBase+"/git/blobs/"+id, jsonReply(50, 200, blobBody(id, data)))
	}
}

func sourceSpec(failed, baseline, manifest, lockfile string) SourceSpec {
	files := []SourceFileSpec{{"workflow", wfPath}, {"manifest", manifest}, {"lockfile", lockfile}}
	return SourceSpec{Owner: sOwner, Repo: sRepo, RepoID: sRepoID, Sides: []SourceSideSpec{
		{Name: "failed", Commit: failed, Files: files}, {Name: "baseline", Commit: baseline, Files: files}}}
}

func (m *mockGH) sources(spec SourceSpec, lim Limits) *SourceFetch {
	return fetchSources(context.Background(), spec, lim, m.transport())
}

var (
	sWorkflow = []byte("jobs:\n  test:\n    steps:\n      - run: npm ci\n")
	sLock     = []byte(`{"lockfileVersion": 3, "packages": {}}` + "\n")
)

// standardRepo has two commits that share the workflow and the lockfile.
func standardRepo() (*fakeRepo, map[string]string) {
	r := newFakeRepo()
	failed := r.tree(map[string]fakeFile{wfPath: {data: sWorkflow}, "README.md": {data: []byte("readme\n")},
		"package.json": {data: []byte(`{"dependencies": {"a": "2.0.0"}}` + "\n")}, "package-lock.json": {data: sLock}})
	base := r.tree(map[string]fakeFile{wfPath: {data: sWorkflow},
		"package.json": {data: []byte(`{"dependencies": {"a": "1.0.0"}}` + "\n")}, "package-lock.json": {data: sLock}})
	return r, map[string]string{sFailedCommit: failed, sBaseCommit: base}
}

func TestSourcesFetchesAndChecks(t *testing.T) {
	m := newMock(t)
	r, commits := standardRepo()
	r.serve(m, commits)
	f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), DefaultLimits())
	if f.Stop != nil || f.Fatal || !f.RepositoryChecked || f.Allowance == nil || f.Allowance.Needed != 15 {
		t.Fatalf("stop %+v, fatal %v, checked %v, allowance %+v", f.Stop, f.Fatal, f.RepositoryChecked, f.Allowance)
	}
	for i, side := range f.Sides {
		if side.Revision != "resolved" || side.Tree != commits[side.Commit] {
			t.Errorf("side %d: %+v", i, side)
		}
		for _, sf := range side.Files {
			if sf.Status != "fetched" || sf.Mode != "100644" || sf.BlobSHA != gitObjectID("blob", sf.Bytes) || sf.Size != int64(len(sf.Bytes)) {
				t.Errorf("%s %s: %+v", side.Name, sf.Role, sf)
			}
		}
	}
	if string(f.Sides[0].Files[1].Bytes) == string(f.Sides[1].Files[1].Bytes) || string(f.Sides[0].Files[0].Bytes) != string(sWorkflow) {
		t.Error("the bytes are not each side's")
	}
	// The shared trees and blobs are requested once: 2, then 7 for the
	// failed side, then 3 for the baseline.
	seen := map[string]bool{}
	for _, h := range m.hits {
		if seen[h.key] {
			t.Errorf("requested twice: %s", h.key)
		}
		seen[h.key] = true
		if !strings.HasPrefix(h.key, api+"/") || h.header.Get("Authorization") != "" || h.header.Get("Cookie") != "" ||
			h.header.Get("Accept") != "application/vnd.github+json" || h.header.Get("X-GitHub-Api-Version") != APIVersion {
			t.Errorf("request %s: headers %v", h.key, h.header)
		}
	}
	if len(m.hits) != 12 || len(f.Requests) != 12 {
		t.Errorf("%d requests, %d recorded; want 12", len(m.hits), len(f.Requests))
	}
}

// setRoute replaces one route's answer.
func setRoute(m *mockGH, key string, h http.HandlerFunc) { m.handle(key, h) }

func TestSourcesFileOutcomes(t *testing.T) {
	big := []byte(strings.Repeat("a", MaxSourceFileBytes+1))
	limit := []byte(strings.Repeat("a", MaxSourceFileBytes))
	for _, tc := range []struct {
		name     string
		files    map[string]fakeFile
		manifest string
		tweak    func(m *mockGH, r *fakeRepo, root string)
		want     SourceFile
		noBlob   bool   // the manifest's blob must not be requested
		workflow string // the workflow's status when not fetched
	}{
		{name: "a symbolic link", files: map[string]fakeFile{"package.json": {mode: "120000", data: []byte("other.json")}},
			manifest: "package.json", want: SourceFile{Status: "not_regular", Reason: "symlink", At: 1}, noBlob: true},
		{name: "a link on the way", files: map[string]fakeFile{"web": {mode: "120000", data: []byte("app")}},
			manifest: "web/package.json", want: SourceFile{Status: "not_regular", Reason: "symlink", At: 1}},
		{name: "a submodule on the way", files: map[string]fakeFile{"vendor": {mode: "160000", sub: strings.Repeat("c", 40)}},
			manifest: "vendor/package.json", want: SourceFile{Status: "not_regular", Reason: "submodule", At: 1}},
		{name: "a directory", files: map[string]fakeFile{"package.json/x": {data: []byte("x")}},
			manifest: "package.json", want: SourceFile{Status: "not_regular", Reason: "directory", At: 1}},
		{name: "missing", files: map[string]fakeFile{}, manifest: "package.json", want: SourceFile{Status: "missing", At: 1}},
		{name: "a missing directory", files: map[string]fakeFile{}, manifest: "web/package.json", want: SourceFile{Status: "missing", At: 1}},
		{name: "a file on the way", files: map[string]fakeFile{"web": {data: []byte("x")}}, manifest: "web/package.json", want: SourceFile{Status: "missing", At: 1}},
		{name: "missing deeper", files: map[string]fakeFile{"web/other": {data: []byte("x")}}, manifest: "web/package.json", want: SourceFile{Status: "missing", At: 2}},
		{name: "too large", files: map[string]fakeFile{"package.json": {data: big}}, manifest: "package.json",
			want: SourceFile{Status: "too_large", BlobSHA: gitObjectID("blob", big), Size: int64(len(big))}, noBlob: true},
		{name: "at the limit", files: map[string]fakeFile{"package.json": {data: limit}}, manifest: "package.json",
			want: SourceFile{Status: "fetched", Mode: "100644", BlobSHA: gitObjectID("blob", limit), Size: int64(len(limit))}},
		{name: "an executable file", files: map[string]fakeFile{"package.json": {mode: "100755", data: []byte("{}")}}, manifest: "package.json",
			want: SourceFile{Status: "fetched", Mode: "100755", BlobSHA: gitObjectID("blob", []byte("{}")), Size: 2}},
		{name: "another encoding", files: map[string]fakeFile{"package.json": {data: []byte("{}")}}, manifest: "package.json",
			tweak: func(m *mockGH, r *fakeRepo, root string) {
				id := gitObjectID("blob", []byte("{}"))
				b := blobBody(id, []byte("{}"))
				b["encoding"], b["content"] = "utf-8", "{}"
				setRoute(m, sBase+"/git/blobs/"+id, jsonReply(50, 200, b))
			}, want: SourceFile{Status: "unsupported_encoding", BlobSHA: gitObjectID("blob", []byte("{}"))}},
		{name: "a truncated listing", files: map[string]fakeFile{"package.json": {data: []byte("{}")}}, manifest: "package.json",
			tweak: func(m *mockGH, r *fakeRepo, root string) {
				var kept []treeEntry
				for _, e := range r.trees[root] {
					if e.Path != "package.json" {
						kept = append(kept, e)
					}
				}
				setRoute(m, sBase+"/git/trees/"+root, jsonReply(50, 200, treeBody(root, kept, true)))
			}, want: SourceFile{Status: "tree_truncated", At: 1}, noBlob: true, workflow: "tree_truncated"},
		// A truncated listing is not checked against its ID, so an entry in it
		// is not used even when it is listed.
		{name: "a truncated listing that shows the entry", files: map[string]fakeFile{"package.json": {data: []byte("{}")}}, manifest: "package.json",
			tweak: func(m *mockGH, r *fakeRepo, root string) {
				setRoute(m, sBase+"/git/trees/"+root, jsonReply(50, 200, treeBody(root, r.trees[root], true)))
			}, want: SourceFile{Status: "tree_truncated", At: 1}, noBlob: true, workflow: "tree_truncated"},
		{name: "another mode", files: map[string]fakeFile{"package.json": {mode: "100664", data: []byte("{}")}}, manifest: "package.json",
			want: SourceFile{Status: "not_regular", Reason: "other", At: 1}, noBlob: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := newMock(t)
			r := newFakeRepo()
			files := map[string]fakeFile{wfPath: {data: sWorkflow}}
			for p, f := range tc.files {
				files[p] = f
			}
			root := r.tree(files)
			r.serve(m, map[string]string{sFailedCommit: root})
			if tc.tweak != nil {
				tc.tweak(m, r, root)
			}
			f := m.sources(sourceSpec(sFailedCommit, sFailedCommit, tc.manifest, ""), DefaultLimits())
			if f.Stop != nil || f.Fatal {
				t.Fatalf("stop %+v", f.Stop)
			}
			for _, side := range f.Sides {
				got := side.Files[1]
				got.Bytes = nil
				want := tc.want
				want.Role, want.Path = "manifest", tc.manifest
				if !reflect.DeepEqual(got, want) {
					t.Errorf("%s: %+v; want %+v", side.Name, got, want)
				}
				wantWorkflow := tc.workflow
				if wantWorkflow == "" {
					wantWorkflow = "fetched"
				}
				if side.Files[0].Status != wantWorkflow || side.Files[2].Status != "not_requested" {
					t.Errorf("%s: workflow %s, lockfile %s", side.Name, side.Files[0].Status, side.Files[2].Status)
				}
			}
			if tc.noBlob {
				for _, h := range m.hits {
					if strings.Contains(h.key, "/git/blobs/") && !strings.HasSuffix(h.key, gitObjectID("blob", sWorkflow)) {
						t.Errorf("requested %s", h.key)
					}
				}
			}
		})
	}
}

// A response that is not the object it was requested by, or a repository or
// revision other than the inputs', stops everything, and nothing may be
// written.
func TestSourcesMismatchesAreFatal(t *testing.T) {
	for _, tc := range []struct {
		name, stage, code string
		tweak             func(m *mockGH, r *fakeRepo, commits map[string]string)
	}{
		{"another commit", "commit", "revision_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			setRoute(m, sBase+"/git/commits/"+sFailedCommit, jsonReply(50, 200, map[string]any{"sha": sBaseCommit, "tree": map[string]any{"sha": c[sBaseCommit]}}))
		}},
		{"a tree that does not hash to its ID", "tree", "object_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			root := c[sFailedCommit]
			entries := append([]treeEntry(nil), r.trees[root]...)
			entries[0].SHA = strings.Repeat("d", 40)
			setRoute(m, sBase+"/git/trees/"+root, jsonReply(50, 200, treeBody(root, entries, false)))
		}},
		{"a tree response naming another tree", "tree", "object_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			root := c[sFailedCommit]
			setRoute(m, sBase+"/git/trees/"+root, jsonReply(50, 200, treeBody(c[sBaseCommit], r.trees[root], false)))
		}},
		{"a blob that does not hash to its ID", "blob", "object_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			id := gitObjectID("blob", sWorkflow)
			setRoute(m, sBase+"/git/blobs/"+id, jsonReply(50, 200, blobBody(id, []byte(strings.Replace(string(sWorkflow), "ci", "it", 1)))))
		}},
		{"a blob of another size", "blob", "object_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			id := gitObjectID("blob", sWorkflow)
			b := blobBody(id, sWorkflow)
			b["size"] = len(sWorkflow) + 1
			setRoute(m, sBase+"/git/blobs/"+id, jsonReply(50, 200, b))
		}},
		{"a blob that is not base64", "blob", "object_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			id := gitObjectID("blob", sWorkflow)
			b := blobBody(id, sWorkflow)
			b["content"] = "!!!"
			setRoute(m, sBase+"/git/blobs/"+id, jsonReply(50, 200, b))
		}},
		{"another repository", "repository", "repository_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			setRoute(m, sBase, jsonReply(50, 200, map[string]any{"id": sRepoID + 1, "full_name": sOwner + "/" + sRepo, "private": false}))
		}},
		{"a private repository", "repository", "repository_private", func(m *mockGH, r *fakeRepo, c map[string]string) {
			setRoute(m, sBase, jsonReply(50, 200, map[string]any{"id": sRepoID, "full_name": sOwner + "/" + sRepo, "private": true}))
		}},
		{"a tree reply naming another tree, without its flag", "tree", "object_mismatch", func(m *mockGH, r *fakeRepo, c map[string]string) {
			root := c[sFailedCommit]
			b := treeBody(c[sBaseCommit], r.trees[root], false)
			delete(b, "truncated")
			setRoute(m, sBase+"/git/trees/"+root, jsonReply(50, 200, b))
		}},
		{"a redirected tree", "tree", "unexpected_redirect", func(m *mockGH, r *fakeRepo, c map[string]string) {
			setRoute(m, sBase+"/git/trees/"+c[sFailedCommit], func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", "https://api.github.com/elsewhere")
				w.WriteHeader(http.StatusFound)
			})
		}},
		{"a moved repository", "repository", "unexpected_redirect", func(m *mockGH, r *fakeRepo, c map[string]string) {
			setRoute(m, sBase, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", "https://api.github.com/repositories/4242")
				w.WriteHeader(http.StatusMovedPermanently)
			})
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := newMock(t)
			r, commits := standardRepo()
			r.serve(m, commits)
			tc.tweak(m, r, commits)
			f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), DefaultLimits())
			if !f.Fatal || f.Stop == nil || f.Stop.Stage != tc.stage || f.Stop.Code != tc.code {
				t.Fatalf("fatal %v, stop %+v; want %s at %s", f.Fatal, f.Stop, tc.code, tc.stage)
			}
			if last := m.hits[len(m.hits)-1].key; len(m.hits) != len(f.Requests) || !strings.Contains(last, map[string]string{
				"commit": "/git/commits/", "tree": "/git/trees/", "blob": "/git/blobs/", "repository": sOwner + "/" + sRepo}[tc.stage]) {
				t.Errorf("a request after the stop: %s", last)
			}
		})
	}
}

// With Go's HTTP/2 debug logging on, response bytes could reach stderr
// through package log, so nothing is requested.
func TestSourcesRefuseHTTP2DebugLogging(t *testing.T) {
	for _, v := range []string{"http2debug=1", "http2debug=2"} {
		t.Setenv("GODEBUG", v)
		m := newMock(t)
		f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), DefaultLimits())
		if f.Stop == nil || f.Stop.Code != "unsafe_environment" || f.Stop.Stage != "input" || f.RepositoryChecked || len(m.hits) != 0 {
			t.Errorf("%s: stop %+v, %d requests", v, f.Stop, len(m.hits))
		}
	}
}

func TestSourcesStops(t *testing.T) {
	t.Run("rate limited", func(t *testing.T) {
		m := newMock(t)
		r, commits := standardRepo()
		r.serve(m, commits)
		var github string
		for _, e := range r.trees[commits[sFailedCommit]] {
			if e.Path == ".github" {
				github = e.SHA
			}
		}
		setRoute(m, sBase+"/git/trees/"+github, jsonReply(0, http.StatusForbidden, map[string]any{"message": "API rate limit exceeded for 192.0.2.1."}))
		f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), DefaultLimits())
		if f.Fatal || !f.RepositoryChecked || f.Stop == nil || f.Stop.Code != "rate_limited" || f.Stop.Stage != "tree" {
			t.Fatalf("fatal %v, stop %+v", f.Fatal, f.Stop)
		}
		for _, side := range f.Sides {
			for _, sf := range side.Files {
				if sf.Status != "not_fetched" {
					t.Errorf("%s %s: %s", side.Name, sf.Role, sf.Status)
				}
			}
		}
		if f.Sides[1].Revision != "not_fetched" || len(m.hits) != 5 {
			t.Errorf("baseline %s, %d requests; want 5, the last one rate limited", f.Sides[1].Revision, len(m.hits))
		}
	})
	t.Run("too little allowance", func(t *testing.T) {
		m := newMock(t)
		r, commits := standardRepo()
		r.serve(m, commits)
		setRoute(m, api+"/rate_limit", jsonReply(14, 200, rateLimitBody(14)))
		f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), DefaultLimits())
		if f.Stop == nil || f.Stop.Code != "rate_limit_low" || f.RepositoryChecked || len(m.hits) != 1 {
			t.Errorf("stop %+v, %d requests", f.Stop, len(m.hits))
		}
	})
	t.Run("an unavailable revision", func(t *testing.T) {
		m := newMock(t)
		r, commits := standardRepo()
		r.serve(m, commits)
		setRoute(m, sBase+"/git/commits/"+sBaseCommit, jsonReply(50, http.StatusNotFound, map[string]any{"message": "Not Found"}))
		f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), DefaultLimits())
		if f.Stop != nil || f.Fatal || f.Sides[1].Revision != "unavailable" || f.Sides[1].Files[0].Status != "revision_unavailable" || f.Sides[0].Files[2].Status != "fetched" {
			t.Errorf("stop %+v, revision %s, files %s %s", f.Stop, f.Sides[1].Revision, f.Sides[1].Files[0].Status, f.Sides[0].Files[2].Status)
		}
	})
	t.Run("a commit answered 409", func(t *testing.T) {
		m := newMock(t)
		r, commits := standardRepo()
		r.serve(m, commits)
		setRoute(m, sBase+"/git/commits/"+sFailedCommit, jsonReply(50, http.StatusConflict, map[string]any{"message": "Git Repository is empty."}))
		f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "", ""), DefaultLimits())
		if f.Stop != nil || f.Sides[0].Revision != "unavailable" || f.Sides[0].Files[0].Status != "revision_unavailable" ||
			f.Sides[0].Files[1].Status != "not_requested" || f.Sides[1].Files[0].Status != "fetched" {
			t.Errorf("stop %+v, sides %s %s %s", f.Stop, f.Sides[0].Revision, f.Sides[0].Files[0].Status, f.Sides[1].Files[0].Status)
		}
	})
	t.Run("the request limit", func(t *testing.T) {
		m := newMock(t)
		r, commits := standardRepo()
		r.serve(m, commits)
		lim := DefaultLimits()
		lim.MaxRequests = 5
		f := m.sources(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json"), lim)
		if f.Stop == nil || f.Stop.Code != "request_limit" || f.Fatal || len(m.hits) != 5 {
			t.Errorf("stop %+v, %d requests", f.Stop, len(m.hits))
		}
	})
	t.Run("a response over the limit", func(t *testing.T) {
		m := newMock(t)
		r := newFakeRepo()
		root := r.tree(map[string]fakeFile{wfPath: {data: sWorkflow}, "package.json": {data: []byte(strings.Repeat("x", 2000))}})
		r.serve(m, map[string]string{sFailedCommit: root})
		lim := DefaultLimits()
		lim.MaxJSONBytes = 1500 // every response fits but the manifest's blob
		f := m.sources(sourceSpec(sFailedCommit, sFailedCommit, "package.json", ""), lim)
		if f.Stop == nil || f.Stop.Code != "response_too_large" || f.Stop.Stage != "blob" || f.Fatal {
			t.Errorf("stop %+v", f.Stop)
		}
	})
}

// A plan made by a caller other than package source is checked before any
// request: each of these is refused, and nothing is requested.
func TestSourcesRefuseInvalidSpecs(t *testing.T) {
	for name, mod := range map[string]func(*SourceSpec){
		"no owner":              func(s *SourceSpec) { s.Owner = "" },
		"an owner with a slash": func(s *SourceSpec) { s.Owner = "a/b" },
		"a repository named ..": func(s *SourceSpec) { s.Repo = ".." },
		"a repository named .":  func(s *SourceSpec) { s.Repo = "." },
		"a query in the name":   func(s *SourceSpec) { s.Repo = "x?y" },
		"no repository ID":      func(s *SourceSpec) { s.RepoID = 0 },
		"one side":              func(s *SourceSpec) { s.Sides = s.Sides[:1] },
		"sides swapped":         func(s *SourceSpec) { s.Sides[0], s.Sides[1] = s.Sides[1], s.Sides[0] },
		"a short commit":        func(s *SourceSpec) { s.Sides[0].Commit = "abc123" },
		"an upper-case commit":  func(s *SourceSpec) { s.Sides[1].Commit = strings.Repeat("B", 40) },
		"roles out of order": func(s *SourceSpec) {
			s.Sides[0].Files[1], s.Sides[0].Files[2] = s.Sides[0].Files[2], s.Sides[0].Files[1]
		},
		"no workflow path":     func(s *SourceSpec) { s.Sides[1].Files[0].Path = "" },
		"a workflow elsewhere": func(s *SourceSpec) { s.Sides[0].Files[0].Path = "ci.yml" },
		"a manifest outside": func(s *SourceSpec) {
			s.Sides[0].Files[1].Path, s.Sides[1].Files[1].Path = "../package.json", "../package.json"
		},
		"a .git segment": func(s *SourceSpec) {
			s.Sides[0].Files[1].Path, s.Sides[1].Files[1].Path = ".git/package.json", ".git/package.json"
		},
		"a . segment": func(s *SourceSpec) {
			s.Sides[0].Files[2].Path, s.Sides[1].Files[2].Path = "./package-lock.json", "./package-lock.json"
		},
		"another file":      func(s *SourceSpec) { s.Sides[0].Files[2].Path, s.Sides[1].Files[2].Path = ".env", ".env" },
		"paths that differ": func(s *SourceSpec) { s.Sides[1].Files[1].Path = "web/package.json" },
		"a fourth file": func(s *SourceSpec) {
			s.Sides[0].Files = append(s.Sides[0].Files, SourceFileSpec{"lockfile", "package-lock.json"})
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMock(t)
			spec := sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json")
			for i := range spec.Sides {
				spec.Sides[i].Files = append([]SourceFileSpec(nil), spec.Sides[i].Files...)
			}
			mod(&spec)
			f := m.sources(spec, DefaultLimits())
			if f.Stop == nil || f.Stop.Code != "invalid_spec" || f.Stop.Stage != "input" || f.RepositoryChecked || len(m.hits) != 0 {
				t.Errorf("stop %+v, %d requests", f.Stop, len(m.hits))
			}
		})
	}
	if !ValidSourceSpec(sourceSpec(sFailedCommit, sBaseCommit, "package.json", "package-lock.json")) || !ValidSourceSpec(sourceSpec(sFailedCommit, sBaseCommit, "", "")) {
		t.Error("a valid plan was refused")
	}
}
