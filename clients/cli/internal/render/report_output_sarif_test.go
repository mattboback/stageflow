package render

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
	"github.com/mattboback/stageflow/clients/cli/internal/testsupport"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

func TestRenderUnifiedReport_SARIF(t *testing.T) {
	status := apiclient.JobStatus{
		ID:    "job-sarif-1",
		State: apiclient.JobStateDone,
	}

	doc := testsupport.SampleReport(status.ID)
	howToFix := "Provide discernible text or aria-label."
	afterCode := `<a href="/about" aria-label="About us">About</a>`
	lang := "html"
	selector := "#nav-about"
	ancestor := "html > body > nav > a#nav-about"
	htmlSnippet := `<a id="nav-about" href="/about"></a>`
	contextSnippet := `<nav><a id="nav-about" href="/about"></a> <!-- TARGET --></nav>`

	doc.Issues = []report.IssueDetail{
		{
			Id:          "iss-crit",
			Scanner:     "axe",
			RuleId:      "link-name",
			Severity:    report.IssueSeverityCritical,
			Title:       "Links must have discernible text",
			Description: "Ensure links have accessible names.",
			HelpUrl:     testsupport.StringPtr("https://dequeuniversity.com/rules/axe/4.10/link-name"),
			HowToFix:    &howToFix,
			Remediation: &report.IssueRemediation{
				AfterCode: &afterCode,
				Language:  &lang,
			},
			Category:     testsupport.StringPtr("wcag2a"),
			WcagTags:     []string{"2.4.4"},
			PageId:       "p1",
			PageUrl:      "https://example.com/a",
			ElementCount: 1,
			Occurrences: []report.IssueOccurrence{
				{
					Selector:     &selector,
					AncestorPath: &ancestor,
					Html:         &htmlSnippet,
					ContextHtml:  &contextSnippet,
				},
			},
		},
		{
			Id:           "iss-dup-rule",
			Scanner:      "axe",
			RuleId:       "link-name",
			Severity:     report.IssueSeveritySerious,
			Title:        "Links must have discernible text",
			Description:  "Ensure links have accessible names.",
			PageId:       "p2",
			PageUrl:      "https://example.com/b",
			ElementCount: 0,
		},
		{
			Id:           "iss-mod",
			Scanner:      "seo",
			RuleId:       "seo-meta-description",
			Severity:     report.IssueSeverityModerate,
			Title:        "Missing meta description",
			Description:  "Add a meta description.",
			PageId:       "p1",
			PageUrl:      "https://example.com/a",
			ElementCount: 0,
		},
		{
			Id:           "iss-info",
			Scanner:      "seo",
			RuleId:       "seo-llms-txt",
			Severity:     report.IssueSeverityInfo,
			Title:        "llms.txt guidance",
			Description:  "Optional AI search index file.",
			PageId:       "p1",
			PageUrl:      "https://example.com/a",
			ElementCount: 0,
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "https://stageflow.org", status, doc, Options{
		Format:         FormatSARIF,
		MaxIssues:      0,
		MaxOccurrences: 3,
	})
	testsupport.RequireNoErr(t, err)

	var parsed sarifLog
	testsupport.RequireNoErr(t, json.Unmarshal(buf.Bytes(), &parsed))

	testsupport.RequireEqual(t, parsed.Schema, sarifSchemaURI, "$schema")
	testsupport.RequireEqual(t, parsed.Version, "2.1.0", "version")
	testsupport.RequireEqual(t, len(parsed.Runs), 1, "len(runs)")

	run := parsed.Runs[0]
	testsupport.RequireEqual(t, run.Tool.Driver.Name, "StageFlow", "driver.name")
	testsupport.RequireEqual(t, run.Tool.Driver.InformationURI, "https://stageflow.org", "driver.informationUri")

	// 4 issues across 3 distinct rules (axe/link-name is deduplicated).
	testsupport.RequireEqual(t, len(run.Tool.Driver.Rules), 3, "deduplicated rules count")
	testsupport.RequireEqual(t, len(run.Results), 4, "results count")

	rule0 := run.Tool.Driver.Rules[0]
	testsupport.RequireEqual(t, rule0.ID, "axe/link-name", "rule0.ID")
	testsupport.RequireEqual(t, rule0.DefaultConfiguration.Level, "error", "rule0.level")

	if rule0.Help == nil || !strings.Contains(rule0.Help.Markdown, afterCode) || rule0.Help.Text == "" {
		t.Fatalf("expected SARIF rule help with text and remediation markdown, got %+v", rule0.Help)
	}

	// Verify severity -> SARIF level mapping and fingerprints/locations.
	levelsByIssueID := make(map[string]string, len(run.Results))
	for _, res := range run.Results {
		levelsByIssueID[res.PartialFingerprints["stageflowIssueId"]] = res.Level
	}

	testsupport.RequireEqual(t, levelsByIssueID["iss-crit"], "error", "critical -> error")
	testsupport.RequireEqual(t, levelsByIssueID["iss-dup-rule"], "error", "serious -> error")
	testsupport.RequireEqual(t, levelsByIssueID["iss-mod"], "warning", "moderate -> warning")
	testsupport.RequireEqual(t, levelsByIssueID["iss-info"], "note", "info -> note")

	firstResult := run.Results[0]
	testsupport.RequireEqual(t, len(firstResult.Locations), 1, "locations count")
	loc := firstResult.Locations[0]
	testsupport.RequireEqual(t, loc.PhysicalLocation.ArtifactLocation.URI, "https://example.com/a", "artifact uri")
	testsupport.RequireEqual(t, loc.LogicalLocations[0].Name, "#nav-about", "logical selector")

	if loc.PhysicalLocation.ContextRegion == nil ||
		loc.PhysicalLocation.ContextRegion.Snippet == nil ||
		loc.PhysicalLocation.ContextRegion.Snippet.Text != contextSnippet {
		t.Fatalf("expected contextRegion snippet %q, got %+v", contextSnippet, loc.PhysicalLocation.ContextRegion)
	}
}

func TestRenderUnifiedReport_SARIFDynamicMarkdownFence(t *testing.T) {
	status := apiclient.JobStatus{
		ID:    "job-sarif-fence",
		State: apiclient.JobStateDone,
	}

	doc := testsupport.SampleReport(status.ID)
	afterCode := "Example snippet:\n```html\n<title>Fixed</title>\n```"
	lang := "markdown"

	doc.Issues = []report.IssueDetail{
		{
			Id:          "iss-fence",
			Scanner:     "seo",
			RuleId:      "seo-title",
			Severity:    report.IssueSeverityModerate,
			Title:       "Missing title",
			Description: "Add a title element.",
			PageId:      "p1",
			PageUrl:     "https://example.com/",
			Remediation: &report.IssueRemediation{
				AfterCode: &afterCode,
				Language:  &lang,
			},
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "https://stageflow.org", status, doc, Options{
		Format: FormatSARIF,
	})
	testsupport.RequireNoErr(t, err)

	var parsed sarifLog
	testsupport.RequireNoErr(t, json.Unmarshal(buf.Bytes(), &parsed))

	rule := parsed.Runs[0].Tool.Driver.Rules[0]
	if rule.Help == nil {
		t.Fatal("expected rule help")
	}

	wantBlock := "````markdown\n" + afterCode + "\n````"
	if !strings.Contains(rule.Help.Markdown, wantBlock) {
		t.Fatalf("SARIF help markdown did not use dynamic 4-backtick fence:\n%s", rule.Help.Markdown)
	}
}
