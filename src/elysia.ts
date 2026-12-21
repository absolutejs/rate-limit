/**
 * Elysia plugin entry point. Marked as a peer dep so non-Elysia callers can
 * import `@absolutejs/rate-limit/core` without pulling Elysia.
 */

import { Elysia } from 'elysia';
import { tracerOrNoop, type TracerProvider } from '@absolutejs/telemetry';
import type { Algorithm, RateLimitDecision, Store } from './types';
import { memoryStore } from './stores';
import { validateProxy, extractIp, ipInCidr, normalizeIp } from './ip';
import {
	noteRateLimit,
	watchRateLimit,
	watchRateLimitStore,
	watchRateLimitSync,
} from './healthLog';
import { formatHeaders, type HeaderMode } from './headers';

export type RateLimitContext = {
	request: Request;
	server?: {
		requestIP?: (request: Request) => { address: string } | null;
	} | null;
	headers?: Record<string, string | undefined>;
};

export type KeyResolver = 'ip' | ((ctx: RateLimitContext) => string | null);

export type LimitInfo = {
	decision: RateLimitDecision;
	key: string;
};

export type RateLimitOptions = {
	algorithm: Algorithm;
	store?: Store;
	/**
	 * Namespace prefix prepended to every store key the plugin writes.
	 * Default the plugin's Elysia name (`'@absolutejs/rate-limit'`). When
	 * mounting two `rateLimit()` plugins against the same `Store` instance,
	 * set distinct `namespace` strings on each to prevent cross-plugin key
	 * collisions.
	 */
	namespace?: string;
	/**
	 * How to derive the per-request rate-limit key. `'ip'` (default) uses
	 * `extractIp` with the `trustedProxies` / `ipv6Prefix` options below.
	 * Use a verified, non-secret identifier for custom keys.
	 */
	key?: KeyResolver;
	/**
	 * Cost of the current request in algorithm units. Default `1` per
	 * request. Use this to charge expensive endpoints more (e.g. a bulk
	 * upload that should consume 10× the budget) or to free-list specific
	 * routes (`cost: 0`).
	 */
	cost?: number | ((ctx: RateLimitContext) => number);
	/**
	 * Number of trusted proxies in front of the app for IP extraction. Only
	 * relevant when `key === 'ip'`. Default `0` (don't trust XFF).
	 */
	trustedProxies?: number;
	/** Where the trusted proxies connect from; see `IpExtractOptions`. */
	trustedProxyCidrs?: readonly string[];
	/** A CDN client-address header to trust instead of XFF; see `IpExtractOptions`. */
	clientIpHeader?: string;
	/**
	 * IPv6 prefix length to group by. Default `64`. Only relevant when
	 * `key === 'ip'`.
	 */
	ipv6Prefix?: number;
	/**
	 * Synchronous predicate to bypass the limit entirely (e.g. for admin
	 * tokens). Return `true` to skip. Sync — async key resolution belongs
	 * in `key`.
	 */
	skip?: (ctx: RateLimitContext) => boolean;
	/**
	 * Header mode. Default `'standard'` (IETF draft-09 `RateLimit-*`).
	 * Use `'legacy'` for the older `X-RateLimit-*` set; `'both'` to emit
	 * both; `false` to suppress all rate-limit headers (Retry-After still
	 * sent on 429s).
	 */
	headers?: HeaderMode;
	/**
	 * Override the 429 response. Default: `429 Too Many Requests` body
	 * with `Retry-After` + rate-limit headers attached. Return a `Response`
	 * to be sent verbatim, or `false` to fall back to the default.
	 */
	onLimit?: (
		ctx: RateLimitContext,
		info: LimitInfo,
	) => Response | false | Promise<Response | false>;
	/**
	 * Hook fired on every allowed request, AFTER headers are set. Symmetric
	 * with `onLimit` but only fires when the request was let through. Useful
	 * for billing-event emission, per-tenant counters, or audit logs.
	 */
	onAllow?: (ctx: RateLimitContext, info: LimitInfo) => void | Promise<void>;
	/** Override `Date.now` for tests. */
	clock?: () => number;
	/**
	 * Optional OpenTelemetry tracer provider. When set, every limit
	 * check emits a span with cost and decision attributes. When omitted, all tracing
	 * is a zero-allocation noop. Added in 0.3.0.
	 *
	 * Structural type via `@absolutejs/telemetry`; no peer-dep on
	 * `@opentelemetry/api`. The non-Elysia core (`algorithm.check`,
	 * `Store`) is intentionally NOT wrapped — the plugin layer is
	 * where rate-limit decisions become observable to a customer SRE.
	 */
	tracerProvider?: TracerProvider;
};

const defaultKeyResolvers = (
	resolver: KeyResolver,
	trustedProxies: number,
	ipv6Prefix: number,
	proxy: {
		clientIpHeader?: string;
		trustedProxyCidrs?: readonly string[];
	} = {},
) => {
	if (resolver === 'ip') {
		return (ctx: RateLimitContext) => {
			const connectionIp =
				ctx.server?.requestIP?.(ctx.request)?.address ?? null;
			return extractIp({
				connectionIp,
				headers: ctx.request.headers,
				ipv6Prefix,
				trustedProxies,
				...(proxy.clientIpHeader
					? { clientIpHeader: proxy.clientIpHeader }
					: {}),
				...(proxy.trustedProxyCidrs
					? { trustedProxyCidrs: proxy.trustedProxyCidrs }
					: {}),
			});
		};
	}
	if (typeof resolver !== 'function')
		throw new Error('Expected ip or a verified identity callback');
	return (ctx: RateLimitContext) => resolver(ctx) ?? 'unknown';
};

const INTERNAL_CIDRS = [
	'10.0.0.0/8',
	'172.16.0.0/12',
	'192.168.0.0/16',
	'127.0.0.0/8',
	'100.64.0.0/10',
	'169.254.0.0/16',
	'::1/128',
	'fc00::/7',
	'fe80::/10',
];
const isInternal = (ip: string) =>
	INTERNAL_CIDRS.some((cidr) => ipInCidr(ip, cidr));
const isPublicIp = (ip: string) =>
	(ipInCidr(ip, '0.0.0.0/0') || ipInCidr(ip, '::/0')) && !isInternal(ip);

/** Why clients that should have their own limit are sharing this one, if they
 *  are. `proxy`: the key is an internal address although the request says it
 *  was forwarded for a public one, so the proxy is being counted. */
const sharedKeyReason = (
	resolver: KeyResolver,
	resolved: string,
	headers: Headers,
) => {
	if (resolver !== 'ip' && resolved === 'anonymous') return 'anonymous';
	if (resolved === 'unknown') return 'unknown';
	if (resolver !== 'ip') return null;
	const forwarded = headers.get('x-forwarded-for');
	if (forwarded === null || !isInternal(resolved.split('/')[0] ?? ''))
		return null;

	return forwarded.split(',').some((hop) => isPublicIp(normalizeIp(hop, 128)))
		? 'proxy'
		: null;
};

export const rateLimit = (options: RateLimitOptions) => {
	validateProxy(options);
	if (!options.algorithm || typeof options.algorithm.check !== 'function')
		throw new TypeError('Expected a rate limit algorithm');
	if (
		options.cost !== undefined &&
		typeof options.cost !== 'function' &&
		(!Number.isFinite(options.cost) || options.cost < 0)
	)
		throw new RangeError('Invalid request cost');
	if (
		options.namespace !== undefined &&
		(!options.namespace.trim() ||
			options.namespace.startsWith('@absolutejs/combined/'))
	)
		throw new Error('Invalid namespace');
	for (const fn of [
		options.skip,
		options.onAllow,
		options.onLimit,
		options.clock,
	])
		if (fn !== undefined && typeof fn !== 'function')
			throw new Error('Invalid rate limit callback');
	options = { ...options };
	const store = watchRateLimitStore(options.store ?? memoryStore());
	const headerMode = options.headers ?? 'standard';
	const clock = options.clock ?? Date.now;
	const keyOf = defaultKeyResolvers(
		options.key ?? 'ip',
		options.trustedProxies ?? 0,
		options.ipv6Prefix ?? 64,
		{
			...(options.clientIpHeader
				? { clientIpHeader: options.clientIpHeader }
				: {}),
			...(options.trustedProxyCidrs
				? { trustedProxyCidrs: [...options.trustedProxyCidrs] }
				: {}),
		},
	);
	const skip = options.skip;
	const onLimit = options.onLimit;
	const onAllow = options.onAllow;
	const namespace = options.namespace ?? '@absolutejs/rate-limit';
	const fixedCost: number = typeof options.cost === 'number' ? options.cost : 1;
	const costOf: (ctx: RateLimitContext) => number =
		typeof options.cost === 'function' ? options.cost : () => fixedCost;
	// 0.3.0: OTel tracer (noop when options.tracerProvider unset).
	const tracer = tracerOrNoop(options.tracerProvider, '@absolutejs/rate-limit');

	return new Elysia({ name: namespace }).onRequest(
		async ({ request, server, set }) => {
			const rlCtx: RateLimitContext = {
				request,
				server: server as {
					requestIP?: (request: Request) => { address: string } | null;
				} | null,
			};
			try {
				if (skip) {
					const bypass = watchRateLimitSync('skip', () => skip(rlCtx));
					if (typeof bypass !== 'boolean') {
						void Promise.resolve(bypass).catch(() => {});
						throw new Error('Expected boolean');
					}
					if (bypass) return;
				}

				const resolvedKey =
					typeof options.key === 'function'
						? watchRateLimitSync('key', () => keyOf(rlCtx))
						: keyOf(rlCtx);
				if (typeof resolvedKey !== 'string' || !resolvedKey.trim()) {
					void Promise.resolve(resolvedKey).catch(() => {});
					throw new Error('Invalid rate limit key');
				}
				const key = `${namespace}:${resolvedKey}`;
				const cost =
					typeof options.cost === 'function'
						? watchRateLimitSync('cost', () => costOf(rlCtx))
						: fixedCost;
				if (!Number.isFinite(cost) || cost < 0) {
					void Promise.resolve(cost).catch(() => {});
					throw new Error('Invalid request cost');
				}
				const span = tracer.startSpan('ratelimit.check', {
					attributes: {
						'ratelimit.cost': cost,
					},
				});
				try {
					const decisionRet = options.algorithm.check(
						store,
						key,
						clock(),
						cost,
					);
					const decision = await decisionRet;
					if (typeof decision?.allowed !== 'boolean')
						throw new Error('Invalid decision');
					const shared = sharedKeyReason(
						options.key ?? 'ip',
						resolvedKey,
						request.headers,
					);
					if (shared)
						noteRateLimit(
							'keys',
							shared,
							decision.allowed ? 'shared' : 'refused',
						);
					span.setAttribute('ratelimit.allowed', decision.allowed);
					span.setAttribute('ratelimit.remaining', decision.remaining);
					if (!decision.allowed) {
						span.setAttribute(
							'ratelimit.retry_after_sec',
							decision.retryAfterSec,
						);
					}
					span.setStatus({
						code: decision.allowed ? 1 /* OK */ : 2 /* ERROR */,
					});
					const headers = formatHeaders(decision, headerMode);
					for (const [name, value] of Object.entries(headers)) {
						set.headers[name] = value;
					}

					if (decision.allowed) {
						if (onAllow) {
							const ret = watchRateLimit('hooks', 'onAllow', () =>
								onAllow(rlCtx, { decision, key }),
							);
							if (ret instanceof Promise) {
								void ret.catch(() => {});
							}
						}
						return;
					}

					if (onLimit) {
						const custom = await watchRateLimit('hooks', 'onLimit', () =>
							onLimit(rlCtx, { decision, key }),
						);
						if (custom instanceof Response) return custom;
					}
					return new Response('Too Many Requests', {
						headers: { 'Content-Type': 'text/plain', ...headers },
						status: 429,
					});
				} finally {
					span.end();
				}
			} catch {
				return new Response('Rate limit unavailable', { status: 503 });
			}
		},
	);
};
