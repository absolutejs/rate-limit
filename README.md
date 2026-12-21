# @absolutejs/rate-limit

First-class, from-scratch, 2026 rate limit for Bun + Elysia. **GCRA by default**
(the algorithm Stripe uses — exact, O(1) memory per key, no boundary effects),
**IETF draft-09 `RateLimit-*` headers**, **IPv6 /64 grouping**,
**`X-Forwarded-For` trust modes**, **BigInt nanosecond TAT** (no float drift),
pluggable store (LRU in-memory bundled).

```ts
import { Elysia } from 'elysia';
import { rateLimit, gcra } from '@absolutejs/rate-limit';

new Elysia()
  .use(rateLimit({
    algorithm: gcra({ requestsPerPeriod: 100, periodMs: 60_000, burst: 20 }),
    key: 'ip',
    trustedProxyCidrs: ["10.50.0.0/24"], // replace with your proxy network\n    trustedProxies: 1, // single CDN/LB hop trusted
  }))
  .get('/', () => 'ok')
  .listen(3000);
```

## Why not just use the existing libraries

The leader in the Elysia ecosystem is rayriffy/elysia-rate-limit. It uses a
token bucket over a `Map` with a `setInterval` cleanup. That's fine, but every
choice in it is from 2020. The 2026 from-scratch answers:

| Concern | What others do | What we do |
|---|---|---|
| **Algorithm** | Token bucket (allows brief bursts at refill boundaries) | **GCRA** by default. Exact, no boundary effect, one BigInt of state per key. Token bucket and sliding window also bundled when you want them. |
| **Time precision** | `Date.now()` ms (float drift over long-lived keys) | **BigInt nanoseconds** for GCRA TAT. Drift-free over any horizon. |
| **IPv6** | Per-/128 (one cap per device — a `/64` user with N devices gets N× their cap) | **Per-/64 group** by default (RIR allocation = one user). Configurable. |
| **Proxy trust** | Trust `X-Forwarded-For` blindly OR ignore it | `trustedProxies: N` — require trustedProxyCidrs for every trusted hop. Off by default (`N=0`). |
| **Headers** | `X-RateLimit-*` (legacy GitHub-style) | **IETF draft-09 `RateLimit-*` + `RateLimit-Policy`** by default. Legacy + `both` modes also available. |
| **Store cleanup** | `setInterval` sweeper (timer per process; lock contention on iteration) | **Lazy TTL** at lookup time. No background timer. |
| **Hot path** | Async even on memory store | **Sync when the store is sync**, async only when it has to be. |
| **CDN headers** | XFF only | XFF + `cf-connecting-ip` + `fly-client-ip` + `true-client-ip` + `x-real-ip`. |

## Surface

### Elysia plugin (`@absolutejs/rate-limit`)

```ts
rateLimit({
  algorithm: gcra({ requestsPerPeriod: 100, periodMs: 60_000, burst: 20 }),
  store: memoryStore({ maxKeys: 100_000 }),

  // key — defaults to 'ip' (uses extractIp).
  key: 'ip',                                                   // built-in
  // key: (ctx) => verifiedAccountId(ctx.request),
  // key: (ctx) => ctx.request.headers.get('x-user') ?? null,    // custom

  trustedProxyCidrs: ["10.50.0.0/24"], // replace with your proxy network\n    trustedProxies: 1,         // honor only the last hop of XFF (typical: 1)
  ipv6Prefix: 64,            // group IPv6 by /64

  skip: (ctx) => ctx.request.headers.get('authorization') === ADMIN_TOKEN,

  headers: 'standard',       // 'standard' | 'legacy' | 'both' | false

  onLimit: (ctx, info) => new Response(JSON.stringify({
    ok: false,
    retryAfterSec: info.decision.retryAfterSec,
  }), { status: 429, headers: { 'Content-Type': 'application/json' } }),
})
```

### Algorithms (`@absolutejs/rate-limit/core`)

```ts
import { gcra, tokenBucket, slidingWindow, memoryStore } from '@absolutejs/rate-limit/core';

const limiter = gcra({ requestsPerPeriod: 100, periodMs: 60_000, burst: 20 });
const store = memoryStore();
const decision = limiter.check(store, 'user-42', Date.now());
// → { allowed, limit, remaining, retryAfterSec, resetSec, policy }
```

Use the core directly for non-HTTP rate-limiting — WebSocket-message rate
limiting, queue-consumer throttling, AI-call quotas.

### Store interface

```ts
type Store = {
  update<T>(key: string, ttlMs: number, fn: (prev: T | null) => T): T | Promise<T>;
  delete?(key: string): void | Promise<void>;
  clear?(): void | Promise<void>;
};
```

Implement `update` atomically (read-modify-write); the rest is optional. For
Bun in-process use `memoryStore()`. Multi-replica Bun services backed by
PostgreSQL can use the bundled durable adapter:

```ts
import { SQL } from 'bun';
import { postgresStore } from '@absolutejs/rate-limit/postgres';

const store = postgresStore({
  sql: new SQL(process.env.DATABASE_URL),
  table: 'absolute_rate_limit_entries',
});
```

The application owns the table migration. It requires `key text PRIMARY KEY`,
`value jsonb NOT NULL`, `expires_at timestamp NOT NULL`, and
`updated_at timestamp NOT NULL`. Per-key PostgreSQL transaction advisory locks
linearize updates across replicas, including the first update before a row
exists. Expired rows are replaced lazily on their next update;
`activeEntries()` reports current cardinality and `pruneExpired()` provides a
bounded operator cleanup primitive for abandoned keys.

## Algorithm picker

- **GCRA** — pick this unless you have a reason not to. Exact, O(1) memory,
  no boundary effects, BigInt math = no drift. Burst is configurable; set
  `burst: 0` for strict pacing.
- **Token bucket** — pick this when you specifically WANT the "fill the
  bucket and let the user fire it all at once" behavior. Cleaner mental
  model for end-users.
- **Sliding window** — pick this when the customer-facing story is "you
  have N requests in the last M seconds." It's an approximation that can
  under-count by ~1 slot at heavy clustering, but it's the most intuitive
  to explain on a status page.

## Health checks

`@absolutejs/rate-limit/health` gives `@absolutejs/health` this package's own
checks, described so a status page can import them from `/readyz/describe`.
Nothing to wire: every limiter and store records as it runs, per process.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createRateLimitHealthChecks } from "@absolutejs/rate-limit/health";

const checker = createHealthChecker({
  checks: createRateLimitHealthChecks(),
});
```

Quiet is never broken, and neither is a 429: refusing a client that is over its
own limit is the limiter working.

| Check                 | Audience | Impact         | Fails when                                                                                                                             |
| --------------------- | -------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `rate_limit_store`    | public   | major outage   | the store fails 3 times in a row, which fails every limited request. Typical answers over 500 ms warn                                  |
| `rate_limit_keys`     | team     | partial outage | clients are refused on one shared limit because the proxy's own address is counted (`trustedProxies` is wrong). Sharing it already warns |
| `rate_limit_hooks`    | team     | degraded       | `key`, `cost`, `skip`, `onLimit` or `onAllow` throws 3 times in a row                                                                  |
| `rate_limit_capacity` | team     | degraded       | never fails; warns when `memoryStore` is full and drops limits still in use                                                            |

Messages never contain a key: keys can identify clients.
`postgresStore` leaves expired rows until you call `pruneExpired`; that isn't
checked, because it would mean a query on every probe.

Options: `windowMs` (5 min), `failAfter` (3), `slowMs` (500), `graceMs` (for 2
min after start a failing check passes with `observed.wouldBe`), `exclude`, and
`describe` to change any check's title, impact, audience, group or summary.

## License

BSL 1.1 with a named carveout for the hosted rate-limit / WAF / API gateway throttling category (Cloudflare WAF + Rate Limiting, AWS WAF + API Gateway throttling, Kong, Tyk, Imperva, Akamai, GCP Cloud Armor, Azure Front Door rate-limiting, Upstash Ratelimit, Stripe's API gateway throttling). See [LICENSE](./LICENSE). Change Date: 4 years from first release; Change License: Apache 2.0.

`sqlStore(client, table?)` from `@absolutejs/rate-limit/postgres` supports host-managed PostgreSQL transactions without requiring Bun SQL. Supply `query(text, params) -> { rows }` and `transaction(callback)`. Its journaled host-owned table has `key text primary key`, `value jsonb`, `expires_at timestamptz`, and `updated_at timestamptz`. Updates and deletes share a PostgreSQL advisory lock. Existing `postgresStore({ sql })` remains available.

## Migration to 0.10

- Replace the removed authorization header key with a synchronous resolver
  returning a verified, non-secret account ID. Derive it from trusted host
  context before the request hook runs. Keep namespaces distinct. Never use
  a token as a key. Spans omit identifiers. Review historical rows and traces.
- Configure trustedProxyCidrs for every trusted hop. Count from the connected
  peer and stop at the first untrusted address. A single clientIpHeader needs
  one trusted proxy that overwrites it. Invalid policy fails at startup.
- A weighted request must fit entirely. GCRA capacity is burst plus one.
  Adjust burst or reduce the maximum cost. Zero remains free. Use finite
  positive integer windows and capacities. Store and key failures return
  a generic 503. The memory store still evicts least recently used keys at
  maxKeys. Live eviction resets those allowances. Monitor capacity in Health.
- Combined admission stages synchronous, pure, single-update components
  and commits them together under a single versioned key. Async stores
  remain supported. Keep the component order, settings and namespace stable.
  Use a fresh namespace for changed policies. Reserve @absolutejs/combined/
  for internal keys. Use a flat list for migration.
- For PostgreSQL, back up the table and stop **all** 0.9 writers before
  admitting 0.10 traffic. No window drain is needed. Both postgresStore and
  sqlStore use the group lock and component locks on first access, import
  active indexed rows and their remaining lifetimes and delete legacy rows
  in the same transaction. A failed update rolls back migration. Reset removes
  legacy and grouped state. Old writers cannot understand new counters.
  For rollback stop traffic and reconcile the backup before resuming.
  Only unchanged keys can migrate. Explicitly map changes to identity or
  nested policies first. Custom PostgreSQL wrappers must forward the optional
  legacy argument on update and delete. Other custom stores must migrate
  existing component keys themselves.

### Fixed windows

Use `fixedWindow({ requestsPerPeriod: 100, periodMs: 60000 })` from
`@absolutejs/rate-limit/core` for the same counting policy as AbsoluteJS.
The first charged request starts a window. Denials leave the reset time unchanged.
Adjacent windows can allow two bursts close together. Use a distinct store namespace
when changing algorithms. Call `validateProxy(options)` at startup before using
`extractIp` in a custom integration.
