import type { SEOCheck } from '../types';

import { CONTENT_CHECKS } from './content';
import { HEADING_CHECKS } from './headings';
import { HREFLANG_CHECKS } from './hreflang';
import { IMAGE_CHECKS } from './images';
import { INDEXING_CHECKS } from './indexing';
import { META_CHECKS } from './meta';
import { SOCIAL_CHECKS } from './social';
import { STRUCTURED_DATA_CHECKS } from './structured-data';
import { TECHNICAL_CHECKS } from './technical';

export const SEO_CHECKS: SEOCheck[] = [
	...META_CHECKS,
	...HEADING_CHECKS,
	...IMAGE_CHECKS,
	...SOCIAL_CHECKS,
	...TECHNICAL_CHECKS,
	...STRUCTURED_DATA_CHECKS,
	...INDEXING_CHECKS,
	...HREFLANG_CHECKS,
	...CONTENT_CHECKS
];
