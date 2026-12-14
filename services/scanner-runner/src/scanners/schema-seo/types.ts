import type { IssueRemediation, IssueScope } from '@stageflow/contracts-report';
import type { IssueSeverity } from '../../core/types';

export interface RawJsonLdBlock {
	raw: string;
	selector: string;
	html: string;
}

export interface JsonLdScriptBlock extends RawJsonLdBlock {
	parsed?: unknown;
	parseError?: string;
}

export interface FlattenedSchemaEntity {
	types: string[];
	id?: string;
	ownerId?: string;
	name?: string;
	url?: string;
	entity: Record<string, unknown>;
	isTopLevel: boolean;
	selector: string;
	html: string;
}

export interface DeclaredEntityDef {
	id: string;
	types: string[];
	name?: string;
	url?: string;
	pageUrl: string;
}

export interface IdReferenceOccurrence {
	id: string;
	property: string;
	parentType?: string;
	selector: string;
	html: string;
}

export interface ImageLicenseFragmentRef {
	field: 'license' | 'acquireLicensePage';
	rawUrl: string;
	targetUrlWithoutHash: string;
	fragmentId: string;
	selector: string;
	html: string;
}

export interface PageSchemaData {
	url: string;
	title: string | null;
	canonical: string | null;
	blocks: JsonLdScriptBlock[];
	entities: FlattenedSchemaEntity[];
	declaredIds: Map<string, DeclaredEntityDef>;
	idReferences: IdReferenceOccurrence[];
	imageLicenseFragments: ImageLicenseFragmentRef[];
	anchorIds: Set<string>;
}

export interface SchemaCheckNode {
	selector: string;
	target: string[];
	html?: string;
	failureSummary?: string;
}

export interface SchemaCheckResult {
	passed: boolean;
	message: string;
	details?: Record<string, unknown>;
	nodes?: SchemaCheckNode[];
	scope?: IssueScope;
	remediation?: IssueRemediation;
}

export interface SchemaCheck {
	id: string;
	title: string;
	severity: IssueSeverity;
	category: 'structured-data';
	helpUrl: string;
	howToFix: string;
	check: (data: PageSchemaData) => SchemaCheckResult | null;
}
