import http from 'node:http';
import net from 'node:net';

import {
	BlockedTargetError,
	validateTargetURLForPolicy,
	type TargetAddressResolver,
	type TargetValidationPolicy
} from '../../core/target-validation';
import type { ScannerLogger } from '../../core/types';

export interface LighthouseSsrfProxy {
	readonly port: number;
	readonly url: string;
	getLastBlockedError(): BlockedTargetError | null;
	clearBlockedError(): void;
	close(): Promise<void>;
}

const HOP_BY_HOP_PROXY_HEADERS = new Set([
	'proxy-connection',
	'proxy-authenticate',
	'proxy-authorization'
]);

function parseConnectTarget(rawTarget: string): { host: string; port: number } | null {
	const trimmed = rawTarget.trim();
	if (!trimmed) {
		return null;
	}

	if (trimmed.startsWith('[')) {
		const closing = trimmed.indexOf(']');
		if (closing === -1) {
			return null;
		}
		const host = trimmed.slice(1, closing);
		const rest = trimmed.slice(closing + 1);
		if (!rest.startsWith(':')) {
			return null;
		}
		const port = Number(rest.slice(1));
		if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
			return null;
		}
		return { host, port };
	}

	const colonIdx = trimmed.lastIndexOf(':');
	if (colonIdx <= 0) {
		return null;
	}
	const host = trimmed.slice(0, colonIdx);
	const port = Number(trimmed.slice(colonIdx + 1));
	if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
		return null;
	}
	return { host, port };
}

function formatHostForUrl(host: string): string {
	return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

async function validateConnectTarget(
	host: string,
	port: number,
	policy: TargetValidationPolicy,
	resolver?: TargetAddressResolver
): Promise<void> {
	const hostForUrl = formatHostForUrl(host);
	const httpsCandidate = `https://${hostForUrl}:${port}`;
	try {
		await validateTargetURLForPolicy(httpsCandidate, policy, resolver);
		return;
	} catch (err) {
		// Allow explicit static/SPA http:// allowedOrigins (e.g. ws:// against local server)
		// without relaxing policy for any non-allowed private target.
		try {
			const httpOrigin = new URL(`http://${hostForUrl}:${port}`).origin;
			if (policy.allowedOrigins.includes(httpOrigin)) {
				return;
			}
		} catch {
			// Fall through and rethrow original validation error.
		}
		throw err;
	}
}

export async function startLighthouseSsrfProxy(params: {
	policy: TargetValidationPolicy;
	logger?: ScannerLogger;
	resolver?: TargetAddressResolver;
}): Promise<LighthouseSsrfProxy> {
	const { policy, logger, resolver } = params;
	const sockets = new Set<net.Socket>();
	let lastBlockedError: BlockedTargetError | null = null;

	const recordError = (rawTarget: string, err: unknown): void => {
		if (err instanceof BlockedTargetError) {
			lastBlockedError = err;
			logger?.warn('Lighthouse SSRF proxy blocked target', {
				target: rawTarget,
				error: err.message
			});
			return;
		}
		logger?.warn('Lighthouse SSRF proxy rejected request', {
			target: rawTarget,
			error: err instanceof Error ? err.message : String(err)
		});
	};

	const server = http.createServer((req, res) => {
		const rawUrl = req.url ?? '';
		let targetUrl: URL;
		try {
			if (/^https?:\/\//i.test(rawUrl)) {
				targetUrl = new URL(rawUrl);
			} else if (req.headers.host) {
				targetUrl = new URL(rawUrl, `http://${req.headers.host}`);
			} else {
				res.writeHead(400, { 'Content-Type': 'text/plain' });
				res.end('Bad proxy request');
				return;
			}
		} catch {
			res.writeHead(400, { 'Content-Type': 'text/plain' });
			res.end('Invalid proxy URL');
			return;
		}

		void validateTargetURLForPolicy(targetUrl.toString(), policy, resolver).then(
			() => {
				if (req.destroyed || res.destroyed) {
					return;
				}
				const forwardedHeaders: http.OutgoingHttpHeaders = {};
				for (const [key, value] of Object.entries(req.headers)) {
					if (value === undefined || HOP_BY_HOP_PROXY_HEADERS.has(key.toLowerCase())) {
						continue;
					}
					forwardedHeaders[key] = value;
				}
				forwardedHeaders.host = targetUrl.host;

				const port = targetUrl.port ? Number(targetUrl.port) : 80;
				const upstreamReq = http.request(
					{
						host: targetUrl.hostname.replace(/^\[/, '').replace(/\]$/, ''),
						port,
						method: req.method ?? 'GET',
						path: `${targetUrl.pathname}${targetUrl.search}`,
						headers: forwardedHeaders
					},
					(upstreamRes) => {
						if (!res.headersSent) {
							res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
						}
						upstreamRes.pipe(res);
					}
				);

				upstreamReq.on('error', (upstreamErr) => {
					if (!res.headersSent) {
						res.writeHead(502, { 'Content-Type': 'text/plain' });
					}
					res.end(`Upstream proxy error: ${upstreamErr.message}`);
				});

				req.on('aborted', () => {
					upstreamReq.destroy();
				});
				res.on('close', () => {
					if (!res.writableEnded) {
						upstreamReq.destroy();
					}
				});

				req.pipe(upstreamReq);
			},
			(err: unknown) => {
				recordError(targetUrl.toString(), err);
				if (!res.headersSent) {
					const status = err instanceof BlockedTargetError ? 403 : 502;
					res.writeHead(status, { 'Content-Type': 'text/plain' });
				}
				res.end(err instanceof Error ? err.message : 'Blocked target');
			}
		);
	});

	server.on('connection', (socket) => {
		sockets.add(socket);
		socket.on('close', () => {
			sockets.delete(socket);
		});
	});

	server.on('connect', (req, clientSocket, head) => {
		const rawTarget = req.url ?? '';
		const parsed = parseConnectTarget(rawTarget);
		if (!parsed) {
			clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
			return;
		}

		clientSocket.on('error', () => {
			// Ignore abrupt client closes during tunnel teardown.
		});

		void validateConnectTarget(parsed.host, parsed.port, policy, resolver).then(
			() => {
				if (clientSocket.destroyed) {
					return;
				}
				const upstreamSocket = net.connect(parsed.port, parsed.host, () => {
					if (clientSocket.destroyed) {
						upstreamSocket.destroy();
						return;
					}
					clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
					if (head.length > 0) {
						upstreamSocket.write(head);
					}
					upstreamSocket.pipe(clientSocket);
					clientSocket.pipe(upstreamSocket);
				});

				sockets.add(upstreamSocket);
				upstreamSocket.on('close', () => {
					sockets.delete(upstreamSocket);
				});
				upstreamSocket.on('error', () => {
					if (!clientSocket.destroyed) {
						clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
					}
				});
				clientSocket.on('close', () => {
					upstreamSocket.destroy();
				});
			},
			(err: unknown) => {
				recordError(rawTarget, err);
				if (!clientSocket.destroyed) {
					const statusLine =
						err instanceof BlockedTargetError
							? 'HTTP/1.1 403 Forbidden\r\n\r\n'
							: 'HTTP/1.1 502 Bad Gateway\r\n\r\n';
					clientSocket.end(statusLine);
				}
			}
		);
	});

	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => {
			server.off('listening', onListening);
			reject(err);
		};
		const onListening = () => {
			server.off('error', onError);
			resolve();
		};
		server.once('error', onError);
		server.once('listening', onListening);
		server.listen(0, '127.0.0.1');
	});

	const addr = server.address();
	if (!addr || typeof addr === 'string') {
		server.close();
		throw new Error('Failed to resolve Lighthouse SSRF proxy port');
	}

	const port = addr.port;
	return {
		port,
		url: `http://127.0.0.1:${port}`,
		getLastBlockedError: () => lastBlockedError,
		clearBlockedError: () => {
			lastBlockedError = null;
		},
		close: async () => {
			for (const socket of sockets) {
				socket.destroy();
			}
			sockets.clear();
			await new Promise<void>((resolve) => {
				server.close(() => {
					resolve();
				});
			});
		}
	};
}
