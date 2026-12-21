import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import type { SQL } from "bun";
import {
  memoryStore,
  rateLimit,
  tokenBucket,
  type RateLimitOptions,
  type Store,
} from "../src";
import {
  clearRateLimitHealthLog,
  createRateLimitHealthChecks,
} from "../src/health";
import {
  noteRateLimit,
  rateLimitHealthEvents,
  recordRateLimitFailure,
  recordRateLimitSuccess,
} from "../src/healthLog";
import { postgresStore } from "../src/postgres";

const MINUTE = 60_000;
let offset = 0;
const now = () => Date.now() + offset;

const checker = (
  options: Parameters<typeof createRateLimitHealthChecks>[0] = {},
) => {
  const checks = createRateLimitHealthChecks({ graceMs: 0, now, ...options });

  return async (name: string) => {
    const check = checks.find((entry) => entry.name === name);
    if (!check) throw new Error(`no check ${name}`);

    return check.check();
  };
};

const unreachable = () => {
  throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), {
    code: "ECONNREFUSED",
  });
};

const running: { stop: () => unknown }[] = [];

/** A listening app behind the limiter, seeing calls come from `connectionIp`. */
const app = (
  options: Partial<RateLimitOptions> = {},
  connectionIp = "203.0.113.9",
) => {
  const server = new Elysia()
    .use(
      rateLimit({
        algorithm: tokenBucket({ capacity: 1_000, refillPerSecond: 1 }),
        ...options,
      }),
    )
    .get("/", () => "ok")
    .listen({ hostname: "127.0.0.1", port: 0 });
  running.push(server);
  const listening = server.server;
  if (!listening) throw new Error("the test server did not start");
  Object.defineProperty(listening, "requestIP", {
    value: () => ({ address: connectionIp, family: "IPv4", port: 1 }),
  });

  return (headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${listening.port}/`, { headers });
};

const times = async (count: number, run: () => unknown) => {
  for (let index = 0; index < count; index += 1) await run();
};

const quiet = spyOn(console, "error").mockImplementation(() => undefined);

afterEach(() => {
  for (const server of running.splice(0)) server.stop();
  clearRateLimitHealthLog();
  quiet.mockClear();
  offset = 0;
});

describe("createRateLimitHealthChecks", () => {
  test("four described checks; public ones carry the group, overrides apply", () => {
    const checks = createRateLimitHealthChecks({
      describe: { rate_limit_store: { title: "API limits" } },
      group: "API",
    });
    expect(checks.map((check) => check.name)).toEqual([
      "rate_limit_store",
      "rate_limit_keys",
      "rate_limit_hooks",
      "rate_limit_capacity",
    ]);
    for (const { describe: description } of checks) {
      expect(description?.source).toBe("@absolutejs/rate-limit");
      expect(description?.group).toBe(
        description?.audience === "public" ? "API" : undefined,
      );
    }
    expect(checks[0]?.describe?.title).toBe("API limits");
    expect(
      createRateLimitHealthChecks({ exclude: ["rate_limit_hooks"] }),
    ).toHaveLength(3);
  });

  test("quiet is not broken, and neither is refusing people over their limit", async () => {
    const statuses = async () =>
      (
        await Promise.all(
          createRateLimitHealthChecks({ graceMs: 0, now }).map((check) =>
            check.check(),
          ),
        )
      ).map((result) => result.status);
    expect(await statuses()).toEqual(["pass", "pass", "pass", "pass"]);
    const send = app({
      algorithm: tokenBucket({ capacity: 1, refillPerSecond: 0 }),
    });
    await send();
    expect((await send()).status).toBe(429);
    expect(await statuses()).toEqual(["pass", "pass", "pass", "pass"]);
  });
});

describe("rate_limit_store", () => {
  test("a store that can't be reached: warns, fails three in a row, recovers", async () => {
    const check = checker();
    const inner = memoryStore();
    let down = true;
    const store: Store = {
      update: async (key, ttlMs, update) =>
        down ? unreachable() : inner.update(key, ttlMs, update),
    };
    const send = app({ store });
    expect((await send()).status).toBe(503);
    expect((await check("rate_limit_store")).status).toBe("warn");
    await times(2, () => send());
    const failed = await check("rate_limit_store");
    expect(failed.status).toBe("fail");
    expect(failed.message).toBe(
      "The limit store failed 3 times in a row: it can't be reached",
    );
    down = false;
    expect((await send()).status).toBe(200);
    expect((await check("rate_limit_store")).status).toBe("warn");
    offset = 6 * MINUTE;
    expect((await check("rate_limit_store")).status).toBe("pass");
  });

  test("the Postgres store records once, with or without the plugin", async () => {
    const store = postgresStore({
      sql: { begin: async () => unreachable() } as unknown as SQL,
    });
    await app({ store })();
    expect(rateLimitHealthEvents("store")).toHaveLength(1);
    await Promise.resolve(store.delete("key")).catch(() => undefined);
    expect(rateLimitHealthEvents("store").map((event) => event.key)).toEqual([
      "update",
      "delete",
    ]);
    expect(typeof store.pruneExpired).toBe("function");
  });

  test("a slow store warns", async () => {
    const check = checker();
    const base = Date.now() - 20_000;
    for (let index = 0; index < 5; index += 1)
      recordRateLimitSuccess("store", "update", 800, base + index * 2_000);
    const result = await check("rate_limit_store");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("800 ms");
  });

  test("scattered failures among quick successes are not in a row", async () => {
    const check = checker();
    const base = Date.now() - 1_000;
    for (let index = 0; index < 3; index += 1) {
      recordRateLimitSuccess("store", "update", 1, base + index * 10);
      recordRateLimitFailure(
        "store",
        "update",
        "unreachable",
        base + index * 10 + 5,
      );
    }
    const result = await check("rate_limit_store");
    expect(result.status).toBe("warn");
    expect(result.observed?.["failuresInRow"]).toBe(1);
  });

  test("startup grace passes and says what it would be", async () => {
    const check = checker({ graceMs: 2 * MINUTE });
    const send = app({ store: { update: unreachable } });
    await times(3, () => send());
    const early = await check("rate_limit_store");
    expect(early.status).toBe("pass");
    expect(early.observed?.["wouldBe"]).toBe("fail");
    offset = 3 * MINUTE;
    expect((await check("rate_limit_store")).status).toBe("fail");
  });
});

describe("rate_limit_keys", () => {
  const forwarded = { "x-forwarded-for": "198.51.100.7" };
  const strict = {
    algorithm: tokenBucket({ capacity: 1, refillPerSecond: 0 }),
  };

  test("clients sharing an untrusted proxy's address warn, and fail once refused", async () => {
    const check = checker();
    const send = app(strict, "10.50.0.5");
    await send(forwarded);
    expect((await check("rate_limit_keys")).status).toBe("warn");
    expect((await send(forwarded)).status).toBe(429);
    for (const seconds of [2, 4])
      noteRateLimit("keys", "proxy", "refused", Date.now() + seconds * 1_000);
    const result = await check("rate_limit_keys");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("trustedProxies");
  });

  test("a trusted proxy, a direct client and internal traffic are fine", async () => {
    const check = checker();
    await app(
      {
        ...strict,
        trustedProxyCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
        trustedProxies: 1,
      },
      "10.50.0.5",
    )(forwarded);
    // A direct client can claim anything in the header; its own address counts.
    await app(strict, "203.0.113.9")(forwarded);
    await app(strict, "10.0.0.7")({ "x-forwarded-for": "10.0.0.8" });
    await app(strict, "10.0.0.7")();
    expect(rateLimitHealthEvents("keys")).toEqual([]);
    expect((await check("rate_limit_keys")).status).toBe("pass");
  });

  test("counting one proxy too few is caught as well", async () => {
    const send = app(
      {
        ...strict,
        trustedProxyCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
        trustedProxies: 1,
      },
      "172.18.0.2",
    );
    await send({ "x-forwarded-for": "198.51.100.7, 10.50.0.5" });
    expect((await checker()("rate_limit_keys")).status).toBe("warn");
  });

  test("signed-out requests refused on their shared limit only warn", async () => {
    const check = checker();
    const send = app({ ...strict, key: () => "anonymous" });
    await send();
    expect((await check("rate_limit_keys")).status).toBe("pass");
    await send();
    for (const seconds of [2, 4])
      noteRateLimit(
        "keys",
        "anonymous",
        "refused",
        Date.now() + seconds * 1_000,
      );
    expect((await check("rate_limit_keys")).status).toBe("warn");
  });
});

describe("hooks and capacity", () => {
  test.each(["key", "cost", "skip", "onAllow"] as const)(
    "a `%s` that keeps throwing fails, named",
    async (hook) => {
      const check = checker();
      const send = app({ [hook]: unreachable });
      await send();
      expect((await check("rate_limit_hooks")).status).toBe("warn");
      await times(2, () => send());
      const result = await check("rate_limit_hooks");
      expect(result.status).toBe("fail");
      expect(result.message).toBe(`\`${hook}\` threw 3 times in a row`);
    },
  );

  test("an onAllow that rejects is reported though requests succeed", async () => {
    const send = app({ onAllow: async () => unreachable() });
    await times(3, async () => expect((await send()).status).toBe(200));
    expect((await checker()("rate_limit_hooks")).status).toBe("fail");
  });

  test("dropping live entries warns; replacing expired ones doesn't", () => {
    let clock = 1_000;
    const store = memoryStore({ clock: () => clock, maxKeys: 1 });
    store.update("a", 100, () => 1);
    clock += 200;
    store.update("b", 100, () => 1);
    expect(rateLimitHealthEvents("capacity")).toEqual([]);
    store.update("c", 100, () => 1);
    expect(rateLimitHealthEvents("capacity")).toHaveLength(1);
  });

  test("a full memory store warns and never fails", async () => {
    noteRateLimit("capacity", "memory", "evicted");
    expect((await checker()("rate_limit_capacity")).status).toBe("warn");
  });

  test("an in-memory limit stays synchronous", () => {
    const decision = tokenBucket({ capacity: 1, refillPerSecond: 1 }).check(
      memoryStore(),
      "key",
      0,
    );
    expect(decision).not.toBeInstanceOf(Promise);
  });
});
