/**
 * Auction rounds (src/lib/sports/cricket/auction/rounds.ts): the order sessions run in, when a
 * sale is final, when penalties can be redeemed, when Auction 2 may be created or started, its
 * release window, marking, refunds, confirming and undoing releases.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  auction2Block,
  auction2Of,
  mainPlayerSession,
  penaltyRedeemOpen,
  planReleaseConfirmation,
  planReleaseMark,
  planReleaseUndo,
  releaseRefund,
  releasesDue,
  releaseWindow,
  salesFinal,
  seasonStarted,
  sortSessions,
  type RoundSession,
} from "../../src/lib/sports/cricket/auction/rounds";

const at = (iso: string) => new Date(iso);
const session = (over: Partial<RoundSession>): RoundSession => ({ id: "s", type: "player", round: 1, status: "pending", createdAt: at("2027-01-01T10:00:00Z"), ...over });

test("rounds: sessions run by round, the franchise auction before the player auction, then by creation (ties by id)", () => {
  const sameSecond = at("2027-01-01T10:00:00Z");
  const sessions = [
    session({ id: "a2", round: 2, createdAt: at("2027-01-05T10:00:00Z") }),
    session({ id: "p", type: "player", createdAt: sameSecond }),
    session({ id: "f", type: "franchise", createdAt: sameSecond }),
  ];
  assert.deepEqual(sortSessions(sessions).map((s) => s.id), ["f", "p", "a2"]);
  // An Auction 2 made before (by the clock) still runs after round 1.
  assert.deepEqual(sortSessions([session({ id: "a2", round: 2, createdAt: at("2026-12-01T00:00:00Z") }), session({ id: "p" })]).map((s) => s.id), ["p", "a2"]);
  assert.deepEqual(sortSessions([session({ id: "b" }), session({ id: "a" })]).map((s) => s.id), ["a", "b"]);
  assert.deepEqual(sessions.map((s) => s.id), ["a2", "p", "f"], "sorting doesn't change the input");
  assert.equal(mainPlayerSession(sessions)?.id, "p");
  assert.equal(auction2Of(sessions)?.id, "a2");
  assert.equal(auction2Of([session({ id: "p" })]), null);
});

test("rounds: the main auction's sales are final once its player auction completes; Auction 2's once it does", () => {
  const franchise = session({ id: "f", type: "franchise", status: "completed" });
  const main = session({ id: "p", status: "active" });
  assert.equal(salesFinal(franchise, [franchise, main]), false, "franchise sales stay correctable during the player auction");
  assert.equal(salesFinal(main, [franchise, main]), false);
  const mainDone = { ...main, status: "completed" as const };
  const a2 = session({ id: "a2", round: 2, status: "active" });
  assert.equal(salesFinal(mainDone, [franchise, mainDone, a2]), true);
  assert.equal(salesFinal(franchise, [franchise, mainDone, a2]), true);
  assert.equal(salesFinal(a2, [franchise, mainDone, a2]), false, "Auction 2's sales can be undone while it runs");
  assert.equal(salesFinal({ ...a2, status: "completed" }, [franchise, mainDone, a2]), true);
});

test("rounds: penalties can be redeemed until the last player auction is over", () => {
  assert.equal(penaltyRedeemOpen([]), true);
  assert.equal(penaltyRedeemOpen([session({ status: "active" })]), true);
  const mainDone = session({ id: "p", status: "completed" });
  assert.equal(penaltyRedeemOpen([mainDone]), false);
  assert.equal(penaltyRedeemOpen([mainDone, session({ id: "a2", round: 2, status: "pending" })]), true, "Auction 2 reopens it");
  assert.equal(penaltyRedeemOpen([mainDone, session({ id: "a2", round: 2, status: "completed" })]), false);
});

test("rounds: Auction 2 needs the main auction complete, is one per league, and runs only before the first match", () => {
  const now = at("2027-03-01T10:00:00Z");
  const firstMatch = at("2027-03-10T14:00:00Z");
  const mainDone = session({ id: "p", status: "completed" });
  const block = (sessions: RoundSession[], action: "create" | "start" = "create", first: Date | null = firstMatch) => auction2Block(action, { sessions, firstMatchAt: first, now });
  assert.match(block([])!, /Finish the main auction first/);
  assert.match(block([session({ id: "p", status: "active" })])!, /Finish the main auction first/);
  assert.equal(block([mainDone]), null);
  assert.equal(block([mainDone], "create", null), null, "no fixtures yet: no limit");
  assert.match(block([mainDone, session({ id: "a2", round: 2 })])!, /already has an Auction 2/);
  // The first match has begun (at the minute, too).
  assert.match(block([mainDone], "create", at("2027-03-01T10:00:00Z"))!, /season has started \(the first match began 2027-03-01 15:30 IST\)/);
  assert.match(block([mainDone], "create", at("2027-02-20T14:00:00Z"))!, /runs only before the first match/);
  // Starting it checks only the first match (it exists, and the main auction completed to make it).
  assert.equal(block([mainDone, session({ id: "a2", round: 2 })], "start"), null);
  assert.match(block([mainDone, session({ id: "a2", round: 2 })], "start", at("2027-02-28T14:00:00Z"))!, /season has started/);
  assert.equal(seasonStarted(null, now), false);
  assert.equal(seasonStarted(firstMatch, now), false);
  assert.equal(seasonStarted(now, now), true);
});

test("rounds: a release gives back its % of the price, in whole lakhs, rounded down", () => {
  assert.equal(releaseRefund(400, 100), 400);
  assert.equal(releaseRefund(400, 50), 200);
  assert.equal(releaseRefund(75, 50), 37);
  assert.equal(releaseRefund(125, 33), 41);
  assert.equal(releaseRefund(400, 0), 0);
  assert.equal(releaseRefund(0, 100), 0, "a retained player with no recorded price");
});

test("rounds: the release window is open while Auction 2 is pending, until the deadline, the confirmation or the first match", () => {
  const now = at("2027-03-01T10:00:00Z");
  const a2 = { round: 2, status: "pending" as const, releasesCloseAt: null, releasesConfirmedAt: null };
  const ctx = { now, firstMatchAt: at("2027-03-10T14:00:00Z") };
  assert.deepEqual(releaseWindow(a2, ctx), { open: true });
  assert.deepEqual(releaseWindow({ ...a2, releasesCloseAt: at("2027-03-01T10:00:01Z") }, ctx), { open: true });
  assert.deepEqual(releaseWindow({ ...a2, releasesCloseAt: now }, ctx), { open: false, reason: "The release deadline has passed" });
  assert.match((releaseWindow({ ...a2, releasesConfirmedAt: now }, ctx) as { reason: string }).reason, /confirmed/);
  assert.match((releaseWindow({ ...a2, status: "active" }, ctx) as { reason: string }).reason, /confirmed/);
  assert.match((releaseWindow({ ...a2, round: 1 }, ctx) as { reason: string }).reason, /Only Auction 2/);
  assert.match((releaseWindow(a2, { now, firstMatchAt: at("2027-02-01T14:00:00Z") }) as { reason: string }).reason, /season has started/);

  // Due once the deadline has passed, and only then.
  assert.equal(releasesDue({ ...a2, releasesCloseAt: now }, now), true);
  assert.equal(releasesDue({ ...a2, releasesCloseAt: at("2027-03-01T10:00:05Z") }, now), false);
  assert.equal(releasesDue(a2, now), false, "no deadline: they close at the start");
  assert.equal(releasesDue({ ...a2, releasesCloseAt: now, releasesConfirmedAt: now }, now), false);
});

test("rounds: marking is checked against the window, the squad and the limit; repeats change nothing", () => {
  const open = { open: true } as const;
  const base = { window: open, mark: true, inSquad: true, marked: false, teamMarks: 0, maxReleases: 2 };
  assert.deepEqual(planReleaseMark(base), { ok: true, change: "add" });
  assert.deepEqual(planReleaseMark({ ...base, teamMarks: 1 }), { ok: true, change: "add" });
  assert.deepEqual(planReleaseMark({ ...base, teamMarks: 2 }), { ok: false, status: 400, error: "A team can release at most 2 players" });
  assert.deepEqual(planReleaseMark({ ...base, maxReleases: 1, teamMarks: 1 }), { ok: false, status: 400, error: "A team can release at most 1 player" });
  assert.deepEqual(planReleaseMark({ ...base, maxReleases: 0 }), { ok: false, status: 400, error: "This Auction 2 takes no releases" });
  assert.equal(planReleaseMark({ ...base, inSquad: false }).ok, false);
  assert.deepEqual(planReleaseMark({ ...base, marked: true, teamMarks: 2 }), { ok: true, change: "none" }, "already marked");
  assert.deepEqual(planReleaseMark({ ...base, mark: false, marked: true, teamMarks: 2 }), { ok: true, change: "remove" });
  assert.deepEqual(planReleaseMark({ ...base, mark: false }), { ok: true, change: "none" }, "cancelling one that isn't marked");
  assert.deepEqual(planReleaseMark({ ...base, window: { open: false, reason: "The release deadline has passed" } }), { ok: false, status: 409, error: "The release deadline has passed" });
  assert.equal(planReleaseMark({ ...base, mark: false, marked: true, window: { open: false, reason: "closed" } }).ok, false, "nor cancelling once closed");
});

test("rounds: confirming gives each release its refund and each team its total; undoing needs the refund still in the purse", () => {
  const plan = planReleaseConfirmation(
    [
      { teamId: "a", price: 400 },
      { teamId: "a", price: 75 },
      { teamId: "b", price: 0 },
    ],
    50,
  );
  assert.deepEqual(plan.releases.map((r) => r.refund), [200, 37, 0]);
  assert.deepEqual([...plan.byTeam], [["a", 237], ["b", 0]]);
  assert.deepEqual(planReleaseConfirmation([], 100), { releases: [], byTeam: new Map() });

  const refunds = [{ teamId: "a", refund: 200 }, { teamId: "a", refund: 37 }, { teamId: "b", refund: 50 }];
  assert.deepEqual(planReleaseUndo(refunds, new Map([["a", 300], ["b", 50]])), { ok: true, byTeam: new Map([["a", 237], ["b", 50]]) });
  assert.deepEqual(planReleaseUndo(refunds, new Map([["a", 236], ["b", 49]])), { ok: false, teamIds: ["a", "b"] });
});
