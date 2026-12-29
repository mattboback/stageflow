package models_test

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v5"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

func compileReportSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()

	schemaPath := filepath.Join("..", "..", "contracts", "report", "schema", "unified-report.v2.schema.json")

	schemaBytes, err := os.ReadFile(schemaPath)
	if err != nil {
		t.Fatalf("read schema: %v", err)
	}

	const schemaID = "https://stageflow.org/schemas/unified-report.v2.json"

	compiler := jsonschema.NewCompiler()
	if addErr := compiler.AddResource(schemaID, bytes.NewReader(schemaBytes)); addErr != nil {
		t.Fatalf("add schema resource: %v", addErr)
	}

	compiled, err := compiler.Compile(schemaID)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}

	return compiled
}

func TestContractFixture_UnifiedReportV2_DecodeStrict(t *testing.T) {
	t.Parallel()

	schema := compileReportSchema(t)

	for _, name := range []string{"unified-report.v2.json", "unified-report.v2.all-scans.json"} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			assertReportFixtureValid(t, schema, name)
		})
	}
}

func assertReportFixtureValid(t *testing.T, schema *jsonschema.Schema, name string) {
	t.Helper()

	path := filepath.Join("..", "..", "contracts", "report", "fixtures", name)

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	var raw any
	if unmarshalErr := json.Unmarshal(data, &raw); unmarshalErr != nil {
		t.Fatalf("unmarshal fixture for schema check: %v", unmarshalErr)
	}

	if validateErr := schema.Validate(raw); validateErr != nil {
		t.Fatalf("schema validation failed (enforces additionalProperties=false): %v", validateErr)
	}

	dec := json.NewDecoder(bytes.NewReader(data))

	var parsed report.UnifiedReportV2
	if decodeErr := dec.Decode(&parsed); decodeErr != nil {
		t.Fatalf("decode into generated Go type: %v", decodeErr)
	}

	if trailingErr := dec.Decode(&struct{}{}); trailingErr != io.EOF {
		if trailingErr == nil {
			t.Fatalf("strict decode: unexpected trailing JSON")
		}

		t.Fatalf("strict decode: trailing content: %v", trailingErr)
	}

	if parsed.Version == "" || parsed.Meta.JobId == "" {
		t.Fatalf("unexpected report meta: %+v", parsed.Meta)
	}

	if len(parsed.Pages) == 0 || len(parsed.Issues) == 0 || len(parsed.Scanners) == 0 {
		t.Fatalf("expected scanners/pages/issues to be populated: scanners=%d pages=%d issues=%d",
			len(parsed.Scanners), len(parsed.Pages), len(parsed.Issues))
	}
}

func TestContractSchemaRejectsUnknownFields(t *testing.T) {
	t.Parallel()

	schema := compileReportSchema(t)
	path := filepath.Join("..", "..", "contracts", "report", "fixtures", "unified-report.v2.json")

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	var doc map[string]any
	if unmarshalErr := json.Unmarshal(data, &doc); unmarshalErr != nil {
		t.Fatalf("unmarshal: %v", unmarshalErr)
	}

	doc["unexpectedField"] = true

	if validateErr := schema.Validate(doc); validateErr == nil {
		t.Fatal("expected schema validation to reject unknown field")
	}
}
