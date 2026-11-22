// Apply migration 0031 (auction release breakdown) idempotently: adds auction_ownership.release_fmv
// and auction_ownership.deadwood_reason if missing.
//
// Additive — two nullable columns; the row counts of leagues, teams and auction_ownership are checked
// unchanged. Safe to re-run, and against test, dev and jpl-india in turn.
//
// Apply BEFORE deploying code that names these columns: Drizzle selects them by name, so every
// ownership read fails until they exist. Adding them early is harmless to older code.
//
// Run with:
//   npx dotenv -e .env.local -- node scripts/apply-0031-release-breakdown.mjs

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
const columns = (await client.execute("PRAGMA table_info(auction_ownership)")).rows.map((r) => r.name);
for (const [name, type] of [["release_fmv", "integer"], ["deadwood_reason", "text"]]) {
  if (columns.includes(name)) {
    console.log(`[skip] column auction_ownership.${name}`);
  } else {
    await client.execute(`ALTER TABLE \`auction_ownership\` ADD \`${name}\` ${type}`);
    console.log(`[apply] column auction_ownership.${name}`);
  }
}

const after = await counts();
if (JSON.stringify(before) !== JSON.stringify(after)) {
  console.error("Row counts changed:", before, after);
  process.exit(1);
}
console.log(`Row counts unchanged on leagues, teams, auction_ownership (${after.leagues}, ${after.teams}, ${after.ownership}).`);
client.close();
