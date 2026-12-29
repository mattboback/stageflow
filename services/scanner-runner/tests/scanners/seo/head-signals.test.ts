import { describe, expect, it } from 'vitest';

import {
	decodeHtmlEntities,
	extractLinkHeaderCanonical,
	parseHtmlHeadSignals,
	parseLinkHeaderEntries
} from '../../../src/scanners/seo/checks/head-signals';
import { normalizeNavigationHeaders } from '../../../src/scanners/seo/shared/crawler-http';

describe('head-signals HTML tokenizer and Link header parser', () => {
	it('ignores commented-out tags, raw-text script/style/noscript/template blocks, and body tags', () => {
		const html = `<!doctype html>
<html>
<head>
	<!--
		<meta name="robots" content="noindex">
		<link rel="canonical" href="https://evil.example/commented">
	-->
	<title><link rel="canonical" href="https://evil.example/in-title"></title>
	<script>
		const tpl = '<meta name="robots" content="noindex"><link rel="canonical" href="https://evil.example/in-script">';
	</script>
	<style>/* <meta name="robots" content="noindex"> */</style>
	<noscript><meta name="robots" content="noindex"></noscript>
	<template><link rel="canonical" href="https://evil.example/in-template"></template>
	<link rel="canonical" href="https://example.com/real?a=1&amp;b=2">
	<meta name="robots" content="index, follow">
</head>
<body>
	<meta name="robots" content="noindex">
	<link rel="canonical" href="https://evil.example/in-body">
</body>
</html>`;

		const signals = parseHtmlHeadSignals(html);
		expect(signals.canonicalHref).toBe('https://example.com/real?a=1&b=2');
		expect(signals.hasNoindexMeta).toBe(false);
	});

	it('handles unquoted HTML5 attributes, single quotes, multi-token rel, and ignores data-* lookalikes', () => {
		const html = `<!doctype html>
<html>
<head>
	<link rel="alternate canonical" data-href="https://wrong.example/" href=https://example.com/unquoted?x=1&#38;y=2>
	<meta name='googlebot' data-content="index" content=noindex>
</head>
<body></body>
</html>`;

		const signals = parseHtmlHeadSignals(html);
		expect(signals.canonicalHref).toBe('https://example.com/unquoted?x=1&y=2');
		expect(signals.hasNoindexMeta).toBe(true);
	});

	it('ignores non-googlebot meta robots tags like bingbot or GPTBot', () => {
		const html = `<!doctype html>
<html>
<head>
	<meta name="bingbot" content="noindex">
	<meta name="GPTBot" content="noindex">
</head>
<body></body>
</html>`;

		const signals = parseHtmlHeadSignals(html);
		expect(signals.hasNoindexMeta).toBe(false);
	});

	it('decodes named and numeric HTML entities safely', () => {
		expect(decodeHtmlEntities('a&amp;b &#38; &#x26; &quot;hi&quot; &#39;ok&#39; &lt;tag&gt;')).toBe(
			'a&b & & "hi" \'ok\' <tag>'
		);
	});

	it('parses adversarial 128 KiB head markup in linear time without catastrophic backtracking', () => {
		const payload =
			'<head>' +
			'<link ' +
			'a=1 '.repeat(20_000) +
			'rel="canonical" href="https://example.com/fast">' +
			'<meta ' +
			'x '.repeat(20_000) +
			'name="robots" content="noindex">' +
			'</head>';

		const start = performance.now();
		const signals = parseHtmlHeadSignals(payload);
		const elapsedMs = performance.now() - start;

		expect(elapsedMs).toBeLessThan(1_000);
		expect(signals.canonicalHref).toBe('https://example.com/fast');
		expect(signals.hasNoindexMeta).toBe(true);
	});

	it('extracts canonical URL from comma-separated and newline-separated HTTP Link headers', () => {
		expect(
			extractLinkHeaderCanonical(
				'<https://example.com/style.css>; rel="preload"; as=style, <https://example.com/page>; rel="alternate canonical"'
			)
		).toBe('https://example.com/page');

		expect(
			extractLinkHeaderCanonical(
				'<https://example.com/en>; rel="alternate"; hreflang="en"\n<https://example.com/canonical>; rel=canonical'
			)
		).toBe('https://example.com/canonical');

		expect(extractLinkHeaderCanonical('<https://example.com/other>; rel="next"')).toBeNull();
		expect(extractLinkHeaderCanonical(null)).toBeNull();
	});

	it('parses both canonical and hreflang entries from HTTP Link headers and normalizes navigation headers', () => {
		const parsed = parseLinkHeaderEntries(
			'<https://example.com/en>; rel="canonical"\n<https://example.com/es>; rel="alternate"; hreflang="es-419", <https://example.com/fr>; rel=alternate; hreflang=fr'
		);
		expect(parsed).toEqual({
			canonicals: ['https://example.com/en'],
			hreflangs: [
				{ hreflang: 'es-419', href: 'https://example.com/es' },
				{ hreflang: 'fr', href: 'https://example.com/fr' }
			]
		});

		expect(
			normalizeNavigationHeaders({
				'X-Robots-Tag': 'googlebot: index',
				'x-robots-tag': 'GPTBot: noindex',
				'Set-Cookie': 'a=1; Secure',
				'set-cookie': 'b=2; Secure',
				'Cache-Control': 'no-cache',
				'cache-control': 'no-store'
			})
		).toEqual({
			'x-robots-tag': 'googlebot: index\nGPTBot: noindex',
			'set-cookie': 'a=1; Secure\nb=2; Secure',
			'cache-control': 'no-cache, no-store'
		});
	});
});
