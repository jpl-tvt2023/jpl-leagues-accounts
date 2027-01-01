/**
 * RTM (Right to Match), IPL 2025 style, as pure decisions. The engine (engine.ts) reads the lot,
 * asks these what happens next, and writes the answer as one compare-and-swap.
 *
 * When bidding on a player ends, the team that released him last season (the holder, H) may use
 * an RTM card to match the winning bid. With the final raise on, the highest bidder (B) then gets
 * one raise; if H can pay it, H may match again. Every phase has its own clock, and running out of
 * time takes the default: at the offer and the rematch H lets him go; at the raise B keeps the
 * price, so H gets him.
 *
 *   phase    action             result
 *   offer    pass / timeout     sold to B at P
 *   offer    match              final raise on: the raise phase; off: sold to H at P (via RTM)
 *   raise    keep / timeout     sold to H at P (via RTM), or to B if H can no longer pay
 *   raise    raise R            H can pay R: the rematch phase at R; otherwise sold to B at R
 *   rematch  match              sold to H at R (via RTM)
 *   rematch  pass / timeout     sold to B at R
 *
 * If the buyer can't pay, the lot is void (the engine cancels it). Cards used are counted from
 * sold lots, never stored, so undoing or moving a sale gives the card back.
 * Unit-tested in tests/unit/cricket-auction-rtm.test.ts.
 */

import { formatLakhs } from "@/lib/format/currency";
import { nextMinBid } from "./rules";

export type RtmPhase = "offer" | "raise" | "rematch";
export type RtmCardUse = "win" | "match";
export type RtmDecision = { kind: "match" } | { kind: "pass" } | { kind: "keep" } | { kind: "raise"; amount: number };
type RtmAction = RtmDecision | { kind: "timeout" };

/** A decision from a request: match / pass / keep, or raise with a whole-lakh `amount`; null if neither. */
export function parseRtmDecision(decision: unknown, amount: unknown): RtmDecision | null {
  if (decision === "match" || decision === "pass" || decision === "keep") return { kind: decision };
  if (decision === "raise" && typeof amount === "number") return { kind: "raise", amount };
  return null;
}

/** Whether RTM runs in a session: a main-auction (round 1) player session with cards. */
export function rtmOn(session: { type: "franchise" | "player"; rtmCards: number; round?: number }): boolean {
  return session.type === "player" && (session.round ?? 1) === 1 && session.rtmCards > 0;
}

export type RtmOfferCheck = { offer: true } | { offer: false; reason: "off" | "no-right" | "holder-leads" | "no-cards" | "cant-afford" };

/**
 * Whether to offer the Right to Match when bidding on a player ends. Not when the holder already
 * leads (it simply wins him, and no card is used), has no card left, or couldn't pay the price.
 */
export function rtmOffer(input: { on: boolean; holderTeamId: string | null; highBidderId: string; cardsLeft: number; holderCanBuy: boolean }): RtmOfferCheck {
  if (!input.on) return { offer: false, reason: "off" };
  if (!input.holderTeamId) return { offer: false, reason: "no-right" };
  if (input.highBidderId === input.holderTeamId) return { offer: false, reason: "holder-leads" };
  if (input.cardsLeft <= 0) return { offer: false, reason: "no-cards" };
  if (!input.holderCanBuy) return { offer: false, reason: "cant-afford" };
  return { offer: true };
}

/** Who decides a phase: the holder says Match or Let go; the highest bidder makes the final raise. */
export function rtmDecider(phase: RtmPhase): "holder" | "bidder" {
  return phase === "raise" ? "bidder" : "holder";
}

/** How long a phase lasts: the final raise has its own clock. */
export function rtmPhaseSeconds(phase: RtmPhase, clocks: { seconds: number; raiseSeconds: number }): number {
  return phase === "raise" ? clocks.raiseSeconds : clocks.seconds;
}

export type RtmStepResult =
  | { ok: true; kind: "phase"; phase: RtmPhase; price: number; matched: boolean }
  | { ok: true; kind: "sell"; to: "holder" | "bidder"; price: number; via: "bid" | "rtm"; matched: boolean }
  | { ok: true; kind: "void" }
  | { ok: false; status: 400 | 409; error: string };

const WRONG_PHASE: Record<RtmPhase, string> = {
  offer: "Now the holder says Match or Let go",
  raise: "Now the highest bidder makes the final raise or keeps the price",
  rematch: "Now the holder says Match or Let go",
};

/** The next move of an RTM lot, from its phase and a decision (or the phase's clock running out). */
export function rtmStep(input: {
  phase: RtmPhase;
  /** The price now: the winning bid, or the final raise once made. */
  price: number;
  finalRaise: boolean;
  /** The holder has said Match on this lot. */
  matched: boolean;
  action: RtmAction;
  holderCanBuyAt: (price: number) => boolean;
  bidderCanBuyAt: (price: number) => boolean;
  /** The most the highest bidder may bid on this player (the final raise's ceiling). */
  bidderMax: number;
}): RtmStepResult {
  const { phase, price, action } = input;
  const matched = input.matched || action.kind === "match";
  const toBidder = (at: number): RtmStepResult => (input.bidderCanBuyAt(at) ? { ok: true, kind: "sell", to: "bidder", price: at, via: "bid", matched } : { ok: true, kind: "void" });
  const toHolder = (at: number): RtmStepResult => ({ ok: true, kind: "sell", to: "holder", price: at, via: "rtm", matched });
  const wrong = (): RtmStepResult => ({ ok: false, status: 409, error: WRONG_PHASE[phase] });
  const cantMatch = (): RtmStepResult => ({ ok: false, status: 400, error: `You can't pay ${formatLakhs(price)} and still complete your squad` });

  if (phase === "offer") {
    if (action.kind === "pass" || action.kind === "timeout") return toBidder(price);
    if (action.kind !== "match") return wrong();
    if (!input.holderCanBuyAt(price)) return cantMatch();
    return input.finalRaise ? { ok: true, kind: "phase", phase: "raise", price, matched } : toHolder(price);
  }

  if (phase === "raise") {
    if (action.kind === "keep" || action.kind === "timeout") return input.holderCanBuyAt(price) ? toHolder(price) : toBidder(price);
    if (action.kind !== "raise") return wrong();
    const amount = action.amount;
    const min = nextMinBid(price);
    if (!Number.isInteger(amount)) return { ok: false, status: 400, error: "Raise by a whole number of lakhs" };
    if (amount < min) return { ok: false, status: 400, error: `The final raise must be at least ${formatLakhs(min)}` };
    if (amount > input.bidderMax || !input.bidderCanBuyAt(amount)) {
      return { ok: false, status: 400, error: `The most you can raise to is ${formatLakhs(Math.max(price, input.bidderMax))} (you must keep enough to complete your squad)` };
    }
    // A raise the holder can't pay ends it: the bidder gets him at the raise, straight away.
    return input.holderCanBuyAt(amount) ? { ok: true, kind: "phase", phase: "rematch", price: amount, matched } : toBidder(amount);
  }

  // The rematch, after the final raise.
  if (action.kind === "pass" || action.kind === "timeout") return toBidder(price);
  if (action.kind !== "match") return wrong();
  if (!input.holderCanBuyAt(price)) return cantMatch();
  return toHolder(price);
}

/** A sold lot, as far as counting cards goes. */
export interface RtmLotRecord {
  winnerTeamId: string;
  wonVia: "bid" | "rtm";
  rtmTeamId: string | null;
  rtmMatched: boolean;
}

/**
 * Cards a team has used: with "win", the players it got through RTM; with "match", every lot where
 * it said Match (even when the final raise then took him away).
 */
export function rtmCardsUsed(lots: readonly RtmLotRecord[], teamId: string, use: RtmCardUse): number {
  return lots.filter((l) => (use === "win" ? l.winnerTeamId === teamId && l.wonVia === "rtm" : l.rtmTeamId === teamId && l.rtmMatched)).length;
}

export function rtmCardsLeft(cards: number, used: number): number {
  return Math.max(0, cards - used);
}
