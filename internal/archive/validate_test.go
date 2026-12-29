package archive

import (
	"archive/zip"
	"bytes"
	"fmt"
	"testing"
)

func TestAdmissionRejectsMetadataLargerThanDiskBudget(t *testing.T) {
	var data bytes.Buffer

	const entrySize = 200 * 1024 * 1024
	// Six MiB of raw ZIP data keeps the advertised 600 MiB expansion within
	// the ratio limit, so rejection must come from the aggregate disk budget.
	compressed := make([]byte, entrySize/MaxExpansionRatio)

	writer := zip.NewWriter(&data)
	for _, name := range []string{"first", "second", "third"} {
		entry, err := writer.CreateRaw(
			&zip.FileHeader{
				Name: name, Method: zip.Deflate,
				CompressedSize64: uint64(len(compressed)), UncompressedSize64: entrySize,
			},
		)
		if err != nil {
			t.Fatal(err)
		}

		if _, writeErr := entry.Write(compressed); writeErr != nil {
			t.Fatal(writeErr)
		}
	}

	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	want := fmt.Sprintf("ZIP too large: %d bytes uncompressed exceeds 512 MiB limit", 3*entrySize)
	if err := Validate(bytes.NewReader(data.Bytes()), int64(data.Len())); err == nil || err.Error() != want {
		t.Fatalf("600 MiB metadata must exceed the aggregate disk budget: got %v, want %q", err, want)
	}
}

func TestMalformedAndOversizedCompressedInput(t *testing.T) {
	for name, size := range map[string]int64{"negative": -1, "oversized": MaxCompressedSize + 1, "malformed": 3} {
		t.Run(name, func(t *testing.T) {
			if err := Validate(bytes.NewReader([]byte("zip")), size); err == nil {
				t.Fatal("unsafe archive accepted")
			}
		})
	}
}

func buildZipFromEntries(t *testing.T, entries []struct {
	name string
	body string
}) []byte {
	t.Helper()

	var buf bytes.Buffer

	w := zip.NewWriter(&buf)
	for _, entry := range entries {
		f, err := w.Create(entry.name)
		if err != nil {
			t.Fatal(err)
		}

		if entry.body != "" {
			if _, writeErr := f.Write([]byte(entry.body)); writeErr != nil {
				t.Fatal(writeErr)
			}
		}
	}

	if err := w.Close(); err != nil {
		t.Fatal(err)
	}

	return buf.Bytes()
}

func TestValidateRejectsImplicitDirAndNestedDirCollisions(t *testing.T) {
	t.Run("file after implicit dir", func(t *testing.T) {
		raw := buildZipFromEntries(t, []struct {
			name string
			body string
		}{
			{name: "foo/bar.html", body: "<html></html>"},
			{name: "foo", body: "file colliding with implicit dir"},
		})

		if err := Validate(bytes.NewReader(raw), int64(len(raw))); err == nil {
			t.Fatal("expected collision error for file matching implicit directory")
		}
	})

	t.Run("dir under file", func(t *testing.T) {
		raw := buildZipFromEntries(t, []struct {
			name string
			body string
		}{
			{name: "foo", body: "file"},
			{name: "foo/bar/", body: ""},
		})

		if err := Validate(bytes.NewReader(raw), int64(len(raw))); err == nil {
			t.Fatal("expected collision error for directory under file")
		}
	})
}

func TestValidateWithMaxPagesEnforcesDiscoverableHTMLCap(t *testing.T) {
	raw := buildZipFromEntries(t, []struct {
		name string
		body string
	}{
		{name: "index.html", body: "<html></html>"},
		{name: "about.htm", body: "<html></html>"},
		{name: "contact.html", body: "<html></html>"},
		{name: ".hidden/ignored.html", body: "<html></html>"},
		{name: "style.css", body: "body{}"},
	})

	if err := ValidateWithMaxPages(bytes.NewReader(raw), int64(len(raw)), 3); err != nil {
		t.Fatalf("expected 3 discoverable HTML pages to pass limit 3, got %v", err)
	}

	if err := ValidateWithMaxPages(bytes.NewReader(raw), int64(len(raw)), 2); err == nil {
		t.Fatal("expected 3 discoverable HTML pages to fail limit 2")
	}
}
