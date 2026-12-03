package aggregate

// axeReplacedLighthouseRules lists Lighthouse accessibility audit IDs whose
// concerns are owned by unrestricted axe-core coverage (including legacy
// reports where IssueDetail.Category was omitted).
var axeReplacedLighthouseRules = map[string]bool{
	"accesskeys":                 true,
	"aria-allowed-attr":          true,
	"aria-hidden-body":           true,
	"aria-hidden-focus":          true,
	"aria-required-attr":         true,
	"aria-roles":                 true,
	"aria-valid-attr":            true,
	"aria-valid-attr-value":      true,
	"button-name":                true,
	"bypass":                     true,
	"color-contrast":             true,
	"document-title":             true,
	"duplicate-id":               true,
	"empty-heading":              true,
	"form-field-multiple-labels": true,
	"frame-title":                true,
	"heading-order":              true,
	"html-has-lang":              true,
	"html-lang-valid":            true,
	"image-alt":                  true,
	"input-image-alt":            true,
	"label":                      true,
	"link-name":                  true,
	"list":                       true,
	"listitem":                   true,
	"meta-viewport":              true,
	"object-alt":                 true,
	"tabindex":                   true,
	"td-headers-attr":            true,
	"th-has-data-cells":          true,
	"valid-lang":                 true,
	"video-caption":              true,
}

// lighthouseSEOAuditsReplacedBySEO lists Lighthouse SEO audit IDs covered with
// deeper evidence by an unrestricted built-in seo scanner run.
var lighthouseSEOAuditsReplacedBySEO = map[string]bool{
	"canonical":        true,
	"hreflang":         true,
	"is-crawlable":     true,
	"link-text":        true,
	"meta-description": true,
	"robots-txt":       true,
}

// lighthouseAdditionalSEORules classifies remaining Lighthouse SEO rule
// evaluations for domain pass-count attribution.
var lighthouseAdditionalSEORules = map[string]bool{
	"crawlable-anchors": true,
	"font-size":         true,
	"http-status-code":  true,
	"plugins":           true,
	"tap-targets":       true,
}
