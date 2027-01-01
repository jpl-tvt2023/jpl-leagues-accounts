/**
 * Retained players and carried purses (a Simple league moved in mid-cycle), written straight to the
 * database here the way the carry-over import writes them: retained squad rows with no lot, each
 * team's purse left plus the league's top-up. Checks that everything built on squads and purses
 * respects them — the league view, settings, the simulator, finance, reset and backup/restore.
 *
 * Run with: npm run test:e2e -- tests/league-types/cricket-retained.spec.ts
 */

import { test, expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { apiSignInSuperadmin, createCricketAuctionLeague, seedMiniTournament, testDb, uniqueSlug, type CricketLeagueRef } from "../harness";
import { cricketAuctionLots, cricketAuctionSessions, cricketLeagueConfig, cricketPlayers, cricketSquadPlayers, cricketTeamState } from "../../src/lib/db/schema-cricket";
import { teams } from "../../src/lib/db/schema";

const admin = async (request: APIRequestContext, slug: string, body: Record<string, unknown>) => {
  await apiSignInSuperadmin(request);
  const res = await request.post(`/api/admin/${slug}/cricket/auction`, { data: body });
  return { status: res.status(), body: await res.json() };
};

const TOP_UP = 100;
// Team index → purse left brought in (null: a team that starts on the league purse) and retained players.
const CARRIED: Array<{ purseLeft: number | null; retained: Array<{ code: string; price: number }> }> = [
  { purseLeft: 200, retained: [{ code: "MI1", price: 300 }, { code: "MI2", price: 0 }] },
  { purseLeft: 400, retained: [{ code: "CSK3", price: 150 }] },
  { purseLeft: 600, retained: [] },
  { purseLeft: null, retained: [] },
];

async function squadRows(leagueId: string) {
  return testDb()
    .select({ teamId: cricketSquadPlayers.teamId, code: cricketPlayers.code, price: cricketSquadPlayers.price, via: cricketSquadPlayers.acquiredVia, lotId: cricketSquadPlayers.lotId })
    .from(cricketSquadPlayers)
    .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketSquadPlayers.playerId))
    .where(eq(cricketSquadPlayers.leagueId, leagueId));
}

async function moneyOf(leagueId: string) {
  return testDb()
    .select({ teamId: cricketTeamState.teamId, purse: cricketTeamState.purse, spent: cricketTeamState.spent, carried: cricketTeamState.carriedPurse })
    .from(cricketTeamState)
    .where(eq(cricketTeamState.leagueId, leagueId))
    .orderBy(asc(cricketTeamState.teamId));
}

test.describe.serial("cricket: retained players and carried purses", () => {
  test.setTimeout(180_000);
  let league: CricketLeagueRef;
  let teamIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    await apiSignInSuperadmin(request);
    const tournamentId = (await seedMiniTournament(request, uniqueSlug("ret"))).id;
    league = await createCricketAuctionLeague(request, { tournamentId, format: "cricket-simple" });
    const db = testDb();
    teamIds = (await db.select({ id: teams.id }).from(teams).where(eq(teams.leagueId, league.id)).orderBy(asc(teams.createdAt), asc(teams.id))).map((t) => t.id);
    const codes = CARRIED.flatMap((c) => c.retained.map((r) => r.code));
    const players = await db
      .select({ id: cricketPlayers.id, code: cricketPlayers.code })
      .from(cricketPlayers)
      .where(and(eq(cricketPlayers.tournamentId, tournamentId), inArray(cricketPlayers.code, codes)));
    const idOf = new Map(players.map((p) => [p.code, p.id]));
    for (const [i, c] of CARRIED.entries()) {
      for (const r of c.retained) {
        await db.insert(cricketSquadPlayers).values({ id: randomUUID(), leagueId: league.id, teamId: teamIds[i], playerId: idOf.get(r.code)!, price: r.price, acquiredVia: "retained" });
      }
      await db
        .update(cricketTeamState)
        .set({ carriedPurse: c.purseLeft, purse: c.purseLeft === null ? 1000 : c.purseLeft + TOP_UP })
        .where(eq(cricketTeamState.teamId, teamIds[i]));
    }
    await db
      .update(cricketLeagueConfig)
      .set({ carryOverTopUp: TOP_UP, carriedOverAt: new Date(), stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1` })
      .where(eq(cricketLeagueConfig.leagueId, league.id));
  });

  test("user: the league view counts retained players and each team's opening purse", async ({ request }) => {
    const view = await request.get(`/api/cricket/league?league=${league.slug}`).then((r) => r.json());
    const team = (i: number) => view.teams.find((t: { id: string }) => t.id === teamIds[i]);
    expect(team(0)).toMatchObject({ retained: 2, squadSize: 2, carriedPurse: 200, openingPurse: 300, purse: 300 });
    expect(team(1)).toMatchObject({ retained: 1, openingPurse: 500 });
    expect(team(3)).toMatchObject({ retained: 0, carriedPurse: null, openingPurse: 1000 });
    expect(view.config).toMatchObject({ carryOverTopUp: TOP_UP });
    expect(view.config.carriedOverAt).toBeTruthy();
    const mi1 = view.players.find((p: { code: string }) => p.code === "MI1");
    expect(mi1).toMatchObject({ ownerTeamId: teamIds[0], retained: true, price: 300 });
  });

  test("admin: settings can't shrink squads below a retained squad; a purse change leaves carried purses alone", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const cfg = await request.get(`/api/admin/${league.slug}/cricket/config`).then((r) => r.json());
    const small = await request.patch(`/api/admin/${league.slug}/cricket/config`, {
      data: { ...cfg.settings, squadRules: { ...cfg.settings.squadRules, minSize: 1, maxSize: 1 } },
    });
    expect(small.status()).toBe(400);
    expect((await small.json()).error).toMatch(/2 retained players/);
    const ok = await request.patch(`/api/admin/${league.slug}/cricket/config`, { data: { ...cfg.settings, purse: 1200 } });
    expect(ok.status(), await ok.text()).toBe(200);
    expect((await moneyOf(league.id)).map((m) => [m.teamId, m.purse]).sort()).toEqual(
      [[teamIds[0], 300], [teamIds[1], 500], [teamIds[2], 700], [teamIds[3], 1200]].sort(),
    );
  });

  test("admin: the simulator fills squads on top of retained players, and finance adds up", async ({ request }) => {
    const sim = await admin(request, league.slug, { action: "simulate" });
    expect(sim.status, JSON.stringify(sim.body)).toBe(200);
    const view = await request.get(`/api/cricket/league?league=${league.slug}`).then((r) => r.json());
    expect(view.teams.every((t: { squadSize: number }) => t.squadSize === 4)).toBe(true);

    const fin = await request.get(`/api/admin/${league.slug}/cricket/finance`).then((r) => r.json());
    expect(fin.carryOver).toEqual({ topUp: TOP_UP });
    for (const row of fin.rows) {
      expect(row.players.spent + row.penalties.redemptionSpent, row.name).toBe(row.spent);
      expect(row.spent + row.purse, row.name).toBe(row.openingPurse);
    }
    const first = fin.rows.find((r: { teamId: string }) => r.teamId === teamIds[0]);
    expect(first).toMatchObject({ retained: { count: 2, value: 300 }, players: { count: 2 }, openingPurse: 300, carriedPurse: 200 });

    // Retained rows have no lot; every bought one has its sold lot.
    const rows = await squadRows(league.id);
    expect(rows.filter((r) => r.via === "retained").every((r) => r.lotId === null)).toBe(true);
    expect(rows.filter((r) => r.via === "auction").every((r) => r.lotId !== null)).toBe(true);
  });

  test("admin: a reset keeps retained players and puts every purse back to its opening purse", async ({ request }) => {
    expect((await admin(request, league.slug, { action: "reset" })).status).toBe(200);
    const rows = await squadRows(league.id);
    expect(rows.map((r) => `${r.code}:${r.via}`).sort()).toEqual(["CSK3:retained", "MI1:retained", "MI2:retained"]);
    const money = new Map((await moneyOf(league.id)).map((m) => [m.teamId, m]));
    expect([0, 1, 2, 3].map((i) => [money.get(teamIds[i])!.purse, money.get(teamIds[i])!.spent])).toEqual([[300, 0], [500, 0], [700, 0], [1200, 0]]);
  });

  test("admin: a backup brings retained players, carried purses and the top-up back exactly", async ({ request }) => {
    await admin(request, league.slug, { action: "simulate" });
    const before = { squads: (await squadRows(league.id)).map((r) => `${r.teamId}:${r.code}:${r.price}:${r.via}`).sort(), money: await moneyOf(league.id) };
    await apiSignInSuperadmin(request);
    expect((await request.post(`/api/admin/${league.slug}/cricket/backups`)).status()).toBe(201);
    const listed = await request.get(`/api/admin/${league.slug}/cricket/backups`).then((r) => r.json());
    const snap = listed.backups.find((b: { trigger: string }) => b.trigger === "manual");
    expect(snap.retained).toBe(3);

    expect((await admin(request, league.slug, { action: "reset" })).status).toBe(200);
    const db = testDb();
    await db.update(cricketTeamState).set({ carriedPurse: 1 }).where(eq(cricketTeamState.leagueId, league.id));
    await db.update(cricketLeagueConfig).set({ carryOverTopUp: 0 }).where(eq(cricketLeagueConfig.leagueId, league.id));

    const restored = await request.post(`/api/admin/${league.slug}/cricket/restore`, { data: { backupId: snap.id } });
    expect(restored.status(), await restored.text()).toBe(200);
    const after = { squads: (await squadRows(league.id)).map((r) => `${r.teamId}:${r.code}:${r.price}:${r.via}`).sort(), money: await moneyOf(league.id) };
    expect(after).toEqual(before);
    const rows = await squadRows(league.id);
    expect(rows.filter((r) => r.via === "retained").every((r) => r.lotId === null)).toBe(true);
    const [config] = await db.select().from(cricketLeagueConfig).where(eq(cricketLeagueConfig.leagueId, league.id));
    expect(config.carryOverTopUp).toBe(TOP_UP);
    expect(config.carriedOverAt).toBeTruthy();
  });

  test("admin: a backup taken before any auction restores without making squads final", async ({ request }) => {
    expect((await admin(request, league.slug, { action: "reset" })).status).toBe(200);
    await apiSignInSuperadmin(request);
    expect((await request.post(`/api/admin/${league.slug}/cricket/backups`)).status()).toBe(201);
    const listed = await request.get(`/api/admin/${league.slug}/cricket/backups`).then((r) => r.json());
    const snap = listed.backups[0];
    expect(snap.squads).toBe(3);
    const restored = await request.post(`/api/admin/${league.slug}/cricket/restore`, { data: { backupId: snap.id } });
    expect(restored.status(), await restored.text()).toBe(200);
    const sessions = await testDb().select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, league.id));
    expect(sessions).toHaveLength(0);
    const lots = await testDb().select().from(cricketAuctionLots).where(eq(cricketAuctionLots.leagueId, league.id));
    expect(lots).toHaveLength(0);
    // The player auction can still be created and started on top of the retained squads.
    const created = await admin(request, league.slug, { action: "create", type: "player" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
  });
});
