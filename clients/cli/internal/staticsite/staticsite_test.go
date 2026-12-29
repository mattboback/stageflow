package staticsite

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mattboback/stageflow/clients/cli/internal/testsupport"
)

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	testsupport.RequireNoErr(t, os.MkdirAll(filepath.Dir(path), 0o750))
	testsupport.RequireNoErr(t, os.WriteFile(path, []byte(content), 0o600))
}

func zipEntryNames(t *testing.T, zipPath string) []string {
	t.Helper()

	reader, err := zip.OpenReader(zipPath)
	testsupport.RequireNoErr(t, err)

	defer func() { _ = reader.Close() }()

	names := make([]string, 0, len(reader.File))
	for _, f := range reader.File {
		names = append(names, f.Name)
	}

	return names
}

func TestPackageDirectory(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "index.html"), "<html></html>")
	writeFile(t, filepath.Join(dir, "assets", "app.css"), "body{}")
	writeFile(t, filepath.Join(dir, ".git", "HEAD"), "ref: refs/heads/main")
	writeFile(t, filepath.Join(dir, "node_modules", "pkg", "x.js"), "junk")

	target, err := Package(dir)
	testsupport.RequireNoErr(t, err)

	defer target.Cleanup()

	testsupport.RequireEqual(t, target.HasRootIndex, true, "HasRootIndex")

	names := zipEntryNames(t, target.ZipPath)
	testsupport.RequireDeepEqual(t, names, []string{"assets/app.css", "index.html"}, "zip entries")
}

func TestPackageDirectoryWithoutIndex(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "about.html"), "<html></html>")

	target, err := Package(dir)
	testsupport.RequireNoErr(t, err)

	defer target.Cleanup()

	testsupport.RequireEqual(t, target.HasRootIndex, false, "HasRootIndex")
}

func TestPackageEmptyDirectoryFails(t *testing.T) {
	_, err := Package(t.TempDir())
	if err == nil {
		t.Fatal("expected error for empty directory")
	}
}

func TestPackageExistingZip(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "index.html"), "<html></html>")

	built, err := Package(dir)
	testsupport.RequireNoErr(t, err)

	defer built.Cleanup()

	stable := filepath.Join(t.TempDir(), "site.zip")
	data, err := os.ReadFile(built.ZipPath)
	testsupport.RequireNoErr(t, err)
	testsupport.RequireNoErr(t, os.WriteFile(stable, data, 0o600))

	target, err := Package(stable)
	testsupport.RequireNoErr(t, err)

	defer target.Cleanup()

	testsupport.RequireEqual(t, target.ZipPath, stable, "existing zip used as-is")
	testsupport.RequireEqual(t, target.HasRootIndex, true, "HasRootIndex")
}

func TestIsPathTarget(t *testing.T) {
	dir := t.TempDir()
	zipPath := filepath.Join(dir, "site.zip")
	writeFile(t, zipPath, "not really a zip")

	cases := []struct {
		arg  string
		want bool
	}{
		{dir, true},
		{zipPath, true},
		{"https://example.com", false},
		{"example.com", false},
		{filepath.Join(dir, "missing"), false},
	}

	for _, tc := range cases {
		testsupport.RequireEqual(t, IsPathTarget(tc.arg), tc.want, tc.arg)
	}
}

func TestWriteDirArchiveEnforcesByteLimitFast(t *testing.T) {
	dir := t.TempDir()

	// Generate deterministic incompressible bytes so deflate output exceeds the test cap.
	payload := make([]byte, 8192)
	state := uint64(0x9e3779b97f4a7c15)

	for i := range payload {
		state ^= state << 13
		state ^= state >> 7
		state ^= state << 17
		payload[i] = byte(state)
	}

	testsupport.RequireNoErr(t, os.WriteFile(filepath.Join(dir, "index.html"), payload, 0o600))

	const maxBytes int64 = 512

	var out bytes.Buffer

	_, err := writeDirArchive(&out, dir, maxBytes)
	if err == nil {
		t.Fatal("expected writeDirArchive to fail when compressed output exceeds cap")
	}

	if !strings.Contains(err.Error(), "up to 512 bytes") {
		t.Fatalf("unexpected error: %v", err)
	}

	if int64(out.Len()) > maxBytes {
		t.Fatalf("wrote %d bytes past cap %d", out.Len(), maxBytes)
	}

	if _, pkgErr := packageDirectoryWithLimit(dir, maxBytes); pkgErr == nil ||
		!strings.Contains(pkgErr.Error(), "up to 512 bytes") {
		t.Fatalf("packageDirectoryWithLimit error = %v, want size limit error", pkgErr)
	}
}
