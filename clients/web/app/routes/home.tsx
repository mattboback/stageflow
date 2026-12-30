import { MAX_SCAN_PAGES } from '../lib/scan-policy';
import { ScanProfileSelector } from '../components/ScanProfileSelector';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, type MetaFunction } from 'react-router';

import { DiscoveryPreview } from '../components/DiscoveryPreview';
import { SiteHeader } from '../components/SiteHeader';
import { SiteFooter } from '../components/SiteFooter';
import { Delta } from '../components/Delta';
import { Gauge } from '../components/Gauge';
import { DEMO_CROP } from '../lib/demo/demo-crop';
import { clamp, type Rect, type ViewBox } from '../lib/report/screenshot-crop';
import { DEMO_SUMMARY } from '../lib/demo/demo-summary';
import DEMO_TERMINAL from '../lib/demo/demo-terminal.json';
import {
	ScanUnavailableError,
	discoverPages,
	submitScanJob,
	type DiscoverPagesResponse
} from '../lib/api/client';
import { SCANNER_META } from '../lib/report/scanner-identity';
import { scoreBandFor } from '../lib/report/score-band';
import { normalizeUrlInput, validateHttpUrl } from '../lib/url';
import {
	buildSiteMeta,
	DOCS_URL,
	HOME_DESCRIPTION,
	HOME_TITLE,
	IS_HOSTED_DEMO,
	SITE_NAME,
	SITE_URL
} from '../lib/site-metadata';
import homeStyles from './home.css?url';

export const links = () => [{ rel: 'stylesheet', href: homeStyles }];

export const meta: MetaFunction = () => [
	...buildSiteMeta({
		title: HOME_TITLE,
		description: HOME_DESCRIPTION
	}),
	{
		'script:ld+json': {
			'@context': 'https://schema.org',
			'@type': 'SoftwareApplication',
			name: SITE_NAME,
			url: SITE_URL,
			applicationCategory: 'DeveloperApplication',
			description: HOME_DESCRIPTION
		}
	}
];

const STEPS = [
	{
		title: 'Scan your site',
		body: 'Enter a URL and pick the pages. Each scanner runs in its own container.'
	},
	{
		title: 'Fix what matters first',
		body: 'Findings are ranked by severity, each with the page, the element and a specific fix.'
	},
	{
		title: 'Compare the next deploy',
		body: 'Keep a reviewed report as your baseline to see what later scans add or fix. Optional.'
	}
] as const;

// Keep the billing control and the text above it readable together. A compact
// context window avoids both a tiny control and an enlarged icon-only crop.
function heroCrop(pageWidth: number, pageHeight: number, element: Rect): ViewBox {
	const width = Math.min(pageWidth, 760);
	const height = Math.min(pageHeight, 270);
	return {
		x: clamp(element.x - 64, 0, pageWidth - width),
		y: clamp(element.y - 120, 0, pageHeight - height),
		width,
		height
	};
}

const cropView = DEMO_CROP
	? heroCrop(DEMO_CROP.pageWidth, DEMO_CROP.pageHeight, DEMO_CROP.element)
	: null;

// Captured from the CLI by just demo-fixture; demo_terminal_test.go holds it
// to what `stageflow diff` prints for the sample deployment.
const terminalOutput = DEMO_TERMINAL.output.split('\n');

const demoBand = scoreBandFor(DEMO_SUMMARY.currentScore);

export default function Home() {
	const navigate = useNavigate();
	const [url, setUrl] = useState('');
	const [profile, setProfile] = useState<'production' | 'staging'>('production');
	const [submitting, setSubmitting] = useState(false);
	const submittingRef = useRef(false);
	const discoverAbortRef = useRef<AbortController | null>(null);
	const [retry, setRetry] = useState<'single' | 'selection' | null>(null);
	const [urlError, setUrlError] = useState<string | null>(null);
	const [discovering, setDiscovering] = useState(false);
	const [discoveryPreview, setDiscoveryPreview] = useState<DiscoverPagesResponse | null>(null);

	useEffect(() => {
		return () => {
			discoverAbortRef.current?.abort();
		};
	}, []);

	function abortDiscovery() {
		if (discoverAbortRef.current) {
			discoverAbortRef.current.abort();
			discoverAbortRef.current = null;
		}
	}

	function checkedSeed(): string | null {
		const normalized = normalizeUrlInput(url);
		if (!normalized) {
			setUrlError('Enter a URL to scan.');
			return null;
		}
		const checked = validateHttpUrl(normalized);
		if (!checked.ok) {
			setUrlError(checked.reason);
			return null;
		}
		setUrlError(null);
		return checked.url;
	}
	async function submitURLs(targets: string[], selection = false) {
		if (submittingRef.current) return;
		abortDiscovery();
		setRetry(null);
		if (targets.length > MAX_SCAN_PAGES) {
			setUrlError(`A scan can contain at most ${MAX_SCAN_PAGES} URLs. Select fewer pages.`);
			return;
		}
		submittingRef.current = true;
		setSubmitting(true);
		setUrlError(null);
		try {
			const job = await submitScanJob({
				mode: 'url',
				file: null,
				urls: targets,
				profile,
				// Empty selection lets the server run all scanners enabled in its /api/v1/scanners catalog.
				scanners: [],
				screenshot: true
			});
			await navigate(`/scan/${encodeURIComponent(job.job_id)}`);
		} catch (error) {
			if (error instanceof ScanUnavailableError) setRetry(selection ? 'selection' : 'single');
			setUrlError(error instanceof Error ? error.message : 'Could not submit the scan.');
		} finally {
			submittingRef.current = false;
			setSubmitting(false);
		}
	}
	async function onScan(event: React.SyntheticEvent) {
		event.preventDefault();
		const seed = checkedSeed();
		if (seed) await submitURLs([seed]);
	}
	async function onScanWebsite() {
		const seed = checkedSeed();
		if (!seed) return;
		abortDiscovery();
		const controller = new AbortController();
		discoverAbortRef.current = controller;
		setRetry(null);
		setDiscovering(true);
		setDiscoveryPreview(null);
		try {
			const result = await discoverPages(seed, controller.signal);
			if (controller.signal.aborted) return;
			setDiscoveryPreview(result);
		} catch (error) {
			if (controller.signal.aborted) return;
			setUrlError(error instanceof Error ? error.message : 'Could not discover website pages.');
		} finally {
			if (discoverAbortRef.current === controller) {
				discoverAbortRef.current = null;
				setDiscovering(false);
			}
		}
	}

	return (
		<>
			<SiteHeader />

			<main id="main">
				{/* HERO — URL in, one report out */}
				<section className="hero" aria-labelledby="hero-heading">
					<div className="wrap hero__grid">
						<div className="hero__copy">
							<h1 id="hero-heading">Find what to fix on your website</h1>
							<p className="hero__lede">
								Nine scanners check accessibility, performance, SEO, links and security. You get one
								report, ranked by severity, with the evidence and the fix for each finding.
							</p>
							<form className="scanbar" onSubmit={(event) => void onScan(event)} noValidate>
								<label className="sr-only" htmlFor="url">
									URL to scan
								</label>
								<div className="scanbar__field">
									<input
										className="input scanbar__input"
										id="url"
										type="url"
										inputMode="url"
										autoComplete="url"
										placeholder="https://example.com"
										value={url}
										disabled={submitting || discovering}
										aria-invalid={urlError && !retry ? true : undefined}
										aria-describedby={urlError ? 'url-error' : undefined}
										onChange={(e) => {
											abortDiscovery();
											setUrl(e.target.value);
											setRetry(null);
											setDiscoveryPreview(null);
											if (urlError) setUrlError(null);
										}}
									/>
									{urlError && (
										<span className="scanbar__err" id="url-error" role="alert">
											{urlError}
										</span>
									)}
								</div>
								<button
									className="btn btn--primary btn--lg"
									type="submit"
									disabled={submitting || discovering}
								>
									{submitting ? 'Starting…' : retry === 'single' ? 'Retry scan' : 'Scan'}{' '}
									<span className="ar" aria-hidden="true">
										→
									</span>
								</button>
							</form>
							<div className="scanbar__opts">
								{/* "Scan" checks the one URL; this lists the site's pages to
								    choose from first. */}
								<div className="scanbar__discover">
									<button
										type="button"
										className="btn btn--ghost btn--sm"
										disabled={discovering || submitting}
										aria-label={discovering ? undefined : 'Find pages on this site to scan'}
										aria-describedby="discover-hint"
										onClick={() => void onScanWebsite()}
									>
										{discovering ? 'Finding pages…' : 'Find pages…'}
									</button>
									<p id="discover-hint">Then pick up to {MAX_SCAN_PAGES} to scan.</p>
								</div>
								<ScanProfileSelector
									profile={profile}
									onChange={(next) => {
										setProfile(next);
										setRetry(null);
									}}
								/>
							</div>
							{discoveryPreview && (
								<DiscoveryPreview
									key={JSON.stringify(discoveryPreview)}
									result={discoveryPreview}
									confirmLabel={
										retry === 'selection' ? 'Retry selected pages' : 'Scan selected pages'
									}
									busy={submitting}
									onConfirm={(selected) => void submitURLs(selected, true)}
									onCancel={() => {
										abortDiscovery();
										setDiscoveryPreview(null);
										setRetry(null);
									}}
								/>
							)}
							<p className="hero__note muted">
								{IS_HOSTED_DEMO
									? 'No account. Artifacts expire after 24 hours.'
									: 'No account, no install.'}{' '}
								<Link to="/playground">More scan options</Link>
							</p>
						</div>

						{/* What the form returns, drawn like the report's own header. Every
						    number comes from the committed demo report and is asserted
						    against it in app/lib/demo/demo-fixture.test.ts. */}
						<aside className="panel preview" aria-label="Sample report summary">
							<div className="preview__head">
								<Gauge
									value={DEMO_SUMMARY.currentScore}
									caption={demoBand?.label ?? 'Score'}
									label="Sample site score"
									size={84}
									valFontSize="1.5rem"
									baseline={DEMO_SUMMARY.baselineScore}
								/>
								<div>
									<strong className="preview__site">sample.stageflow.org</strong>
									<p className="preview__reg-note">
										{DEMO_SUMMARY.pages} pages · {DEMO_SUMMARY.scannersRun} scanners ·{' '}
										{DEMO_SUMMARY.totalIssues} findings, from a real scan of our sample site
									</p>
								</div>
							</div>
							<ul className="preview__stats" aria-label="Changes from baseline">
								<li>
									<span>New in this deploy</span>
									<strong className="num">{DEMO_SUMMARY.newIssues}</strong>
								</li>
								<li>
									<span>Fixed</span>
									<strong className="num">{DEMO_SUMMARY.fixedIssues}</strong>
								</li>
								<li>
									<span>Score change</span>
									<strong className="num">
										<Delta value={DEMO_SUMMARY.scoreDelta} />
										<small>from {DEMO_SUMMARY.baselineScore}</small>
									</strong>
								</li>
							</ul>
							{DEMO_CROP && cropView && (
								<Link
									className="preview__evidence"
									to={`/demo?section=issues&issue=${encodeURIComponent(DEMO_CROP.issueId)}`}
								>
									<span className="preview__evidence-head">
										<span className="preview__new">NEW</span>
										<span className="preview__evidence-title">{DEMO_CROP.title}</span>
									</span>
									<svg
										viewBox={`${cropView.x} ${cropView.y} ${cropView.width} ${cropView.height}`}
										style={{ aspectRatio: `${cropView.width} / ${cropView.height}` }}
										role="img"
										aria-label={`Evidence: ${DEMO_CROP.title}`}
									>
										<image
											href={DEMO_CROP.screenshot}
											width={DEMO_CROP.pageWidth}
											height={DEMO_CROP.pageHeight}
										/>
										<rect
											className="preview__mark"
											x={DEMO_CROP.element.x - 8}
											y={DEMO_CROP.element.y - 8}
											width={DEMO_CROP.element.width + 16}
											height={DEMO_CROP.element.height + 16}
											rx={6}
										/>
									</svg>
								</Link>
							)}
							<Link className="preview__open" to="/demo">
								Open the sample report{' '}
								<span className="ar" aria-hidden="true">
									→
								</span>
							</Link>
						</aside>
					</div>
				</section>

				<section className="section" aria-labelledby="how-heading">
					<div className="wrap">
						<h2 id="how-heading">How it works</h2>
						<ol className="steps">
							{STEPS.map((step, index) => (
								<li key={step.title}>
									<span className="steps__no num" aria-hidden="true">
										{index + 1}
									</span>
									<h3>{step.title}</h3>
									<p>{step.body}</p>
								</li>
							))}
						</ol>
					</div>
				</section>

				{/* SCANNERS — the list the /#scanners anchor has always promised */}
				<section className="section" id="scanners" aria-labelledby="scanners-heading">
					<div className="wrap">
						<h2 id="scanners-heading">Nine scanners, one merged report</h2>
						<p className="section__lede">
							The report has the same shape from the browser, the command line or CI.
						</p>

						{/* SCANNER_META is also what scan setup and the report read. */}
						<ul className="scanlist">
							{Object.entries(SCANNER_META).map(([id, meta]) => {
								const Icon = meta.icon;
								return (
									<li key={id} className="scanlist__item">
										<Icon className="scanlist__icon" size={16} aria-hidden="true" />
										<div>
											<h3 className="scanlist__name">{meta.label}</h3>
											<p className="scanlist__desc">{meta.description}</p>
										</div>
									</li>
								);
							})}
						</ul>
					</div>
				</section>

				<section className="section" aria-labelledby="cli-heading">
					<div className="wrap cli">
						<div>
							<h2 id="cli-heading">Run it from the command line or CI</h2>
							<p className="section__lede">
								The command-line tool compares a build with its baseline and can fail the job on
								regressions. The GitHub Action writes the same result to the run summary.
							</p>
							<a className="btn btn--ghost" href={DOCS_URL}>
								Read the docs
							</a>
						</div>
						<div className="terminal">
							{/* One block per line, so a wrapped line keeps a hanging indent. */}
							<pre className="terminal__pre">
								<code>
									<span className="terminal__line">
										<span className="terminal__prompt">$</span> {DEMO_TERMINAL.command}
									</span>
									{terminalOutput.map((line, index) => (
										<span
											key={index}
											className={`terminal__line${line.startsWith(' ') ? ' terminal__line--detail' : ''}`}
										>
											{line}
										</span>
									))}
									<span className="terminal__line">
										<span className="terminal__prompt">$</span> echo $?
									</span>
									<span
										className={`terminal__line ${DEMO_TERMINAL.exitCode === 0 ? 'terminal__ok' : 'terminal__warn'}`}
									>
										{DEMO_TERMINAL.exitCode}
									</span>
								</code>
							</pre>
						</div>
					</div>
				</section>

				<section className="section closing" aria-labelledby="closing-heading">
					<div className="wrap">
						<h2 id="closing-heading">See what your site needs</h2>
						<div className="closing__actions">
							<Link className="btn btn--primary btn--lg" to="/playground">
								New scan
							</Link>
							<Link className="btn btn--ghost btn--lg" to="/projects">
								Track a project
							</Link>
						</div>
					</div>
				</section>
			</main>

			<SiteFooter />
		</>
	);
}
