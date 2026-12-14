import type { RuleEvaluation } from '@stageflow/contracts-report';
import { occurrenceFingerprint } from '../../core/finding-identity';
import type { PageScanResult } from '../../core/types';
import { buildSchemaNodes, cleanPageUrl, jsonLdRemediation, normalizeCompareUrl } from './helpers';
import type { DeclaredEntityDef, PageSchemaData } from './types';

export interface SchemaPageContext {
	pageResult: PageScanResult;
	schemaData: PageSchemaData;
}

interface GlobalDeclaredIdSummary {
	id: string;
	types: string[];
	name?: string;
	url?: string;
	pageUrls: string[];
}

function upsertRuleOutcome(
	rules: RuleEvaluation[],
	ruleId: string,
	outcome: RuleEvaluation['outcome'],
	subjectIds?: string[]
): void {
	const existing = rules.find((r) => r.ruleId === ruleId);
	if (existing) {
		existing.outcome = outcome;
		if (subjectIds && subjectIds.length > 0) {
			existing.subjectIds = subjectIds;
		}
	} else {
		rules.push({
			ruleId,
			outcome,
			...(subjectIds && subjectIds.length > 0 ? { subjectIds } : {})
		});
	}
}

function enrichUnresolvedIdReferencesAcrossPages(
	successfulPages: SchemaPageContext[],
	scannerName: string
): void {
	const ruleId = `${scannerName}-unresolved-id-reference`;
	const globalDefinitions = new Map<string, GlobalDeclaredIdSummary>();

	for (const { pageResult, schemaData } of successfulPages) {
		for (const [id, def] of schemaData.declaredIds) {
			const existing = globalDefinitions.get(id);
			if (existing) {
				if (!existing.pageUrls.includes(pageResult.url)) {
					existing.pageUrls.push(pageResult.url);
				}
				if (existing.types.length === 0 && def.types.length > 0) {
					existing.types = def.types;
				}
				if (!existing.name && def.name) {
					existing.name = def.name;
				}
				if (!existing.url && def.url) {
					existing.url = def.url;
				}
			} else {
				const summary: GlobalDeclaredIdSummary = {
					id,
					types: [...def.types],
					pageUrls: [pageResult.url],
					...(def.name !== undefined ? { name: def.name } : {}),
					...(def.url !== undefined ? { url: def.url } : {})
				};
				globalDefinitions.set(id, summary);
			}
		}
	}

	for (const { pageResult, schemaData } of successfulPages) {
		const issue = pageResult.issues.find((i) => i.id === ruleId);
		if (!issue) {
			continue;
		}

		const unresolved = schemaData.idReferences.filter((ref) => !schemaData.declaredIds.has(ref.id));
		if (unresolved.length === 0) {
			continue;
		}

		const enrichedRefs = unresolved.map((ref) => {
			const globalDef = globalDefinitions.get(ref.id);
			const otherPages = (globalDef?.pageUrls ?? []).filter((u) => u !== pageResult.url);
			const definedElsewhere = otherPages.length > 0;
			return {
				id: ref.id,
				property: ref.property,
				parentType: ref.parentType ?? null,
				status: definedElsewhere ? 'defined-on-other-page' : 'undefined-across-scanned-pages',
				definedOnOtherPages: definedElsewhere,
				definedOnPages: otherPages,
				globalDef
			};
		});

		const definedElsewhereIds = [
			...new Set(enrichedRefs.filter((r) => r.definedOnOtherPages).map((r) => r.id))
		];
		const undefinedEverywhereIds = [
			...new Set(enrichedRefs.filter((r) => !r.definedOnOtherPages).map((r) => r.id))
		];

		if (undefinedEverywhereIds.length > 0) {
			issue.severity = 'serious';
		}

		const firstRef = enrichedRefs[0];
		const firstGlobal: GlobalDeclaredIdSummary | DeclaredEntityDef | undefined =
			firstRef?.globalDef;

		const summaryParts: string[] = [];
		if (definedElsewhereIds.length > 0) {
			const sample = enrichedRefs.find((r) => r.definedOnOtherPages);
			summaryParts.push(
				`${definedElsewhereIds.join(', ')} is defined on ${sample?.definedOnPages.slice(0, 2).join(', ') ?? 'another scanned page'} rather than on this page (include a minimal stub entity on subpages so Google testing/indexing this URL standalone resolves it)`
			);
		}
		if (undefinedEverywhereIds.length > 0) {
			summaryParts.push(
				`${undefinedEverywhereIds.join(', ')} is completely undefined across all ${successfulPages.length} scanned page(s)`
			);
		}

		issue.description = `Unresolved JSON-LD @id reference(s) on ${pageResult.url}: ${summaryParts.join('; ')}.`;
		issue.metadata = {
			...(issue.metadata ?? {}),
			unresolvedIds: enrichedRefs.map(({ globalDef: _unused, ...rest }) => rest),
			definedElsewhereIds,
			undefinedEverywhereIds
		};

		if (firstRef) {
			const stubType = firstGlobal?.types[0] ?? 'LocalBusiness';
			const stubName = firstGlobal?.name ?? schemaData.title ?? 'Business Name';
			let stubUrl = firstGlobal?.url ?? cleanPageUrl(schemaData.url);
			if (!firstGlobal?.url) {
				try {
					stubUrl = `${new URL(firstRef.id).origin}/`;
				} catch {
					// keep cleanPageUrl
				}
			}

			issue.remediation = jsonLdRemediation({
				summary:
					undefinedEverywhereIds.length > 0
						? `Define "${firstRef.id}" with @type, name, and url in this page's JSON-LD @graph (it was not defined on any scanned page).`
						: `Include a minimal "${stubType}" stub for "${firstRef.id}" on subpages so standalone Rich Results validation and per-URL indexing resolve the entity.`,
				beforeCode: JSON.stringify(
					{
						...(firstRef.parentType ? { '@type': firstRef.parentType } : {}),
						[firstRef.property]: { '@id': firstRef.id }
					},
					null,
					2
				),
				afterCode: JSON.stringify(
					{
						'@context': 'https://schema.org',
						'@graph': [
							{
								'@type': stubType,
								'@id': firstRef.id,
								name: stubName,
								url: stubUrl
							},
							{
								'@type': firstRef.parentType ?? 'Service',
								[firstRef.property]: { '@id': firstRef.id }
							}
						]
					},
					null,
					2
				)
			});
		}
	}
}

function verifyCrossPageImageLicenseAnchors(
	successfulPages: SchemaPageContext[],
	scannerName: string
): void {
	const ruleId = `${scannerName}-image-license-metadata`;
	const pageByNormUrl = new Map<string, SchemaPageContext>();

	for (const ctx of successfulPages) {
		const norm = normalizeCompareUrl(ctx.pageResult.url);
		if (norm) {
			pageByNormUrl.set(norm, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeCompareUrl(ctx.pageResult.finalUrl);
			if (normFinal) {
				pageByNormUrl.set(normFinal, ctx);
			}
		}
	}

	for (const ctx of successfulPages) {
		const selfNorm = normalizeCompareUrl(ctx.schemaData.url);
		const brokenCrossPageRefs: {
			field: 'license' | 'acquireLicensePage';
			rawUrl: string;
			targetPageUrl: string;
			fragmentId: string;
			selector: string;
			html: string;
		}[] = [];

		for (const frag of ctx.schemaData.imageLicenseFragments) {
			// Same-page fragment anchors were already checked during scanPage
			if (selfNorm && frag.targetUrlWithoutHash === selfNorm) {
				continue;
			}
			const targetCtx = pageByNormUrl.get(frag.targetUrlWithoutHash);
			if (!targetCtx) {
				continue;
			}
			if (!targetCtx.schemaData.anchorIds.has(frag.fragmentId)) {
				brokenCrossPageRefs.push({
					field: frag.field,
					rawUrl: frag.rawUrl,
					targetPageUrl: targetCtx.pageResult.url,
					fragmentId: frag.fragmentId,
					selector: frag.selector,
					html: frag.html
				});
			}
		}

		const firstBroken = brokenCrossPageRefs[0];
		if (!firstBroken) {
			continue;
		}

		const problems = brokenCrossPageRefs.map(
			(ref) =>
				`ImageObject ${ref.field} "${ref.rawUrl}" references "#${ref.fragmentId}", which does not exist on scanned page ${ref.targetPageUrl}`
		);
		const uniqueProblems = [...new Set(problems)];
		const existingIssue = ctx.pageResult.issues.find((i) => i.id === ruleId);

		if (existingIssue) {
			const prevProblems = Array.isArray(existingIssue.metadata?.problems)
				? (existingIssue.metadata.problems as string[])
				: [];
			const merged = [...new Set([...prevProblems, ...uniqueProblems])];
			existingIssue.description = `ImageObject structured data has metadata issue(s): ${merged.slice(0, 3).join('; ')}.`;
			existingIssue.metadata = {
				...(existingIssue.metadata ?? {}),
				problems: merged,
				brokenLicenseFragments: brokenCrossPageRefs.map((b) => ({
					field: b.field,
					url: b.rawUrl,
					targetPageUrl: b.targetPageUrl,
					missingAnchorId: b.fragmentId
				}))
			};
			continue;
		}

		const nodes = buildSchemaNodes(
			brokenCrossPageRefs,
			`Add id="${firstBroken.fragmentId}" on ${firstBroken.targetPageUrl} or update ImageObject.${firstBroken.field}.`
		);
		const subjectIds = nodes
			.slice(0, 32)
			.map((n) => occurrenceFingerprint(scannerName, ruleId, ctx.pageResult.pageId, n.target));

		const rules = (ctx.pageResult.rules ??= []);
		upsertRuleOutcome(rules, ruleId, 'fail', subjectIds);

		ctx.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'minor',
			category: 'structured-data',
			scope: nodes.length > 0 ? 'element' : 'page',
			title: 'Invalid ImageObject URL or Broken License Anchor Target',
			description: `ImageObject structured data has metadata issue(s): ${uniqueProblems.slice(0, 3).join('; ')}.`,
			helpUrl:
				'https://developers.google.com/search/docs/appearance/structured-data/image-license-metadata',
			howToFix: `Add an element with id="${firstBroken.fragmentId}" on ${firstBroken.targetPageUrl}, or update ImageObject.${firstBroken.field} to point to an existing anchor or dedicated license URL.`,
			remediation: jsonLdRemediation({
				summary: `Either add id="${firstBroken.fragmentId}" to the license section on ${firstBroken.targetPageUrl} or point ${firstBroken.field} to a valid anchor.`,
				language: 'html',
				beforeCode: firstBroken.html,
				afterCode: `<!-- On ${firstBroken.targetPageUrl}, ensure the target anchor exists: -->\n<section id="${firstBroken.fragmentId}">\n  <h2>Photo Licensing &amp; Usage</h2>\n</section>`
			}),
			metadata: {
				problems: uniqueProblems,
				brokenLicenseFragments: brokenCrossPageRefs.map((b) => ({
					field: b.field,
					url: b.rawUrl,
					targetPageUrl: b.targetPageUrl,
					missingAnchorId: b.fragmentId
				})),
				...(nodes.length > 0 ? { nodes, nodeCount: nodes.length } : {})
			}
		});
	}
}

function setRuleInapplicableWithoutSubjects(rules: RuleEvaluation[], ruleId: string): void {
	const idx = rules.findIndex((r) => r.ruleId === ruleId);
	if (idx >= 0) {
		rules[idx] = { ruleId, outcome: 'inapplicable' };
	} else {
		rules.push({ ruleId, outcome: 'inapplicable' });
	}
}

function readEntityIdsFromIssueMetadata(
	metadata: Record<string, unknown> | undefined
): string[] | null {
	const raw = metadata?.entityIds;
	if (!Array.isArray(raw) || raw.length === 0) {
		return null;
	}
	const strings = raw.filter(
		(item): item is string => typeof item === 'string' && item.trim().length > 0
	);
	if (strings.length !== raw.length) {
		return null;
	}
	return [...strings].sort();
}

export function rollupSharedOriginEntityIssues(
	successfulPages: SchemaPageContext[],
	scannerName: string
): void {
	const excludedRuleId = `${scannerName}-unresolved-id-reference`;
	const pagesByOrigin = new Map<string, SchemaPageContext[]>();

	for (const ctx of successfulPages) {
		const rawOriginUrl =
			ctx.pageResult.finalUrl && ctx.pageResult.finalUrl.length > 0
				? ctx.pageResult.finalUrl
				: ctx.pageResult.url;
		let origin: string;
		try {
			origin = new URL(rawOriginUrl).origin;
		} catch {
			continue;
		}
		const bucket = pagesByOrigin.get(origin) ?? [];
		bucket.push(ctx);
		pagesByOrigin.set(origin, bucket);
	}

	for (const [, originPages] of pagesByOrigin) {
		if (originPages.length < 3) {
			continue;
		}
		const sortedPages = [...originPages].sort((a, b) =>
			a.pageResult.url.localeCompare(b.pageResult.url)
		);
		const originAnchor = sortedPages[0];
		if (!originAnchor) {
			continue;
		}

		const candidateRuleIds = new Set<string>();
		for (const ctx of sortedPages) {
			for (const issue of ctx.pageResult.issues) {
				if (issue.id.startsWith(`${scannerName}-`) && issue.id !== excludedRuleId) {
					candidateRuleIds.add(issue.id);
				}
			}
		}

		for (const ruleId of candidateRuleIds) {
			const failingEntries: {
				ctx: SchemaPageContext;
				issue: SchemaPageContext['pageResult']['issues'][number];
				entityIdsKey: string;
				entityIds: string[];
			}[] = [];
			let eligibleForRollup = true;

			for (const ctx of sortedPages) {
				const matchingIssues = ctx.pageResult.issues.filter((i) => i.id === ruleId);
				if (matchingIssues.length === 0) {
					continue;
				}
				if (matchingIssues.length > 1) {
					eligibleForRollup = false;
					break;
				}
				const issue = matchingIssues[0];
				if (!issue) {
					continue;
				}
				const entityIds = readEntityIdsFromIssueMetadata(issue.metadata);
				if (!entityIds) {
					eligibleForRollup = false;
					break;
				}
				failingEntries.push({
					ctx,
					issue,
					entityIds,
					entityIdsKey: JSON.stringify(entityIds)
				});
			}

			if (!eligibleForRollup || failingEntries.length < 3) {
				continue;
			}

			const firstEntry = failingEntries[0];
			if (!firstEntry) {
				continue;
			}
			const allIdentical = failingEntries.every(
				(entry) =>
					entry.entityIdsKey === firstEntry.entityIdsKey &&
					entry.issue.description === firstEntry.issue.description
			);
			if (!allIdentical) {
				continue;
			}

			const affectedUrls = failingEntries.map((e) => e.ctx.pageResult.url);
			const anchorEntry = failingEntries.find(
				(e) => e.ctx.pageResult.pageId === originAnchor.pageResult.pageId
			);

			if (anchorEntry) {
				anchorEntry.issue.scope = 'origin';
				anchorEntry.issue.metadata = {
					...(anchorEntry.issue.metadata ?? {}),
					affectedPagesCount: failingEntries.length,
					affectedPages: affectedUrls.slice(0, 20)
				};
				const anchorRules = (originAnchor.pageResult.rules ??= []);
				const existingAnchorRuleIdx = anchorRules.findIndex((r) => r.ruleId === ruleId);
				if (existingAnchorRuleIdx >= 0) {
					anchorRules[existingAnchorRuleIdx] = { ruleId, outcome: 'fail' };
				} else {
					anchorRules.push({ ruleId, outcome: 'fail' });
				}
			} else {
				const {
					nodes: _droppedNodes,
					nodeCount: _droppedNodeCount,
					...cleanMetadata
				} = firstEntry.issue.metadata ?? {};
				originAnchor.pageResult.issues.push({
					...firstEntry.issue,
					scope: 'origin',
					metadata: {
						...cleanMetadata,
						affectedPagesCount: failingEntries.length,
						affectedPages: affectedUrls.slice(0, 20)
					}
				});
				const anchorRules = (originAnchor.pageResult.rules ??= []);
				const existingAnchorRuleIdx = anchorRules.findIndex((r) => r.ruleId === ruleId);
				if (existingAnchorRuleIdx >= 0) {
					anchorRules[existingAnchorRuleIdx] = { ruleId, outcome: 'fail' };
				} else {
					anchorRules.push({ ruleId, outcome: 'fail' });
				}
			}

			for (const entry of failingEntries) {
				if (entry.ctx.pageResult.pageId === originAnchor.pageResult.pageId) {
					continue;
				}
				entry.ctx.pageResult.issues = entry.ctx.pageResult.issues.filter((i) => i.id !== ruleId);
				const nonAnchorRules = (entry.ctx.pageResult.rules ??= []);
				setRuleInapplicableWithoutSubjects(nonAnchorRules, ruleId);
			}
		}
	}
}

export function evaluateCrossPageSchemaChecks(
	pages: SchemaPageContext[],
	scannerName: string
): void {
	const successfulPages = pages.filter((p) => p.pageResult.success);
	if (successfulPages.length === 0) {
		return;
	}

	enrichUnresolvedIdReferencesAcrossPages(successfulPages, scannerName);
	verifyCrossPageImageLicenseAnchors(successfulPages, scannerName);
	rollupSharedOriginEntityIssues(successfulPages, scannerName);
}
