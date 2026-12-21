import { test, expect } from 'bun:test';
import { fixedWindow, combined, memoryStore } from '../src/core';
test('fixed windows anchor at first charge and never extend on denial', async () => {
	let now = 0;
	const store = memoryStore({ clock: () => now });
	const a = fixedWindow({ periodMs: 1500, requestsPerPeriod: 2 });
	expect((await a.peek(store, 'k', now)).remaining).toBe(2);
	expect((await a.check(store, 'k', (now = 500), 3)).allowed).toBe(false);
	expect((await a.check(store, 'k', (now = 600), 1.5)).remaining).toBe(0);
	expect((await a.check(store, 'k', now, 0.5)).allowed).toBe(true);
	expect((await a.check(store, 'k', (now = 2099))).retryAfterSec).toBe(1);
	expect((await a.check(store, 'k', now, 0)).allowed).toBe(true);
	expect((await a.check(store, 'k', (now = 2100))).remaining).toBe(1);
	await a.reset(store, 'k');
	expect((await a.peek(store, 'k', now)).remaining).toBe(2);
	expect(() => a.check(store, 'k', now, -1)).toThrow();
	expect(() => fixedWindow({ periodMs: 0, requestsPerPeriod: 2 })).toThrow();
});
test('denied group leaves the longer window available', async () => {
	const store = memoryStore({ clock: () => 0 });
	const a = combined({
		algorithms: [
			fixedWindow({ periodMs: 10000, requestsPerPeriod: 2 }),
			fixedWindow({ periodMs: 10, requestsPerPeriod: 1 }),
		],
	});
	for (const [time, expected] of [
		[0, true],
		[1, false],
		[10, true],
		[20, false],
	] as const)
		expect((await a.check(store, 'k', time)).allowed).toBe(expected);
});
