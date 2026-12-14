package api

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/html"
)

const (
	discoveryBudget        = 45 * time.Second
	discoveryFetchTimeout  = 10 * time.Second
	discoveryMaxBodyBytes  = 5 << 20
	discoveryMaxRedirects  = 5
	discoveryMaxOriginHops = 2
	discoveryMaxSitemaps   = 25
	discoveryMaxCrawlPages = 120
	discoveryConcurrency   = 6
	discoveryCrawlDepth    = 4
	discoveryMaxCandidates = 1000
	discoveryMaxWarnings   = 20
	discoveryUserAgent     = "StageFlow-Discovery/1.0 (+https://stageflow.org)"
	discoverySourceSitemap = "sitemap"
	discoverySourceCrawl   = "crawl"
)

var errDiscoveryBlockedAddress = errors.New("connection to a disallowed address was blocked")

type discoveryResult struct {
	URLs        []string `json:"urls"`
	Source      string   `json:"source"`
	Truncated   bool     `json:"truncated"`
	Sources     []string `json:"sources"`
	Complete    bool     `json:"complete"`
	StopReasons []string `json:"stopReasons"`
	Warnings    []string `json:"warnings"`
}

// The connect-time check remains mandatory: redirects and changed DNS records
// must never route discovery into the host's private network.
func newDiscoveryClient(mode targetValidationMode) *http.Client {
	dialer := &net.Dialer{Timeout: discoveryFetchTimeout, Control: func(_, address string, _ syscall.RawConn) error {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return err
		}

		ip := net.ParseIP(host)
		if ip == nil || !isAllowedTargetIP(ip, mode) {
			return errDiscoveryBlockedAddress
		}

		return nil
	}}

	return &http.Client{Timeout: discoveryFetchTimeout, Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           dialer.DialContext,
		TLSHandshakeTimeout:   discoveryFetchTimeout,
		ResponseHeaderTimeout: discoveryFetchTimeout,
		DisableKeepAlives:     false,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       30 * time.Second,
	}, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > discoveryMaxRedirects {
			return errors.New("too many redirects")
		}

		if req.URL.User != nil || !sameDiscoveryOrigin(req.URL, via[0].URL) {
			return &discoveryOriginRedirectError{target: cloneDiscoveryURL(req.URL)}
		}

		return nil
	}}
}

// discoveryOriginRedirectError reports the refused destination so discovery can
// recognize a canonical-host redirect without ever following it implicitly.
type discoveryOriginRedirectError struct{ target *url.URL }

func (*discoveryOriginRedirectError) Error() string { return "redirect outside the discovery origin" }

// isDiscoveryOriginAlias reports whether to is the canonical address of the
// same site as from: the www/apex counterpart of the host, an http to https
// upgrade on default ports, or both. Any other host stays out of scope.
func isDiscoveryOriginAlias(from, to *url.URL) bool {
	if to.User != nil || sameDiscoveryOrigin(from, to) {
		return false
	}

	bare := func(u *url.URL) string { return strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.") }
	if bare(from) == "" || bare(from) != bare(to) {
		return false
	}

	if from.Scheme == to.Scheme {
		return (to.Scheme == "http" || to.Scheme == "https") && from.Port() == to.Port()
	}

	return from.Scheme == "http" && to.Scheme == "https" && from.Port() == "" && to.Port() == ""
}

func sameDiscoveryOrigin(a, b *url.URL) bool {
	port := func(u *url.URL) string {
		if u.Port() != "" {
			return u.Port()
		}

		if u.Scheme == "https" {
			return "443"
		}

		return "80"
	}

	return (a.Scheme == "http" || a.Scheme == "https") && a.Scheme == b.Scheme &&
		strings.EqualFold(a.Hostname(), b.Hostname()) &&
		port(a) == port(b)
}

type discoveryCandidate struct {
	url    string
	depth  int
	source string
}

type discoverer struct {
	client   *http.Client
	start    *url.URL
	result   discoveryResult
	seen     map[string]bool
	queue    []discoveryCandidate
	robots   []robotsRule
	maxPages int
}

func discoverPages(ctx context.Context, client *http.Client, start *url.URL, maxPages int) discoveryResult {
	if transport, ok := client.Transport.(*http.Transport); ok {
		defer transport.CloseIdleConnections()
	}

	ctx, cancel := context.WithTimeout(ctx, discoveryBudget)
	defer cancel()

	start = cloneDiscoveryURL(start)

	start.Fragment = ""
	if start.Path == "" {
		start.Path = "/"
	}

	d := &discoverer{
		maxPages: maxPages,
		client:   client,
		start:    start,
		seen:     make(map[string]bool),
		result: discoveryResult{
			URLs:        []string{},
			Source:      discoverySourceCrawl,
			Sources:     []string{},
			Complete:    true,
			StopReasons: []string{},
			Warnings:    []string{},
		},
	}

	sitemaps, robotsOK := d.readRobots(ctx)
	if !robotsOK {
		return d.result
	}
	// readRobots may have moved discovery to the site's canonical origin.
	start = d.start
	// Enforce robots, same-origin scope and query exclusions before every redirect.
	guardedClient := *client
	originalRedirect := client.CheckRedirect
	guardedClient.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if originalRedirect != nil {
			if err := originalRedirect(req, via); err != nil {
				return err
			}
		}

		if len(via) > discoveryMaxRedirects || req.URL.User != nil || !sameDiscoveryOrigin(req.URL, start) {
			return errors.New("redirect outside discovery scope")
		}

		if _, ok := d.normalize(req.URL.String(), start); !ok || !robotsAllow(d.robots, req.URL) {
			return errors.New("redirect excluded by discovery policy")
		}

		return nil
	}
	d.client = &guardedClient
	d.addCandidate(start.String(), start, 0, discoverySourceCrawl)
	d.fromSitemaps(ctx, sitemaps)
	d.crawl(ctx)

	if ctx.Err() != nil {
		d.stop("time_limit", "Discovery reached its time limit; the URL list is incomplete.")
	}

	if len(d.result.Sources) > 0 && containsDiscoveryString(d.result.Sources, discoverySourceSitemap) {
		d.result.Source = discoverySourceSitemap
	}

	return d.result
}

func cloneDiscoveryURL(u *url.URL) *url.URL { copyURL := *u; return &copyURL }

func containsDiscoveryString(values []string, value string) bool {
	for _, x := range values {
		if x == value {
			return true
		}
	}

	return false
}

func (d *discoverer) warn(message string) {
	if len(d.result.Warnings) < discoveryMaxWarnings && !containsDiscoveryString(d.result.Warnings, message) {
		d.result.Warnings = append(d.result.Warnings, message)
	}
}

func (d *discoverer) stop(reason, message string) {
	d.result.Complete = false
	d.result.Truncated = true

	if !containsDiscoveryString(d.result.StopReasons, reason) {
		d.result.StopReasons = append(d.result.StopReasons, reason)
	}

	d.warn(message)
}

func (d *discoverer) normalize(raw string, base *url.URL) (string, bool) {
	parsed, err := base.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.User != nil || !sameDiscoveryOrigin(parsed, d.start) {
		return "", false
	}

	parsed.Fragment = ""
	if parsed.Path == "" {
		parsed.Path = "/"
	}

	if len(parsed.String()) > maxURLLength {
		return "", false
	}

	if (parsed.RawQuery != "" || parsed.ForceQuery) && parsed.String() != d.start.String() {
		return "", false
	}
	// Canonicalize the origin only; paths and query values remain case sensitive.
	parsed.Scheme, parsed.Host = d.start.Scheme, d.start.Host

	return parsed.String(), true
}

func (d *discoverer) addCandidate(raw string, base *url.URL, depth int, source string) {
	normalized, ok := d.normalize(raw, base)
	if !ok || !looksLikePage(normalized) || d.seen[normalized] {
		return
	}

	if len(d.seen) >= discoveryMaxCandidates {
		d.stop("candidate_limit", "Discovery reached its candidate limit.")
		return
	}

	d.seen[normalized] = true

	parsed, err := url.Parse(normalized)
	if err != nil {
		return
	}

	if !robotsAllow(d.robots, parsed) {
		d.warn("Some pages were excluded by robots.txt.")
		return
	}

	d.queue = append(d.queue, discoveryCandidate{url: normalized, depth: depth, source: source})
}

func (d *discoverer) fetch(ctx context.Context, target string) ([]byte, string, *url.URL, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, http.NoBody)
	if err != nil {
		return nil, "", nil, err
	}

	req.Header.Set("User-Agent", discoveryUserAgent)

	resp, err := d.client.Do(req)
	if err != nil {
		return nil, "", nil, err
	}

	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return nil, "", nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, discoveryMaxBodyBytes+1))
	if err != nil {
		return nil, "", nil, err
	}

	if len(body) > discoveryMaxBodyBytes {
		return nil, "", nil, errors.New("response exceeds the 5 MiB body limit")
	}

	return body, resp.Header.Get("Content-Type"), resp.Request.URL, nil
}

type sitemapFetchOutcome struct {
	finalURL       *url.URL
	entries        []string
	children       []string
	candidateLimit bool
	isURLSet       bool
	warning        string
}

func (d *discoverer) nextSitemapBatch(
	candidates []string,
	seen map[string]bool,
) (batch, remaining []string, hitLimit bool) {
	for len(candidates) > 0 && len(batch) < discoveryConcurrency {
		raw := candidates[0]
		candidates = candidates[1:]

		target, ok := d.normalize(raw, d.start)
		if !ok || seen[target] || !d.sitemapAllowed(target) {
			continue
		}

		if len(seen) >= discoveryMaxSitemaps {
			d.stop("sitemap_limit", "Discovery reached its sitemap limit.")
			return batch, candidates, true
		}

		seen[target] = true
		batch = append(batch, target)
	}

	return batch, candidates, false
}

func (d *discoverer) fetchSitemapBatch(ctx context.Context, batch []string) []sitemapFetchOutcome {
	outcomes := make([]sitemapFetchOutcome, len(batch))

	var wg sync.WaitGroup

	for i, target := range batch {
		wg.Add(1)

		go func(idx int, sitemapURL string) {
			defer wg.Done()

			outcomes[idx] = d.fetchSitemapOutcome(ctx, sitemapURL)
		}(i, target)
	}

	wg.Wait()

	return outcomes
}

func (d *discoverer) applySitemapOutcome(
	out sitemapFetchOutcome,
	seen map[string]bool,
	candidates []string,
) []string {
	if out.warning != "" {
		d.warn(out.warning)
	}

	if out.isURLSet {
		d.addSource(discoverySourceSitemap)

		for _, loc := range out.entries {
			d.addCandidate(loc, out.finalURL, 0, discoverySourceSitemap)
		}
	}

	if out.candidateLimit {
		d.stop("candidate_limit", "Discovery reached its candidate limit.")
	}

	for _, child := range out.children {
		if len(candidates) >= discoveryMaxCandidates {
			d.stop("candidate_limit", "Discovery reached its candidate limit.")
			break
		}

		if !seen[child] {
			candidates = append(candidates, child)
		}
	}

	return candidates
}

func (d *discoverer) fromSitemaps(ctx context.Context, candidates []string) {
	candidates = append(candidates, d.start.ResolveReference(&url.URL{Path: "/sitemap.xml"}).String())
	seen := make(map[string]bool)

	for len(candidates) > 0 && ctx.Err() == nil {
		batch, remaining, hitLimit := d.nextSitemapBatch(candidates, seen)
		candidates = remaining

		if len(batch) == 0 {
			break
		}

		for _, out := range d.fetchSitemapBatch(ctx, batch) {
			candidates = d.applySitemapOutcome(out, seen, candidates)
		}

		if hitLimit {
			return
		}
	}
}

func (d *discoverer) sitemapAllowed(target string) bool {
	parsed, err := url.Parse(target)
	if err != nil {
		return false
	}

	if !robotsAllow(d.robots, parsed) {
		d.warn("Some sitemaps were excluded by robots.txt.")
		return false
	}

	return true
}

func (d *discoverer) fetchSitemapOutcome(ctx context.Context, target string) sitemapFetchOutcome {
	body, _, finalURL, err := d.fetch(ctx, target)
	if err != nil {
		if err.Error() != "HTTP 404" && err.Error() != "HTTP 410" {
			return sitemapFetchOutcome{warning: "A sitemap could not be read; HTML link discovery continued."}
		}

		return sitemapFetchOutcome{}
	}

	var doc sitemapDocument
	if xml.Unmarshal(body, &doc) != nil {
		return sitemapFetchOutcome{warning: "A sitemap was not valid XML; HTML link discovery continued."}
	}

	switch doc.XMLName.Local {
	case "urlset":
		entries := make([]string, 0, len(doc.URLs))
		for _, entry := range doc.URLs {
			entries = append(entries, entry.Loc)
		}

		return sitemapFetchOutcome{
			finalURL: finalURL,
			entries:  entries,
			isURLSet: true,
		}
	case "sitemapindex":
		children := make([]string, 0, len(doc.Sitemaps))
		limited := false

		for _, child := range doc.Sitemaps {
			if candidate, ok := d.normalize(child.Loc, finalURL); ok {
				children = append(children, candidate)
			}

			if len(children) >= discoveryMaxCandidates {
				limited = true
				break
			}
		}

		return sitemapFetchOutcome{
			finalURL:       finalURL,
			children:       children,
			candidateLimit: limited,
		}
	default:
		return sitemapFetchOutcome{warning: "A sitemap response was not a sitemap; HTML link discovery continued."}
	}
}

func (d *discoverer) addSource(source string) {
	if !containsDiscoveryString(d.result.Sources, source) {
		d.result.Sources = append(d.result.Sources, source)
	}
}

type sitemapDocument struct {
	XMLName  xml.Name
	URLs     []sitemapLoc `xml:"url"`
	Sitemaps []sitemapLoc `xml:"sitemap"`
}
type sitemapLoc struct {
	Loc string `xml:"loc"`
}

type htmlCrawlOutcome struct {
	finalURL     *url.URL
	links        []string
	baseHref     string
	linksLimited bool
	ok           bool
	stopReason   string
	stopMessage  string
	warning      string
}

//nolint:gocognit,gocyclo // Coordinates bounded concurrent HTML fetches and direct sitemap URL acceptance up to maxPages.
func (d *discoverer) crawl(ctx context.Context) {
	accepted := make(map[string]bool)
	fetches := 0

	for len(d.queue) > 0 && ctx.Err() == nil {
		if fetches >= discoveryMaxCrawlPages {
			d.acceptRemainingSitemapCandidates(accepted)
			break
		}

		var batch []discoveryCandidate

		inBatch := make(map[string]bool, discoveryConcurrency)

		for len(d.queue) > 0 && len(batch) < discoveryConcurrency && fetches < discoveryMaxCrawlPages {
			current := d.queue[0]
			d.queue = d.queue[1:]

			if accepted[current.url] || inBatch[current.url] {
				continue
			}

			inBatch[current.url] = true
			fetches++

			batch = append(batch, current)
		}

		if len(batch) == 0 {
			break
		}

		outcomes := make([]htmlCrawlOutcome, len(batch))

		var wg sync.WaitGroup

		for i, candidate := range batch {
			wg.Add(1)
			go func(idx int, targetURL string) {
				defer wg.Done()

				outcomes[idx] = d.fetchHTMLPageOutcome(ctx, targetURL)
			}(i, candidate.url)
		}

		wg.Wait()

		limitReached := false

		for i, out := range outcomes {
			if out.stopReason != "" {
				d.stop(out.stopReason, out.stopMessage)
			}

			if out.warning != "" {
				d.warn(out.warning)
			}

			if !out.ok {
				continue
			}

			final := out.finalURL.String()
			if !accepted[final] {
				if len(d.result.URLs) >= d.maxPages {
					d.stop("url_limit", "Discovery reached its URL limit.")

					limitReached = true

					break
				}

				accepted[final] = true
				d.seen[final] = true
				d.result.URLs = append(d.result.URLs, final)
			}

			d.addSource(batch[i].source)
			d.queueExtractedLinks(out.links, out.baseHref, out.linksLimited, out.finalURL, batch[i].depth)
		}

		if limitReached {
			break
		}
	}
}

func (d *discoverer) acceptRemainingSitemapCandidates(accepted map[string]bool) {
	hasRemainingCrawl := false

	for len(d.queue) > 0 {
		current := d.queue[0]
		d.queue = d.queue[1:]

		if accepted[current.url] {
			continue
		}

		if current.source != discoverySourceSitemap {
			hasRemainingCrawl = true
			continue
		}

		if len(d.result.URLs) >= d.maxPages {
			d.stop("url_limit", "Discovery reached its URL limit.")
			return
		}

		accepted[current.url] = true
		d.result.URLs = append(d.result.URLs, current.url)
		d.addSource(discoverySourceSitemap)
	}

	if hasRemainingCrawl {
		d.stop("page_limit", fmt.Sprintf("Discovery reached its %d HTML-page fetch limit.", discoveryMaxCrawlPages))
	}
}

func (d *discoverer) fetchHTMLPageOutcome(ctx context.Context, target string) htmlCrawlOutcome {
	body, contentType, finalURL, err := d.fetch(ctx, target)
	if err != nil {
		return htmlCrawlOutcome{
			stopReason:  "page_fetch_failed",
			stopMessage: "A page could not be fetched; discovery coverage is incomplete.",
		}
	}

	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil || (mediaType != "text/html" && mediaType != "application/xhtml+xml") {
		return htmlCrawlOutcome{warning: "Non-HTML links were excluded."}
	}

	final, ok := d.normalize(finalURL.String(), finalURL)
	if !ok {
		return htmlCrawlOutcome{
			stopReason:  "redirect_excluded",
			stopMessage: "A redirect destination was excluded from discovery.",
		}
	}

	if !robotsAllow(d.robots, finalURL) {
		return htmlCrawlOutcome{warning: "Some redirect destinations were excluded by robots.txt."}
	}

	normalizedURL, err := url.Parse(final)
	if err != nil {
		return htmlCrawlOutcome{}
	}

	links, baseHref, linksLimited := extractDiscoveryLinks(body)

	return htmlCrawlOutcome{
		finalURL:     normalizedURL,
		links:        links,
		baseHref:     baseHref,
		linksLimited: linksLimited,
		ok:           true,
	}
}

func (d *discoverer) queueExtractedLinks(
	links []string,
	baseHref string,
	linksLimited bool,
	finalURL *url.URL,
	depth int,
) {
	if linksLimited {
		d.stop("candidate_limit", "Discovery reached its candidate limit.")
	}

	base := finalURL
	if parsed, err := finalURL.Parse(
		baseHref,
	); baseHref != "" && err == nil && parsed.User == nil &&
		sameDiscoveryOrigin(parsed, d.start) {
		base = parsed
	}

	for _, href := range links {
		if depth >= discoveryCrawlDepth {
			d.checkDepthLimit(href, base)
			continue
		}

		d.addCandidate(href, base, depth+1, discoverySourceCrawl)
	}
}

func (d *discoverer) checkDepthLimit(href string, base *url.URL) {
	candidate, valid := d.normalize(href, base)
	if !valid || !looksLikePage(candidate) || d.seen[candidate] {
		return
	}

	parsed, err := url.Parse(candidate)
	if err == nil && robotsAllow(d.robots, parsed) {
		d.stop("depth_limit", "Discovery reached its link-depth limit.")
	}
}

func extractDiscoveryLinks(body []byte) ([]string, string, bool) {
	links := []string{}
	base := ""
	limited := false

	tokenizer := html.NewTokenizer(bytes.NewReader(body))
	for {
		tokenType := tokenizer.Next()
		if tokenType == html.ErrorToken {
			return links, base, limited
		}

		if tokenType != html.StartTagToken && tokenType != html.SelfClosingTagToken {
			continue
		}

		token := tokenizer.Token()

		href, found := discoveryTokenHref(token)
		if !found {
			continue
		}

		if token.Data == "base" && base == "" {
			base = href
		}

		if token.Data != "a" {
			continue
		}

		if len(links) >= discoveryMaxCandidates {
			limited = true
			continue
		}

		links = append(links, href)
	}
}

func discoveryTokenHref(token html.Token) (string, bool) {
	if token.Data != "a" && token.Data != "base" {
		return "", false
	}

	for _, attr := range token.Attr {
		if attr.Key == "href" {
			return attr.Val, true
		}
	}

	return "", false
}

func looksLikePage(link string) bool {
	parsed, err := url.Parse(link)
	if err != nil {
		return false
	}

	if strings.HasPrefix(parsed.Path, "/cdn-cgi/") {
		return false
	}

	switch strings.ToLower(path.Ext(parsed.Path)) {
	case "", ".html", ".htm", ".php", ".asp", ".aspx":
		return true
	}

	return false
}

// readRobots fetches robots.txt for the start origin. A site that redirects its
// whole origin to a canonical alias (apex to www, http to https) is re-anchored
// there first, so the rules and every later fetch belong to the origin that
// actually serves the pages.
func (d *discoverer) readRobots(ctx context.Context) ([]string, bool) {
	var (
		body []byte
		err  error
	)

	for hops := 0; ; hops++ {
		body, _, _, err = d.fetch(ctx, d.start.ResolveReference(&url.URL{Path: "/robots.txt"}).String())

		var redirect *discoveryOriginRedirectError
		if hops >= discoveryMaxOriginHops || !errors.As(err, &redirect) ||
			!isDiscoveryOriginAlias(d.start, redirect.target) {
			break
		}

		canonical := cloneDiscoveryURL(d.start)
		canonical.Scheme, canonical.Host = redirect.target.Scheme, redirect.target.Host
		d.start = canonical
		d.warn("The site redirects to " + canonical.Scheme + "://" + canonical.Host + "; discovery used that address.")
	}

	if err != nil {
		if err.Error() == "HTTP 404" || err.Error() == "HTTP 410" {
			return nil, true
		}

		d.stop("robots_unavailable", "robots.txt could not be checked; discovery did not fetch site pages.")

		return nil, false
	}

	rules, bodySitemaps, parseErr := parseDiscoveryRobots(body)
	if parseErr != nil {
		d.stop("robots_unavailable", "robots.txt exceeded parsing limits; discovery did not fetch site pages.")
		return nil, false
	}

	d.robots = rules

	return bodySitemaps, true
}
