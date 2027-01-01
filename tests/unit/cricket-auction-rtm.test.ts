/**
 * RTM (Right to Match), IPL 2025 style, as pure decisions (src/lib/sports/cricket/auction/rtm.ts):
 * when RTM is offered, who decides each phase, every phase × action × timeout with the final raise
 * on and off, raise bounds, and how cards are counted under both card-use settings.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import { rtmCardsLeft, rtmCardsUsed, rtmDecider, rtmOffer, rtmOn, rtmPhaseSeconds, rtmStep, type RtmDecision, type RtmPhase } from "../../src/lib/sports/cricket/auction/rtm";

test("rtm: on only in a main player session with cards", () => {
  assert.equal(rtmOn({ type: "player", rtmCards: 2 }), true);
  assert.equal(rtmOn({ type: "player", rtmCards: 2, round: 1 }), true);
  assert.equal(rtmOn({ type: "player", rtmCards: 0 }), false);
  assert.equal(rtmOn({ type: "franchise", rtmCards: 2 }), false);
  assert.equal(rtmOn({ type: "player", rtmCards: 2, round: 2 }), false); // Auction 2 has no RTM
});

test("rtm: offered only to a holder who doesn't lead, has a card and can buy him", () => {
  const base = { on: true, holderTeamId: "H", highBidderId: "B", cardsLeft: 1, holderCanBuy: true };
  assert.deepEqual(rtmOffer(base), { offer: true });
  assert.deepEqual(rtmOffer({ ...base, on: false }), { offer: false, reason: "off" });
  assert.deepEqual(rtmOffer({ ...base, holderTeamId: null }), { offer: false, reason: "no-right" });
  assert.deepEqual(rtmOffer({ ...base, highBidderId: "H" }), { offer: false, reason: "holder-leads" });
  assert.deepEqual(rtmOffer({ ...base, cardsLeft: 0 }), { offer: false, reason: "no-cards" });
  assert.deepEqual(rtmOffer({ ...base, holderCanBuy: false }), { offer: false, reason: "cant-afford" });
});

test("rtm: the holder decides the offer and the rematch, the highest bidder the raise; each on its own clock", () => {
  assert.equal(rtmDecider("offer"), "holder");
  assert.equal(rtmDecider("raise"), "bidder");
  assert.equal(rtmDecider("rematch"), "holder");
  const clocks = { seconds: 20, raiseSeconds: 45 };
  assert.equal(rtmPhaseSeconds("offer", clocks), 20);
  assert.equal(rtmPhaseSeconds("raise", clocks), 45);
  assert.equal(rtmPhaseSeconds("rematch", clocks), 20);
});

const can = (max: number) => (price: number) => price <= max;
function step(phase: RtmPhase, action: RtmDecision | { kind: "timeout" }, over: Partial<Parameters<typeof rtmStep>[0]> = {}) {
  return rtmStep({ phase, price: 500, finalRaise: true, matched: phase !== "offer", action, holderCanBuyAt: can(2000), bidderCanBuyAt: can(2000), bidderMax: 2000, ...over });
}

test("rtm offer: pass or timeout sells to the bidder; match opens the final raise (or sells, with it off)", () => {
  assert.deepEqual(step("offer", { kind: "pass" }), { ok: true, kind: "sell", to: "bidder", price: 500, via: "bid", matched: false });
  assert.deepEqual(step("offer", { kind: "timeout" }), { ok: true, kind: "sell", to: "bidder", price: 500, via: "bid", matched: false });
  assert.deepEqual(step("offer", { kind: "match" }), { ok: true, kind: "phase", phase: "raise", price: 500, matched: true });
  assert.deepEqual(step("offer", { kind: "match" }, { finalRaise: false }), { ok: true, kind: "sell", to: "holder", price: 500, via: "rtm", matched: true });
  const broke = step("offer", { kind: "match" }, { holderCanBuyAt: can(400) });
  assert.equal(broke.ok, false);
  assert.equal(!broke.ok && broke.status, 400);
  // Not this phase's decisions.
  assert.equal(step("offer", { kind: "keep" }).ok, false);
  assert.equal(step("offer", { kind: "raise", amount: 600 }).ok, false);
});

test("rtm raise: keep or timeout gives the holder the player at the price; a raise hands it back to the holder", () => {
  assert.deepEqual(step("raise", { kind: "keep" }), { ok: true, kind: "sell", to: "holder", price: 500, via: "rtm", matched: true });
  assert.deepEqual(step("raise", { kind: "timeout" }), { ok: true, kind: "sell", to: "holder", price: 500, via: "rtm", matched: true });
  assert.deepEqual(step("raise", { kind: "raise", amount: 800 }), { ok: true, kind: "phase", phase: "rematch", price: 800, matched: true });
  // A raise the holder can't pay: the bidder gets him at the raise, straight away.
  assert.deepEqual(step("raise", { kind: "raise", amount: 800 }, { holderCanBuyAt: can(700) }), { ok: true, kind: "sell", to: "bidder", price: 800, via: "bid", matched: true });
  // The holder can no longer pay even the price: the bidder keeps him.
  assert.deepEqual(step("raise", { kind: "keep" }, { holderCanBuyAt: can(400) }), { ok: true, kind: "sell", to: "bidder", price: 500, via: "bid", matched: true });
});

test("rtm raise: whole lakhs, at least the next step, at most the bidder's max", () => {
  for (const amount of [500, 510, 524.5, 2005]) {
    const r = step("raise", { kind: "raise", amount });
    assert.equal(r.ok, false, String(amount));
    assert.equal(!r.ok && r.status, 400);
  }
  assert.equal(step("raise", { kind: "raise", amount: 525 }).ok, true); // +25 L from ₹5 Cr
  assert.equal(step("raise", { kind: "raise", amount: 900 }, { bidderMax: 800 }).ok, false);
  assert.equal(step("raise", { kind: "raise", amount: 700 }, { bidderCanBuyAt: can(600) }).ok, false);
  assert.equal(step("raise", { kind: "match" }).ok, false);
  assert.equal(step("raise", { kind: "pass" }).ok, false);
});

test("rtm rematch: match buys at the raise; pass or timeout leaves him with the bidder", () => {
  const at = { price: 800 };
  assert.deepEqual(step("rematch", { kind: "match" }, at), { ok: true, kind: "sell", to: "holder", price: 800, via: "rtm", matched: true });
  assert.deepEqual(step("rematch", { kind: "pass" }, at), { ok: true, kind: "sell", to: "bidder", price: 800, via: "bid", matched: true });
  assert.deepEqual(step("rematch", { kind: "timeout" }, at), { ok: true, kind: "sell", to: "bidder", price: 800, via: "bid", matched: true });
  assert.equal(step("rematch", { kind: "match" }, { ...at, holderCanBuyAt: can(700) }).ok, false);
  assert.equal(step("rematch", { kind: "raise", amount: 900 }, at).ok, false);
});

test("rtm: when nobody can pay, the lot is void", () => {
  assert.deepEqual(step("offer", { kind: "pass" }, { bidderCanBuyAt: can(0) }), { ok: true, kind: "void" });
  assert.deepEqual(step("raise", { kind: "keep" }, { holderCanBuyAt: can(0), bidderCanBuyAt: can(0) }), { ok: true, kind: "void" });
});

test("rtm cards: 'win' counts players won through RTM; 'match' counts every Match", () => {
  const lots = [
    { winnerTeamId: "H", wonVia: "rtm" as const, rtmTeamId: "H", rtmMatched: true }, // matched and won
    { winnerTeamId: "B", wonVia: "bid" as const, rtmTeamId: "H", rtmMatched: true }, // matched, lost to the raise
    { winnerTeamId: "B", wonVia: "bid" as const, rtmTeamId: "H", rtmMatched: false }, // let it go
    { winnerTeamId: "H", wonVia: "bid" as const, rtmTeamId: null, rtmMatched: false }, // simply outbid everyone
  ];
  assert.equal(rtmCardsUsed(lots, "H", "win"), 1);
  assert.equal(rtmCardsUsed(lots, "H", "match"), 2);
  assert.equal(rtmCardsUsed(lots, "B", "win"), 0);
  assert.equal(rtmCardsLeft(3, 1), 2);
  assert.equal(rtmCardsLeft(1, 2), 0);
});
