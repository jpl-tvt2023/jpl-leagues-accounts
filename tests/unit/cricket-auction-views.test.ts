/**
 * The cricket room's feed lines and final results, built from the feed and the league view, and
 * Auction 2's release wording.
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import { buildCricketFeed } from "../../src/lib/sports/cricket/auction/feed-view";
import { cricketFinalResults } from "../../src/lib/sports/cricket/auction/results-view";
import type { SessionFeed } from "../../src/lib/sports/cricket/auction/feed";
import type { SnapshotLot } from "../../src/lib/sports/cricket/auction/snapshot";
import { orderTableTitle, sessionLabel, squadSizeText } from "../../src/components/cricket/view-helpers";
import { countdownText, refundText, releaseSettingsLine, releaseWindowText } from "../../src/components/cricket/auction/release-view";

const names: Record<string, string> = { a: "Afshaan", b: "Rahul" };
const words = { nameOf: (id: string | null | undefined) => (id ? (names[id] ?? "?") : "—"), money: (l: number) => `₹${l} L` };
const iso = (s: number) => new Date(Date.UTC(2026, 9, 17, 12, 0, s)).toISOString();

const feed: SessionFeed = {
  sessionId: "S",
  lots: [
    {
      id: "L1",
      lotNumber: 1,
      kind: "player",
      name: "Virat Kohli",
      playerId: 7,
      cricketTeamId: null,
      status: "sold",
      teamId: "b",
      price: 1950,
      viaRtm: false,
      nominatorTeamId: "a",
      at: iso(30),
      logs: [
        { teamId: "a", amount: 20, type: "nomination", at: iso(0) },
        { teamId: "b", amount: 1950, type: "bid", at: iso(5) },
        { teamId: "b", amount: 1950, type: "sold", at: iso(30) },
      ],
    },
  ],
  events: [{ id: "E1", event: "penalised", teamId: "a", at: iso(40), detail: null }],
};

test("feed: newest first — a missed turn, then the sale, which opens to its nomination and bids", () => {
  const entries = buildCricketFeed(feed, null, words);
  assert.deepEqual(
    entries.map((e) => [e.kind, e.text]),
    [
      ["penalty", "Afshaan missed their turn — penalty slot"],
      ["sold", "SOLD: Virat Kohli → Rahul for ₹1950 L"],
    ],
  );
  assert.deepEqual(entries[1].children?.map((c) => c.text), ["Afshaan nominated at ₹20 L", "Rahul bid ₹1950 L"]);
});

test("feed: the open lot's bids come first, as they happen", () => {
  const lot = {
    id: "L2",
    name: "MS Dhoni",
    history: [
      { teamId: "b", amount: 20, type: "nomination", at: iso(50) },
      { teamId: "a", amount: 25, type: "bid", at: iso(52) },
    ],
  } as unknown as SnapshotLot;
  const entries = buildCricketFeed(feed, lot, words);
  assert.deepEqual(entries.slice(0, 2).map((e) => e.text), ["Afshaan bid ₹25 L on MS Dhoni", "Rahul nominated MS Dhoni at ₹20 L"]);
});

test("feed: a Right to Match sale says so, and its moves read in order — a raise, then the holder matching again", () => {
  const rtmFeed: SessionFeed = {
    sessionId: "S",
    lots: [
      {
        id: "L3",
        lotNumber: 2,
        kind: "player",
        name: "Jasprit Bumrah",
        playerId: 9,
        cricketTeamId: null,
        status: "sold",
        teamId: "a",
        price: 600,
        viaRtm: true,
        nominatorTeamId: "b",
        at: iso(40),
        logs: [
          { teamId: "b", amount: 200, type: "nomination", at: iso(0) },
          { teamId: "b", amount: 500, type: "bid", at: iso(5) },
          { teamId: "a", amount: 500, type: "rtm-match", at: iso(20) },
          { teamId: "b", amount: 600, type: "rtm-raise", at: iso(30) },
          { teamId: "a", amount: 600, type: "rtm-match", at: iso(30) },
          { teamId: "a", amount: 600, type: "sold", at: iso(30) },
        ],
      },
    ],
    events: [{ id: "E2", event: "rtm-timeout", teamId: "a", at: iso(50), detail: { name: "Rashid Khan", phase: "offer" } }],
  };
  const entries = buildCricketFeed(rtmFeed, null, words);
  assert.deepEqual(entries.map((e) => e.text), ["Afshaan ran out of time to use the Right to Match on Rashid Khan", "SOLD: Jasprit Bumrah → Afshaan for ₹600 L (Right to Match)"]);
  assert.deepEqual(entries[1].children?.map((c) => c.text), [
    "Rahul nominated at ₹200 L",
    "Rahul bid ₹500 L",
    "Afshaan used the Right to Match at ₹500 L",
    "Rahul made the final raise to ₹600 L",
    "Afshaan matched the final raise at ₹600 L",
  ]);

  // Live, on the open lot: the holder lets him go, or the bidder keeps the price.
  const live = (history: Array<{ teamId: string; amount: number; type: string }>) =>
    buildCricketFeed(null, { id: "L4", name: "Rashid Khan", history: history.map((h, i) => ({ ...h, at: iso(60 + i) })) } as unknown as SnapshotLot, words).map((e) => e.text);
  assert.deepEqual(live([{ teamId: "a", amount: 300, type: "rtm-pass" }]), ["Afshaan let Rashid Khan go — no Right to Match"]);
  assert.deepEqual(live([{ teamId: "a", amount: 300, type: "rtm-match" }, { teamId: "b", amount: 300, type: "rtm-keep" }]), [
    "Rahul made no final raise on Rashid Khan",
    "Afshaan used the Right to Match on Rashid Khan at ₹300 L",
  ]);
  assert.deepEqual(live([{ teamId: "b", amount: 400, type: "rtm-raise" }, { teamId: "a", amount: 400, type: "rtm-pass" }]), [
    "Afshaan didn't match the final raise on Rashid Khan",
    "Rahul made the final raise on Rashid Khan to ₹400 L",
  ]);
});

test("final results: players per team with prices and purse left; or the franchise each team bought", () => {
  const view = {
    realTeams: [{ id: 1, code: "RCB" }],
    teams: [
      { id: "a", name: "Afshaan", ownName: "Afshaan", purse: 5, franchise: null },
      { id: "b", name: "Royal Challengers", ownName: "Rahul", purse: 100, franchise: { id: 1, code: "RCB", name: "Royal Challengers", price: 900 } },
    ],
    players: [
      { id: 7, name: "Virat Kohli", teamId: 1, role: "BAT", overseas: false, ownerTeamId: "b", price: 1950 },
      { id: 8, name: "Faf du Plessis", teamId: 1, role: "BAT", overseas: true, ownerTeamId: null, price: null },
    ],
  } as unknown as Parameters<typeof cricketFinalResults>[0];

  const players = cricketFinalResults(view, { id: "main", type: "player" });
  assert.deepEqual(players.map((t) => [t.id, t.countLabel, t.purseLeft]), [["a", "0 players", 5], ["b", "1 player", 100]]);
  assert.deepEqual(players[1].items, [{ id: "7", name: "Virat Kohli", price: 1950, role: "BAT", teamCode: "RCB", overseas: false }]);
  assert.equal(players[1].note, "Rahul · owns Royal Challengers");

  const franchises = cricketFinalResults(view, { id: "fr", type: "franchise" });
  assert.deepEqual(franchises.map((t) => [t.name, t.countLabel, t.items.map((i) => [i.name, i.price])]), [
    ["Afshaan", "No franchise", []],
    ["Rahul", "Franchise", [["Royal Challengers", 900]]],
  ]);
});

test("final results: retained (carry-over) players aren't 'bought' — only noted", () => {
  const view = {
    realTeams: [{ id: 1, code: "CSK" }],
    teams: [{ id: "a", name: "Afshaan XI", ownName: "Afshaan XI", purse: 300, franchise: null }],
    players: [
      { id: 1, name: "MS Dhoni", teamId: 1, role: "WK", overseas: false, ownerTeamId: "a", price: 0, retained: true },
      { id: 2, name: "Ravindra Jadeja", teamId: 1, role: "AR", overseas: false, ownerTeamId: "a", price: 1600, retained: true },
      { id: 3, name: "Devon Conway", teamId: 1, role: "BAT", overseas: true, ownerTeamId: "a", price: 100, retained: false },
    ],
  } as unknown as Parameters<typeof cricketFinalResults>[0];
  const [team] = cricketFinalResults(view, { id: "main", type: "player" });
  assert.equal(team.countLabel, "1 player");
  assert.deepEqual(team.items.map((i) => i.name), ["Devon Conway"]);
  assert.equal(team.note, "+2 retained");
});

test("final results: each session lists what was bought in it — Auction 2's notes the main auction's", () => {
  const view = {
    realTeams: [{ id: 1, code: "CSK" }],
    teams: [{ id: "a", name: "Afshaan XI", ownName: "Afshaan XI", purse: 120, franchise: null }],
    players: [
      { id: 1, name: "MS Dhoni", teamId: 1, role: "WK", overseas: false, ownerTeamId: "a", price: 0, retained: true, sessionId: null },
      { id: 2, name: "Ravindra Jadeja", teamId: 1, role: "AR", overseas: false, ownerTeamId: "a", price: 300, retained: false, sessionId: "main" },
      { id: 3, name: "Devon Conway", teamId: 1, role: "BAT", overseas: true, ownerTeamId: "a", price: 100, retained: false, sessionId: "a2" },
      // Bought back in Auction 2 after being released: his new price.
      { id: 4, name: "Shivam Dube", teamId: 1, role: "AR", overseas: false, ownerTeamId: "a", price: 60, retained: false, sessionId: "a2" },
    ],
  } as unknown as Parameters<typeof cricketFinalResults>[0];
  const [main] = cricketFinalResults(view, { id: "main", type: "player", round: 1 });
  assert.deepEqual(main.items.map((i) => [i.name, i.price]), [["Ravindra Jadeja", 300]]);
  assert.equal(main.note, "+1 retained");
  const [second] = cricketFinalResults(view, { id: "a2", type: "player", round: 2 });
  assert.deepEqual(second.items.map((i) => [i.name, i.price]), [["Devon Conway", 100], ["Shivam Dube", 60]]);
  assert.equal(second.countLabel, "2 players");
  assert.equal(second.note, "+1 from the main auction · +1 retained");
});

test("labels: a league without franchises has just 'the auction'; squad sizes show the target", () => {
  assert.equal(sessionLabel("player", false), "Auction");
  assert.equal(sessionLabel("player", true), "Player auction");
  assert.equal(sessionLabel("franchise", true), "Franchise auction");
  assert.equal(sessionLabel("player", false, 2), "Auction 2");
  assert.equal(sessionLabel("player", true, 2), "Auction 2");
  assert.deepEqual(squadSizeText(3, { minSize: 4, maxSize: 4 }, 0), { text: "3 / 4", complete: false });
  assert.deepEqual(squadSizeText(3, { minSize: 4, maxSize: 4 }, 1), { text: "3 / 3", complete: true });
  assert.deepEqual(squadSizeText(12, { minSize: 15, maxSize: 18 }, 1), { text: "12 / 15–17", complete: false });
});

test("labels: before the start the order table says who set the order; after it, its own title", () => {
  assert.equal(orderTableTitle({ status: "pending", orderPlanned: true }), "Nomination order (set by the admin)");
  assert.equal(orderTableTitle({ status: "pending", orderPlanned: false }), "Order drawn at the start");
  assert.equal(orderTableTitle({ status: "active", orderPlanned: false }), undefined);
  assert.equal(orderTableTitle({ status: "completed", orderPlanned: false }), undefined);
  assert.equal(orderTableTitle(null), undefined);
});

test("releases: countdowns, refunds, the window and the settings line, in words", () => {
  const money = (l: number) => (l >= 100 ? `₹${l / 100} Cr` : `₹${l} L`);
  const when = (iso: string) => iso.slice(11, 16);
  assert.equal(countdownText(45_200), "46s");
  assert.equal(countdownText(250_000), "4m 10s");
  assert.equal(countdownText((2 * 60 + 5) * 60_000), "2h 5m");
  assert.equal(countdownText((3 * 24 + 4) * 3_600_000 + 1), "3d 4h");
  assert.equal(countdownText(-5), "0s");

  assert.equal(refundText(400, 50, money), "₹2 Cr back (50% of ₹4 Cr)");
  assert.equal(refundText(400, 100, money), "₹4 Cr back (the full price)");
  assert.equal(refundText(75, 50, money), "₹37 L back (50% of ₹75 L)", "rounded down to whole lakhs");
  assert.equal(refundText(0, 100, money, true), "₹0 L back (no price recorded)");
  assert.equal(refundText(0, 100, money), "₹0 L back (the full price)", "a bought player is never 'unrecorded'");

  const now = Date.parse("2027-03-01T10:00:00Z");
  assert.deepEqual(releaseWindowText({ closeAt: null, confirmedAt: null }, now, when), { text: "Releases close when the auction starts", open: true });
  assert.deepEqual(releaseWindowText({ closeAt: "2027-03-01T10:04:10.000Z", confirmedAt: null }, now, when), { text: "Releases close in 4m 10s (10:04)", open: true });
  assert.deepEqual(releaseWindowText({ closeAt: "2027-03-01T10:00:00.000Z", confirmedAt: null }, now, when), { text: "Releases have closed — they're being confirmed", open: false });
  assert.deepEqual(releaseWindowText({ closeAt: null, confirmedAt: "2027-03-01T09:30:00.000Z" }, now, when), { text: "Releases confirmed 09:30", open: false });

  const settings = { maxReleases: 2, refundPercent: 100, closeAt: null, confirmedAt: null };
  assert.equal(releaseSettingsLine(settings, when), "Up to 2 releases each · the full price back · releases close at the start");
  assert.equal(releaseSettingsLine({ ...settings, maxReleases: 1, refundPercent: 50, closeAt: "2027-03-05T12:00:00.000Z" }, when), "Up to 1 release each · 50% of the price back · releases close 12:00");
  assert.equal(releaseSettingsLine({ ...settings, confirmedAt: "2027-03-05T12:00:05.000Z" }, when), "Up to 2 releases each · the full price back · releases confirmed 12:00");
  assert.equal(releaseSettingsLine({ ...settings, maxReleases: 0 }, when), "No releases — only players nobody owns");
});
