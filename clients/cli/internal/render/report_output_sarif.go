package render

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

const (
	sarifSchemaURI      = "https://json.schemastore.org/sarif-2.1.0.json"
	sarifVersion        = "2.1.0"
	sarifToolName       = "StageFlow"
	sarifInformationURI = "https://stageflow.org"
)

type sarifLog struct {
	Schema  string     `json:"$schema"`
	Version string     `json:"version"`
	Runs    []sarifRun `json:"runs"`
}

type sarifRun struct {
	Tool              sarifTool               `json:"tool"`
	AutomationDetails *sarifAutomationDetails `json:"automationDetails,omitempty"`
	Results           []sarifResult           `json:"results"`
}

type sarifAutomationDetails struct {
	ID string `json:"id"`
}

type sarifTool struct {
	Driver sarifDriver `json:"driver"`
}

type sarifDriver struct {
	Name           string                     `json:"name"`
	Version        string                     `json:"version,omitempty"`
	InformationURI string                     `json:"informationUri"`
	Rules          []sarifReportingDescriptor `json:"rules"`
}

type sarifReportingDescriptor struct {
	ID                   string                       `json:"id"`
	ShortDescription     sarifMessage                 `json:"shortDescription"`
	FullDescription      *sarifMessage                `json:"fullDescription,omitempty"`
	HelpURI              string                       `json:"helpUri,omitempty"`
	Help                 *sarifMultiformatMessage     `json:"help,omitempty"`
	DefaultConfiguration sarifReportingConfiguration  `json:"defaultConfiguration"`
	Properties           *sarifReportingRuleTagHolder `json:"properties,omitempty"`
}

type sarifReportingConfiguration struct {
	Level string `json:"level"`
}

type sarifReportingRuleTagHolder struct {
	Tags []string `json:"tags,omitempty"`
}

type sarifMessage struct {
	Text string `json:"text"`
}

type sarifMultiformatMessage struct {
	Text     string `json:"text"`
	Markdown string `json:"markdown,omitempty"`
}

type sarifResult struct {
	RuleID              string            `json:"ruleId"`
	RuleIndex           int               `json:"ruleIndex"`
	Level               string            `json:"level"`
	Message             sarifMessage      `json:"message"`
	Locations           []sarifLocation   `json:"locations"`
	PartialFingerprints map[string]string `json:"partialFingerprints"`
}

type sarifLocation struct {
	PhysicalLocation sarifPhysicalLocation  `json:"physicalLocation"`
	LogicalLocations []sarifLogicalLocation `json:"logicalLocations,omitempty"`
}

type sarifPhysicalLocation struct {
	ArtifactLocation sarifArtifactLocation `json:"artifactLocation"`
	Region           *sarifRegion          `json:"region,omitempty"`
	ContextRegion    *sarifRegion          `json:"contextRegion,omitempty"`
}

type sarifArtifactLocation struct {
	URI string `json:"uri"`
}

type sarifRegion struct {
	StartLine int                  `json:"startLine"`
	Snippet   *sarifArtifactSource `json:"snippet,omitempty"`
}

type sarifArtifactSource struct {
	Text string `json:"text"`
}

type sarifLogicalLocation struct {
	Name               string `json:"name"`
	FullyQualifiedName string `json:"fullyQualifiedName,omitempty"`
	Kind               string `json:"kind,omitempty"`
}

func writeSARIFReport(
	out io.Writer,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	maxOccurrences int,
	summaryOnly bool,
) error {
	issues := doc.Issues
	if summaryOnly {
		issues = nil
	}

	rules, ruleIndexByID := buildSARIFRules(issues)
	results := buildSARIFResults(issues, ruleIndexByID, maxOccurrences)

	cliMeta := currentCLIMeta()

	var automation *sarifAutomationDetails
	if status.ID != "" {
		automation = &sarifAutomationDetails{ID: "stageflow/" + status.ID}
	}

	payload := sarifLog{
		Schema:  sarifSchemaURI,
		Version: sarifVersion,
		Runs: []sarifRun{
			{
				Tool: sarifTool{
					Driver: sarifDriver{
						Name:           sarifToolName,
						Version:        cliMeta.Version,
						InformationURI: sarifInformationURI,
						Rules:          rules,
					},
				},
				AutomationDetails: automation,
				Results:           results,
			},
		},
	}

	encoder := json.NewEncoder(out)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)

	return encoder.Encode(payload)
}

func buildSARIFRules(issues []report.IssueDetail) ([]sarifReportingDescriptor, map[string]int) {
	rules := make([]sarifReportingDescriptor, 0)
	indexByID := make(map[string]int)
	severityByIndex := make(map[int]report.IssueSeverity)

	for _, issue := range issues {
		ruleID := sarifRuleID(issue)
		if idx, exists := indexByID[ruleID]; exists {
			if severityRank(issue.Severity) > severityRank(severityByIndex[idx]) {
				severityByIndex[idx] = issue.Severity
				rules[idx].DefaultConfiguration.Level = sarifLevelForSeverity(issue.Severity)
			}

			if rules[idx].Help == nil {
				rules[idx].Help = buildSARIFRuleHelp(issue)
			}

			continue
		}

		idx := len(rules)
		indexByID[ruleID] = idx
		severityByIndex[idx] = issue.Severity
		rules = append(rules, newSARIFRuleDescriptor(ruleID, issue))
	}

	return rules, indexByID
}

func newSARIFRuleDescriptor(ruleID string, issue report.IssueDetail) sarifReportingDescriptor {
	desc := sarifReportingDescriptor{
		ID:               ruleID,
		ShortDescription: sarifMessage{Text: issue.Title},
		HelpURI:          strings.TrimSpace(stringValue(issue.HelpUrl)),
		Help:             buildSARIFRuleHelp(issue),
		DefaultConfiguration: sarifReportingConfiguration{
			Level: sarifLevelForSeverity(issue.Severity),
		},
	}

	if trimmedDesc := strings.TrimSpace(issue.Description); trimmedDesc != "" {
		desc.FullDescription = &sarifMessage{Text: trimmedDesc}
	}

	if tags := buildSARIFRuleTags(issue); len(tags) > 0 {
		desc.Properties = &sarifReportingRuleTagHolder{Tags: tags}
	}

	return desc
}

func buildSARIFRuleHelp(issue report.IssueDetail) *sarifMultiformatMessage {
	howToFix := strings.TrimSpace(stringValue(issue.HowToFix))
	remSummary, remLang, remCode := extractRemediationSample(issue.Remediation)

	if howToFix == "" && remSummary == "" && remCode == "" && strings.TrimSpace(issue.Description) == "" {
		return nil
	}

	var textParts []string

	var mdParts []string

	if d := strings.TrimSpace(issue.Description); d != "" {
		textParts = append(textParts, d)
		mdParts = append(mdParts, d)
	}

	fixText := howToFix
	if fixText == "" {
		fixText = remSummary
	}

	if fixText != "" {
		textParts = append(textParts, "How to fix: "+fixText)
		mdParts = append(mdParts, "**How to fix:** "+fixText)
	}

	if remCode != "" {
		fence := markdownFenceFor(remCode)
		textParts = append(textParts, remCode)
		mdParts = append(mdParts, fmt.Sprintf("%s%s\n%s\n%s", fence, remLang, remCode, fence))
	}

	return &sarifMultiformatMessage{
		Text:     strings.Join(textParts, "\n\n"),
		Markdown: strings.Join(mdParts, "\n\n"),
	}
}

func extractRemediationSample(rem *report.IssueRemediation) (string, string, string) {
	if rem == nil {
		return "", "", ""
	}

	summary := strings.TrimSpace(stringValue(rem.Summary))
	lang := strings.TrimSpace(stringValue(rem.Language))

	if after := strings.TrimSpace(stringValue(rem.AfterCode)); after != "" {
		if lang == "" {
			lang = "html"
		}

		return summary, lang, after
	}

	if len(rem.Snippets) > 0 {
		first := rem.Snippets[0]
		snippetLang := strings.TrimSpace(first.Language)

		if snippetLang == "" {
			snippetLang = lang
		}

		return summary, snippetLang, strings.TrimSpace(first.Code)
	}

	return summary, lang, ""
}

func buildSARIFRuleTags(issue report.IssueDetail) []string {
	seen := make(map[string]struct{})
	tags := make([]string, 0, 2+len(issue.WcagTags))

	add := func(raw string) {
		val := strings.TrimSpace(raw)
		if val == "" {
			return
		}

		if _, exists := seen[val]; exists {
			return
		}

		seen[val] = struct{}{}
		tags = append(tags, val)
	}

	add(issue.Scanner)
	add(stringValue(issue.Category))

	for _, tag := range issue.WcagTags {
		add(tag)
	}

	return tags
}

func buildSARIFResults(
	issues []report.IssueDetail,
	ruleIndexByID map[string]int,
	maxOccurrences int,
) []sarifResult {
	results := make([]sarifResult, 0, len(issues))

	for _, issue := range issues {
		ruleID := sarifRuleID(issue)
		results = append(results, sarifResult{
			RuleID:    ruleID,
			RuleIndex: ruleIndexByID[ruleID],
			Level:     sarifLevelForSeverity(issue.Severity),
			Message:   sarifMessage{Text: buildSARIFResultMessage(issue)},
			Locations: buildSARIFLocations(issue, maxOccurrences),
			PartialFingerprints: map[string]string{
				"stageflowIssueId": issue.Id,
			},
		})
	}

	return results
}

func buildSARIFResultMessage(issue report.IssueDetail) string {
	title := strings.TrimSpace(issue.Title)
	desc := strings.TrimSpace(issue.Description)

	if desc == "" || strings.EqualFold(title, desc) {
		return title
	}

	return title + ": " + desc
}

func buildSARIFLocations(issue report.IssueDetail, maxOccurrences int) []sarifLocation {
	uri := strings.TrimSpace(issue.PageUrl)
	if uri == "" {
		uri = "index.html"
	}

	if len(issue.Occurrences) == 0 {
		loc := sarifLocation{
			PhysicalLocation: sarifPhysicalLocation{
				ArtifactLocation: sarifArtifactLocation{URI: uri},
				Region:           &sarifRegion{StartLine: 1},
			},
		}

		if issue.FriendlyNode != nil {
			if sel := strings.TrimSpace(stringValue(issue.FriendlyNode.Selector)); sel != "" {
				loc.LogicalLocations = []sarifLogicalLocation{{Name: sel, Kind: "element"}}
			}
		}

		return []sarifLocation{loc}
	}

	limit := maxOccurrences
	if limit <= 0 || limit > len(issue.Occurrences) {
		limit = len(issue.Occurrences)
	}

	locations := make([]sarifLocation, 0, limit)
	for i := range limit {
		locations = append(locations, buildSARIFOccurrenceLocation(uri, issue.Occurrences[i]))
	}

	return locations
}

func buildSARIFOccurrenceLocation(uri string, occ report.IssueOccurrence) sarifLocation {
	htmlSnippet := strings.TrimSpace(stringValue(occ.Html))
	contextSnippet := strings.TrimSpace(stringValue(occ.ContextHtml))

	if contextSnippet == "" {
		contextSnippet = htmlSnippet
	}

	phys := sarifPhysicalLocation{
		ArtifactLocation: sarifArtifactLocation{URI: uri},
		Region:           &sarifRegion{StartLine: 1},
	}

	if htmlSnippet != "" {
		phys.Region.Snippet = &sarifArtifactSource{Text: htmlSnippet}
	}

	if contextSnippet != "" {
		phys.ContextRegion = &sarifRegion{
			StartLine: 1,
			Snippet:   &sarifArtifactSource{Text: contextSnippet},
		}
	}

	loc := sarifLocation{PhysicalLocation: phys}
	if selector := strings.TrimSpace(stringValue(occ.Selector)); selector != "" {
		loc.LogicalLocations = []sarifLogicalLocation{
			{
				Name:               selector,
				FullyQualifiedName: strings.TrimSpace(stringValue(occ.AncestorPath)),
				Kind:               "element",
			},
		}
	}

	return loc
}

func sarifRuleID(issue report.IssueDetail) string {
	return issue.Scanner + "/" + issue.RuleId
}

func sarifLevelForSeverity(severity report.IssueSeverity) string {
	switch severity {
	case report.IssueSeverityCritical, report.IssueSeveritySerious:
		return "error"
	case report.IssueSeverityModerate:
		return "warning"
	case report.IssueSeverityMinor, report.IssueSeverityInfo:
		return "note"
	default:
		return "note"
	}
}
