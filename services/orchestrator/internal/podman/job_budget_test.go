package podman

import (
	"testing"

	"github.com/mattboback/stageflow/libs/go/scannercatalog"
)

// jobMemoryBudgetMB is the default host memory ceiling (10 GiB): both a normal
// dom-suite + lighthouse + extractor job and a worst-case Attempt 2 isolated
// fallback must fit inside it.
const jobMemoryBudgetMB = 10 * 1024

func TestJobMemoryFitsBudget(t *testing.T) {
	lighthouse, ok := scannercatalog.Lookup("lighthouse")
	if !ok {
		t.Fatal("lighthouse manifest missing from catalog")
	}

	domSuitePeak := DomSuiteMemoryMB + lighthouse.MaxMemoryMB + extractorMemoryMB
	if domSuitePeak != 5888 {
		t.Fatalf("expected dom-suite + lighthouse + extractor peak 5888 MB, got %d MB", domSuitePeak)
	}

	if domSuitePeak > jobMemoryBudgetMB {
		t.Fatalf("dom-suite job peak %d MB exceeds %d MB budget", domSuitePeak, jobMemoryBudgetMB)
	}

	fallbackTotal := extractorMemoryMB
	for _, scanner := range scannercatalog.All() {
		fallbackTotal += scanner.MaxMemoryMB
	}

	if fallbackTotal != 10112 {
		t.Fatalf("expected 8-scanner worst-case fallback 10112 MB, got %d MB", fallbackTotal)
	}

	if fallbackTotal > jobMemoryBudgetMB {
		t.Fatalf("worst-case fallback may use %d MB, over the %d MB budget", fallbackTotal, jobMemoryBudgetMB)
	}
}
