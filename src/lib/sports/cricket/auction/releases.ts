/**
 * Auction 2's releases, on the database (the rules are in rounds.ts). Each team marks squad players
 * to let go until the releases are confirmed — at the admin's deadline, or when Auction 2 starts.
 * Confirming deletes their squad rows (so every squad reader stays as it was), credits each refund
 * (the session's % of the price paid) to the purse and to `refunded`, and keeps the history in
 * cricket_releases. Pending marks are private to the team and the admins — the auction room's
 * snapshot is public, so they never go in it; confirmed releases are public.
 *
 * Nothing runs on a timer: `confirmDueReleases` confirms once the deadline has passed, from the
 * reads that show squads or purses (the auction room, the league view, the console). Marking checks
 * the deadline itself, so a confirmation that comes late is harmless.
 */

import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import {
  db,
  teams,
  cricketAuctionSessions,
  cricketFixtures,
  cricketLeagueConfig,
  cricketPlayers,
  cricketReleases,
  cricketSquadPlayers,
  cricketTeamState,
  type CricketAuctionSession,
} from "@/lib/db";
import { generateId } from "@/lib/id";
import { loadCricketLeague } from "../league";
import { saveSnapshot } from "../backup";
import { logTurnEvent, type ActionResult } from "./engine";
import { auction2Of, planReleaseConfirmation, planReleaseMark, planReleaseUndo, releaseRefund, releasesDue, releaseWindow, seasonStarted, sortSessions } from "./rounds";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const fail = (status: number, error: string) => ({ ok: false as const, status, error });

function isUniqueViolation(err: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String((err as { cause?: unknown })?.cause ?? "") + String(err));
}

/** When the season's first match starts (the tournament's earliest fixture); null before there are any. */
export async function firstMatchAt(tournamentId: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: cricketFixtures.startsAt })
    .from(cricketFixtures)
    .where(eq(cricketFixtures.tournamentId, tournamentId))
    .orderBy(asc(cricketFixtures.startsAt))
    .limit(1);
  return row?.at ?? null;
}

/** The league's sessions, in the order they run. */
async function sessionsOf(leagueId: string): Promise<CricketAuctionSession[]> {
  return sortSessions(await db.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, leagueId)));
}

// ─── Marking ──────────────────────────────────────────────────────────────────

/**
 * Mark a player in `teamId`'s squad for release in Auction 2 (`mark`), or cancel the mark. Checked
 * in one write transaction against the session as it is then, so a mark can't slip past the
 * confirmation or the team's limit. `by` is who did it: the team's manager, or an admin for it.
 */
export async function setRelease(
  leagueId: string,
  teamId: string,
  playerId: number,
  mark: boolean,
  by: { userId: string | null; actor: "team" | "admin" },
): Promise<ActionResult<{ marked: number; maxReleases: number }>> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const lid = info.league.id;
  const a2 = auction2Of(await sessionsOf(lid));
  if (!a2) return fail(409, "There's no Auction 2 taking releases");
  const [player] = await db
    .select({ name: cricketPlayers.name })
    .from(cricketPlayers)
    .where(and(eq(cricketPlayers.id, playerId), eq(cricketPlayers.tournamentId, info.tournament.id)))
    .limit(1);
  if (!player) return fail(400, "No such player in this tournament");
  const firstMatch = await firstMatchAt(info.tournament.id);
  const now = new Date();

  const result = await db.transaction(async (tx) => {
    const [s] = await tx.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.id, a2.id)).limit(1);
    if (!s) return fail(409, "There's no Auction 2 taking releases");
    const [row] = await tx
      .select()
      .from(cricketSquadPlayers)
      .where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.playerId, playerId)))
      .limit(1);
    const mine = await tx
      .select({ playerId: cricketReleases.playerId })
      .from(cricketReleases)
      .where(and(eq(cricketReleases.sessionId, s.id), eq(cricketReleases.teamId, teamId)));
    const plan = planReleaseMark({
      window: releaseWindow(s, { now, firstMatchAt: firstMatch }),
      mark,
      inSquad: row?.teamId === teamId,
      marked: mine.some((r) => r.playerId === playerId),
      teamMarks: mine.length,
      maxReleases: s.maxReleases,
    });
    if (!plan.ok) return fail(plan.status, plan.error);
    if (plan.change === "add" && row) {
      await tx.insert(cricketReleases).values({
        id: generateId(),
        leagueId: lid,
        sessionId: s.id,
        teamId,
        playerId,
        status: "pending",
        price: row.price,
        acquiredVia: row.acquiredVia,
        sourceSessionId: row.sessionId,
        sourceLotId: row.lotId,
        markedBy: by.userId,
        createdAt: now,
      });
    } else if (plan.change === "remove") {
      await tx
        .delete(cricketReleases)
        .where(and(eq(cricketReleases.sessionId, s.id), eq(cricketReleases.teamId, teamId), eq(cricketReleases.playerId, playerId), eq(cricketReleases.status, "pending")));
    }
    const marked = mine.length + (plan.change === "add" ? 1 : plan.change === "remove" ? -1 : 0);
    return { ok: true as const, change: plan.change, marked, maxReleases: s.maxReleases };
  });
  if (!result.ok) return result;
  if (result.change !== "none") {
    await logTurnEvent({
      sessionId: a2.id,
      leagueId: lid,
      teamId,
      event: mark ? "release-marked" : "release-cancelled",
      actor: by.actor,
      detail: { playerId, name: player.name, marked: result.marked },
    });
  }
  return { ok: true, marked: result.marked, maxReleases: result.maxReleases };
}

// ─── Confirming ───────────────────────────────────────────────────────────────

export interface ReleaseConfirmation {
  /** How many releases were confirmed. */
  count: number;
  /** teamId → the refund credited to its purse. */
  refunds: Record<string, number>;
}

/**
 * Confirm Auction 2's releases inside `tx`: claim the confirmation (exactly one caller wins it),
 * then for each pending release delete its squad row, credit its refund at the session's refund %
 * as it is now, and keep where the player came from. Null when they were already confirmed. The
 * caller has checked that the season's first match hasn't begun.
 */
export async function confirmReleasesTx(tx: Tx, session: CricketAuctionSession, now: Date): Promise<ReleaseConfirmation | null> {
  const claimed = await tx
    .update(cricketAuctionSessions)
    .set({ releasesConfirmedAt: now })
    .where(and(eq(cricketAuctionSessions.id, session.id), eq(cricketAuctionSessions.round, 2), isNull(cricketAuctionSessions.releasesConfirmedAt)));
  if (claimed.rowsAffected === 0) return null;
  const [current] = await tx.select({ percent: cricketAuctionSessions.releaseRefundPercent }).from(cricketAuctionSessions).where(eq(cricketAuctionSessions.id, session.id));
  const marks = await tx.select().from(cricketReleases).where(and(eq(cricketReleases.sessionId, session.id), eq(cricketReleases.status, "pending")));
  const rows = marks.length
    ? await tx
        .select()
        .from(cricketSquadPlayers)
        .where(and(eq(cricketSquadPlayers.leagueId, session.leagueId), inArray(cricketSquadPlayers.playerId, marks.map((m) => m.playerId))))
    : [];
  const rowOf = new Map(rows.map((r) => [r.playerId, r]));
  // Squads can't change while Auction 2 is pending, so every mark still has its squad row; one that
  // somehow doesn't is dropped rather than refunded.
  const valid = marks.flatMap((m) => {
    const row = rowOf.get(m.playerId);
    return row && row.teamId === m.teamId ? [{ id: m.id, teamId: m.teamId, price: row.price, row }] : [];
  });
  const dropped = marks.filter((m) => !valid.some((v) => v.id === m.id)).map((m) => m.id);
  const plan = planReleaseConfirmation(valid, current?.percent ?? session.releaseRefundPercent);
  for (const r of plan.releases) {
    await tx
      .update(cricketReleases)
      .set({ status: "confirmed", price: r.price, refund: r.refund, acquiredVia: r.row.acquiredVia, sourceSessionId: r.row.sessionId, sourceLotId: r.row.lotId, confirmedAt: now })
      .where(eq(cricketReleases.id, r.id));
  }
  if (plan.releases.length) await tx.delete(cricketSquadPlayers).where(inArray(cricketSquadPlayers.id, plan.releases.map((r) => r.row.id)));
  if (dropped.length) await tx.delete(cricketReleases).where(inArray(cricketReleases.id, dropped));
  for (const [teamId, refund] of plan.byTeam) {
    await tx
      .update(cricketTeamState)
      .set({ purse: sql`${cricketTeamState.purse} + ${refund}`, refunded: sql`${cricketTeamState.refunded} + ${refund}`, updatedAt: now })
      .where(eq(cricketTeamState.teamId, teamId));
  }
  await tx
    .update(cricketLeagueConfig)
    .set({ stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`, updatedAt: now })
    .where(eq(cricketLeagueConfig.leagueId, session.leagueId));
  return { count: plan.releases.length, refunds: Object.fromEntries(plan.byTeam) };
}

/** After a confirmation commits: the turn event, and the `auction-2-releases` backup. Neither may fail it. */
export async function afterReleasesConfirmed(session: CricketAuctionSession, result: ReleaseConfirmation, by: "deadline" | "start" | "admin"): Promise<void> {
  await logTurnEvent({ sessionId: session.id, leagueId: session.leagueId, event: "releases-confirmed", actor: by === "deadline" ? "stream" : "admin", detail: { by, ...result } });
  await saveSnapshot(session.leagueId, "auction-2-releases", null).catch((err) => console.error("cricket auto-snapshot (Auction 2 releases) failed:", err));
}

/**
 * The admin closes the releases now, ahead of the deadline or the start: they are confirmed as
 * they stand (see confirmReleasesTx). Not once the season's first match has begun.
 */
export async function closeReleasesNow(leagueId: string, sessionId: string): Promise<ActionResult<{ count: number }>> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return fail(404, "Not a cricket league");
  const [s] = await db
    .select()
    .from(cricketAuctionSessions)
    .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.leagueId, info.league.id)))
    .limit(1);
  if (!s || s.round !== 2) return fail(404, "That isn't this league's Auction 2");
  if (s.status !== "pending" || s.releasesConfirmedAt) return fail(409, "The releases are already confirmed");
  const now = new Date();
  const firstMatch = await firstMatchAt(info.tournament.id);
  if (seasonStarted(firstMatch, now)) return fail(409, "The season has started — Auction 2's releases can't be confirmed; delete Auction 2 instead");
  const result = await db.transaction((tx) => confirmReleasesTx(tx, s, now));
  if (!result) return fail(409, "The releases are already confirmed");
  await afterReleasesConfirmed(s, result, "admin");
  return { ok: true, count: result.count };
}

/**
 * Confirm Auction 2's releases if its deadline has passed. Cheap when nothing is due: given the
 * league's sessions it checks them in memory, otherwise one indexed query. Never once the season's
 * first match has begun (the admin then deletes Auction 2, which puts everything back). True when it
 * confirmed them just now — the caller's squads and purses are then out of date.
 */
export async function confirmDueReleases(leagueId: string, sessions?: CricketAuctionSession[]): Promise<boolean> {
  const now = new Date();
  const due = sessions
    ? sessions.find((s) => s.leagueId === leagueId && releasesDue(s, now))
    : (
        await db
          .select()
          .from(cricketAuctionSessions)
          .where(
            and(
              eq(cricketAuctionSessions.leagueId, leagueId),
              eq(cricketAuctionSessions.round, 2),
              eq(cricketAuctionSessions.status, "pending"),
              isNull(cricketAuctionSessions.releasesConfirmedAt),
              lte(cricketAuctionSessions.releasesCloseAt, now),
            ),
          )
          .limit(1)
      )[0];
  if (!due) return false;
  const [config] = await db.select({ tournamentId: cricketLeagueConfig.tournamentId }).from(cricketLeagueConfig).where(eq(cricketLeagueConfig.leagueId, due.leagueId)).limit(1);
  if (!config || seasonStarted(await firstMatchAt(config.tournamentId), now)) return false;
  const result = await db.transaction((tx) => confirmReleasesTx(tx, due, now));
  if (!result) return false;
  await afterReleasesConfirmed(due, result, "deadline");
  return true;
}

// ─── Deleting Auction 2 ───────────────────────────────────────────────────────

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Delete Auction 2 before it starts. Confirmed releases are undone: each player goes back to the
 * squad he left (with the session and lot he was bought in) and each team gives its refunds back —
 * refused when a team has already spent part of them. Pending marks go with it.
 */
export async function deleteAuction2(leagueId: string, sessionId: string): Promise<ActionResult<{ restored: number }>> {
  const now = new Date();
  try {
    const restored = await db.transaction(async (tx) => {
      const [s] = await tx
        .select()
        .from(cricketAuctionSessions)
        .where(and(eq(cricketAuctionSessions.id, sessionId), eq(cricketAuctionSessions.leagueId, leagueId)))
        .limit(1);
      if (!s || s.status !== "pending") throw new Refused(400, "Only a session that hasn't started can be deleted");
      const confirmed = await tx.select().from(cricketReleases).where(and(eq(cricketReleases.sessionId, s.id), eq(cricketReleases.status, "confirmed")));
      if (confirmed.length) {
        const states = await tx
          .select({ teamId: cricketTeamState.teamId, purse: cricketTeamState.purse, name: teams.name })
          .from(cricketTeamState)
          .innerJoin(teams, eq(teams.id, cricketTeamState.teamId))
          .where(inArray(cricketTeamState.teamId, [...new Set(confirmed.map((r) => r.teamId))]));
        const plan = planReleaseUndo(
          confirmed.map((r) => ({ teamId: r.teamId, refund: r.refund ?? 0 })),
          new Map(states.map((t) => [t.teamId, t.purse])),
        );
        if (!plan.ok) {
          const names = states.filter((t) => plan.teamIds.includes(t.teamId)).map((t) => t.name);
          throw new Refused(409, `${names.join(", ")} already spent part of the release refund — Auction 2 can't be deleted now`);
        }
        // Back with the session they were bought in, when it's still there (it always is, short of a reset).
        const known = new Set((await tx.select({ id: cricketAuctionSessions.id }).from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, leagueId))).map((x) => x.id));
        await tx.insert(cricketSquadPlayers).values(
          confirmed.map((r) => ({
            id: generateId(),
            leagueId,
            teamId: r.teamId,
            playerId: r.playerId,
            price: r.price,
            sessionId: r.sourceSessionId && known.has(r.sourceSessionId) ? r.sourceSessionId : null,
            lotId: r.sourceLotId,
            acquiredVia: r.acquiredVia,
            acquiredAt: now,
          })),
        );
        for (const [teamId, refund] of plan.byTeam) {
          await tx
            .update(cricketTeamState)
            .set({ purse: sql`${cricketTeamState.purse} - ${refund}`, refunded: sql`${cricketTeamState.refunded} - ${refund}`, updatedAt: now })
            .where(eq(cricketTeamState.teamId, teamId));
        }
      }
      await tx.delete(cricketReleases).where(eq(cricketReleases.sessionId, s.id));
      const gone = await tx.delete(cricketAuctionSessions).where(and(eq(cricketAuctionSessions.id, s.id), eq(cricketAuctionSessions.status, "pending")));
      if (gone.rowsAffected === 0) throw new Refused(400, "Only a session that hasn't started can be deleted");
      await tx
        .update(cricketLeagueConfig)
        .set({ stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`, updatedAt: now })
        .where(eq(cricketLeagueConfig.leagueId, leagueId));
      return confirmed.length;
    });
    return { ok: true, restored };
  } catch (err) {
    if (err instanceof Refused) return fail(err.status, err.message);
    if (isUniqueViolation(err)) return fail(409, "A released player is in another squad now — Auction 2 can't be deleted");
    throw err;
  }
}

// ─── Reading ──────────────────────────────────────────────────────────────────

export interface Auction2Info {
  sessionId: string;
  status: CricketAuctionSession["status"];
  maxReleases: number;
  releaseRefundPercent: number;
  releasesCloseAt: string | null;
  releasesConfirmedAt: string | null;
  /** Whether teams may mark or cancel releases now, and if not, why. */
  open: boolean;
  closedReason: string | null;
}

export interface ReleaseRow {
  teamId: string;
  playerId: number;
  name: string;
  status: "pending" | "confirmed";
  price: number;
  /** Confirmed: what came back. Pending: what would, at the refund % as it is now. */
  refund: number;
  acquiredVia: "auction" | "retained";
}

/**
 * Auction 2 and its releases as the team `teamId` may see them (its own marks and releases), or the
 * console (null: every team's). `auction2` is null when the league has no Auction 2.
 */
export async function releasesView(leagueId: string, teamId: string | null): Promise<{ auction2: Auction2Info | null; releases: ReleaseRow[] }> {
  const info = await loadCricketLeague(leagueId);
  if (!info) return { auction2: null, releases: [] };
  const a2 = auction2Of(await sessionsOf(info.league.id));
  if (!a2) return { auction2: null, releases: [] };
  const window = releaseWindow(a2, { now: new Date(), firstMatchAt: await firstMatchAt(info.tournament.id) });
  const rows = await db
    .select({
      teamId: cricketReleases.teamId,
      playerId: cricketReleases.playerId,
      name: cricketPlayers.name,
      status: cricketReleases.status,
      price: cricketReleases.price,
      refund: cricketReleases.refund,
      acquiredVia: cricketReleases.acquiredVia,
    })
    .from(cricketReleases)
    .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketReleases.playerId))
    .where(and(eq(cricketReleases.sessionId, a2.id), teamId ? eq(cricketReleases.teamId, teamId) : undefined))
    .orderBy(asc(cricketReleases.createdAt), asc(cricketPlayers.name));
  return {
    auction2: {
      sessionId: a2.id,
      status: a2.status,
      maxReleases: a2.maxReleases,
      releaseRefundPercent: a2.releaseRefundPercent,
      releasesCloseAt: a2.releasesCloseAt?.toISOString() ?? null,
      releasesConfirmedAt: a2.releasesConfirmedAt?.toISOString() ?? null,
      open: window.open,
      closedReason: window.open ? null : window.reason,
    },
    releases: rows.map((r) => ({ ...r, refund: r.status === "confirmed" ? (r.refund ?? 0) : releaseRefund(r.price, a2.releaseRefundPercent) })),
  };
}

/** The most releases any one team has marked in Auction 2 (what its "releases per team" can't go below). */
export async function mostMarked(sessionId: string): Promise<number> {
  const rows = await db
    .select({ n: sql<number>`count(*)` })
    .from(cricketReleases)
    .where(eq(cricketReleases.sessionId, sessionId))
    .groupBy(cricketReleases.teamId);
  return rows.reduce((m, r) => Math.max(m, Number(r.n)), 0);
}
