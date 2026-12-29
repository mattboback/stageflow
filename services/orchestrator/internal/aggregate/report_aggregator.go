package aggregate

import (
	"context"
	"errors"
	"io"
	"sort"

	"github.com/mattboback/stageflow/internal/artifacts"
	"github.com/mattboback/stageflow/libs/go/models"
)

const (
	reportVersion = "2.3.0"
)

// JobFiles reads and writes job files. Keys are "<job ID>/<path>".
type JobFiles interface {
	Open(ctx context.Context, key string) (io.ReadCloser, error)
	Write(ctx context.Context, key string, reader io.Reader) error
}

type Aggregator struct {
	files JobFiles
}

func New(files JobFiles) *Aggregator {
	return &Aggregator{files: files}
}

func (a *Aggregator) BuildAggregatedReport(ctx context.Context, job *models.Job) (string, int, error) {
	if job == nil {
		return "", 0, errors.New("job is required")
	}

	if a.files == nil {
		return "", 0, errors.New("job files are required for report aggregation")
	}

	if len(job.ScannerResults) == 0 {
		return "", 0, errors.New("no scanner results found for aggregation")
	}

	agg := newReportAggregation(a, job)
	agg.initExpectedScanners()

	scannerIDs := make([]string, 0, len(job.ScannerResults))
	for scannerID := range job.ScannerResults {
		scannerIDs = append(scannerIDs, scannerID)
	}

	sort.Strings(scannerIDs)

	for _, scannerID := range scannerIDs {
		agg.aggregateScanner(ctx, scannerID, job.ScannerResults[scannerID])
	}

	agg.finalizeExpectedScanners()

	if !agg.hadSuccess {
		return "", 0, errors.New("no successful scanner results to aggregate")
	}

	built := agg.buildReport()
	reportKey := job.ID + "/report.json"

	if err := a.writeAggregatedReport(ctx, reportKey, built); err != nil {
		return "", 0, err
	}

	summaryKey := job.ID + "/" + artifacts.ReportSummaryName
	if err := a.writeReportSummary(ctx, summaryKey, buildReportSummarySidecar(built)); err != nil {
		return "", 0, err
	}

	return reportKey, built.Summary.TotalIssues, nil
}
