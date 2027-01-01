/**
 * An auction session's own settings, checked when the admin creates or edits it: the RTM (Right to
 * Match) settings, Auction 2's release settings and, on an edit, the timers. Pure; the callers pass
 * what the check needs to know about the session and the league. The existing timers keep their
 * existing checks (the create route's), so nothing here narrows what worked before.
 * Unit-tested in tests/unit/cricket-session-options.test.ts.
 */

import type { RtmCardUse } from "./rtm";

export const RTM_CARDS_MAX = 25;
export const RTM_SECONDS_MIN = 5;
export const RTM_SECONDS_MAX = 120;
export const INTERMISSION_SECONDS_MAX = 60;

export interface RtmSettings {
  rtmCards: number;
  rtmFinalRaise: boolean;
  rtmSeconds: number;
  rtmRaiseSeconds: number;
  rtmCardUse: RtmCardUse;
}

/** What a new session gets when the admin doesn't say: RTM off, final raise on, 20 s each. */
export const RTM_DEFAULTS: RtmSettings = { rtmCards: 0, rtmFinalRaise: true, rtmSeconds: 20, rtmRaiseSeconds: 20, rtmCardUse: "win" };

export interface TimerSettings {
  bidTimerSeconds: number;
  nominationTimeoutSeconds: number;
  intermissionSeconds: number;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const whole = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/**
 * The RTM settings in a request body (fields it leaves out keep `base`), checked together: cards
 * need a main-auction player session in a league that has released players to match.
 */
export function parseRtmSettings(
  body: Record<string, unknown>,
  ctx: { type: "franchise" | "player"; round: number; rightsCount: number; base: RtmSettings },
): Parsed<RtmSettings> {
  const out: RtmSettings = { ...ctx.base };
  if (body.rtmCards !== undefined) {
    if (!whole(body.rtmCards, 0, RTM_CARDS_MAX)) return { ok: false, error: `RTM cards must be a whole number from 0 to ${RTM_CARDS_MAX}` };
    out.rtmCards = body.rtmCards;
  }
  if (body.rtmFinalRaise !== undefined) {
    if (typeof body.rtmFinalRaise !== "boolean") return { ok: false, error: "The final raise is on or off (true or false)" };
    out.rtmFinalRaise = body.rtmFinalRaise;
  }
  if (body.rtmSeconds !== undefined) {
    if (!whole(body.rtmSeconds, RTM_SECONDS_MIN, RTM_SECONDS_MAX)) return { ok: false, error: `The RTM decision time must be ${RTM_SECONDS_MIN}–${RTM_SECONDS_MAX} seconds` };
    out.rtmSeconds = body.rtmSeconds;
  }
  if (body.rtmRaiseSeconds !== undefined) {
    if (!whole(body.rtmRaiseSeconds, RTM_SECONDS_MIN, RTM_SECONDS_MAX)) return { ok: false, error: `The final-raise time must be ${RTM_SECONDS_MIN}–${RTM_SECONDS_MAX} seconds` };
    out.rtmRaiseSeconds = body.rtmRaiseSeconds;
  }
  if (body.rtmCardUse !== undefined) {
    if (body.rtmCardUse !== "win" && body.rtmCardUse !== "match") return { ok: false, error: 'A card is used on a "win" (the team gets the player) or on a "match" (it says Match)' };
    out.rtmCardUse = body.rtmCardUse;
  }
  if (out.rtmCards > 0) {
    if (ctx.type !== "player") return { ok: false, error: "RTM is only for the player auction" };
    if (ctx.round !== 1) return { ok: false, error: "Auction 2 has no RTM" };
    if (ctx.rightsCount === 0) return { ok: false, error: "This league has no released players to match — add them on the carry-over's Released sheet first" };
  }
  return { ok: true, value: out };
}

/**
 * The timers in an edit (fields it leaves out keep `base`): whole seconds, at least 1, and the
 * pause between lots 0–60 — the same as a new session's.
 */
export function parseTimerSettings(body: Record<string, unknown>, base: TimerSettings): Parsed<TimerSettings> {
  const out: TimerSettings = { ...base };
  if (body.bidTimerSeconds !== undefined) {
    if (!whole(body.bidTimerSeconds, 1, Number.MAX_SAFE_INTEGER)) return { ok: false, error: "The bid timer must be a whole number of seconds" };
    out.bidTimerSeconds = body.bidTimerSeconds;
  }
  if (body.nominationTimeoutSeconds !== undefined) {
    if (!whole(body.nominationTimeoutSeconds, 1, Number.MAX_SAFE_INTEGER)) return { ok: false, error: "The nomination timer must be a whole number of seconds" };
    out.nominationTimeoutSeconds = body.nominationTimeoutSeconds;
  }
  if (body.intermissionSeconds !== undefined) {
    if (!whole(body.intermissionSeconds, 0, INTERMISSION_SECONDS_MAX)) return { ok: false, error: `intermissionSeconds must be a whole number from 0 to ${INTERMISSION_SECONDS_MAX}` };
    out.intermissionSeconds = body.intermissionSeconds;
  }
  return { ok: true, value: out };
}

/** A session's RTM settings, as stored. */
export function rtmSettingsOf(s: RtmSettings): RtmSettings {
  return { rtmCards: s.rtmCards, rtmFinalRaise: s.rtmFinalRaise, rtmSeconds: s.rtmSeconds, rtmRaiseSeconds: s.rtmRaiseSeconds, rtmCardUse: s.rtmCardUse };
}

/** Auction 2's release settings: releases per team, the refund (% of the price paid), the deadline. */
export interface Auction2Settings {
  maxReleases: number;
  releaseRefundPercent: number;
  /** Null: releases close when the admin presses Start. */
  releasesCloseAt: Date | null;
}

const AUCTION_2_FIELDS = ["maxReleases", "releaseRefundPercent", "releasesCloseAt"] as const;

/** A new Auction 2's settings when the admin doesn't say: 2 releases each (fewer in a smaller squad), the full price back, no deadline. */
export function auction2Defaults(squadMax: number): Auction2Settings {
  return { maxReleases: Math.max(0, Math.min(2, squadMax)), releaseRefundPercent: 100, releasesCloseAt: null };
}

const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * Auction 2's release settings in a request body (fields it leaves out keep `base`). Releases per
 * team are 0 to the squad size, and never below what a team has already marked (`marked`); the
 * refund is 0–100% of the price paid; the deadline is in the future, no later than the scheduled
 * start, before the first match — or null for none (releases then close at the start). None of them
 * may change once the releases are confirmed, and no other session takes them.
 */
export function parseAuction2Settings(
  body: Record<string, unknown>,
  ctx: { round: number; squadMax: number; marked: number; confirmed: boolean; now: Date; firstMatchAt: Date | null; scheduledAt: Date | null; base: Auction2Settings },
): Parsed<Auction2Settings> {
  const given = AUCTION_2_FIELDS.filter((f) => body[f] !== undefined);
  if (ctx.round !== 2) {
    return given.length ? { ok: false, error: "Releases are only for Auction 2" } : { ok: true, value: { ...ctx.base } };
  }
  const out: Auction2Settings = { ...ctx.base };
  if (body.maxReleases !== undefined) {
    if (!whole(body.maxReleases, 0, ctx.squadMax)) return { ok: false, error: `Releases per team must be a whole number from 0 to ${ctx.squadMax} (the squad size)` };
    if (body.maxReleases < ctx.marked) return { ok: false, error: `A team has already marked ${ctx.marked} for release — releases per team can't go below that` };
    out.maxReleases = body.maxReleases;
  }
  if (body.releaseRefundPercent !== undefined) {
    if (!whole(body.releaseRefundPercent, 0, 100)) return { ok: false, error: "The refund must be a whole percentage from 0 to 100" };
    out.releaseRefundPercent = body.releaseRefundPercent;
  }
  if (body.releasesCloseAt !== undefined) {
    const raw = body.releasesCloseAt;
    const at = raw === null || raw === "" ? null : typeof raw === "string" ? new Date(raw) : undefined;
    if (at === undefined || (at && Number.isNaN(at.getTime()))) return { ok: false, error: "The release deadline must be a date and time, or none" };
    // Only a new deadline is checked: one already set stands (and, once passed, confirms the releases).
    if (at && !sameTime(at, ctx.base.releasesCloseAt)) {
      if (at.getTime() <= ctx.now.getTime()) return { ok: false, error: "The release deadline must be in the future" };
      if (ctx.scheduledAt && at.getTime() > ctx.scheduledAt.getTime()) return { ok: false, error: "The release deadline must be no later than the auction's start" };
      // (In the future, so also refused once the season has started.)
      if (ctx.firstMatchAt && at.getTime() >= ctx.firstMatchAt.getTime()) return { ok: false, error: "The release deadline must be before the season's first match" };
    }
    out.releasesCloseAt = at;
  }
  if (ctx.confirmed) {
    const changed = out.maxReleases !== ctx.base.maxReleases || out.releaseRefundPercent !== ctx.base.releaseRefundPercent || !sameTime(out.releasesCloseAt, ctx.base.releasesCloseAt);
    if (changed) return { ok: false, error: "The releases are confirmed — releases per team, the refund and the deadline can't change now" };
  }
  return { ok: true, value: out };
}

/** A session's Auction 2 settings, as stored. */
export function auction2SettingsOf(s: Auction2Settings): Auction2Settings {
  return { maxReleases: s.maxReleases, releaseRefundPercent: s.releaseRefundPercent, releasesCloseAt: s.releasesCloseAt };
}
