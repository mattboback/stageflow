package render

import (
	"io"
	"os"
	"strings"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

const (
	ansiReset      = "\x1b[0m"
	ansiBold       = "\x1b[1m"
	ansiDim        = "\x1b[2m"
	ansiRed        = "\x1b[31m"
	ansiBoldRed    = "\x1b[1;31m"
	ansiGreen      = "\x1b[32m"
	ansiYellow     = "\x1b[33m"
	ansiCyan       = "\x1b[36m"
	scoreGoodMin   = 90
	scoreMediumMin = 70
)

type ansiStyler struct {
	enabled bool
}

func newANSIStyler(enabled bool) ansiStyler {
	return ansiStyler{enabled: enabled}
}

func shouldEnableColor(out io.Writer, noColor bool) bool {
	if noColor {
		return false
	}

	if os.Getenv("NO_COLOR") != "" {
		return false
	}

	if strings.EqualFold(os.Getenv("TERM"), "dumb") {
		return false
	}

	file, ok := out.(*os.File)
	if !ok {
		return false
	}

	if file.Name() == os.DevNull {
		return false
	}

	info, err := file.Stat()
	if err != nil {
		return false
	}

	return (info.Mode() & os.ModeCharDevice) != 0
}

func (s ansiStyler) wrap(code, text string) string {
	if !s.enabled || text == "" {
		return text
	}

	return code + text + ansiReset
}

func (s ansiStyler) bold(text string) string {
	return s.wrap(ansiBold, text)
}

func (s ansiStyler) dim(text string) string {
	return s.wrap(ansiDim, text)
}

func (s ansiStyler) green(text string) string {
	return s.wrap(ansiGreen, text)
}

func (s ansiStyler) severityBadge(severity report.IssueSeverity) string {
	badge := "[" + string(severity) + "]"
	if !s.enabled {
		return badge
	}

	switch severity {
	case report.IssueSeverityCritical:
		return s.wrap(ansiBoldRed, badge)
	case report.IssueSeveritySerious:
		return s.wrap(ansiRed, badge)
	case report.IssueSeverityModerate:
		return s.wrap(ansiYellow, badge)
	case report.IssueSeverityMinor:
		return s.wrap(ansiCyan, badge)
	case report.IssueSeverityInfo:
		return s.wrap(ansiDim, badge)
	default:
		return badge
	}
}

func (s ansiStyler) scoreValue(score int, text string) string {
	if !s.enabled {
		return text
	}

	switch {
	case score >= scoreGoodMin:
		return s.wrap(ansiGreen, text)
	case score >= scoreMediumMin:
		return s.wrap(ansiYellow, text)
	default:
		return s.wrap(ansiRed, text)
	}
}
