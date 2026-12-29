package podman

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/mattboback/stageflow/internal/jobstore"
	"github.com/mattboback/stageflow/libs/go/logging"
	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/libs/go/provenance"
	"github.com/mattboback/stageflow/libs/go/scannercatalog"
)

const (
	PodNetnsModeBridge       = "bridge"
	PodNetnsModeHost         = "host"
	DomSuiteScannerType      = "dom-suite"
	DomSuiteMemoryMB         = jobstore.DomSuiteMemoryMB
	DomSuiteCPUs             = 3.0
	domSuiteCPUShares        = 1024
	lighthouseCPUShares      = 512
	defaultPageLoadTimeoutMs = 15_000
	defaultScannerUser       = "65532"
	sharedAuthStateDir       = "/run/stageflow/shared"
	sharedAuthStatePath      = "/run/stageflow/shared/storage-state.json"
)

type ScannerLaunchPlannerConfig struct {
	DataVolume         string
	ScannerImage       string
	PageLoadTimeout    int
	DefaultScannerUser string
}

type ScannerLaunchPlanner struct {
	config ScannerLaunchPlannerConfig
}

type VolumeRequirement struct {
	Subpath     string
	Name        string
	Destination string
	ReadOnly    bool
}

type ScannerResourceLimits struct {
	MemoryLimitMB int64
	MemorySwapMB  int64
	// CPUQuota is microseconds of CPU per cpuPeriod.
	CPUQuota  int64
	CPUShares uint64
}

// cpuPeriod is the CFS period every job container's CPU quota is measured in.
const cpuPeriod = 100_000

// cpuQuota converts a core count into microseconds per cpuPeriod.
func cpuQuota(cores float64) int64 {
	return int64(cores * cpuPeriod)
}

type ScannerLaunchPlan struct {
	Name              string
	Image             string
	User              string
	Scanners          []string
	Env               map[string]string
	Labels            map[string]string
	Volumes           []VolumeRequirement
	ResourceLimits    ScannerResourceLimits
	WorkspacePrepared bool
	KnownAbsent       bool
}

func NewScannerLaunchPlanner(config ScannerLaunchPlannerConfig) *ScannerLaunchPlanner {
	if config.PageLoadTimeout == 0 {
		config.PageLoadTimeout = defaultPageLoadTimeoutMs
	}

	if config.DefaultScannerUser == "" {
		config.DefaultScannerUser = defaultScannerUser
	}

	if config.DataVolume == "" {
		config.DataVolume = "stageflow_data"
	}

	return &ScannerLaunchPlanner{config: config}
}

func (p *ScannerLaunchPlanner) Plan(
	ctx context.Context,
	job *models.Job,
	scannerType string,
) (*ScannerLaunchPlan, error) {
	if job == nil {
		return nil, errors.New("job is nil")
	}

	scanner, ok := scannercatalog.Lookup(scannerType)
	if !ok || scanner.ID != scannerType {
		return nil, fmt.Errorf("%q is not a built-in scanner", scannerType)
	}

	resultsDir, provenancePath := scannerPaths(job)
	env := p.baseEnv(ctx, job, scannerType, resultsDir, provenancePath)

	if err := p.applyURLInputs(env, job); err != nil {
		return nil, err
	}

	if err := p.applyScannerConfig(env, job, scannerType); err != nil {
		return nil, err
	}

	if err := p.applyAuth(env, job); err != nil {
		return nil, err
	}

	var shares uint64
	if scannerType == "lighthouse" {
		shares = lighthouseCPUShares
	}

	volumes := make([]VolumeRequirement, 0, 3)
	if job.InputType == models.JobInputTypeZip {
		volumes = append(volumes, VolumeRequirement{
			Name:        p.config.DataVolume,
			Subpath:     "jobs/" + job.ID + "/provenance.json",
			Destination: "/job/provenance.json",
			ReadOnly:    true,
		})
	}

	if scannerType == "lighthouse" && jobHasFormAuth(job) {
		env["SHARED_AUTH_STATE_PATH"] = sharedAuthStatePath

		volumes = append(volumes, VolumeRequirement{
			Name:        p.config.DataVolume,
			Subpath:     "jobs/" + job.ID + "/.shared",
			Destination: sharedAuthStateDir,
			ReadOnly:    true,
		})
	}

	volumes = append(volumes, VolumeRequirement{
		Name:        p.config.DataVolume,
		Subpath:     "jobs/" + job.ID + "/" + scannerType,
		Destination: "/out",
	})

	return &ScannerLaunchPlan{
		Name:     fmt.Sprintf("scanner-%s-%s", scannerType, job.ID),
		Image:    p.config.ScannerImage,
		User:     p.config.DefaultScannerUser,
		Scanners: []string{scannerType},
		Env:      env,
		Labels: map[string]string{
			"managed_by":   "orchestrator",
			"job_id":       job.ID,
			"component":    "scanner",
			"scanner_type": scannerType,
		},
		Volumes: volumes,
		// No swap beyond the manifest's limit.
		ResourceLimits: ScannerResourceLimits{
			MemoryLimitMB: int64(scanner.MaxMemoryMB),
			MemorySwapMB:  int64(scanner.MaxMemoryMB),
			CPUQuota:      cpuQuota(scanner.CPUs),
			CPUShares:     shares,
		},
	}, nil
}

// PlanExecutionUnits groups 2+ first-attempt DOM scanners into one shared
// dom-suite container while planning lighthouse, single DOM scanners, and
// Attempt 2 fallback retries as isolated containers.
func (p *ScannerLaunchPlanner) PlanExecutionUnits(
	ctx context.Context,
	job *models.Job,
	unsettled []string,
	attempts map[string]int,
) ([]*ScannerLaunchPlan, error) {
	if job == nil {
		return nil, errors.New("job is nil")
	}

	var (
		domSuiteScanners   []string
		standaloneScanners []string
	)

	for _, scannerType := range unsettled {
		scanner, ok := scannercatalog.Lookup(scannerType)
		if !ok || scanner.ID != scannerType {
			return nil, fmt.Errorf("%q is not a built-in scanner", scannerType)
		}

		if jobstore.IsDOMSuiteScanner(scannerType) && attempts[scannerType] == 0 {
			domSuiteScanners = append(domSuiteScanners, scannerType)
		} else {
			standaloneScanners = append(standaloneScanners, scannerType)
		}
	}

	if len(domSuiteScanners) == 1 {
		standaloneScanners = append(standaloneScanners, domSuiteScanners[0])
		domSuiteScanners = nil
	}

	slices.Sort(domSuiteScanners)
	slices.Sort(standaloneScanners)

	var plans []*ScannerLaunchPlan

	if len(domSuiteScanners) >= 2 {
		suitePlan, err := p.planDOMSuite(ctx, job, domSuiteScanners)
		if err != nil {
			return nil, err
		}

		plans = append(plans, suitePlan)
	}

	for _, scannerType := range standaloneScanners {
		plan, err := p.Plan(ctx, job, scannerType)
		if err != nil {
			return nil, err
		}

		plans = append(plans, plan)
	}

	return plans, nil
}

func (p *ScannerLaunchPlanner) planDOMSuite(
	ctx context.Context,
	job *models.Job,
	scanners []string,
) (*ScannerLaunchPlan, error) {
	resultsDir, provenancePath := scannerPaths(job)
	env := p.baseEnv(ctx, job, DomSuiteScannerType, resultsDir, provenancePath)
	env["DOM_SUITE_SCANNERS"] = strings.Join(scanners, ",")

	if err := p.applyURLInputs(env, job); err != nil {
		return nil, err
	}

	if err := p.applyDOMSuiteOptions(env, job, scanners); err != nil {
		return nil, err
	}

	if err := p.applyAuth(env, job); err != nil {
		return nil, err
	}

	volumes := make([]VolumeRequirement, 0, len(scanners)+2)
	if job.InputType == models.JobInputTypeZip {
		volumes = append(volumes, VolumeRequirement{
			Name:        p.config.DataVolume,
			Subpath:     "jobs/" + job.ID + "/provenance.json",
			Destination: "/job/provenance.json",
			ReadOnly:    true,
		})
	}

	if jobHasFormAuth(job) {
		env["SHARED_AUTH_STATE_PATH"] = sharedAuthStatePath

		volumes = append(volumes, VolumeRequirement{
			Name:        p.config.DataVolume,
			Subpath:     "jobs/" + job.ID + "/.shared",
			Destination: sharedAuthStateDir,
		})
	}

	for _, s := range scanners {
		volumes = append(volumes, VolumeRequirement{
			Name:        p.config.DataVolume,
			Subpath:     "jobs/" + job.ID + "/" + s,
			Destination: "/out/" + s,
		})
	}

	joinedScanners := strings.Join(scanners, ",")

	return &ScannerLaunchPlan{
		Name:     "scanner-dom-suite-" + job.ID,
		Image:    p.config.ScannerImage,
		User:     p.config.DefaultScannerUser,
		Scanners: slices.Clone(scanners),
		Env:      env,
		Labels: map[string]string{
			"managed_by":    "orchestrator",
			"job_id":        job.ID,
			"component":     "scanner",
			"scanner_type":  DomSuiteScannerType,
			"scanner_types": joinedScanners,
		},
		Volumes: volumes,
		ResourceLimits: ScannerResourceLimits{
			MemoryLimitMB: DomSuiteMemoryMB,
			MemorySwapMB:  DomSuiteMemoryMB,
			CPUQuota:      cpuQuota(DomSuiteCPUs),
			CPUShares:     domSuiteCPUShares,
		},
	}, nil
}

func (p *ScannerLaunchPlanner) applyDOMSuiteOptions(
	env map[string]string,
	job *models.Job,
	scanners []string,
) error {
	if len(job.Config.ScannerConfigs) == 0 {
		return nil
	}

	suiteConfigs := make(map[string]map[string]any)

	for _, s := range scanners {
		if cfg := job.Config.ScannerConfigs[s]; len(cfg) > 0 {
			suiteConfigs[s] = cfg
		}
	}

	if len(suiteConfigs) == 0 {
		return nil
	}

	data, err := json.Marshal(suiteConfigs)
	if err != nil {
		return fmt.Errorf("marshal dom-suite scanner options: %w", err)
	}

	env["DOM_SUITE_OPTIONS_JSON"] = string(data)

	return nil
}

func jobHasFormAuth(job *models.Job) bool {
	return jobAuthMode(job) == provenance.AuthModeForm
}

func jobHasStorageStateAuth(job *models.Job) bool {
	return jobAuthMode(job) == provenance.AuthModeStorageState
}

func jobAuthMode(job *models.Job) string {
	if job == nil || len(job.Config.Auth) == 0 {
		return ""
	}

	var auth struct {
		Mode string `json:"mode"`
	}
	if err := json.Unmarshal(job.Config.Auth, &auth); err != nil {
		return ""
	}

	return auth.Mode
}

func jobHasAxe(job *models.Job) bool {
	if slices.Contains(job.ExpectedScanners, "axe") {
		return true
	}

	if len(job.ExpectedScanners) == 0 && len(job.Config.Modules) > 0 {
		selected, err := scannercatalog.Select(job.Config.Modules)
		return err == nil && slices.Contains(selected, "axe")
	}

	return false
}

func scannerPaths(job *models.Job) (string, string) {
	resultsDir := "/out"
	provenancePath := "/job/provenance.json"

	if job.InputType == models.JobInputTypeURLs {
		provenancePath = "/tmp/provenance.json"
	}

	return resultsDir, provenancePath
}

func (p *ScannerLaunchPlanner) baseEnv(
	ctx context.Context,
	job *models.Job,
	scannerType, resultsDir, provenancePath string,
) map[string]string {
	env := map[string]string{
		"JOB_ID":            job.ID,
		"HOME":              "/tmp",
		"SCANNER_TYPE":      scannerType,
		"PROVENANCE_PATH":   provenancePath,
		"RESULTS_DIR":       resultsDir,
		"PAGE_LOAD_TIMEOUT": strconv.Itoa(p.config.PageLoadTimeout),
		"A11Y_SHOT_ENABLED": strconv.FormatBool(job.Config.Screenshot),
	}

	if jobHasAxe(job) {
		env["SCAN_HAS_AXE"] = "true"
	}

	if job.Config.IdentityScope != "" {
		env["SCAN_IDENTITY_SCOPE"] = job.Config.IdentityScope
	}

	if len(job.Config.PagePaths) > 0 {
		data, marshalErr := json.Marshal(job.Config.PagePaths)
		if marshalErr != nil {
			logging.Error(ctx, "Failed to encode verification page paths", "error", marshalErr)
		}

		env["SCAN_PAGE_PATHS"] = string(data)
	}

	if job.Config.Verification != nil {
		env["SCAN_PURPOSE"] = "verification"
	}

	if job.Config.Profile != "" {
		env["SCAN_PROFILE"] = job.Config.Profile
	}

	if job.Config.AllowPrivateTargets {
		env["ALLOW_PRIVATE_TARGETS"] = strconv.FormatBool(true)
	}

	if requestID := logging.RequestID(ctx); requestID != "" {
		env["REQUEST_ID"] = requestID
	}

	if runID := logging.RunID(ctx); runID != "" {
		env["RUN_ID"] = runID
	}

	return env
}

func (p *ScannerLaunchPlanner) applyURLInputs(env map[string]string, job *models.Job) error {
	if job.InputType != models.JobInputTypeURLs || len(job.URLs) == 0 {
		return nil
	}

	urlsJSON, err := json.Marshal(job.URLs)
	if err != nil {
		return fmt.Errorf("marshal scan urls: %w", err)
	}

	env["SCAN_URLS"] = string(urlsJSON)

	return nil
}

func (p *ScannerLaunchPlanner) applyScannerConfig(
	env map[string]string,
	job *models.Job,
	scannerType string,
) error {
	if len(job.Config.ScannerConfigs) == 0 {
		return nil
	}

	scannerConfig, ok := job.Config.ScannerConfigs[scannerType]
	if !ok || len(scannerConfig) == 0 {
		return nil
	}

	configJSON, err := json.Marshal(scannerConfig)
	if err != nil {
		return fmt.Errorf("marshal scanner config for %s: %w", scannerType, err)
	}

	env["SCANNER_OPTIONS"] = string(configJSON)

	return nil
}

// applyAuth wires the optional Provenance.auth block into the scanner-runner
// pod's environment as PROVENANCE_AUTH_JSON: the canonical Provenance.auth JSON
// the scanner-runner attaches to its synthesized Provenance. Form recipes carry
// literal values; storage_state carries only its mode, because the state itself
// is a private job file mounted into the scanner.
//
// Nothing from the orchestrator's own environment ever reaches the pod through
// a recipe: {from_env} references are refused here as well as at intake.
func (p *ScannerLaunchPlanner) applyAuth(env map[string]string, job *models.Job) error {
	if len(job.Config.Auth) == 0 {
		return nil
	}

	var auth provenance.Auth
	if err := json.Unmarshal(job.Config.Auth, &auth); err != nil {
		return fmt.Errorf("auth: invalid JobConfig.Auth payload: %w", err)
	}

	if err := provenance.ValidateAuth(&auth); err != nil {
		return fmt.Errorf("auth: %w", err)
	}

	if err := rejectFromEnvReferences(&auth); err != nil {
		return err
	}

	if auth.Mode == provenance.AuthModeStorageState && auth.StorageState != nil &&
		auth.StorageState.ContentBase64 != "" {
		// Intake writes storage-state bytes to a private job file before it
		// admits the job, so inline content at scanner launch is a wiring bug;
		// refuse rather than leak it into a container's environment.
		return errors.New(
			"auth.storage_state still has inline content_b64 at scanner-launch time; " +
				"it must be stored as a private auth file by intake first",
		)
	}

	compactJSON, err := json.Marshal(auth.Compact())
	if err != nil {
		return fmt.Errorf("auth: failed to encode PROVENANCE_AUTH_JSON: %w", err)
	}

	env["PROVENANCE_AUTH_JSON"] = string(compactJSON)

	return nil
}

// rejectFromEnvReferences refuses a {from_env} value on any step, whatever its
// type. The platform-api rejects them at intake; this second check means a
// queued or replayed job can never have the scanner type a value from the
// orchestrator's environment into a page.
func rejectFromEnvReferences(auth *provenance.Auth) error {
	if auth.Form == nil {
		return nil
	}

	for i, step := range auth.Form.Steps {
		if step.Value != nil && step.Value.FromEnv != nil {
			return fmt.Errorf(
				"auth: form.steps[%d].value is a from_env reference; only literal values are accepted",
				i,
			)
		}
	}

	return nil
}
