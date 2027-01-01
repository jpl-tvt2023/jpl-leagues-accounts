/**
 * Cricket helpers: a small fixed tournament dataset and the upload round-trip (validate → commit)
 * through the real superadmin API, exactly as the upload page does it.
 */

import { expect, type APIRequestContext } from "@playwright/test";
import { apiSignInSuperadmin } from "./auth";

type Row = Record<string, string | number>;

/** 4 teams, 6 players each (WK, 2 BAT, AR, 2 BOWL), a round-robin of 6 fixtures. */
export const MINI_CRICKET = {
  teams: [
    { team_code: "MI", name: "Mumbai Indians", base_price: 1000 },
    { team_code: "CSK", name: "Chennai Super Kings", base_price: 1200 },
    { team_code: "RCB", name: "Royal Challengers Bengaluru", base_price: 800 },
    { team_code: "KKR", name: "Kolkata Knight Riders", base_price: 900 },
  ] as Row[],
  players: ["MI", "CSK", "RCB", "KKR"].flatMap((team, t) =>
    ["WK", "BAT", "BAT", "AR", "BOWL", "BOWL"].map((role, i) => ({
      player_id: `${team}${i + 1}`,
      name: `${team} Player ${i + 1}`,
      team,
      role,
      base_price: 50 + 25 * ((i + t) % 4),
      overseas: i === 3 ? "Y" : "N",
      Test: "",
      ODI: "",
      T20: 3,
    })),
  ) as Row[],
  fixtures: [
    ["MI", "CSK"],
    ["RCB", "KKR"],
    ["MI", "RCB"],
    ["CSK", "KKR"],
    ["MI", "KKR"],
    ["CSK", "RCB"],
  ].map(([a, b], i) => ({
    series: "Mini Cup",
    fixture_id: i + 1,
    format: "T20",
    team_a: a,
    team_b: b,
    start_time_ist: `2026-04-${String(i + 1).padStart(2, "0")} 19:30`,
    venue: "",
  })) as Row[],
};

/** Deterministic points for every player in a fixture (both teams): one entry per player. */
export function miniPoints(fixtureNo: number, bump = 0): Row[] {
  const fixture = MINI_CRICKET.fixtures[fixtureNo - 1];
  return MINI_CRICKET.players
    .filter((p) => p.team === fixture.team_a || p.team === fixture.team_b)
    .map((p, i) => ({ fixture_id: fixtureNo, team: p.team, player: p.name, points: ((i * 7 + fixtureNo * 3) % 40) - 4 + bump }));
}

/**
 * Points entries laid out as the points sheet is: team_code, player_name, then one column per fixture
 * id, blank where the player didn't play — the way a scorer fills it in.
 */
export function pointsGrid(entries: Row[]): Row[] {
  const fixtureIds = [...new Set(entries.map((e) => Number(e.fixture_id)))].sort((a, b) => a - b);
  const byPlayer = new Map<string, Row>();
  for (const e of entries) {
    const key = `${e.team}|${e.player}`;
    const row = byPlayer.get(key) ?? { team_code: e.team, player_name: e.player, ...Object.fromEntries(fixtureIds.map((f) => [String(f), ""])) };
    row[String(e.fixture_id)] = e.points;
    byPlayer.set(key, row);
  }
  return [...byPlayer.values()];
}

export async function createCricketTournament(request: APIRequestContext, name: string, kind: "league" | "window" = "league"): Promise<{ id: string; slug: string }> {
  const res = await request.post("/api/superadmin/cricket/tournaments", { data: { name, season: "2026", kind } });
  expect(res.status(), await res.text()).toBe(201);
  const { tournament } = await res.json();
  return { id: tournament.id, slug: tournament.slug };
}

export interface UploadResponse {
  status: number;
  body: {
    committed?: boolean;
    canCommit?: boolean;
    errorCount?: number;
    warningCount?: number;
    overridableCount?: number;
    counts?: Record<string, number>;
    issues?: Array<{ row: number; message: string; level: string }>;
    validationHash?: string;
    changeCount?: number;
    changes?: Array<{ row: number; item: string; change: string }>;
    error?: string;
    result?: { errorCount: number };
  };
}

/**
 * Fixtures uploads can target the playoffs; everything else ignores it. Commits confirm changes to
 * saved data (as "Save anyway" does) unless `confirmChanges: false`.
 */
export interface UploadOpts {
  stage?: "group" | "playoff";
  confirmChanges?: boolean;
}

export async function validateCricketSheet(request: APIRequestContext, tournamentId: string, kind: string, rows: Row[], opts: UploadOpts = {}): Promise<UploadResponse> {
  const res = await request.post(`/api/superadmin/cricket/tournaments/${tournamentId}/upload`, { data: { kind, mode: "validate", rows, ...opts } });
  return { status: res.status(), body: await res.json() };
}

export async function commitCricketSheet(
  request: APIRequestContext,
  tournamentId: string,
  kind: string,
  rows: Row[],
  validationHash: string | undefined,
  override = false,
  opts: UploadOpts = {},
): Promise<UploadResponse> {
  const res = await request.post(`/api/superadmin/cricket/tournaments/${tournamentId}/upload`, {
    data: { kind, mode: "commit", rows, validationHash, override, fileName: `${kind}.xlsx`, confirmChanges: true, ...opts },
  });
  return { status: res.status(), body: await res.json() };
}

/** Validate then commit; fails the test unless both succeed. */
export async function uploadCricketSheet(request: APIRequestContext, tournamentId: string, kind: string, rows: Row[], opts: UploadOpts = {}): Promise<UploadResponse["body"]> {
  const v = await validateCricketSheet(request, tournamentId, kind, rows, opts);
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  expect(v.body.errorCount, JSON.stringify(v.body.issues)).toBe(0);
  const c = await commitCricketSheet(request, tournamentId, kind, rows, v.body.validationHash, false, opts);
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  expect(c.body.committed).toBe(true);
  return c.body;
}

/**
 * The mini fixtures one a day from `from`'s date (India time) at 19:30 IST — for a season still to
 * come. MINI_CRICKET's own dates (April 2026) are past, and Auction 2 runs only before the first match.
 */
export function miniFixturesFrom(from: Date): Row[] {
  const IST_MS = (5 * 60 + 30) * 60 * 1000;
  return MINI_CRICKET.fixtures.map((f, i) => ({ ...f, start_time_ist: `${new Date(from.getTime() + IST_MS + i * 86_400_000).toISOString().slice(0, 10)} 19:30` }));
}

/** A tournament with the whole mini dataset loaded (no points); `fixturesFrom` dates its fixtures from then on. */
export async function seedMiniTournament(request: APIRequestContext, name: string, opts: { fixturesFrom?: Date } = {}): Promise<{ id: string; slug: string }> {
  const t = await createCricketTournament(request, name);
  await uploadCricketSheet(request, t.id, "teams", MINI_CRICKET.teams);
  await uploadCricketSheet(request, t.id, "players", MINI_CRICKET.players);
  await uploadCricketSheet(request, t.id, "fixtures", opts.fixturesFrom ? miniFixturesFrom(opts.fixturesFrom) : MINI_CRICKET.fixtures);
  return t;
}

export interface CricketLeagueRef {
  id: string;
  slug: string;
  name: string;
  teamSize: number;
  /** The league's invite link token (members leagues get one when created). */
  inviteToken: string | null;
}

/** Squad rules small enough for the mini dataset (24 players): 4–6 players, at least 1 WK and 1 BOWL. */
export const MINI_SQUAD_RULES = {
  minSize: 4,
  maxSize: 6,
  roleMin: { WK: 1, BAT: 0, AR: 0, BOWL: 1 },
  roleMax: { WK: 2, BAT: null, AR: null, BOWL: null },
  maxPerRealTeam: null,
  maxOverseas: null,
};

/** A Simple league's squad for the mini dataset: exactly 4 players, any mix of roles. */
export const MINI_SIMPLE_SQUAD_RULES = {
  minSize: 4,
  maxSize: 4,
  roleMin: { WK: 0, BAT: 0, AR: 0, BOWL: 0 },
  roleMax: { WK: null, BAT: null, AR: null, BOWL: null },
  maxPerRealTeam: null,
  maxOverseas: null,
};

/**
 * A cricket league on `tournamentId` (signed in as the superadmin): Classic Cricket Auction by
 * default, or `format: "cricket-simple"` for a Simple one (size-only squads, no franchises).
 */
export async function createCricketAuctionLeague(
  request: APIRequestContext,
  opts: { tournamentId: string; teams?: number; slug?: string; format?: "cricket-auction" | "cricket-simple"; settings?: Record<string, unknown> },
): Promise<CricketLeagueRef> {
  const slug = opts.slug ?? `ck-${Date.now().toString(36).slice(-6)}${Math.random().toString(36).slice(2, 4)}`;
  const simple = opts.format === "cricket-simple";
  const res = await request.post("/api/superadmin/leagues", {
    data: {
      slug,
      name: `Cricket ${slug}`,
      sport: "cricket",
      format: opts.format ?? "cricket-auction",
      season: "2026",
      teamSize: opts.teams ?? 4,
      cricket: {
        tournamentId: opts.tournamentId,
        purse: 1000,
        squadRules: simple ? MINI_SIMPLE_SQUAD_RULES : MINI_SQUAD_RULES,
        franchiseAuctionEnabled: !simple,
        franchiseBoostPercent: simple ? 0 : 20,
        penaltyRedeemPrice: 25,
        bidTimerSeconds: 20,
        nominationTimeoutSeconds: 60,
        ...(opts.settings ?? {}),
      },
    },
  });
  const body = await res.json();
  expect(res.status(), JSON.stringify(body)).toBe(200);
  return { id: body.id, slug: body.slug, name: body.name, teamSize: body.teamSize, inviteToken: body.invite?.token ?? null };
}

/** A carry-over response body, loosely typed for assertions. */
export type CarryOverBody = Record<string, unknown> & { error?: string; validationHash?: string; canCommit?: boolean; issues?: unknown[]; changes?: unknown[] };

/** POST to a league's carry-over route as the superadmin: { status, body }. */
export async function postCarryOver(request: APIRequestContext, slug: string, body: Record<string, unknown>): Promise<{ status: number; body: CarryOverBody }> {
  await apiSignInSuperadmin(request);
  const res = await request.post(`/api/admin/${slug}/cricket/carry-over`, { data: body });
  return { status: res.status(), body: await res.json().catch(() => ({})) };
}

/** Validate then commit a carry-over (confirming changes); fails the test unless it saves. */
export async function commitCarryOver(request: APIRequestContext, slug: string, body: { teams: Row[]; squads: Row[]; released?: Row[]; topUp: number }): Promise<CarryOverBody> {
  const v = await postCarryOver(request, slug, { mode: "validate", ...body });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  expect(v.body.canCommit, JSON.stringify(v.body.issues)).toBe(true);
  const c = await postCarryOver(request, slug, { mode: "commit", ...body, validationHash: v.body.validationHash, confirmChanges: true });
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  return c.body;
}

/** The parts of the auction room's snapshot (GET /api/cricket/auction/state) the specs read. */
export type CricketAuctionSnapshot = {
  myTeamId: string | null;
  sessions: Array<{ id: string; type: "franchise" | "player"; round: number; status: string; ring: string[]; orderPlanned: boolean }>;
  current: null | {
    sessionId: string;
    type: "franchise" | "player";
    round: number;
    status: string;
    /** Auction 2's release settings (never the marks); null for any other session. */
    releases: null | { maxReleases: number; refundPercent: number; closeAt: string | null; confirmedAt: string | null };
    orderPlanned: boolean;
    nominatorTeamId: string | null;
    nominationDeadline: string | null;
    intermissionUntil: string | null;
    ring: string[];
    makeupQueue: string[];
    lastOutcome: null | { type: "sold" | "penalised" | "skipped"; teamId: string | null; price?: number; kind?: string; name?: string; viaRtm?: boolean };
    /** RTM settings; null without RTM. */
    rtm: null | { cards: number; finalRaise: boolean; seconds: number; raiseSeconds: number; cardUse: "win" | "match" };
    lot: null | {
      id: string;
      kind: string;
      name: string;
      currentHighBid: number;
      currentHighBidderId: string;
      nextMinBid: number;
      expiresAt: string;
      playerId: number | null;
      cricketTeamId: number | null;
      history: Array<{ teamId: string; amount: number; type: string }>;
      rtm: null | { holderTeamId: string; holderCardsLeft: number; phase: "offer" | "raise" | "rematch" | null; holderCanMatch: boolean; raiseMin: number };
    };
  };
  teams: Array<{ id: string; purse: number; maxBid: number; canBid: boolean; penaltySlots: number; squadSize: number; franchiseId: number | null; rtmCardsLeft: number }>;
  rtmRights: Array<{ playerId: number; teamId: string }>;
  franchises: Array<{ id: number; code: string; openingPrice: number; ownerTeamId: string | null }>;
  sales: Array<{ lotId: string; teamId: string; price: number; viaRtm: boolean }>;
};

/** The room's state as whoever `request` is signed in as (each read also advances the clock). */
export async function cricketAuctionState(request: APIRequestContext, slug: string): Promise<CricketAuctionSnapshot> {
  const res = await request.get(`/api/cricket/auction/state?league=${slug}`);
  expect(res.status()).toBe(200);
  return res.json();
}

/** Poll the room's state until `pred` holds. A started session opens its first window on a read. */
export async function waitForCricketAuction(
  request: APIRequestContext,
  slug: string,
  pred: (s: CricketAuctionSnapshot) => boolean,
  timeoutMs = 40_000,
): Promise<CricketAuctionSnapshot> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await cricketAuctionState(request, slug);
    if (pred(s)) return s;
    if (Date.now() > end) throw new Error(`timed out waiting; last state: ${JSON.stringify(s.current)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** POST an auction action as the superadmin: { status, body }. */
export async function cricketAuctionAdmin(request: APIRequestContext, slug: string, body: Record<string, unknown>) {
  await apiSignInSuperadmin(request);
  const res = await request.post(`/api/admin/${slug}/cricket/auction`, { data: body });
  return { status: res.status(), body: await res.json() };
}
