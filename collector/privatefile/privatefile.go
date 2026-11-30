// Package privatefile writes a file that holds copied evidence text: only
// under a directory named imports, after symbolic links are resolved, never
// over an existing file, with mode 0600, through a temporary file that is
// synced and then hard-linked into place. It does not consult git. Every
// message it prints is fixed text: no file name, which would hold the name
// the user chose.
package privatefile

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// Writer prints its messages to Stderr, after the Command name.
type Writer struct {
	Command string
	Stderr  io.Writer
}

// Target checks out before anything else is done: absent, in an existing
// directory under a directory named imports after symbolic links are
// resolved, where a file of that name can be created and hard-linked (a
// probe file and a link to it are created and removed). It returns out in
// the resolved directory, which is where Write writes.
func (w Writer) Target(out string) (string, error) {
	abs, err := filepath.Abs(out)
	if err != nil {
		return "", errors.New("the output path cannot be resolved")
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(abs))
	if err != nil {
		return "", errors.New("the output directory does not exist")
	}
	abs = filepath.Join(dir, filepath.Base(abs))
	under := false
	for d := dir; ; d = filepath.Dir(d) {
		if filepath.Base(d) == "imports" {
			under = true
			break
		}
		if filepath.Dir(d) == d {
			break
		}
	}
	if !under {
		return "", errors.New("the output file must lie under a directory named imports")
	}
	if _, err := os.Lstat(abs); !errors.Is(err, os.ErrNotExist) {
		return "", errors.New("the output file already exists or cannot be checked")
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return "", errors.New("the output directory does not exist")
	}
	// The probe's name is longer than the temporary file's, so a name that
	// fits here fits when the file is written.
	probe, err := os.CreateTemp(dir, "."+filepath.Base(abs)+".probe-*")
	if err != nil {
		return "", errors.New("the output directory does not allow a file to be created there with this name")
	}
	name := probe.Name()
	probe.Close()
	defer w.removeOrReport(name)
	if err := os.Link(name, name+"-link"); err != nil {
		return "", errors.New("the output directory does not allow a hard link")
	}
	w.removeOrReport(name + "-link")
	return abs, nil
}

// removeFile removes a file; tests replace it.
var removeFile = os.Remove

// removeOrReport removes a file this package created, and says on stderr,
// in fixed text, when that fails. The file's name is not printed: it holds
// the output name the user chose.
func (w Writer) removeOrReport(name string) {
	if err := removeFile(name); err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintln(w.Stderr, w.Command+": a temporary or probe file this command created could not be removed from the output directory; its name starts with a dot and the output file's name")
	}
}

// Write writes raw to a temporary file with mode 0600 in target's directory,
// syncs it, and links it to target, which must not exist. A failure leaves
// nothing at target.
func (w Writer) Write(target string, raw []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(target), "."+filepath.Base(target)+".tmp-*")
	if err != nil {
		return errors.New("the temporary file could not be created; nothing was written")
	}
	name := tmp.Name()
	defer w.removeOrReport(name) // it holds the file's content
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return errors.New("the temporary file's mode could not be set; nothing was written")
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return errors.New("the file could not be written; nothing was written")
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return errors.New("the file could not be synced; nothing was written")
	}
	if err := tmp.Close(); err != nil {
		return errors.New("the file could not be closed; nothing was written")
	}
	if err := os.Link(name, target); err != nil {
		return errors.New("the output file appeared or could not be linked; nothing was written")
	}
	return nil
}
