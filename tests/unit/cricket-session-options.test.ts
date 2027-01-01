/**
 * An auction session's own settings (src/lib/sports/cricket/auction/session-options.ts): the RTM
 * settings' ranges, where RTM is allowed, the timers an edit may change, and Auction 2's release settings.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import { auction2Defaults, parseAuction2Settings, parseRtmSettings, parseTimerSettings, RTM_DEFAULTS } from "../../src/lib/sports/cricket/auction/session-options";

const main = { type: "player" as const, round: 1, rightsCount: 3, base: RTM_DEFAULTS };
type Auction2Context = Parameters<typeof parseAuction2Settings>[1];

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

test("session options: Auction 2's releases — defaults, ranges, and never below a team's marks", () => {
  const now = new Date("2027-03-01T10:00:00Z");
  const ctx: Auction2Context = { round: 2, squadMax: 8, marked: 0, confirmed: false, now, firstMatchAt: new Date("2027-03-10T14:00:00Z"), scheduledAt: null, base: auction2Defaults(8) };
  assert.deepEqual(auction2Defaults(8), { maxReleases: 2, releaseRefundPercent: 100, releasesCloseAt: null });
  assert.equal(auction2Defaults(1).maxReleases, 1, "never more than the squad");
  assert.deepEqual(parseAuction2Settings({}, ctx), { ok: true, value: auction2Defaults(8) });
  const ok = (body: Record<string, unknown>, over: Partial<typeof ctx> = {}) => parseAuction2Settings(body, { ...ctx, ...over }).ok;
  assert.equal(ok({ maxReleases: 0 }), true, "0: only unsold and new players");
  assert.equal(ok({ maxReleases: 8 }), true);
  assert.equal(ok({ maxReleases: 9 }), false);
  assert.equal(ok({ maxReleases: 1.5 }), false);
  assert.equal(ok({ releaseRefundPercent: 0 }), true);
  assert.equal(ok({ releaseRefundPercent: 100 }), true);
  assert.equal(ok({ releaseRefundPercent: 101 }), false);
  assert.equal(ok({ releaseRefundPercent: 50.5 }), false);
  // A team has marked 2: the limit can't go below that.
  const below = parseAuction2Settings({ maxReleases: 1 }, { ...ctx, marked: 2 });
  assert.match(!below.ok ? below.error : "", /already marked 2/);
  assert.equal(ok({ maxReleases: 2 }, { marked: 2 }), true);
});

test("session options: Auction 2's deadline — in the future, by the start, before the first match; or none", () => {
  const now = new Date("2027-03-01T10:00:00Z");
  const ctx: Auction2Context = { round: 2, squadMax: 8, marked: 0, confirmed: false, now, firstMatchAt: new Date("2027-03-10T14:00:00Z"), scheduledAt: null, base: auction2Defaults(8) };
  const parsed = parseAuction2Settings({ releasesCloseAt: "2027-03-05T12:00:00.000Z" }, ctx);
  assert.deepEqual(parsed, { ok: true, value: { ...auction2Defaults(8), releasesCloseAt: new Date("2027-03-05T12:00:00.000Z") } });
  const error = (body: Record<string, unknown>, over: Partial<typeof ctx> = {}) => {
    const r = parseAuction2Settings(body, { ...ctx, ...over });
    return r.ok ? null : r.error;
  };
  assert.match(error({ releasesCloseAt: "2027-03-01T10:00:00.000Z" })!, /in the future/);
  assert.match(error({ releasesCloseAt: "2027-03-10T14:00:00.000Z" })!, /before the season's first match/);
  assert.match(error({ releasesCloseAt: "2027-03-06T12:00:00.000Z" }, { scheduledAt: new Date("2027-03-06T11:00:00Z") })!, /no later than the auction's start/);
  assert.equal(error({ releasesCloseAt: "2027-03-06T11:00:00.000Z" }, { scheduledAt: new Date("2027-03-06T11:00:00Z") }), null, "at the start is fine");
  assert.match(error({ releasesCloseAt: "soon" })!, /date and time/);
  assert.match(error({ releasesCloseAt: 12 })!, /date and time/);
  assert.equal(error({ releasesCloseAt: null }), null);
  assert.equal(error({ releasesCloseAt: "" }), null);
  // No fixtures yet: no first-match limit.
  assert.equal(error({ releasesCloseAt: "2027-06-01T10:00:00.000Z" }, { firstMatchAt: null }), null);
  // A deadline already set stands on an edit of another field, even once passed.
  const set = { ...auction2Defaults(8), releasesCloseAt: new Date("2027-02-28T10:00:00Z") };
  assert.equal(error({ releasesCloseAt: "2027-02-28T10:00:00.000Z", maxReleases: 3 }, { base: set }), null);
});

test("session options: Auction 2's release settings lock once confirmed; no other session takes them", () => {
  const now = new Date("2027-03-01T10:00:00Z");
  const base = { maxReleases: 2, releaseRefundPercent: 50, releasesCloseAt: null };
  const ctx: Auction2Context = { round: 2, squadMax: 8, marked: 1, confirmed: true, now, firstMatchAt: null, scheduledAt: null, base };
  const changed = parseAuction2Settings({ releaseRefundPercent: 60 }, ctx);
  assert.match(!changed.ok ? changed.error : "", /releases are confirmed/);
  // The same values sent again (the console sends the whole form) are fine.
  assert.deepEqual(parseAuction2Settings({ maxReleases: 2, releaseRefundPercent: 50, releasesCloseAt: null }, ctx), { ok: true, value: base });
  const main = parseAuction2Settings({ maxReleases: 2 }, { ...ctx, round: 1, confirmed: false });
  assert.match(!main.ok ? main.error : "", /only for Auction 2/);
  assert.equal(parseAuction2Settings({}, { ...ctx, round: 1, confirmed: false }).ok, true);
});
