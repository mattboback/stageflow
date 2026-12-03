package render

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

const (
	maxHighlightedLinks  = 3
	maxHighlightedScalar = 4
	maxValueSnippetRunes = 96
)

func formatScannerDataHighlights(issue report.IssueDetail) string {
	data := issue.ScannerData
	if len(data) == 0 {
		return ""
	}

	if strings.Contains(issue.RuleId, "color-contrast") || data["contrastData"] != nil {
		if h := formatContrastHighlights(data); h != "" {
			return h
		}
	}

	switch strings.ToLower(issue.Scanner) {
	case "link-checker":
		if h := formatLinkCheckerHighlights(data); h != "" {
			return h
		}
	case "security-headers":
		if h := formatSecurityHighlights(data); h != "" {
			return h
		}
	case "seo":
		if h := formatSEOHighlights(data); h != "" {
			return h
		}
	case "lighthouse":
		return formatLighthouseHighlights(data)
	}

	return formatGenericScannerHighlights(data)
}

func formatContrastHighlights(data map[string]any) string {
	source := data
	if nested, ok := data["contrastData"].(map[string]any); ok {
		source = nested
	}

	var parts []string

	ratio := stringifyScalar(source["contrastRatio"])
	expected := stringifyScalar(source["expectedContrastRatio"])

	if ratio != "" {
		if !strings.Contains(ratio, ":") {
			ratio += ":1"
		}

		if expected != "" {
			parts = append(parts, fmt.Sprintf("contrast %s (expected %s)", ratio, expected))
		} else {
			parts = append(parts, "contrast "+ratio)
		}
	}

	fg := stringifyScalar(source["fgColor"])
	bg := stringifyScalar(source["bgColor"])

	switch {
	case fg != "" && bg != "":
		parts = append(parts, fmt.Sprintf("fg %s on bg %s", fg, bg))
	case fg != "":
		parts = append(parts, "fg "+fg)
	case bg != "":
		parts = append(parts, "bg "+bg)
	}

	if fontSize := stringifyScalar(source["fontSize"]); fontSize != "" {
		parts = append(parts, "font "+fontSize)
	}

	return strings.Join(parts, " · ")
}

func formatLinkCheckerHighlights(data map[string]any) string {
	var parts []string

	if status := firstNonEmptyScalar(data, "status", "statusCode"); status != "" {
		parts = append(parts, "HTTP "+status)
	}

	if chain := stringifyStringSlice(data["redirectChain"]); len(chain) > 0 {
		parts = append(parts, "redirect: "+strings.Join(chain, " -> "))
	}

	if linkSummary := summarizeLinkEntries(data["links"], data["totalCount"]); linkSummary != "" {
		parts = append(parts, linkSummary)
	}

	if errMsg := stringifyScalar(data["error"]); errMsg != "" {
		parts = append(parts, "error: "+truncateInline(errMsg))
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatGenericScannerHighlights(data)
}

func summarizeLinkEntries(rawLinks, rawTotal any) string {
	items, ok := rawLinks.([]any)
	if !ok || len(items) == 0 {
		return ""
	}

	limit := len(items)
	if limit > maxHighlightedLinks {
		limit = maxHighlightedLinks
	}

	entries := make([]string, 0, limit)

	for i := range limit {
		item, isMap := items[i].(map[string]any)
		if !isMap {
			continue
		}

		if formatted := formatSingleLinkItem(item); formatted != "" {
			entries = append(entries, formatted)
		}
	}

	if len(entries) == 0 {
		return ""
	}

	summary := strings.Join(entries, ", ")
	total := intFromAny(rawTotal, len(items))

	if total > limit {
		summary += fmt.Sprintf(" (+%d more)", total-limit)
	}

	return summary
}

func formatSingleLinkItem(item map[string]any) string {
	linkURL := stringifyScalar(item["url"])
	status := firstNonEmptyScalar(item, "status", "statusCode")
	chain := stringifyStringSlice(item["redirectChain"])
	errText := stringifyScalar(item["error"])

	var meta []string
	if status != "" {
		meta = append(meta, "HTTP "+status)
	}

	if len(chain) > 0 {
		meta = append(meta, strings.Join(chain, " -> "))
	}

	if errText != "" {
		meta = append(meta, truncateInline(errText))
	}

	if linkURL == "" {
		return strings.Join(meta, ", ")
	}

	if len(meta) == 0 {
		return linkURL
	}

	return fmt.Sprintf("%s (%s)", linkURL, strings.Join(meta, ", "))
}

func formatSecurityHighlights(data map[string]any) string {
	var parts []string

	if header := firstNonEmptyScalar(data, "headerName", "header"); header != "" {
		parts = append(parts, "header="+header)
	}

	if val := firstNonEmptyScalar(data, "headerValue", "value"); val != "" {
		parts = append(parts, "value="+truncateInline(val))
	}

	if cookie := stringifyScalar(data["cookieName"]); cookie != "" {
		parts = append(parts, "cookie="+cookie)
	}

	if flags := stringifyStringSlice(data["missingFlags"]); len(flags) > 0 {
		parts = append(parts, "missingFlags="+strings.Join(flags, ", "))
	}

	if urls := stringifyStringSlice(data["mixedContentUrls"]); len(urls) > 0 {
		parts = append(parts, "resources="+joinBoundedStrings(urls, maxHighlightedLinks))
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatGenericScannerHighlights(data)
}

func formatSEOHighlights(data map[string]any) string {
	var parts []string

	if length := stringifyScalar(data["length"]); length != "" {
		label := "length=" + length + " chars"
		minLen := stringifyScalar(data["minLength"])
		maxLen := stringifyScalar(data["maxLength"])

		if minLen != "" && maxLen != "" {
			label += fmt.Sprintf(" (recommended %s-%s)", minLen, maxLen)
		}

		parts = append(parts, label)
	}

	if missing := stringifyStringSlice(data["missing"]); len(missing) > 0 {
		parts = append(parts, "missing="+joinBoundedStrings(missing, maxHighlightedScalar))
	}

	if canonical := stringifyScalar(data["canonical"]); canonical != "" {
		parts = append(parts, "canonical="+truncateInline(canonical))
	}

	if status := firstNonEmptyScalar(data, "status", "statusCode", "targetStatus"); status != "" {
		parts = append(parts, "HTTP "+status)
	}

	for _, key := range []string{"duplicateUrls", "peerUrls", "crawlers", "blockedCrawlers"} {
		if vals := stringifyStringSlice(data[key]); len(vals) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(vals, maxHighlightedLinks))
		}
	}

	if errMsg := firstNonEmptyScalar(data, "parseError", "error"); errMsg != "" {
		parts = append(parts, "error="+truncateInline(errMsg))
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatGenericScannerHighlights(data)
}

func formatLighthouseHighlights(data map[string]any) string {
	details, ok := data["details"].(map[string]any)
	if !ok {
		return ""
	}

	items, ok := details["items"].([]any)
	if !ok || len(items) == 0 {
		return ""
	}

	limit := len(items)
	if limit > 2 {
		limit = 2
	}

	var parts []string

	for i := range limit {
		item, isMap := items[i].(map[string]any)
		if !isMap {
			continue
		}

		desc := firstNonEmptyScalar(item, "description", "url", "nodeLabel")
		if desc != "" {
			parts = append(parts, truncateInline(desc))
		}
	}

	return strings.Join(parts, " · ")
}

func formatGenericScannerHighlights(data map[string]any) string {
	ignored := map[string]bool{
		"axeIncomplete":    true,
		"lighthouseManual": true,
		"score":            true,
		"scoreDisplayMode": true,
		"details":          true,
		"evidenceCapture":  true,
	}

	keys := make([]string, 0, len(data))
	for key := range data {
		if !ignored[key] {
			keys = append(keys, key)
		}
	}

	sort.Strings(keys)

	var parts []string

	for _, key := range keys {
		if len(parts) >= maxHighlightedScalar {
			break
		}

		val := data[key]
		if scalar := stringifyScalar(val); scalar != "" {
			parts = append(parts, key+"="+truncateInline(scalar))
			continue
		}

		if list := stringifyStringSlice(val); len(list) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(list, maxHighlightedScalar))
		}
	}

	return strings.Join(parts, " · ")
}

func firstNonEmptyScalar(m map[string]any, keys ...string) string {
	for _, key := range keys {
		if val := stringifyScalar(m[key]); val != "" {
			return val
		}
	}

	return ""
}

func stringifyScalar(raw any) string {
	switch v := raw.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(v)
	case float64:
		if v == float64(int64(v)) {
			return strconv.FormatInt(int64(v), 10)
		}

		return strconv.FormatFloat(v, 'f', 2, 64)
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	case bool:
		return strconv.FormatBool(v)
	default:
		return ""
	}
}

func stringifyStringSlice(raw any) []string {
	switch slice := raw.(type) {
	case []string:
		out := make([]string, 0, len(slice))
		for _, item := range slice {
			if trimmed := strings.TrimSpace(item); trimmed != "" {
				out = append(out, trimmed)
			}
		}

		return out
	case []any:
		out := make([]string, 0, len(slice))
		for _, item := range slice {
			if s := stringifyScalar(item); s != "" {
				out = append(out, s)
			}
		}

		return out
	default:
		return nil
	}
}

func intFromAny(raw any, fallback int) int {
	switch v := raw.(type) {
	case int:
		return v
	case float64:
		return int(v)
	default:
		return fallback
	}
}

func joinBoundedStrings(values []string, limit int) string {
	if len(values) <= limit {
		return strings.Join(values, ", ")
	}

	return fmt.Sprintf("%s (+%d more)", strings.Join(values[:limit], ", "), len(values)-limit)
}

func truncateInline(value string) string {
	collapsed := strings.Join(strings.Fields(value), " ")
	runes := []rune(collapsed)

	if len(runes) <= maxValueSnippetRunes {
		return collapsed
	}

	return string(runes[:maxValueSnippetRunes-1]) + "…"
}
