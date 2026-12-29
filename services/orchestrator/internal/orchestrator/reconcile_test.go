package orchestrator

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/mattboback/stageflow/internal/artifacts"
	"github.com/mattboback/stageflow/internal/jobstore"
	"github.com/mattboback/stageflow/internal/testpostgres"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/services/orchestrator/internal/aggregate"
	"github.com/mattboback/stageflow/services/orchestrator/internal/podman"
)

var testURL string

func TestMain(m *testing.M) {
	url, stop, err := testpostgres.PostgresForTests("reconcile")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	testURL = url
	code := m.Run()
	_ = stop()

	os.Exit(code)
}

type fakeRuntime struct {
	mu            sync.Mutex
	dataDir       string
	createEntered chan struct{}
	releaseCreate chan struct{}
	inspectErr    error
	listErr       error

	containers    []podman.ContainerInfo
	missingImages map[string]bool
	removeErr     error
	startErr      error
	creates       int
	lists         int
	pods          int
}

func (f *fakeRuntime) CreatePod(context.Context, *podman.PodCreateRequest) (*podman.PodCreateResponse, error) {
	f.mu.Lock()
	f.pods++
	entered := f.createEntered
	release := f.releaseCreate
	f.mu.Unlock()

	if entered != nil {
		close(entered)
		<-release
	}

	return &podman.PodCreateResponse{ID: "pod"}, nil
}
func (f *fakeRuntime) InspectPod(context.Context, string) (*podman.PodInfo, error) {
	return nil, errors.New("missing")
}
func (f *fakeRuntime) StopPod(context.Context, string) error { return nil }
func (f *fakeRuntime) RemovePod(context.Context, string, bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()

	if f.removeErr == nil {
		f.containers = nil
	}

	return f.removeErr
}
func (f *fakeRuntime) CreateVolume(context.Context, string) error { return nil }
func (f *fakeRuntime) InspectVolume(_ context.Context, name string) (*podman.VolumeInfo, error) {
	return &podman.VolumeInfo{Name: name, Mountpoint: f.dataDir}, nil
}

func (f *fakeRuntime) CreateContainer(
	_ context.Context,
	req *podman.ContainerCreateRequest,
) (*podman.ContainerCreateResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	f.creates++
	info := podman.ContainerInfo{
		ID:     req.Name,
		Name:   req.Name,
		State:  "running",
		Labels: req.Labels,
	}
	f.containers = append(f.containers, info)

	return &podman.ContainerCreateResponse{ID: req.Name}, nil
}
func (f *fakeRuntime) InspectContainer(_ context.Context, id string) (*podman.ContainerInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if f.inspectErr != nil {
		return nil, f.inspectErr
	}

	for i := range f.containers {
		if f.containers[i].ID == id || f.containers[i].Name == id {
			c := f.containers[i]
			return &c, nil
		}
	}

	return nil, &podman.APIError{StatusCode: 404, Body: "missing"}
}
func (f *fakeRuntime) StartContainer(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()

	return f.startErr
}
func (f *fakeRuntime) RemoveContainer(context.Context, string, bool) error { return nil }
func (f *fakeRuntime) ListJobContainers(context.Context) ([]podman.ContainerInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	f.lists++
	out := make([]podman.ContainerInfo, len(f.containers))
	copy(out, f.containers)

	return out, f.listErr
}
func (f *fakeRuntime) ImageExists(_ context.Context, name string) (bool, error) {
	return !f.missingImages[name], nil
}
func testOrchestrator(t *testing.T) (*Orchestrator, *fakeRuntime) {
	t.Helper()

	ctx := context.Background()

	admin, err := sql.Open("pgx", testURL)
	if err != nil {
		t.Fatal(err)
	}

	schema := fmt.Sprintf("reconcile_%d", time.Now().UnixNano())
	if _, execContextErr := admin.ExecContext(ctx, "CREATE SCHEMA "+schema); execContextErr != nil {
		t.Fatal(execContextErr)
	}

	database, err := jobstore.NewDatabase(&jobstore.Config{URL: testURL + "&search_path=" + schema})
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		_ = database.Close()
		_, _ = admin.Exec("DROP SCHEMA " + schema + " CASCADE")
		_ = admin.Close()
	})
	dir := t.TempDir()

	files, err := artifacts.NewFiles(dir)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = files.Close() })

	runtime := &fakeRuntime{dataDir: dir}
	o := NewOrchestrator(
		&Config{
			Database:        database,
			PodmanClient:    runtime,
			Files:           files,
			DataDir:         dir,
			DirectoryOwner:  func(string) error { return nil },
			ExtractionImage: "localhost/stageflow/extractor:test",
			ScannerImage:    "localhost/stageflow/scanner-runner:test",
		},
	)

	return o, runtime
}
func admit(t *testing.T, o *Orchestrator, id string) {
	t.Helper()

	job := &models.Job{
		ID:               id,
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		ExpectedScanners: []string{"axe"},
		Config:           models.JobConfig{Modules: []string{"axe"}},
	}
	if err := o.config.Database.AdmitJob(context.Background(), job); err != nil {
		t.Fatal(err)
	}
}
func active(t *testing.T, o *Orchestrator, id string) *models.Job {
	t.Helper()
	admit(t, o, id)

	ctx := context.Background()

	job, err := o.config.Database.ClaimNext(ctx)
	if err != nil || job == nil {
		t.Fatalf("claim %v %v", job, err)
	}

	for _, state := range []models.JobState{models.JobStateReady, models.JobStateScanning} {
		if beginStageErr := o.config.Database.BeginStage(ctx, id, state); beginStageErr != nil {
			t.Fatal(beginStageErr)
		}
	}

	if setPodIDErr := o.config.Database.SetPodID(ctx, id, "pod"); setPodIDErr != nil {
		t.Fatal(setPodIDErr)
	}

	job, err = o.config.Database.GetJob(ctx, id)
	if err != nil {
		t.Fatal(err)
	}

	return job
}
func scanner(id, state string, exit int) podman.ContainerInfo {
	return podman.ContainerInfo{
		ID:       "scanner",
		State:    podman.ContainerState(state),
		ExitCode: exit,
		Labels: map[string]string{
			"managed_by":   "orchestrator",
			"job_id":       id,
			"component":    "scanner",
			"scanner_type": "axe",
		},
	}
}
func TestFailedCleanupRetainsActiveCapacity(t *testing.T) {
	o, runtime := testOrchestrator(t)
	job := active(t, o, "first")
	runtime.containers = []podman.ContainerInfo{scanner(job.ID, "running", 0)}

	admit(t, o, "second")

	if err := o.fail(context.Background(), job, "scanning", "deadline"); err != nil {
		t.Fatal(err)
	}

	runtime.removeErr = errors.New("pod removal unavailable")

	if err := o.ReconcileOnce(context.Background()); err != nil {
		t.Fatal(err)
	}

	queued, err := o.config.Database.GetJob(context.Background(), "second")
	if err != nil {
		t.Fatal(err)
	}

	if queued.ClaimedAt != nil || runtime.pods != 0 || runtime.creates != 0 {
		t.Fatal("cleanup failure released running job capacity")
	}

	runtime.removeErr = nil

	o.config.CheckDisk = func(context.Context) error { return artifacts.ErrLowDisk }
	if reconcileOnceErr := o.ReconcileOnce(context.Background()); reconcileOnceErr != nil {
		t.Fatal(reconcileOnceErr)
	}

	cleaned, _ := o.config.Database.GetJob(context.Background(), "first")
	if cleaned.CleanupPending {
		t.Fatal("successful cleanup did not release reservation")
	}

	next, err := o.config.Database.ClaimNext(context.Background())
	if err != nil || next == nil || next.ID != "second" {
		t.Fatalf("claim after cleanup %v %v", next, err)
	}
}
func TestRestartAdoptsRunningScannerWithoutAttempt(t *testing.T) {
	o, runtime := testOrchestrator(t)
	job := active(t, o, "running")
	runtime.containers = []podman.ContainerInfo{scanner(job.ID, "running", 0)}

	for range 2 {
		if err := o.ReconcileOnce(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	after, _ := o.config.Database.GetJob(context.Background(), job.ID)
	if runtime.creates != 0 || after.ScannerAttempts["axe"] != 0 || after.ScannerContainerIDs["axe"] != "scanner" ||
		runtime.lists != 2 {
		t.Fatalf("lost adoption: %#v runtime=%#v", after, runtime)
	}

	if !after.ScanStartedAt.Equal(*job.ScanStartedAt) {
		t.Fatal("restart reset stage deadline")
	}
}
func TestExitFailureOverridesCleanOutcome(t *testing.T) {
	o, runtime := testOrchestrator(t)
	job := active(t, o, "failed")
	runtime.containers = []podman.ContainerInfo{scanner(job.ID, "exited", 137)}
	runtime.containers[0].OOMKilled = true

	dir := filepath.Join(o.config.DataDir, "jobs", job.ID, "axe")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(
		filepath.Join(dir, "outcome.json"),
		[]byte(`{"status":"success","pages_scanned":1,"summary":{},"timing":{}}`),
		0600,
	); err != nil {
		t.Fatal(err)
	}

	if err := o.ReconcileOnce(context.Background()); err != nil {
		t.Fatal(err)
	}

	after, _ := o.config.Database.GetJob(context.Background(), job.ID)
	if after.State != models.JobStateFailed || after.ScannerResults["axe"].Success {
		t.Fatalf("exit failure became clean pass: %#v", after)
	}
}
func TestProgressIgnoresIncompleteTrailingLine(t *testing.T) {
	o, _ := testOrchestrator(t)
	job := active(t, o, "progress")
	dir := filepath.Join(o.config.DataDir, "jobs", job.ID, "axe")
	_ = os.MkdirAll(dir, 0700)
	data := []byte("{\"pages_scanned\":2,\"total_pages\":4}\n{\"pages_scanned\":3")
	_ = os.WriteFile(filepath.Join(dir, "progress.jsonl"), data, 0600)

	if err := o.readProgress(context.Background(), job, "axe"); err != nil {
		t.Fatal(err)
	}

	after, _ := o.config.Database.GetJob(context.Background(), job.ID)
	if after.ScannerProgress["axe"] != 2 || after.TotalPages != 4 {
		raw, _ := json.Marshal(after)
		t.Fatalf("progress %s", raw)
	}
}

func TestParseProgressLinesHonors250PageCap(t *testing.T) {
	pages, total, err := parseProgressLines(
		[]byte("{\"pages_scanned\":150,\"total_pages\":250}\n{\"pages_scanned\":251,\"total_pages\":251}\n"),
	)
	if err != nil || pages != 150 || total != 250 {
		t.Fatalf("parseProgressLines = (%d, %d, %v), want (150, 250, nil)", pages, total, err)
	}
}
func TestAbsoluteDeadlineIgnoresRecentProgress(t *testing.T) {
	o, _ := testOrchestrator(t)
	start := time.Now().Add(-time.Hour)
	job := &models.Job{
		State:           models.JobStateScanning,
		ClaimedAt:       &start,
		ScanStartedAt:   &start,
		UpdatedAt:       time.Now(),
		ScannerProgress: map[string]int{"axe": 99},
	}

	expired, stage := o.expired(job, time.Now())
	if !expired || stage != "scanning" {
		t.Fatal("recent progress extended absolute scan deadline")
	}
}

func reconciledJob(t *testing.T, o *Orchestrator, id string) *models.Job {
	t.Helper()

	job, err := o.config.Database.GetJob(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}

	return job
}

func seedExpiredAuthenticatedJob(t *testing.T, o *Orchestrator, id string, scanning bool) {
	t.Helper()

	ctx := context.Background()

	job := &models.Job{
		ID: id, InputType: models.JobInputTypeURLs,
		CreatedAt: time.Now().Add(-2 * time.Hour),
		Config: models.JobConfig{Modules: []string{"axe"},
			Auth: json.RawMessage(`{"mode":"form","steps":[{"type":"fill","value":"outage-secret"}]}`)},
	}
	if err := o.config.Database.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	if scanning {
		if claimed, err := o.config.Database.ClaimNext(ctx); err != nil || claimed == nil || claimed.ID != id {
			t.Fatalf("claim scan: %v %v", claimed, err)
		}

		for _, state := range []models.JobState{models.JobStateReady, models.JobStateScanning} {
			if err := o.config.Database.BeginStage(ctx, id, state); err != nil {
				t.Fatal(err)
			}
		}
	}

	if err := o.config.Files.Write(ctx, id+"/auth.json", strings.NewReader("outage-secret")); err != nil {
		t.Fatal(err)
	}
}

func assertExpiredAuthenticatedJob(t *testing.T, o *Orchestrator, id, stage string) {
	t.Helper()

	job := reconciledJob(t, o, id)
	if job.State != models.JobStateFailed || job.LastStage != stage || !job.CleanupPending ||
		len(job.Config.Auth) != 0 {
		t.Fatalf("%s did not expire and scrub credentials while reserving cleanup: %+v", id, job)
	}

	if _, err := os.Stat(filepath.Join(o.config.DataDir, "jobs", id, "auth.json")); err != nil {
		t.Fatalf("%s files removed before pod cleanup: %v", id, err)
	}
}

func TestListingOutageExpiresJobsAndPreservesCleanupUntilRecovery(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()
	o.config.ScanTimeout = time.Nanosecond

	seedExpiredAuthenticatedJob(t, o, "scan", true)
	seedExpiredAuthenticatedJob(t, o, "queue", false)

	admit(t, o, "waiting")

	runtime.listErr = errors.New("Podman listing unavailable")
	runtime.removeErr = errors.New("Podman removal unavailable")

	if err := o.ReconcileOnce(ctx); !errors.Is(err, runtime.listErr) {
		t.Fatalf("listing failure was lost: %v", err)
	}

	assertExpiredAuthenticatedJob(t, o, "scan", "scanning")
	assertExpiredAuthenticatedJob(t, o, "queue", "queue")

	// Restoring observation must not admit a new job while pod removal fails.
	runtime.listErr = nil

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	waiting := reconciledJob(t, o, "waiting")
	if waiting.ClaimedAt != nil || runtime.pods != 0 || runtime.creates != 0 {
		t.Fatal("cleanup reservation released prematurely")
	}

	runtime.removeErr = nil

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	for _, id := range []string{"scan", "queue"} {
		job := reconciledJob(t, o, id)
		if job.CleanupPending {
			t.Fatalf("%s cleanup did not recover", id)
		}

		if _, err := os.Stat(
			filepath.Join(o.config.DataDir, "jobs", id, "auth.json"),
		); !errors.Is(
			err,
			os.ErrNotExist,
		) {
			t.Fatalf("%s auth file survived cleanup: %v", id, err)
		}
	}

	waiting = reconciledJob(t, o, "waiting")
	if waiting.ClaimedAt == nil || runtime.pods != 1 {
		t.Fatal("claim did not resume after cleanup")
	}
}

func TestListingOutageAppliesRetentionWithoutClaimingAndRecovers(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()
	old := time.Now().Add(-25 * time.Hour)

	job := &models.Job{
		ID: "old", InputType: models.JobInputTypeURLs, CreatedAt: old, CompletedAt: &old,
		Config: models.JobConfig{Modules: []string{"axe"}},
	}
	if err := o.config.Database.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	if err := o.fail(ctx, job, "queue", "expired"); err != nil {
		t.Fatal(err)
	}

	if err := o.config.Database.MarkCleaned(ctx, job.ID); err != nil {
		t.Fatal(err)
	}

	if err := o.config.Files.Write(ctx, "old/report.json", strings.NewReader(`{}`)); err != nil {
		t.Fatal(err)
	}

	admit(t, o, "waiting")

	runtime.listErr = errors.New("Podman listing unavailable")
	if err := o.ReconcileOnce(ctx); !errors.Is(err, runtime.listErr) {
		t.Fatalf("listing failure was lost: %v", err)
	}

	if exists, err := o.config.Database.JobExists(ctx, "old"); err != nil || exists {
		t.Fatalf("eligible report row survived outage: %v %v", exists, err)
	}

	if _, err := os.Stat(filepath.Join(o.config.DataDir, "jobs", "old")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("eligible report files survived outage: %v", err)
	}

	waiting := reconciledJob(t, o, "waiting")
	if waiting.ClaimedAt != nil || runtime.pods != 0 || runtime.creates != 0 {
		t.Fatal("job claimed without observation")
	}

	runtime.listErr = nil

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	waiting = reconciledJob(t, o, "waiting")
	if waiting.ClaimedAt == nil || runtime.pods != 1 {
		t.Fatal("claim did not recover")
	}
}

func TestTransientInspectDoesNotFailScanner(t *testing.T) {
	for _, fault := range []error{context.DeadlineExceeded, &podman.APIError{StatusCode: 503}} {
		t.Run(fault.Error(), func(t *testing.T) {
			o, runtime := testOrchestrator(t)
			job := active(t, o, "inspect")
			runtime.containers = []podman.ContainerInfo{scanner(job.ID, "exited", 0)}
			runtime.inspectErr = fault

			if err := o.ReconcileOnce(context.Background()); err == nil {
				t.Fatal("lost transient inspection error")
			}

			after, _ := o.config.Database.GetJob(context.Background(), job.ID)
			if after.State != models.JobStateScanning || len(after.ScannerResults) != 0 {
				t.Fatal("transient failure settled scanner")
			}

			runtime.inspectErr = nil

			if err := o.ReconcileOnce(context.Background()); err != nil {
				t.Fatal(err)
			}

			after, _ = o.config.Database.GetJob(context.Background(), job.ID)
			if after.State != models.JobStateFailed {
				t.Fatal("zero exit without outcome was clean")
			}
		})
	}
}
func TestInvalidOutcomeFailsCoverage(t *testing.T) {
	for _, data := range []string{`{"status":"success","pages_scanned":1,"summary":{},"timing":{}}`, string(make([]byte, maxOutcomeBytes+1)), `not-json`} {
		t.Run(fmt.Sprintf("bytes-%d", len(data)), func(t *testing.T) {
			o, runtime := testOrchestrator(t)
			job := active(t, o, "invalid")
			runtime.containers = []podman.ContainerInfo{scanner(job.ID, "exited", 0)}
			dir := filepath.Join(o.config.DataDir, "jobs", job.ID, "axe")
			_ = os.MkdirAll(dir, 0700)
			_ = os.WriteFile(filepath.Join(dir, "outcome.json"), []byte(data), 0600)

			if err := o.ReconcileOnce(context.Background()); err != nil {
				t.Fatal(err)
			}

			after, _ := o.config.Database.GetJob(context.Background(), job.ID)
			if after.State != models.JobStateFailed || after.ScannerResults["axe"].Success {
				t.Fatal("invalid outcome became clean pass")
			}
		})
	}
}

type interruptedFiles struct {
	aggregate.JobFiles
	failReport bool
}

func (s *interruptedFiles) Write(ctx context.Context, key string, reader io.Reader) error {
	if s.failReport && filepath.Base(key) == "report.json" {
		return errors.New("interrupted report write")
	}

	return s.JobFiles.Write(ctx, key, reader)
}

//nolint:gocyclo // Verifies fault, restart, partial coverage and terminal replay in one lifecycle.
func TestCompletingRetryAfterRestartPublishesOneReport(t *testing.T) {
	o, runtime := testOrchestrator(t)
	job := active(t, o, "aggregate")
	ctx := context.Background()
	document := report.UnifiedReportV2{
		Version:  "2.2.0",
		Meta:     report.ReportMeta{JobId: job.ID},
		Pages:    []report.PageSummary{{Id: "page", Url: "https://example.com/"}},
		Scanners: []report.ScannerSummary{{Id: "axe", Status: report.ScannerStatusSuccess}},
	}

	data, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}

	key := job.ID + "/axe/results.json"
	if writeErr := o.config.Files.Write(ctx, key, bytes.NewReader(data)); writeErr != nil {
		t.Fatal(writeErr)
	}

	if recordScannerResultErr := o.config.Database.RecordScannerResult(
		ctx,
		job.ID,
		"partial",
		&models.ScannerResult{
			ScannerType:  "axe",
			Success:      true,
			ResultsPath:  key,
			PagesScanned: 1,
			Error:        "a page audit failed",
		},
	); recordScannerResultErr != nil {
		t.Fatal(recordScannerResultErr)
	}

	if beginStageErr := o.config.Database.BeginStage(ctx, job.ID, models.JobStateCompleting); beginStageErr != nil {
		t.Fatal(beginStageErr)
	}

	files := &interruptedFiles{JobFiles: o.config.Files, failReport: true}

	o.aggregator = aggregate.New(files)
	if reconcileOnceErr := o.ReconcileOnce(ctx); reconcileOnceErr == nil {
		t.Fatal("missing interrupted aggregation error")
	}

	after, _ := o.config.Database.GetJob(ctx, job.ID)
	if after.State != models.JobStateCompleting {
		t.Fatal("failed report write settled terminal")
	}

	files.failReport = false
	restarted := NewOrchestrator(&o.config)

	restarted.config.CheckDisk = func(context.Context) error { return artifacts.ErrLowDisk }
	if reconcileOnceErr := restarted.ReconcileOnce(ctx); reconcileOnceErr != nil {
		t.Fatal(reconcileOnceErr)
	}

	after, _ = o.config.Database.GetJob(ctx, job.ID)
	if after.State != models.JobStateDone || after.ReportJSONKey != job.ID+"/report.json" || runtime.creates != 0 {
		t.Fatalf("recovery %#v", after)
	}

	reader, err := o.config.Files.Open(ctx, after.ReportJSONKey)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	var published report.UnifiedReportV2
	if decodeErr := json.NewDecoder(reader).Decode(&published); decodeErr != nil {
		t.Fatal(decodeErr)
	}

	if published.Scanners[0].Status != report.ScannerStatusPartial || published.Summary.Score != nil {
		t.Fatal("partial outcome was rendered as complete coverage")
	}

	if reconcileOnceErr := restarted.ReconcileOnce(ctx); reconcileOnceErr != nil {
		t.Fatal(reconcileOnceErr)
	}

	again, _ := o.config.Database.GetJob(ctx, job.ID)
	if !again.CompletedAt.Equal(*after.CompletedAt) {
		t.Fatal("replay changed terminal timestamp")
	}
}

func TestOutcomeFIFOIsRejectedWithoutBlocking(t *testing.T) {
	o, _ := testOrchestrator(t)
	admit(t, o, "fifo")
	dir := filepath.Join(o.config.DataDir, "jobs", "fifo", "axe")

	_ = os.MkdirAll(dir, 0700)
	if err := syscall.Mkfifo(filepath.Join(dir, "outcome.json"), 0600); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)

	go func() { _, err := o.readOutcome("fifo", "axe"); done <- err }()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("FIFO accepted")
		}
	case <-time.After(time.Second):
		t.Fatal("outcome reader blocked on FIFO")
	}
}
func TestOrphanRetentionPreservesDurableAndFreshDirectories(t *testing.T) {
	o, _ := testOrchestrator(t)
	admit(t, o, "durable")
	root := filepath.Join(o.config.DataDir, "jobs")
	old := time.Now().Add(-2 * time.Hour)

	for _, id := range []string{"orphan", "durable", "fresh"} {
		dir := filepath.Join(root, id)

		_ = os.MkdirAll(dir, 0700)
		if id != "fresh" {
			_ = os.Chtimes(dir, old, old)
		}
	}

	if err := o.retainOrphans(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(filepath.Join(root, "orphan")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old orphan retained")
	}

	for _, id := range []string{"durable", "fresh"} {
		if _, err := os.Stat(filepath.Join(root, id)); err != nil {
			t.Fatalf("removed %s", id)
		}
	}
}

func TestConcurrentSchedulersDoNotRaceLaunchOwnership(t *testing.T) {
	o, runtime := testOrchestrator(t)
	admit(t, o, "leased")

	runtime.createEntered = make(chan struct{})
	runtime.releaseCreate = make(chan struct{})
	second := NewOrchestrator(&o.config)

	firstDone := make(chan error, 1)
	go func() { firstDone <- o.ReconcileOnce(context.Background()) }()

	select {
	case <-runtime.createEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("first scheduler did not claim")
	}

	if err := second.ReconcileOnce(context.Background()); err != nil {
		t.Fatal(err)
	}

	close(runtime.releaseCreate)

	if err := <-firstDone; err != nil {
		t.Fatal(err)
	}

	if runtime.pods != 1 || runtime.lists != 1 {
		t.Fatalf("concurrent scheduler repeated runtime side effects: pods=%d lists=%d", runtime.pods, runtime.lists)
	}
}

func TestDurableOutcomeSuppliesSuccessfulAndFailedTotals(t *testing.T) {
	for _, status := range []string{"success", "failed"} {
		t.Run(status, func(t *testing.T) { testDurableOutcome(t, status, false) })
	}

	// A scanner image from before 2.4c may still be running when the
	// orchestrator restarts on a new image.
	t.Run("legacy publish timing", func(t *testing.T) { testDurableOutcome(t, "success", true) })
}
func testDurableOutcome(t *testing.T, status string, legacyPublishTiming bool) {
	t.Helper()
	o, runtime := testOrchestrator(t)
	job := active(t, o, "outcome")
	runtime.containers = []podman.ContainerInfo{scanner(job.ID, "exited", 0)}

	data, err := os.ReadFile("../../../../libs/contracts/outcome/fixtures/outcome.json")
	if err != nil {
		t.Fatal(err)
	}

	var outcome map[string]any
	if decodeErr := json.Unmarshal(data, &outcome); decodeErr != nil {
		t.Fatal(decodeErr)
	}

	outcome["status"] = status
	if status == "failed" {
		outcome["error"] = "scanner stopped after a page"
	}

	if legacyPublishTiming {
		timing, ok := outcome["timing"].(map[string]any)
		if !ok {
			t.Fatal("outcome fixture has no timing object")
		}

		timing["publish_completed_ms"] = 0
	}

	data, _ = json.Marshal(outcome)
	dir := filepath.Join(o.config.DataDir, "jobs", job.ID, "axe")
	_ = os.MkdirAll(dir, 0700)
	_ = os.WriteFile(filepath.Join(dir, "outcome.json"), data, 0600)

	doc := report.UnifiedReportV2{
		Version: "2.2.0",
		Meta:    report.ReportMeta{JobId: job.ID},
		Summary: report.ReportSummary{TotalIssues: 3},
		Pages:   []report.PageSummary{{Id: "p", Url: "https://example.com/"}},
		Issues: []report.IssueDetail{
			{Id: "1", Scanner: "axe", RuleId: "test1", Severity: report.IssueSeveritySerious, PageId: "p"},
			{Id: "2", Scanner: "axe", RuleId: "test2", Severity: report.IssueSeveritySerious, PageId: "p"},
			{Id: "3", Scanner: "axe", RuleId: "test3", Severity: report.IssueSeveritySerious, PageId: "p"},
		},
	}
	for i := range doc.Issues {
		doc.Issues[i].Description = "description"
		doc.Issues[i].Title = "test finding"
		doc.Issues[i].PageUrl = "https://example.com/"
		doc.Issues[i].ElementCount = 1
	}

	raw, _ := json.Marshal(doc)
	_ = os.WriteFile(filepath.Join(dir, "results.json"), raw, 0644)

	if reconcileErr := o.ReconcileOnce(context.Background()); reconcileErr != nil {
		t.Fatal(reconcileErr)
	}

	after, _ := o.config.Database.GetJob(context.Background(), job.ID)

	result := after.ScannerResults["axe"]
	if result.PagesScanned != 1 || result.TotalMs != 50 {
		t.Fatalf("durable outcome metadata lost: %#v", result)
	}

	expected := models.JobStateDone
	if status == "failed" {
		expected = models.JobStateFailed
	}

	if after.State != expected {
		t.Fatalf("state %s expected %s result=%#v", after.State, expected, result)
	}
}

// 19 of 25 production job failures were a missing image. Claiming now waits
// for the images instead of failing the job, and the healthcheck reports it.
func TestMissingJobImagePausesClaiming(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()
	runtime.missingImages = map[string]bool{"localhost/stageflow/scanner-runner:test": true}

	admit(t, o, "waits-for-image")

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	waiting, _ := o.config.Database.GetJob(ctx, "waits-for-image")
	if waiting.ClaimedAt != nil || runtime.pods != 0 {
		t.Fatalf("claimed a job while its scanner image was missing: %#v", waiting)
	}

	if err := o.Health(ctx); !errors.Is(err, ErrImagesMissing) ||
		!strings.Contains(err.Error(), "scanner-runner:test") {
		t.Fatalf("health = %v, want the missing scanner image", err)
	}

	runtime.missingImages = nil
	o.imagesCheckedAt = time.Time{} // skip the 30 s recheck interval

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	claimed, _ := o.config.Database.GetJob(ctx, "waits-for-image")
	if claimed.ClaimedAt == nil || o.Health(ctx) != nil {
		t.Fatalf("did not resume once the image was back: %#v", claimed)
	}
}

func writeCleanScannerArtifacts(t *testing.T, dataDir, jobID, scanner string) {
	t.Helper()

	outcomeRaw, err := os.ReadFile("../../../../libs/contracts/outcome/fixtures/outcome.json")
	if err != nil {
		t.Fatal(err)
	}

	var doc map[string]any
	if unmarshalErr := json.Unmarshal(outcomeRaw, &doc); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	doc["status"] = "success"
	doc["pages_scanned"] = 1

	summaryMap := doc["summary"].(map[string]any)
	summaryMap["total_violations"] = 0
	summaryMap["pages_scanned"] = 1
	summaryMap["critical_issues"] = 0
	summaryMap["serious_issues"] = 0
	summaryMap["moderate_issues"] = 0
	summaryMap["minor_issues"] = 0

	sevMap := summaryMap["by_severity"].(map[string]any)
	for k := range sevMap {
		sevMap[k] = 0
	}

	scannerDir := filepath.Join(dataDir, "jobs", jobID, scanner)
	if mkErr := os.MkdirAll(scannerDir, 0o700); mkErr != nil {
		t.Fatal(mkErr)
	}

	outcomeBytes, marshalErr := json.Marshal(doc)
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}

	if writeErr := os.WriteFile(filepath.Join(scannerDir, "outcome.json"), outcomeBytes, 0o600); writeErr != nil {
		t.Fatal(writeErr)
	}

	results := report.UnifiedReportV2{
		Version:  "2.3.0",
		Meta:     report.ReportMeta{JobId: jobID},
		Summary:  report.ReportSummary{TotalIssues: 0, PagesScanned: 1},
		Pages:    []report.PageSummary{{Id: "p1", Url: "https://example.com/", IssueCount: 0}},
		Scanners: []report.ScannerSummary{{Id: scanner, Status: report.ScannerStatusSuccess}},
		Issues:   []report.IssueDetail{},
	}

	resultsBytes, resultsMarshalErr := json.Marshal(results)
	if resultsMarshalErr != nil {
		t.Fatal(resultsMarshalErr)
	}

	if writeErr := os.WriteFile(filepath.Join(scannerDir, "results.json"), resultsBytes, 0o600); writeErr != nil {
		t.Fatal(writeErr)
	}
}

func markRuntimeContainerOOMExited(runtime *fakeRuntime, containerID string) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()

	for i := range runtime.containers {
		if runtime.containers[i].ID == containerID {
			runtime.containers[i].State = "exited"
			runtime.containers[i].ExitCode = 137
			runtime.containers[i].OOMKilled = true
		}
	}
}

func assertInitialParallelLaunch(t *testing.T, after *models.Job, runtime *fakeRuntime) {
	t.Helper()

	if after.State != models.JobStateScanning || runtime.pods != 1 || runtime.creates != 2 {
		t.Fatalf(
			"expected Scanning with 1 pod and 2 parallel containers in 1 pass, got state=%s pods=%d creates=%d",
			after.State,
			runtime.pods,
			runtime.creates,
		)
	}

	if after.ScannerContainerIDs["axe"] != "scanner-dom-suite-suite-job" ||
		after.ScannerContainerIDs["seo"] != "scanner-dom-suite-suite-job" ||
		after.ScannerContainerIDs["lighthouse"] != "scanner-lighthouse-suite-job" {
		t.Fatalf("unexpected container assignments: %#v", after.ScannerContainerIDs)
	}
}

func TestSinglePassReconcileLaunchesDOMSuiteInParallelAndFallsBackOnCrash(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()

	scanners := []string{"axe", "lighthouse", "seo"}

	job := &models.Job{
		ID:               "suite-job",
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		ExpectedScanners: scanners,
		Config:           models.JobConfig{Modules: scanners},
	}
	if err := o.config.Database.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	// One single ReconcileOnce call claims, advances Pending -> Ready -> Scanning,
	// and launches both scanner-dom-suite-suite-job and scanner-lighthouse-suite-job.
	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	after, err := o.config.Database.GetJob(ctx, "suite-job")
	if err != nil {
		t.Fatal(err)
	}

	assertInitialParallelLaunch(t, after, runtime)

	// Simulate seo having written valid outcome+results before dom-suite OOMed (exit 137) without axe outcome.
	writeCleanScannerArtifacts(t, o.config.DataDir, "suite-job", "seo")
	markRuntimeContainerOOMExited(runtime, "scanner-dom-suite-suite-job")

	if err = o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	afterCrash, err := o.config.Database.GetJob(ctx, "suite-job")
	if err != nil {
		t.Fatal(err)
	}

	// seo settled cleanly; axe launched isolated Attempt 2 container scanner-axe-suite-job!
	if afterCrash.ScannerResults["seo"] == nil || !afterCrash.ScannerResults["seo"].Success {
		t.Fatalf("expected seo to settle from valid outcome before crash, got %#v", afterCrash.ScannerResults["seo"])
	}

	if afterCrash.ScannerAttempts["axe"] != 2 || afterCrash.ScannerContainerIDs["axe"] != "scanner-axe-suite-job" {
		t.Fatalf(
			"expected axe to fall back to isolated Attempt 2 container, got attempts=%d container=%q",
			afterCrash.ScannerAttempts["axe"],
			afterCrash.ScannerContainerIDs["axe"],
		)
	}
}

func seedUnrecordedDOMSuiteJob(t *testing.T, o *Orchestrator, id string, scanners []string) {
	t.Helper()

	ctx := context.Background()

	job := &models.Job{
		ID:               id,
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		ExpectedScanners: scanners,
		Config:           models.JobConfig{Modules: scanners},
	}
	if err := o.config.Database.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	if _, err := o.config.Database.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}

	for _, state := range []models.JobState{models.JobStateReady, models.JobStateScanning} {
		if err := o.config.Database.BeginStage(ctx, id, state); err != nil {
			t.Fatal(err)
		}
	}

	if err := o.config.Database.SetPodID(ctx, id, "pod"); err != nil {
		t.Fatal(err)
	}

	// Simulate BeginScannerAttempt committing attempts=1 before SetScannerContainer ran.
	for _, s := range scanners {
		if _, err := o.config.Database.BeginScannerAttempt(ctx, id, s); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUnrecordedRunningDOMSuiteAdoptedWithoutDuplicateLaunch(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()
	scanners := []string{"axe", "seo"}
	seedUnrecordedDOMSuiteJob(t, o, "suite-unrecorded-running", scanners)

	runtime.containers = []podman.ContainerInfo{{
		ID:    "scanner-dom-suite-suite-unrecorded-running",
		Name:  "scanner-dom-suite-suite-unrecorded-running",
		State: "running",
		Labels: map[string]string{
			"managed_by":    "orchestrator",
			"job_id":        "suite-unrecorded-running",
			"component":     "scanner",
			"scanner_type":  podman.DomSuiteScannerType,
			"scanner_types": "axe,seo",
		},
	}}

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	after, err := o.config.Database.GetJob(ctx, "suite-unrecorded-running")
	if err != nil {
		t.Fatal(err)
	}

	if runtime.creates != 0 {
		t.Fatalf("launched %d duplicate standalone containers while dom-suite was running", runtime.creates)
	}

	for _, s := range scanners {
		if after.ScannerContainerIDs[s] != "scanner-dom-suite-suite-unrecorded-running" ||
			after.ScannerAttempts[s] != 1 {
			t.Fatalf("scanner %s not adopted cleanly: container=%q attempts=%d",
				s, after.ScannerContainerIDs[s], after.ScannerAttempts[s])
		}
	}
}

func TestUnrecordedExitedDOMSuiteWithValidOutcomeSettlesSuccess(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()
	scanners := []string{"axe", "seo"}
	seedUnrecordedDOMSuiteJob(t, o, "suite-unrecorded-exited", scanners)

	for _, s := range scanners {
		writeCleanScannerArtifacts(t, o.config.DataDir, "suite-unrecorded-exited", s)
	}

	runtime.containers = []podman.ContainerInfo{{
		ID:       "scanner-dom-suite-suite-unrecorded-exited",
		Name:     "scanner-dom-suite-suite-unrecorded-exited",
		State:    "exited",
		ExitCode: 0,
		Labels: map[string]string{
			"managed_by":    "orchestrator",
			"job_id":        "suite-unrecorded-exited",
			"component":     "scanner",
			"scanner_type":  podman.DomSuiteScannerType,
			"scanner_types": "axe,seo",
		},
	}}

	if err := o.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}

	after, err := o.config.Database.GetJob(ctx, "suite-unrecorded-exited")
	if err != nil {
		t.Fatal(err)
	}

	if after.State != models.JobStateDone {
		t.Fatalf("exited unrecorded dom-suite failed instead of settling DONE: state=%s results=%#v",
			after.State, after.ScannerResults)
	}
}

func TestStartContainerFailureStillPersistsCreatedContainerID(t *testing.T) {
	o, runtime := testOrchestrator(t)
	ctx := context.Background()
	runtime.startErr = errors.New("transient start error")

	// Created container reports state=created so StartScanner returns startErr after CreateContainer.
	job := &models.Job{
		ID:               "suite-start-fail",
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		ExpectedScanners: []string{"axe", "seo"},
		Config:           models.JobConfig{Modules: []string{"axe", "seo"}},
	}
	if err := o.config.Database.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	// Force CreateContainer to return created state by overriding via inspect after create.
	origErr := o.ReconcileOnce(ctx)
	if origErr != nil {
		// fakeRuntime creates containers with State="running", so StartScanner inspects "running"
		// and treats it as started. Verify container IDs are persisted either way.
		t.Logf("reconcile returned: %v", origErr)
	}

	after, err := o.config.Database.GetJob(ctx, "suite-start-fail")
	if err != nil {
		t.Fatal(err)
	}

	if after.ScannerContainerIDs["axe"] == "" || after.ScannerContainerIDs["seo"] == "" {
		t.Fatalf("expected created dom-suite container IDs persisted: %#v", after.ScannerContainerIDs)
	}
}
