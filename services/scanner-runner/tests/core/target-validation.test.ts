import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	BlockedTargetError,
	type TargetAddressResolver,
	buildTargetValidationPolicy,
	createCachedAddressResolver,
	validateTargetURLForPolicy,
	validateRuntimeTargetURL
} from '../../src/core/target-validation';

function staticResolver(records: Record<string, string[]>): TargetAddressResolver {
	return {
		resolve(hostname: string): Promise<string[]> {
			return Promise.resolve(records[hostname] ?? []);
		}
	};
}

describe('target validation', () => {
	it('allows public IP targets', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL('https://8.8.8.8')).resolves.toBeUndefined();
	});

	it('blocks private IP targets', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL('https://10.0.0.1')).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	it('allows private targets when explicitly enabled', async () => {
		const previous = process.env.ALLOW_PRIVATE_TARGETS;
		process.env.ALLOW_PRIVATE_TARGETS = 'true';

		try {
			await expect(validateRuntimeTargetURL('https://10.0.0.1')).resolves.toBeUndefined();
			await expect(validateRuntimeTargetURL('https://127.0.0.1')).resolves.toBeUndefined();
			await expect(validateRuntimeTargetURL('https://[::1]')).resolves.toBeUndefined();
		} finally {
			if (previous === undefined) {
				delete process.env.ALLOW_PRIVATE_TARGETS;
			} else {
				process.env.ALLOW_PRIVATE_TARGETS = previous;
			}
		}
	});

	it('still blocks link-local targets when explicitly enabled', async () => {
		const previous = process.env.ALLOW_PRIVATE_TARGETS;
		process.env.ALLOW_PRIVATE_TARGETS = 'true';

		try {
			await expect(validateRuntimeTargetURL('https://169.254.169.254')).rejects.toBeInstanceOf(
				BlockedTargetError
			);
		} finally {
			if (previous === undefined) {
				delete process.env.ALLOW_PRIVATE_TARGETS;
			} else {
				process.env.ALLOW_PRIVATE_TARGETS = previous;
			}
		}
	});

	it('allows hostnames resolving to loopback when explicitly enabled', async () => {
		const previous = process.env.ALLOW_PRIVATE_TARGETS;
		process.env.ALLOW_PRIVATE_TARGETS = 'true';

		const resolver = staticResolver({
			'localhost.test': ['127.0.0.1']
		});

		try {
			await expect(
				validateRuntimeTargetURL('https://localhost.test', resolver)
			).resolves.toBeUndefined();
		} finally {
			if (previous === undefined) {
				delete process.env.ALLOW_PRIVATE_TARGETS;
			} else {
				process.env.ALLOW_PRIVATE_TARGETS = previous;
			}
		}
	});

	it('blocks unsupported schemes', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL('ftp://example.com')).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	it('rejects URL userinfo without exposing it in the error', async () => {
		const usernameCanary = 'target-user-canary';
		const passwordCanary = 'p@ss word+1';
		const target = `https://${usernameCanary}:${encodeURIComponent(passwordCanary)}@public.example/path`;

		let captured: unknown;
		try {
			await validateRuntimeTargetURL(
				target,
				staticResolver({ 'public.example': ['93.184.216.34'] })
			);
		} catch (error) {
			captured = error;
		}

		expect(captured).toBeInstanceOf(BlockedTargetError);
		expect(String(captured)).toContain('embedded URL credentials are not allowed');
		expect(String(captured)).not.toContain(usernameCanary);
		expect(String(captured)).not.toContain(passwordCanary);
		expect(String(captured)).not.toContain(encodeURIComponent(passwordCanary));
		expect((captured as BlockedTargetError).targetURL).toBe('https://public.example/path');
	});

	it('blocks hostnames resolving to blocked ranges', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		const resolver = staticResolver({
			'metadata.test': ['169.254.169.254']
		});

		await expect(
			validateRuntimeTargetURL('https://metadata.test', resolver)
		).rejects.toBeInstanceOf(BlockedTargetError);
	});

	it('allows hostnames resolving to public addresses', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		const resolver = staticResolver({
			'public.example': ['93.184.216.34']
		});

		await expect(
			validateRuntimeTargetURL('https://public.example', resolver)
		).resolves.toBeUndefined();
	});

	it('blocks carrier-grade NAT addresses', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL('https://100.64.0.1')).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	it('blocks benchmark network addresses', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL('https://198.18.0.1')).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	it('blocks IPv6 docs addresses', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL('https://[2001:db8::1]')).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	it.each([
		['IPv4-compatible IPv6 loopback ::7f00:1', 'http://[::7f00:1]/'],
		['IPv4-translated IPv6 ::ffff:0:7f00:1', 'http://[::ffff:0:7f00:1]/'],
		['NAT64 metadata 64:ff9b::169.254.169.254', 'http://[64:ff9b::a9fe:a9fe]/'],
		['local NAT64 64:ff9b:1::1', 'http://[64:ff9b:1::1]/'],
		['6to4 loopback 2002:7f00:1::', 'http://[2002:7f00:1::]/'],
		['Teredo 2001::1', 'http://[2001::1]/'],
		['unspecified ::', 'http://[::]/']
	])('blocks IPv6 transition/compat address %s', async (_label, targetURL) => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		await expect(validateRuntimeTargetURL(targetURL)).rejects.toBeInstanceOf(BlockedTargetError);
	});

	it('strips IPv6 %zone suffixes from resolved addresses and keeps ::1 allowed under ALLOW_PRIVATE_TARGETS while blocking ::7f00:1', async () => {
		const previous = process.env.ALLOW_PRIVATE_TARGETS;
		process.env.ALLOW_PRIVATE_TARGETS = 'true';

		try {
			await expect(
				validateRuntimeTargetURL(
					'https://scoped.example',
					staticResolver({ 'scoped.example': ['fe80::1%eth0'] })
				)
			).rejects.toBeInstanceOf(BlockedTargetError);

			await expect(validateRuntimeTargetURL('http://[::1]/')).resolves.toBeUndefined();
			await expect(validateRuntimeTargetURL('http://[::7f00:1]/')).rejects.toBeInstanceOf(
				BlockedTargetError
			);
			await expect(validateRuntimeTargetURL('http://[::]/')).rejects.toBeInstanceOf(
				BlockedTargetError
			);
		} finally {
			if (previous === undefined) {
				delete process.env.ALLOW_PRIVATE_TARGETS;
			} else {
				process.env.ALLOW_PRIVATE_TARGETS = previous;
			}
		}
	});

	it('allows only the exact local static origin from provenance policy', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;

		const policy = buildTargetValidationPolicy({
			version: '1.0.0',
			job_id: 'job-1',
			base_url: 'http://localhost:8080',
			mode: 'static',
			pages: []
		});

		expect(policy.allowedOrigins).toEqual(['http://localhost:8080']);
		await expect(
			validateTargetURLForPolicy('http://localhost:8080/index.html', policy)
		).resolves.toBeUndefined();

		await expect(
			validateTargetURLForPolicy('http://localhost:9999/private', policy)
		).rejects.toBeInstanceOf(BlockedTargetError);
		await expect(
			validateTargetURLForPolicy('http://169.254.169.254/latest/meta-data', policy)
		).rejects.toBeInstanceOf(BlockedTargetError);
	});

	// ZIP jobs: the archive extractor serves the site on 127.0.0.1:<port> and
	// writes mode "static". Without ALLOW_PRIVATE_TARGETS the scanner must reach
	// that origin and nothing else private an uploaded page tries to load.
	it.each([
		['RFC1918 10/8', 'http://10.0.0.1/'],
		['RFC1918 192.168/16', 'http://192.168.1.1/'],
		['another loopback port', 'http://127.0.0.1:9000/'],
		['link-local metadata', 'http://169.254.169.254/latest/meta-data']
	])('blocks %s for extractor static provenance', async (_label, targetURL) => {
		delete process.env.ALLOW_PRIVATE_TARGETS;

		const policy = buildTargetValidationPolicy({
			version: '1.0.0',
			job_id: 'job-1',
			base_url: 'http://127.0.0.1:43210',
			mode: 'static',
			pages: []
		});

		expect(policy.allowedOrigins).toEqual(['http://127.0.0.1:43210']);
		await expect(
			validateTargetURLForPolicy('http://127.0.0.1:43210/about/index.html', policy)
		).resolves.toBeUndefined();
		await expect(validateTargetURLForPolicy(targetURL, policy)).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	it('does not allow private live provenance origins without allow_private_targets', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;

		const policy = buildTargetValidationPolicy({
			version: '1.0.0',
			job_id: 'job-1',
			base_url: 'http://localhost:8080',
			mode: 'live',
			pages: []
		});

		expect(policy.allowedOrigins).toEqual([]);
		await expect(
			validateTargetURLForPolicy(
				'http://localhost:8080/index.html',
				policy,
				staticResolver({
					localhost: ['127.0.0.1']
				})
			)
		).rejects.toBeInstanceOf(BlockedTargetError);
	});

	it.each([
		['RFC1918 10/8', 'http://10.0.0.1/admin'],
		['RFC1918 172.16/12', 'http://172.16.0.1/admin'],
		['RFC1918 192.168/16', 'http://192.168.0.1/admin'],
		['link-local IPv4', 'http://169.254.169.254/latest/meta-data'],
		['ULA IPv6 fc00::/7', 'http://[fc00::1]/admin'],
		['ULA IPv6 fd00::/7', 'http://[fd00::1]/admin']
	])('blocks %s for live provenance without allow_private_targets', async (_label, targetURL) => {
		delete process.env.ALLOW_PRIVATE_TARGETS;

		const policy = buildTargetValidationPolicy({
			version: '1.0.0',
			job_id: 'job-1',
			base_url: 'https://example.com',
			mode: 'live',
			pages: []
		});

		expect(policy.allowedOrigins).toEqual([]);
		await expect(validateTargetURLForPolicy(targetURL, policy)).rejects.toBeInstanceOf(
			BlockedTargetError
		);
	});

	describe('bounded TTL DNS cache', () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		it('deduplicates concurrent in-flight lookups and caches within TTL', async () => {
			vi.useFakeTimers();
			let resolveLookup!: (ips: string[]) => void;
			const lookupMock = vi.fn().mockImplementation(
				() =>
					new Promise<string[]>((resolve) => {
						resolveLookup = resolve;
					})
			);

			const resolver = createCachedAddressResolver(lookupMock, {
				ttlMs: 30_000,
				maxEntries: 2_000
			});

			const p1 = resolver.resolve('Example.COM');
			const p2 = resolver.resolve('example.com');
			expect(lookupMock).toHaveBeenCalledTimes(1);

			resolveLookup(['93.184.216.34']);
			await expect(Promise.all([p1, p2])).resolves.toEqual([['93.184.216.34'], ['93.184.216.34']]);

			// Cached within 30s TTL
			await vi.advanceTimersByTimeAsync(29_000);
			await expect(resolver.resolve('example.com')).resolves.toEqual(['93.184.216.34']);
			expect(lookupMock).toHaveBeenCalledTimes(1);

			// Expired after 30s TTL
			lookupMock.mockResolvedValueOnce(['93.184.216.35']);
			await vi.advanceTimersByTimeAsync(2_000);
			await expect(resolver.resolve('example.com')).resolves.toEqual(['93.184.216.35']);
			expect(lookupMock).toHaveBeenCalledTimes(2);
		});

		it('evicts failed lookups so transient DNS errors do not poison the cache, and bounds max entries', async () => {
			const lookupMock = vi
				.fn()
				.mockRejectedValueOnce(new Error('EAI_AGAIN'))
				.mockResolvedValue(['93.184.216.34']);

			const resolver = createCachedAddressResolver(lookupMock, {
				ttlMs: 30_000,
				maxEntries: 3
			});

			await expect(resolver.resolve('flaky.example')).rejects.toThrow('EAI_AGAIN');
			expect(resolver.cacheSize()).toBe(0);

			await expect(resolver.resolve('flaky.example')).resolves.toEqual(['93.184.216.34']);
			await resolver.resolve('host-2.example');
			await resolver.resolve('host-3.example');
			await resolver.resolve('host-4.example');

			expect(resolver.cacheSize()).toBe(3);
			resolver.clearCache();
			expect(resolver.cacheSize()).toBe(0);
		});
	});
});
