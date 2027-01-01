// Apply migration 0033 (cricket RTM: Right to Match) idempotently: each column and the table are
// added only if they aren't there.
//
// Additive — existing sessions get no RTM (0 cards; the other settings at their defaults),
// existing lots were won by a bid and have no RTM phase; no row is otherwise touched, which the
// row counts at the end verify. Safe to re-run, and against test, dev and jpl-india in turn.
//
// Run with:
//   npx dotenv -e .env.local -- node scripts/apply-0033-cricket-rtm.mjs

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
const TABLES = ["cricket_auction_sessions", "cricket_auction_lots"];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, Number((await client.execute(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)])));
const hasColumn = async (table, column) => (await client.execute(`PRAGMA table_info(${table})`)).rows.some((c) => c.name === column);

const COLUMNS = [
  ["cricket_auction_sessions", "rtm_cards", "ALTER TABLE `cricket_auction_sessions` ADD `rtm_cards` integer DEFAULT 0 NOT NULL"],
  ["cricket_auction_sessions", "rtm_final_raise", "ALTER TABLE `cricket_auction_sessions` ADD `rtm_final_raise` integer DEFAULT 1 NOT NULL"],
  ["cricket_auction_sessions", "rtm_seconds", "ALTER TABLE `cricket_auction_sessions` ADD `rtm_seconds` integer DEFAULT 20 NOT NULL"],
  ["cricket_auction_sessions", "rtm_raise_seconds", "ALTER TABLE `cricket_auction_sessions` ADD `rtm_raise_seconds` integer DEFAULT 20 NOT NULL"],
  ["cricket_auction_sessions", "rtm_card_use", "ALTER TABLE `cricket_auction_sessions` ADD `rtm_card_use` text DEFAULT 'win' NOT NULL"],
  ["cricket_auction_lots", "rtm_phase", "ALTER TABLE `cricket_auction_lots` ADD `rtm_phase` text"],
  ["cricket_auction_lots", "rtm_team_id", "ALTER TABLE `cricket_auction_lots` ADD `rtm_team_id` text"],
  ["cricket_auction_lots", "rtm_matched", "ALTER TABLE `cricket_auction_lots` ADD `rtm_matched` integer DEFAULT 0 NOT NULL"],
  ["cricket_auction_lots", "won_via", "ALTER TABLE `cricket_auction_lots` ADD `won_via` text DEFAULT 'bid' NOT NULL"],
];

const before = await counts();
for (const [table, column, ddl] of COLUMNS) {
  if (await hasColumn(table, column)) console.log(`[skip] ${table}.${column} already exists`);
  else {
    await client.execute(ddl);
    console.log(`[apply] ${table}.${column} added`);
  }
}

const table = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cricket_rtm_rights'");
if (table.rows.length) console.log("[skip] cricket_rtm_rights already exists");
else {
  await client.batch(
    [
      "CREATE TABLE `cricket_rtm_rights` (`league_id` text NOT NULL, `team_id` text NOT NULL, `player_id` integer NOT NULL, `created_at` integer NOT NULL, PRIMARY KEY(`league_id`, `player_id`), FOREIGN KEY (`league_id`) REFERENCES `leagues`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`player_id`) REFERENCES `cricket_players`(`id`) ON UPDATE no action ON DELETE no action)",
      "CREATE INDEX IF NOT EXISTS `cricket_rtm_rights_team` ON `cricket_rtm_rights` (`team_id`)",
    ],
    "write",
  );
  console.log("[apply] cricket_rtm_rights created");
}

const after = await counts();
for (const t of TABLES) {
  if (after[t] !== before[t]) {
    console.error(`Row count changed in ${t}: ${before[t]} → ${after[t]}`);
    process.exit(1);
  }
}
console.log(`Rows unchanged: ${TABLES.map((t) => `${t} ${after[t]}`).join(", ")}.`);
client.close();
