// Package urlcheck provides pure helpers for validating and classifying URLs
// that the CLI submits as scan targets.
package urlcheck

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
)

// NormalizeTargets validates and normalizes raw scan target URLs. Bare hosts
// are prefixed with http:// to keep parity with the original CLI behavior.
func NormalizeTargets(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("at least one URL is required")
	}

	out := make([]string, 0, len(raw))
	for _, item := range raw {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			return nil, errors.New("URL list contains an empty item")
		}

		if !strings.Contains(trimmed, "://") {
			trimmed = "http://" + trimmed
		}

		u, err := url.Parse(trimmed)
		if err != nil {
			return nil, fmt.Errorf("invalid URL %q: %w", trimmed, err)
		}

		if u.Scheme != "http" && u.Scheme != "https" {
			return nil, fmt.Errorf("unsupported URL scheme %q in %q (expected http or https)", u.Scheme, trimmed)
		}

		if u.Host == "" {
			return nil, fmt.Errorf("invalid URL %q: missing host", trimmed)
		}

		out = append(out, trimmed)
	}

	return out, nil
}

// ValidateLocalTargets rejects submissions that would send private/loopback
// scan targets to a non-local API base URL.
func ValidateLocalTargets(apiBaseURL string, targetURLs []string) error {
	if !ContainsPrivateTargets(targetURLs) {
		return nil
	}

	isLocalAPI, err := IsLoopbackHost(apiBaseURL)
	if err != nil {
		return err
	}

	if !isLocalAPI {
		return fmt.Errorf(
			"refusing to submit private/loopback targets to a non-local API (%s); run the StageFlow stack locally and set --api to http://localhost:8080",
			apiBaseURL,
		)
	}

	return nil
}

// IsLoopbackHost reports whether the given URL's host resolves to a loopback
// literal (localhost or a loopback IP).
func IsLoopbackHost(rawURL string) (bool, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false, fmt.Errorf("invalid API URL %q: %w", rawURL, err)
	}

	host := u.Host
	if host == "" {
		return false, errors.New("API URL missing host")
	}

	if h, _, splitErr := net.SplitHostPort(host); splitErr == nil {
		host = h
	}

	host = strings.Trim(host, "[]")

	if strings.EqualFold(host, "localhost") {
		return true, nil
	}

	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true, nil
	}

	return false, nil
}

var extraPrivateIPPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fec0::/10"),
}

// ContainsPrivateTargets reports whether any of the URLs resolve to a
// private, loopback, link-local, unspecified, or reserved literal host.
func ContainsPrivateTargets(urls []string) bool {
	for _, raw := range urls {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}

		u, err := url.Parse(trimmed)
		if err != nil {
			continue
		}

		host := u.Host
		if host == "" {
			continue
		}

		if h, _, splitErr := net.SplitHostPort(host); splitErr == nil {
			host = h
		}

		host = strings.Trim(host, "[]")

		if isLocalhostHostname(host) {
			return true
		}

		if addr, parseErr := netip.ParseAddr(host); parseErr == nil && isPrivateAddr(addr) {
			return true
		}

		if ip := net.ParseIP(host); isPrivateLiteralIP(ip) {
			return true
		}
	}

	return false
}

func isLocalhostHostname(host string) bool {
	normalized := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")

	return normalized == "localhost" || strings.HasSuffix(normalized, ".localhost")
}

func isPrivateLiteralIP(ip net.IP) bool {
	if ip == nil {
		return false
	}

	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}

	return isPrivateAddr(addr)
}

func isPrivateAddr(addr netip.Addr) bool {
	addr = addr.WithZone("")
	if addr.Is4In6() {
		addr = addr.Unmap()
	}

	if addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsUnspecified() {
		return true
	}

	for _, prefix := range extraPrivateIPPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}

	return false
}
