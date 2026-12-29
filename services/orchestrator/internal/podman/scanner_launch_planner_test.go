package podman

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"github.com/mattboback/stageflow/libs/go/logging"
	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/libs/go/scannercatalog"
)

func TestScannerLaunchPlannerPlan(t *testing.T) {
	t.Parallel()

	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{
		ScannerImage:       "localhost/stageflow/scanner-runner:latest",
		PageLoadTimeout:    15000,
		DefaultScannerUser: "0",
	})

	job := &models.Job{
		ID:        "job-123",
		InputType: models.JobInputTypeZip,
		Config: models.JobConfig{
			Screenshot: true,
			Modules:    []string{"axe"},
		},
	}

	ctx := logging.WithRequestID(context.Background(), "req-123")
	ctx = logging.WithRunID(ctx, "run-123")

	plan, err := planner.Plan(ctx, job, "axe")
	if err != nil {
		t.Fatalf("Plan() error = %v", err)
	}

	if got, want := plan.Image, "localhost/stageflow/scanner-runner:latest"; got != want {
		t.Fatalf("plan.Image = %q, want %q", got, want)
	}

	if got, want := plan.Env["PROVENANCE_PATH"], "/job/provenance.json"; got != want {
		t.Fatalf("plan.Env[PROVENANCE_PATH] = %q, want %q", got, want)
	}

	if got, want := plan.Env["REQUEST_ID"], "req-123"; got != want {
		t.Fatalf("plan.Env[REQUEST_ID] = %q, want %q", got, want)
	}

	axe, _ := scannercatalog.Lookup("axe")
	if want := int64(axe.MaxMemoryMB); plan.ResourceLimits.MemoryLimitMB != want ||
		plan.ResourceLimits.MemorySwapMB != want {
		t.Fatalf("plan.ResourceLimits = %+v, want the manifest's %d MB", plan.ResourceLimits, want)
	}

	if want := cpuQuota(axe.CPUs); plan.ResourceLimits.CPUQuota != want || want <= 0 {
		t.Fatalf("plan CPU quota = %d, want the manifest's %d", plan.ResourceLimits.CPUQuota, want)
	}

	if len(plan.Volumes) != 2 {
		t.Fatalf("len(plan.Volumes) = %d, want 2", len(plan.Volumes))
	}

	if plan.Volumes[0].Name != "stageflow_data" || plan.Volumes[0].Subpath != "jobs/job-123/provenance.json" ||
		plan.Volumes[0].Destination != "/job/provenance.json" || !plan.Volumes[0].ReadOnly {
		t.Fatalf("workspace volume = %+v, want read-only provenance.json mount", plan.Volumes[0])
	}
}

func TestScannerLaunchPlannerPlanURLJobAllowsPrivateTargets(t *testing.T) {
	t.Parallel()

	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{
		ScannerImage:       "localhost/stageflow/scanner-runner:latest",
		PageLoadTimeout:    15000,
		DefaultScannerUser: "0",
	})

	job := &models.Job{
		ID:        "job-urls",
		InputType: models.JobInputTypeURLs,
		URLs:      []string{"http://localhost:3000"},
		Config: models.JobConfig{
			Modules:             []string{"axe"},
			AllowPrivateTargets: true,
		},
	}

	plan, err := planner.Plan(context.Background(), job, "axe")
	if err != nil {
		t.Fatalf("Plan() error = %v", err)
	}

	if got, want := plan.Env["PROVENANCE_PATH"], "/tmp/provenance.json"; got != want {
		t.Fatalf("plan.Env[PROVENANCE_PATH] = %q, want %q", got, want)
	}

	if got, want := plan.Env["ALLOW_PRIVATE_TARGETS"], "true"; got != want {
		t.Fatalf("plan.Env[ALLOW_PRIVATE_TARGETS] = %q, want %q", got, want)
	}

	var urls []string
	if unmarshalErr := json.Unmarshal([]byte(plan.Env["SCAN_URLS"]), &urls); unmarshalErr != nil {
		t.Fatalf("SCAN_URLS unmarshal error = %v", unmarshalErr)
	}

	if len(urls) != 1 || urls[0] != "http://localhost:3000" {
		t.Fatalf("SCAN_URLS = %v, want localhost URL", urls)
	}
}

func TestScannerLaunchPlannerForwardsStoredScannerOptions(t *testing.T) {
	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{ScannerImage: "image"})

	for _, optionsJSON := range []string{
		`{"disabledRules":["color-contrast"],"runOnlyTags":["wcag2a"],"dynamicContentWaitMs":500}`,
		`{"disabledRules":[],"runOnlyTags":[]}`,
		`{"legacyOption":{"value":true},"disabledRules":null}`,
	} {
		t.Run(optionsJSON, func(t *testing.T) {
			var job models.Job

			storedJSON := `{"id":"options","input_type":"urls","urls":["https://example.com"],"config":{"scanner_configs":{"axe":` + optionsJSON + `}}}`
			if err := json.Unmarshal([]byte(storedJSON), &job); err != nil {
				t.Fatal(err)
			}

			plan, err := planner.Plan(context.Background(), &job, "axe")
			if err != nil {
				t.Fatal(err)
			}

			var got map[string]any
			if decodeErr := json.Unmarshal([]byte(plan.Env["SCANNER_OPTIONS"]), &got); decodeErr != nil {
				t.Fatalf("decode forwarded SCANNER_OPTIONS: %v", decodeErr)
			}

			if want := job.Config.ScannerConfigs["axe"]; !reflect.DeepEqual(got, want) {
				t.Fatalf("stored scanner options changed during launch: got %#v, want %#v", got, want)
			}

			other, err := planner.Plan(context.Background(), &job, "lighthouse")
			if err != nil {
				t.Fatal(err)
			}

			if _, exists := other.Env["SCANNER_OPTIONS"]; exists {
				t.Fatal("axe options leaked into the Lighthouse launch")
			}
		})
	}
}

func TestScannerLaunchPlannerUsesConfiguredImageForEveryScanner(t *testing.T) {
	t.Parallel()

	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{
		ScannerImage:       "localhost/stageflow/scanner-runner:pr-1",
		PageLoadTimeout:    15000,
		DefaultScannerUser: "0",
	})

	job := &models.Job{
		ID:        "job-image",
		InputType: models.JobInputTypeZip,
		Config:    models.JobConfig{Modules: scannercatalog.IDs()},
	}

	for _, scannerType := range scannercatalog.IDs() {
		plan, err := planner.Plan(context.Background(), job, scannerType)
		if err != nil {
			t.Fatalf("Plan(%s) error = %v", scannerType, err)
		}

		if plan.Image != "localhost/stageflow/scanner-runner:pr-1" {
			t.Fatalf("Plan(%s).Image = %q", scannerType, plan.Image)
		}
	}
}

// The orchestrator only plans scanners admission accepted, which are catalog
// IDs; anything else fails that scanner instead of launching a container.
func TestScannerLaunchPlannerRejectsNonCatalogScanners(t *testing.T) {
	t.Parallel()

	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{ScannerImage: "image"})
	job := &models.Job{ID: "job-unknown", InputType: models.JobInputTypeZip}

	for _, scannerType := range []string{"", "a11y", "AXE", "custom-scanner"} {
		if _, err := planner.Plan(context.Background(), job, scannerType); err == nil {
			t.Errorf("Plan(%q) planned a container", scannerType)
		}
	}
}

func assertDOMSuiteLaunchPlan(t *testing.T, suite *ScannerLaunchPlan) {
	t.Helper()

	wantDOM := []string{
		"axe",
		"content-seo",
		"link-checker",
		"marketing-seo",
		"schema-seo",
		"security-headers",
		"seo",
		"sitemap-seo",
	}
	wantJoined := "axe,content-seo,link-checker,marketing-seo,schema-seo,security-headers,seo,sitemap-seo"

	if suite.Name != "scanner-dom-suite-job-suite" || !reflect.DeepEqual(suite.Scanners, wantDOM) {
		t.Fatalf("unexpected dom-suite plan: %+v", suite)
	}

	if suite.Labels["scanner_type"] != "dom-suite" ||
		suite.Labels["scanner_types"] != wantJoined {
		t.Fatalf("unexpected dom-suite labels: %#v", suite.Labels)
	}

	if suite.Env["SCANNER_TYPE"] != "dom-suite" ||
		suite.Env["DOM_SUITE_SCANNERS"] != wantJoined ||
		suite.Env["SCAN_HAS_AXE"] != "true" ||
		suite.Env["RESULTS_DIR"] != "/out" {
		t.Fatalf("unexpected dom-suite env: %#v", suite.Env)
	}

	if suite.ResourceLimits.MemoryLimitMB != DomSuiteMemoryMB ||
		suite.ResourceLimits.CPUQuota != cpuQuota(DomSuiteCPUs) ||
		suite.ResourceLimits.CPUShares != 1024 {
		t.Fatalf("unexpected dom-suite limits: %+v", suite.ResourceLimits)
	}

	if len(suite.Volumes) != 8 {
		t.Fatalf("len(suite.Volumes) = %d, want 8 scanner output dirs for unauthenticated URL job", len(suite.Volumes))
	}
}

func TestPlanExecutionUnitsFormAuthMountsSharedDirOutsideResults(t *testing.T) {
	t.Parallel()

	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{
		ScannerImage:       "localhost/stageflow/scanner-runner:latest",
		PageLoadTimeout:    15000,
		DefaultScannerUser: "65532",
	})

	scanners := []string{"axe", "lighthouse", "seo"}
	job := &models.Job{
		ID:               "job-form-shared",
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com/dashboard"},
		ExpectedScanners: scanners,
		Config: models.JobConfig{
			Modules: scanners,
			Auth:    json.RawMessage(authFormFixture),
		},
	}

	plans, err := planner.PlanExecutionUnits(context.Background(), job, scanners, map[string]int{})
	if err != nil {
		t.Fatalf("PlanExecutionUnits() error = %v", err)
	}

	if len(plans) != 2 {
		t.Fatalf("len(plans) = %d, want 2", len(plans))
	}

	suite, lh := plans[0], plans[1]
	if suite.Env["SHARED_AUTH_STATE_PATH"] != sharedAuthStatePath ||
		lh.Env["SHARED_AUTH_STATE_PATH"] != sharedAuthStatePath {
		t.Fatalf("SHARED_AUTH_STATE_PATH missing: suite=%q lh=%q",
			suite.Env["SHARED_AUTH_STATE_PATH"], lh.Env["SHARED_AUTH_STATE_PATH"])
	}

	assertHasMount := func(vols []VolumeRequirement, subpath, dest string, readOnly bool) {
		t.Helper()

		for _, v := range vols {
			if v.Destination == "/out/.shared" || v.Destination == "/job" {
				t.Fatalf("unexpected legacy broad/output mount: %+v", v)
			}

			if v.Subpath == subpath && v.Destination == dest && v.ReadOnly == readOnly {
				return
			}
		}

		t.Fatalf("missing mount subpath=%q dest=%q ro=%v in %+v", subpath, dest, readOnly, vols)
	}

	assertHasMount(suite.Volumes, "jobs/job-form-shared/.shared", sharedAuthStateDir, false)
	assertHasMount(lh.Volumes, "jobs/job-form-shared/.shared", sharedAuthStateDir, true)
}

func TestPlanExecutionUnitsGroupsDOMSuiteAndFallsBackOnRetry(t *testing.T) {
	t.Parallel()

	planner := NewScannerLaunchPlanner(ScannerLaunchPlannerConfig{
		ScannerImage:       "localhost/stageflow/scanner-runner:latest",
		PageLoadTimeout:    15000,
		DefaultScannerUser: "65532",
	})

	all := scannercatalog.IDs()
	job := &models.Job{
		ID:               "job-suite",
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		ExpectedScanners: all,
		Config: models.JobConfig{
			Modules:    all,
			Screenshot: true,
			ScannerConfigs: map[string]map[string]any{
				"axe": {"dynamicContentWaitMs": 100},
			},
		},
	}

	plans, err := planner.PlanExecutionUnits(context.Background(), job, all, map[string]int{})
	if err != nil {
		t.Fatalf("PlanExecutionUnits() error = %v", err)
	}

	if len(plans) != 2 {
		t.Fatalf("len(plans) = %d, want 2 (dom-suite + lighthouse)", len(plans))
	}

	assertDOMSuiteLaunchPlan(t, plans[0])

	lh := plans[1]
	if lh.Name != "scanner-lighthouse-job-suite" || lh.Env["SCAN_HAS_AXE"] != "true" ||
		lh.ResourceLimits.CPUShares != 512 {
		t.Fatalf("unexpected lighthouse plan: %+v", lh)
	}

	// On Attempt 2 (attempts > 0), scanners fall back to isolated per-scanner containers.
	retryPlans, err := planner.PlanExecutionUnits(
		context.Background(),
		job,
		[]string{"axe", "seo"},
		map[string]int{"axe": 1, "seo": 1},
	)
	if err != nil {
		t.Fatalf("PlanExecutionUnits(retry) error = %v", err)
	}

	if len(retryPlans) != 2 || retryPlans[0].Name != "scanner-axe-job-suite" ||
		retryPlans[1].Name != "scanner-seo-job-suite" {
		t.Fatalf("expected isolated retry plans, got %+v", retryPlans)
	}
}
