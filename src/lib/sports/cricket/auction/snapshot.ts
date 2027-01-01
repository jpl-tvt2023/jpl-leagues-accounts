/**
 * The auction room's state as one JSON snapshot: sessions (in the order they run), the current
 * session's turn and open lot (with its bids so far), each team's purse, squad make-up and how much
 * it may bid on the lot, franchises with their current opening price, recent sales, and — during the
 * pause after a turn — what that turn came to. With RTM on: the settings, who holds each player's
 * Right to Match, each team's cards left, and the open lot's RTM state. Auction 2's release settings
 * are here; its pending marks never are — this snapshot is public (the stream needs no sign-in). The
 * SSE stream sends it whenever it changes; the room renders only this.
 */

import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { db, cricketAuctionSessions, cricketAuctionLots, cricketAuctionBidLogs, cricketAuctionTurnEvents, type CricketAuctionSession, type CricketRole } from "@/lib/db";
import { nextMinBid, squadCap } from "./rules";
import { checkFranchisePurchase, checkPlayerPurchase, franchiseOpening, loadAuctionData, maxBidFor, rtmCardsLeftFor } from "./data";
import { getOpenLot, parseIdList } from "./engine";
import { orderForStart } from "./turns";
import { recentSales } from "./actions";
import { pickPauseOutcome, TURN_OUTCOME_EVENTS, type PauseOutcome } from "./outcome";
import { rtmOn, type RtmCardUse, type RtmPhase } from "./rtm";
import { sortSessions } from "./rounds";
import { confirmDueReleases } from "./releases";

export type { PauseOutcome } from "./outcome";

/** Bids shown with the open lot (the newest win if a lot ever had more). */
const LOT_HISTORY_LIMIT = 60;

/** The lot's log lines shown live: the nomination, bids, and Right to Match moves. */
export const LOT_HISTORY_TYPES = ["nomination", "bid", "rtm-match", "rtm-pass", "rtm-raise", "rtm-keep"] as const;

export interface LotBid {
  teamId: string;
  amount: number;
  /** rtm-match / rtm-pass: the holder matched or let him go; rtm-raise / rtm-keep: the final raise, or none. */
  type: (typeof LOT_HISTORY_TYPES)[number];
  at: string;
}

/** The open lot's Right to Match, when its player has a holder and the session has RTM on. */
export interface SnapshotLotRtm {
  holderTeamId: string;
  holderCardsLeft: number;
  /** Null while bidding; then offer → raise → rematch, each until the lot's `expiresAt`. */
  phase: RtmPhase | null;
  /** The holder could pay the current price (and so match it). */
  holderCanMatch: boolean;
  /** The smallest final raise. */
  raiseMin: number;
}

/** A session's RTM settings; null when it has no RTM. */
export interface SnapshotRtmSettings {
  cards: number;
  finalRaise: boolean;
  seconds: number;
  raiseSeconds: number;
  cardUse: RtmCardUse;
}

function rtmSettings(s: CricketAuctionSession): SnapshotRtmSettings | null {
  return rtmOn(s) ? { cards: s.rtmCards, finalRaise: s.rtmFinalRaise, seconds: s.rtmSeconds, raiseSeconds: s.rtmRaiseSeconds, cardUse: s.rtmCardUse } : null;
}

/** Auction 2's release settings (null for any other session): the marks themselves are private. */
export interface SnapshotReleaseSettings {
  maxReleases: number;
  /** % of the price paid that a release gives back. */
  refundPercent: number;
  /** The release deadline; null = releases close when the auction starts. */
  closeAt: string | null;
  /** When the releases were confirmed; null until then. */
  confirmedAt: string | null;
}

function releaseSettings(s: CricketAuctionSession): SnapshotReleaseSettings | null {
  return s.round === 2
    ? { maxReleases: s.maxReleases, refundPercent: s.releaseRefundPercent, closeAt: s.releasesCloseAt?.toISOString() ?? null, confirmedAt: s.releasesConfirmedAt?.toISOString() ?? null }
    : null;
}

export interface SnapshotLot {
  id: string;
  kind: "player" | "franchise";
  playerId: number | null;
  cricketTeamId: number | null;
  name: string;
  openingPrice: number;
  currentHighBid: number;
  currentHighBidderId: string;
  nominatorTeamId: string;
  expiresAt: string;
  nextMinBid: number;
  lotNumber: number;
  /** The nomination, every bid and RTM move so far, oldest first. */
  history: LotBid[];
  rtm: SnapshotLotRtm | null;
}

export interface AuctionSnapshot {
  serverTime: string;
  leagueId: string;
  /** False in a league with no franchise auction (every Simple league): `franchises` is then empty. */
  franchiseEnabled: boolean;
  /** In the order they run: the main auction (round 1), then Auction 2 (round 2). */
  sessions: Array<{
    id: string;
    type: "franchise" | "player";
    /** 1 = the main auction; 2 = Auction 2. */
    round: number;
    status: "pending" | "active" | "paused" | "completed";
    scheduledAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    /** The nomination order. Before the start: the admin's planned order, or [] (drawn at the start). */
    ring: string[];
    /** Pending with an order the admin set (Start will use it). */
    orderPlanned: boolean;
    bidTimerSeconds: number;
    nominationTimeoutSeconds: number;
    intermissionSeconds: number;
    rtm: SnapshotRtmSettings | null;
    releases: SnapshotReleaseSettings | null;
  }>;
  current: null | {
    sessionId: string;
    type: "franchise" | "player";
    round: number;
    status: "pending" | "active" | "paused" | "completed";
    /** As `sessions[].ring`: before the start, the planned order or []. */
    ring: string[];
    /** Pending with an order the admin set (Start will use it). */
    orderPlanned: boolean;
    currentNominatorIndex: number;
    /** Null before the start. */
    nominatorTeamId: string | null;
    nominationDeadline: string | null;
    intermissionUntil: string | null;
    makeupQueue: string[];
    /** Where the ring resumes once owed make-up turns are served (null: it just continues). */
    ringReturnIndex: number | null;
    bidTimerSeconds: number;
    nominationTimeoutSeconds: number;
    intermissionSeconds: number;
    scheduledAt: string | null;
    /** Set while paused; countdowns freeze at this moment (deadlines move on when it resumes). */
    pausedAt: string | null;
    soldCount: number;
    /** RTM settings; null when this session has no RTM. */
    rtm: SnapshotRtmSettings | null;
    /** Auction 2's release settings; null for any other session. */
    releases: SnapshotReleaseSettings | null;
    lot: SnapshotLot | null;
    /** During the pause after a turn: what that turn came to (a sale, or a missed turn). */
    lastOutcome: PauseOutcome | null;
  };
  teams: Array<{
    id: string;
    name: string;
    /** The franchise's name once the team owns one, else its own name. */
    displayName: string;
    purse: number;
    spent: number;
    squadSize: number;
    cap: number;
    penaltySlots: number;
    franchiseId: number | null;
    roleCounts: Record<CricketRole, number>;
    overseas: number;
    /** Most this team may bid on the open lot (or on a new nomination); 0 when it can't. */
    maxBid: number;
    /** May bid on the open lot right now (never while its Right to Match is being decided). */
    canBid: boolean;
    /** RTM cards left in the current session (0 without RTM). */
    rtmCardsLeft: number;
  }>;
  /** With RTM on in the current session: each released player's holder. */
  rtmRights: Array<{ playerId: number; teamId: string }>;
  franchises: Array<{ id: number; code: string; name: string; basePrice: number; openingPrice: number; ownerTeamId: string | null }>;
  sales: Array<{ lotId: string; kind: "player" | "franchise"; name: string; teamId: string; price: number; at: string; viaRtm: boolean }>;
}

/** The session the room should show: a running one, else the next to run, else the last finished. */
export function pickCurrent<T extends { status: string }>(sessions: T[]): T | null {
  return (
    sessions.find((s) => s.status === "active" || s.status === "paused") ??
    sessions.find((s) => s.status === "pending") ??
    [...sessions].reverse().find((s) => s.status === "completed") ??
    null
  );
}

/** The league's sessions, in the order they run. */
async function loadSessions(leagueId: string): Promise<CricketAuctionSession[]> {
  return sortSessions(await db.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, leagueId)));
}

export async function buildAuctionSnapshot(leagueId: string): Promise<AuctionSnapshot | null> {
  const loaded = await loadAuctionData(leagueId);
  if (!loaded) return null;
  const lid = loaded.info.league.id;
  const loadedSessions = await loadSessions(lid);
  // Auction 2's deadline passed since the last read: confirm its releases first (best-effort — a
  // colliding write just leaves it to the next read), then read the squads and purses again.
  let confirmed = false;
  try {
    confirmed = await confirmDueReleases(lid, loadedSessions);
  } catch (err) {
    console.warn("cricket auction snapshot: confirming releases skipped:", err instanceof Error ? err.message : err);
  }
  const data = confirmed ? ((await loadAuctionData(lid)) ?? loaded) : loaded;
  const sessions = confirmed ? await loadSessions(lid) : loadedSessions;
  const current = pickCurrent(sessions);
  const lot = current ? await getOpenLot(current.id) : null;
  const [sold] = current
    ? await db
        .select({ n: count() })
        .from(cricketAuctionLots)
        .where(and(eq(cricketAuctionLots.sessionId, current.id), eq(cricketAuctionLots.status, "sold")))
    : [{ n: 0 }];
  // A pending session's ring is the admin's planned order; one that no longer names every team
  // once isn't used at the start (see orderForStart), so it shows as [] — drawn at the start.
  const teamIds = [...data.teams.keys()];
  const ringOf = (s: { status: string; ringOrder: string }) => {
    const ids = parseIdList(s.ringOrder);
    return s.status === "pending" ? (orderForStart(ids, teamIds) ?? []) : ids;
  };
  const ring = current ? ringOf(current) : [];
  const rules = data.info.config.squadRules;
  const sales = await recentSales(lid, 20);
  const [history, lastOutcome] = await Promise.all([lot ? lotHistory(lot.id) : Promise.resolve([]), current?.intermissionUntil ? pauseOutcome(current.id, sales) : Promise.resolve(null)]);

  const franchiseEnabled = data.info.config.franchiseAuctionEnabled;
  const rtm = current ? rtmSettings(current) : null;
  const cardsLeft = (teamId: string) => (current && rtm ? rtmCardsLeftFor(data, current, teamId) : 0);
  // The open lot's holder: the team it was offered to once in play, else the player's holder.
  const holder =
    lot && current
      ? lot.rtmPhase && lot.rtmTeamId
        ? lot.rtmTeamId
        : rtm && lot.lotKind === "player" && lot.playerId != null
          ? (data.rtmHolder.get(lot.playerId) ?? null)
          : null
      : null;
  return {
    serverTime: new Date().toISOString(),
    leagueId: lid,
    franchiseEnabled,
    sessions: sessions.map((s) => {
      const sessionRing = ringOf(s);
      return {
        id: s.id,
        type: s.type,
        round: s.round,
        status: s.status,
        scheduledAt: s.scheduledAt?.toISOString() ?? null,
        startedAt: s.startedAt?.toISOString() ?? null,
        completedAt: s.completedAt?.toISOString() ?? null,
        ring: sessionRing,
        orderPlanned: s.status === "pending" && sessionRing.length > 0,
        bidTimerSeconds: s.bidTimerSeconds,
        nominationTimeoutSeconds: s.nominationTimeoutSeconds,
        intermissionSeconds: s.intermissionSeconds,
        rtm: rtmSettings(s),
        releases: releaseSettings(s),
      };
    }),
    current: current && {
      sessionId: current.id,
      type: current.type,
      round: current.round,
      status: current.status,
      ring,
      orderPlanned: current.status === "pending" && ring.length > 0,
      currentNominatorIndex: current.currentNominatorIndex,
      nominatorTeamId: current.status === "pending" ? null : (ring[current.currentNominatorIndex] ?? null),
      nominationDeadline: current.nominationDeadline?.toISOString() ?? null,
      intermissionUntil: current.intermissionUntil?.toISOString() ?? null,
      makeupQueue: parseIdList(current.makeupQueue),
      ringReturnIndex: current.ringReturnIndex,
      bidTimerSeconds: current.bidTimerSeconds,
      nominationTimeoutSeconds: current.nominationTimeoutSeconds,
      intermissionSeconds: current.intermissionSeconds,
      scheduledAt: current.scheduledAt?.toISOString() ?? null,
      pausedAt: current.pausedAt?.toISOString() ?? null,
      soldCount: sold.n,
      rtm,
      releases: releaseSettings(current),
      lastOutcome,
      lot: lot && {
        id: lot.id,
        kind: lot.lotKind,
        playerId: lot.playerId,
        cricketTeamId: lot.cricketTeamId,
        name: lot.name,
        openingPrice: lot.openingPrice,
        currentHighBid: lot.currentHighBid,
        currentHighBidderId: lot.currentHighBidderId,
        nominatorTeamId: lot.nominatorTeamId,
        expiresAt: lot.expiresAt.toISOString(),
        nextMinBid: nextMinBid(lot.currentHighBid),
        lotNumber: sold.n + 1,
        history,
        rtm: holder
          ? {
              holderTeamId: holder,
              holderCardsLeft: cardsLeft(holder),
              phase: lot.rtmPhase,
              holderCanMatch: lot.playerId != null && checkPlayerPurchase(data, holder, lot.playerId, lot.currentHighBid).ok,
              raiseMin: nextMinBid(lot.currentHighBid),
            }
          : null,
      },
    },
    teams: [...data.teams.values()]
      .map((t) => {
        const kind = lot?.lotKind ?? current?.type ?? "player";
        const maxBid = Math.max(0, maxBidFor(data, t.id, kind, lot?.playerId ?? undefined));
        const min = lot ? nextMinBid(lot.currentHighBid) : 0;
        const canBid =
          !!lot &&
          !lot.rtmPhase &&
          lot.currentHighBidderId !== t.id &&
          (lot.lotKind === "player" ? checkPlayerPurchase(data, t.id, lot.playerId!, min).ok : checkFranchisePurchase(data, t.id, lot.cricketTeamId!, min).ok);
        return {
          id: t.id,
          name: t.name,
          displayName: (t.franchiseId !== null && data.pool.realTeams.get(t.franchiseId)?.name) || t.name,
          purse: t.purse,
          spent: t.spent,
          squadSize: t.squad.size,
          cap: squadCap(rules, t.penaltySlots),
          penaltySlots: t.penaltySlots,
          franchiseId: t.franchiseId,
          roleCounts: { ...t.squad.roleCounts },
          overseas: t.squad.overseas,
          maxBid,
          canBid,
          rtmCardsLeft: cardsLeft(t.id),
        };
      })
      .sort((a, b) => ring.indexOf(a.id) - ring.indexOf(b.id) || a.name.localeCompare(b.name)),
    franchises: [...(franchiseEnabled ? data.pool.realTeams.values() : [])]
      .map((t) => ({ id: t.id, code: t.code, name: t.name, basePrice: t.basePrice, openingPrice: franchiseOpening(data, t.id), ownerTeamId: data.franchiseOwner.get(t.id) ?? null }))
      .sort((a, b) => a.code.localeCompare(b.code)),
    rtmRights: rtm ? [...data.rtmHolder].map(([playerId, teamId]) => ({ playerId, teamId })).sort((a, b) => a.playerId - b.playerId) : [],
    sales: sales.map((s) => ({ lotId: s.lotId, kind: s.kind, name: s.name, teamId: s.teamId, price: s.price, at: s.at.toISOString(), viaRtm: s.wonVia === "rtm" })),
  };
}

/**
 * The open lot's nomination, bids and RTM moves, oldest first (one indexed read by lot). Times are
 * whole seconds, so moves in one second fall back to the amount, then to the order they were written.
 */
async function lotHistory(lotId: string): Promise<LotBid[]> {
  const rows = await db
    .select({ teamId: cricketAuctionBidLogs.teamId, amount: cricketAuctionBidLogs.amount, type: cricketAuctionBidLogs.type, at: cricketAuctionBidLogs.createdAt })
    .from(cricketAuctionBidLogs)
    .where(and(eq(cricketAuctionBidLogs.lotId, lotId), inArray(cricketAuctionBidLogs.type, [...LOT_HISTORY_TYPES])))
    .orderBy(desc(cricketAuctionBidLogs.createdAt), desc(cricketAuctionBidLogs.amount), sql`rowid desc`)
    .limit(LOT_HISTORY_LIMIT);
  return rows.reverse().map((r) => ({ teamId: r.teamId, amount: r.amount, type: r.type as LotBid["type"], at: r.at.toISOString() }));
}

/** What the turn before this pause came to: its sale, or the missed turn. Read only during a pause. */
async function pauseOutcome(sessionId: string, sales: Awaited<ReturnType<typeof recentSales>>): Promise<PauseOutcome | null> {
  const [lastEvent] = await db
    .select({ event: cricketAuctionTurnEvents.event, teamId: cricketAuctionTurnEvents.teamId, at: cricketAuctionTurnEvents.createdAt })
    .from(cricketAuctionTurnEvents)
    .where(and(eq(cricketAuctionTurnEvents.sessionId, sessionId), inArray(cricketAuctionTurnEvents.event, [...TURN_OUTCOME_EVENTS])))
    .orderBy(desc(cricketAuctionTurnEvents.createdAt))
    .limit(1);
  const sale = sales.find((x) => x.sessionId === sessionId);
  let lotNumber = 0;
  if (sale) {
    const [n] = await db
      .select({ n: count() })
      .from(cricketAuctionLots)
      .where(and(eq(cricketAuctionLots.sessionId, sessionId), eq(cricketAuctionLots.status, "sold")));
    lotNumber = n.n;
  }
  return pickPauseOutcome({
    lastEvent: lastEvent ?? null,
    lastSale: sale
      ? {
          lotId: sale.lotId,
          kind: sale.kind,
          name: sale.name,
          playerId: sale.playerId,
          cricketTeamId: sale.cricketTeamId,
          teamId: sale.teamId,
          price: sale.price,
          at: sale.at,
          lotNumber,
          viaRtm: sale.wonVia === "rtm",
        }
      : null,
  });
}

/** The current session id, for the stream to tick. */
export function currentSessionId(snapshot: AuctionSnapshot): string | null {
  return snapshot.current?.sessionId ?? null;
}
