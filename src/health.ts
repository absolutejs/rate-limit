/**
 * `@absolutejs/rate-limit/health` — the rate limiter's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createRateLimitHealthChecks() });
 *
 * Nothing to wire: every limiter and store records as it runs. Quiet is never
 * broken, and refusing a request is the limiter working: a 429 counts against
 * it only when clients that should have their own limit share one.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  rateLimitHealthEvents,
  type RateLimitHealthEvent,
  type RateLimitHealthSeries,
} from "./healthLog";

export {
  clearRateLimitHealthLog,
  type RateLimitHealthEvent,
} from "./healthLog";

export type RateLimitHealthCheckName =
  | "rate_limit_store"
  | "rate_limit_keys"
  | "rate_limit_hooks"
  | "rate_limit_capacity";

export type RateLimitHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** A store whose typical answer takes this long warns: every limited request
   *  waits for it. Default 500 ms. */
  slowMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly RateLimitHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<RateLimitHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/rate-limit";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_SLOW_MS = 500;
/* Fewer answers than this don't say what is typical. */
const SLOW_SAMPLES = 5;

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly RateLimitHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

/** The operation or hook with the longest run of failures, each by itself. */
const worstKey = (events: readonly RateLimitHealthEvent[]) =>
  [...new Set(events.map((event) => event.key))]
    .map((key) => ({
      key,
      row: failuresInRow(events.filter((event) => event.key === key)),
    }))
    .toSorted((left, right) => right.row.length - left.row.length)[0];

const median = (values: readonly number[]) =>
  values.toSorted((left, right) => left - right)[
    Math.floor(values.length / 2)
  ] ?? 0;

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

export const createRateLimitHealthChecks = (
  options: RateLimitHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const slowMs = options.slowMs ?? DEFAULT_SLOW_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const minutes = `${windowMs / MINUTE} min`;
  const inWindow = (series: RateLimitHealthSeries) =>
    rateLimitHealthEvents(series).filter(
      (event) => event.at >= now() - windowMs,
    );

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: RateLimitHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  add(
    "rate_limit_store",
    {
      audience: "public",
      impact: "major_outage",
      summary:
        "Requests fail with an error before the app sees them, because the place their limits are counted doesn't answer.",
      title: "Request limits",
    },
    () => {
      const events = inWindow("store");
      const failures = events.filter((event) => !event.ok).length;
      const worst = worstKey(events);
      const inRow = worst?.row.length ?? 0;
      const times = events.flatMap((event) => event.ms ?? []);
      const typicalMs = Math.round(median(times));
      const observed = {
        failures,
        failuresInRow: inRow,
        successes: events.length - failures,
        typicalMs,
        windowMs,
      };
      const reason = worst?.row.every((event) => event.kind === "unreachable")
        ? ": it can't be reached"
        : "";
      if (inRow >= failAfter)
        return verdict(
          "fail",
          `The limit store failed ${plural(inRow, "time")} in a row${reason}`,
          observed,
        );
      if (failures > 0)
        return verdict(
          "warn",
          `The limit store failed ${plural(failures, "time")} in the last ${minutes}`,
          observed,
        );
      if (times.length >= SLOW_SAMPLES && typicalMs >= slowMs)
        return verdict(
          "warn",
          `The limit store typically takes ${typicalMs} ms, and every limited request waits for it`,
          observed,
        );

      return verdict("pass", "Limits are being counted", observed);
    },
  );

  add(
    "rate_limit_keys",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "Clients that should each have their own limit share one, so one person's traffic gets everyone refused. Usually a proxy that isn't in trustedProxies.",
      title: "Per-client limits",
    },
    () => {
      const events = inWindow("keys");
      const count = (key: string, kind?: string) =>
        events.filter(
          (event) => event.key === key && (!kind || event.kind === kind),
        ).length;
      const refusedBehindProxy = count("proxy", "refused");
      const refusedUnnamed =
        count("anonymous", "refused") + count("unknown", "refused");
      const observed = {
        behindProxy: count("proxy") > 0,
        refusedBehindProxySeconds: refusedBehindProxy,
        refusedUnidentifiedSeconds: refusedUnnamed,
        windowMs,
      };
      if (refusedBehindProxy >= failAfter)
        return verdict(
          "fail",
          "Clients are being refused on a limit they all share: they arrive through a proxy whose own address is being counted. Set trustedProxies and trustedProxyCidrs (and clientIpHeader behind a CDN)",
          observed,
        );
      if (observed.behindProxy)
        return verdict(
          "warn",
          "Every client behind the proxy shares one limit, because the proxy's own address is being counted. Set trustedProxies and trustedProxyCidrs",
          observed,
        );
      if (refusedUnnamed >= failAfter)
        return verdict(
          "warn",
          "Requests that can't be told apart (signed out, or with no address or key) are being refused on one shared limit",
          observed,
        );

      return verdict("pass", "Clients have their own limits", observed);
    },
  );

  add(
    "rate_limit_hooks",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "A function the app gave the limiter keeps throwing. `key`, `cost`, `skip` and `onLimit` fail the request; `onAllow` loses whatever it records.",
      title: "Limiter hooks",
    },
    () => {
      const events = inWindow("hooks");
      const failures = events.filter((event) => !event.ok).length;
      const worst = worstKey(events);
      const inRow = worst?.row.length ?? 0;
      const observed = { failures, failuresInRow: inRow, windowMs };
      if (failures === 0)
        return verdict("pass", "The app's hooks run", observed);

      return inRow >= failAfter
        ? verdict(
            "fail",
            `\`${worst?.key}\` threw ${plural(inRow, "time")} in a row`,
            observed,
          )
        : verdict(
            "warn",
            `The app's hooks threw ${plural(failures, "time")} in the last ${minutes}`,
            observed,
          );
    },
  );

  add(
    "rate_limit_capacity",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "The in-memory store is dropping limits still in use to make room, so some clients start over early. Raise maxKeys, or use a shared store.",
      title: "Limiter capacity",
    },
    () => {
      const seconds = inWindow("capacity").length;
      const observed = { secondsWithDrops: seconds, windowMs };

      return seconds === 0
        ? verdict("pass", "Every limit in use is kept", observed)
        : verdict(
            "warn",
            `The in-memory store is full and dropped limits still in use, in the last ${minutes}`,
            observed,
          );
    },
  );

  return checks;
};
