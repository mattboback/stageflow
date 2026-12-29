package extractor

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExtractZIP_Valid(t *testing.T) {
	zipPath := createTestZIP(t, map[string]string{
		"index.html":       "<html><body>Index</body></html>",
		"pages/page1.html": "<html><body>Page 1</body></html>",
		"pages/page2.html": "<html><body>Page 2</body></html>",
	})

	destDir := t.TempDir()

	info, statErr := os.Stat(zipPath)
	if statErr != nil {
		t.Fatalf("Failed to stat ZIP: %v", statErr)
	}

	extractErr := extractZIPWithContext(
		context.Background(),
		zipPath,
		destDir,
		maxZipUncompressedSize,
		maxZipEntryUncompressedSize,
		info.Size(),
		maxZipExpansionRatio,
	)
	if extractErr != nil {
		t.Fatalf("Failed to extract ZIP: %v", extractErr)
	}

	files := []string{
		"index.html",
		"pages/page1.html",
		"pages/page2.html",
	}

	for _, file := range files {
		path := filepath.Join(destDir, file)
		if _, err := os.Stat(path); os.IsNotExist(err) {
			t.Errorf("Expected file %s to exist", file)
		}
	}

	content, err := os.ReadFile(filepath.Join(destDir, "index.html")) // #nosec G304 -- reading controlled temp path
	if err != nil {
		t.Fatalf("Failed to read extracted file: %v", err)
	}

	expected := "<html><body>Index</body></html>"
	if string(content) != expected {
		t.Errorf("Expected content %q, got %q", expected, string(content))
	}
}

func TestExtractZIP_PathTraversalBlocked(t *testing.T) {
	zipPath := createTestZIP(t, map[string]string{
		"../evil.html": "malicious",
	})

	root := t.TempDir()
	destDir := filepath.Join(root, "dest")

	info, statZipErr := os.Stat(zipPath)
	if statZipErr != nil {
		t.Fatalf("Failed to stat ZIP: %v", statZipErr)
	}

	err := extractZIPWithContext(
		context.Background(),
		zipPath,
		destDir,
		maxZipUncompressedSize,
		maxZipEntryUncompressedSize,
		info.Size(),
		maxZipExpansionRatio,
	)
	if err == nil {
		t.Error("Expected error for path traversal, got nil")
	}

	if err != nil && !strings.Contains(err.Error(), "path traversal") &&
		!strings.Contains(err.Error(), "illegal file path") {
		t.Errorf("Expected traversal error, got: %v", err)
	}

	evilPath := filepath.Join(root, "evil.html")
	if _, statErr := os.Stat(evilPath); !os.IsNotExist(statErr) {
		t.Errorf("Path traversal attack succeeded - file created outside destDir")
	}
}

func TestExtractZIP_HonorsContextCancellation(t *testing.T) {
	zipPath := createTestZIP(t, map[string]string{
		"index.html": strings.Repeat("<html>hello</html>", 100),
	})

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := NewExtractor().Extract(ctx, zipPath, filepath.Join(t.TempDir(), "dest"))
	if err == nil {
		t.Fatal("expected canceled context to abort extraction")
	}
}

func TestExtractZIP_BoundsRemainingAggregateBudgetPerEntry(t *testing.T) {
	// Entry 1 uses 10 bytes of a 12-byte aggregate budget; entry 2 has 1000 bytes
	// with a 500-byte per-entry cap. Remaining budget (2 bytes) must bound entry 2.
	zipPath := createTestZIP(t, map[string]string{
		"a.html": strings.Repeat("a", 10),
		"b.html": strings.Repeat("b", 1000),
	})

	err := extractZIPWithContext(context.Background(), zipPath, filepath.Join(t.TempDir(), "dest"), 12, 500, 0, 0)
	if err == nil || !strings.Contains(err.Error(), "ZIP too large during extraction: 13 bytes exceeds 12 byte limit") {
		t.Fatalf("expected immediate stop at 13 bytes, got: %v", err)
	}
}

func TestExtractZIP_EnforcesActualExpansionRatio(t *testing.T) {
	// Highly compressible payload expands well past 2x its compressed ZIP size.
	zipPath := createTestZIP(t, map[string]string{
		"bomb.html": strings.Repeat("A", 64*1024),
	})

	info, err := os.Stat(zipPath)
	if err != nil {
		t.Fatal(err)
	}

	extractErr := extractZIPWithContext(
		context.Background(),
		zipPath,
		filepath.Join(t.TempDir(), "dest"),
		maxZipUncompressedSize,
		maxZipEntryUncompressedSize,
		info.Size(),
		2,
	)
	if extractErr == nil || !strings.Contains(extractErr.Error(), "ZIP bomb detected during extraction") {
		t.Fatalf("expected actual expansion ratio error, got: %v", extractErr)
	}
}
