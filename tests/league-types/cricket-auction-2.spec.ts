/**
 * Auction 2 (release and replace before the season) through the real API. In a carried-over Simple
 * league whose main auction is done, the admin creates one Auction 2 before the first match; each
 * team marks up to N squad players for release, the releases are confirmed at the deadline or at
 * the start (the refund — a % of the price paid — goes back into the purse, the players back into
 * the pool), and then it runs as a player auction.
 *
 * Covered: when it may be created (after the main auction, before the first match, once per league)
 * and its settings; marking, capped, cancelled, by an admin for a team, and private until confirmed;
 * the start confirming them; buying a released player back, and replacements; undo for its sales
 * but not the main auction's; a deadline confirming on a read, with a refund % edited before it;
 * the first match passing; delete putting everything back (and refused once a refund is spent);
 * finance adding up; reset bringing retained players back; a backup round-trip; and, in the
 * browser, the console's Auction 2 form, a team's release panel and the host room closing the releases.
 *
 * Run with: npm run test:e2e -- tests/league-types/cricket-auction-2.spec.ts
 */

import { test, expect, type APIRequestContext } from "@playwright/test";
import JSZip from "jszip";
import { and, asc, eq } from "drizzle-orm";
import {
  apiSignInSuperadmin,
  apiSignInTeam,
  apiSignOut,
  commitCarryOver,
  createCricketAuctionLeague,
  cricketAuctionAdmin,
  cricketAuctionState,
  ensureTeamPerson,
  seedMiniTournament,
  testDb,
  uiSignInSuperadmin,
  uiSignInTeam,
  uniqueSlug,
  waitForCricketAuction,
  type CricketLeagueRef,
} from "../harness";
import {
  cricketAuctionLots,
  cricketAuctionSessions,
  cricketAuctionTurnEvents,
  cricketFixtures,
  cricketPlayers,
  cricketReleases,
  cricketSquadPlayers,
  cricketTeamState,
} from "../../src/lib/db/schema-cricket";
import { formatLakhs } from "../../src/lib/format/currency";

type Row = Record<string, string | number>;

/** Simple squads of 4 to 6, so every team can still buy after the main auction. */
const RULES = { minSize: 4, maxSize: 6, roleMin: { WK: 0, BAT: 0, AR: 0, BOWL: 0 }, roleMax: { WK: null, BAT: null, AR: null, BOWL: null }, maxPerRealTeam: null, maxOverseas: null };
const NAMES = ["Alpha XI", "Bravo XI", "Charlie XI", "Delta XI"];
/** Team indexes (the league's Team 1–4, renamed by the carry-over). */
const A = 1, B = 2, C = 3, D = 4;
const TIMERS = { bidTimerSeconds: 4, nominationTimeoutSeconds: 60, intermissionSeconds: 2 };
/** Kept from last season: Alpha's MI Player 2 has no price recorded, so releasing him gives nothing back. */
const RETAINED: Row[] = [
  { team: "Alpha XI", player_name: "MI Player 1", price: 100 },
  { team: "Alpha XI", player_name: "MI Player 2" },
  { team: "Bravo XI", player_name: "CSK Player 1", price: 80 },
];
const DAY = 86_400_000;

interface Lg {
  league: CricketLeagueRef;
  /** Team index → team id. */
  teamId: Record<number, string>;
  mainSessionId: string;
  auction2: string;
}

interface SquadRow {
  teamId: string;
  playerId: number;
  code: string;
  price: number;
  via: "auction" | "retained";
  sessionId: string | null;
}

interface Finance {
  teamId: string;
  name: string;
  purse: number;
  spent: number;
  refunded: number;
  openingPurse: number;
  players: { count: number; spent: number };
  released: { count: number; refund: number };
  penalties: { redemptionSpent: number };
}

test.describe.serial("cricket: Auction 2 (release and replace)", () => {
  test.setTimeout(240_000);
  /** Fixtures a month away; `past` keeps the mini dataset's April 2026 dates. */
  let futureId = "";
  let pastId = "";
  const playerId = new Map<string, number>();
  /** The default Auction 2 (2 releases each, the full price back), run to the end. */
  let main: Lg;
  let lot1 = "";
  let baseURL = "";

  /** A Simple league carried over with RETAINED (1000 each), each team's person, and its main auction simulated. */
  async function readyLeague(request: APIRequestContext, tournamentId: string): Promise<Lg> {
    await apiSignInSuperadmin(request);
    const league = await createCricketAuctionLeague(request, { tournamentId, format: "cricket-simple", settings: { squadRules: RULES } });
    const teams = NAMES.map((team, i) => ({ league_team: `Team ${i + 1}`, team, purse_left: 1000 }));
    await commitCarryOver(request, league.slug, { teams, squads: RETAINED, topUp: 0 });
    const teamId: Record<number, string> = {};
    for (let i = 1; i <= 4; i++) teamId[i] = (await ensureTeamPerson(league.slug, i)).teamId;
    const sim = await cricketAuctionAdmin(request, league.slug, { action: "simulate" });
    expect(sim.status, JSON.stringify(sim.body)).toBe(200);
    const s = await cricketAuctionState(request, league.slug);
    return { league, teamId, mainSessionId: s.sessions.find((x) => x.type === "player" && x.round === 1)!.id, auction2: "" };
  }

  const admin = (request: APIRequestContext, lg: Lg, body: Record<string, unknown>) => cricketAuctionAdmin(request, lg.league.slug, body);

  async function createAuction2(request: APIRequestContext, lg: Lg, settings: Record<string, unknown> = {}) {
    const res = await admin(request, lg, { action: "create", type: "player", round: 2, ...TIMERS, ...settings });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    lg.auction2 = res.body.sessionId;
  }

  async function release(request: APIRequestContext, lg: Lg, index: number, id: number, mark = true) {
    await apiSignInTeam(request, lg.league.slug, index);
    const res = await request.post("/api/cricket/auction/releases", { data: { league: lg.league.slug, playerId: id, mark } });
    return { status: res.status(), body: await res.json() };
  }

  async function releasesOf(request: APIRequestContext, lg: Lg, index: number) {
    await apiSignInTeam(request, lg.league.slug, index);
    const res = await request.get(`/api/cricket/auction/releases?league=${lg.league.slug}`);
    expect(res.status()).toBe(200);
    return res.json() as Promise<{ auction2: null | { open: boolean; closedReason: string | null; maxReleases: number; releaseRefundPercent: number }; releases: Array<{ playerId: number; status: string; price: number; refund: number; acquiredVia: string }> }>;
  }

  async function squads(lg: Lg): Promise<SquadRow[]> {
    return testDb()
      .select({
        teamId: cricketSquadPlayers.teamId,
        playerId: cricketSquadPlayers.playerId,
        code: cricketPlayers.code,
        price: cricketSquadPlayers.price,
        via: cricketSquadPlayers.acquiredVia,
        sessionId: cricketSquadPlayers.sessionId,
      })
      .from(cricketSquadPlayers)
      .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketSquadPlayers.playerId))
      .where(eq(cricketSquadPlayers.leagueId, lg.league.id))
      .orderBy(asc(cricketPlayers.code));
  }

  /** Every team's money adds up, with Auction 2's refunds counted; the rows by team index. */
  async function financeAddsUp(request: APIRequestContext, lg: Lg): Promise<Record<number, Finance>> {
    await apiSignInSuperadmin(request);
    const fin = await (await request.get(`/api/admin/${lg.league.slug}/cricket/finance`)).json();
    for (const row of fin.rows as Finance[]) {
      expect(row.players.spent + row.penalties.redemptionSpent, row.name).toBe(row.spent);
      expect(row.spent + row.purse - row.refunded, row.name).toBe(row.openingPurse);
      expect(row.released.refund, row.name).toBe(row.refunded);
    }
    const out: Record<number, Finance> = {};
    for (const i of [A, B, C, D]) out[i] = (fin.rows as Finance[]).find((r) => r.teamId === lg.teamId[i])!;
    return out;
  }

  async function backupTriggers(request: APIRequestContext, lg: Lg): Promise<string[]> {
    await apiSignInSuperadmin(request);
    const listed = await (await request.get(`/api/admin/${lg.league.slug}/cricket/backups`)).json();
    return listed.backups.map((b: { trigger: string }) => b.trigger);
  }

  async function turnEvents(sessionId: string, event: string): Promise<Array<Record<string, unknown> & { teamId: string | null; actor: string }>> {
    const rows = await testDb()
      .select({ teamId: cricketAuctionTurnEvents.teamId, actor: cricketAuctionTurnEvents.actor, detail: cricketAuctionTurnEvents.detail })
      .from(cricketAuctionTurnEvents)
      .where(and(eq(cricketAuctionTurnEvents.sessionId, sessionId), eq(cricketAuctionTurnEvents.event, event)));
    return rows.map((r) => ({ teamId: r.teamId, actor: r.actor, ...(JSON.parse(r.detail ?? "{}") as Record<string, unknown>) }));
  }

  /** At the next nomination window (`index`'s), nominate `id` for that team. */
  async function nominateFor(request: APIRequestContext, lg: Lg, index: number, id: number): Promise<string> {
    await apiSignInSuperadmin(request);
    await waitForCricketAuction(request, lg.league.slug, (s) => s.current?.nominatorTeamId === lg.teamId[index] && !!s.current.nominationDeadline && !s.current.lot && !s.current.intermissionUntil);
    const nom = await admin(request, lg, { action: "nominate", sessionId: lg.auction2, playerId: id });
    expect(nom.status, JSON.stringify(nom.body)).toBe(200);
    return nom.body.lotId;
  }

  const waitSold = (request: APIRequestContext, lg: Lg, lotId: string) => waitForCricketAuction(request, lg.league.slug, (s) => s.sales.some((x) => x.lotId === lotId), 40_000);

  test.beforeAll(async ({ request }, testInfo) => {
    baseURL = String(testInfo.project.use.baseURL ?? "");
    await apiSignInSuperadmin(request);
    futureId = (await seedMiniTournament(request, uniqueSlug("a2"), { fixturesFrom: new Date(Date.now() + 30 * DAY) })).id;
    pastId = (await seedMiniTournament(request, uniqueSlug("a2p"))).id;
    const rows = await testDb().select({ id: cricketPlayers.id, code: cricketPlayers.code }).from(cricketPlayers).where(eq(cricketPlayers.tournamentId, futureId));
    for (const r of rows) playerId.set(r.code, r.id);
  });

  test("admin: Auction 2 comes after the main auction, before the first match, once per league", async ({ request }) => {
    // The season has already begun (the mini dataset's fixtures are April 2026).
    const past = await readyLeague(request, pastId);
    const late = await admin(request, past, { action: "create", type: "player", round: 2 });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/season has started \(the first match began 2026-04-01 19:30 IST\)/);
    const pastSetup = (await (await request.get(`/api/admin/${past.league.slug}/cricket/auction`)).json()).setup;
    expect(pastSetup.auction2Blocked).toMatch(/season has started/);

    // Not before the main auction completes.
    await apiSignInSuperadmin(request);
    const fresh = await createCricketAuctionLeague(request, { tournamentId: futureId, format: "cricket-simple", settings: { squadRules: RULES } });
    const early = await cricketAuctionAdmin(request, fresh.slug, { action: "create", type: "player", round: 2 });
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/Finish the main auction first/);

    main = await readyLeague(request, futureId);
    const slug = main.league.slug;
    const setup = (await (await request.get(`/api/admin/${slug}/cricket/auction`)).json()).setup;
    expect(setup).toMatchObject({ squadMax: 6, auction2Blocked: null });
    const [first] = await testDb().select({ at: cricketFixtures.startsAt }).from(cricketFixtures).where(eq(cricketFixtures.tournamentId, futureId)).orderBy(asc(cricketFixtures.startsAt)).limit(1);
    expect(setup.firstMatchAt).toBe(first.at.toISOString());

    // Its settings, checked.
    for (const [bad, error] of [
      [{ maxReleases: 7 }, /0 to 6/],
      [{ releaseRefundPercent: 101 }, /0 to 100/],
      [{ releasesCloseAt: new Date(Date.now() - 60_000).toISOString() }, /in the future/],
      [{ releasesCloseAt: new Date(first.at.getTime() + 60_000).toISOString() }, /before the season's first match/],
      [{ rtmCards: 1 }, /Auction 2 has no RTM/],
    ] as const) {
      const res = await admin(request, main, { action: "create", type: "player", round: 2, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error).toMatch(error);
    }
    expect((await admin(request, main, { action: "create", type: "franchise", round: 2 })).status).toBe(400);
    // Nor release settings on the main auction's sessions.
    expect((await admin(request, main, { action: "update", sessionId: main.mainSessionId, maxReleases: 2 })).status).toBe(400);

    await createAuction2(request, main);
    const s = await cricketAuctionState(request, slug);
    expect(s.sessions.map((x) => [x.type, x.round, x.status])).toEqual([["player", 1, "completed"], ["player", 2, "pending"]]);
    expect(s.current).toMatchObject({ sessionId: main.auction2, round: 2, status: "pending", releases: { maxReleases: 2, refundPercent: 100, closeAt: null, confirmedAt: null } });

    const again = await admin(request, main, { action: "create", type: "player", round: 2 });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already has an Auction 2/);
    expect((await (await request.get(`/api/admin/${slug}/cricket/auction`)).json()).setup.auction2Blocked).toMatch(/already has an Auction 2/);
    // Two at once can't both get in: the database allows one per league.
    const row = { leagueId: main.league.id, type: "player" as const, round: 2 };
    await expect(testDb().insert(cricketAuctionSessions).values({ id: `dup-${Date.now()}`, ...row })).rejects.toThrow();

    // The main auction's sales are final now.
    const [mainLot] = await testDb().select({ id: cricketAuctionLots.id }).from(cricketAuctionLots).where(and(eq(cricketAuctionLots.sessionId, main.mainSessionId), eq(cricketAuctionLots.status, "sold"))).limit(1);
    const undo = await admin(request, main, { action: "undo-sale", lotId: mainLot.id });
    expect(undo.status).toBe(409);
    expect(undo.body.error).toMatch(/main auction is finished/);
  });

  test("team: up to N marked, cancelled, marked by an admin; private until confirmed", async ({ request }) => {
    const slug = main.league.slug;
    const before = await squads(main);
    const bought = (i: number) => before.filter((r) => r.teamId === main.teamId[i] && r.via === "auction");
    const b1 = bought(A)[0];
    const b2 = bought(B)[0];
    const mi1 = playerId.get("MI1")!;
    const mi2 = playerId.get("MI2")!;

    expect(await release(request, main, A, b1.playerId)).toMatchObject({ status: 200, body: { marked: 1, maxReleases: 2 } });
    expect(await release(request, main, A, mi1)).toMatchObject({ status: 200, body: { marked: 2 } });
    const third = await release(request, main, A, mi2);
    expect(third.status).toBe(400);
    expect(third.body.error).toBe("A team can release at most 2 players");
    const notMine = await release(request, main, A, b2.playerId);
    expect(notMine.status).toBe(400);
    expect(notMine.body.error).toMatch(/isn't in this team's squad/);
    // Cancelled (twice changes nothing), then marked again.
    expect(await release(request, main, A, mi1, false)).toMatchObject({ status: 200, body: { marked: 1 } });
    expect(await release(request, main, A, mi1, false)).toMatchObject({ status: 200, body: { marked: 1 } });
    expect(await release(request, main, A, mi1)).toMatchObject({ status: 200, body: { marked: 2 } });
    // An admin marks for Bravo.
    expect((await admin(request, main, { action: "release", teamId: main.teamId[B], playerId: b2.playerId, mark: true })).status).toBe(200);

    const mine = await releasesOf(request, main, A);
    expect(mine.auction2).toMatchObject({ open: true, closedReason: null, maxReleases: 2, releaseRefundPercent: 100 });
    expect(mine.releases.map((r) => [r.playerId, r.status, r.price, r.refund, r.acquiredVia]).sort()).toEqual(
      [
        [b1.playerId, "pending", b1.price, b1.price, "auction"],
        [mi1, "pending", 100, 100, "retained"],
      ].sort(),
    );
    expect((await releasesOf(request, main, C)).releases).toEqual([]);
    await apiSignOut(request);
    expect((await request.get(`/api/cricket/auction/releases?league=${slug}`)).status()).toBe(401);

    // Marks change nothing anyone else can see: the squads stand, the room has only the settings.
    const s = await cricketAuctionState(request, slug);
    expect(s.teams.find((t) => t.id === main.teamId[A])!.squadSize).toBe(4);
    expect(Object.keys(s.current!.releases!).sort()).toEqual(["closeAt", "confirmedAt", "maxReleases", "refundPercent"]);
    expect(s).not.toHaveProperty("releases");
    expect(JSON.stringify(s)).not.toContain('"acquiredVia"');
    const view = await (await request.get(`/api/cricket/league?league=${slug}`)).json();
    expect(view.players.find((p: { id: number }) => p.id === b1.playerId).ownerTeamId).toBe(main.teamId[A]);
    expect(await squads(main)).toEqual(before);

    // The console sees every team's marks.
    await apiSignInSuperadmin(request);
    const console_ = await (await request.get(`/api/admin/${slug}/cricket/auction`)).json();
    expect(console_.auction2.releases.map((r: { teamId: string; playerId: number }) => `${r.teamId}:${r.playerId}`).sort()).toEqual(
      [`${main.teamId[A]}:${b1.playerId}`, `${main.teamId[A]}:${mi1}`, `${main.teamId[B]}:${b2.playerId}`].sort(),
    );
    // The limit can't drop below what Alpha has marked; edits keep the rest.
    const lower = await admin(request, main, { action: "update", sessionId: main.auction2, maxReleases: 1 });
    expect(lower.status).toBe(400);
    expect(lower.body.error).toMatch(/already marked 2/);
    expect((await admin(request, main, { action: "update", sessionId: main.auction2, maxReleases: 3 })).status).toBe(200);
    expect((await admin(request, main, { action: "update", sessionId: main.auction2, maxReleases: 2 })).status).toBe(200);
    expect((await turnEvents(main.auction2, "release-marked")).map((e) => e.actor).sort()).toEqual(["admin", "team", "team", "team"]);
  });

  test("admin: the start confirms the releases — refunds in, players back in the pool, a backup kept", async ({ request }) => {
    const slug = main.league.slug;
    const before = await financeAddsUp(request, main);
    const squadBefore = await squads(main);
    const b1 = squadBefore.find((r) => r.teamId === main.teamId[A] && r.via === "auction")!;
    const b2 = squadBefore.find((r) => r.teamId === main.teamId[B] && r.via === "auction")!;
    // Alpha first, so the turns below are known.
    expect((await admin(request, main, { action: "set-order", sessionId: main.auction2, teamIds: [A, B, C, D].map((i) => main.teamId[i]) })).status).toBe(200);
    expect((await admin(request, main, { action: "start", sessionId: main.auction2 })).status).toBe(200);

    const fin = await financeAddsUp(request, main);
    expect(fin[A].refunded).toBe(b1.price + 100);
    expect(fin[A].purse).toBe(before[A].purse + b1.price + 100);
    expect(fin[A].spent).toBe(before[A].spent);
    expect(fin[A].released).toEqual({ count: 2, refund: b1.price + 100 });
    // A released player still counts as bought: that money was spent.
    expect(fin[A].players).toEqual(before[A].players);
    expect(fin[B].refunded).toBe(b2.price);
    expect(fin[C].refunded).toBe(0);

    const after = await squads(main);
    const kept = squadBefore.filter((r) => r.teamId === main.teamId[A] && r.playerId !== b1.playerId && r.code !== "MI1");
    expect(kept.map((r) => r.code)).toContain("MI2");
    expect(after.filter((r) => r.teamId === main.teamId[A])).toEqual(kept);
    expect(after.some((r) => r.playerId === b1.playerId || r.playerId === b2.playerId || r.code === "MI1")).toBe(false);
    const mine = await releasesOf(request, main, A);
    expect(mine.auction2).toMatchObject({ open: false });
    expect(mine.releases.map((r) => r.status)).toEqual(["confirmed", "confirmed"]);
    const s = await cricketAuctionState(request, slug);
    expect(s.current).toMatchObject({ round: 2, status: "active" });
    expect(s.current!.releases!.confirmedAt).toBeTruthy();

    expect(await backupTriggers(request, main)).toContain("auction-2-releases");
    expect(await turnEvents(main.auction2, "releases-confirmed")).toEqual([
      expect.objectContaining({ by: "start", count: 3, refunds: { [main.teamId[A]]: b1.price + 100, [main.teamId[B]]: b2.price } }),
    ]);
    const late = await release(request, main, C, after.find((r) => r.teamId === main.teamId[C])!.playerId);
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/confirmed/);
  });

  test("room: a team buys its released player back, another buys a replacement; only Auction 2's sales can be undone", async ({ request }) => {
    const slug = main.league.slug;
    const released = await testDb().select().from(cricketReleases).where(eq(cricketReleases.sessionId, main.auction2));
    const b1 = released.find((r) => r.teamId === main.teamId[A] && r.acquiredVia === "auction")!;
    const mi1 = playerId.get("MI1")!;

    // Alpha buys back the player it released (nobody else bids).
    lot1 = await nominateFor(request, main, A, b1.playerId);
    let s = await waitSold(request, main, lot1);
    expect(s.sales.find((x) => x.lotId === lot1)).toMatchObject({ teamId: main.teamId[A] });
    expect((await squads(main)).find((r) => r.playerId === b1.playerId)).toMatchObject({ teamId: main.teamId[A], via: "auction", sessionId: main.auction2 });

    // Bravo nominates Alpha's released MI Player 1; Charlie outbids and buys him.
    const lot2 = await nominateFor(request, main, B, mi1);
    s = await cricketAuctionState(request, slug);
    await apiSignInTeam(request, slug, C);
    const bid = await request.post("/api/cricket/auction/bid", { data: { league: slug, lotId: lot2, amount: s.current!.lot!.nextMinBid } });
    expect(bid.status(), await bid.text()).toBe(200);
    s = await waitSold(request, main, lot2);
    expect(s.sales.find((x) => x.lotId === lot2)).toMatchObject({ teamId: main.teamId[C] });
    const purseC = s.teams.find((t) => t.id === main.teamId[C])!.purse;

    // Auction 2's sales can be undone while it runs; the main auction's can't.
    expect((await admin(request, main, { action: "undo-sale", lotId: lot2 })).status).toBe(200);
    s = await cricketAuctionState(request, slug);
    expect(s.teams.find((t) => t.id === main.teamId[C])!.purse).toBeGreaterThan(purseC);
    expect((await squads(main)).some((r) => r.playerId === mi1)).toBe(false);
    const [mainLot] = await testDb().select({ id: cricketAuctionLots.id }).from(cricketAuctionLots).where(and(eq(cricketAuctionLots.sessionId, main.mainSessionId), eq(cricketAuctionLots.status, "sold"))).limit(1);
    expect((await admin(request, main, { action: "undo-sale", lotId: mainLot.id })).status).toBe(409);
    expect((await admin(request, main, { action: "transfer-sale", lotId: mainLot.id, toTeamId: main.teamId[D] })).status).toBe(409);

    // Alpha is a player short, so completing needs a force; then its sales are final too.
    const short = await admin(request, main, { action: "complete", sessionId: main.auction2 });
    expect(short.status).toBe(409);
    expect(short.body.error).toMatch(/short of a full squad/);
    expect((await admin(request, main, { action: "complete", sessionId: main.auction2, force: true })).status).toBe(200);
    const final = await admin(request, main, { action: "undo-sale", lotId: lot1 });
    expect(final.status).toBe(409);
    expect(final.body.error).toMatch(/Auction 2 is finished/);
    expect(await backupTriggers(request, main)).toContain("auction-2-complete");
    await financeAddsUp(request, main);
  });

  test("deadline: a refund % edited before it, then confirmed on a read once it passes", async ({ request }) => {
    const half = await readyLeague(request, futureId);
    const squad = await squads(half);
    const b1 = squad.find((r) => r.teamId === half.teamId[A] && r.via === "auction")!;
    // The routes below compile on their first call; give the deadline room for that.
    const closeAt = new Date(Date.now() + 12_000);
    await createAuction2(request, half, { releasesCloseAt: closeAt.toISOString() });
    expect(await release(request, half, A, b1.playerId)).toMatchObject({ status: 200 });
    expect(await release(request, half, A, playerId.get("MI1")!)).toMatchObject({ status: 200 });
    expect((await admin(request, half, { action: "update", sessionId: half.auction2, releaseRefundPercent: 50 })).status).toBe(200);
    const before = await financeAddsUp(request, half);
    expect(before[A].refunded).toBe(0);

    // No one starts it: the first read after the deadline confirms.
    const s = await waitForCricketAuction(request, half.league.slug, (x) => !!x.current?.releases?.confirmedAt, 40_000);
    expect(s.current!.status).toBe("pending");
    expect(Date.parse(s.current!.releases!.confirmedAt!)).toBeGreaterThanOrEqual(Math.floor(closeAt.getTime() / 1000) * 1000);
    const refund = Math.floor(b1.price / 2) + 50;
    const fin = await financeAddsUp(request, half);
    expect(fin[A].refunded).toBe(refund);
    expect(fin[A].purse).toBe(before[A].purse + refund);
    expect((await turnEvents(half.auction2, "releases-confirmed")).map((e) => e.by)).toEqual(["deadline"]);
    expect(await backupTriggers(request, half)).toContain("auction-2-releases");

    const late = await release(request, half, A, playerId.get("MI2")!);
    expect(late.status).toBe(409);
    const locked = await admin(request, half, { action: "update", sessionId: half.auction2, releaseRefundPercent: 100 });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toMatch(/releases are confirmed/);
    // Timers can still change until the start; the start confirms nothing twice.
    expect((await admin(request, half, { action: "update", sessionId: half.auction2, bidTimerSeconds: 5 })).status).toBe(200);
    expect((await admin(request, half, { action: "start", sessionId: half.auction2 })).status).toBe(200);
    expect((await financeAddsUp(request, half))[A].refunded).toBe(refund);
    expect(await turnEvents(half.auction2, "releases-confirmed")).toHaveLength(1);
  });

  test("first match: once it has begun Auction 2 can't start; deleting it puts the players and purses back", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const soonId = (await seedMiniTournament(request, uniqueSlug("a2s"), { fixturesFrom: new Date(Date.now() + 10 * DAY) })).id;
    const soonPlayer = new Map((await testDb().select({ id: cricketPlayers.id, code: cricketPlayers.code }).from(cricketPlayers).where(eq(cricketPlayers.tournamentId, soonId))).map((r) => [r.code, r.id]));
    const lg = await readyLeague(request, soonId);
    const squad = await squads(lg);
    const b1 = squad.find((r) => r.teamId === lg.teamId[A] && r.via === "auction")!;
    await createAuction2(request, lg, { releasesCloseAt: new Date(Date.now() + 12_000).toISOString() });
    expect(await release(request, lg, A, b1.playerId)).toMatchObject({ status: 200 });
    expect(await release(request, lg, A, soonPlayer.get("MI1")!)).toMatchObject({ status: 200 });
    const before = await financeAddsUp(request, lg);
    await waitForCricketAuction(request, lg.league.slug, (x) => !!x.current?.releases?.confirmedAt, 40_000);
    const refund = b1.price + 100;
    expect((await financeAddsUp(request, lg))[A].refunded).toBe(refund);

    // The season's first match begins.
    await testDb()
      .update(cricketFixtures)
      .set({ startsAt: new Date(Date.now() - 60_000) })
      .where(and(eq(cricketFixtures.tournamentId, soonId), eq(cricketFixtures.fixtureNo, 1)));
    const start = await admin(request, lg, { action: "start", sessionId: lg.auction2 });
    expect(start.status).toBe(409);
    expect(start.body.error).toMatch(/season has started/);

    // Refused while Alpha's purse no longer covers its refund.
    const [state] = await testDb().select({ purse: cricketTeamState.purse }).from(cricketTeamState).where(eq(cricketTeamState.teamId, lg.teamId[A]));
    await testDb().update(cricketTeamState).set({ purse: refund - 1 }).where(eq(cricketTeamState.teamId, lg.teamId[A]));
    const spent = await admin(request, lg, { action: "delete", sessionId: lg.auction2 });
    expect(spent.status).toBe(409);
    expect(spent.body.error).toMatch(/Alpha XI already spent part of the release refund/);
    await testDb().update(cricketTeamState).set({ purse: state.purse }).where(eq(cricketTeamState.teamId, lg.teamId[A]));

    expect((await admin(request, lg, { action: "delete", sessionId: lg.auction2 })).status).toBe(200);
    expect(await squads(lg)).toEqual(squad);
    const after = await financeAddsUp(request, lg);
    expect(after[A]).toMatchObject({ purse: before[A].purse, spent: before[A].spent, refunded: 0, released: { count: 0, refund: 0 } });
    expect(await testDb().select().from(cricketReleases).where(eq(cricketReleases.leagueId, lg.league.id))).toEqual([]);
    const again = await admin(request, lg, { action: "create", type: "player", round: 2 });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/season has started/);
  });

  test("admin: a backup keeps Auction 2; reset brings the released retained player back; restore puts it all back", async ({ request }) => {
    const slug = main.league.slug;
    /** What reset and restore must get right, by codes and rounds so ids can change. */
    async function stateOf() {
      const db = testDb();
      const [sq, rel, money, sessions] = await Promise.all([
        db
          .select({ teamId: cricketSquadPlayers.teamId, code: cricketPlayers.code, price: cricketSquadPlayers.price, via: cricketSquadPlayers.acquiredVia, round: cricketAuctionSessions.round })
          .from(cricketSquadPlayers)
          .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketSquadPlayers.playerId))
          .leftJoin(cricketAuctionSessions, eq(cricketAuctionSessions.id, cricketSquadPlayers.sessionId))
          .where(eq(cricketSquadPlayers.leagueId, main.league.id)),
        db
          .select({ teamId: cricketReleases.teamId, code: cricketPlayers.code, status: cricketReleases.status, price: cricketReleases.price, refund: cricketReleases.refund, via: cricketReleases.acquiredVia })
          .from(cricketReleases)
          .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketReleases.playerId))
          .where(eq(cricketReleases.leagueId, main.league.id)),
        db.select().from(cricketTeamState).where(eq(cricketTeamState.leagueId, main.league.id)).orderBy(asc(cricketTeamState.teamId)),
        db.select({ type: cricketAuctionSessions.type, round: cricketAuctionSessions.round, status: cricketAuctionSessions.status }).from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, main.league.id)),
      ]);
      return {
        squads: sq.map((r) => `${r.teamId}:${r.code}:${r.price}:${r.via}:${r.round ?? "-"}`).sort(),
        releases: rel.map((r) => `${r.teamId}:${r.code}:${r.status}:${r.price}:${r.refund}:${r.via}`).sort(),
        money: money.map((m) => [m.teamId, m.purse, m.spent, m.refunded, m.penaltySlots]),
        sessions: sessions.map((x) => `${x.type}:${x.round}:${x.status}`).sort(),
      };
    }

    await apiSignInSuperadmin(request);
    const zip = await JSZip.loadAsync(await (await request.get(`/api/admin/${slug}/cricket/backup`)).body());
    expect(Object.keys(zip.files)).toContain("releases.xlsx");
    const backup = JSON.parse(await zip.file("backup.json")!.async("string"));
    expect(backup.version).toBe(3);
    expect(backup.sessions.find((x: { round: number }) => x.round === 2)).toMatchObject({ status: "completed", maxReleases: 2, releaseRefundPercent: 100 });
    expect(backup.releases).toHaveLength(3);
    const before = await stateOf();
    const taken = await request.post(`/api/admin/${slug}/cricket/backups`);
    expect(taken.status()).toBe(201);
    const snapId = (await taken.json()).backup.id;

    // Reset: every sale goes; the retained players stay — MI Player 1, released in Auction 2, comes back to Alpha.
    expect((await admin(request, main, { action: "reset" })).status).toBe(200);
    expect((await squads(main)).map((r) => `${r.teamId}:${r.code}:${r.price}:${r.via}`)).toEqual(
      [`${main.teamId[B]}:CSK1:80:retained`, `${main.teamId[A]}:MI1:100:retained`, `${main.teamId[A]}:MI2:0:retained`].sort((x, y) => x.split(":")[1].localeCompare(y.split(":")[1])),
    );
    const reset = await stateOf();
    expect(reset.releases).toEqual([]);
    expect(reset.sessions).toEqual([]);
    for (const [, purse, spent, refunded] of reset.money) expect([purse, spent, refunded]).toEqual([1000, 0, 0]);

    const restored = await request.post(`/api/admin/${slug}/cricket/restore`, { data: { backupId: snapId } });
    expect(restored.status(), await restored.text()).toBe(200);
    expect(await stateOf()).toEqual(before);
    await financeAddsUp(request, main);
  });

  test("browser: the console makes Auction 2; a team releases from its panel; the host room closes the releases", async ({ page, browser, request }) => {
    const lg = await readyLeague(request, futureId);
    const slug = lg.league.slug;
    const squad = await squads(lg);
    const mine = squad.filter((r) => r.teamId === lg.teamId[A]);
    const b1 = mine.find((r) => r.via === "auction")!;
    const other = mine.find((r) => r.playerId !== b1.playerId)!;
    /** MINI_CRICKET names: "MI3" is "MI Player 3". */
    const name = (code: string) => code.replace(/^([A-Z]+)(\d+)$/, "$1 Player $2");
    const refund = Math.floor(b1.price / 2);

    // The console: + Auction 2, with one release each for half the price.
    await uiSignInSuperadmin(page);
    await page.goto(`/admin/${slug}/cricket`);
    await page.getByRole("button", { name: "Auction", exact: true }).click();
    await page.getByRole("button", { name: "+ Auction 2", exact: true }).click();
    const form = page.getByRole("form", { name: "New Auction 2" });
    await expect(form.getByRole("group", { name: "Releases (Auction 2)" })).toBeVisible();
    await expect(form.getByText("Right to Match (RTM)")).toHaveCount(0);
    await form.getByLabel("Bid timer (seconds)").fill("4");
    await form.getByLabel("Releases per team").fill("1");
    await form.getByLabel("Refund (% of the price paid)").fill("50");
    await form.getByRole("button", { name: "Create Auction 2" }).click();
    await expect(page.getByText("Up to 1 release each · 50% of the price back · releases close at the start", { exact: false })).toBeVisible();
    const s = await cricketAuctionState(request, slug);
    expect(s.current).toMatchObject({ round: 2, status: "pending", releases: { maxReleases: 1, refundPercent: 50, closeAt: null, confirmedAt: null } });
    lg.auction2 = s.current!.sessionId;

    // Alpha, in the room: mark, keep, mark again — one at most.
    const teamCtx = await browser.newContext({ baseURL });
    const team = await teamCtx.newPage();
    await uiSignInTeam(team, slug, A);
    await team.goto(`/${slug}/cricket/auction`);
    const panel = team.getByRole("region", { name: "Your releases for Auction 2" });
    await expect(panel).toContainText("0 of 1 marked", { timeout: 60_000 });
    await expect(panel).toContainText(`releasing him gives ${formatLakhs(refund)} back (50% of ${formatLakhs(b1.price)})`);
    await panel.getByRole("button", { name: `Release ${name(b1.code)}` }).click();
    await expect(panel).toContainText("1 of 1 marked");
    await expect(panel.getByRole("button", { name: `Release ${name(other.code)}` })).toBeDisabled();
    await panel.getByRole("button", { name: `Keep ${name(b1.code)}` }).click();
    await expect(panel).toContainText("0 of 1 marked");
    await panel.getByRole("button", { name: `Release ${name(b1.code)}` }).click();
    await expect(panel).toContainText("1 of 1 marked");
    expect((await releasesOf(request, lg, A)).releases).toEqual([expect.objectContaining({ playerId: b1.playerId, status: "pending", refund })]);

    // The host room shows Alpha's mark, and closes the releases.
    page.on("dialog", (d) => void d.accept());
    await page.goto(`/admin/${slug}/cricket/auction`);
    const overview = page.getByRole("region", { name: "Auction 2 releases" });
    await expect(overview).toContainText(`Alpha XI · 1 of 1 marked: ${name(b1.code)}`, { timeout: 60_000 });
    await overview.getByRole("button", { name: "Close releases now" }).click();
    await expect(overview).toContainText(`Alpha XI: ${name(b1.code)} (${formatLakhs(refund)} back)`, { timeout: 20_000 });
    expect((await financeAddsUp(request, lg))[A].refunded).toBe(refund);
    expect((await turnEvents(lg.auction2, "releases-confirmed")).map((e) => e.by)).toEqual(["admin"]);

    // Alpha's room and the squads page show what was released.
    await expect(team.getByRole("region", { name: "Released for Auction 2" })).toContainText(`Alpha XI: ${name(b1.code)} (${formatLakhs(refund)} back)`, { timeout: 30_000 });
    await expect(panel).toContainText(`${formatLakhs(refund)} came back to your purse`);
    await team.goto(`/${slug}/cricket/squads`);
    await expect(team.getByText("Released for Auction 2")).toBeVisible({ timeout: 30_000 });
    await teamCtx.close();
  });
});
