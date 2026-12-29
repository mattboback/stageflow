import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { BlockedTargetError } from '../../../src/core/target-validation';
import {
	startLighthouseSsrfProxy,
	type LighthouseSsrfProxy
} from '../../../src/scanners/lighthouse/ssrf-proxy';

async function startLocalServer(
	handler: http.RequestListener
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve();
		});
	});
	const addr = server.address();
	if (!addr || typeof addr === 'string') {
		throw new Error('Failed to bind local test server');
	}
	return {
		server,
		port: addr.port,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => {
					resolve();
				});
			})
	};
}

function sendProxyHttpRequest(
	proxyPort: number,
	targetUrl: string
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: '127.0.0.1',
				port: proxyPort,
				method: 'GET',
				path: targetUrl,
				headers: {
					host: new URL(targetUrl).host,
					'proxy-connection': 'keep-alive'
				}
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => {
					chunks.push(chunk);
				});
				res.on('end', () => {
					resolve({
						statusCode: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8')
					});
				});
			}
		);
		req.on('error', reject);
		req.end();
	});
}

function sendProxyConnect(
	proxyPort: number,
	authority: string,
	afterConnectData?: string
): Promise<{ statusLine: string; tunnelPayload: string }> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(proxyPort, '127.0.0.1', () => {
			socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
		});

		let buffer = '';
		let established = false;
		let statusLine = '';
		let tunnelPayload = '';

		socket.on('data', (chunk) => {
			const text = chunk.toString('utf8');
			if (!established) {
				buffer += text;
				const headerEnd = buffer.indexOf('\r\n\r\n');
				if (headerEnd === -1) {
					return;
				}
				statusLine = buffer.slice(0, buffer.indexOf('\r\n'));
				const remainder = buffer.slice(headerEnd + 4);
				established = true;
				if (!statusLine.includes('200')) {
					socket.destroy();
					resolve({ statusLine, tunnelPayload: '' });
					return;
				}
				if (remainder) {
					tunnelPayload += remainder;
				}
				if (afterConnectData) {
					socket.write(afterConnectData);
				} else {
					socket.end();
				}
			} else {
				tunnelPayload += text;
			}
		});

		socket.on('end', () => {
			resolve({ statusLine, tunnelPayload });
		});
		socket.on('error', reject);
	});
}

describe('startLighthouseSsrfProxy', () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			await fn?.();
		}
	});

	it('forwards allowed HTTP targets (including 302 redirects verbatim) and blocks private/metadata HTTP targets', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;

		const allowedUpstream = await startLocalServer((req, res) => {
			if (req.url === '/redirect-to-meta') {
				res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
				res.end();
				return;
			}
			res.writeHead(200, { 'content-type': 'text/plain' });
			res.end(`ok:${req.url ?? ''}`);
		});
		cleanups.push(allowedUpstream.close);

		const forbiddenUpstream = await startLocalServer((_req, res) => {
			res.writeHead(200);
			res.end('SECRET');
		});
		cleanups.push(forbiddenUpstream.close);

		const proxy: LighthouseSsrfProxy = await startLighthouseSsrfProxy({
			policy: { allowedOrigins: [`http://127.0.0.1:${allowedUpstream.port}`] }
		});
		cleanups.push(() => proxy.close());

		// Allowed origin succeeds
		const okRes = await sendProxyHttpRequest(
			proxy.port,
			`http://127.0.0.1:${allowedUpstream.port}/hello`
		);
		expect(okRes.statusCode).toBe(200);
		expect(okRes.body).toBe('ok:/hello');
		expect(proxy.getLastBlockedError()).toBeNull();

		// 302 redirect is returned directly (not followed internally by proxy)
		const redirectRes = await sendProxyHttpRequest(
			proxy.port,
			`http://127.0.0.1:${allowedUpstream.port}/redirect-to-meta`
		);
		expect(redirectRes.statusCode).toBe(302);
		expect(redirectRes.headers.location).toBe('http://169.254.169.254/latest/meta-data');

		// Following that redirect through the proxy is blocked with 403
		const metaRes = await sendProxyHttpRequest(
			proxy.port,
			'http://169.254.169.254/latest/meta-data'
		);
		expect(metaRes.statusCode).toBe(403);
		expect(proxy.getLastBlockedError()).toBeInstanceOf(BlockedTargetError);
		expect(proxy.getLastBlockedError()?.message).toContain('169.254.169.254');

		proxy.clearBlockedError();
		expect(proxy.getLastBlockedError()).toBeNull();

		// Another non-allowed loopback port is also blocked
		const otherLocalRes = await sendProxyHttpRequest(
			proxy.port,
			`http://127.0.0.1:${forbiddenUpstream.port}/secret`
		);
		expect(otherLocalRes.statusCode).toBe(403);
		expect(otherLocalRes.body).not.toContain('SECRET');
		expect(proxy.getLastBlockedError()).toBeInstanceOf(BlockedTargetError);
	});

	it('blocks CONNECT tunnels to private/metadata hosts and permits allowed origins', async () => {
		delete process.env.ALLOW_PRIVATE_TARGETS;

		const echoServer = net.createServer((socket) => {
			socket.once('data', (data) => {
				socket.end(`echo:${data.toString('utf8')}`);
			});
		});
		await new Promise<void>((resolve) => {
			echoServer.listen(0, '127.0.0.1', () => {
				resolve();
			});
		});
		const echoAddr = echoServer.address();
		if (!echoAddr || typeof echoAddr === 'string') {
			throw new Error('Failed to bind echo server');
		}
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					echoServer.close(() => {
						resolve();
					});
				})
		);

		const proxy = await startLighthouseSsrfProxy({
			policy: { allowedOrigins: [`http://127.0.0.1:${echoAddr.port}`] }
		});
		cleanups.push(() => proxy.close());

		// Blocked metadata CONNECT
		const blockedMeta = await sendProxyConnect(proxy.port, '169.254.169.254:443');
		expect(blockedMeta.statusLine).toContain('403 Forbidden');
		expect(proxy.getLastBlockedError()).toBeInstanceOf(BlockedTargetError);

		// Blocked IPv6 loopback CONNECT
		proxy.clearBlockedError();
		const blockedV6 = await sendProxyConnect(proxy.port, '[::1]:443');
		expect(blockedV6.statusLine).toContain('403 Forbidden');
		expect(proxy.getLastBlockedError()).toBeInstanceOf(BlockedTargetError);

		// Allowed origin CONNECT tunnels cleanly
		proxy.clearBlockedError();
		const allowedTunnel = await sendProxyConnect(proxy.port, `127.0.0.1:${echoAddr.port}`, 'ping');
		expect(allowedTunnel.statusLine).toContain('200 Connection Established');
		expect(allowedTunnel.tunnelPayload).toBe('echo:ping');
		expect(proxy.getLastBlockedError()).toBeNull();
	});
});
