/**
 * A cricket league's settings as the create wizard and the admin console edit them, and their
 * validation. Pure (no DB), so the forms can share the defaults.
 *
 * Money is in lakhs (100 = ₹1 Cr).
 */

import { CRICKET_AUCTION_FORMAT, CRICKET_SIMPLE_FORMAT } from "../registry";
import { DEFAULT_SQUAD_RULES, SIMPLE_SQUAD_RULES, copySquadRules, parseSquadRules, squadRulesErrors, type SquadRules } from "./squad-rules";

export interface CricketLeagueSettings {
  tournamentId: string;
  /** Each team's starting purse, lakhs. */
  purse: number;
  squadRules: SquadRules;
  franchiseAuctionEnabled: boolean;
  /** Extra % on the points of players from the team's own franchise (20 → ×1.2). */
  franchiseBoostPercent: number;
  /** What clearing one penalty slot costs during the player auction, lakhs. */
  penaltyRedeemPrice: number;
  bidTimerSeconds: number;
  nominationTimeoutSeconds: number;
}

/** Whether a cricket format can have a franchise auction (and so a synergy boost): Classic only. */
export function franchisesAllowed(format: string | null | undefined): boolean {
  return format !== CRICKET_SIMPLE_FORMAT;
}

/** Whether a league of this format can bring in squads and purses from a league already running: Simple only. */
export function carryOverAllowed(format: string | null | undefined): boolean {
  return format === CRICKET_SIMPLE_FORMAT;
}

export function defaultCricketSettings(tournamentId = "", format: string = CRICKET_AUCTION_FORMAT): CricketLeagueSettings {
  const simple = !franchisesAllowed(format);
  return {
    tournamentId,
    purse: 10_000, // ₹100 Cr
    squadRules: copySquadRules(simple ? SIMPLE_SQUAD_RULES : DEFAULT_SQUAD_RULES),
    franchiseAuctionEnabled: !simple,
    franchiseBoostPercent: simple ? 0 : 20,
    penaltyRedeemPrice: 50,
    bidTimerSeconds: 20,
    nominationTimeoutSeconds: 60,
  };
}

export const MAX_CRICKET_MANAGERS = 30;

/**
 * The purse a team starts this league's auction with: the league's purse, or — for a team brought
 * in by the carry-over import — the purse it had left in its old league plus the league's top-up.
 * Resets and settings changes put every purse back to this.
 */
export function openingPurse(carriedPurse: number | null | undefined, config: { purse: number; carryOverTopUp: number }): number {
  return carriedPurse === null || carriedPurse === undefined ? config.purse : carriedPurse + config.carryOverTopUp;
}

function wholeIn(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/**
 * Check settings from a request. `tournamentKind` decides whether a franchise auction is possible
 * (only "league" tournaments have franchises); so does `format` — a Simple league never has one, so
 * its franchise switch is forced off and its boost to 0 whatever the request says.
 */
export function validateCricketSettings(
  input: unknown,
  ctx: { tournamentKind: "league" | "window" | null; format?: string | null },
): { ok: true; value: CricketLeagueSettings } | { ok: false; error: string } {
  if (!input || typeof input !== "object") return { ok: false, error: "Cricket settings are required" };
  const o = input as Record<string, unknown>;
  const tournamentId = typeof o.tournamentId === "string" ? o.tournamentId : "";
  if (!tournamentId) return { ok: false, error: "Pick the tournament this league plays" };
  if (ctx.tournamentKind === null) return { ok: false, error: "That tournament doesn't exist" };

  const purse = wholeIn(o.purse, 1, 1_000_000);
  if (purse === null) return { ok: false, error: "Purse must be a whole number of lakhs, at least 1" };
  const allowFranchises = franchisesAllowed(ctx.format);
  const franchise = allowFranchises && o.franchiseAuctionEnabled === true;
  const boostOk = typeof o.franchiseBoostPercent === "number" && o.franchiseBoostPercent >= 0 && o.franchiseBoostPercent <= 500;
  // The boost only matters with a franchise auction; without one a bad or missing value is just kept at 0.
  if (franchise && !boostOk) return { ok: false, error: "Franchise boost must be between 0 and 500 %" };
  const boost = !allowFranchises ? 0 : boostOk ? (o.franchiseBoostPercent as number) : 0;
  const redeem = wholeIn(o.penaltyRedeemPrice, 0, 1_000_000);
  if (redeem === null) return { ok: false, error: "Penalty redeem price must be a whole number of lakhs" };
  const bidTimer = wholeIn(o.bidTimerSeconds ?? 20, 5, 600);
  if (bidTimer === null) return { ok: false, error: "Bid timer must be 5–600 seconds" };
  const nominationTimer = wholeIn(o.nominationTimeoutSeconds ?? 60, 10, 3600);
  if (nominationTimer === null) return { ok: false, error: "Nomination timer must be 10–3600 seconds" };

  if (franchise && ctx.tournamentKind !== "league") {
    return { ok: false, error: "Only league tournaments (like the IPL) have franchises to auction" };
  }
  const squadRules = parseSquadRules(o.squadRules);
  const ruleErrors = squadRulesErrors(squadRules);
  if (ruleErrors.length) return { ok: false, error: ruleErrors[0] };

  // The cheapest possible squad must fit in the purse: every slot at the smallest base price of
  // 1 lakh is the floor no real pool can go under.
  if (squadRules.minSize > purse) return { ok: false, error: "The purse can't buy a minimum squad even at 1 lakh a player" };

  return {
    ok: true,
    value: {
      tournamentId,
      purse,
      squadRules,
      franchiseAuctionEnabled: franchise,
      franchiseBoostPercent: boost,
      penaltyRedeemPrice: redeem,
      bidTimerSeconds: bidTimer,
      nominationTimeoutSeconds: nominationTimer,
    },
  };
}
