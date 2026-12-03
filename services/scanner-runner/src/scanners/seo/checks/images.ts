import { SEO_FIXES } from '../fix-guidance';
import { buildCheckNodes, escapeHtmlAttr, htmlRemediation } from '../remediation';
import type { SEOCheck } from '../types';

export const IMAGE_CHECKS: SEOCheck[] = [
	{
		id: 'images-missing-alt',
		title: 'Images Missing Alt Text',
		severity: 'serious',
		category: 'images',
		helpUrl: 'https://moz.com/learn/seo/alt-text',
		check: (data) => {
			if (data.images.length === 0) {
				return null;
			}

			const missingAlt = data.images.filter((img) => img.alt === null);
			const firstMissing = missingAlt[0];
			if (firstMissing) {
				const nodes = buildCheckNodes(missingAlt, SEO_FIXES['images-missing-alt']);
				const sampleSrc = firstMissing.src.length > 0 ? firstMissing.src : '/images/photo.jpg';
				return {
					passed: false,
					message: `${missingAlt.length} image(s) are missing alt text. Alt text is important for accessibility and SEO.`,
					details: { images: missingAlt.slice(0, 5).map((i) => i.src) },
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary: SEO_FIXES['images-missing-alt'] ?? 'Add alt attributes to images.',
						beforeCode: `<img src="${escapeHtmlAttr(sampleSrc)}">`,
						afterCode: `<img src="${escapeHtmlAttr(sampleSrc)}" alt="Concise description of the image">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
