/**
 * Bundled `Store` implementations. v0.0.1 ships one: `memoryStore`, an
 * LRU + lazy-TTL Map. Redis / Postgres adapters ship as siblings.
 *
 * Why lazy TTL: the rate-limit hot path is one Map lookup per request. A
 * background sweeper means an extra timer per process plus contention on
 * Map iteration. Lazy TTL means TTL is checked only when a key is touched —
 * stale-but-not-evicted entries cost no CPU until they would have been
 * looked up anyway, at which point we discard them in O(1).
 */

import { markRateLimitStore, noteRateLimit } from './healthLog';
import type { Store, StoreMetrics } from './types';

export type MemoryStoreOptions = {
	/**
	 * Hard cap on entries before LRU eviction. The least-recently-touched
	 * key is dropped to make room. Default `100_000`.
	 */
	maxKeys?: number;
	/**
	 * Default TTL for entries when the algorithm doesn't specify one
	 * (algorithms always specify one in practice; this is the fallback for
	 * direct callers). Default 1 hour.
	 */
	defaultTtlMs?: number;
	/** Override `Date.now` for tests. */
	clock?: () => number;
};

type Entry<T> = {
	value: T;
	expiresAt: number;
};

export const memoryStore = (options: MemoryStoreOptions = {}): Store => {
	const maxKeys = options.maxKeys ?? 100_000;
	const defaultTtl = options.defaultTtlMs ?? 3_600_000;
	const clock = options.clock ?? Date.now;
	// JS Map preserves insertion order — re-set on touch gets LRU ordering for free.
	if (
		!Number.isSafeInteger(maxKeys) ||
		maxKeys < 1 ||
		!Number.isSafeInteger(defaultTtl) ||
		defaultTtl < 1 ||
		typeof clock !== 'function'
	)
		throw new RangeError('Invalid memory store settings');
	const map = new Map<string, Entry<unknown>>();
	// 0.2.0: cumulative operator counters.
	let updates = 0;
	let evictions = 0;
	let deletes = 0;

	const evictIfNeeded = (now: number) => {
		while (map.size > maxKeys) {
			const oldestKey = map.keys().next().value;
			if (oldestKey === undefined) break;
			// Dropping an expired entry loses nothing; dropping a live one
			// resets somebody's limit early.
			if ((map.get(oldestKey)?.expiresAt ?? 0) > now)
				noteRateLimit('capacity', 'memory', 'evicted');
			map.delete(oldestKey);
			evictions += 1;
		}
	};

	return markRateLimitStore<Store>({
		clear: () => {
			deletes += map.size;
			map.clear();
		},
		delete: (key) => {
			if (map.delete(key)) deletes += 1;
		},
		metrics: (): StoreMetrics => ({
			deletes,
			evictions,
			size: map.size,
			updates,
		}),
		update: <T>(key: string, ttlMs: number, fn: (prev: T | null) => T): T => {
			updates += 1;
			const now = clock();
			const ttl = ttlMs === 0 ? defaultTtl : ttlMs;
			if (
				!Number.isSafeInteger(ttl) ||
				ttl < 1 ||
				!Number.isSafeInteger(now) ||
				!Number.isSafeInteger(now + ttl)
			)
				throw new RangeError('Invalid store TTL or clock');
			const existing = map.get(key) as Entry<T> | undefined;
			const prev: T | null =
				existing !== undefined && existing.expiresAt > now
					? existing.value
					: null;
			const next = fn(prev);
			// Delete + re-set to move to the back of the insertion-order list (LRU "touch").
			map.delete(key);
			map.set(key, { expiresAt: now + ttl, value: next });
			evictIfNeeded(now);
			return next;
		},
	});
};
