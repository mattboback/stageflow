/** Concrete examples are templates: use the page's actual content and canonical URL. */
export const SEO_FIXES: Record<string, string> = {
	'missing-title':
		'Add <title>Page topic | Site name</title> inside <head>, with a unique title describing this page.',
	'title-length':
		'Edit <title>Page topic | Site name</title> to clearly describe the page. Aim for roughly 50–60 characters when that preserves meaning.',
	'missing-description':
		'Add <meta name="description" content="A concise, accurate summary of this page."> inside <head>.',
	'description-length':
		'Edit <meta name="description" content="A useful summary of this page and why to visit it.">. Aim for roughly 120–160 characters when appropriate.',
	'missing-h1': 'Add <h1>Main topic of this page</h1> as the visible primary heading.',
	'multiple-h1':
		'Keep the primary page heading as <h1>; use <h2> for sections and <h3> for their subsections.',
	'heading-hierarchy':
		'Nest sections in order: <h1>Page</h1>, <h2>Section</h2>, <h3>Subsection</h3>. Choose heading levels for structure rather than size.',
	'empty-headings':
		'Provide descriptive text inside every heading element (<h1>–<h6>), or remove empty heading tags used purely for layout spacing.',
	'images-missing-alt':
		'Add <img src="…" alt="Describe the information in this image">. Use alt="" for decorative images.',
	'missing-og-tags':
		'Add <meta property="og:title" content="Page title">, <meta property="og:description" content="Page summary"> and <meta property="og:image" content="https://your-site.example/share.jpg"> inside <head>.',
	'invalid-social-image':
		'Set og:image and twitter:image to absolute https:// URLs that return a valid 200 image response (PNG, JPEG, or WebP) rather than a relative path or HTML error page.',
	'incomplete-social-meta':
		'Include <meta property="og:url" content="…"> matching the canonical URL, <meta property="og:type" content="website"> (or "article"), and <meta name="twitter:card" content="summary_large_image"> inside <head>.',
	'missing-canonical':
		'Add <link rel="canonical" href="https://your-site.example/this-page"> inside <head>, using the preferred public URL of this page.',
	'invalid-canonical':
		'Ensure a single <link rel="canonical" href="https://your-site.example/this-page"> is placed inside <head> using an absolute HTTPS URL without URL fragments (#).',
	'canonical-target-unhealthy':
		'Point <link rel="canonical"> directly to the final, indexable HTTP 200 destination URL, avoiding 3xx redirects, 4xx/5xx error pages, and canonical chains or loops.',
	'missing-viewport':
		'Add <meta name="viewport" content="width=device-width, initial-scale=1"> inside <head>. Do not disable zoom.',
	'missing-language':
		'Set <html lang="en"> to the language actually used by this page; use the correct language code.',
	'missing-structured-data':
		'When the page represents a supported entity, add <script type="application/ld+json"> with valid schema.org data describing its actual content. Validate it before publishing.',
	'invalid-structured-data':
		'Fix the JSON syntax inside <script type="application/ld+json"> so JSON.parse succeeds without trailing commas, unescaped quotes, or template placeholders.',
	'malformed-schema-org':
		'Include "@context": "https://schema.org", a valid "@type", and all required Rich Result properties (such as headline/author for Article or name/offers for Product).',
	'noindex-detected':
		'If this page should appear in search results, remove "noindex" from <meta name="robots"> and the X-Robots-Tag HTTP response header.',
	'conflicting-robots':
		'Remove contradictory robots directives (such as index + noindex or meta robots conflicting with X-Robots-Tag) so crawlers receive one unambiguous instruction.',
	'noindex-non-self-canonical':
		'Avoid combining noindex with a canonical pointing to another URL: either remove noindex to consolidate signals into the canonical target, or use a self-referencing canonical on intentional noindex pages.',
	'thin-content':
		'Add the information visitors need to complete this page’s purpose. Remove empty placeholder sections; a useful contact or utility page does not need filler text.',
	'dead-end-page':
		'Include at least one crawlable internal <a href="/…"> navigation link so users and search crawlers can continue exploring your site.',
	'internal-nofollow':
		'Remove rel="nofollow" from internal links to trusted pages on your own site so PageRank and discovery signals flow normally.',
	'generic-link-text':
		'Replace vague anchor text like "click here" or "read more" with specific text describing the destination page (e.g., "View API pricing").',
	'duplicate-title':
		'Give each distinct canonical page a unique <title> reflecting its specific topic so search engines and users can tell pages apart.',
	'duplicate-description':
		'Write a distinct <meta name="description"> for each canonical page summarizing what makes that page unique.',
	'duplicate-h1':
		'Give each distinct canonical page a unique primary <h1> heading matching its specific content.',
	'orphan-page':
		'Link to this page from relevant navigation menus, hub pages, or contextual internal content so crawlers and visitors can discover it.',
	'invalid-hreflang':
		'Use valid BCP-47 language and ISO 3166-1 alpha-2 region codes (for example "en-GB" instead of "en-UK"), absolute https:// URLs, and at most one tag per language code.',
	'hreflang-missing-self':
		'Include a self-referencing <link rel="alternate" hreflang="…" href="…"> pointing to this page’s own canonical URL alongside alternate language links.',
	'hreflang-missing-return-link':
		'Ensure every alternate language page reciprocates with a <link rel="alternate" hreflang="…" href="…"> pointing back to this page.',
	'hreflang-missing-x-default':
		'Add <link rel="alternate" hreflang="x-default" href="…"> pointing to your language-selector or default fallback page.',
	'robots-txt-missing':
		'Serve a plain-text /robots.txt file with User-agent: *, Allow: /, and a Sitemap: URL pointing to your XML sitemap.',
	'robots-txt-invalid':
		'Serve /robots.txt with HTTP 200 and Content-Type: text/plain (not an HTML SPA fallback), using valid User-agent, Allow, Disallow, and Sitemap directives.',
	'robots-missing-sitemap':
		'Add a Sitemap: https://your-site.example/sitemap.xml line to /robots.txt so search crawlers discover your sitemap automatically.',
	'robots-blocks-indexing':
		'Remove Disallow: / under User-agent: * or User-agent: Googlebot in /robots.txt on production sites that should be indexed.',
	'sitemap-invalid':
		'Serve a valid UTF-8 XML <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"> (or <sitemapindex>) under 50 MB / 50,000 URLs with valid absolute <loc> URLs and ISO-8601 <lastmod> dates.',
	'sitemap-dirty-urls':
		'Include only HTTP 200, indexable, canonical URLs in sitemap.xml — remove noindex, redirecting, 4xx/5xx, or robots-disallowed URLs, and add missing indexable canonical pages.',
	'llms-txt':
		'Publish a plain-text Markdown /llms.txt file starting with an H1 site title (# Site Name), a > summary blockquote, and curated Markdown links to key documentation or product pages.',
	'llms-txt-links-and-coverage':
		'Ensure /llms.txt links resolve to HTTP 200 indexable content pages with valid #fragment anchors, remove raw /sitemap.xml links, and include key depth-1 trust and legal pages such as /about, /services, and /privacy.',
	'ai-crawler-blocked':
		'Review /robots.txt and X-Robots-Tag rules for GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, PerplexityBot, and Google-Extended to confirm whether blocking AI search/training crawlers is intentional.',
	'crawl-budget-hygiene':
		'Enable Brotli (br) or Gzip HTML response compression for documents over 10 KB and configure CDN/edge or server caching so Time to First Byte (TTFB) stays well below 1500 ms.',
	'social-image-metadata':
		'Use a raster PNG, JPEG, or WebP og:image (avoid SVG) and declare <meta property="og:image:width" content="1200">, <meta property="og:image:height" content="630">, and <meta property="og:image:alt" content="…"> inside <head>.',
	'origin-canonicalization':
		'Redirect all non-canonical HTTP and www/apex origin variants directly to your single canonical HTTPS host in one permanent 301 or 308 hop, avoiding multi-hop chains, temporary 302/307 redirects, and split-host 200 responses.',
	'trailing-slash-consistency':
		'Enforce one consistent URL trailing-slash convention across all <link rel="canonical"> tags and internal <a href> links on the origin.',
	'internal-link-redirects':
		'Update internal <a href> links so they point directly to the final HTTP 200 canonical destination URL without intermediate 3xx redirects or non-canonical query/path variants.',
	'serp-site-icon':
		'Serve an HTTP 200 site icon crawlable by Googlebot in /robots.txt at >= 48x48px (ideally multiples of 48px such as 48x48, 96x96, 144x144, or an SVG <link rel="icon" type="image/svg+xml">) so Google Search can display your favicon in SERPs.'
};
