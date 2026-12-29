// Source diagnostics only. Do not evaluate callbacks or disclose keys.
const root = "@absolutejs/rate-limit";
const algorithms = [
  "gcra",
  "tokenBucket",
  "fixedWindow",
  "slidingWindow",
  "combined",
];
const targets = [
  { from: root + "/postgres", name: "sqlStore", methods: ["update", "delete"] },
  ...[root, root + "/core"].flatMap((from) => [
    ...algorithms.map((name) => ({
      name,
      from,
      methods: ["check", "peek", "reset"],
    })),
    {
      from,
      name: "memoryStore",
      methods: ["metrics", "update", "delete", "clear"],
    },
    { from, name: "validateProxy" },
  ]),
  ...[root, root + "/elysia"].map((from) => ({ from, name: "rateLimit" })),
  {
    from: root + "/postgres",
    name: "postgresStore",
    methods: ["activeEntries", "pruneExpired", "update", "delete"],
  },
  { from: root + "/health", name: "createRateLimitHealthChecks" },
];
function inspectRateLimit(r, { absent, unknown }) {
  const { call: c, get, errors, warnings, pending } = r;
  const text = (v) => typeof v === "string" && !!v.trim();
  const cost = (v) =>
    Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
  const time = (v) => Number.isSafeInteger(v) && v >= 0;
  function check(v, k, test = text, optional = false) {
    if (optional && v === absent) return;
    if (v === unknown) pending.add(k);
    else if (!test(v)) errors.add("Check " + k);
  }
  function list(k) {
    const items = c.members(k, "list");
    if (!items) {
      if (get(k) === unknown && !r.structured(k)) pending.add(k);
      else errors.add("Supply a list for " + k);
    }
    return items;
  }
  function proxy() {
    for (const k of ["trustedProxies", "ipv6Prefix"]) {
      r.limit(k, 0);
      r.range(k, 128, 0);
    }
    const trust = get("trustedProxies");
    if (
      get("trustedProxyCidrs") !== absent ||
      (typeof trust === "number" && trust > 0)
    ) {
      const entries = list("trustedProxyCidrs");
      if (entries?.length === 0)
        errors.add("Supply trustedProxyCidrs for trusted proxies");
      for (const row of entries ?? [])
        check(row.literal("$self"), "trustedProxyCidrs", (cidr) => {
          if (!text(cidr)) return false;
          const [address, bits, ...extra] = cidr.split("/");
          if (extra.length || !address || address.includes("%")) return false;
          const ipv6 = address.includes(":");
          if (
            bits !== undefined &&
            (!/^[1-9]\d{0,2}$/.test(bits) || Number(bits) > (ipv6 ? 128 : 32))
          )
            return false;
          if (!ipv6)
            return (
              address.split(".").length === 4 &&
              address
                .split(".")
                .every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) < 256)
            );
          if (!/^[a-f0-9:.]+$/i.test(address)) return false;
          try {
            return !!new URL("http://[" + address + "]").hostname;
          } catch {
            return false;
          }
        });
    }
    if (get("clientIpHeader") !== absent) {
      check(trust, "trustedProxies for clientIpHeader", (v) => v === 1);
      check(
        get("clientIpHeader"),
        "clientIpHeader",
        (v) =>
          text(v) &&
          /^[a-z0-9-]+$/i.test(v) &&
          !/^(authorization|proxy-authorization|cookie|x-forwarded-for)$/i.test(
            v,
          ),
      );
    }
  }
  const m = c.method;
  if (m) {
    const arg = (i) => c.argumentLiteral(i);
    if (m === "pruneExpired")
      check(
        arg(0),
        "pruneExpired limit",
        (v) => time(v) && v >= 1 && v <= 100000,
        true,
      );
    if (m === "delete" || m === "update") check(arg(0), "store key");
    if (m === "update") {
      check(
        arg(1),
        "ttlMs",
        (v) => time(v) && (c.name === "memoryStore" || v > 0),
      );
      check(c.argumentCallback(2), "update callback", (v) => v === true);
    }
    if (m === "clear" && r.prod)
      warnings.add("Confirm clearing all rate limit state");
    if (algorithms.includes(c.name)) {
      const store = c.argumentAdapters(0, false)[0];
      if (
        ![root, root + "/core", root + "/postgres"].includes(store?.from) ||
        !["memoryStore", "postgresStore", "sqlStore"].includes(store?.name)
      )
        check(arg(0), "store", () => false);
      check(arg(1), "key");
      if (m !== "reset") check(arg(2), "clock", time);
      if (m === "check") check(arg(3), "cost", cost, true);
    }
    return;
  }
  switch (c.name) {
    case "rateLimit": {
      const algorithm = c.factory("algorithm");
      if (
        ![root, root + "/core"].includes(algorithm?.from) ||
        !algorithms.includes(algorithm?.name)
      )
        r.methods("algorithm", "check");
      const store = c.factory("store");
      if (
        get("store") !== absent &&
        (![root, root + "/core", root + "/postgres"].includes(store?.from) ||
          !["postgresStore", "memoryStore", "sqlStore"].includes(store?.name))
      )
        r.methods("store", "update");
      r.optionalText("namespace");
      if (
        typeof get("namespace") === "string" &&
        get("namespace").startsWith("@absolutejs/combined/")
      )
        errors.add("Choose a non-reserved namespace");
      for (const key of ["skip", "onLimit", "onAllow", "clock"])
        r.callback(key, true);
      if (get("key") !== "ip") r.callback("key", true);
      if (c.callback("cost") !== true) check(get("cost"), "cost", cost, true);
      check(
        get("headers"),
        "headers",
        (v) => [false, "standard", "legacy", "both"].includes(v),
        true,
      );
      proxy();
      break;
    }
    case "validateProxy":
      proxy();
      break;
    case "memoryStore":
      r.limit("maxKeys");
      r.limit("defaultTtlMs");
      r.callback("clock", true);
      break;
    case "sqlStore":
      r.callback("query");
      r.callback("transaction");
      check(
        c.argumentLiteral(1),
        "table",
        (v) => text(v) && /^[a-z_][a-z0-9_]*$/.test(v),
        true,
      );
      break;
    case "postgresStore":
      r.methods("sql", "unsafe", "begin");
      check(
        get("table"),
        "table",
        (v) => text(v) && /^[a-z_][a-z0-9_]*$/.test(v),
        true,
      );
      break;
    case "createRateLimitHealthChecks": {
      r.optionalText("group");
      r.callback("now", true);
      for (const k of ["windowMs", "failAfter", "slowMs"]) r.limit(k);
      r.limit("graceMs", 0);
      if (get("exclude") !== absent)
        for (const row of list("exclude") ?? [])
          check(row.literal("$self"), "exclude", (v) =>
            [
              "rate_limit_store",
              "rate_limit_keys",
              "rate_limit_hooks",
              "rate_limit_capacity",
            ].includes(v),
          );
      break;
    }
    case "combined": {
      const entries = list("algorithms");
      if (entries?.length === 0) errors.add("Supply at least one algorithm");
      for (const item of entries ?? []) {
        const v = item.literal("$self");
        if (v !== unknown) errors.add("Supply algorithm objects");
        else if (
          ![root, root + "/core"].some((from) =>
            algorithms.some(
              (name) => item.factoryArgument(from, name, 0) !== undefined,
            ),
          )
        )
          pending.add("algorithm components");
      }
      break;
    }
    case "tokenBucket":
      r.required("capacity");
      r.limit("capacity");
      check(
        get("refillPerSecond"),
        "refillPerSecond",
        (v) => Number.isFinite(v) && v >= 0,
      );
      break;
    default:
      for (const k of ["requestsPerPeriod", "periodMs"]) {
        r.required(k);
        r.limit(k);
      }
      if (c.name === "gcra") {
        r.limit("burst", 0);
        if (get("burst") === Number.MAX_SAFE_INTEGER)
          errors.add("Reduce burst to leave room for one request");
        if (
          time(get("requestsPerPeriod")) &&
          time(get("periodMs")) &&
          get("requestsPerPeriod") > get("periodMs") * 1000000
        )
          errors.add("Use a GCRA interval of at least one nanosecond");
      }
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "rate-limit diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectRateLimit);
  },
};
