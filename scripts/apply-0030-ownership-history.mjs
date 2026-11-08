// Apply migration 0030 (auction ownership history) idempotently:
//   1. adds auction_ownership.acquired_via (default 'auction') if missing;
//   2. rebuilds auction_ownership_active_unique as a partial index that ignores history rows
//      (status 'released' / 'transferred'), if it isn't partial already.
//
// Before touching the index it checks that no player has two live owners in a league — the new
// index would refuse to build — and lists any it finds instead of changing anything. It also reports
// completed trades: rows moved by a trade before this migration read acquired_via 'auction' and are
// not back-filled, so those buyers' ledgers still show the old "Purchased" line.
//
// Row counts of leagues, teams and auction_ownership are checked unchanged. Safe to re-run, and
// against test, dev and jpl-india in turn.
//
// Run with:
//   npx dotenv -e .env.local -- node scripts/apply-0030-ownership-history.mjs

import { createClient } from "@libsql/client";

const url = process.env.DATABASE_URL ?? process.env.TURSO_CONNECTION_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url) {
  console.error("Missing DATABASE_URL / TURSO_CONNECTION_URL");
  process.exit(1);
}

// Never production. Mirrors src/lib/db/target-guard.ts (plain node can't import TypeScript).
const ALLOWED_TURSO_DB = "jpl-india";
if (!url.startsWith("file:")) {
  let host = "";
  try { host = new URL(url.replace(/^libsql:/, "https:")).hostname; } catch {}
  if (!host.startsWith(ALLOWED_TURSO_DB + "-")) {
    console.error("Refusing to run against \"" + (host || "unparseable URL") + "\": only the " + ALLOWED_TURSO_DB + " Turso database or a local file: database.");
    process.exit(1);
  }
}

const client = createClient({ url, authToken });
const counts = async () => ({
  leagues: Number((await client.execute("SELECT count(*) AS n FROM leagues")).rows[0].n),
  teams: Number((await client.execute("SELECT count(*) AS n FROM teams")).rows[0].n),
  ownership: Number((await client.execute("SELECT count(*) AS n FROM auction_ownership")).rows[0].n),
});

const before = await counts();

// 1. acquired_via
const columns = (await client.execute("PRAGMA table_info(auction_ownership)")).rows.map((r) => r.name);
if (columns.includes("acquired_via")) {
  console.log("[skip] column auction_ownership.acquired_via");
} else {
  await client.execute("ALTER TABLE `auction_ownership` ADD `acquired_via` text DEFAULT 'auction' NOT NULL");
  console.log("[apply] column auction_ownership.acquired_via");
}

// 2. partial unique index
const indexSql = (
  await client.execute({
    sql: "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    args: ["auction_ownership_active_unique"],
  })
).rows[0]?.sql;
if (typeof indexSql === "string" && /WHERE\s+status\s+NOT\s+IN/i.test(indexSql)) {
  console.log("[skip] index auction_ownership_active_unique (already partial)");
} else {
  const dupes = (
    await client.execute(
      "SELECT league_id, fpl_element_id, count(*) AS n FROM auction_ownership " +
        "WHERE status NOT IN ('released', 'transferred') GROUP BY league_id, fpl_element_id HAVING count(*) > 1"
    )
  ).rows;
  if (dupes.length > 0) {
    console.error("Players with more than one live owner — fix these first, nothing was changed to the index:");
    for (const d of dupes) console.error(`  league ${d.league_id} element ${d.fpl_element_id}: ${d.n} live rows`);
    process.exit(1);
  }
  await client.batch(
    [
      "DROP INDEX IF EXISTS `auction_ownership_active_unique`",
      "CREATE UNIQUE INDEX `auction_ownership_active_unique` ON `auction_ownership` (`league_id`,`fpl_element_id`) WHERE status NOT IN ('released', 'transferred')",
    ],
    "write"
  );
  console.log("[apply] index auction_ownership_active_unique (now ignores released / transferred rows)");
}

const trades = Number(
  (await client.execute("SELECT count(*) AS n FROM trade_proposals WHERE status = 'completed'")).rows[0].n
);
if (trades > 0) {
  console.log(
    `[note] ${trades} completed trade(s) predate this migration: their moved rows read acquired_via 'auction' (not back-filled).`
  );
}

const after = await counts();
if (JSON.stringify(before) !== JSON.stringify(after)) {
  console.error("Row counts changed:", before, after);
  process.exit(1);
}
console.log(`Row counts unchanged on leagues, teams, auction_ownership (${after.leagues}, ${after.teams}, ${after.ownership}).`);
client.close();
