package artifacts

const (
	// ReportSummaryName is the private sidecar written alongside report.json so
	// job status queries avoid loading and decoding a multi-megabyte report.
	ReportSummaryName = "report-summary.json"
	// MaxReportSummaryBytes bounds the private report-summary sidecar read.
	MaxReportSummaryBytes int64 = 1 << 20
)

// ReportSummaryScreenshot stores the minimal per-page screenshot metadata
// platform-api needs to build public file links without parsing report.json.
type ReportSummaryScreenshot struct {
	ScannerID    string `json:"scanner_id"`
	PageID       string `json:"page_id"`
	PageURL      string `json:"page_url,omitempty"`
	OverviewPath string `json:"overview_path"`
}

// ReportSummarySidecar holds the job status fields otherwise derived from
// report.json.
type ReportSummarySidecar struct {
	JobID       string                    `json:"job_id"`
	TotalIssues int                       `json:"total_issues"`
	Screenshots []ReportSummaryScreenshot `json:"screenshots,omitempty"`
}
