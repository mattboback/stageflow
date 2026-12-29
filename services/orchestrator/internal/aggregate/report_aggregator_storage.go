package aggregate

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/mattboback/stageflow/internal/artifacts"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

func (a *Aggregator) readScanResults(ctx context.Context, resultsPath string) (*report.UnifiedReportV2, error) {
	reader, err := a.files.Open(ctx, resultsPath)
	if err != nil {
		return nil, fmt.Errorf("download results.json: %w", err)
	}

	defer func() {
		_ = reader.Close()
	}()

	var results report.UnifiedReportV2
	if decodeErr := json.NewDecoder(reader).Decode(&results); decodeErr != nil {
		return nil, fmt.Errorf("decode results.json: %w", decodeErr)
	}

	return &results, nil
}

func (a *Aggregator) writeAggregatedReport(
	ctx context.Context,
	key string,
	aggregatedReport report.UnifiedReportV2,
) error {
	blob, err := json.MarshalIndent(aggregatedReport, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal aggregated report: %w", err)
	}

	if writeErr := a.files.Write(ctx, key, bytes.NewReader(blob)); writeErr != nil {
		return fmt.Errorf("write aggregated report: %w", writeErr)
	}

	return nil
}

func (a *Aggregator) writeReportSummary(
	ctx context.Context,
	key string,
	sidecar artifacts.ReportSummarySidecar,
) error {
	blob, err := json.Marshal(sidecar)
	if err != nil {
		return fmt.Errorf("marshal report summary: %w", err)
	}

	if writeErr := a.files.Write(ctx, key, bytes.NewReader(blob)); writeErr != nil {
		return fmt.Errorf("write report summary: %w", writeErr)
	}

	return nil
}

func buildReportSummarySidecar(doc report.UnifiedReportV2) artifacts.ReportSummarySidecar {
	sidecar := artifacts.ReportSummarySidecar{
		JobID:       doc.Meta.JobId,
		TotalIssues: doc.Summary.TotalIssues,
	}

	pathsByID := make(map[string]string, len(doc.Artifacts))
	for _, artifact := range doc.Artifacts {
		if artifact.Type != "page-overview" || artifact.Id == "" || artifact.Path == nil || *artifact.Path == "" {
			continue
		}

		pathsByID[artifact.Id] = *artifact.Path
	}

	candidates := make([]string, 0, len(doc.Scanners)+1)
	candidates = append(candidates, scannerIDAxe)

	for _, scanner := range doc.Scanners {
		if scanner.Id == "" || scanner.Id == scannerIDAxe {
			continue
		}

		candidates = append(candidates, scanner.Id)
	}

	for _, page := range doc.Pages {
		if page.PageOverview == nil || page.PageOverview.ScreenshotFilename == "" {
			continue
		}

		scannerID, overviewPath := resolveSidecarOverview(pathsByID, candidates, doc.Issues, page)
		sidecar.Screenshots = append(sidecar.Screenshots, artifacts.ReportSummaryScreenshot{
			ScannerID:    scannerID,
			PageID:       page.Id,
			PageURL:      page.Url,
			OverviewPath: overviewPath,
		})
	}

	return sidecar
}

func resolveSidecarOverview(
	pathsByID map[string]string,
	candidates []string,
	issues []report.IssueDetail,
	page report.PageSummary,
) (scannerID, overviewPath string) {
	if page.Id != "" {
		for _, candidate := range candidates {
			if p, ok := pathsByID["page-overview-"+candidate+"-"+page.Id]; ok {
				return candidate, p
			}
		}
	}

	scannerID = resolveSidecarOverviewScanner(issues, page.Id)

	return scannerID, "screenshots/" + page.PageOverview.ScreenshotFilename
}

func resolveSidecarOverviewScanner(issues []report.IssueDetail, pageID string) string {
	for _, issue := range issues {
		if issue.PageId == pageID && issue.Scanner == scannerIDAxe {
			return scannerIDAxe
		}
	}

	for _, issue := range issues {
		if issue.PageId == pageID && issue.Scanner != "" {
			return issue.Scanner
		}
	}

	return scannerIDAxe
}
