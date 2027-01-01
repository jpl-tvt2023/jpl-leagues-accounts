/**
 * RTM (Right to Match), IPL 2025 style, through the real API. In a carried-over Simple league, the
 * team that released a player last season (the carry-over's Released sheet) may match the winning
 * bid with an RTM card; with the final raise on, the highest bidder then gets one raise, and the
 * holder may match again.
 *
 * Covered: the settings (only with released players, only for the player auction, in range,
 * editable before the start); the offer, the final raise and the rematch, with a late bid and bad
 * raises refused; no offer when the holder has no card, leads, or can't pay; each phase's clock
 * running out; undo and move giving the card back; the host deciding for a team; two decisions at
 * once; no redeeming while the money is promised; cards counted on a Match; the final raise off;
 * finance adding up; and, in the browser, the console's settings form and the room's Match and
 * "Don't raise" buttons.
 *
 * Run with: npm run test:e2e -- tests/league-types/cricket-rtm.spec.ts
 */

import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { and, eq, sql } from "drizzle-orm";
import {
  apiSignInSuperadmin,
  apiSignInTeam,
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
  type CricketAuctionSnapshot,
  type CricketLeagueRef,
} from "../harness";
import { cricketAuctionLots, cricketAuctionTurnEvents, cricketPlayers, cricketTeamPenalties, cricketTeamState } from "../../src/lib/db/schema-cricket";
import { nextMinBid } from "../../src/lib/sports/cricket/auction/rules";
import { formatLakhs } from "../../src/lib/format/currency";

type Row = Record<string, string | number>;

/** Simple squads of 4 to 8, so a team can buy plenty here. */
const RULES = { minSize: 4, maxSize: 8, roleMin: { WK: 0, BAT: 0, AR: 0, BOWL: 0 }, roleMax: { WK: null, BAT: null, AR: null, BOWL: null }, maxPerRealTeam: null, maxOverseas: null };
const NAMES = ["Alpha XI", "Bravo XI", "Charlie XI", "Delta XI"];
/** Team indexes (the league's Team 1–4, renamed by the carry-over). */
const A = 1, B = 2, C = 3, D = 4;
/** RTM clocks long enough for a few calls per phase; the bid timer short. */
const TIMERS = { bidTimerSeconds: 4, nominationTimeoutSeconds: 60, intermissionSeconds: 3, rtmSeconds: 8, rtmRaiseSeconds: 8 };

interface RtmLeague {
  league: CricketLeagueRef;
  sessionId: string;
  /** Team index → team id. */
  teamId: Record<number, string>;
}

test.describe.serial("cricket: RTM (Right to Match)", () => {
  test.setTimeout(240_000);
  let tournamentId = "";
  let baseURL = "";
  const playerId = new Map<string, number>();
  /** One card each, used when the team gets the player; final raise on. */
  let main: RtmLeague;
  const lots: Record<string, string> = {};

  /** A Simple league carried over with these purses and Released rows, and each team's person. */
  async function carriedOver(request: APIRequestContext, purses: number[], released: Row[]): Promise<RtmLeague> {
    await apiSignInSuperadmin(request);
    const league = await createCricketAuctionLeague(request, { tournamentId, format: "cricket-simple", settings: { squadRules: RULES } });
    const teams = NAMES.map((team, i) => ({ league_team: `Team ${i + 1}`, team, purse_left: purses[i] }));
    const saved = await commitCarryOver(request, league.slug, { teams, squads: [], released, topUp: 0 });
    expect(saved.counts).toMatchObject({ released: released.length });
    const teamId: Record<number, string> = {};
    for (let i = 1; i <= 4; i++) teamId[i] = (await ensureTeamPerson(league.slug, i)).teamId;
    return { league, sessionId: "", teamId };
  }

  async function startSession(request: APIRequestContext, lg: RtmLeague, settings: Record<string, unknown>) {
    const created = await cricketAuctionAdmin(request, lg.league.slug, { action: "create", type: "player", ...TIMERS, ...settings });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    lg.sessionId = created.body.sessionId;
    expect((await cricketAuctionAdmin(request, lg.league.slug, { action: "start", sessionId: lg.sessionId })).status).toBe(200);
  }

  const state = (request: APIRequestContext, lg: RtmLeague) => cricketAuctionState(request, lg.league.slug);
  const team = (s: CricketAuctionSnapshot, lg: RtmLeague, index: number) => s.teams.find((t) => t.id === lg.teamId[index])!;

  async function bid(request: APIRequestContext, lg: RtmLeague, index: number, amount: number, lotId?: string) {
    await apiSignInTeam(request, lg.league.slug, index);
    const res = await request.post("/api/cricket/auction/bid", { data: { league: lg.league.slug, lotId, amount } });
    return { status: res.status(), body: await res.json() };
  }

  async function decide(request: APIRequestContext, lg: RtmLeague, index: number, lotId: string, decision: string, amount?: number) {
    await apiSignInTeam(request, lg.league.slug, index);
    const res = await request.post("/api/cricket/auction/rtm", { data: { league: lg.league.slug, lotId, decision, amount } });
    return { status: res.status(), body: await res.json() };
  }

  async function redeem(request: APIRequestContext, lg: RtmLeague, index: number) {
    await apiSignInTeam(request, lg.league.slug, index);
    const res = await request.post("/api/cricket/auction/redeem", { data: { league: lg.league.slug } });
    return { status: res.status(), body: await res.json() };
  }

  /**
   * At the next nomination window, nominate `code` for whoever's turn it is, then have `bidder`
   * lead at `amount` or more. When the bidder opened it, another team (not the holder) bids first.
   */
  async function openLot(request: APIRequestContext, lg: RtmLeague, code: string, who: { bidder: number; holder: number; amount?: number }): Promise<string> {
    const slug = lg.league.slug;
    await apiSignInSuperadmin(request);
    await waitForCricketAuction(request, slug, (s) => !!s.current?.nominationDeadline && !s.current.lot && !s.current.intermissionUntil);
    const nom = await cricketAuctionAdmin(request, slug, { action: "nominate", sessionId: lg.sessionId, playerId: playerId.get(code) });
    expect(nom.status, JSON.stringify(nom.body)).toBe(200);
    let lot = (await state(request, lg)).current!.lot!;
    if (lot.currentHighBidderId === lg.teamId[who.bidder]) {
      const other = [A, B, C, D].find((i) => i !== who.bidder && i !== who.holder)!;
      const first = await bid(request, lg, other, lot.nextMinBid, lot.id);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      lot = (await state(request, lg)).current!.lot!;
    }
    const lead = await bid(request, lg, who.bidder, Math.max(who.amount ?? 0, lot.nextMinBid), lot.id);
    expect(lead.status, JSON.stringify(lead.body)).toBe(200);
    lots[code] = lot.id;
    return lot.id;
  }

  const waitForPhase = (request: APIRequestContext, lg: RtmLeague, phase: "offer" | "raise" | "rematch") =>
    waitForCricketAuction(request, lg.league.slug, (s) => s.current?.lot?.rtm?.phase === phase, 30_000);
  const waitSold = (request: APIRequestContext, lg: RtmLeague, lotId: string) => waitForCricketAuction(request, lg.league.slug, (s) => s.sales.some((x) => x.lotId === lotId), 40_000);

  async function lotRow(lotId: string) {
    const [row] = await testDb()
      .select({
        status: cricketAuctionLots.status,
        teamId: cricketAuctionLots.currentHighBidderId,
        price: cricketAuctionLots.currentHighBid,
        wonVia: cricketAuctionLots.wonVia,
        rtmTeamId: cricketAuctionLots.rtmTeamId,
        rtmMatched: cricketAuctionLots.rtmMatched,
        rtmPhase: cricketAuctionLots.rtmPhase,
      })
      .from(cricketAuctionLots)
      .where(eq(cricketAuctionLots.id, lotId));
    return row;
  }

  async function turnEvents(lg: RtmLeague, event: string): Promise<Array<Record<string, unknown> & { teamId: string | null }>> {
    const rows = await testDb()
      .select({ teamId: cricketAuctionTurnEvents.teamId, detail: cricketAuctionTurnEvents.detail })
      .from(cricketAuctionTurnEvents)
      .where(and(eq(cricketAuctionTurnEvents.sessionId, lg.sessionId), eq(cricketAuctionTurnEvents.event, event)));
    return rows.map((r) => ({ teamId: r.teamId, ...(JSON.parse(r.detail ?? "{}") as Record<string, unknown>) }));
  }

  async function expectFinanceAddsUp(request: APIRequestContext, lg: RtmLeague) {
    await apiSignInSuperadmin(request);
    const fin = await (await request.get(`/api/admin/${lg.league.slug}/cricket/finance`)).json();
    for (const row of fin.rows) {
      expect(row.players.spent + row.penalties.redemptionSpent, row.name).toBe(row.spent);
      expect(row.spent + row.purse, row.name).toBe(row.openingPurse);
    }
  }

  test.beforeAll(async ({ request }, testInfo) => {
    baseURL = String(testInfo.project.use.baseURL ?? "");
    await apiSignInSuperadmin(request);
    tournamentId = (await seedMiniTournament(request, uniqueSlug("rtm"))).id;
    const rows = await testDb().select({ id: cricketPlayers.id, code: cricketPlayers.code }).from(cricketPlayers).where(eq(cricketPlayers.tournamentId, tournamentId));
    for (const r of rows) playerId.set(r.code, r.id);
  });

  test("admin: RTM settings — only with released players, only for the player auction, in range; edited until the start", async ({ request }) => {
    // A league with nobody released has no Right to Match to use.
    await apiSignInSuperadmin(request);
    const plain = await createCricketAuctionLeague(request, { tournamentId });
    const franchise = await cricketAuctionAdmin(request, plain.slug, { action: "create", type: "franchise", rtmCards: 1 });
    expect(franchise.status).toBe(400);
    expect(franchise.body.error).toMatch(/only for the player auction/);
    const noRights = await cricketAuctionAdmin(request, plain.slug, { action: "create", type: "player", rtmCards: 1 });
    expect(noRights.status).toBe(400);
    expect(noRights.body.error).toMatch(/Released sheet/);

    main = await carriedOver(request, [800, 800, 800, 350], [
      { team: "Alpha XI", player_name: "MI Player 2" },
      { team: "Alpha XI", player_name: "MI Player 3" },
      { team: "Bravo XI", player_name: "CSK Player 2" },
      { team: "Bravo XI", player_name: "KKR Player 2" },
      { team: "Charlie XI", player_name: "CSK Player 3" },
      { team: "Charlie XI", player_name: "RCB Player 2" },
      { team: "Delta XI", player_name: "RCB Player 3" },
    ]);
    const slug = main.league.slug;
    for (const bad of [{ rtmCards: 26 }, { rtmCards: 1, rtmSeconds: 4 }, { rtmCards: 1, rtmRaiseSeconds: 121 }, { rtmCards: 1, rtmCardUse: "bid" }, { rtmCards: 1, rtmFinalRaise: "yes" }]) {
      const res = await cricketAuctionAdmin(request, slug, { action: "create", type: "player", ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const created = await cricketAuctionAdmin(request, slug, { action: "create", type: "player", ...TIMERS, rtmCards: 2 });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    main.sessionId = created.body.sessionId;
    let s = await state(request, main);
    expect(s.current!.rtm).toEqual({ cards: 2, finalRaise: true, seconds: 8, raiseSeconds: 8, cardUse: "win" });

    // Edited before the start: one card each. A bad edit changes nothing.
    expect((await cricketAuctionAdmin(request, slug, { action: "update", sessionId: main.sessionId, rtmCards: 1 })).status).toBe(200);
    expect((await cricketAuctionAdmin(request, slug, { action: "update", sessionId: main.sessionId, rtmSeconds: 500 })).status).toBe(400);
    s = await state(request, main);
    expect(s.current!.rtm).toMatchObject({ cards: 1, seconds: 8 });
    expect(s.teams.map((t) => t.rtmCardsLeft)).toEqual([1, 1, 1, 1]);
    expect(s.rtmRights).toHaveLength(7);
    expect(s.rtmRights).toContainEqual({ playerId: playerId.get("MI2"), teamId: main.teamId[A] });
    const admin = await (await request.get(`/api/admin/${slug}/cricket/auction`)).json();
    expect(admin.setup).toMatchObject({ rtmRights: 7, bidTimerSeconds: 20, nominationTimeoutSeconds: 60, squadMax: 8 });

    // The team routes the lots below race their clocks through, compiled now.
    expect((await decide(request, main, A, "none", "maybe")).status).toBe(400);
    expect((await redeem(request, main, A)).status).toBe(400);

    expect((await cricketAuctionAdmin(request, slug, { action: "start", sessionId: main.sessionId })).status).toBe(200);
    const started = await cricketAuctionAdmin(request, slug, { action: "update", sessionId: main.sessionId, rtmCards: 3 });
    expect(started.status).toBe(400);

    // Another league's console can't reach into this session: nominating or deciding for it there
    // is "not found", and no lot opens.
    await waitForCricketAuction(request, slug, (x) => !!x.current?.nominationDeadline);
    const foreignNominate = await cricketAuctionAdmin(request, plain.slug, { action: "nominate", sessionId: main.sessionId, playerId: playerId.get("MI1") });
    expect(foreignNominate.status).toBe(404);
    const foreignRtm = await cricketAuctionAdmin(request, plain.slug, { action: "rtm", sessionId: main.sessionId, lotId: "none", decision: "pass" });
    expect(foreignRtm.status).toBe(404);
    expect((await state(request, main)).current!.lot).toBeNull();
  });

  test("team: the holder is offered the Right to Match — a late bid is refused; match, a final raise, match again: sold via RTM", async ({ request }) => {
    const slug = main.league.slug;
    const lotId = await openLot(request, main, "MI2", { bidder: B, holder: A });
    let s = await state(request, main);
    expect(s.current!.lot!.rtm).toMatchObject({ holderTeamId: main.teamId[A], holderCardsLeft: 1, holderCanMatch: true });

    // Money promised to the open lot can't go on a penalty slot: not while leading it, nor while
    // holding its player's right.
    const db = testDb();
    for (const index of [A, B]) {
      await db.insert(cricketTeamPenalties).values({ id: randomUUID(), leagueId: main.league.id, teamId: main.teamId[index], sessionId: main.sessionId });
      await db.update(cricketTeamState).set({ penaltySlots: sql`${cricketTeamState.penaltySlots} + 1` }).where(eq(cricketTeamState.teamId, main.teamId[index]));
    }
    const leading = await redeem(request, main, B);
    expect(leading.status).toBe(409);
    expect(leading.body.error).toMatch(/highest bidder/);
    const holding = await redeem(request, main, A);
    expect(holding.status).toBe(409);
    expect(holding.body.error).toMatch(/Right to Match/);

    s = await waitForPhase(request, main, "offer");
    const price = s.current!.lot!.currentHighBid;
    expect(s.current!.lot!.currentHighBidderId).toBe(main.teamId[B]);
    expect(team(s, main, C).canBid).toBe(false);
    // Bidding is over, and the offer is the holder's alone.
    const late = await bid(request, main, C, price + 50, lotId);
    expect(late.status).toBe(400);
    expect(late.body.error).toMatch(/Right to Match/);
    expect((await decide(request, main, B, lotId, "match")).status).toBe(403);
    expect((await decide(request, main, A, lotId, "raise", price + 50)).status).toBe(409);
    const matched = await decide(request, main, A, lotId, "match");
    expect(matched.status, JSON.stringify(matched.body)).toBe(200);
    expect(matched.body).toMatchObject({ outcome: "phase", phase: "raise" });

    // The final raise is the highest bidder's: whole lakhs, from the next step up to its max.
    s = await state(request, main);
    expect(s.current!.lot!.rtm).toMatchObject({ phase: "raise", raiseMin: nextMinBid(price) });
    const max = team(s, main, B).maxBid;
    expect((await decide(request, main, A, lotId, "raise", price + 50)).status).toBe(403);
    expect((await decide(request, main, B, lotId, "match")).status).toBe(409);
    for (const amount of [price, nextMinBid(price) - 1, price + 50.5, max + 25]) {
      const r = await decide(request, main, B, lotId, "raise", amount);
      expect(r.status, String(amount)).toBe(400);
    }
    const raise = price + 50;
    const raised = await decide(request, main, B, lotId, "raise", raise);
    expect(raised.body).toMatchObject({ outcome: "phase", phase: "rematch" });
    const again = await decide(request, main, A, lotId, "match");
    expect(again.body).toMatchObject({ outcome: "sold" });

    // Alpha has him at the raise, through RTM, and its only card is used.
    s = await state(request, main);
    expect(s.sales[0]).toMatchObject({ lotId, teamId: main.teamId[A], price: raise, viaRtm: true });
    expect(s.current!.lastOutcome).toMatchObject({ type: "sold", teamId: main.teamId[A], price: raise, viaRtm: true });
    expect(team(s, main, A)).toMatchObject({ rtmCardsLeft: 0, purse: 800 - raise });
    expect(await lotRow(lotId)).toMatchObject({ status: "sold", teamId: main.teamId[A], price: raise, wonVia: "rtm", rtmTeamId: main.teamId[A], rtmMatched: true, rtmPhase: null });
    const feed = await (await request.get(`/api/cricket/auction/feed?league=${slug}`)).json();
    expect(feed.lots[0]).toMatchObject({ id: lotId, status: "sold", viaRtm: true, teamId: main.teamId[A], price: raise });
    expect(feed.lots[0].logs.map((l: { type: string }) => l.type).slice(-4)).toEqual(["rtm-match", "rtm-raise", "rtm-match", "sold"]);

    // The lot closed: now both may redeem.
    expect((await redeem(request, main, A)).status).toBe(200);
    expect((await redeem(request, main, B)).status).toBe(200);
  });

  test("team: no card left, the holder leading, or a holder who can't pay — no offer, a straight sale", async ({ request }) => {
    // Alpha used its only card on MI2: MI3 sells to the highest bidder.
    let lotId = await openLot(request, main, "MI3", { bidder: C, holder: A });
    let s = await state(request, main);
    expect(s.current!.lot!.rtm).toMatchObject({ holderTeamId: main.teamId[A], holderCardsLeft: 0 });
    await waitSold(request, main, lotId);
    expect(await lotRow(lotId)).toMatchObject({ status: "sold", teamId: main.teamId[C], wonVia: "bid", rtmTeamId: null });

    // Bravo holds CSK2's right and wins the bidding outright: no card used.
    lotId = await openLot(request, main, "CSK2", { bidder: B, holder: B });
    s = await waitSold(request, main, lotId);
    expect(await lotRow(lotId)).toMatchObject({ teamId: main.teamId[B], wonVia: "bid", rtmTeamId: null });
    expect(team(s, main, B).rtmCardsLeft).toBe(1);

    // Delta holds RCB3's right but can't pay ₹2.5 Cr and still complete its squad.
    lotId = await openLot(request, main, "RCB3", { bidder: C, holder: D, amount: 250 });
    s = await state(request, main);
    expect(s.current!.lot!.rtm).toMatchObject({ holderTeamId: main.teamId[D], holderCanMatch: false });
    await waitSold(request, main, lotId);
    expect(await lotRow(lotId)).toMatchObject({ teamId: main.teamId[C], price: 250, wonVia: "bid", rtmTeamId: null });

    const notOffered = await turnEvents(main, "rtm-not-offered");
    expect(notOffered.map((e) => [e.name, e.teamId, e.reason])).toEqual(
      expect.arrayContaining([
        ["MI Player 3", main.teamId[A], "no-cards"],
        ["RCB Player 3", main.teamId[D], "cant-afford"],
      ]),
    );
    expect((await turnEvents(main, "rtm-offered")).map((e) => e.name)).toEqual(["MI Player 2"]);
  });

  test("team: the clocks — an offer nobody answers sells to the bidder; a final raise nobody makes goes to the holder", async ({ request }) => {
    let lotId = await openLot(request, main, "CSK3", { bidder: A, holder: C });
    await waitForPhase(request, main, "offer");
    await waitSold(request, main, lotId);
    expect(await lotRow(lotId)).toMatchObject({ teamId: main.teamId[A], wonVia: "bid", rtmTeamId: main.teamId[C], rtmMatched: false });
    const feed = await (await request.get(`/api/cricket/auction/feed?league=${main.league.slug}`)).json();
    expect(feed.events).toContainEqual(expect.objectContaining({ event: "rtm-timeout", teamId: main.teamId[C], detail: expect.objectContaining({ name: "CSK Player 3", phase: "offer" }) }));

    lotId = await openLot(request, main, "RCB2", { bidder: A, holder: C });
    let s = await waitForPhase(request, main, "offer");
    const price = s.current!.lot!.currentHighBid;
    expect((await decide(request, main, C, lotId, "match")).status).toBe(200);
    await waitForPhase(request, main, "raise");
    s = await waitSold(request, main, lotId);
    expect(await lotRow(lotId)).toMatchObject({ teamId: main.teamId[C], price, wonVia: "rtm", rtmMatched: true });
    expect(team(s, main, C).rtmCardsLeft).toBe(0);
  });

  test("admin: undoing or moving a Right to Match sale gives the card back", async ({ request }) => {
    const slug = main.league.slug;
    let s = await state(request, main);
    const alphaPurse = team(s, main, A).purse;
    const [mi2] = await testDb().select({ price: cricketAuctionLots.currentHighBid }).from(cricketAuctionLots).where(eq(cricketAuctionLots.id, lots.MI2));
    expect((await cricketAuctionAdmin(request, slug, { action: "undo-sale", lotId: lots.MI2 })).status).toBe(200);
    s = await state(request, main);
    expect(team(s, main, A)).toMatchObject({ rtmCardsLeft: 1, purse: alphaPurse + mi2.price });

    const moved = await cricketAuctionAdmin(request, slug, { action: "transfer-sale", lotId: lots.RCB2, toTeamId: main.teamId[B] });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    s = await state(request, main);
    expect(team(s, main, C).rtmCardsLeft).toBe(1);
    expect(await lotRow(lots.RCB2)).toMatchObject({ teamId: main.teamId[B], wonVia: "bid", rtmMatched: false });
  });

  test("admin: the host decides for the team it's waiting on; two decisions at once — one lands, one is refused", async ({ request, playwright }) => {
    const slug = main.league.slug;
    // MI2 is back in the pool and Alpha has its card back. The host answers every phase.
    let lotId = await openLot(request, main, "MI2", { bidder: D, holder: A });
    const s = await waitForPhase(request, main, "offer");
    const price = s.current!.lot!.currentHighBid;
    const host = (id: string, decision: string, amount?: number) => cricketAuctionAdmin(request, slug, { action: "rtm", sessionId: main.sessionId, lotId: id, decision, amount });
    expect((await host(lotId, "match")).body).toMatchObject({ outcome: "phase", phase: "raise" });
    expect((await host(lotId, "raise", nextMinBid(price))).body).toMatchObject({ outcome: "phase", phase: "rematch" });
    expect((await host(lotId, "pass")).body).toMatchObject({ outcome: "sold" });
    expect(await lotRow(lotId)).toMatchObject({ teamId: main.teamId[D], price: nextMinBid(price), wonVia: "bid", rtmMatched: true });
    // A card is used only when the team gets him.
    expect(team(await state(request, main), main, A).rtmCardsLeft).toBe(1);
    const decided = await turnEvents(main, "rtm-decided");
    expect(decided.filter((e) => e.lotId === lotId).map((e) => e.decision)).toEqual(expect.arrayContaining(["match", "raise", "pass"]));

    // Bravo says Match as the host says Let go: exactly one lands.
    lotId = await openLot(request, main, "KKR2", { bidder: C, holder: B });
    await waitForPhase(request, main, "offer");
    const other = await playwright.request.newContext({ baseURL });
    await apiSignInSuperadmin(other);
    await apiSignInTeam(request, slug, B);
    const [byTeam, byHost] = await Promise.all([
      request.post("/api/cricket/auction/rtm", { data: { league: slug, lotId, decision: "match" } }),
      other.post(`/api/admin/${slug}/cricket/auction`, { data: { action: "rtm", sessionId: main.sessionId, lotId, decision: "pass" } }),
    ]);
    expect([byTeam.status(), byHost.status()].sort()).toEqual([200, 409]);
    await other.dispose();
    // After a Match, the host keeps the price for the bidder.
    if (byTeam.status() === 200) expect((await host(lotId, "keep")).body).toMatchObject({ outcome: "sold" });
    await waitSold(request, main, lotId);
    const row = await lotRow(lotId);
    expect(row.teamId).toBe(byTeam.status() === 200 ? main.teamId[B] : main.teamId[C]);
  });

  test("admin: finance adds up after RTM sales, a redeemed penalty, an undo and a move", async ({ request }) => {
    await expectFinanceAddsUp(request, main);
  });

  test("team: card used on a Match — it counts even when the final raise takes him, so the next has no offer", async ({ request }) => {
    const lg = await carriedOver(request, [300, 800, 800, 800], [
      { team: "Alpha XI", player_name: "MI Player 2" },
      { team: "Alpha XI", player_name: "MI Player 3" },
    ]);
    await startSession(request, lg, { rtmCards: 1, rtmCardUse: "match" });
    let lotId = await openLot(request, lg, "MI2", { bidder: B, holder: A });
    let s = await waitForPhase(request, lg, "offer");
    const price = s.current!.lot!.currentHighBid;
    expect((await decide(request, lg, A, lotId, "match")).body).toMatchObject({ outcome: "phase", phase: "raise" });
    // Bravo raises past what Alpha can pay (₹3 Cr less three more players): Bravo has him at once.
    s = await state(request, lg);
    const over = team(s, lg, A).maxBid + 50;
    expect(over).toBeGreaterThan(nextMinBid(price));
    expect((await decide(request, lg, B, lotId, "raise", over)).body).toMatchObject({ outcome: "sold" });
    expect(await lotRow(lotId)).toMatchObject({ teamId: lg.teamId[B], price: over, wonVia: "bid", rtmTeamId: lg.teamId[A], rtmMatched: true });
    s = await state(request, lg);
    expect(team(s, lg, A).rtmCardsLeft).toBe(0);

    lotId = await openLot(request, lg, "MI3", { bidder: C, holder: A });
    await waitSold(request, lg, lotId);
    expect(await lotRow(lotId)).toMatchObject({ teamId: lg.teamId[C], wonVia: "bid", rtmTeamId: null });
    expect((await turnEvents(lg, "rtm-not-offered")).map((e) => e.reason)).toEqual(["no-cards"]);
    await expectFinanceAddsUp(request, lg);
  });

  test("browser: the console sets RTM up and edits it; in the room the holder clicks Match and the bidder doesn't raise", async ({ page, browser, request }) => {
    const lg = await carriedOver(request, [800, 800, 800, 800], [{ team: "Alpha XI", player_name: "MI Player 2" }]);
    const slug = lg.league.slug;

    // The console: a new auction with RTM (the league has released players), then an edit.
    await uiSignInSuperadmin(page);
    await page.goto(`/admin/${slug}/cricket`);
    await page.getByRole("button", { name: "Auction", exact: true }).click();
    await page.getByRole("button", { name: "+ Auction", exact: true }).click();
    let form = page.getByRole("form", { name: "New auction" });
    await form.getByLabel("Bid timer (seconds)").fill("10");
    await form.getByLabel("Between lots (seconds)").fill("8");
    await form.getByLabel("RTM cards per team").fill("2");
    await form.getByLabel("RTM decision time (seconds)").fill("30");
    await form.getByLabel("Final-raise time (seconds)").fill("30");
    await form.getByRole("button", { name: "Create auction" }).click();
    await expect(page.getByText("RTM 2 cards each (decide 30s, final raise 30s, a card is used when the team gets the player)", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Edit settings" }).click();
    form = page.getByRole("form", { name: "Auction settings" });
    await form.getByLabel("RTM cards per team").fill("1");
    await form.getByLabel("A card is used").selectOption("match");
    await form.getByRole("button", { name: "Save settings" }).click();
    await expect(page.getByText("RTM 1 card each (decide 30s, final raise 30s, a card is used on a Match)", { exact: false })).toBeVisible();
    const pending = (await state(request, lg)).current!;
    expect(pending).toMatchObject({ bidTimerSeconds: 10, intermissionSeconds: 8, rtm: { cards: 1, finalRaise: true, seconds: 30, raiseSeconds: 30, cardUse: "match" } });
    lg.sessionId = pending.sessionId;
    expect((await cricketAuctionAdmin(request, slug, { action: "start", sessionId: lg.sessionId })).status).toBe(200);

    // Alpha (the holder) and Bravo (the bidder) each in a browser of their own, in the room.
    const holderCtx = await browser.newContext({ baseURL });
    const bidderCtx = await browser.newContext({ baseURL });
    const holder = await holderCtx.newPage();
    const bidder = await bidderCtx.newPage();
    for (const [p, index] of [[holder, A], [bidder, B]] as const) {
      await uiSignInTeam(p, slug, index);
      await p.goto(`/${slug}/cricket/auction`);
      await expect(p.getByRole("heading", { name: "Auction", exact: true })).toBeVisible({ timeout: 60_000 });
    }
    const box = (p: Page) => p.getByRole("group", { name: "Right to Match" });

    const lotId = await openLot(request, lg, "MI2", { bidder: B, holder: A });
    await expect(holder.getByText(/You hold his Right to Match/)).toBeVisible({ timeout: 15_000 });
    const s = await waitForPhase(request, lg, "offer");
    const price = formatLakhs(s.current!.lot!.currentHighBid);
    await expect(box(bidder)).toContainText("Waiting for Alpha XI's Right to Match decision", { timeout: 15_000 });
    await box(holder).getByRole("button", { name: `Match ${price}` }).click();
    await expect(box(holder)).toContainText("Waiting for Bravo XI's final raise", { timeout: 15_000 });
    await box(bidder).getByRole("button", { name: /Don't raise/ }).click();

    // Sold to the holder through RTM: the pause says so in both rooms.
    for (const p of [holder, bidder]) {
      const sold = p.getByRole("status").filter({ hasText: "SOLD" });
      await expect(sold).toBeVisible({ timeout: 15_000 });
      await expect(sold).toContainText("Alpha XI");
      await expect(sold).toContainText("Right to Match");
    }
    expect(await lotRow(lotId)).toMatchObject({ teamId: lg.teamId[A], wonVia: "rtm", rtmMatched: true });
    await holderCtx.close();
    await bidderCtx.close();
  });

  test("team: with the final raise off, Match buys him at once", async ({ request }) => {
    const lg = await carriedOver(request, [800, 800, 800, 800], [{ team: "Alpha XI", player_name: "MI Player 2" }]);
    await startSession(request, lg, { rtmCards: 1, rtmFinalRaise: false });
    const lotId = await openLot(request, lg, "MI2", { bidder: B, holder: A });
    const s = await waitForPhase(request, lg, "offer");
    const price = s.current!.lot!.currentHighBid;
    expect((await decide(request, lg, A, lotId, "match")).body).toMatchObject({ outcome: "sold" });
    expect(await lotRow(lotId)).toMatchObject({ teamId: lg.teamId[A], price, wonVia: "rtm", rtmMatched: true });
    await expectFinanceAddsUp(request, lg);
  });
});
