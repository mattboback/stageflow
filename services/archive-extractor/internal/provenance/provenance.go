// Package provenance builds provenance metadata for extracted sites.
package provenance

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/services/archive-extractor/internal/discovery"
)

// Generator produces provenance.json for scanners and UIs.
type Generator struct{}

const provenanceVersion = "1.0.0"

// NewGenerator returns a stateless provenance generator.
func NewGenerator() *Generator {
	return &Generator{}
}

// Generate assembles provenance from discovery output and writes it to outputPath.
func (g *Generator) Generate(
	jobID, baseURL string,
	pages []discovery.HTMLPage,
	outputPath string,
) (*models.Provenance, error) {
	u, parseErr := url.Parse(baseURL)
	if parseErr != nil {
		return nil, fmt.Errorf("invalid baseURL %q: %w", baseURL, parseErr)
	}

	provenancePages := make([]models.Page, len(pages))
	for i, page := range pages {
		pageURL := u.ResolveReference(&url.URL{Path: page.Path}).String()
		provenancePages[i] = models.Page{
			ID:   page.ID,
			Path: page.Path,
			URL:  pageURL,
		}
	}

	provenance := &models.Provenance{
		Version: provenanceVersion,
		JobID:   jobID,
		BaseURL: baseURL,
		Mode:    models.ProvenanceModeStatic,
		Pages:   provenancePages,
	}

	if err := g.WriteToFile(provenance, outputPath); err != nil {
		return nil, fmt.Errorf("failed to write provenance file: %w", err)
	}

	return provenance, nil
}

// WaitStrategy configures the page readiness event in Provenance.
type WaitStrategy struct {
	Type string `json:"type"`
}

type provenanceDocument struct {
	*models.Provenance
	DefaultWaitFor *WaitStrategy `json:"default_wait_for,omitempty"`
}

// WriteToFile persists provenance as indented JSON for readable debugging.
func (g *Generator) WriteToFile(provenance *models.Provenance, path string) error {
	if provenance == nil {
		return errors.New("failed to marshal provenance: nil provenance")
	}

	if len(provenance.Pages) > 0 {
		if err := provenance.Validate(); err != nil {
			return fmt.Errorf("invalid provenance: %w", err)
		}
	}

	doc := provenanceDocument{
		Provenance: provenance,
	}
	if provenance.Mode == models.ProvenanceModeStatic {
		doc.DefaultWaitFor = &WaitStrategy{Type: "domcontentloaded"}
	}

	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to marshal provenance: %w", err)
	}

	dir := filepath.Dir(path)
	if mkErr := os.MkdirAll(dir, 0o750); mkErr != nil {
		return fmt.Errorf("failed to create output directory: %w", mkErr)
	}

	tmp, err := os.CreateTemp(dir, "provenance-*.tmp")
	if err != nil {
		return fmt.Errorf("failed to create temp file: %w", err)
	}

	defer func(name string) { _ = os.Remove(name) }(tmp.Name())

	tmpName := tmp.Name()

	if _, writeErr := tmp.Write(data); writeErr != nil {
		_ = tmp.Close()

		return fmt.Errorf("failed to write temp file: %w", writeErr)
	}

	if closeErr := tmp.Close(); closeErr != nil {
		return fmt.Errorf("failed to close temp file: %w", closeErr)
	}

	if chmodErr := os.Chmod(tmpName, 0o600); chmodErr != nil {
		return fmt.Errorf("failed to chmod temp file: %w", chmodErr)
	}

	if renameErr := os.Rename(tmpName, path); renameErr != nil {
		return fmt.Errorf("failed to replace provenance file: %w", renameErr)
	}

	return nil
}
