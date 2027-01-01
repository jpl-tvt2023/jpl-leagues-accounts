// Apply migration 0032 (cricket carry-over + team reservations) idempotently: each column and the
// table are added only if they aren't there.
//
// Additive — existing squad rows become 'auction', existing teams carry no purse (null), existing
// leagues have a 0 top-up and were never carried over; no row is otherwise touched, which the row
// counts at the end verify. Safe to re-run, and against test, dev and jpl-india in turn.
//
// Run with:
//   npx dotenv -e .env.local -- node scripts/apply-0032-cricket-carry-over.mjs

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
const TABLES = ["cricket_squad_players", "cricket_team_state", "cricket_league_config"];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, Number((await client.execute(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)])));
const hasColumn = async (table, column) => (await client.execute(`PRAGMA table_info(${table})`)).rows.some((c) => c.name === column);

const COLUMNS = [
  ["cricket_squad_players", "acquired_via", "ALTER TABLE `cricket_squad_players` ADD `acquired_via` text DEFAULT 'auction' NOT NULL"],
  ["cricket_team_state", "carried_purse", "ALTER TABLE `cricket_team_state` ADD `carried_purse` integer"],
  ["cricket_league_config", "carry_over_top_up", "ALTER TABLE `cricket_league_config` ADD `carry_over_top_up` integer DEFAULT 0 NOT NULL"],
  ["cricket_league_config", "carried_over_at", "ALTER TABLE `cricket_league_config` ADD `carried_over_at` integer"],
];

const before = await counts();
for (const [table, column, ddl] of COLUMNS) {
  if (await hasColumn(table, column)) console.log(`[skip] ${table}.${column} already exists`);
  else {
    await client.execute(ddl);
    console.log(`[apply] ${table}.${column} added`);
  }
}

const table = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_reservations'");
if (table.rows.length) console.log("[skip] team_reservations already exists");
else {
  await client.batch(
    [
      "CREATE TABLE `team_reservations` (`team_id` text PRIMARY KEY NOT NULL, `league_id` text NOT NULL, `email` text NOT NULL, `created_at` integer NOT NULL, FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`league_id`) REFERENCES `leagues`(`id`) ON UPDATE no action ON DELETE cascade)",
      "CREATE UNIQUE INDEX `team_reservations_league_email` ON `team_reservations` (`league_id`,`email`)",
    ],
    "write",
  );
  console.log("[apply] team_reservations created");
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
