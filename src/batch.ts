import type { LegacyGroup, Store } from "./types";

type Update = <Value>(
  key: string,
  ttlMs: number,
  update: (previous: Value | null) => Value,
  legacy?: LegacyGroup,
) => Promise<Value>;

type Waiting = {
  legacy?: LegacyGroup;
  reject: (reason: unknown) => void;
  resolve: (value: unknown) => void;
  ttlMs: number;
  update: (previous: unknown) => unknown;
};

/** A check failed after old counters were taken out of the table: the whole
 *  transaction must roll back, so nothing they held is lost. */
class RollBack extends Error {
  constructor(readonly reason: unknown) {
    super("Rate-limit update rolled back");
  }
}

/** One waiting check's turn: the value it left, or why it was refused. */
type Settled = { error: unknown } | { value: unknown };

export type BatchStep = Pick<Waiting, "legacy" | "ttlMs" | "update">;
/** Applies every step in order in one atomic write, and says what each left. */
export type RunBatch = (
  key: string,
  steps: readonly BatchStep[],
) => Promise<Settled[]>;

/**
 * Checks on one key share a write. A SQL store locks the key for each check,
 * so a page opening with 17 requests made 17 transactions that waited for each
 * other, and the last request waited for all of them. Here the first check
 * goes at once; those that arrive while it runs wait together and go next in
 * one transaction, each applied in the order it arrived. Every check still
 * sees the ones before it, so the count is exact, and other processes are
 * still held off by the store's own lock.
 */
export const shareUpdates = (run: RunBatch) => {
  const waiting = new Map<string, Waiting[]>();

  const settle = async (key: string, batch: readonly Waiting[]) => {
    try {
      const settled = await run(key, batch);
      batch.forEach((entry, index) => {
        const result = settled[index];
        if (result && "value" in result) entry.resolve(result.value);
        else
          entry.reject(
            result?.error ?? new Error("Rate-limit update was lost"),
          );
      });
    } catch (error) {
      if (error instanceof RollBack && batch.length > 1) {
        // Nothing was written: each takes its own turn, so only the check
        // that failed is refused.
        for (const entry of batch) await settle(key, [entry]);

        return;
      }
      const reason = error instanceof RollBack ? error.reason : error;
      for (const entry of batch) entry.reject(reason);
    }
  };

  const drain = async (key: string) => {
    for (;;) {
      const batch = waiting.get(key) ?? [];
      if (batch.length === 0) {
        waiting.delete(key);

        return;
      }
      waiting.set(key, []);
      await settle(key, batch);
    }
  };

  const update: Update = <Value>(
    key: string,
    ttlMs: number,
    change: (previous: Value | null) => Value,
    legacy?: LegacyGroup,
  ) =>
    new Promise<Value>((resolve, reject) => {
      const entry: Waiting = {
        ...(legacy ? { legacy } : {}),
        reject,
        resolve: resolve as (value: unknown) => void,
        ttlMs,
        update: change as (previous: unknown) => unknown,
      };
      const line = waiting.get(key);
      if (line) {
        line.push(entry);

        return;
      }
      waiting.set(key, [entry]);
      void drain(key);
    });

  return update satisfies Store["update"];
};

/** What a driver returned for the value column: JSON text or the value. */
export const storedValue = (raw: unknown): unknown =>
  raw === undefined ? null : typeof raw === "string" ? JSON.parse(raw) : raw;

/** Runs the steps over the stored value. A step that throws fails alone and
 *  leaves the value as it found it. */
export const applySteps = async (
  stored: unknown,
  steps: readonly BatchStep[],
  takeLegacy: (legacy: LegacyGroup) => Promise<unknown>,
) => {
  let value = stored;
  let ttlMs: number | null = null;
  let tookLegacy = false;
  const settled: Settled[] = [];
  for (const step of steps) {
    try {
      if (!Number.isSafeInteger(step.ttlMs) || step.ttlMs < 1)
        throw new Error("Positive integer TTL required");
      if (value === null && step.legacy) {
        tookLegacy = true;
        value = await takeLegacy(step.legacy);
      }
      value = step.update(value);
      ({ ttlMs } = step);
      settled.push({ value });
    } catch (error) {
      if (tookLegacy) throw new RollBack(error);
      settled.push({ error });
    }
  }

  return { settled, ttlMs, value };
};
