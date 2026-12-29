package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/mattboback/stageflow/internal/artifacts"
	"github.com/mattboback/stageflow/internal/jobstore"
	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/services/orchestrator/internal/podman"
)

// suiteFallbackContainerMarker is persisted in job_scanners.container_id when
// an Attempt 1 dom-suite container fails and the scanner must fall back to an
// isolated Attempt 2 container. Keeping it distinct from "" lets reconciliation
// adopt an unrecorded Attempt 1 dom-suite container without re-adopting an
// already-failed one.
const suiteFallbackContainerMarker = "fallback:attempt-2"

// ReconcileOnce is also boot recovery: every side effect can be retried from
// durable rows and atomic scanner files.
func (o *Orchestrator) ReconcileOnce(ctx context.Context) error {
	o.tickMu.Lock()
	defer o.tickMu.Unlock()

	return o.config.Database.WithReconcileLease(ctx, o.reconcileDurable)
}

//nolint:gocognit,gocyclo // One durable tick orders cleanup, observation, expiry and admission under a database lease.
func (o *Orchestrator) reconcileDurable(ctx context.Context) error {
	jobs, err := o.config.Database.ListReconcilableJobs(ctx)
	if err != nil {
		return err
	}

	now := time.Now()

	for _, job := range jobs {
		if job.State.IsTerminal() && job.CleanupPending {
			if markCleanedErr := o.tryCleanupTerminal(ctx, job); markCleanedErr != nil {
				return markCleanedErr
			}
		}
	}

	var errs []error

	containers, observationErr := o.config.PodmanClient.ListJobContainers(ctx)
	if observationErr != nil {
		errs = append(errs, fmt.Errorf("observe job containers: %w", observationErr))
	}

	for _, job := range jobs {
		if job.State.IsTerminal() {
			continue
		}

		if expired, stage := o.expired(job, now); expired {
			var failErr error
			if observationErr == nil {
				failErr = o.failAndCleanup(ctx, job, stage, stage+" exceeded its absolute deadline")
			} else {
				failErr = o.fail(ctx, job, stage, stage+" exceeded its absolute deadline")
			}

			if failErr != nil {
				errs = append(errs, failErr)
			}

			continue
		}

		// Durable deadlines and retention remain enforceable while Podman is
		// unavailable. Observation and new launches require a complete listing.
		if observationErr != nil || job.ClaimedAt == nil {
			continue
		}

		if reconcileJobErr := o.reconcileJob(ctx, job, containers); reconcileJobErr != nil {
			errs = append(errs, fmt.Errorf("job %s: %w", job.ID, reconcileJobErr))
		}
	}

	// Claim as many queued jobs as fit inside the host memory budget in one pass.
	if observationErr == nil {
		for range jobstore.QueueCapacity + 1 {
			claimed, claimErr := o.claimNext(ctx, containers)
			if claimErr != nil {
				errs = append(errs, claimErr)
				break
			}

			if !claimed {
				break
			}
		}
	}

	if o.lastRetention.IsZero() || now.Sub(o.lastRetention) >= 10*time.Minute {
		if retainErr := o.retain(ctx, now); retainErr != nil {
			errs = append(errs, retainErr)
		} else {
			o.lastRetention = now
		}
	}

	return errors.Join(errs...)
}

func (o *Orchestrator) tryCleanupTerminal(ctx context.Context, job *models.Job) error {
	if cleanupJobErr := o.cleanupJob(ctx, job); cleanupJobErr != nil {
		slog.Warn("Terminal cleanup will retry", "job_id", job.ID, "error", cleanupJobErr)
		return nil
	}

	if markCleanedErr := o.config.Database.MarkCleaned(ctx, job.ID); markCleanedErr != nil &&
		!errors.Is(markCleanedErr, jobstore.ErrJobNotFound) {
		return markCleanedErr
	}

	job.CleanupPending = false

	return nil
}

func (o *Orchestrator) failAndCleanup(ctx context.Context, job *models.Job, stage, message string) error {
	if err := o.fail(ctx, job, stage, message); err != nil {
		return err
	}

	job.State = models.JobStateFailed
	job.CleanupPending = true

	return o.tryCleanupTerminal(ctx, job)
}

func (o *Orchestrator) expired(job *models.Job, now time.Time) (bool, string) {
	if job.ClaimedAt == nil {
		return now.Sub(job.CreatedAt) >= o.config.QueueTimeout, "queue"
	}

	switch job.State {
	case models.JobStatePending, models.JobStateReady:
		return now.Sub(*job.ClaimedAt) >= o.config.SetupTimeout, "setup"
	case models.JobStateExtracting:
		start := job.ClaimedAt
		if job.ExtractionStartedAt != nil {
			start = job.ExtractionStartedAt
		}

		return now.Sub(*start) >= o.config.ExtractionTimeout, "extraction"
	case models.JobStateScanning:
		start := job.ClaimedAt
		if job.ScanStartedAt != nil {
			start = job.ScanStartedAt
		}

		return now.Sub(*start) >= o.config.ScanTimeout, "scanning"
	case models.JobStateDone, models.JobStateFailed:
		return false, ""
	case models.JobStateCompleting:
		start := job.ClaimedAt
		if job.ScanStartedAt != nil {
			start = job.ScanStartedAt
		}

		return now.Sub(*start) >= o.config.ScanTimeout+o.config.SetupTimeout, "aggregation"
	}

	return false, ""
}

func (o *Orchestrator) stageContext(ctx context.Context, job *models.Job) (context.Context, context.CancelFunc) {
	if job.ClaimedAt == nil {
		return context.WithCancel(ctx)
	}

	start, timeout := job.ClaimedAt, o.config.SetupTimeout
	switch job.State {
	case models.JobStateExtracting:
		timeout = o.config.ExtractionTimeout

		if job.ExtractionStartedAt != nil {
			start = job.ExtractionStartedAt
		}
	case models.JobStateScanning, models.JobStateCompleting:
		timeout = o.config.ScanTimeout

		if job.ScanStartedAt != nil {
			start = job.ScanStartedAt
		}

		if job.State == models.JobStateCompleting {
			timeout += o.config.SetupTimeout
		}
	case models.JobStatePending, models.JobStateReady, models.JobStateDone, models.JobStateFailed:
	}

	return context.WithDeadline(ctx, start.Add(timeout))
}

func (o *Orchestrator) reconcileJob(
	parentCtx context.Context,
	job *models.Job,
	containers []podman.ContainerInfo,
) error {
	err := o.reconcileJobStage(parentCtx, job, containers)
	if err != nil && parentCtx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		if expired, stage := o.expired(job, time.Now()); expired {
			return o.failAndCleanup(parentCtx, job, stage, stage+" exceeded its absolute deadline")
		}
	}

	return err
}

func (o *Orchestrator) ensureJobPod(ctx context.Context, job *models.Job) error {
	if job.PodID != "" {
		return nil
	}

	podID, err := o.runtime.CreateJobPod(ctx, job)
	if err != nil {
		return err
	}

	if setPodIDErr := o.config.Database.SetPodID(ctx, job.ID, podID); setPodIDErr != nil {
		return setPodIDErr
	}

	job.PodID = podID

	return nil
}

func (o *Orchestrator) enterScanningAndReconcile(
	parentCtx, stageCtx context.Context,
	job *models.Job,
	containers []podman.ContainerInfo,
) error {
	if err := o.config.Database.BeginStage(stageCtx, job.ID, models.JobStateScanning); err != nil {
		return err
	}

	now := time.Now().UTC()
	if job.ScanStartedAt == nil {
		job.ScanStartedAt = &now
	}

	job.State = models.JobStateScanning

	scanCtx, cancelScan := o.stageContext(parentCtx, job)
	defer cancelScan()

	return o.reconcileScanning(scanCtx, job, containers)
}

func (o *Orchestrator) reconcilePendingJob(
	parentCtx, setupCtx context.Context,
	job *models.Job,
	containers []podman.ContainerInfo,
) error {
	if job.InputType == models.JobInputTypeZip {
		if err := o.config.Database.BeginStage(setupCtx, job.ID, models.JobStateExtracting); err != nil {
			return err
		}

		now := time.Now().UTC()
		if job.ExtractionStartedAt == nil {
			job.ExtractionStartedAt = &now
		}

		job.State = models.JobStateExtracting

		extractCtx, cancelExtract := o.stageContext(parentCtx, job)
		defer cancelExtract()

		return o.prepareExtracted(parentCtx, extractCtx, job, containers)
	}

	if err := o.config.Database.BeginStage(setupCtx, job.ID, models.JobStateReady); err != nil {
		return err
	}

	job.State = models.JobStateReady

	return o.enterScanningAndReconcile(parentCtx, setupCtx, job, containers)
}

func (o *Orchestrator) reconcileJobStage(
	parentCtx context.Context,
	job *models.Job,
	containers []podman.ContainerInfo,
) error {
	setupCtx, cancelSetup := o.stageContext(parentCtx, job)
	defer cancelSetup()

	if err := o.ensureJobPod(setupCtx, job); err != nil {
		return err
	}

	switch job.State {
	case models.JobStatePending:
		return o.reconcilePendingJob(parentCtx, setupCtx, job, containers)
	case models.JobStateReady:
		return o.enterScanningAndReconcile(parentCtx, setupCtx, job, containers)
	case models.JobStateExtracting:
		return o.prepareExtracted(parentCtx, setupCtx, job, containers)
	case models.JobStateScanning:
		return o.reconcileScanning(setupCtx, job, containers)
	case models.JobStateCompleting:
		return o.aggregate(setupCtx, job)
	case models.JobStateDone, models.JobStateFailed:
		return nil
	}

	return nil
}

func (o *Orchestrator) finalizeExtractedProvenance(
	parentCtx, ctx context.Context,
	job *models.Job,
	data []byte,
	containers []podman.ContainerInfo,
) error {
	var provenance struct {
		JobID string            `json:"job_id"`
		Pages []json.RawMessage `json:"pages"`
	}
	if decodeErr := json.Unmarshal(
		data,
		&provenance,
	); decodeErr != nil || provenance.JobID != job.ID || len(provenance.Pages) == 0 ||
		len(provenance.Pages) > maxJobPages {
		return o.failAndCleanup(ctx, job, "extraction", "extractor published invalid page coverage")
	}

	if writeErr := o.config.Files.Write(ctx, job.ID+"/provenance.json", bytes.NewReader(data)); writeErr != nil {
		return writeErr
	}

	if len(job.ExpectedScanners) > 0 {
		if updateErr := o.config.Database.UpdateScannerProgress(
			ctx,
			job.ID,
			job.ExpectedScanners[0],
			0,
			len(provenance.Pages),
		); updateErr != nil {
			return updateErr
		}

		job.TotalPages = len(provenance.Pages)
	}

	if beginStageErr := o.config.Database.BeginStage(ctx, job.ID, models.JobStateReady); beginStageErr != nil {
		return beginStageErr
	}

	job.State = models.JobStateReady

	return o.enterScanningAndReconcile(parentCtx, ctx, job, containers)
}

func (o *Orchestrator) prepareExtracted(
	parentCtx, ctx context.Context,
	job *models.Job,
	containers []podman.ContainerInfo,
) error {
	container := findContainer(containers, job.ID, "extraction-worker", "")
	if container != nil && terminalContainer(container) {
		return o.failAndCleanup(ctx, job, "extraction", "extractor stopped before the audit completed")
	}

	root, err := os.OpenRoot(filepath.Join(o.config.DataDir, "jobs", job.ID))
	if errors.Is(err, os.ErrNotExist) {
		if container == nil {
			_, startErr := o.runtime.StartExtractionWorker(ctx, job, job.PodID)
			return startErr
		}

		return nil
	}

	if err != nil {
		return err
	}

	data, readErr := readBounded(root, ".provenance/provenance.json", artifacts.MaxArtifactBytes)
	_ = root.Close()

	if readErr == nil {
		return o.finalizeExtractedProvenance(parentCtx, ctx, job, data, containers)
	}

	if !errors.Is(readErr, os.ErrNotExist) {
		return readErr
	}

	if container == nil {
		_, startErr := o.runtime.StartExtractionWorker(ctx, job, job.PodID)
		return startErr
	}

	return nil
}

func (o *Orchestrator) reconcileScanning(
	ctx context.Context,
	job *models.Job,
	containers []podman.ContainerInfo,
) error {
	if job.InputType == models.JobInputTypeZip {
		extractor := findContainer(containers, job.ID, "extraction-worker", "")
		if extractor != nil && terminalContainer(extractor) {
			return o.failAndCleanup(ctx, job, "scanning", "static server stopped after readiness")
		}
	}

	if job.ScannerAttempts == nil {
		job.ScannerAttempts = make(map[string]int)
	}

	if job.ScannerContainerIDs == nil {
		job.ScannerContainerIDs = make(map[string]string)
	}

	inspected := make(map[string]*podman.ContainerInfo)
	startedIDs := make(map[string]bool)

	var toLaunch []string

	for _, name := range job.ExpectedScanners {
		if job.ScannerResults[name] != nil {
			continue
		}

		needsLaunch, err := o.observeScanner(ctx, job, name, containers, inspected, startedIDs)
		if err != nil {
			return err
		}

		if needsLaunch {
			toLaunch = append(toLaunch, name)
		}
	}

	if len(toLaunch) > 0 {
		if err := o.launchExecutionUnits(ctx, job, toLaunch, containers); err != nil {
			return err
		}
	}

	refreshed, err := o.config.Database.GetJob(ctx, job.ID)
	if err != nil {
		return err
	}

	if len(refreshed.CompletedScanners) != len(refreshed.ExpectedScanners) {
		return nil
	}

	if beginStageErr := o.config.Database.BeginStage(ctx, job.ID, models.JobStateCompleting); beginStageErr != nil {
		return beginStageErr
	}

	return o.aggregate(ctx, refreshed)
}

func (o *Orchestrator) adoptRunningScannerContainer(
	ctx context.Context,
	job *models.Job,
	name string,
	container *podman.ContainerInfo,
	startedIDs map[string]bool,
) error {
	// A create response or database write may have been lost. The labeled
	// container proves the launch happened; adopt it without consuming an attempt.
	if job.ScannerContainerIDs[name] != container.ID {
		if err := o.config.Database.SetScannerContainer(ctx, job.ID, name, container.ID); err != nil {
			return err
		}

		job.ScannerContainerIDs[name] = container.ID
	}

	state := string(container.State)
	if (state == "created" || state == "configured") && !startedIDs[container.ID] {
		startedIDs[container.ID] = true
		if err := o.config.PodmanClient.StartContainer(ctx, container.ID); err != nil {
			return err
		}
	}

	return nil
}

func (o *Orchestrator) observeScanner(
	ctx context.Context,
	job *models.Job,
	name string,
	containers []podman.ContainerInfo,
	inspected map[string]*podman.ContainerInfo,
	startedIDs map[string]bool,
) (bool, error) {
	container := findScannerContainer(containers, job, name)

	recordedID := job.ScannerContainerIDs[name]
	if container == nil && recordedID != "" && recordedID != suiteFallbackContainerMarker {
		recovered, err := o.recoverScanner(ctx, job, name)
		if err != nil || recovered == nil {
			return false, err
		}

		container = recovered
	}

	if err := o.readProgress(ctx, job, name); err != nil {
		slog.Debug("Scanner progress unavailable", "job_id", job.ID, "scanner", name, "error", err)
	}

	outcome, outcomeErr := o.readOutcome(job.ID, name)

	if container != nil && terminalContainer(container) {
		if isDOMSuiteContainer(container) {
			return o.settleDOMSuiteScanner(ctx, job, name, container, outcome, outcomeErr, inspected)
		}

		return false, o.settleScanner(ctx, job, name, container, outcome, outcomeErr, inspected)
	}

	if container != nil {
		return false, o.adoptRunningScannerContainer(ctx, job, name, container, startedIDs)
	}

	if outcomeErr == nil {
		return false, o.recordFailed(ctx, job, name, "scanner exit status is unavailable")
	}

	if !errors.Is(outcomeErr, os.ErrNotExist) {
		return false, o.recordFailed(ctx, job, name, "scanner outcome is malformed or exceeds its limit")
	}

	return true, nil
}

func (o *Orchestrator) planExecutionUnitsForLaunch(
	ctx context.Context,
	job *models.Job,
	toLaunch []string,
) ([]*podman.ScannerLaunchPlan, error) {
	plans, err := o.planner.PlanExecutionUnits(ctx, job, toLaunch, job.ScannerAttempts)
	if err == nil {
		return plans, nil
	}

	// Isolate per-scanner configuration errors rather than aborting sibling scanners.
	plans = nil

	for _, name := range toLaunch {
		plan, planErr := o.planner.Plan(ctx, job, name)
		if planErr != nil {
			if recErr := o.recordFailed(ctx, job, name, "scanner configuration is invalid"); recErr != nil {
				return nil, recErr
			}

			continue
		}

		plans = append(plans, plan)
	}

	return plans, nil
}

func (o *Orchestrator) reservePlanAttempts(
	ctx context.Context,
	job *models.Job,
	plan *podman.ScannerLaunchPlan,
) ([]string, error) {
	activeScanners := make([]string, 0, len(plan.Scanners))

	for _, s := range plan.Scanners {
		attempt, attemptErr := o.config.Database.BeginScannerAttempt(ctx, job.ID, s)
		if attemptErr != nil {
			if errors.Is(attemptErr, jobstore.ErrAttemptsExhausted) {
				if recErr := o.recordFailed(
					ctx,
					job,
					s,
					"scanner could not be launched after two attempts",
				); recErr != nil {
					return nil, recErr
				}

				continue
			}

			return nil, attemptErr
		}

		job.ScannerAttempts[s] = attempt
		activeScanners = append(activeScanners, s)
	}

	return activeScanners, nil
}

func (o *Orchestrator) startExecutionUnit(
	ctx context.Context,
	job *models.Job,
	plan *podman.ScannerLaunchPlan,
) error {
	launched, startErr := o.runtime.StartScanner(ctx, job, plan)
	if launched != nil && launched.ContainerID != "" {
		for _, s := range plan.Scanners {
			if setErr := o.config.Database.SetScannerContainer(ctx, job.ID, s, launched.ContainerID); setErr != nil {
				return errors.Join(startErr, setErr)
			}
		}
	}

	if startErr != nil {
		return startErr
	}

	return nil
}

func (o *Orchestrator) launchExecutionUnits(
	ctx context.Context,
	job *models.Job,
	toLaunch []string,
	containers []podman.ContainerInfo,
) error {
	plans, err := o.planExecutionUnitsForLaunch(ctx, job, toLaunch)
	if err != nil || len(plans) == 0 {
		return err
	}

	if err = o.runtime.PrepareJobWorkspace(ctx, job); err != nil {
		return err
	}

	launchable := make([]*podman.ScannerLaunchPlan, 0, len(plans))

	for _, plan := range plans {
		activeScanners, reserveErr := o.reservePlanAttempts(ctx, job, plan)
		if reserveErr != nil {
			return reserveErr
		}

		if len(activeScanners) == 0 {
			continue
		}

		plan.Scanners = activeScanners
		plan.WorkspacePrepared = true
		plan.KnownAbsent = findContainerByName(containers, plan.Name) == nil
		launchable = append(launchable, plan)
	}

	var (
		wg   sync.WaitGroup
		mu   sync.Mutex
		errs []error
	)

	for _, plan := range launchable {
		wg.Add(1)

		go func(p *podman.ScannerLaunchPlan) {
			defer wg.Done()

			if startErr := o.startExecutionUnit(ctx, job, p); startErr != nil {
				mu.Lock()

				errs = append(errs, startErr)
				mu.Unlock()
			}
		}(plan)
	}

	wg.Wait()

	return errors.Join(errs...)
}

func (o *Orchestrator) recordFailed(ctx context.Context, job *models.Job, name, message string) error {
	return o.config.Database.RecordScannerResult(
		ctx,
		job.ID,
		"failed",
		&models.ScannerResult{ScannerType: name, Error: message},
	)
}

func (o *Orchestrator) aggregate(ctx context.Context, job *models.Job) error {
	successful := false
	for _, result := range job.ScannerResults {
		successful = successful || result.Success
	}

	if !successful {
		return o.failAndCleanup(ctx, job, "scanning", "all scanners failed")
	}

	key, totalIssues, err := o.aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		return err
	}

	if err = o.config.Database.MarkTerminal(
		ctx,
		job.ID,
		models.JobStateDone,
		key,
		totalIssues,
		"",
		"",
		"",
	); err != nil {
		return err
	}

	job.State = models.JobStateDone
	job.CleanupPending = true

	return o.tryCleanupTerminal(ctx, job)
}

func containerLabels(container *podman.ContainerInfo) map[string]string {
	if container == nil {
		return nil
	}

	if len(container.Labels) > 0 {
		return container.Labels
	}

	return container.Config.Labels
}

func isDOMSuiteContainer(container *podman.ContainerInfo) bool {
	return containerLabels(container)["scanner_type"] == podman.DomSuiteScannerType
}

func containsCSVToken(csv, target string) bool {
	for _, token := range strings.Split(csv, ",") {
		if strings.TrimSpace(token) == target {
			return true
		}
	}

	return false
}

func matchesSuiteScannerLabels(labels map[string]string, jobID, scanner string) bool {
	return labels["managed_by"] == "orchestrator" &&
		labels["job_id"] == jobID &&
		labels["component"] == "scanner" &&
		labels["scanner_type"] == podman.DomSuiteScannerType &&
		containsCSVToken(labels["scanner_types"], scanner)
}

func matchesScannerLabels(labels map[string]string, jobID, scanner string) bool {
	if labels["managed_by"] == "orchestrator" && labels["job_id"] == jobID && labels["component"] == "scanner" &&
		labels["scanner_type"] == scanner {
		return true
	}

	return matchesSuiteScannerLabels(labels, jobID, scanner)
}

func findRecordedScannerContainer(
	containers []podman.ContainerInfo,
	jobID, scanner, recordedID string,
) *podman.ContainerInfo {
	if recordedID == "" {
		return nil
	}

	for i := range containers {
		c := &containers[i]
		if c.ID == recordedID && matchesScannerLabels(containerLabels(c), jobID, scanner) {
			return c
		}
	}

	return nil
}

func findScannerContainer(containers []podman.ContainerInfo, job *models.Job, scanner string) *podman.ContainerInfo {
	recordedID := job.ScannerContainerIDs[scanner]
	if recordedID != suiteFallbackContainerMarker {
		if recorded := findRecordedScannerContainer(containers, job.ID, scanner, recordedID); recorded != nil {
			return recorded
		}
	}

	// Prefer a dedicated per-scanner container over an earlier exited dom-suite container.
	if standalone := findContainer(containers, job.ID, "scanner", scanner); standalone != nil {
		return standalone
	}

	// Adopt an unrecorded Attempt 1 dom-suite container (attempts 0 or 1 with no
	// recorded container ID). Explicit Attempt 2 fallbacks record
	// suiteFallbackContainerMarker so an exited dom-suite is not re-adopted.
	if job.ScannerAttempts[scanner] > 1 || recordedID != "" {
		return nil
	}

	for i := range containers {
		c := &containers[i]
		if matchesSuiteScannerLabels(containerLabels(c), job.ID, scanner) {
			return c
		}
	}

	return nil
}

func findContainerByName(containers []podman.ContainerInfo, name string) *podman.ContainerInfo {
	for i := range containers {
		c := &containers[i]

		trimmed := strings.TrimPrefix(c.Name, "/")
		if trimmed == name || c.ID == name {
			return c
		}
	}

	return nil
}

func findContainer(containers []podman.ContainerInfo, jobID, component, scanner string) *podman.ContainerInfo {
	for index := range containers {
		container := &containers[index]
		labels := containerLabels(container)

		if labels["managed_by"] == "orchestrator" && labels["job_id"] == jobID && labels["component"] == component &&
			(scanner == "" || labels["scanner_type"] == scanner) {
			return container
		}
	}

	return nil
}

func terminalContainer(container *podman.ContainerInfo) bool {
	state := strings.ToLower(string(container.State))
	return state == "exited" || state == "stopped" || state == "dead"
}

func (o *Orchestrator) inspectContainerCached(
	ctx context.Context,
	containerID string,
	cache map[string]*podman.ContainerInfo,
) (*podman.ContainerInfo, error) {
	if cached, ok := cache[containerID]; ok {
		return cached, nil
	}

	info, err := o.config.PodmanClient.InspectContainer(ctx, containerID)
	if err != nil {
		return nil, err
	}

	cache[containerID] = info

	return info, nil
}

func (o *Orchestrator) settleDOMSuiteScanner(
	ctx context.Context,
	job *models.Job,
	name string,
	container *podman.ContainerInfo,
	outcome *scannerOutcome,
	outcomeErr error,
	inspected map[string]*podman.ContainerInfo,
) (bool, error) {
	info, err := o.inspectContainerCached(ctx, container.ID, inspected)
	if err != nil {
		if podman.IsNotFound(err) {
			return o.prepareSuiteFallbackOrFail(
				ctx,
				job,
				name,
				"previously launched dom-suite container disappeared",
				outcome,
			)
		}

		return false, err
	}

	// If a constituent scanner wrote a complete valid outcome + results, settle it!
	if outcomeErr == nil {
		if outcome.Status == "failed" {
			return false, o.recordOutcomeFailure(ctx, job, name, outcome.Error, outcome)
		}

		if resultErr := o.validateResults(job.ID, name, outcome); resultErr == nil {
			result := outcome.Result(name, job.ID)
			return false, o.config.Database.RecordScannerResult(ctx, job.ID, outcome.Status, result)
		}
	}

	message := "scanner exited without a valid complete outcome"
	if info.ExitCode != 0 {
		message = fmt.Sprintf("dom-suite exited with code %d", info.ExitCode)
		if info.OOMKilled {
			message = "dom-suite ran out of memory"
		}
	}

	return o.prepareSuiteFallbackOrFail(ctx, job, name, message, outcome)
}

func (o *Orchestrator) prepareSuiteFallbackOrFail(
	ctx context.Context,
	job *models.Job,
	name, message string,
	outcome *scannerOutcome,
) (bool, error) {
	if job.ScannerAttempts[name] == 0 {
		attempt, err := o.config.Database.BeginScannerAttempt(ctx, job.ID, name)
		if errors.Is(err, jobstore.ErrAttemptsExhausted) {
			return false, o.recordOutcomeFailure(ctx, job, name, message, outcome)
		}

		if err != nil {
			return false, err
		}

		job.ScannerAttempts[name] = attempt
	}

	if job.ScannerAttempts[name] < 2 {
		o.clearScannerTransientFiles(job.ID, name)

		if err := o.config.Database.SetScannerContainer(ctx, job.ID, name, suiteFallbackContainerMarker); err != nil {
			return false, err
		}

		job.ScannerContainerIDs[name] = suiteFallbackContainerMarker

		return true, nil
	}

	return false, o.recordOutcomeFailure(ctx, job, name, message, outcome)
}

func (o *Orchestrator) settleScanner(
	ctx context.Context,
	job *models.Job,
	name string,
	container *podman.ContainerInfo,
	outcome *scannerOutcome,
	outcomeErr error,
	inspected map[string]*podman.ContainerInfo,
) error {
	info, err := o.inspectContainerCached(ctx, container.ID, inspected)
	if err != nil {
		if podman.IsNotFound(err) {
			return o.recordFailed(ctx, job, name, "previously launched scanner container disappeared")
		}

		return err
	}

	container = info

	if container.ExitCode != 0 {
		message := fmt.Sprintf("%s exited with code %d", name, container.ExitCode)
		if container.OOMKilled {
			message = name + " ran out of memory"
		}

		return o.recordOutcomeFailure(ctx, job, name, message, outcome)
	}

	if outcomeErr != nil {
		return o.recordFailed(ctx, job, name, "scanner exited without a valid complete outcome")
	}

	if outcome.Status == "failed" {
		return o.recordOutcomeFailure(ctx, job, name, outcome.Error, outcome)
	}

	if resultErr := o.validateResults(job.ID, name, outcome); resultErr != nil {
		return o.recordOutcomeFailure(ctx, job, name, "scanner results are missing, malformed or inconsistent", outcome)
	}

	result := outcome.Result(name, job.ID)

	return o.config.Database.RecordScannerResult(ctx, job.ID, outcome.Status, result)
}

func (o *Orchestrator) recoverScanner(
	ctx context.Context,
	job *models.Job,
	name string,
) (*podman.ContainerInfo, error) {
	recovered, err := o.config.PodmanClient.InspectContainer(ctx, job.ScannerContainerIDs[name])
	if err != nil {
		if podman.IsNotFound(err) {
			return nil, o.recordFailed(ctx, job, name, "previously launched scanner container disappeared")
		}

		return nil, err
	}

	if !matchesScannerLabels(containerLabels(recovered), job.ID, name) {
		return nil, o.recordFailed(ctx, job, name, "scanner container ownership changed")
	}

	return recovered, nil
}

func (o *Orchestrator) recordOutcomeFailure(
	ctx context.Context,
	job *models.Job,
	name, message string,
	outcome *scannerOutcome,
) error {
	if outcome == nil {
		return o.recordFailed(ctx, job, name, message)
	}

	result := outcome.Result(name, job.ID)
	result.Success = false
	result.ResultsPath = ""
	result.Error = message

	return o.config.Database.RecordScannerResult(ctx, job.ID, "failed", result)
}

func (o *Orchestrator) claimNext(ctx context.Context, containers []podman.ContainerInfo) (bool, error) {
	if err := o.Health(ctx); err != nil {
		if errors.Is(err, artifacts.ErrLowDisk) || errors.Is(err, ErrImagesMissing) {
			return false, nil
		}

		return false, err
	}

	claimed, err := o.config.Database.ClaimNextWithBudget(ctx, o.config.MemoryBudgetMB)
	if err != nil {
		return false, err
	}

	if claimed == nil {
		return false, nil
	}

	return true, o.reconcileJob(ctx, claimed, containers)
}
