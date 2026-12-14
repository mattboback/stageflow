import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_PROGRESS_BYTES, MAX_OUTCOME_BYTES } from './scanner-files';

export const MAX_SCANNER_OUTPUT_BYTES = 128 * 1024 * 1024;
export const MAX_DOM_SUITE_OUTPUT_BYTES = 384 * 1024 * 1024;

const lastCleanCheckAt = new Map<string, number>();

export interface OutputBudgetOptions {
	/**
	 * Optional minimum interval between intermediate checks on the same directory
	 * to avoid O(N^2) recursive stat walks on every completed page. Omit on final
	 * verification so the terminal check is always authoritative.
	 */
	minIntervalMs?: number;
	/** Optional override for total byte budget (e.g. multi-scanner dom-suite). */
	maxBytes?: number;
}

/** Bound retained disk artifacts and reject files outside the scanner budget. */
export async function enforceOutputBudget(
	root: string,
	options?: OutputBudgetOptions
): Promise<void> {
	const minIntervalMs = options?.minIntervalMs ?? 0;
	if (minIntervalMs > 0) {
		const lastAt = lastCleanCheckAt.get(root);
		if (lastAt !== undefined && Date.now() - lastAt < minIntervalMs) {
			return;
		}
	}

	const maxBytes = options?.maxBytes ?? MAX_SCANNER_OUTPUT_BYTES;
	// Reserve room for queued best-effort progress and the terminal outcome.
	const artifactLimit = maxBytes - MAX_PROGRESS_BYTES - MAX_OUTCOME_BYTES;
	let total = 0;
	const exceeded: string[] = [];

	async function visit(dir: string): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				await rm(path, { force: true });
				exceeded.push(path);
				continue;
			}
			if (entry.isDirectory()) {
				await visit(path);
				continue;
			}
			const info = await lstat(path);
			if (!info.isFile() || total + info.size > artifactLimit) {
				await rm(path, { force: true });
				exceeded.push(path);
				continue;
			}
			total += info.size;
		}
	}

	await visit(root);
	if (exceeded.length > 0) {
		lastCleanCheckAt.delete(root);
		throw new Error(`Scanner artifacts exceeded the ${maxBytes} byte output limit`);
	}
	lastCleanCheckAt.set(root, Date.now());
}
