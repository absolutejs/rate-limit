// What the package saw while it ran, for the checks in
// `@absolutejs/rate-limit/health`: store operations, how clients were told
// apart, the app's own hooks, and entries dropped for lack of room.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No keys are kept: they hold IP
// addresses and authorization headers.
import type { Store } from "./types";

export type RateLimitHealthSeries = "capacity" | "hooks" | "keys" | "store";

export type RateLimitHealthEvent = {
  at: number;
  /** What it happened to: a store operation, a hook, a kind of shared key. */
  key: string;
  kind: string;
  ok: boolean;
  /** How long a store operation took. */
  ms?: number;
};

type RateLimitHealthLog = {
  lastKept: Map<string, number>;
  series: Map<RateLimitHealthSeries, RateLimitHealthEvent[]>;
  watched: WeakSet<object>;
};

const RETENTION_MS = 60 * 60_000;
const MAX_EVENTS = 500;
const SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/rate-limit/health-log");

const isLog = (value: unknown): value is RateLimitHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "watched") instanceof WeakSet;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: RateLimitHealthLog = {
    lastKept: new Map(),
    series: new Map(),
    watched: new WeakSet(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const append = (series: RateLimitHealthSeries, event: RateLimitHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  // This runs on the request path: trim in batches, not on every event.
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** True at most once a second per name, so a busy app keeps a short log. */
const spaced = (name: string, when: number) => {
  const last = log.lastKept.get(name);
  if (last !== undefined && when - last < SPACING_MS) return false;
  log.lastKept.set(name, when);

  return true;
};

export const recordRateLimitSuccess = (
  series: RateLimitHealthSeries,
  key: string,
  ms?: number,
  when = Date.now(),
) => {
  if (!spaced(`${series}:${key}`, when)) return;
  append(series, {
    at: when,
    key,
    kind: "success",
    ok: true,
    ...(ms !== undefined && { ms }),
  });
};

/** The first success after a failure is always kept, however soon it comes:
 *  "in a row" must mean nothing worked in between. */
export const recordRateLimitFailure = (
  series: RateLimitHealthSeries,
  key: string,
  kind: string,
  when = Date.now(),
) => {
  log.lastKept.delete(`${series}:${key}`);
  append(series, { at: when, key, kind, ok: false });
};

/** Something that can be true of every request; kept once a second. */
export const noteRateLimit = (
  series: RateLimitHealthSeries,
  key: string,
  kind: string,
  when = Date.now(),
) => {
  if (spaced(`${series}:${key}:${kind}`, when))
    append(series, { at: when, key, kind, ok: false });
};

const errorKind = (error: unknown): string => {
  if (!(error instanceof Error)) return "error";
  const code: unknown = Reflect.get(error, "code");
  const text = `${typeof code === "string" ? code : ""} ${error.name} ${error.message}`;
  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|CONNECTION_(?:CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|TimeoutError|connection (?:closed|refused|reset|terminated|timed out)|timed out|too many (?:clients|connections)/iu.test(
      text,
    )
  )
    return "unreachable";

  return error.cause === undefined ? "error" : errorKind(error.cause);
};

/** Run a hook or store operation and record how it went. What is synchronous
 *  stays synchronous: an in-memory limit must not cost a tick. */
export const watchRateLimit = <Value>(
  series: RateLimitHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
): Promise<Value> | Value => {
  const startedAt = performance.now();
  const worked = (value: Value) => {
    recordRateLimitSuccess(series, key, performance.now() - startedAt);

    return value;
  };
  const failed = (error: unknown): never => {
    recordRateLimitFailure(series, key, errorKind(error));
    throw error;
  };
  let result: Promise<Value> | Value;
  try {
    result = run();
  } catch (error) {
    return failed(error);
  }

  return result instanceof Promise
    ? result.then(worked, failed)
    : worked(result);
};

/** The same for a hook that is synchronous by contract. */
export const watchRateLimitSync = <Value>(hook: string, run: () => Value) => {
  try {
    const value = run();
    recordRateLimitSuccess("hooks", hook);

    return value;
  } catch (error) {
    recordRateLimitFailure("hooks", hook, errorKind(error));
    throw error;
  }
};

/** This store records for itself, or cannot fail. */
export const markRateLimitStore = <Watched extends Store>(store: Watched) => {
  log.watched.add(store);

  return store;
};

/** The same store, with each operation recorded once however it is wrapped. */
export const watchRateLimitStore = (store: Store): Store => {
  if (log.watched.has(store)) return store;
  const { clear, metrics } = store;
  const remove = store.delete;

  return markRateLimitStore<Store>({
    update: (key, ttlMs, update, legacy) =>
      watchRateLimit("store", "update", () =>
        store.update(key, ttlMs, update, legacy),
      ),
    ...(remove && {
      delete: (key: string, legacy?: import("./types").LegacyGroup) =>
        watchRateLimit("store", "delete", () =>
          remove.call(store, key, legacy),
        ),
    }),
    ...(clear && { clear: () => clear.call(store) }),
    ...(metrics && { metrics: () => metrics.call(store) }),
  });
};

export const rateLimitHealthEvents = (series: RateLimitHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearRateLimitHealthLog = () => {
  log.lastKept.clear();
  log.series.clear();
};
