package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"github.com/mattboback/stageflow/internal/artifacts"
	"github.com/mattboback/stageflow/internal/jobstore"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/logging"
	"github.com/mattboback/stageflow/libs/go/models"
)

func (s *Server) buildJobStatusResponse(ctx context.Context, rec *jobstore.JobRecord) (*models.JobStatus, error) {
	job := rec.ToModel()

	if rec.State != models.JobStateDone {
		return job, nil
	}

	loadedReport, sidecar := s.resolveCompletedReportMetadata(ctx, rec, job)

	links, err := s.jobFileLinks(ctx, rec, loadedReport, sidecar)
	if err != nil {
		return nil, err
	}

	if links.ReportJSON != "" || links.ProvenanceJSON != "" || len(links.ScannerArtifacts) > 0 ||
		len(links.Screenshots) > 0 {
		job.Artifacts = links
	}

	return job, nil
}

func (s *Server) resolveCompletedReportMetadata(
	ctx context.Context,
	rec *jobstore.JobRecord,
	job *models.JobStatus,
) (*report.UnifiedReportV2, *artifacts.ReportSummarySidecar) {
	if rec.ReportJSONKey == "" {
		return nil, nil
	}

	summary, summaryErr := s.loadReportSummary(ctx, rec.JobID)
	if summaryErr == nil {
		job.TotalViolations = summary.TotalIssues

		return nil, summary
	}

	if !errors.Is(summaryErr, os.ErrNotExist) {
		logging.Warn(
			ctx,
			"Failed to load report summary sidecar; falling back to report.json",
			"error",
			summaryErr,
		)
	}

	rpt, err := s.downloadReport(ctx, rec.JobID, rec.ReportJSONKey)
	if err != nil {
		logging.Warn(ctx, "Failed to normalize completed job issue count from aggregated report", "error", err)

		return nil, nil
	}

	job.TotalViolations = rpt.Summary.TotalIssues

	return &rpt, nil
}

func (s *Server) loadReportSummary(ctx context.Context, jobID string) (*artifacts.ReportSummarySidecar, error) {
	if s.config == nil || s.config.Files == nil {
		return nil, os.ErrNotExist
	}

	key := jobID + "/" + artifacts.ReportSummaryName

	reader, err := s.config.Files.Open(ctx, key)
	if err != nil {
		return nil, err
	}
	defer reader.Close()

	data, err := readLimitedReportJSON(reader, artifacts.MaxReportSummaryBytes)
	if err != nil {
		return nil, fmt.Errorf("read report summary for %s: %w", jobID, err)
	}

	var sidecar artifacts.ReportSummarySidecar
	if decodeErr := json.Unmarshal(data, &sidecar); decodeErr != nil {
		return nil, fmt.Errorf("decode report summary for %s: %w", jobID, decodeErr)
	}

	if sidecar.JobID != jobID {
		return nil, fmt.Errorf("report summary job ID %q does not match %q", sidecar.JobID, jobID)
	}

	return &sidecar, nil
}

// jobFileLinks lists the API routes that serve a finished job's public files.
func (s *Server) jobFileLinks(
	ctx context.Context,
	rec *jobstore.JobRecord,
	loadedReport *report.UnifiedReportV2,
	sidecar *artifacts.ReportSummarySidecar,
) (*models.ArtifactLocation, error) {
	links := &models.ArtifactLocation{}

	if _, inJob := jobRelative(rec.JobID, rec.ReportJSONKey); inJob {
		url, err := publicArtifactURL(rec.JobID, rec.ReportJSONKey)
		if err != nil {
			return nil, err
		}

		links.ReportJSON = url
	} else if rec.ReportJSONKey != "" {
		logging.Warn(ctx, "Report JSON key is outside the job", "key", rec.ReportJSONKey)
	}

	links.ProvenanceJSON = optionalFileLink(ctx, rec.JobID, rec.ProvenanceKey)

	if len(rec.ScannerArtifacts) > 0 {
		links.ScannerArtifacts = scannerFileLinks(ctx, rec)
	}

	if screenshots := s.collectJobScreenshots(ctx, rec, loadedReport, sidecar); len(screenshots) > 0 {
		links.Screenshots = screenshots
	}

	return links, nil
}

func scannerFileLinks(ctx context.Context, rec *jobstore.JobRecord) map[string]*models.ScannerArtifacts {
	perScanner := make(map[string]*models.ScannerArtifacts, len(rec.ScannerArtifacts))

	for scannerType, files := range rec.ScannerArtifacts {
		perScanner[scannerType] = &models.ScannerArtifacts{
			ScannerType: files.ScannerType,
			ResultsJSON: optionalFileLink(ctx, rec.JobID, files.ResultsKey),
		}
	}

	return perScanner
}

// optionalFileLink returns the API route for key, or "" when the job has no
// such public file.
func optionalFileLink(ctx context.Context, jobID, key string) string {
	if key == "" {
		return ""
	}

	url, err := publicArtifactURL(jobID, key)
	if err != nil {
		logging.Warn(ctx, "Leaving a file out of the job status", "key", key, "error", err)

		return ""
	}

	return url
}
