/**
 * The carry-over workbook planner (src/lib/sports/cricket/sheets/carry-over.ts): matching the
 * Teams sheet to the league's teams, resolving retained players, squad rules and purses, the
 * Released sheet (RTM rights), and what a re-import changes.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import { planCarryOver, type CarryOverContext } from "../../src/lib/sports/cricket/sheets/carry-over";
import { SIMPLE_SQUAD_RULES, type SquadRules } from "../../src/lib/sports/cricket/squad-rules";
import type { RawRow } from "../../src/lib/sports/cricket/sheets/types";

const rows = (list: Array<Record<string, unknown>>): RawRow[] => list.map((r, i) => ({ ...r, __row: i + 2 }));

const realTeams = [
  { id: 1, code: "MI", name: "Mumbai Indians" },
  { id: 2, code: "CSK", name: "Chennai Super Kings" },
];
const players = [
  { id: 11, code: "rohit-sharma", name: "Rohit Sharma", teamId: 1, role: "BAT" as const, overseas: false, basePrice: 200 },
  { id: 12, code: "jasprit-bumrah", name: "Jasprit Bumrah", teamId: 1, role: "BOWL" as const, overseas: false, basePrice: 200 },
  { id: 13, code: "ishan-kishan", name: "Ishan Kishan", teamId: 1, role: "WK" as const, overseas: false, basePrice: 100 },
  { id: 14, code: "rahul-sharma-mi", name: "Rahul Sharma", teamId: 1, role: "BOWL" as const, overseas: false, basePrice: 20 },
  { id: 21, code: "ms-dhoni", name: "MS Dhoni", teamId: 2, role: "WK" as const, overseas: false, basePrice: 200 },
  { id: 22, code: "ravindra-jadeja", name: "Ravindra Jadeja", teamId: 2, role: "AR" as const, overseas: false, basePrice: 200 },
  { id: 23, code: "devon-conway", name: "Devon Conway", teamId: 2, role: "BAT" as const, overseas: true, basePrice: 100 },
  { id: 24, code: "rahul-sharma", name: "Rahul Sharma", teamId: 2, role: "BAT" as const, overseas: false, basePrice: 20 },
];
const leagueTeams = [
  { id: "t1", name: "Team 1", managers: [] },
  { id: "t2", name: "Team 2", managers: [] },
  { id: "t3", name: "Team 3", managers: [] },
];
const rules: SquadRules = { ...SIMPLE_SQUAD_RULES, minSize: 4, maxSize: 4 };

function ctx(over: Partial<CarryOverContext> = {}): CarryOverContext {
  return {
    teamsSheet: rows([
      { league_team: "Team 1", team: "Afshaan XI", purse_left: 300, manager_email: "Afshaan@Example.com" },
      { league_team: "Team 2", team: "Rahul Riders", purse_left: 150 },
      { league_team: "Team 3", team: "Keshav Kings", purse_left: 0 },
    ]),
    squadsSheet: rows([
      { team: "Afshaan XI", player_name: "Rohit Sharma", ipl_team: "MI", price: 1600 },
      { team: "Afshaan XI", player_name: "MS Dhoni" },
      { team: "Rahul Riders", player_name: "ravindra jadeja.", price: "1,200" },
    ]),
    releasedSheet: [],
    topUp: 500,
    leagueTeams,
    realTeams,
    players,
    rules,
    people: new Map(),
    existing: { carried: false, topUp: 0, retained: [], carriedPurse: new Map(), reservations: new Map(), auctionRows: 0, rtmRights: [] },
    ...over,
  };
}

const errors = (p: ReturnType<typeof planCarryOver>) => p.issues.filter((i) => i.level === "error").map((i) => i.message);
const warnings = (p: ReturnType<typeof planCarryOver>) => p.issues.filter((i) => i.level === "warning").map((i) => i.message);

test("carry-over: the template's rows become teams with purses, reservations and retained players", () => {
  const p = planCarryOver(ctx());
  assert.deepEqual(errors(p), []);
  assert.deepEqual(
    p.teams.map((t) => [t.teamId, t.name, t.purseLeft, t.openingPurse, t.email, t.players.map((x) => [x.playerId, x.price])]),
    [
      ["t1", "Afshaan XI", 300, 800, "afshaan@example.com", [[11, 1600], [21, 0]]],
      ["t2", "Rahul Riders", 150, 650, null, [[22, 1200]]],
      ["t3", "Keshav Kings", 0, 500, null, []],
    ],
  );
  assert.deepEqual(p.counts, { teams: 3, retained: 3, renamed: 3, reserved: 1, released: 0 });
  // A first import over placeholder teams changes nothing anyone set: no confirmation needed.
  assert.deepEqual(p.changes, []);
  assert.equal(p.preview[0].opening_purse, 800);
  assert.equal(p.preview[0].WK, 1);
});

test("carry-over: without league_team, rows match a team of the same name, then placeholders in order", () => {
  const p = planCarryOver(
    ctx({
      leagueTeams: [
        { id: "t1", name: "Team 1", managers: [] },
        { id: "t2", name: "Rahul Riders", managers: [{ name: "Rahul", email: "rahul@example.com" }] },
        { id: "t3", name: "Team 3", managers: [] },
      ],
      teamsSheet: rows([
        { team: "Afshaan XI", purse_left: 300 },
        { team: "rahul  riders", purse_left: 150 },
        { team: "Keshav Kings", purse_left: 0 },
      ]),
      squadsSheet: rows([]),
    }),
  );
  assert.deepEqual(errors(p), []);
  assert.deepEqual(p.teams.map((t) => [t.name, t.teamId]), [["Afshaan XI", "t1"], ["rahul riders", "t2"], ["Keshav Kings", "t3"]]);
  assert.ok(warnings(p).some((w) => /Rahul Riders already has a manager/.test(w)));
});

test("carry-over: team errors — missing team, too many, duplicates, long names, bad purses", () => {
  const missing = planCarryOver(ctx({ teamsSheet: rows([{ league_team: "Team 1", team: "A", purse_left: 1 }, { league_team: "Team 2", team: "B", purse_left: 1 }]) }));
  assert.ok(errors(missing).some((e) => /Team 3 has no row/.test(e)));

  const tooMany = planCarryOver(ctx({ teamsSheet: rows(["A", "B", "C", "D"].map((team) => ({ team, purse_left: 1 }))), squadsSheet: rows([]) }));
  assert.ok(errors(tooMany).some((e) => /has 3 teams but the sheet lists 4/.test(e)));

  const bad = planCarryOver(
    ctx({
      teamsSheet: rows([
        { league_team: "Team 1", team: "Same", purse_left: "" },
        { league_team: "Team 2", team: "same", purse_left: -5 },
        { league_team: "Team 3", team: "x".repeat(61), purse_left: 12.5 },
      ]),
      squadsSheet: rows([]),
    }),
  );
  const e = errors(bad);
  assert.ok(e.some((m) => /purse_left is blank/.test(m)));
  assert.ok(e.some((m) => /Two teams are called "same"/.test(m)));
  assert.ok(e.some((m) => /longer than 60/.test(m)));
  assert.equal(e.filter((m) => /whole number of lakhs/.test(m)).length, 2);

  const unknown = planCarryOver(ctx({ teamsSheet: rows([{ league_team: "Team 9", team: "A", purse_left: 1 }]) }));
  assert.ok(errors(unknown).some((m) => /no team called "Team 9"/.test(m)));
});

test("carry-over: manager emails — format, duplicates, superadmins, someone already on another team", () => {
  const p = planCarryOver(
    ctx({
      teamsSheet: rows([
        { league_team: "Team 1", team: "A", purse_left: 1, manager_email: "not-an-email" },
        { league_team: "Team 2", team: "B", purse_left: 1, manager_email: "boss@example.com" },
        { league_team: "Team 3", team: "C", purse_left: 1, manager_email: "boss@example.com" },
      ]),
      squadsSheet: rows([]),
      people: new Map([["boss@example.com", { superadmin: true, teamId: null }]]),
    }),
  );
  const e = errors(p);
  assert.ok(e.some((m) => /isn't an email address/.test(m)));
  assert.ok(e.some((m) => /is a superadmin/.test(m)));
  assert.ok(e.some((m) => /is on two teams/.test(m)));

  const elsewhere = planCarryOver(ctx({ people: new Map([["afshaan@example.com", { superadmin: false, teamId: "t2" }]]) }));
  assert.ok(errors(elsewhere).some((m) => /already manages Team 2/.test(m)));
  // Already on this very team: nothing to reserve.
  const here = planCarryOver(ctx({ people: new Map([["afshaan@example.com", { superadmin: false, teamId: "t1" }]]) }));
  assert.deepEqual(errors(here), []);
  assert.equal(here.teams[0].email, null);
});

test("carry-over: players — unknown, wrong IPL team, ambiguous without ipl_team, player_id, twice, bad price", () => {
  const p = planCarryOver(
    ctx({
      squadsSheet: rows([
        { team: "Afshaan XI", player_name: "Rohit Sharmaa" },
        { team: "Afshaan XI", player_name: "MS Dhoni", ipl_team: "MI" },
        { team: "Rahul Riders", player_name: "Rahul Sharma" },
        { team: "Rahul Riders", player_name: "Rahul Sharma", player_id: "rahul-sharma-mi" },
        { team: "Keshav Kings", player_name: "Jasprit Bumrah", price: "lots" },
        { team: "Keshav Kings", player_name: "Ishan Kishan" },
        { team: "Afshaan XI", player_name: "Ishan Kishan" },
        { team: "Nobody", player_name: "Devon Conway" },
      ]),
    }),
  );
  const e = errors(p);
  assert.ok(e.some((m) => /No player called "Rohit Sharmaa".*did you mean Rohit Sharma/.test(m)));
  assert.ok(e.some((m) => /MS Dhoni plays for CSK, not MI/.test(m)));
  assert.ok(e.some((m) => /2 players are called "Rahul Sharma" \(MI, CSK\)/.test(m)));
  assert.ok(e.some((m) => /price must be a whole number/.test(m)));
  assert.ok(e.some((m) => /Ishan Kishan is already on row 7/.test(m)));
  assert.ok(e.some((m) => /"Nobody" isn't a team in the Teams sheet/.test(m)));
  // player_id picked the MI Rahul Sharma.
  assert.ok(p.teams.find((t) => t.teamId === "t2")!.players.some((x) => x.playerId === 14));
  for (const i of p.issues.filter((x) => x.level === "error" && x.row > 0)) assert.equal(i.sheet, "Squads");
});

test("carry-over: squad rules — too many is an error; full squads, broken limits and short purses warn", () => {
  const over = planCarryOver(
    ctx({
      rules: { ...rules, minSize: 2, maxSize: 2, roleMax: { ...rules.roleMax, WK: 1 }, maxOverseas: 0 },
      squadsSheet: rows([
        { team: "Afshaan XI", player_name: "Rohit Sharma", ipl_team: "MI" },
        { team: "Afshaan XI", player_name: "MS Dhoni" },
        { team: "Afshaan XI", player_name: "Ishan Kishan" },
        { team: "Rahul Riders", player_name: "MS Dhoni" },
        { team: "Rahul Riders", player_name: "Devon Conway" },
      ]),
    }),
  );
  assert.ok(errors(over).some((m) => /Afshaan XI has 3 retained players, more than a squad of 2/.test(m)));

  const limits = planCarryOver(
    ctx({
      rules: { ...rules, minSize: 3, maxSize: 3, roleMax: { ...rules.roleMax, WK: 1 }, maxOverseas: 0 },
      teamsSheet: rows([
        { league_team: "Team 1", team: "Afshaan XI", purse_left: 300 },
        { league_team: "Team 2", team: "Rahul Riders", purse_left: 0 },
        { league_team: "Team 3", team: "Keshav Kings", purse_left: 0 },
      ]),
      topUp: 0,
      squadsSheet: rows([
        { team: "Afshaan XI", player_name: "MS Dhoni" },
        { team: "Afshaan XI", player_name: "Ishan Kishan" },
        { team: "Afshaan XI", player_name: "Devon Conway" },
      ]),
    }),
  );
  assert.deepEqual(errors(limits), []);
  const w = warnings(limits);
  assert.ok(w.some((m) => /keeps 2 wicket-keepers, more than the 1 allowed/.test(m)));
  assert.ok(w.some((m) => /keeps 1 overseas players, more than the 0 allowed/.test(m)));
  assert.ok(w.some((m) => /Afshaan XI's squad is already full/.test(m)));
  // Rahul Riders and Keshav Kings start on 0 and need 3 players at 20 L or more.
  assert.equal(w.filter((m) => /starts with 0 L but needs 3 more player\(s\) at 20 L/.test(m)).length, 2);
});

test("carry-over: a re-import lists what it changes; the same file again lists nothing", () => {
  const first = planCarryOver(ctx());
  const saved = {
    carried: true,
    topUp: 500,
    retained: first.teams.flatMap((t) => t.players.map((p) => ({ teamId: t.teamId, playerId: p.playerId, price: p.price }))),
    carriedPurse: new Map(first.teams.map((t) => [t.teamId, t.purseLeft])),
    reservations: new Map(first.teams.filter((t) => t.email).map((t) => [t.teamId, t.email!])),
    auctionRows: 0,
    rtmRights: [],
  };
  const renamed = leagueTeams.map((t) => ({ ...t, name: first.teams.find((x) => x.teamId === t.id)!.name }));
  const again = planCarryOver(
    ctx({
      leagueTeams: renamed,
      existing: saved,
      teamsSheet: rows([
        { league_team: "Afshaan XI", team: "Afshaan XI", purse_left: 300, manager_email: "afshaan@example.com" },
        { league_team: "Rahul Riders", team: "Rahul Riders", purse_left: 150 },
        { league_team: "Keshav Kings", team: "Keshav Kings", purse_left: 0 },
      ]),
    }),
  );
  assert.deepEqual(errors(again), []);
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.canonical, first.canonical);

  const changed = planCarryOver(
    ctx({
      leagueTeams: renamed,
      existing: saved,
      topUp: 400,
      teamsSheet: rows([
        { league_team: "Afshaan XI", team: "Afshaan XI", purse_left: 350, manager_email: "afshaan@example.com" },
        { league_team: "Rahul Riders", team: "Rahul Riders", purse_left: 150 },
        { league_team: "Keshav Kings", team: "Keshav Kings", purse_left: 0 },
      ]),
      squadsSheet: rows([
        { team: "Afshaan XI", player_name: "Rohit Sharma", ipl_team: "MI", price: 1500 },
        { team: "Keshav Kings", player_name: "ravindra jadeja", price: 1200 },
      ]),
    }),
  );
  const text = changed.changes.map((c) => `${c.item} · ${c.change}`);
  assert.ok(text.includes("Afshaan XI · purse left: 300 → 350"));
  assert.ok(text.includes("Top-up · top-up: 500 → 400"));
  assert.ok(text.includes("Rohit Sharma (MI) · price: 1600 → 1500"));
  assert.ok(text.includes("MS Dhoni (CSK) · Afshaan XI · removed"));
  assert.ok(text.includes("Ravindra Jadeja (CSK) · team: Rahul Riders → Keshav Kings"));
});

test("carry-over: a league whose auction has bought players can't take a carry-over", () => {
  const p = planCarryOver(ctx({ existing: { carried: false, topUp: 0, retained: [], carriedPurse: new Map(), reservations: new Map(), auctionRows: 5, rtmRights: [] } }));
  assert.ok(errors(p).some((m) => /already been bought in this league's auction/.test(m)));
});

test("carry-over: the Released sheet gives each team a Right to Match on the players it let go", () => {
  const p = planCarryOver(
    ctx({
      releasedSheet: rows([
        { team: "Afshaan XI", player_name: "Jasprit Bumrah" },
        { team: "Team 2", player_name: "Devon Conway" }, // the league's current name works too
        { team: "Rahul Riders", player_name: "Rahul Sharma", player_id: "rahul-sharma" },
        { team: "", player_name: "", player_id: "" }, // a blank line
      ]),
    }),
  );
  assert.deepEqual(errors(p), []);
  assert.deepEqual(
    p.teams.map((t) => [t.teamId, t.released.map((x) => x.playerId)]),
    [
      ["t1", [12]],
      ["t2", [23, 24]],
      ["t3", []],
    ],
  );
  assert.equal(p.counts.released, 3);
  assert.equal(p.preview[1].released, 2);
  // Released players are part of what the hash covers.
  assert.notDeepEqual(p.canonical, planCarryOver(ctx()).canonical);
});

test("carry-over: Released sheet errors — unknown, ambiguous, twice, two teams, also retained", () => {
  const p = planCarryOver(
    ctx({
      releasedSheet: rows([
        { team: "Afshaan XI", player_name: "Jasprit Bumrahh" },
        { team: "Afshaan XI", player_name: "Rahul Sharma" },
        { team: "Rahul Riders", player_name: "Ishan Kishan" },
        { team: "Keshav Kings", player_name: "Ishan Kishan" },
        { team: "Rahul Riders", player_name: "Ishan Kishan", ipl_team: "MI" },
        { team: "Keshav Kings", player_name: "Rohit Sharma", ipl_team: "MI" },
        { team: "Nobody", player_name: "Devon Conway" },
        { team: "Keshav Kings", player_name: "Someone", player_id: "no-such-id" },
      ]),
    }),
  );
  const e = errors(p);
  assert.ok(e.some((m) => /No player called "Jasprit Bumrahh".*did you mean Jasprit Bumrah/.test(m)));
  assert.ok(e.some((m) => /2 players are called "Rahul Sharma" \(MI, CSK\)/.test(m)));
  assert.ok(e.some((m) => /Ishan Kishan is already released by Rahul Riders on row 4/.test(m)));
  assert.ok(e.some((m) => /Ishan Kishan is already released on row 4/.test(m)));
  assert.ok(e.some((m) => /Rohit Sharma is retained \(Squads row 2\) — a retained player can't also be released/.test(m)));
  assert.ok(e.some((m) => /"Nobody" isn't a team in the Teams sheet/.test(m)));
  assert.ok(e.some((m) => /No player with player_id "no-such-id"/.test(m)));
  for (const i of p.issues.filter((x) => x.level === "error" && x.row > 0)) assert.equal(i.sheet, "Released");
  // A Released sheet without its required columns.
  const noColumns = planCarryOver(ctx({ releasedSheet: rows([{ who: "Afshaan XI", what: "Jasprit Bumrah" }]) }));
  assert.ok(errors(noColumns).some((m) => /The Released sheet has no "team" column/.test(m)));
});

test("carry-over: a re-import lists RTM rights it removes or moves; new ones are just new", () => {
  const first = planCarryOver(ctx({ releasedSheet: rows([{ team: "Afshaan XI", player_name: "Jasprit Bumrah" }, { team: "Rahul Riders", player_name: "Devon Conway" }]) }));
  const renamed = leagueTeams.map((t) => ({ ...t, name: first.teams.find((x) => x.teamId === t.id)!.name }));
  const saved = {
    carried: true,
    topUp: 500,
    retained: first.teams.flatMap((t) => t.players.map((p) => ({ teamId: t.teamId, playerId: p.playerId, price: p.price }))),
    carriedPurse: new Map(first.teams.map((t) => [t.teamId, t.purseLeft])),
    reservations: new Map(first.teams.filter((t) => t.email).map((t) => [t.teamId, t.email!])),
    auctionRows: 0,
    rtmRights: first.teams.flatMap((t) => t.released.map((p) => ({ teamId: t.teamId, playerId: p.playerId }))),
  };
  const teamsSheet = rows([
    { league_team: "Afshaan XI", team: "Afshaan XI", purse_left: 300, manager_email: "afshaan@example.com" },
    { league_team: "Rahul Riders", team: "Rahul Riders", purse_left: 150 },
    { league_team: "Keshav Kings", team: "Keshav Kings", purse_left: 0 },
  ]);
  const same = planCarryOver(
    ctx({ leagueTeams: renamed, existing: saved, teamsSheet, releasedSheet: rows([{ team: "Afshaan XI", player_name: "Jasprit Bumrah" }, { team: "Rahul Riders", player_name: "Devon Conway" }]) }),
  );
  assert.deepEqual(same.changes, []);
  const changed = planCarryOver(
    ctx({ leagueTeams: renamed, existing: saved, teamsSheet, releasedSheet: rows([{ team: "Keshav Kings", player_name: "Devon Conway" }, { team: "Keshav Kings", player_name: "Ishan Kishan" }]) }),
  );
  const text = changed.changes.map((c) => `${c.item} · ${c.change}`);
  assert.ok(text.includes("RTM right: Jasprit Bumrah (MI) · Afshaan XI · removed"));
  assert.ok(text.includes("RTM right: Devon Conway (CSK) · team: Rahul Riders → Keshav Kings"));
  assert.equal(text.filter((t) => /Ishan Kishan/.test(t)).length, 0);
});
