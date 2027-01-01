// Apply migration 0034 (cricket Auction 2: release and replace before the season) idempotently:
// each column, the index and the table are added only if they aren't there.
//
// Additive — existing sessions are the main auction (round 1, no releases), existing teams have
// had nothing refunded; no row is otherwise touched, which the row counts at the end verify. Safe
// to re-run, and against test, dev and jpl-india in turn.
//
// Run with:
//   npx dotenv -e .env.local -- node scripts/apply-0034-cricket-auction-2.mjs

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
const TABLES = ["cricket_auction_sessions", "cricket_team_state"];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, Number((await client.execute(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)])));
const hasColumn = async (table, column) => (await client.execute(`PRAGMA table_info(${table})`)).rows.some((c) => c.name === column);
const exists = async (type, name) => (await client.execute({ sql: "SELECT name FROM sqlite_master WHERE type = ? AND name = ?", args: [type, name] })).rows.length > 0;

const COLUMNS = [
  ["cricket_auction_sessions", "round", "ALTER TABLE `cricket_auction_sessions` ADD `round` integer DEFAULT 1 NOT NULL"],
  ["cricket_auction_sessions", "max_releases", "ALTER TABLE `cricket_auction_sessions` ADD `max_releases` integer DEFAULT 0 NOT NULL"],
  ["cricket_auction_sessions", "release_refund_percent", "ALTER TABLE `cricket_auction_sessions` ADD `release_refund_percent` integer DEFAULT 100 NOT NULL"],
  ["cricket_auction_sessions", "releases_close_at", "ALTER TABLE `cricket_auction_sessions` ADD `releases_close_at` integer"],
  ["cricket_auction_sessions", "releases_confirmed_at", "ALTER TABLE `cricket_auction_sessions` ADD `releases_confirmed_at` integer"],
  ["cricket_team_state", "refunded", "ALTER TABLE `cricket_team_state` ADD `refunded` integer DEFAULT 0 NOT NULL"],
];

const before = await counts();
for (const [table, column, ddl] of COLUMNS) {
  if (await hasColumn(table, column)) console.log(`[skip] ${table}.${column} already exists`);
  else {
    await client.execute(ddl);
    console.log(`[apply] ${table}.${column} added`);
  }
}

// Every existing session is round 1, so the partial index can't fail on existing data.
if (await exists("index", "cricket_auction_sessions_one_auction_2")) console.log("[skip] cricket_auction_sessions_one_auction_2 already exists");
else {
  await client.execute("CREATE UNIQUE INDEX `cricket_auction_sessions_one_auction_2` ON `cricket_auction_sessions` (`league_id`) WHERE round = 2");
  console.log("[apply] cricket_auction_sessions_one_auction_2 created");
}

if (await exists("table", "cricket_releases")) console.log("[skip] cricket_releases already exists");
else {
  await client.batch(
    [
      "CREATE TABLE `cricket_releases` (`id` text PRIMARY KEY NOT NULL, `league_id` text NOT NULL, `session_id` text NOT NULL, `team_id` text NOT NULL, `player_id` integer NOT NULL, `status` text DEFAULT 'pending' NOT NULL, `price` integer NOT NULL, `refund` integer, `acquired_via` text DEFAULT 'auction' NOT NULL, `source_session_id` text, `source_lot_id` text, `marked_by` text, `created_at` integer NOT NULL, `confirmed_at` integer, FOREIGN KEY (`league_id`) REFERENCES `leagues`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`session_id`) REFERENCES `cricket_auction_sessions`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`player_id`) REFERENCES `cricket_players`(`id`) ON UPDATE no action ON DELETE no action, FOREIGN KEY (`marked_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null)",
      "CREATE UNIQUE INDEX IF NOT EXISTS `cricket_releases_session_player` ON `cricket_releases` (`session_id`,`player_id`)",
      "CREATE INDEX IF NOT EXISTS `cricket_releases_team` ON `cricket_releases` (`team_id`)",
    ],
    "write",
  );
  console.log("[apply] cricket_releases created");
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
