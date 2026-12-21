import { watchRateLimitStore } from "./healthLog";
import type { Store, LegacyGroup } from "./types";
export type RateLimitSql = {
  query: (
    text: string,
    params: readonly unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;
};
export type RateLimitSqlClient = RateLimitSql & {
  transaction: <T>(run: (sql: RateLimitSql) => Promise<T>) => Promise<T>;
};
/** Called under the group lock. No old writer may be admitted after cutover. */
export async function takeLegacyGroup(
  sql: RateLimitSql,
  table: string,
  legacy: LegacyGroup,
) {
  const rows = [];
  for (const key of legacy.keys) {
    await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      key,
    ]);
    const {
      rows: [row],
    } = await sql.query(
      `DELETE FROM ${table} WHERE key=$1 RETURNING value, ceil(extract(epoch FROM (expires_at-clock_timestamp()))*1000) as ttl`,
      [key],
    );
    rows.push(
      row && Number(row.ttl) > 0
        ? {
            value:
              typeof row.value === "string" ? JSON.parse(row.value) : row.value,
            ttl: Number(row.ttl),
          }
        : null,
    );
  }
  return legacy.load(rows);
}

/** PostgreSQL storage independent of a particular driver. The host owns the
 * journaled schema: key text PK, value jsonb, expires_at/updated_at timestamptz. */
export const sqlStore = (
  client: RateLimitSqlClient,
  table = "absolute_rate_limit_entries",
): Store => {
  if (!/^[a-z_][a-z0-9_]*$/u.test(table))
    throw new Error("Invalid rate-limit table");
  return watchRateLimitStore({
    update: async <T>(
      key: string,
      ttlMs: number,
      update: (previous: T | null) => T,
      legacy?: LegacyGroup,
    ): Promise<T> =>
      client.transaction(async (sql) => {
        if (!Number.isSafeInteger(ttlMs) || ttlMs < 1)
          throw new Error("Positive integer TTL required");
        await sql.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [key],
        );
        const result = await sql.query(
          `SELECT value FROM ${table} WHERE key=$1 AND expires_at>clock_timestamp()`,
          [key],
        );
        const raw = result.rows[0]?.value;
        const previous =
          raw === undefined
            ? null
            : typeof raw === "string"
              ? JSON.parse(raw)
              : raw;
        const value = update(
          (previous === null && legacy
            ? await takeLegacyGroup(sql, table, legacy)
            : previous) as T | null,
        );
        await sql.query(
          `INSERT INTO ${table} (key,value,expires_at,updated_at) VALUES ($1,$2::jsonb,clock_timestamp()+$3*INTERVAL '1 millisecond',clock_timestamp()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,expires_at=EXCLUDED.expires_at,updated_at=EXCLUDED.updated_at`,
          [key, JSON.stringify(value), ttlMs],
        );
        return value;
      }),
    delete: async (key, legacy) => {
      await client.transaction(async (sql) => {
        await sql.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [key],
        );
        if (legacy) await takeLegacyGroup(sql, table, legacy);
        await sql.query(`DELETE FROM ${table} WHERE key=$1`, [key]);
      });
    },
  });
};
