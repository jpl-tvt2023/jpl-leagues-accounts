/**
 * Auction rounds, as pure rules. A league's main auction is round 1: its franchise auction (a
 * Classic league with franchises) and then its player auction. Auction 2 is round 2: one more
 * player auction, once the main one has completed and before the season's first match, where each
 * team may first release up to a set number of players for a refund — a % of what it paid — and
 * then buy replacements (for players ruled out, or who don't turn up). One per league, no RTM.
 *
 * Squads never change once matches are played (scoring has no time windows), which is why Auction 2
 * and its releases are refused once the first match has begun.
 * Unit-tested in tests/unit/cricket-auction-rounds.test.ts.
 */

import { formatIst } from "../sheets/ist";

type SessionType = "franchise" | "player";
type SessionStatus = "pending" | "active" | "paused" | "completed";

export interface RoundSession {
  id: string;
  type: SessionType;
  round: number;
  status: SessionStatus;
  createdAt: Date;
}

const TYPE_RANK: Record<SessionType, number> = { franchise: 0, player: 1 };

/**
 * The order sessions run in: by round, the franchise auction before the player auction, then by
 * creation. Times are whole seconds (a simulated auction makes both in one), so ties fall to the id.
 */
export function sessionOrder(a: Pick<RoundSession, "id" | "type" | "round" | "createdAt">, b: Pick<RoundSession, "id" | "type" | "round" | "createdAt">): number {
  return (
    a.round - b.round ||
    TYPE_RANK[a.type] - TYPE_RANK[b.type] ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function sortSessions<T extends Pick<RoundSession, "id" | "type" | "round" | "createdAt">>(sessions: T[]): T[] {
  return [...sessions].sort(sessionOrder);
}

/** The main auction's player session. */
export function mainPlayerSession<T extends Pick<RoundSession, "type" | "round">>(sessions: T[]): T | null {
  return sessions.find((s) => s.type === "player" && s.round === 1) ?? null;
}

/** The league's Auction 2, if it has one. */
export function auction2Of<T extends Pick<RoundSession, "round">>(sessions: T[]): T | null {
  return sessions.find((s) => s.round === 2) ?? null;
}

/**
 * Whether a lot's sale is final: no undo, no move. The main auction's sales (franchises and
 * players) are final once its player auction completes; Auction 2's once Auction 2 completes.
 */
export function salesFinal(lotSession: Pick<RoundSession, "round" | "status">, sessions: Array<Pick<RoundSession, "type" | "round" | "status">>): boolean {
  if (lotSession.round === 2) return lotSession.status === "completed";
  return mainPlayerSession(sessions)?.status === "completed";
}

/**
 * Penalty slots can be redeemed until the league's last player auction completes: the main one,
 * or Auction 2 once there is one (a missed nomination there costs a slot too).
 */
export function penaltyRedeemOpen(sessions: Array<Pick<RoundSession, "type" | "round" | "status">>): boolean {
  const last = auction2Of(sessions) ?? mainPlayerSession(sessions);
  return !last || last.status !== "completed";
}

/** Whether the season's first match has begun (no fixtures yet: it hasn't). */
export function seasonStarted(firstMatchAt: Date | null, now: Date): boolean {
  return firstMatchAt !== null && now.getTime() >= firstMatchAt.getTime();
}

const startedMessage = (firstMatchAt: Date) => `The season has started (the first match began ${formatIst(firstMatchAt)} IST)`;

/**
 * Why Auction 2 can't be created (or started) now, or null. It needs the main auction complete, is
 * one per league, and runs only before the season's first match.
 */
export function auction2Block(
  action: "create" | "start",
  ctx: { sessions: Array<Pick<RoundSession, "type" | "round" | "status">>; firstMatchAt: Date | null; now: Date },
): string | null {
  if (action === "create") {
    if (mainPlayerSession(ctx.sessions)?.status !== "completed") return "Finish the main auction first — Auction 2 comes after it";
    if (auction2Of(ctx.sessions)) return "This league already has an Auction 2";
  }
  if (ctx.firstMatchAt && seasonStarted(ctx.firstMatchAt, ctx.now)) return `${startedMessage(ctx.firstMatchAt)} — Auction 2 runs only before the first match`;
  return null;
}

/** What releasing a player bought for `price` lakhs gives back: `percent`% of it, in whole lakhs (rounded down). */
export function releaseRefund(price: number, percent: number): number {
  return Math.floor((price * percent) / 100);
}

export interface ReleaseSession {
  round: number;
  status: SessionStatus;
  releasesCloseAt: Date | null;
  releasesConfirmedAt: Date | null;
}

export type ReleaseWindow = { open: true } | { open: false; reason: string };

/**
 * Whether teams may mark (or cancel) releases now: in Auction 2 before it starts, until the
 * releases are confirmed (at the admin's deadline or at the start), and never once the season's
 * first match has begun.
 */
export function releaseWindow(session: ReleaseSession, ctx: { now: Date; firstMatchAt: Date | null }): ReleaseWindow {
  if (session.round !== 2) return { open: false, reason: "Only Auction 2 takes releases" };
  if (session.releasesConfirmedAt || session.status !== "pending") return { open: false, reason: "Releases are closed — they have been confirmed" };
  if (session.releasesCloseAt && ctx.now.getTime() >= session.releasesCloseAt.getTime()) return { open: false, reason: "The release deadline has passed" };
  if (ctx.firstMatchAt && seasonStarted(ctx.firstMatchAt, ctx.now)) return { open: false, reason: `${startedMessage(ctx.firstMatchAt)} — releases are closed` };
  return { open: true };
}

/** Whether Auction 2's releases are due to be confirmed: its deadline has passed and they aren't yet. */
export function releasesDue(session: ReleaseSession, now: Date): boolean {
  return (
    session.round === 2 &&
    session.status === "pending" &&
    !session.releasesConfirmedAt &&
    !!session.releasesCloseAt &&
    now.getTime() >= session.releasesCloseAt.getTime()
  );
}

export type ReleaseMarkPlan = { ok: true; change: "add" | "remove" | "none" } | { ok: false; status: number; error: string };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Marking a player for release (`mark`) or cancelling the mark, checked: the window must be open,
 * and to mark, the player must be in the team's squad and the team under its limit. Marking one
 * already marked, or cancelling one that isn't, changes nothing.
 */
export function planReleaseMark(input: {
  window: ReleaseWindow;
  mark: boolean;
  inSquad: boolean;
  marked: boolean;
  teamMarks: number;
  maxReleases: number;
}): ReleaseMarkPlan {
  if (!input.window.open) return { ok: false, status: 409, error: input.window.reason };
  if (!input.mark) return { ok: true, change: input.marked ? "remove" : "none" };
  if (input.marked) return { ok: true, change: "none" };
  if (!input.inSquad) return { ok: false, status: 400, error: "That player isn't in this team's squad" };
  if (input.maxReleases === 0) return { ok: false, status: 400, error: "This Auction 2 takes no releases" };
  if (input.teamMarks >= input.maxReleases) return { ok: false, status: 400, error: `A team can release at most ${plural(input.maxReleases, "player")}` };
  return { ok: true, change: "add" };
}

/**
 * Confirming releases: each one's refund at `percent`% of its price, and each team's total (added
 * to its purse and to its `refunded`).
 */
export function planReleaseConfirmation<T extends { teamId: string; price: number }>(
  releases: T[],
  percent: number,
): { releases: Array<T & { refund: number }>; byTeam: Map<string, number> } {
  const byTeam = new Map<string, number>();
  const out = releases.map((r) => {
    const refund = releaseRefund(r.price, percent);
    byTeam.set(r.teamId, (byTeam.get(r.teamId) ?? 0) + refund);
    return { ...r, refund };
  });
  return { releases: out, byTeam };
}

/**
 * Undoing confirmed releases (deleting Auction 2 before it starts): each team gives its refunds
 * back. Refused when a team's purse no longer covers them — it has spent part of the refund.
 */
export function planReleaseUndo(
  releases: Array<{ teamId: string; refund: number }>,
  purseOf: Map<string, number>,
): { ok: true; byTeam: Map<string, number> } | { ok: false; teamIds: string[] } {
  const byTeam = new Map<string, number>();
  for (const r of releases) byTeam.set(r.teamId, (byTeam.get(r.teamId) ?? 0) + r.refund);
  const short = [...byTeam].filter(([teamId, refund]) => (purseOf.get(teamId) ?? 0) < refund).map(([teamId]) => teamId);
  return short.length ? { ok: false, teamIds: short } : { ok: true, byTeam };
}
