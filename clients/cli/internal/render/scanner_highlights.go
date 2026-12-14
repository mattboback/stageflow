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
		return formatLinkCheckerHighlights(data)
	case "security-headers":
		return formatSecurityHighlights(data)
	case "content-seo":
		return formatContentSEOHighlights(data)
	case "marketing-seo":
		return formatMarketingSEOHighlights(data)
	case "schema-seo":
		return formatSchemaSEOHighlights(data)
	case "sitemap-seo":
		return formatSitemapSEOHighlights(data)
	case "seo":
		return formatSEOHighlights(data)
	case "lighthouse":
		return formatLighthouseHighlights(data)
	default:
		return formatGenericScannerHighlights(data)
	}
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

func formatContentSEOHighlights(data map[string]any) string {
	var parts []string

	if words := stringifyScalar(data["editorialWordCount"]); words != "" {
		label := "editorialWordCount=" + words
		minWords := firstNonEmptyScalar(data, "minRecommendedWords", "minEditorialWords", "minWords")

		if minWords != "" {
			label += fmt.Sprintf(" (min %s)", minWords)
		}

		parts = append(parts, label)
	}

	if sim := stringifyScalar(data["maxSimilarityPct"]); sim != "" {
		if !strings.HasSuffix(sim, "%") {
			sim += "%"
		}

		parts = append(parts, "maxSimilarityPct="+sim)
	}

	if stems := stringifyStringSlice(data["sharedKeywordStems"]); len(stems) > 0 {
		parts = append(parts, "sharedKeywordStems="+joinBoundedStrings(stems, maxHighlightedScalar))
	}

	if depth := stringifyScalar(data["crawlDepth"]); depth != "" {
		parts = append(parts, "crawlDepth="+depth)
	}

	if incoming := stringifyScalar(data["incomingContextualLinks"]); incoming != "" {
		parts = append(parts, "incomingContextualLinks="+incoming)
	} else if incomingList := stringifyContentSEOItems(data["incomingContextualLinks"]); len(incomingList) > 0 {
		parts = append(parts, "incomingContextualLinks="+joinBoundedStrings(incomingList, maxHighlightedLinks))
	}

	if imgs := stringifyContentSEOItems(data["flaggedImages"]); len(imgs) > 0 {
		parts = append(parts, "flaggedImages="+joinBoundedStrings(imgs, maxHighlightedLinks))
	}

	if missing := stringifyStringSlice(data["missingTrustSignals"]); len(missing) > 0 {
		parts = append(parts, "missingTrustSignals="+joinBoundedStrings(missing, maxHighlightedScalar))
	}

	if phones := stringifyContentSEOItems(data["phoneDiscrepancies"]); len(phones) > 0 {
		parts = append(parts, "phoneDiscrepancies="+joinBoundedStrings(phones, maxHighlightedLinks))
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatSEOHighlights(data)
}

func stringifyContentSEOItems(raw any) []string {
	if strs := stringifyStringSlice(raw); len(strs) > 0 {
		return strs
	}

	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil
	}

	out := make([]string, 0, len(items))
	for _, item := range items {
		m, isMap := item.(map[string]any)
		if !isMap {
			continue
		}

		if formatted := formatSingleContentSEOItem(m); formatted != "" {
			out = append(out, formatted)
		}
	}

	return out
}

func formatSingleContentSEOItem(m map[string]any) string {
	primary := firstNonEmptyScalar(m, "src", "url", "imageUrl", "pageUrl", "phone", "rawPhone", "selector", "id")

	var detailParts []string
	if kb := stringifyScalar(m["sizeKB"]); kb != "" {
		detailParts = append(detailParts, kb+" KB")
	} else if b := firstNonEmptyScalar(m, "byteSize", "bytes"); b != "" {
		detailParts = append(detailParts, b+" B")
	}

	if format := stringifyScalar(m["format"]); format != "" {
		detailParts = append(detailParts, format)
	}

	if extra := firstNonEmptyScalar(m, "reason", "phone", "rawPhone", "status"); extra != "" && extra != primary {
		detailParts = append(detailParts, truncateInline(extra))
	} else if pages := stringifyStringSlice(m["pages"]); len(pages) > 0 {
		detailParts = append(detailParts, joinBoundedStrings(pages, 2))
	}

	detail := strings.Join(detailParts, ", ")

	switch {
	case primary != "" && detail != "":
		return fmt.Sprintf("%s (%s)", truncateInline(primary), detail)
	case primary != "":
		return truncateInline(primary)
	default:
		return detail
	}
}

func formatMarketingSEOHighlights(data map[string]any) string {
	var parts []string

	if px := stringifyScalar(data["pixelWidth"]); px != "" {
		label := "width=" + px + "px"
		if maxPx := firstNonEmptyScalar(data, "maxRecommendedPx", "maxPx"); maxPx != "" {
			label += fmt.Sprintf(" (max %spx)", maxPx)
		}

		parts = append(parts, label)
	}

	if img := firstNonEmptyScalar(data, "imageUrl", "ogImage", "socialImage"); img != "" {
		parts = append(parts, "image="+truncateInline(img))
	}

	for _, key := range []string{"missing", "missingElements", "missingAttributes"} {
		if vals := stringifyStringSlice(data[key]); len(vals) > 0 {
			parts = append(parts, "missing="+joinBoundedStrings(vals, maxHighlightedScalar))
			break
		}
	}

	for _, key := range []string{"duplicateUrls", "peerUrls", "otherPages", "pages", "detectedPhones"} {
		if vals := stringifyStringSlice(data[key]); len(vals) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(vals, maxHighlightedLinks))
		}
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatSEOHighlights(data)
}

func summarizeSchemaEntities(raw any) string {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return ""
	}

	first, ok := items[0].(map[string]any)
	if !ok {
		return ""
	}

	var parts []string

	if types := stringifyStringSlice(first["types"]); len(types) > 0 {
		parts = append(parts, "type="+truncateInline(types[0]))
	} else if t := firstNonEmptyScalar(first, "entityType", "type"); t != "" {
		parts = append(parts, "type="+truncateInline(t))
	}

	for _, key := range []string{"missingFields", "missingProperties"} {
		if vals := stringifyStringSlice(first[key]); len(vals) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(vals, maxHighlightedScalar))
		}
	}

	if phone := stringifyScalar(first["rawPhone"]); phone != "" {
		parts = append(parts, "phone="+truncateInline(phone))
	}

	if id := stringifyScalar(first["id"]); id != "" {
		parts = append(parts, "@id="+truncateInline(id))
	}

	return strings.Join(parts, " · ")
}

func formatSchemaSEOHighlights(data map[string]any) string {
	var parts []string

	if schemaType := firstNonEmptyScalar(data, "schemaType", "entityType", "type"); schemaType != "" {
		parts = append(parts, "type="+truncateInline(schemaType))
	} else if types := stringifyStringSlice(data["schemaTypes"]); len(types) > 0 {
		parts = append(parts, "types="+joinBoundedStrings(types, maxHighlightedScalar))
	}

	if entityID := firstNonEmptyScalar(data, "entityId", "atId"); entityID != "" {
		parts = append(parts, "@id="+truncateInline(entityID))
	}

	for _, key := range []string{"missingFields", "missingRequired", "missingRecommended", "missing", "problems"} {
		if vals := stringifyStringSlice(data[key]); len(vals) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(vals, maxHighlightedScalar))
		}
	}

	for _, key := range []string{"entities", "incompleteServices", "invalidPhones", "unresolvedIds"} {
		if summary := summarizeSchemaEntities(data[key]); summary != "" {
			parts = append(parts, summary)
			break
		}
	}

	for _, key := range []string{"invalidFields", "errors", "conflictingPages"} {
		if vals := stringifyItemsOrStrings(data[key]); len(vals) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(vals, maxHighlightedLinks))
		}
	}

	if errMsg := firstNonEmptyScalar(data, "parseError", "error"); errMsg != "" {
		parts = append(parts, "error="+truncateInline(errMsg))
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatSEOHighlights(data)
}

func stringifyItemsOrStrings(raw any) []string {
	if strs := stringifyStringSlice(raw); len(strs) > 0 {
		return strs
	}

	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil
	}

	out := make([]string, 0, len(items))

	for _, item := range items {
		m, isMap := item.(map[string]any)
		if !isMap {
			continue
		}

		primary := firstNonEmptyScalar(m, "url", "loc", "imageLoc", "selector", "id")
		detail := firstNonEmptyScalar(m, "reason", "parseError", "error", "status")

		switch {
		case primary != "" && detail != "":
			out = append(out, fmt.Sprintf("%s (%s)", primary, truncateInline(detail)))
		case primary != "":
			out = append(out, primary)
		case detail != "":
			out = append(out, truncateInline(detail))
		}
	}

	return out
}

func formatSitemapSEOHighlights(data map[string]any) string {
	var parts []string

	if smURL := firstNonEmptyScalar(data, "sitemapUrl", "sitemap"); smURL != "" {
		parts = append(parts, "sitemap="+truncateInline(smURL))
	} else if checked := stringifyStringSlice(data["sitemapUrlsChecked"]); len(checked) > 0 {
		parts = append(parts, "sitemaps="+joinBoundedStrings(checked, maxHighlightedLinks))
	}

	if status := firstNonEmptyScalar(data, "status", "statusCode"); status != "" {
		parts = append(parts, "HTTP "+status)
	}

	if ct := stringifyScalar(data["contentType"]); ct != "" {
		parts = append(parts, "contentType="+truncateInline(ct))
	}

	for _, key := range []string{
		"unhealthyUrls",
		"brokenUrls",
		"brokenImages",
		"structuralProblems",
		"imageUrls",
		"missingPages",
		"missingUrls",
		"nonCanonicalUrls",
		"invalidDates",
		"futureDates",
		"urls",
		"deprecatedTags",
		"errors",
	} {
		if vals := stringifyItemsOrStrings(data[key]); len(vals) > 0 {
			parts = append(parts, key+"="+joinBoundedStrings(vals, maxHighlightedLinks))
		}
	}

	if len(parts) > 0 {
		return strings.Join(parts, " · ")
	}

	return formatSEOHighlights(data)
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
