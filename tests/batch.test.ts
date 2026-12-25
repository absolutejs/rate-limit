import { describe, expect, test } from "bun:test";
import { gcra, slidingWindow } from "../src/core";
import { sqlStore, type RateLimitSqlClient } from "../src/sqlStore";

/** One key's row, a lock like the database's, and a count of transactions. */
const fakeDatabase = (transactionMs: number) => {
  const rows = new Map<string, string>();
  const seen = { transactions: 0, fail: false };
  let lock: Promise<unknown> = Promise.resolve();
  const client: RateLimitSqlClient = {
    query: async () => ({ rows: [] }),
    transaction: (run) => {
      const turn = lock.then(async () => {
        seen.transactions += 1;
        await Bun.sleep(transactionMs);
        if (seen.fail) throw new Error("database is down");

        return run({
          query: async (text, params) => {
            const key = String(params[0]);
            if (text.startsWith("INSERT")) rows.set(key, String(params[1]));
            const value = rows.get(key);

            return {
              rows: text.startsWith("SELECT value") && value ? [{ value }] : [],
            };
          },
        });
      });
      lock = turn.catch(() => null);

      return turn;
    },
  };

  return { client, seen };
};

describe("checks waiting on one key", () => {
  test("share one transaction and are still counted one by one", async () => {
    const { client, seen } = fakeDatabase(5);
    const store = sqlStore(client);
    const limit = slidingWindow({ periodMs: 60_000, requestsPerPeriod: 10 });
    const now = Date.now();
    const decisions = await Promise.all(
      Array.from({ length: 17 }, () => limit.check(store, "person", now)),
    );
    // The first goes at once; the sixteen behind it go together.
    expect(seen.transactions).toBe(2);
    expect(decisions.map(({ allowed }) => allowed)).toEqual([
      ...Array(10).fill(true),
      ...Array(7).fill(false),
    ]);
    expect(decisions.slice(0, 10).map(({ remaining }) => remaining)).toEqual([
      9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
    ]);
    expect((await limit.check(store, "person", now)).allowed).toBeFalse();
  });

  test("weighted and refused checks keep their own answers", async () => {
    const { client } = fakeDatabase(1);
    const store = sqlStore(client);
    const limit = gcra({ burst: 4, periodMs: 60_000, requestsPerPeriod: 1 });
    const now = Date.now();
    const decisions = await Promise.all(
      [2, 4, 3, 1].map((cost) => limit.check(store, "weighted", now, cost)),
    );
    expect(decisions.map(({ allowed }) => allowed)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  test("one check that throws fails alone", async () => {
    const { client } = fakeDatabase(1);
    const store = sqlStore(client);
    const add = (previous: number | null) => (previous ?? 0) + 1;
    const results = await Promise.allSettled([
      store.update("key", 1_000, add),
      store.update<number>("key", 1_000, () => {
        throw new Error("bad check");
      }),
      store.update("key", 0, add),
      store.update("key", 1_000, add),
    ]);
    expect(results.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
      "fulfilled",
    ]);
    expect(await store.update("key", 1_000, add)).toBe(3);
  });

  test("a failed transaction fails its checks, and the next ones work", async () => {
    const { client, seen } = fakeDatabase(1);
    const store = sqlStore(client);
    const add = (previous: number | null) => (previous ?? 0) + 1;
    seen.fail = true;
    const failed = await Promise.allSettled([
      store.update("key", 1_000, add),
      store.update("key", 1_000, add),
    ]);
    expect(failed.every(({ status }) => status === "rejected")).toBeTrue();
    seen.fail = false;
    expect(await store.update("key", 1_000, add)).toBe(1);
  });

  test("different keys never wait for each other's batch", async () => {
    const { client, seen } = fakeDatabase(1);
    const store = sqlStore(client);
    await Promise.all(
      ["a", "b", "c"].map((key) => store.update(key, 1_000, () => key)),
    );
    expect(seen.transactions).toBe(3);
  });

  test("a check that fails while old counters move over loses none of them", async () => {
    const { client } = fakeDatabase(1);
    const store = sqlStore(client);
    const legacy = { keys: [], load: () => 40 };
    const add = (previous: number | null) => (previous ?? 0) + 1;
    const results = await Promise.allSettled([
      store.update<number>(
        "moved",
        1_000,
        () => {
          throw new Error("bad check");
        },
        legacy,
      ),
      store.update("moved", 1_000, add, legacy),
      store.update("moved", 1_000, add, legacy),
    ]);
    expect(results[0]?.status).toBe("rejected");
    expect(results.slice(1)).toEqual([
      { status: "fulfilled", value: 41 },
      { status: "fulfilled", value: 42 },
    ]);
  });
});
