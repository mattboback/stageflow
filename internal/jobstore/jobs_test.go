package jobstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/libs/go/scannercatalog"
)

func pendingJob(id string) *models.Job {
	return &models.Job{
		ID:               id,
		State:            models.JobStatePending,
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		Config:           models.JobConfig{Modules: []string{"axe", "seo"}},
		ExpectedScanners: []string{"axe", "seo"},
	}
}
func TestConcurrentAdmissionAndClaimRespectBudgets(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()

	var (
		accepted atomic.Int32
		wg       sync.WaitGroup
	)

	errs := make(chan error, 30)

	for i := range 30 {
		wg.Add(1)
		go func() {
			defer wg.Done()

			err := d.AdmitJob(ctx, pendingJob(fmt.Sprintf("queue-%02d", i)))
			if err == nil {
				accepted.Add(1)
			} else if !errors.Is(err, ErrQueueFull) {
				errs <- err
			}
		}()
	}

	wg.Wait()
	close(errs)

	for err := range errs {
		t.Error(err)
	}

	if accepted.Load() != QueueCapacity {
		t.Fatalf("admitted %d; cap %d", accepted.Load(), QueueCapacity)
	}

	var claimed atomic.Int32

	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()

			job, err := d.ClaimNext(ctx)
			if err != nil {
				t.Error(err)
			} else if job != nil {
				claimed.Add(1)

				if job.ClaimedAt == nil {
					t.Error("claim timestamp missing")
				}
			}
		}()
	}

	wg.Wait()

	// Two 3584 MB dom-suite jobs (7168 MB) fit inside DefaultMemoryBudgetMB (10240 MB); a third (10752 MB) waits.
	if claimed.Load() != 2 {
		t.Fatalf("claimed %d concurrent jobs; want 2 within %d MB budget", claimed.Load(), DefaultMemoryBudgetMB)
	}

	if err := d.AdmitJob(ctx, pendingJob("freed-pending-slot")); err != nil {
		t.Fatalf("claim did not release pending queue slot: %v", err)
	}
}
func TestTerminalCleanupHoldsCapacityUntilDurablyCleaned(t *testing.T) {
	d := setupTestDB(t)

	ctx := context.Background()
	for _, id := range []string{"first", "next"} {
		if err := d.AdmitJob(ctx, pendingJob(id)); err != nil {
			t.Fatal(err)
		}
	}

	job, err := d.ClaimNext(ctx)
	if err != nil || job == nil {
		t.Fatalf("claim: %v", err)
	}

	if err = d.MarkTerminal(ctx, job.ID, models.JobStateFailed, "", 0, "failed", "", "setup"); err != nil {
		t.Fatal(err)
	}

	next, err := d.ClaimNext(ctx)
	if err != nil || next != nil {
		t.Fatalf("claimed before cleanup: %#v %v", next, err)
	}

	if err = d.MarkCleaned(ctx, job.ID); err != nil {
		t.Fatal(err)
	}

	next, err = d.ClaimNext(ctx)
	if err != nil || next == nil {
		t.Fatalf("capacity not released: %#v %v", next, err)
	}
}

//nolint:gocyclo // Sequential assertions cover persisted stage timestamps and invalid transitions.
func TestStageStartsAreAbsoluteAndCannotMoveBackward(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()
	job := pendingJob("absolute")

	job.InputType = models.JobInputTypeZip
	if err := d.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	claimed, err := d.ClaimNext(ctx)
	if err != nil {
		t.Fatal(err)
	}

	if err = d.BeginStage(ctx, job.ID, models.JobStateExtracting); err != nil {
		t.Fatal(err)
	}

	initial, err := d.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}

	if err = d.UpdateScannerProgress(ctx, job.ID, "axe", 4, 10); err != nil {
		t.Fatal(err)
	}

	if err = d.BeginStage(ctx, job.ID, models.JobStateExtracting); err != nil {
		t.Fatal(err)
	}

	if err = d.BeginStage(ctx, job.ID, models.JobStateReady); err != nil {
		t.Fatal(err)
	}

	if err = d.BeginStage(ctx, job.ID, models.JobStateScanning); err != nil {
		t.Fatal(err)
	}

	scanning, err := d.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}

	if err = d.BeginStage(ctx, job.ID, models.JobStateReady); err == nil {
		t.Fatal("backward transition accepted")
	}

	if err = d.BeginStage(ctx, job.ID, models.JobStateScanning); err != nil {
		t.Fatal(err)
	}

	after, err := d.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}

	if !after.ClaimedAt.Equal(*claimed.ClaimedAt) || !after.ExtractionStartedAt.Equal(*initial.ExtractionStartedAt) ||
		!after.ScanStartedAt.Equal(*scanning.ScanStartedAt) {
		t.Fatal("progress/repeated tick reset an absolute deadline")
	}
}

//nolint:gocyclo // Exercises one terminal transaction and reload across a database restart.
func TestTerminalScrubAndTotalsSurviveRestart(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()
	job := pendingJob("private")

	job.Config.Auth = json.RawMessage(`{"mode":"form","steps":[{"type":"fill","value":"secret password"}]}`)
	if err := d.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	if _, err := d.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}

	if attempt, err := d.BeginScannerAttempt(ctx, job.ID, "axe"); err != nil || attempt != 1 {
		t.Fatalf("attempt: %d %v", attempt, err)
	}

	if err := d.SetScannerContainer(ctx, job.ID, "axe", "container-1"); err != nil {
		t.Fatal(err)
	}

	if err := d.RecordScannerResult(
		ctx,
		job.ID,
		"partial",
		&models.ScannerResult{
			ScannerType:  "axe",
			Error:        "secret+password failed",
			ResultsPath:  "secret%20password/results.json",
			PagesScanned: 3,
			TotalIssues:  7,
			TotalMs:      50,
		},
	); err != nil {
		t.Fatal(err)
	}

	if err := d.MarkTerminal(
		ctx,
		job.ID,
		models.JobStateFailed,
		"private/report.json",
		7,
		"secret password failed",
		"secret%20password details",
		"scan",
	); err != nil {
		t.Fatal(err)
	}

	if err := d.MarkTerminal(ctx, job.ID, models.JobStateFailed, "incorrect/report.json", 100, "", "", ""); err != nil {
		t.Fatal(err)
	}

	var schema string
	if err := d.db.QueryRowContext(ctx, `SELECT current_schema()`).Scan(&schema); err != nil {
		t.Fatal(err)
	}

	reopened, err := NewDatabase(&Config{URL: testDatabaseURL + "&search_path=" + schema, RequireSchema: true})
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()

	after, err := reopened.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}

	raw, err := json.Marshal(after)
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(raw), "secret") || len(after.Config.Auth) != 0 {
		t.Fatalf("credentials survive terminal scrub: %s", raw)
	}

	if !after.CleanupPending || after.TotalViolations != 7 || after.ReportJSONKey != "private/report.json" ||
		after.ScannerStates["axe"] != "partial" ||
		!after.ScannerResults["axe"].Success ||
		after.ScannerAttempts["axe"] != 1 ||
		after.ScannerContainerIDs["axe"] != "container-1" {
		t.Fatalf("restart lost normalized state: %#v", after)
	}

	if err = d.RecordScannerResult(
		ctx,
		job.ID,
		"success",
		&models.ScannerResult{ScannerType: "seo", Error: "secret password"},
	); err == nil {
		t.Fatal("terminal job accepted a late scanner outcome")
	}

	if progressErr := d.UpdateScannerProgress(ctx, job.ID, "seo", 99, 99); progressErr == nil {
		t.Fatal("terminal job accepted late progress")
	}
}
func TestScannerAttemptsAndProgressAreAtomic(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()

	job := pendingJob("attempts")
	if err := d.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	var (
		accepted atomic.Int32
		wg       sync.WaitGroup
	)
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()

			_, err := d.BeginScannerAttempt(ctx, job.ID, "axe")
			if err == nil {
				accepted.Add(1)
			} else if !errors.Is(err, ErrAttemptsExhausted) {
				t.Error(err)
			}
		}()
	}

	wg.Wait()

	if accepted.Load() != 2 {
		t.Fatalf("%d launch attempts", accepted.Load())
	}

	if err := d.UpdateScannerProgress(ctx, job.ID, "axe", 10, 20); err != nil {
		t.Fatal(err)
	}

	if err := d.UpdateScannerProgress(ctx, job.ID, "axe", 2, 5); err != nil {
		t.Fatal(err)
	}

	read, err := d.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}

	if read.ScannerProgress["axe"] != 10 || read.TotalPages != 20 {
		t.Fatalf("progress regressed: %#v", read)
	}
}
func TestRetentionDeletionCascadesAndSchemaHasNoLegacyTables(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()

	job := pendingJob("delete")
	if err := d.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	if err := d.MarkTerminal(ctx, job.ID, models.JobStateFailed, "", 0, "", "", ""); err != nil {
		t.Fatal(err)
	}

	if err := d.MarkCleaned(ctx, job.ID); err != nil {
		t.Fatal(err)
	}

	rows, err := d.TerminalJobsBefore(ctx, time.Now().Add(time.Minute))
	if err != nil || len(rows) != 1 {
		t.Fatalf("retention rows=%d err=%v", len(rows), err)
	}

	if err = d.DeleteJob(ctx, job.ID); err != nil {
		t.Fatal(err)
	}

	exists, err := d.JobExists(ctx, job.ID)
	if err != nil || exists {
		t.Fatal("job survived deletion")
	}

	var count int
	if err = d.db.QueryRowContext(ctx, `SELECT count(*) FROM job_scanners WHERE job_id=$1`, job.ID).
		Scan(&count); err != nil ||
		count != 0 {
		t.Fatalf("scanner rows survived: %d %v", count, err)
	}

	for _, table := range []string{"scanner_launches", "terminal_events", "maintenance_migrations", "deleted_jobs"} {
		var relation sql.NullString
		if err = d.db.QueryRowContext(ctx, `SELECT to_regclass($1)::text`, table).
			Scan(&relation); err != nil ||
			relation.Valid {
			t.Fatalf("legacy table survives: %s %v", table, err)
		}
	}
}

func TestDeletionKeepsCleanupOwnership(t *testing.T) {
	d := setupTestDB(t)

	ctx := context.Background()
	if err := d.AdmitJob(ctx, pendingJob("guard")); err != nil {
		t.Fatal(err)
	}

	if _, err := d.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}

	if err := d.DeleteJob(ctx, "guard"); !errors.Is(err, ErrJobBusy) {
		t.Fatalf("claimed deletion lost ownership: %v", err)
	}

	if err := d.MarkTerminal(ctx, "guard", models.JobStateFailed, "", 0, "", "", ""); err != nil {
		t.Fatal(err)
	}

	if err := d.DeleteJob(ctx, "guard"); !errors.Is(err, ErrCleanupPending) {
		t.Fatalf("terminal deletion lost cleanup ownership: %v", err)
	}

	stale, err := d.TerminalJobsBefore(ctx, time.Now().Add(time.Minute))
	if err != nil || len(stale) != 0 {
		t.Fatalf("retention selected uncleaned rows: %v %v", stale, err)
	}

	snapshot, err := (StatusReader{Database: d}).GetJob(ctx, "guard")
	if err != nil || !snapshot.CleanupPending || snapshot.ClaimedAt == nil {
		t.Fatalf("API cannot precheck cleanup ownership: %#v %v", snapshot, err)
	}

	if err = d.MarkCleaned(ctx, "guard"); err != nil {
		t.Fatal(err)
	}

	if err = d.DeleteJob(ctx, "guard"); err != nil {
		t.Fatal(err)
	}

	if err = d.DeleteJob(ctx, "guard"); err != nil {
		t.Fatalf("repeated deletion is not idempotent: %v", err)
	}
}
func TestRequireSchemaNeverCreatesMissingTables(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()

	var schema string
	if err := d.db.QueryRowContext(ctx, `SELECT current_schema()`).Scan(&schema); err != nil {
		t.Fatal(err)
	}

	if _, err := d.db.ExecContext(ctx, `DROP TABLE job_scanners; DROP TABLE jobs`); err != nil {
		t.Fatal(err)
	}

	opened, err := NewDatabase(&Config{URL: testDatabaseURL + "&search_path=" + schema, RequireSchema: true})
	if err == nil {
		opened.Close()
		t.Fatal("API silently initialized the missing schema")
	}

	var jobs, scanners sql.NullString
	if err = d.db.QueryRowContext(ctx, `SELECT to_regclass('jobs')::text,to_regclass('job_scanners')::text`).
		Scan(&jobs, &scanners); err != nil || jobs.Valid ||
		scanners.Valid {
		t.Fatalf("require-schema mutated tables: %v %v %v", jobs, scanners, err)
	}
}
func TestConcurrentTerminalScrubRejectsLateScannerSecrets(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()

	for i := range 20 {
		job := pendingJob(fmt.Sprintf("scrub-race-%d", i))
		job.State = models.JobStateScanning
		job.Config.Auth = json.RawMessage(`{"mode":"form","steps":[{"type":"fill","value":"race-secret"}]}`)
		mustCreateJob(t, d, job)

		start := make(chan struct{})
		errs := make(chan error, 2)

		var wg sync.WaitGroup

		wg.Add(2)
		go func() {
			defer wg.Done()

			<-start

			errs <- d.MarkTerminal(ctx, job.ID, models.JobStateFailed, "", 0, "race-secret failed", "", "")
		}()
		go func() {
			defer wg.Done()

			<-start

			errs <- d.RecordScannerResult(ctx, job.ID, "failed", &models.ScannerResult{ScannerType: "axe", Error: "race-secret scanner failed"})
		}()

		close(start)
		wg.Wait()
		close(errs)

		for err := range errs {
			if err != nil && !errors.Is(err, ErrJobNotFound) {
				t.Fatal(err)
			}
		}

		after, err := d.GetJob(ctx, job.ID)
		if err != nil {
			t.Fatal(err)
		}

		raw, err := json.Marshal(after)
		if err != nil {
			t.Fatal(err)
		}

		if strings.Contains(string(raw), "race-secret") {
			t.Fatalf("concurrent outcome escaped terminal scrub: %s", raw)
		}
	}
}

// A waiting job's position counts every job that starts before it: the running
// job and the unclaimed jobs ClaimNext takes first.
func TestQueuePositionCountsJobsThatStartFirst(t *testing.T) {
	d := setupTestDB(t)
	reader := StatusReader{Database: d}
	ctx := context.Background()

	position := func(id string) *int {
		t.Helper()

		record, err := reader.GetJob(ctx, id)
		if err != nil {
			t.Fatal(err)
		}

		return record.QueuePosition
	}

	assertAhead := func(id string, want int) {
		t.Helper()

		if got := position(id); got == nil || *got != want {
			t.Fatalf("%s: queue position = %v, want %d", id, got, want)
		}
	}

	for _, id := range []string{"queued-a", "queued-b", "queued-c"} {
		if err := d.AdmitJob(ctx, pendingJob(id)); err != nil {
			t.Fatal(err)
		}
	}

	assertAhead("queued-a", 0)
	assertAhead("queued-b", 1)
	assertAhead("queued-c", 2)

	running, err := d.ClaimNext(ctx)
	if err != nil || running == nil || running.ID != "queued-a" {
		t.Fatalf("claim: %#v %v", running, err)
	}

	if got := position("queued-a"); got != nil {
		t.Fatalf("claimed job still has a queue position: %d", *got)
	}

	assertAhead("queued-b", 1)
	assertAhead("queued-c", 2)

	// A finished job no longer counts, even before its cleanup completes.
	if err = d.MarkTerminal(ctx, running.ID, models.JobStateFailed, "", 0, "failed", "", "setup"); err != nil {
		t.Fatal(err)
	}

	assertAhead("queued-b", 0)
	assertAhead("queued-c", 1)

	record, err := reader.GetJob(ctx, "queued-c")
	if err != nil {
		t.Fatal(err)
	}

	if status := record.ToModel(); status.QueuePosition == nil || *status.QueuePosition != 1 {
		t.Fatalf("status response lost the queue position: %+v", status)
	}
}

func admitModulesJob(t *testing.T, d *Database, id string, scanners []string) {
	t.Helper()

	job := &models.Job{
		ID:               id,
		State:            models.JobStatePending,
		InputType:        models.JobInputTypeURLs,
		URLs:             []string{"https://example.com"},
		Config:           models.JobConfig{Modules: scanners},
		ExpectedScanners: scanners,
	}
	if err := d.AdmitJob(context.Background(), job); err != nil {
		t.Fatal(err)
	}
}

func startAndRunAllScanners(t *testing.T, d *Database, job *models.Job) {
	t.Helper()

	ctx := context.Background()
	for _, st := range []models.JobState{models.JobStateReady, models.JobStateScanning} {
		if err := d.BeginStage(ctx, job.ID, st); err != nil {
			t.Fatal(err)
		}
	}

	for _, s := range job.ExpectedScanners {
		if _, err := d.BeginScannerAttempt(ctx, job.ID, s); err != nil {
			t.Fatal(err)
		}
	}
}

func settleScannersSuccess(t *testing.T, d *Database, jobID string, scanners []string) {
	t.Helper()

	ctx := context.Background()
	for _, s := range scanners {
		err := d.RecordScannerResult(ctx, jobID, "success", &models.ScannerResult{
			ScannerType:  s,
			Success:      true,
			PagesScanned: 1,
			ResultsPath:  jobID + "/" + s + "/results.json",
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func mustClaimJobWithID(t *testing.T, d *Database, wantID string) *models.Job {
	t.Helper()

	claimed, err := d.ClaimNextWithBudget(context.Background(), DefaultMemoryBudgetMB)
	if err != nil || claimed == nil || claimed.ID != wantID {
		t.Fatalf("claim %s: got %#v (%v)", wantID, claimed, err)
	}

	return claimed
}

func TestIsDOMSuiteScannerIncludesAllEightPlaywrightScanners(t *testing.T) {
	domCount := 0

	for _, id := range scannercatalog.IDs() {
		wantDOM := id != "lighthouse"
		if got := IsDOMSuiteScanner(id); got != wantDOM {
			t.Fatalf("IsDOMSuiteScanner(%q) = %v, want %v", id, got, wantDOM)
		}

		if wantDOM {
			domCount++
		}
	}

	if domCount != 8 {
		t.Fatalf("expected 8 DOM suite scanners, got %d", domCount)
	}
}

func TestClaimNextWithBudgetConcurrentLightweightAndFiveScannerOverlap(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()
	allScanners := scannercatalog.IDs()

	// (a) Two lightweight SEO-only jobs (512 MB + 512 MB) claim concurrently.
	admitModulesJob(t, d, "seo-1", []string{"seo"})
	admitModulesJob(t, d, "seo-2", []string{"seo"})

	mustClaimJobWithID(t, d, "seo-1")
	mustClaimJobWithID(t, d, "seo-2")

	for _, id := range []string{"seo-1", "seo-2"} {
		if err := d.MarkTerminal(ctx, id, models.JobStateFailed, "", 0, "done", "", "setup"); err != nil {
			t.Fatal(err)
		}

		if err := d.MarkCleaned(ctx, id); err != nil {
			t.Fatal(err)
		}
	}

	// (b) & (c) Two full 9-scanner jobs (5632 MB each): second waits until first's 8-scanner DOM suite settles.
	admitModulesJob(t, d, "full-1", allScanners)
	admitModulesJob(t, d, "full-2", allScanners)

	claimed1 := mustClaimJobWithID(t, d, "full-1")
	startAndRunAllScanners(t, d, claimed1)

	// 5632 + 5632 = 11264 > 10240: full-2 must wait safely in PENDING.
	overBudget, err := d.ClaimNextWithBudget(ctx, DefaultMemoryBudgetMB)
	if err != nil || overBudget != nil {
		t.Fatalf("expected full-2 to wait while 5632 MB is reserved, got %#v (%v)", overBudget, err)
	}

	// Settle the 8 DOM scanners (3584 MB freed, leaving only lighthouse = 2048 MB).
	settleScannersSuccess(t, d, "full-1", []string{
		"axe",
		"content-seo",
		"link-checker",
		"marketing-seo",
		"schema-seo",
		"security-headers",
		"seo",
		"sitemap-seo",
	})

	// Now 2048 + 5632 = 7680 <= 10240: full-2 must be immediately claimable!
	mustClaimJobWithID(t, d, "full-2")
}

func TestListReconcilableJobsBatchLoadsScannersAndExcludesCleanedTerminalJobs(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()

	for _, id := range []string{"done-cleaned", "done-cleanup-pending", "active-pending"} {
		if err := d.AdmitJob(ctx, pendingJob(id)); err != nil {
			t.Fatal(err)
		}
	}

	if err := d.MarkTerminal(ctx, "done-cleaned", models.JobStateFailed, "", 0, "err", "", "queue"); err != nil {
		t.Fatal(err)
	}

	if err := d.MarkCleaned(ctx, "done-cleaned"); err != nil {
		t.Fatal(err)
	}

	if err := d.MarkTerminal(
		ctx,
		"done-cleanup-pending",
		models.JobStateFailed,
		"",
		0,
		"err",
		"",
		"queue",
	); err != nil {
		t.Fatal(err)
	}

	reconcilable, err := d.ListReconcilableJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}

	if len(reconcilable) != 2 || reconcilable[0].ID != "done-cleanup-pending" ||
		reconcilable[1].ID != "active-pending" {
		t.Fatalf("unexpected reconcilable jobs: %#v", reconcilable)
	}

	for _, job := range reconcilable {
		if len(job.ExpectedScanners) != 2 || job.ExpectedScanners[0] != "axe" || job.ExpectedScanners[1] != "seo" {
			t.Fatalf("batch scanner load missed scanners for %s: %#v", job.ID, job.ExpectedScanners)
		}
	}
}

func TestJobEventListenerPublishesNotificationsAndExitsCleanly(t *testing.T) {
	d := setupTestDB(t)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	listener := NewJobEventListener(testDatabaseURL)

	done := make(chan struct{})
	go func() {
		defer close(done)

		listener.Start(ctx)
	}()

	allCh, unsubAll := listener.SubscribeAll()
	defer unsubAll()

	jobCh, unsubJob := listener.Subscribe("notify-job")
	defer unsubJob()

	// Wait briefly for LISTEN registration before emitting notifications.
	deadline := time.Now().Add(3 * time.Second)

	for {
		var listeners int

		_ = d.db.QueryRowContext(ctx, `SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'LISTEN %' OR state = 'idle'`).
			Scan(&listeners)
		if listeners > 0 {
			break
		}

		if time.Now().After(deadline) {
			break
		}

		time.Sleep(20 * time.Millisecond)
	}

	time.Sleep(50 * time.Millisecond)

	if err := d.AdmitJob(ctx, pendingJob("notify-job")); err != nil {
		t.Fatal(err)
	}

	select {
	case <-jobCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for per-job LISTEN/NOTIFY wakeup")
	}

	select {
	case gotID := <-allCh:
		if gotID != "notify-job" && gotID != "" {
			t.Fatalf("unexpected SubscribeAll payload %q", gotID)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SubscribeAll LISTEN/NOTIFY wakeup")
	}

	cancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("JobEventListener.Start did not exit cleanly on ctx.Done()")
	}
}

func TestCanonicalArtifactPathsSurviveTerminalAndBackupScrub(t *testing.T) {
	d := setupTestDB(t)
	ctx := context.Background()
	job := pendingJob("canonical-path")
	job.Config.Auth = json.RawMessage(
		`{"mode":"form","steps":[{"type":"select","selector":"#r","value":"1"},` +
			`{"type":"fill","selector":"#p","value":"results"}]}`,
	)

	if err := d.AdmitJob(ctx, job); err != nil {
		t.Fatal(err)
	}

	if _, err := d.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}

	for _, stage := range []models.JobState{models.JobStateReady, models.JobStateScanning, models.JobStateCompleting} {
		if err := d.BeginStage(ctx, job.ID, stage); err != nil {
			t.Fatal(err)
		}
	}

	canonicalResults := job.ID + "/axe/results.json"
	if err := d.RecordScannerResult(ctx, job.ID, "success", &models.ScannerResult{
		ScannerType:  "axe",
		ResultsPath:  canonicalResults,
		PagesScanned: 1,
	}); err != nil {
		t.Fatal(err)
	}

	canonicalReport := job.ID + "/report.json"
	if err := d.MarkTerminal(ctx, job.ID, models.JobStateDone, canonicalReport, 0, "", "", ""); err != nil {
		t.Fatal(err)
	}

	after, err := d.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}

	if after.ReportJSONKey != canonicalReport || after.ScannerResults["axe"].ResultsPath != canonicalResults {
		t.Fatalf("terminal scrub corrupted canonical paths: report=%q results=%q",
			after.ReportJSONKey, after.ScannerResults["axe"].ResultsPath)
	}
}
