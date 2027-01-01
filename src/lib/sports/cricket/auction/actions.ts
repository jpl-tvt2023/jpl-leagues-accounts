/**
 * Cricket auction actions outside the turn cycle: running sessions (league admins and the
 * superadmin), corrections, reset, penalty redemption, wishlists, and a simulated auction for
 * rehearsals and tests (superadmin only).
 *
 * Session order (rounds.ts): the main auction's franchise session (when the league has one) must
 * finish before its player session starts. Once that completes, its sales are final; the admin may
 * then run one Auction 2 before the season's first match, where teams release players for a refund
 * (releases.ts) and buy replacements — its own sales are final once it completes. A main player
 * session may give every team RTM cards (Right to Match, see rtm.ts) in a league whose carry-over
 * brought released players; Auction 2 has none.
 */

import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  db,
  teams,
  cricketAuctionSessions,
  cricketAuctionLots,
  cricketAuctionBidLogs,
  cricketAuctionTurnEvents,
  cricketWishlists,
  cricketSquadPlayers,
  cricketFranchiseOwnership,
  cricketTeamState,
  cricketTeamPenalties,
  cricketLeagueConfig,
  cricketRtmRights,
  cricketReleases,
  type CricketAuctionSession,
} from "@/lib/db";
import { generateId } from "@/lib/id";
import { bumpStateVersion, loadCricketLeague } from "../league";
import { playersStillNeeded } from "./rules";
import { checkFranchisePurchase, checkPlayerPurchase, cheapestUnsoldBase, franchiseOpening, loadAuctionData } from "./data";
import { getOpenLot, getSession, logTurnEvent, parseIdList, type ActionResult } from "./engine";
import { orderForStart, planSetNominator } from "./turns";
import { rtmOn } from "./rtm";
import { auction2Block, auction2Of, penaltyRedeemOpen, salesFinal, sortSessions } from "./rounds";
import { afterReleasesConfirmed, confirmReleasesTx, deleteAuction2, firstMatchAt, type ReleaseConfirmation } from "./releases";
import {
  auction2Defaults,
  auction2SettingsOf,
  parseAuction2Settings,
  parseRtmSettings,
  parseTimerSettings,
  rtmSettingsOf,
  RTM_DEFAULTS,
  type Auction2Settings,
} from "./session-options";
import { saveSnapshot } from "../backup";
import { openingPurseSql } from "../admin";

const fail = (status: number, error: string) => ({ ok: false as const, status, error });

function isUniqueViolation(err: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String((err as { cause?: unknown })?.cause ?? "") + String(err));
}

/** The league's sessions, in the order they run (see sessionOrder). */
async function leagueSessions(leagueId: string): Promise<CricketAuctionSession[]> {
  return sortSessions(await db.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, leagueId)));
}

async function sessionInLeague(leagueId: string, sessionId: string): Promise<CricketAuctionSession | null> {
  const s = await getSession(sessionId);
  return s && s.leagueId === leagueId ? s : null;
}

/** The league's teams that take part in an auction (every real team). */
async function auctionTeamIds(leagueId: string): Promise<string[]> {
  return (await db.select({ id: teams.id }).from(teams).where(and(eq(teams.leagueId, leagueId), eq(teams.isGhost, false)))).map((t) => t.id);
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─── Sessions ────────────────────────────────────────────────────────────────

/** How many players in the league carry a Right to Match (from the carry-over's Released sheet). */
export async function rtmRightsCount(leagueId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(cricketRtmRights).where(eq(cricketRtmRights.leagueId, leagueId));
  return row?.n ?? 0;
}

/**
 * Create a session: round 1 (the main auction's franchise or player session) or, with `round: 2`,
 * Auction 2 (a player session; see rounds.ts for when it's allowed). `body` is the request: its RTM
 * settings (rtmCards, rtmFinalRaise, rtmSeconds, rtmRaiseSeconds, rtmCardUse) and, for Auction 2,
 * its release settings (maxReleases, releaseRefundPercent, releasesCloseAt); those it leaves out
 * take the defaults — RTM off, and 2 releases each for the full price with no deadline.
 */
export async function createSession(
  leagueId: string,
  type: "franchise" | "player",
  opts: {
    scheduledAt?: Date | null;
    bidTimerSeconds?: number;
    nominationTimeoutSeconds?: number;
    intermissionSeconds?: number;
    round?: 1 | 2;
    body?: Record<string, unknown>;
  },
): Promise<ActionResult<{ sessionId: string }>> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const round = opts.round ?? 1;
  const body = opts.body ?? {};
  if (type === "franchise" && !info.config.franchiseAuctionEnabled) return fail(400, "This league has no franchise auction");
  if (round === 2 && type !== "player") return fail(400, "Auction 2 is a player auction");
  const existing = await leagueSessions(info.league.id);
  const now = new Date();
  const squadMax = info.config.squadRules.maxSize;
  let auction2: Auction2Settings | null = null;
  if (round === 2) {
    const firstMatch = await firstMatchAt(info.tournament.id);
    const block = auction2Block("create", { sessions: existing, firstMatchAt: firstMatch, now });
    if (block) return fail(409, block);
    const parsed = parseAuction2Settings(body, {
      round,
      squadMax,
      marked: 0,
      confirmed: false,
      now,
      firstMatchAt: firstMatch,
      scheduledAt: opts.scheduledAt ?? null,
      base: auction2Defaults(squadMax),
    });
    if (!parsed.ok) return fail(400, parsed.error);
    auction2 = parsed.value;
  } else {
    if (existing.some((s) => s.type === type && s.round === 1)) return fail(409, `There is already a ${type} auction session`);
    const releases = parseAuction2Settings(body, { round, squadMax, marked: 0, confirmed: false, now, firstMatchAt: null, scheduledAt: null, base: auction2Defaults(0) });
    if (!releases.ok) return fail(400, releases.error);
  }
  const rtm = parseRtmSettings(body, { type, round, rightsCount: await rtmRightsCount(info.league.id), base: RTM_DEFAULTS });
  if (!rtm.ok) return fail(400, rtm.error);
  const sessionId = generateId();
  try {
    await db.batch([
      db.insert(cricketAuctionSessions).values({
        id: sessionId,
        leagueId: info.league.id,
        type,
        round,
        scheduledAt: opts.scheduledAt ?? null,
        bidTimerSeconds: opts.bidTimerSeconds ?? info.config.bidTimerSeconds,
        nominationTimeoutSeconds: opts.nominationTimeoutSeconds ?? info.config.nominationTimeoutSeconds,
        ...(opts.intermissionSeconds !== undefined ? { intermissionSeconds: opts.intermissionSeconds } : {}),
        ...rtm.value,
        ...(auction2 ?? {}),
      }),
      bumpStateVersion(info.league.id),
    ]);
  } catch (err) {
    // Two creates at once: the one-per-league index lets only the first Auction 2 in.
    if (round === 2 && isUniqueViolation(err)) return fail(409, "This league already has an Auction 2");
    throw err;
  }
  return { ok: true, sessionId };
}

/**
 * Edit a session that hasn't started: its timers, its RTM settings and — Auction 2's, until its
 * releases are confirmed — its release settings (fields the request leaves out keep their values).
 * A compare-and-swap on "pending", so an edit never lands on a running session; Auction 2's runs in
 * one write transaction with its marks counted, so "releases per team" can't drop below a mark
 * made at the same moment.
 */
export async function updatePendingSession(leagueId: string, sessionId: string, body: Record<string, unknown>): Promise<ActionResult> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const s = await sessionInLeague(info.league.id, sessionId);
  if (!s) return fail(404, "Session not found");
  if (s.status !== "pending") return fail(400, "Only a session that hasn't started can be edited");
  const timers = parseTimerSettings(body, { bidTimerSeconds: s.bidTimerSeconds, nominationTimeoutSeconds: s.nominationTimeoutSeconds, intermissionSeconds: s.intermissionSeconds });
  if (!timers.ok) return fail(400, timers.error);
  const rtm = parseRtmSettings(body, { type: s.type, round: s.round, rightsCount: await rtmRightsCount(info.league.id), base: rtmSettingsOf(s) });
  if (!rtm.ok) return fail(400, rtm.error);
  const firstMatch = s.round === 2 ? await firstMatchAt(info.tournament.id) : null;
  const notPending = fail(400, "Only a session that hasn't started can be edited");

  const result = await db.transaction(async (tx) => {
    // The marks as they are now, inside the write lock.
    const marks = s.round === 2 ? await tx.select({ teamId: cricketReleases.teamId }).from(cricketReleases).where(eq(cricketReleases.sessionId, sessionId)) : [];
    const perTeam = new Map<string, number>();
    for (const m of marks) perTeam.set(m.teamId, (perTeam.get(m.teamId) ?? 0) + 1);
    const [now] = await tx.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.id, sessionId)).limit(1);
    if (!now || now.status !== "pending") return notPending;
    const releases = parseAuction2Settings(body, {
      round: s.round,
      squadMax: info.config.squadRules.maxSize,
      marked: Math.max(0, ...perTeam.values()),
      confirmed: now.releasesConfirmedAt !== null,
      now: new Date(),
      firstMatchAt: firstMatch,
      scheduledAt: now.scheduledAt,
      base: auction2SettingsOf(now),
    });
    if (!releases.ok) return fail(400, releases.error);
    const res = await tx
      .update(cricketAuctionSessions)
      .set({ ...timers.value, ...rtm.value, ...(s.round === 2 ? releases.value : {}) })
      .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.status, "pending")));
    if (res.rowsAffected === 0) return notPending;
    await tx
      .update(cricketLeagueConfig)
      .set({ stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`, updatedAt: new Date() })
      .where(eq(cricketLeagueConfig.leagueId, info.league.id));
    return { ok: true as const, releases: s.round === 2 ? releases.value : null };
  });
  if (!result.ok) return result;
  await logTurnEvent({ sessionId, leagueId: info.league.id, event: "settings-updated", actor: "admin", detail: { ...timers.value, ...rtm.value, ...(result.releases ?? {}) } });
  return { ok: true };
}

export async function scheduleSession(leagueId: string, sessionId: string, scheduledAt: Date | null): Promise<ActionResult> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (!s) return fail(404, "Session not found");
  if (s.status !== "pending") return fail(400, "Only a session that hasn't started can be rescheduled");
  await db.batch([db.update(cricketAuctionSessions).set({ scheduledAt }).where(eq(cricketAuctionSessions.id, sessionId)), bumpStateVersion(leagueId)]);
  return { ok: true };
}

/**
 * Set the order a session's teams will nominate in, before it starts: every team in the league
 * exactly once, or null to have Start draw it at random. Kept in `ring_order` until the start.
 */
export async function setPlannedOrder(leagueId: string, sessionId: string, teamIds: string[] | null): Promise<ActionResult> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (!s) return fail(404, "Session not found");
  if (s.status !== "pending") return fail(400, "The order can only be set before the session starts");
  let ring: string[] = [];
  if (teamIds !== null) {
    const planned = orderForStart(teamIds, await auctionTeamIds(leagueId));
    if (!planned) return fail(400, "The order must list every team in the league exactly once");
    ring = planned;
  }
  const res = await db
    .update(cricketAuctionSessions)
    .set({ ringOrder: JSON.stringify(ring) })
    .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.status, "pending")));
  if (res.rowsAffected === 0) return fail(400, "The order can only be set before the session starts");
  await bumpStateVersion(leagueId);
  await logTurnEvent({ sessionId, leagueId, event: "order-set", actor: "admin", detail: { ring } });
  return { ok: true };
}

/**
 * Start a session. Auction 2 starts only before the season's first match, and the start confirms
 * its releases if the deadline hasn't already — in the same transaction, so it never runs on
 * squads that still hold released players.
 */
export async function startSession(leagueId: string, sessionId: string): Promise<ActionResult> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const sessions = await leagueSessions(info.league.id);
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return fail(404, "Session not found");
  if (s.status !== "pending") return fail(400, "This session has already started");
  if (sessions.some((x) => x.status === "active" || x.status === "paused")) return fail(409, "Another auction session is running");
  if (s.type === "player" && info.config.franchiseAuctionEnabled && !sessions.some((x) => x.type === "franchise" && x.status === "completed")) {
    return fail(409, "Finish the franchise auction before the player auction");
  }
  if (s.round === 2) {
    const block = auction2Block("start", { sessions, firstMatchAt: await firstMatchAt(info.tournament.id), now: new Date() });
    if (block) return fail(409, block);
  }
  const teamIds = await auctionTeamIds(info.league.id);
  if (teamIds.length < 2) return fail(400, "The league needs at least two teams");
  // The admin's order when it still names every team once; otherwise drawn now.
  const planned = orderForStart(parseIdList(s.ringOrder), teamIds);
  const ring = planned ?? shuffle(teamIds);
  const now = new Date();
  const started = await db.transaction(async (tx): Promise<{ confirmed: ReleaseConfirmation | null } | null> => {
    const res = await tx
      .update(cricketAuctionSessions)
      .set({ status: "active", ringOrder: JSON.stringify(ring), currentNominatorIndex: 0, nominationDeadline: null, intermissionUntil: null, startedAt: now })
      // Also pinned to the order read above, so an order saved at the same moment isn't lost.
      .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.status, "pending"), eq(cricketAuctionSessions.ringOrder, s.ringOrder)));
    if (res.rowsAffected === 0) return null;
    const confirmed = s.round === 2 ? await confirmReleasesTx(tx, s, now) : null;
    await tx
      .update(cricketLeagueConfig)
      .set({ stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`, updatedAt: now })
      .where(eq(cricketLeagueConfig.leagueId, info.league.id));
    return { confirmed };
  });
  if (!started) {
    const current = await sessionInLeague(info.league.id, sessionId);
    return fail(409, current?.status === "pending" ? "The nomination order just changed — press Start again" : "This session has already started");
  }
  await logTurnEvent({ sessionId, leagueId: info.league.id, event: "started", actor: "admin", detail: { ring, planned: planned !== null } });
  if (started.confirmed) await afterReleasesConfirmed(s, started.confirmed, "start");
  return { ok: true };
}

export async function pauseSession(leagueId: string, sessionId: string): Promise<ActionResult> {
  const res = await db
    .update(cricketAuctionSessions)
    .set({ status: "paused", pausedAt: new Date() })
    .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.leagueId, leagueId), eq(cricketAuctionSessions.status, "active")));
  if (res.rowsAffected === 0) return fail(400, "The session isn't running");
  await bumpStateVersion(leagueId);
  await logTurnEvent({ sessionId, leagueId, event: "paused", actor: "admin" });
  return { ok: true };
}

/** Resume, moving every open deadline forward by the time spent paused. */
export async function resumeSession(leagueId: string, sessionId: string): Promise<ActionResult> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (!s || s.status !== "paused") return fail(400, "The session isn't paused");
  const pausedMs = Date.now() - (s.pausedAt?.getTime() ?? Date.now());
  const shift = (d: Date | null) => (d ? new Date(d.getTime() + pausedMs) : null);
  const lot = await getOpenLot(sessionId);
  await db.batch([
    db
      .update(cricketAuctionSessions)
      .set({ status: "active", pausedAt: null, nominationDeadline: shift(s.nominationDeadline), intermissionUntil: shift(s.intermissionUntil) })
      .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.status, "paused"))),
    ...(lot ? [db.update(cricketAuctionLots).set({ expiresAt: shift(lot.expiresAt)! }).where(eq(cricketAuctionLots.id, lot.id))] : []),
    bumpStateVersion(leagueId),
  ]);
  await logTurnEvent({ sessionId, leagueId, event: "resumed", actor: "admin", detail: { pausedMs } });
  return { ok: true };
}

/** Teams that would finish the player auction short of the minimum squad. */
export async function shortSquads(leagueId: string): Promise<Array<{ teamId: string; name: string; needed: number }>> {
  const data = await loadAuctionData(leagueId);
  if (!data) return [];
  return [...data.teams.values()]
    .map((t) => ({ teamId: t.id, name: t.name, needed: playersStillNeeded(t.squad, data.info.config.squadRules, t.penaltySlots) }))
    .filter((t) => t.needed > 0);
}

export async function completeSession(leagueId: string, sessionId: string, force: boolean): Promise<ActionResult<{ short?: Array<{ name: string; needed: number }> }>> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (!s || (s.status !== "active" && s.status !== "paused")) return fail(400, "The session isn't running");
  if (await getOpenLot(sessionId)) return fail(409, "A lot is still open — let it finish or cancel it first");
  if (s.type === "player" && !force) {
    const short = await shortSquads(leagueId);
    if (short.length) {
      return { ok: false, status: 409, error: `${short.length} team(s) are short of a full squad: ${short.map((t) => `${t.name} needs ${t.needed}`).join(", ")}` };
    }
  }
  await db.batch([
    db
      .update(cricketAuctionSessions)
      .set({ status: "completed", completedAt: new Date(), nominationDeadline: null, intermissionUntil: null, pausedAt: null })
      .where(eq(cricketAuctionSessions.id, sessionId)),
    bumpStateVersion(leagueId),
  ]);
  await logTurnEvent({ sessionId, leagueId, event: "completed", actor: "admin", detail: { force } });
  // Its sales are final: keep a snapshot (the Backup tab lists it). Best-effort — completing never fails on it.
  if (s.type === "player") {
    await saveSnapshot(leagueId, s.round === 2 ? "auction-2-complete" : "player-auction-complete", null).catch((err) => console.error("cricket auto-snapshot failed:", err));
  }
  return { ok: true };
}

/**
 * Delete a session that hasn't started. Deleting Auction 2 undoes its confirmed releases (see
 * deleteAuction2), so the squads and purses are as the main auction left them.
 */
export async function deletePendingSession(leagueId: string, sessionId: string): Promise<ActionResult> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (s?.round === 2) return deleteAuction2(leagueId, sessionId);
  const res = await db
    .delete(cricketAuctionSessions)
    .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.leagueId, leagueId), eq(cricketAuctionSessions.status, "pending")));
  if (res.rowsAffected === 0) return fail(400, "Only a session that hasn't started can be deleted");
  await bumpStateVersion(leagueId);
  return { ok: true };
}

// ─── Corrections ─────────────────────────────────────────────────────────────

/** Withdraw the open lot without a sale. The same team then nominates again. */
export async function cancelOpenLot(leagueId: string, sessionId: string): Promise<ActionResult> {
  const lot = await getOpenLot(sessionId);
  if (!lot || lot.leagueId !== leagueId) return fail(400, "No lot is open");
  // Also mid-RTM: the decision is dropped with the lot (it never sold, so no card is used).
  const res = await db
    .update(cricketAuctionLots)
    .set({ status: "cancelled", rtmPhase: null, updatedAt: new Date() })
    .where(and(eq(cricketAuctionLots.id, lot.id), eq(cricketAuctionLots.status, "open")));
  if (res.rowsAffected === 0) return fail(409, "The lot just closed");
  await db.insert(cricketAuctionBidLogs).values({ id: generateId(), lotId: lot.id, teamId: lot.nominatorTeamId, amount: lot.currentHighBid, type: "cancelled" });
  await logTurnEvent({ sessionId, leagueId, teamId: lot.nominatorTeamId, event: "nomination-cancelled", actor: "admin", detail: { lotId: lot.id } });
  return { ok: true };
}

/**
 * Why a lot's sale can no longer be undone or moved, or null: the main auction's sales are final
 * once its player auction completes, Auction 2's once Auction 2 completes (see salesFinal).
 */
async function saleFinalReason(leagueId: string, lotSessionId: string): Promise<string | null> {
  const sessions = await leagueSessions(leagueId);
  const lotSession = sessions.find((s) => s.id === lotSessionId);
  if (lotSession && !salesFinal(lotSession, sessions)) return null;
  return lotSession?.round === 2 ? "Auction 2 is finished; its sales are final" : "The main auction is finished; its sales are final";
}

function without<K, V>(map: Map<K, V>, key: K): Map<K, V> {
  const copy = new Map(map);
  copy.delete(key);
  return copy;
}

/** Reverse a sale: the buyer gets the money back and the player (or franchise) is unsold again. */
export async function undoSale(leagueId: string, lotId: string): Promise<ActionResult> {
  const [lot] = await db.select().from(cricketAuctionLots).where(and(eq(cricketAuctionLots.id, lotId), eq(cricketAuctionLots.leagueId, leagueId))).limit(1);
  if (!lot || lot.status !== "sold") return fail(400, "That lot wasn't sold");
  const final = await saleFinalReason(leagueId, lot.sessionId);
  if (final) return fail(409, final);
  const now = new Date();
  await db.batch([
    lot.lotKind === "player"
      ? db.delete(cricketSquadPlayers).where(and(eq(cricketSquadPlayers.lotId, lot.id), eq(cricketSquadPlayers.leagueId, leagueId)))
      : db.delete(cricketFranchiseOwnership).where(and(eq(cricketFranchiseOwnership.lotId, lot.id), eq(cricketFranchiseOwnership.leagueId, leagueId))),
    db
      .update(cricketTeamState)
      .set({ purse: sql`${cricketTeamState.purse} + ${lot.currentHighBid}`, spent: sql`${cricketTeamState.spent} - ${lot.currentHighBid}`, updatedAt: now })
      .where(eq(cricketTeamState.teamId, lot.currentHighBidderId)),
    db.update(cricketAuctionLots).set({ status: "cancelled", updatedAt: now }).where(eq(cricketAuctionLots.id, lot.id)),
    db.insert(cricketAuctionBidLogs).values({ id: generateId(), lotId: lot.id, teamId: lot.currentHighBidderId, amount: lot.currentHighBid, type: "cancelled" }),
    bumpStateVersion(leagueId),
  ]);
  await logTurnEvent({ sessionId: lot.sessionId, leagueId, teamId: lot.currentHighBidderId, event: "sale-undone", actor: "admin", detail: { lotId, name: lot.name, price: lot.currentHighBid } });
  return { ok: true };
}

/**
 * Move a sale to another team — the fix for a lot that went to the wrong team — at the same price or
 * a new one. The old owner is refunded and the new one charged, and the new owner must be able to
 * take it exactly as if buying it (squad rules, one franchise each, reserve rule). The lot is
 * rewritten to the new buyer and price, so the sales feed and a later undo follow the move; a move
 * is a plain sale, so an RTM card the lot used is given back.
 */
export async function transferSale(leagueId: string, lotId: string, toTeamId: string, newPrice?: number): Promise<ActionResult> {
  const [lot] = await db.select().from(cricketAuctionLots).where(and(eq(cricketAuctionLots.id, lotId), eq(cricketAuctionLots.leagueId, leagueId))).limit(1);
  if (!lot || lot.status !== "sold") return fail(400, "That lot wasn't sold");
  const final = await saleFinalReason(leagueId, lot.sessionId);
  if (final) return fail(409, final);
  const from = lot.currentHighBidderId;
  if (toTeamId === from) return fail(400, "That team already owns it");
  const price = newPrice ?? lot.currentHighBid;
  if (!Number.isInteger(price) || price < 0) return fail(400, "The price must be a whole number of lakhs");
  const [open] = await db
    .select({ id: cricketAuctionLots.id })
    .from(cricketAuctionLots)
    .where(and(eq(cricketAuctionLots.leagueId, leagueId), eq(cricketAuctionLots.status, "open")))
    .limit(1);
  if (open) return fail(409, "A lot is open — let it finish or cancel it first");

  const data = await loadAuctionData(leagueId);
  if (!data) return fail(404, "Not a cricket league");
  const to = data.teams.get(toTeamId);
  if (!to) return fail(400, "That team isn't in this league");
  // Judged as if it were unsold, so it isn't refused for being owned (by the team it's leaving).
  const check =
    lot.lotKind === "player"
      ? checkPlayerPurchase({ ...data, playerOwner: without(data.playerOwner, lot.playerId!) }, toTeamId, lot.playerId!, price)
      : checkFranchisePurchase({ ...data, franchiseOwner: without(data.franchiseOwner, lot.cricketTeamId!) }, toTeamId, lot.cricketTeamId!, price);
  if (!check.ok) return fail(400, `${to.name} can't take it: ${check.error}`);

  const now = new Date();
  const moved = await db.transaction(async (tx) => {
    // Only if the sale is still as read: a concurrent undo or move wins.
    const res = await tx
      .update(cricketAuctionLots)
      .set({ currentHighBidderId: toTeamId, currentHighBid: price, wonVia: "bid", rtmMatched: false, updatedAt: now })
      .where(and(eq(cricketAuctionLots.id, lot.id), eq(cricketAuctionLots.status, "sold"), eq(cricketAuctionLots.currentHighBidderId, from), eq(cricketAuctionLots.currentHighBid, lot.currentHighBid)));
    if (res.rowsAffected === 0) return false;
    if (lot.lotKind === "player") {
      await tx.update(cricketSquadPlayers).set({ teamId: toTeamId, price }).where(and(eq(cricketSquadPlayers.lotId, lot.id), eq(cricketSquadPlayers.leagueId, leagueId)));
    } else {
      await tx.update(cricketFranchiseOwnership).set({ teamId: toTeamId, price }).where(and(eq(cricketFranchiseOwnership.lotId, lot.id), eq(cricketFranchiseOwnership.leagueId, leagueId)));
    }
    await tx
      .update(cricketTeamState)
      .set({ purse: sql`${cricketTeamState.purse} + ${lot.currentHighBid}`, spent: sql`${cricketTeamState.spent} - ${lot.currentHighBid}`, updatedAt: now })
      .where(eq(cricketTeamState.teamId, from));
    await tx
      .update(cricketTeamState)
      .set({ purse: sql`${cricketTeamState.purse} - ${price}`, spent: sql`${cricketTeamState.spent} + ${price}`, updatedAt: now })
      .where(eq(cricketTeamState.teamId, toTeamId));
    await tx
      .update(cricketLeagueConfig)
      .set({ stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`, updatedAt: now })
      .where(eq(cricketLeagueConfig.leagueId, leagueId));
    return true;
  });
  if (!moved) return fail(409, "That sale just changed — try again");
  await logTurnEvent({
    sessionId: lot.sessionId,
    leagueId,
    teamId: toTeamId,
    event: "sale-moved",
    actor: "admin",
    detail: { lotId, name: lot.name, fromTeamId: from, oldPrice: lot.currentHighBid, price },
  });
  return { ok: true };
}

/**
 * Owe a team an extra nomination turn, served before the ring continues: at the back of the queue
 * of owed turns (default), or at the front ("next").
 */
export async function grantMakeupTurn(leagueId: string, sessionId: string, teamId: string, position: "front" | "back" = "back"): Promise<ActionResult> {
  const s = await sessionInLeague(leagueId, sessionId);
  // Not before the start either: a pending session's ring is only the planned order.
  if (!s || s.status === "completed" || s.status === "pending") return fail(400, "The session isn't running");
  if (!parseIdList(s.ringOrder).includes(teamId)) return fail(400, "That team isn't in this session");
  const owed = parseIdList(s.makeupQueue);
  const queue = position === "front" ? [teamId, ...owed] : [...owed, teamId];
  const res = await db
    .update(cricketAuctionSessions)
    .set({ makeupQueue: JSON.stringify(queue) })
    .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.makeupQueue, s.makeupQueue)));
  if (res.rowsAffected === 0) return fail(409, "The session changed — try again");
  await logTurnEvent({ sessionId, leagueId, teamId, event: "makeup-granted", actor: "admin", detail: { queue, position } });
  return { ok: true };
}

/** Take back an owed make-up turn: the one at `index` in the queue, or the first owed to `teamId`. */
export async function dequeueMakeupTurn(leagueId: string, sessionId: string, which: { index?: number; teamId?: string }): Promise<ActionResult> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (!s || s.status === "completed") return fail(400, "The session isn't running");
  const owed = parseIdList(s.makeupQueue);
  const index = which.index ?? (which.teamId ? owed.indexOf(which.teamId) : -1);
  if (!Number.isInteger(index) || index < 0 || index >= owed.length) return fail(400, "No such make-up turn");
  const teamId = owed[index];
  const queue = owed.filter((_, i) => i !== index);
  const res = await db
    .update(cricketAuctionSessions)
    .set({ makeupQueue: JSON.stringify(queue) })
    .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.makeupQueue, s.makeupQueue)));
  if (res.rowsAffected === 0) return fail(409, "The session changed — try again");
  await logTurnEvent({ sessionId, leagueId, teamId, event: "makeup-dequeued", actor: "admin", detail: { queue } });
  return { ok: true };
}

/**
 * Set who nominates next — one back, one forward, or a given team — while the session is paused
 * and no lot is open. Owed make-up turns still come first; the chosen team follows them (see
 * planSetNominator). Its window opens when the session resumes.
 */
export async function setNominator(leagueId: string, sessionId: string, target: { direction?: "back" | "forward"; teamId?: string }): Promise<ActionResult<{ nominatorTeamId: string }>> {
  const s = await sessionInLeague(leagueId, sessionId);
  if (!s) return fail(404, "Session not found");
  if (s.status !== "paused") return fail(409, "Pause the auction before changing whose turn it is");
  if (await getOpenLot(sessionId)) return fail(409, "Cancel or finish the open lot first");
  const ring = parseIdList(s.ringOrder);
  const plan = planSetNominator({ ring, cursor: s.currentNominatorIndex, queueLength: parseIdList(s.makeupQueue).length, ...target });
  if (!plan.ok) return fail(400, plan.error);
  const res = await db
    .update(cricketAuctionSessions)
    .set({ currentNominatorIndex: plan.index, ringReturnIndex: plan.ringReturnIndex, nominationDeadline: null, intermissionUntil: null })
    .where(
      and(
        eq(cricketAuctionSessions.id, sessionId),
        eq(cricketAuctionSessions.status, "paused"),
        eq(cricketAuctionSessions.currentNominatorIndex, s.currentNominatorIndex),
        eq(cricketAuctionSessions.makeupQueue, s.makeupQueue),
      ),
    );
  if (res.rowsAffected === 0) return fail(409, "The session changed — try again");
  const nominatorTeamId = ring[plan.index];
  await logTurnEvent({
    sessionId,
    leagueId,
    teamId: nominatorTeamId,
    nominatorIndex: plan.index,
    event: "admin-set-nominator",
    actor: "admin",
    detail: { from: s.currentNominatorIndex, to: plan.index, ...target },
  });
  await bumpStateVersion(leagueId);
  return { ok: true, nominatorTeamId };
}

/**
 * Undo the whole auction: sessions, sales, franchises, penalties and Auction 2's releases go; purses
 * go back to their opening purse. Retained players (carry-over) came with the team, not from this
 * auction, so they stay — one released in Auction 2 comes back to his team.
 */
export async function resetAuction(leagueId: string): Promise<ActionResult> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const lid = info.league.id;
  const [lotRows, releasedRetained] = await Promise.all([
    db.select({ id: cricketAuctionLots.id }).from(cricketAuctionLots).where(eq(cricketAuctionLots.leagueId, lid)),
    db
      .select()
      .from(cricketReleases)
      .where(and(eq(cricketReleases.leagueId, lid), eq(cricketReleases.status, "confirmed"), eq(cricketReleases.acquiredVia, "retained"))),
  ]);
  const lotIds = lotRows.map((l) => l.id);
  const now = new Date();
  await db.batch([
    db.delete(cricketSquadPlayers).where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.acquiredVia, "auction"))),
    ...(lotIds.length ? [db.delete(cricketAuctionBidLogs).where(inArray(cricketAuctionBidLogs.lotId, lotIds))] : []),
    db.delete(cricketFranchiseOwnership).where(eq(cricketFranchiseOwnership.leagueId, lid)),
    db.delete(cricketTeamPenalties).where(eq(cricketTeamPenalties.leagueId, lid)),
    db.delete(cricketAuctionTurnEvents).where(eq(cricketAuctionTurnEvents.leagueId, lid)),
    db.delete(cricketReleases).where(eq(cricketReleases.leagueId, lid)),
    db.delete(cricketAuctionLots).where(eq(cricketAuctionLots.leagueId, lid)),
    db.delete(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, lid)),
    ...(releasedRetained.length
      ? [
          db.insert(cricketSquadPlayers).values(
            releasedRetained.map((r) => ({ id: generateId(), leagueId: lid, teamId: r.teamId, playerId: r.playerId, price: r.price, sessionId: null, lotId: null, acquiredVia: "retained" as const, acquiredAt: now })),
          ),
        ]
      : []),
    db.update(cricketTeamState).set({ purse: openingPurseSql(info.config), spent: 0, refunded: 0, penaltySlots: 0, updatedAt: now }).where(eq(cricketTeamState.leagueId, lid)),
    bumpStateVersion(lid),
  ]);
  return { ok: true };
}

// ─── Team actions ────────────────────────────────────────────────────────────

/**
 * Clear one penalty slot for the league's redeem price, until the last player auction (the main
 * one, or Auction 2) is over — but not while the team leads the open lot or holds its player's
 * Right to Match: the money is promised.
 */
export async function redeemPenalty(leagueId: string, teamId: string): Promise<ActionResult<{ price: number }>> {
  const data = await loadAuctionData(leagueId);
  if (!data) return fail(404, "Not a cricket league");
  const team = data.teams.get(teamId);
  if (!team) return fail(403, "You're not on a team in this league");
  if (team.penaltySlots <= 0) return fail(400, "You have no penalty slots");
  const sessions = await leagueSessions(data.info.league.id);
  if (!penaltyRedeemOpen(sessions)) return fail(409, auction2Of(sessions) ? "Auction 2 is over" : "The player auction is over");
  const running = sessions.find((s) => s.status === "active" || s.status === "paused");
  const lot = running ? await getOpenLot(running.id) : null;
  if (lot) {
    if (lot.currentHighBidderId === teamId) return fail(409, `You're the highest bidder on ${lot.name} — redeem once the lot closes`);
    const holder = lot.rtmTeamId ?? (running && rtmOn(running) && lot.playerId != null ? (data.rtmHolder.get(lot.playerId) ?? null) : null);
    if (holder === teamId) return fail(409, `You hold the Right to Match on ${lot.name} — redeem once the lot closes`);
  }
  const price = data.info.config.penaltyRedeemPrice;
  // Redeeming gives the slot back, so the reserve is for the squad target after it.
  const reserve = playersStillNeeded(team.squad, data.info.config.squadRules, team.penaltySlots - 1) * cheapestUnsoldBase(data);
  if (team.purse - price < reserve) return fail(400, "You can't afford that and still complete your squad");
  const [penalty] = await db
    .select({ id: cricketTeamPenalties.id })
    .from(cricketTeamPenalties)
    .where(and(eq(cricketTeamPenalties.teamId, teamId), isNull(cricketTeamPenalties.redeemedAt)))
    .orderBy(asc(cricketTeamPenalties.createdAt))
    .limit(1);
  const now = new Date();
  const ok = await db.transaction(async (tx) => {
    const res = await tx
      .update(cricketTeamState)
      .set({ purse: sql`${cricketTeamState.purse} - ${price}`, spent: sql`${cricketTeamState.spent} + ${price}`, penaltySlots: sql`${cricketTeamState.penaltySlots} - 1`, updatedAt: now })
      .where(and(eq(cricketTeamState.teamId, teamId), sql`${cricketTeamState.penaltySlots} > 0`, sql`${cricketTeamState.purse} >= ${price}`));
    if (res.rowsAffected === 0) return false;
    if (penalty) await tx.update(cricketTeamPenalties).set({ redeemedAt: now, redemptionPrice: price }).where(eq(cricketTeamPenalties.id, penalty.id));
    return true;
  });
  if (!ok) return fail(409, "That didn't go through — try again");
  await bumpStateVersion(data.info.league.id);
  return { ok: true, price };
}

export async function getWishlist(leagueId: string, teamId: string): Promise<number[]> {
  const rows = await db
    .select({ playerId: cricketWishlists.playerId })
    .from(cricketWishlists)
    .where(and(eq(cricketWishlists.leagueId, leagueId), eq(cricketWishlists.teamId, teamId)))
    .orderBy(asc(cricketWishlists.priority));
  return rows.map((r) => r.playerId);
}

/** Replace a team's wishlist with `playerIds`, in priority order. */
export async function setWishlist(leagueId: string, teamId: string, playerIds: number[]): Promise<ActionResult> {
  const data = await loadAuctionData(leagueId);
  if (!data) return fail(404, "Not a cricket league");
  const unique = [...new Set(playerIds)].filter((id) => data.pool.players.has(id)).slice(0, 200);
  await db.batch([
    db.delete(cricketWishlists).where(and(eq(cricketWishlists.leagueId, data.info.league.id), eq(cricketWishlists.teamId, teamId))),
    ...(unique.length
      ? [db.insert(cricketWishlists).values(unique.map((playerId, i) => ({ id: generateId(), leagueId: data.info.league.id, teamId, playerId, priority: i + 1 })))]
      : []),
  ]);
  return { ok: true };
}

// ─── Simulation (superadmin rehearsals and tests) ────────────────────────────

/**
 * Run both auctions instantly: every team buys a franchise it can afford (at the opening price, in
 * a random order), then players are dealt round by round at base price until every squad reaches
 * the minimum. Records real sessions, lots and purchases, all completed. Only on a league whose
 * auction hasn't started.
 */
export async function simulateAuction(leagueId: string): Promise<ActionResult<{ franchises: number; players: number }>> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const lid = info.league.id;
  const existing = await leagueSessions(lid);
  if (existing.some((s) => s.status !== "pending")) return fail(409, "The auction has already started — reset it first");
  await db.delete(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, lid));
  const teamIds = shuffle((await db.select({ id: teams.id }).from(teams).where(and(eq(teams.leagueId, lid), eq(teams.isGhost, false)))).map((t) => t.id));
  const now = new Date();
  let franchises = 0;
  let players = 0;

  const record = async (sessionId: string, teamId: string, kind: "player" | "franchise", id: number, name: string, price: number) => {
    const lotId = generateId();
    await db.batch([
      db.insert(cricketAuctionLots).values({
        id: lotId,
        leagueId: lid,
        sessionId,
        lotKind: kind,
        playerId: kind === "player" ? id : null,
        cricketTeamId: kind === "franchise" ? id : null,
        name,
        nominatorTeamId: teamId,
        openingPrice: price,
        currentHighBid: price,
        currentHighBidderId: teamId,
        status: "sold",
        expiresAt: now,
      }),
      kind === "player"
        ? db.insert(cricketSquadPlayers).values({ id: generateId(), leagueId: lid, teamId, playerId: id, price, sessionId, lotId })
        : db.insert(cricketFranchiseOwnership).values({ id: generateId(), leagueId: lid, teamId, cricketTeamId: id, price, sessionId, lotId }),
      db
        .update(cricketTeamState)
        .set({ purse: sql`${cricketTeamState.purse} - ${price}`, spent: sql`${cricketTeamState.spent} + ${price}` })
        .where(eq(cricketTeamState.teamId, teamId)),
    ]);
  };

  if (info.config.franchiseAuctionEnabled) {
    const sessionId = generateId();
    await db.insert(cricketAuctionSessions).values({ id: sessionId, leagueId: lid, type: "franchise", status: "completed", ringOrder: JSON.stringify(teamIds), startedAt: now, completedAt: now });
    for (const teamId of teamIds) {
      const data = (await loadAuctionData(lid))!;
      const options = [...data.pool.realTeams.values()].filter((t) => checkFranchisePurchase(data, teamId, t.id, franchiseOpening(data, t.id)).ok);
      if (!options.length) continue;
      const pick = options[Math.floor(Math.random() * options.length)];
      await record(sessionId, teamId, "franchise", pick.id, pick.name, franchiseOpening(data, pick.id));
      franchises++;
    }
  }

  const sessionId = generateId();
  await db.insert(cricketAuctionSessions).values({ id: sessionId, leagueId: lid, type: "player", status: "completed", ringOrder: JSON.stringify(teamIds), startedAt: now, completedAt: now });
  for (let round = 0; round < info.config.squadRules.maxSize; round++) {
    let bought = 0;
    for (const teamId of teamIds) {
      const data = (await loadAuctionData(lid))!;
      const team = data.teams.get(teamId)!;
      if (playersStillNeeded(team.squad, data.info.config.squadRules, team.penaltySlots) === 0) continue;
      const options = [...data.pool.players.values()].filter((p) => !data.playerOwner.has(p.id) && checkPlayerPurchase(data, teamId, p.id, p.basePrice).ok);
      if (!options.length) continue;
      const pick = options[Math.floor(Math.random() * options.length)];
      await record(sessionId, teamId, "player", pick.id, pick.name, pick.basePrice);
      players++;
      bought++;
    }
    if (bought === 0) break;
  }
  await bumpStateVersion(lid);
  return { ok: true, franchises, players };
}

/** Recent sales (newest first) for the room's feed and the admin's undo list. */
export async function recentSales(leagueId: string, limit = 30) {
  return db
    .select({
      lotId: cricketAuctionLots.id,
      sessionId: cricketAuctionLots.sessionId,
      kind: cricketAuctionLots.lotKind,
      name: cricketAuctionLots.name,
      playerId: cricketAuctionLots.playerId,
      cricketTeamId: cricketAuctionLots.cricketTeamId,
      teamId: cricketAuctionLots.currentHighBidderId,
      price: cricketAuctionLots.currentHighBid,
      wonVia: cricketAuctionLots.wonVia,
      at: cricketAuctionLots.updatedAt,
    })
    .from(cricketAuctionLots)
    .where(and(eq(cricketAuctionLots.leagueId, leagueId), eq(cricketAuctionLots.status, "sold")))
    .orderBy(desc(cricketAuctionLots.updatedAt))
    .limit(limit);
}

/** Recent turn events, for the admin monitor. */
export async function recentTurnEvents(sessionId: string, limit = 40) {
  return db
    .select()
    .from(cricketAuctionTurnEvents)
    .where(eq(cricketAuctionTurnEvents.sessionId, sessionId))
    .orderBy(desc(cricketAuctionTurnEvents.createdAt))
    .limit(limit);
}
