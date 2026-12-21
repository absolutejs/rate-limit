import type { Algorithm, Store, RateLimitDecision, LegacyGroup } from './types';
export type CombinedOptions = { algorithms: Algorithm[] };
type Slot = { until: number; value: unknown } | null;
type Group = { layout: string; slots: Slot[] };
const mergeDecisions = (decisions: RateLimitDecision[]): RateLimitDecision => {
	const allowed = decisions.every((decision) => decision.allowed);
	let limit = Infinity;
	let remaining = Infinity;
	let resetSec = 0;
	let retryAfterSec = 0;
	for (const decision of decisions) {
		if (decision.limit < limit) limit = decision.limit;
		if (decision.remaining < remaining) remaining = decision.remaining;
		if (decision.resetSec > resetSec) resetSec = decision.resetSec;
		if (!decision.allowed && decision.retryAfterSec > retryAfterSec) {
			retryAfterSec = decision.retryAfterSec;
		}
	}
	const policy = decisions
		.map((decision) => decision.policy)
		.filter(Boolean)
		.join(', ');
	return {
		allowed,
		limit: Number.isFinite(limit) ? limit : 0,
		policy,
		remaining: Number.isFinite(remaining) ? remaining : 0,
		resetSec,
		retryAfterSec: allowed ? 0 : retryAfterSec,
	};
};

/** One synchronous projection inside one store update, even for remote stores. */
export const combined = ({ algorithms: input }: CombinedOptions): Algorithm => {
	if (!Array.isArray(input) || !input.length)
		throw new Error('combined: at least one algorithm required');
	const algorithms = [...input];
	const keyTtlMs = Math.max(...algorithms.map((a) => a.keyTtlMs));
	const policy = algorithms.map((a) => a.policy).join(', ');
	const limit = Math.min(...algorithms.map((a) => a.limit));
	const layout = JSON.stringify(
		algorithms.map((a) => [a.policy, a.keyTtlMs, a.limit]),
	);
	const storageKey = (key: string) => '@absolutejs/combined/v1|' + key;
	const legacy = (key: string, now: number): LegacyGroup => ({
		keys: algorithms.map((_, i) => i + '|' + key),
		load: (rows) => ({
			layout,
			slots: rows.map((row) =>
				row ? { until: now + row.ttl, value: row.value } : null,
			),
		}),
	});
	function run(
		store: Store,
		key: string,
		now: number,
		cost: number,
		peek: boolean,
	) {
		if (
			!Number.isSafeInteger(now) ||
			now < 0 ||
			!Number.isFinite(cost) ||
			cost < 0
		)
			throw new Error('Invalid combined clock or cost');
		let result: RateLimitDecision | undefined;
		const pending = store.update<Group>(
			storageKey(key),
			keyTtlMs,
			(prev) => {
				if (
					prev &&
					(prev.layout !== layout || prev.slots.length !== algorithms.length)
				)
					throw new Error(
						'Combined policy changed. Migrate the group or use a new namespace.',
					);
				const before = prev ?? { layout, slots: algorithms.map(() => null) };
				const slots: Slot[] = [];
				const decisions = algorithms.map((a, i) => {
					const original = before.slots[i];
					let writes = 0;
					const stage: Store = {
						update<T>(_key: string, ttl: number, fn: (prev: T | null) => T): T {
							if (++writes !== 1 || ttl !== a.keyTtlMs)
								throw new Error('Expected a single component state update');
							const value = fn(
								original && original.until > now
									? (structuredClone(original.value) as T)
									: null,
							);
							slots.push({ until: now + ttl, value });
							return value;
						},
					};
					const decision = peek
						? a.peek(stage, key, now)
						: a.check(stage, key, now, cost);
					if (decision instanceof Promise) {
						void decision.catch(() => {});
						throw new Error('Combined components must complete synchronously');
					}
					if (writes !== 1 || typeof decision?.allowed !== 'boolean')
						throw new Error('Invalid combined component');
					return decision;
				});
				result = mergeDecisions(decisions);
				return !peek && result.allowed && cost > 0 ? { layout, slots } : before;
			},
			legacy(key, now),
		);
		const settle = () => {
			if (!result) throw new Error('Store did not evaluate combined decision');
			return result;
		};
		return pending instanceof Promise ? pending.then(settle) : settle();
	}
	return {
		limit,
		keyTtlMs,
		policy,
		check: (store, key, now, cost = 1) => run(store, key, now, cost, false),
		peek: (store, key, now) => run(store, key, now, 0, true),
		reset: (store, key) => store.delete?.(storageKey(key), legacy(key, 0)),
	};
};
