/**
 * GET  /api/admin/[leagueId]/cricket/auction — the room snapshot plus admin extras (turn events,
 *      squads still short of the minimum), the league's slug and name, `setup` for new sessions:
 *      { rtmRights (how many players carry a Right to Match — RTM needs at least one),
 *        bidTimerSeconds, nominationTimeoutSeconds (the league's defaults), squadMax (the most
 *        releases per team), firstMatchAt (ISO; null before fixtures), auction2Blocked (why
 *        Auction 2 can't be created now, or null) },
 *      and `auction2`: { auction2 (its release window, or null), releases (every team's marks and
 *      confirmed releases) } — the console's view; the room's snapshot never has the marks.
 *      ?extras=1 — only { league, sessionId, events, short, auction2 } (auction2 as above while
 *      Auction 2 is the room's session, else null): no snapshot, no clock tick (the host room polls
 *      this; its live state comes from the room's stream).
 * POST /api/admin/[leagueId]/cricket/auction — { action, … }:
 *        create { type, round?: 1 | 2, scheduledAt?, bidTimerSeconds?, nominationTimeoutSeconds?,
 *          intermissionSeconds?, rtmCards?, rtmFinalRaise?, rtmSeconds?, rtmRaiseSeconds?,
 *          rtmCardUse?: "win" | "match", and for Auction 2 (round 2, a player session):
 *          maxReleases?, releaseRefundPercent?, releasesCloseAt?: ISO | null }
 *        update { sessionId, …the same timers, RTM and release fields } (before the start — the
 *          release fields until the releases are confirmed; fields left out stay)
 *        release { teamId, playerId, mark: boolean } — mark (or cancel) a team's release for Auction 2
 *        close-releases { sessionId } — confirm Auction 2's releases now, ahead of its deadline or start
 *        schedule { sessionId, scheduledAt } · delete { sessionId } · start / pause / resume { sessionId }
 *        set-order { sessionId, teamIds: string[] | null } (before the start: every team once, or
 *          null for an order drawn at random at the start)
 *        complete { sessionId, force? } · cancel-lot { sessionId } · undo-sale { lotId }
 *        transfer-sale { lotId, toTeamId, price? } (price defaults to the sale price)
 *        grant-turn { sessionId, teamId, position?: "front" | "back" } · dequeue-makeup { sessionId, index? | teamId? }
 *        set-nominator { sessionId, direction?: "back" | "forward" | teamId? } (paused, no open lot)
 *        nominate { sessionId, playerId | cricketTeamId } · reset · simulate (superadmin only)
 *        rtm { sessionId, lotId, decision: "match" | "pass" | "raise" | "keep", amount? } — the host
 *          makes the open lot's Right to Match decision for whichever team it's waiting on
 *
 * League admins and the superadmin may run a cricket league's auction. Every action is scoped to this
 * league: a session, lot or team of another league is refused as not found.
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthorizedLeagueId } from "@/lib/league-auth";
import { isSuperAdmin } from "@/lib/privilege";
import { eq } from "drizzle-orm";
import { db, cricketAuctionSessions } from "@/lib/db";
import { buildAuctionSnapshot, pickCurrent } from "@/lib/sports/cricket/auction/snapshot";
import { decideRtm, getSession, nominateLot, tick } from "@/lib/sports/cricket/auction/engine";
import { parseRtmDecision } from "@/lib/sports/cricket/auction/rtm";
import { auction2Block, sortSessions } from "@/lib/sports/cricket/auction/rounds";
import { closeReleasesNow, firstMatchAt, releasesView, setRelease } from "@/lib/sports/cricket/auction/releases";
import {
  cancelOpenLot,
  completeSession,
  createSession,
  deletePendingSession,
  dequeueMakeupTurn,
  grantMakeupTurn,
  pauseSession,
  recentTurnEvents,
  resetAuction,
  resumeSession,
  rtmRightsCount,
  scheduleSession,
  setNominator,
  setPlannedOrder,
  shortSquads,
  simulateAuction,
  startSession,
  transferSale,
  undoSale,
  updatePendingSession,
} from "@/lib/sports/cricket/auction/actions";
import { requireCricketLeague } from "@/lib/sports/cricket/admin";
import { errorResponse, sessionUserId } from "@/lib/sports/cricket/http";

export async function GET(request: NextRequest) {
  const leagueId = await getAuthorizedLeagueId(request);
  if (!leagueId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const info = await requireCricketLeague(leagueId);
    const league = { slug: info.league.slug, name: info.league.name, format: info.league.format };
    if (request.nextUrl.searchParams.get("extras") === "1") {
      const sessions = sortSessions(await db.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, info.league.id)));
      const current = pickCurrent(sessions);
      const [events, short, auction2] = await Promise.all([
        current ? recentTurnEvents(current.id) : Promise.resolve([]),
        shortSquads(leagueId),
        // The host room's release overview, while Auction 2 is the room's session.
        current?.round === 2 ? releasesView(info.league.id, null) : Promise.resolve(null),
      ]);
      return NextResponse.json({ league, sessionId: current?.id ?? null, events, short, auction2 }, { headers: { "Cache-Control": "no-store" } });
    }
    let snap = await buildAuctionSnapshot(leagueId);
    if (snap?.current?.status === "active") {
      // Best-effort, as in the room's state read: a colliding write mustn't blank the monitor.
      try {
        await tick(snap.current.sessionId, "rest");
        snap = await buildAuctionSnapshot(leagueId);
      } catch (err) {
        console.warn("cricket admin auction: tick skipped:", err instanceof Error ? err.message : err);
      }
    }
    const [events, short, rtmRights, firstMatch, auction2, sessions] = await Promise.all([
      snap?.current ? recentTurnEvents(snap.current.sessionId) : Promise.resolve([]),
      shortSquads(leagueId),
      rtmRightsCount(info.league.id),
      firstMatchAt(info.tournament.id),
      releasesView(info.league.id, null),
      db.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, info.league.id)),
    ]);
    const setup = {
      rtmRights,
      bidTimerSeconds: info.config.bidTimerSeconds,
      nominationTimeoutSeconds: info.config.nominationTimeoutSeconds,
      squadMax: info.config.squadRules.maxSize,
      firstMatchAt: firstMatch?.toISOString() ?? null,
      auction2Blocked: auction2Block("create", { sessions, firstMatchAt: firstMatch, now: new Date() }),
    };
    return NextResponse.json({ ...snap, league, events, short, setup, auction2 }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err, "cricket admin auction GET");
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

export async function POST(request: NextRequest) {
  const leagueId = await getAuthorizedLeagueId(request);
  if (!leagueId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    await requireCricketLeague(leagueId);
    const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const sessionId = str(b.sessionId);
    const when = (v: unknown) => (typeof v === "string" && v ? new Date(v) : null);
    // For the engine calls that take a bare session id: it must be one of this league's.
    const sessionElsewhere = async () => (await getSession(sessionId))?.leagueId !== leagueId;
    const sessionNotFound = () => NextResponse.json({ error: "Session not found" }, { status: 404 });
    let result: { ok: boolean; status?: number; error?: string } & Record<string, unknown>;
    switch (b.action) {
      case "create":
        if (b.type !== "franchise" && b.type !== "player") return NextResponse.json({ error: "type must be franchise or player" }, { status: 400 });
        if (b.round !== undefined && b.round !== 1 && b.round !== 2) return NextResponse.json({ error: "round must be 1 (the main auction) or 2 (Auction 2)" }, { status: 400 });
        if (b.intermissionSeconds !== undefined && !(Number.isInteger(b.intermissionSeconds) && (b.intermissionSeconds as number) >= 0 && (b.intermissionSeconds as number) <= 60)) {
          return NextResponse.json({ error: "intermissionSeconds must be a whole number from 0 to 60" }, { status: 400 });
        }
        result = await createSession(leagueId, b.type, {
          scheduledAt: when(b.scheduledAt),
          bidTimerSeconds: typeof b.bidTimerSeconds === "number" ? b.bidTimerSeconds : undefined,
          nominationTimeoutSeconds: typeof b.nominationTimeoutSeconds === "number" ? b.nominationTimeoutSeconds : undefined,
          intermissionSeconds: typeof b.intermissionSeconds === "number" ? b.intermissionSeconds : undefined,
          round: b.round === 2 ? 2 : 1,
          body: b,
        });
        break;
      case "release": {
        if (typeof b.playerId !== "number" || typeof b.mark !== "boolean") return NextResponse.json({ error: "Say which player (playerId) and whether to release him (mark: true or false)" }, { status: 400 });
        result = await setRelease(leagueId, str(b.teamId), b.playerId, b.mark, { userId: await sessionUserId(request), actor: "admin" });
        break;
      }
      case "close-releases":
        result = await closeReleasesNow(leagueId, sessionId);
        break;
      case "update":
        result = await updatePendingSession(leagueId, sessionId, b);
        break;
      case "schedule":
        result = await scheduleSession(leagueId, sessionId, when(b.scheduledAt));
        break;
      case "delete":
        result = await deletePendingSession(leagueId, sessionId);
        break;
      case "set-order":
        if (b.teamIds !== null && !(Array.isArray(b.teamIds) && b.teamIds.every((t) => typeof t === "string"))) {
          return NextResponse.json({ error: "teamIds must be a list of team ids, or null for a random order" }, { status: 400 });
        }
        result = await setPlannedOrder(leagueId, sessionId, b.teamIds as string[] | null);
        break;
      case "start":
        result = await startSession(leagueId, sessionId);
        break;
      case "pause":
        result = await pauseSession(leagueId, sessionId);
        break;
      case "resume":
        result = await resumeSession(leagueId, sessionId);
        break;
      case "complete":
        result = await completeSession(leagueId, sessionId, b.force === true);
        break;
      case "cancel-lot":
        result = await cancelOpenLot(leagueId, sessionId);
        break;
      case "undo-sale":
        result = await undoSale(leagueId, str(b.lotId));
        break;
      case "transfer-sale":
        if (b.price !== undefined && b.price !== null && typeof b.price !== "number") return NextResponse.json({ error: "price must be a number" }, { status: 400 });
        result = await transferSale(leagueId, str(b.lotId), str(b.toTeamId), typeof b.price === "number" ? b.price : undefined);
        break;
      case "grant-turn":
        if (b.position !== undefined && b.position !== "front" && b.position !== "back") return NextResponse.json({ error: 'position must be "front" or "back"' }, { status: 400 });
        result = await grantMakeupTurn(leagueId, sessionId, str(b.teamId), b.position === "front" ? "front" : "back");
        break;
      case "dequeue-makeup":
        result = await dequeueMakeupTurn(leagueId, sessionId, { index: typeof b.index === "number" ? b.index : undefined, teamId: str(b.teamId) || undefined });
        break;
      case "set-nominator":
        if (b.direction !== undefined && b.direction !== "back" && b.direction !== "forward") return NextResponse.json({ error: 'direction must be "back" or "forward"' }, { status: 400 });
        result = await setNominator(leagueId, sessionId, { direction: b.direction as "back" | "forward" | undefined, teamId: str(b.teamId) || undefined });
        break;
      case "nominate": {
        const target = typeof b.playerId === "number" ? { playerId: b.playerId } : typeof b.cricketTeamId === "number" ? { cricketTeamId: b.cricketTeamId } : null;
        if (!target) return NextResponse.json({ error: "Say what you're nominating" }, { status: 400 });
        if (await sessionElsewhere()) return sessionNotFound();
        result = await nominateLot(sessionId, null, target);
        break;
      }
      case "rtm": {
        const decision = parseRtmDecision(b.decision, b.amount);
        if (!decision) return NextResponse.json({ error: 'decision must be "match", "pass" or "keep", or "raise" with an amount' }, { status: 400 });
        if (await sessionElsewhere()) return sessionNotFound();
        result = await decideRtm(sessionId, null, str(b.lotId), decision);
        break;
      }
      case "reset":
        result = await resetAuction(leagueId);
        break;
      case "simulate":
        if (!(await isSuperAdmin(request))) return NextResponse.json({ error: "Only the superadmin can simulate an auction" }, { status: 403 });
        result = await simulateAuction(leagueId);
        break;
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status ?? 400 });
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err, "cricket admin auction POST");
  }
}
