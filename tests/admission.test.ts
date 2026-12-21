import { expect, test } from 'bun:test';
import { SQL } from 'bun';
import {
	rateLimit,
	combined,
	extractIp,
	ipInCidr,
	gcra,
	memoryStore,
	slidingWindow,
	tokenBucket,
	type Algorithm,
} from '../src';
import { postgresStore, sqlStore } from '../src/postgres';

test('proxy trust stops at the first untrusted peer and rejects malformed policy', () => {
	const base = {
		connectionIp: '10.1.1.2',
		headers: new Headers({ 'x-forwarded-for': '203.0.113.1, 192.0.2.3' }),
		trustedProxies: 2,
	};
	expect(() => extractIp(base)).toThrow();
	for (const cidr of [
		'10.0.0.0/',
		'10.0.0.0/0',
		'10.0.0.0/8/1',
		'10.0.0.0/1e1',
	])
		expect(() => extractIp({ ...base, trustedProxyCidrs: [cidr] })).toThrow();
	expect(extractIp({ ...base, trustedProxyCidrs: ['10.0.0.0/8'] })).toBe(
		'192.0.2.3',
	);
	expect(
		extractIp({ ...base, trustedProxyCidrs: ['10.0.0.0/8', '192.0.2.0/24'] }),
	).toBe('203.0.113.1');
	expect(ipInCidr('::ffff:c000:203', '192.0.2.0/24')).toBe(true);
	expect(() =>
		rateLimit({
			algorithm: gcra({ requestsPerPeriod: 1, periodMs: 1 }),
			key: 'authorization' as never,
		}),
	).toThrow();
});
test('weighted requests fit completely and report actual retry times', async () => {
	for (const algo of [
		gcra({ requestsPerPeriod: 1, periodMs: 2000, burst: 2 }),
		tokenBucket({ capacity: 3, refillPerSecond: 0.5 }),
	]) {
		const store = memoryStore();
		expect((await algo.check(store, 'k', 0, 4)).allowed).toBe(false);
		expect((await algo.check(store, 'k', 0, 2)).allowed).toBe(true);
		expect(await algo.check(store, 'k', 0, 3)).toMatchObject({
			allowed: false,
			retryAfterSec: 4,
			remaining: 1,
		});
		expect((await algo.check(store, 'k', 0, 1)).allowed).toBe(true);
		expect((await algo.peek(store, 'k', 1)).remaining).toBe(0);
		expect(() => algo.check(store, 'k', 0, NaN)).toThrow();
	}
	expect(() => memoryStore({ maxKeys: 0 })).toThrow();
	expect(() =>
		slidingWindow({ requestsPerPeriod: Infinity, periodMs: 200 }),
	).toThrow();
});
const group = () =>
	combined({
		algorithms: [
			tokenBucket({ capacity: 4, refillPerSecond: 0 }),
			slidingWindow({ periodMs: 10000, requestsPerPeriod: 2 }),
		],
	});
test('one refusal or throw cannot charge another component', async () => {
	const algo = group(),
		store = memoryStore();
	await algo.check(store, 'k', 0, 2);
	for (let i = 0; i < 6; i++)
		expect((await algo.check(store, 'k', 0)).allowed).toBe(false);
	expect((await algo.peek(store, 'k', 20000)).remaining).toBe(2);
	expect(store.metrics?.().size).toBe(1);
	const broken: Algorithm = {
		...algo,
		check() {
			throw new Error();
		},
	};
	expect(() =>
		combined({ algorithms: [algo, broken] }).check(store, 'other', 0),
	).toThrow();
	expect(store.metrics?.().size).toBe(1);
});
test.skipIf(!process.env.DATABASE_URL)(
	'PostgreSQL migrates legacy rows once under contention across both drivers and rolls back errors',
	async () => {
		const sql = new SQL({ url: process.env.DATABASE_URL!, prepare: false });
		const table = 'rl_' + crypto.randomUUID().replaceAll('-', '');
		try {
			await sql.unsafe(
				'CREATE TABLE ' +
					table +
					' (key text primary key,value jsonb not null,expires_at timestamptz not null,updated_at timestamptz not null default now())',
			);
			const first = postgresStore({ sql, table });
			const second = sqlStore(
				{
					query: async () => {
						throw new Error('Expected transaction');
					},
					transaction: <T>(
						run: (tx: import('../src/postgres').RateLimitSql) => Promise<T>,
					) =>
						sql.begin((tx) =>
							run({
								query: async (text, params) => ({
									rows: (await tx.unsafe(text, [
										...params,
									] as string[])) as Record<string, unknown>[],
								}),
							}),
						) as Promise<T>,
				},
				table,
			);
			const now = Date.now(),
				g = group();
			await tokenBucket({ capacity: 4, refillPerSecond: 0 }).check(
				first,
				'0|a',
				now,
				3,
			);
			await slidingWindow({ periodMs: 10000, requestsPerPeriod: 2 }).check(
				first,
				'1|a',
				now,
				1,
			);
			const results = await Promise.all(
				Array.from({ length: 16 }, (_, i) =>
					g.check(i % 2 ? first : second, 'a', now),
				),
			);
			expect(results.filter((x) => x.allowed)).toHaveLength(1);
			expect(await first.activeEntries()).toBe(1);
			await g.reset(second, 'a');
			expect(await first.activeEntries()).toBe(0);
			await first.update('0|bad', 60000, () => ({ tat: 'bad' }));
			const bad = combined({
				algorithms: [gcra({ requestsPerPeriod: 1, periodMs: 1000 })],
			});
			await expect(
				Promise.resolve(bad.check(first, 'bad', now)),
			).rejects.toThrow();
			expect((await sql.unsafe('SELECT key FROM ' + table))[0].key).toBe(
				'0|bad',
			);
		} finally {
			await sql.unsafe('DROP TABLE IF EXISTS ' + table);
			await sql.close();
		}
	},
);
