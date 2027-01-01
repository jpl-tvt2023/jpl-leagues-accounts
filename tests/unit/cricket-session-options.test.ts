/**
 * An auction session's own settings (src/lib/sports/cricket/auction/session-options.ts): the RTM
 * settings' ranges, where RTM is allowed, and the timers an edit may change.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import { parseRtmSettings, parseTimerSettings, RTM_DEFAULTS } from "../../src/lib/sports/cricket/auction/session-options";

const main = { type: "player" as const, round: 1, rightsCount: 3, base: RTM_DEFAULTS };

test("session options: RTM defaults to off; fields left out keep the base", () => {
  assert.deepEqual(parseRtmSettings({}, main), { ok: true, value: RTM_DEFAULTS });
  const base = { rtmCards: 2, rtmFinalRaise: false, rtmSeconds: 30, rtmRaiseSeconds: 40, rtmCardUse: "match" as const };
  assert.deepEqual(parseRtmSettings({ rtmSeconds: 15 }, { ...main, base }), { ok: true, value: { ...base, rtmSeconds: 15 } });
});

test("session options: every RTM setting, at its edges", () => {
  const ok = (body: Record<string, unknown>) => parseRtmSettings(body, main).ok;
  assert.equal(ok({ rtmCards: 0 }), true);
  assert.equal(ok({ rtmCards: 25 }), true);
  assert.equal(ok({ rtmCards: 26 }), false);
  assert.equal(ok({ rtmCards: -1 }), false);
  assert.equal(ok({ rtmCards: 1.5 }), false);
  assert.equal(ok({ rtmCards: "2" }), false);
  assert.equal(ok({ rtmSeconds: 5, rtmRaiseSeconds: 120 }), true);
  assert.equal(ok({ rtmSeconds: 4 }), false);
  assert.equal(ok({ rtmRaiseSeconds: 121 }), false);
  assert.equal(ok({ rtmFinalRaise: false }), true);
  assert.equal(ok({ rtmFinalRaise: "no" }), false);
  assert.equal(ok({ rtmCardUse: "match" }), true);
  assert.equal(ok({ rtmCardUse: "bid" }), false);
  const full = parseRtmSettings({ rtmCards: 3, rtmFinalRaise: false, rtmSeconds: 10, rtmRaiseSeconds: 25, rtmCardUse: "match" }, main);
  assert.deepEqual(full, { ok: true, value: { rtmCards: 3, rtmFinalRaise: false, rtmSeconds: 10, rtmRaiseSeconds: 25, rtmCardUse: "match" } });
});

test("session options: cards only in a main player auction, in a league with released players", () => {
  const cards = { rtmCards: 2 };
  const franchise = parseRtmSettings(cards, { ...main, type: "franchise" });
  assert.equal(franchise.ok, false);
  assert.match(!franchise.ok ? franchise.error : "", /only for the player auction/);
  const round2 = parseRtmSettings(cards, { ...main, round: 2 });
  assert.equal(round2.ok, false);
  assert.match(!round2.ok ? round2.error : "", /Auction 2 has no RTM/);
  const none = parseRtmSettings(cards, { ...main, rightsCount: 0 });
  assert.equal(none.ok, false);
  assert.match(!none.ok ? none.error : "", /Released sheet/);
  // Off is always fine, and so is turning it off where it couldn't be on.
  assert.equal(parseRtmSettings({ rtmCards: 0, rtmSeconds: 30 }, { ...main, type: "franchise", rightsCount: 0 }).ok, true);
  // Cards already on carry through an edit of another field, and are checked again.
  assert.equal(parseRtmSettings({ rtmSeconds: 30 }, { ...main, rightsCount: 0, base: { ...RTM_DEFAULTS, rtmCards: 1 } }).ok, false);
});

test("session options: an edit's timers — whole seconds, the pause 0–60; left out keeps the base", () => {
  const base = { bidTimerSeconds: 20, nominationTimeoutSeconds: 60, intermissionSeconds: 5 };
  assert.deepEqual(parseTimerSettings({}, base), { ok: true, value: base });
  // Short timers the specs and rehearsals use stay allowed.
  assert.deepEqual(parseTimerSettings({ bidTimerSeconds: 2, nominationTimeoutSeconds: 2, intermissionSeconds: 0 }, base), {
    ok: true,
    value: { bidTimerSeconds: 2, nominationTimeoutSeconds: 2, intermissionSeconds: 0 },
  });
  assert.equal(parseTimerSettings({ bidTimerSeconds: 0 }, base).ok, false);
  assert.equal(parseTimerSettings({ bidTimerSeconds: 4.5 }, base).ok, false);
  assert.equal(parseTimerSettings({ nominationTimeoutSeconds: "60" }, base).ok, false);
  assert.equal(parseTimerSettings({ intermissionSeconds: 61 }, base).ok, false);
  assert.equal(parseTimerSettings({ intermissionSeconds: 60 }, base).ok, true);
});
