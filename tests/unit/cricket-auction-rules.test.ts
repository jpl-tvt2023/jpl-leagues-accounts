/**
 * Cricket auction rules (src/lib/sports/cricket/auction/rules.ts): bid ladder, rising franchise
 * floor, squad checks and the reserve rule. Also the squad-rules validation behind league settings.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  bidStep,
  canAddPlayer,
  franchiseOpeningPrice,
  maxAffordableBid,
  nextMinBid,
  playersStillNeeded,
  roundUpToLadder,
  squadStateOf,
  squadTarget,
} from "../../src/lib/sports/cricket/auction/rules";
import { DEFAULT_SQUAD_RULES, SIMPLE_SQUAD_RULES, isSizeOnly, parseSquadRules, squadRulesErrors, type SquadRules } from "../../src/lib/sports/cricket/squad-rules";
import { validateCricketSettings, defaultCricketSettings, franchisesAllowed, carryOverAllowed, openingPurse } from "../../src/lib/sports/cricket/league-settings";

test("bid ladder: +5 L under 1 Cr, +10 L to 2 Cr, +20 L to 5 Cr, +25 L above", () => {
  assert.deepEqual([bidStep(20), bidStep(95), bidStep(100), bidStep(190), bidStep(200), bidStep(480), bidStep(500), bidStep(2000)], [5, 5, 10, 10, 20, 20, 25, 25]);
  assert.equal(nextMinBid(95), 100);
  assert.equal(nextMinBid(100), 110);
  assert.equal(nextMinBid(480), 500);
  assert.equal(nextMinBid(500), 525);
});

test("rounding onto the ladder", () => {
  assert.equal(roundUpToLadder(97), 100);
  assert.equal(roundUpToLadder(101), 110);
  assert.equal(roundUpToLadder(1234), 1250);
  assert.equal(roundUpToLadder(1250), 1250);
});

test("franchise floor: base price until something sells, then never below the average sold", () => {
  assert.equal(franchiseOpeningPrice(1000, []), 1000);
  assert.equal(franchiseOpeningPrice(1000, [1400, 1600]), 1500);
  assert.equal(franchiseOpeningPrice(1000, [1400, 1610]), 1525); // avg 1505 → 1525
  assert.equal(franchiseOpeningPrice(2000, [1400, 1600]), 2000); // a dearer base wins
});

const rules: SquadRules = {
  minSize: 5,
  maxSize: 6,
  roleMin: { WK: 1, BAT: 1, AR: 0, BOWL: 2 },
  roleMax: { WK: 2, BAT: null, AR: null, BOWL: null },
  maxPerRealTeam: 3,
  maxOverseas: 1,
};
const bat = (teamId = 1, overseas = false) => ({ role: "BAT" as const, teamId, overseas });

test("squad checks: cap, role max, per-team cap, overseas cap", () => {
  const s = squadStateOf([bat(1), bat(1), bat(1, true)]);
  assert.match(canAddPlayer(s, rules, 0, bat(1)).ok ? "" : (canAddPlayer(s, rules, 0, bat(1)) as { error: string }).error, /3 players from that team/);
  assert.match((canAddPlayer(s, rules, 0, bat(2, true)) as { error: string }).error, /1 overseas/);
  const wks = squadStateOf([{ role: "WK", teamId: 1, overseas: false }, { role: "WK", teamId: 2, overseas: false }]);
  assert.match((canAddPlayer(wks, rules, 0, { role: "WK", teamId: 3, overseas: false }) as { error: string }).error, /2 wicket-keepers/);
  assert.equal(canAddPlayer(squadStateOf([]), rules, 0, bat(2)).ok, true);
});

test("squad checks: role minimums must still fit, and penalties shrink the cap", () => {
  // 3 BAT in a 6-cap squad needing 1 WK + 2 BOWL: a 4th BAT leaves 2 slots for 3 needed.
  const s = squadStateOf([bat(1), bat(2), bat(3)]);
  assert.match((canAddPlayer(s, rules, 0, bat(4)) as { error: string }).error, /leave 2 slot/);
  assert.equal(canAddPlayer(s, rules, 0, { role: "BOWL", teamId: 4, overseas: false }).ok, true);
  // With a penalty the cap is 5: after 3 BAT + 1 BOWL only 1 slot is left for WK + BOWL.
  const s2 = squadStateOf([bat(1), bat(2), bat(3)]);
  assert.match((canAddPlayer(s2, rules, 1, { role: "BOWL", teamId: 4, overseas: false }) as { error: string }).error, /leave 1 slot/);
});

test("players still needed counts role minimums and the minimum size", () => {
  assert.equal(playersStillNeeded(squadStateOf([]), rules), 5);
  assert.equal(playersStillNeeded(squadStateOf([bat(1), bat(2), bat(3), bat(4)]), rules), 3); // WK + 2 BOWL
});

test("reserve rule: keep enough to complete the minimum squad at the cheapest price", () => {
  const empty = squadStateOf([]);
  // Buying a player: 4 more needed after it, at 20 each → keep 80.
  assert.equal(maxAffordableBid({ purse: 1000, squad: empty, rules, cheapestBasePrice: 20, addsPlayer: true }), 920);
  // Buying a franchise: all 5 still needed → keep 100.
  assert.equal(maxAffordableBid({ purse: 1000, squad: empty, rules, cheapestBasePrice: 20, addsPlayer: false }), 900);
  // Minimum met: the whole purse.
  const full = squadStateOf([{ role: "WK", teamId: 1, overseas: false }, bat(2), bat(3), { role: "BOWL", teamId: 4, overseas: false }, { role: "BOWL", teamId: 5, overseas: false }]);
  assert.equal(maxAffordableBid({ purse: 300, squad: full, rules, cheapestBasePrice: 20, addsPlayer: true }), 300);
});

test("squad rules: parsing fills defaults; impossible rules are reported", () => {
  assert.deepEqual(parseSquadRules("not json"), DEFAULT_SQUAD_RULES);
  assert.equal(parseSquadRules({ minSize: 11, roleMax: { WK: 2 } }).roleMax.WK, 2);
  assert.deepEqual(squadRulesErrors(DEFAULT_SQUAD_RULES), []);
  assert.ok(squadRulesErrors({ ...DEFAULT_SQUAD_RULES, minSize: 20, maxSize: 18 }).some((e) => /larger than the maximum/.test(e)));
  assert.ok(squadRulesErrors({ ...DEFAULT_SQUAD_RULES, maxSize: 10, roleMin: { WK: 3, BAT: 4, AR: 2, BOWL: 3 } }).some((e) => /add up to 12/.test(e)));
});

test("league settings: a window tournament can't run a franchise auction", () => {
  const s = { ...defaultCricketSettings("t1") };
  assert.equal(validateCricketSettings(s, { tournamentKind: "league" }).ok, true);
  const w = validateCricketSettings(s, { tournamentKind: "window" });
  assert.equal(w.ok, false);
  assert.equal(validateCricketSettings({ ...s, franchiseAuctionEnabled: false }, { tournamentKind: "window" }).ok, true);
  assert.equal(validateCricketSettings(s, { tournamentKind: null }).ok, false);
});

test("league settings: a Simple league never has franchises or a boost, whatever the request says", () => {
  const d = defaultCricketSettings("t1", "cricket-simple");
  assert.equal(d.franchiseAuctionEnabled, false);
  assert.equal(d.franchiseBoostPercent, 0);
  assert.equal(isSizeOnly(d.squadRules), true);
  assert.deepEqual(d.squadRules, SIMPLE_SQUAD_RULES);
  // A copy: editing the defaults must never change the shared constant.
  d.squadRules.roleMin.WK = 3;
  assert.equal(SIMPLE_SQUAD_RULES.roleMin.WK, 0);

  const forced = validateCricketSettings(
    { ...defaultCricketSettings("t1", "cricket-simple"), franchiseAuctionEnabled: true, franchiseBoostPercent: 900 },
    { tournamentKind: "league", format: "cricket-simple" },
  );
  assert.equal(forced.ok, true);
  if (forced.ok) {
    assert.equal(forced.value.franchiseAuctionEnabled, false);
    assert.equal(forced.value.franchiseBoostPercent, 0);
    assert.equal(isSizeOnly(forced.value.squadRules), true);
  }
  assert.equal(franchisesAllowed("cricket-simple"), false);
  assert.equal(franchisesAllowed("cricket-auction"), true);
  assert.equal(carryOverAllowed("cricket-simple"), true);
  assert.equal(carryOverAllowed("cricket-auction"), false);
});

test("league settings: the boost is only checked when the franchise auction is on", () => {
  const classic = defaultCricketSettings("t1");
  assert.equal(classic.franchiseAuctionEnabled, true);
  assert.equal(classic.franchiseBoostPercent, 20);
  assert.equal(validateCricketSettings({ ...classic, franchiseBoostPercent: 900 }, { tournamentKind: "league" }).ok, false);
  const off = validateCricketSettings({ ...classic, franchiseAuctionEnabled: false, franchiseBoostPercent: 900 }, { tournamentKind: "league" });
  assert.equal(off.ok, true);
  if (off.ok) assert.equal(off.value.franchiseBoostPercent, 0);
  // A Classic league that turns franchises off keeps a valid boost for when it turns them back on.
  const kept = validateCricketSettings({ ...classic, franchiseAuctionEnabled: false, franchiseBoostPercent: 35 }, { tournamentKind: "league" });
  assert.equal(kept.ok && kept.value.franchiseBoostPercent, 35);
});

test("squad rules: size-only means one exact size and no other limits", () => {
  assert.equal(isSizeOnly(SIMPLE_SQUAD_RULES), true);
  assert.equal(isSizeOnly(DEFAULT_SQUAD_RULES), false);
  assert.equal(isSizeOnly({ ...SIMPLE_SQUAD_RULES, maxSize: 16 }), false);
  assert.equal(isSizeOnly({ ...SIMPLE_SQUAD_RULES, maxOverseas: 4 }), false);
  assert.equal(isSizeOnly({ ...SIMPLE_SQUAD_RULES, roleMax: { ...SIMPLE_SQUAD_RULES.roleMax, WK: 2 } }), false);
  assert.deepEqual(squadRulesErrors(SIMPLE_SQUAD_RULES), []);
  // Stored Simple rules round-trip: explicit zeros are kept, not refilled from the Classic defaults.
  assert.deepEqual(parseSquadRules(JSON.stringify(SIMPLE_SQUAD_RULES)), SIMPLE_SQUAD_RULES);
});

test("a penalty slot lowers the squad target when it pushes the cap below the minimum", () => {
  const exact: SquadRules = { ...SIMPLE_SQUAD_RULES, minSize: 4, maxSize: 4 };
  const three = squadStateOf([
    { role: "BAT", teamId: 1, overseas: false },
    { role: "BOWL", teamId: 1, overseas: false },
    { role: "AR", teamId: 2, overseas: false },
  ]);
  assert.equal(squadTarget(exact, 0), 4);
  assert.equal(squadTarget(exact, 1), 3);
  assert.equal(playersStillNeeded(three, exact), 1);
  assert.equal(playersStillNeeded(three, exact, 1), 0); // complete one short with one penalty
  // With a range, a penalty only trims the top: 15–18 with one penalty still needs 15.
  assert.equal(squadTarget(DEFAULT_SQUAD_RULES, 1), 15);
  assert.equal(squadTarget(DEFAULT_SQUAD_RULES, 4), 14);
  // The reserve rule follows the target: a team that is already complete may spend its whole purse.
  assert.equal(maxAffordableBid({ purse: 300, squad: three, rules: exact, penaltySlots: 1, cheapestBasePrice: 20, addsPlayer: true }), 300);
  assert.equal(maxAffordableBid({ purse: 300, squad: squadStateOf([]), rules: exact, penaltySlots: 0, cheapestBasePrice: 20, addsPlayer: true }), 240);
  assert.equal(maxAffordableBid({ purse: 300, squad: squadStateOf([]), rules: exact, penaltySlots: 1, cheapestBasePrice: 20, addsPlayer: true }), 260);
});

test("opening purse: the league purse, or a carried team's purse left plus the top-up", () => {
  const config = { purse: 10_000, carryOverTopUp: 500 };
  assert.equal(openingPurse(null, config), 10_000);
  assert.equal(openingPurse(undefined, config), 10_000);
  assert.equal(openingPurse(2_350, config), 2_850);
  assert.equal(openingPurse(0, config), 500);
  assert.equal(openingPurse(0, { purse: 10_000, carryOverTopUp: 0 }), 0);
});
