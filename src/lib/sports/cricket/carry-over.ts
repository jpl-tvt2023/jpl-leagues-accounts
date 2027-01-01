/**
 * Carry-over: bringing a Simple Cricket Auction league in mid-cycle. Its teams arrive with the
 * players they retained and the purse they had left in their old league; every purse gets the
 * league's top-up; and a team can be kept for its manager's email (team_reservations), so they land
 * on it when they join. The players a team released last season give it a Right to Match on them
 * (cricket_rtm_rights) in the main auction. Then one ordinary auction runs over everyone nobody kept.
 *
 * Validated and committed like the tournament uploads (uploads.ts): `validate` is a dry run with
 * every problem and a hash; `commit` re-plans, refuses on a stale hash (409), errors (422), or
 * unconfirmed changes to what's saved (428), and writes everything in one transaction. Only while
 * no auction session has started; a re-import replaces the previous one.
 */

import { createHash } from "node:crypto";
import { and, asc, count, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import {
  db,
  teams,
  teamMembers,
  teamReservations,
  users,
  cricketPlayers,
  cricketTeams,
  cricketSquadPlayers,
  cricketTeamState,
  cricketLeagueConfig,
  cricketAuctionSessions,
  cricketRtmRights,
} from "@/lib/db";
import { generateId } from "@/lib/id";
import { CricketAdminError, requireCricketLeague } from "./admin";
import { bumpStateVersion, type CricketLeagueInfo } from "./league";
import { carryOverAllowed, openingPurse } from "./league-settings";
import { saveSnapshot } from "./backup";
import { MAX_PURSE, planCarryOver, type CarryOverPlan } from "./sheets/carry-over";
import type { RawRow, SheetChange } from "./sheets/types";

export const MAX_CARRY_OVER_ROWS = 2000;
const MAX_ISSUES = 500;

export interface CarryOverInput {
  mode?: unknown;
  teams?: unknown;
  squads?: unknown;
  /** The optional Released sheet's rows. */
  released?: unknown;
  topUp?: unknown;
  fileName?: unknown;
  validationHash?: unknown;
  confirmChanges?: unknown;
}

export interface CarryOverResult {
  committed: boolean;
  counts: CarryOverPlan["counts"];
  issues: CarryOverPlan["issues"];
  errorCount: number;
  warningCount: number;
  canCommit: boolean;
  changes: SheetChange[];
  changeCount: number;
  preview: CarryOverPlan["preview"];
  validationHash: string;
}

export class CarryOverError extends CricketAdminError {
  constructor(message: string, status: number, readonly result?: CarryOverResult) {
    super(message, status);
  }
}

export interface CarryOverState {
  /** Only Simple leagues can bring squads in. */
  allowed: boolean;
  /** Why it can't change now (an auction has started), or null. */
  lockedReason: string | null;
  carriedOverAt: string | null;
  topUp: number;
  /** The league's purse (what an uncarried team starts with). */
  purse: number;
  squadSize: { min: number; max: number };
  teams: Array<{
    id: string;
    name: string;
    managers: Array<{ name: string; email: string }>;
    reservedFor: string | null;
    carriedPurse: number | null;
    openingPurse: number;
    purse: number;
    retained: Array<{ playerId: number; code: string; name: string; teamCode: string; role: string; price: number }>;
    /** Released last season: the team's RTM rights. */
    released: Array<{ playerId: number; code: string; name: string; teamCode: string; role: string }>;
  }>;
  /** The tournament's players, for the template's reference sheet. */
  players: Array<{ code: string; name: string; teamCode: string; role: string }>;
}

function fail(message: string, status: number): never {
  throw new CarryOverError(message, status);
}

async function requireCarryLeague(leagueId: string): Promise<CricketLeagueInfo> {
  const info = await requireCricketLeague(leagueId);
  if (!carryOverAllowed(info.league.format)) fail("Only a Simple Cricket Auction league can bring in squads from a league already running", 400);
  return info;
}

/** Why the carry-over is locked: an auction session has started (or players were bought). */
async function lockedReason(leagueId: string): Promise<string | null> {
  const [started] = await db
    .select({ n: count() })
    .from(cricketAuctionSessions)
    .where(and(eq(cricketAuctionSessions.leagueId, leagueId), ne(cricketAuctionSessions.status, "pending")));
  if (started.n > 0) return "The auction has started — squads and purses can't be brought in any more";
  return null;
}

/** The league's teams by name, numbers in order ("Team 2" before "Team 10"): placeholder teams
 *  are created in the same second, so creation order would shuffle them. */
async function leagueTeamsOf(leagueId: string) {
  const [rows, members] = await Promise.all([
    db
      .select({ id: teams.id, name: teams.name })
      .from(teams)
      .where(and(eq(teams.leagueId, leagueId), eq(teams.isGhost, false))),
    db
      .select({ teamId: teamMembers.teamId, name: users.name, email: users.email })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(eq(teamMembers.leagueId, leagueId)),
  ]);
  return rows
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))
    .map((t) => ({ ...t, managers: members.filter((m) => m.teamId === t.id).map((m) => ({ name: m.name, email: m.email })) }));
}

export async function carryOverState(leagueId: string): Promise<CarryOverState> {
  const info = await requireCricketLeague(leagueId);
  const lid = info.league.id;
  const [leagueTeams, states, reservations, retained, rights, players, locked] = await Promise.all([
    leagueTeamsOf(lid),
    db.select().from(cricketTeamState).where(eq(cricketTeamState.leagueId, lid)),
    db.select().from(teamReservations).where(eq(teamReservations.leagueId, lid)),
    db
      .select({
        teamId: cricketSquadPlayers.teamId,
        playerId: cricketPlayers.id,
        code: cricketPlayers.code,
        name: cricketPlayers.name,
        teamCode: cricketTeams.code,
        role: cricketPlayers.role,
        price: cricketSquadPlayers.price,
      })
      .from(cricketSquadPlayers)
      .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketSquadPlayers.playerId))
      .innerJoin(cricketTeams, eq(cricketTeams.id, cricketPlayers.teamId))
      .where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.acquiredVia, "retained"))),
    db
      .select({ teamId: cricketRtmRights.teamId, playerId: cricketPlayers.id, code: cricketPlayers.code, name: cricketPlayers.name, teamCode: cricketTeams.code, role: cricketPlayers.role })
      .from(cricketRtmRights)
      .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketRtmRights.playerId))
      .innerJoin(cricketTeams, eq(cricketTeams.id, cricketPlayers.teamId))
      .where(eq(cricketRtmRights.leagueId, lid)),
    db
      .select({ code: cricketPlayers.code, name: cricketPlayers.name, teamCode: cricketTeams.code, role: cricketPlayers.role })
      .from(cricketPlayers)
      .innerJoin(cricketTeams, eq(cricketTeams.id, cricketPlayers.teamId))
      .where(eq(cricketPlayers.tournamentId, info.tournament.id))
      .orderBy(asc(cricketTeams.code), asc(cricketPlayers.name)),
    lockedReason(lid),
  ]);
  const stateOf = new Map(states.map((s) => [s.teamId, s]));
  const reservedOf = new Map(reservations.map((r) => [r.teamId, r.email]));
  return {
    allowed: carryOverAllowed(info.league.format),
    lockedReason: locked,
    carriedOverAt: info.config.carriedOverAt,
    topUp: info.config.carryOverTopUp,
    purse: info.config.purse,
    squadSize: { min: info.config.squadRules.minSize, max: info.config.squadRules.maxSize },
    teams: leagueTeams.map((t) => {
      const s = stateOf.get(t.id);
      return {
        id: t.id,
        name: t.name,
        managers: t.managers,
        reservedFor: reservedOf.get(t.id) ?? null,
        carriedPurse: s?.carriedPurse ?? null,
        openingPurse: openingPurse(s?.carriedPurse, info.config),
        purse: s?.purse ?? info.config.purse,
        retained: retained
          .filter((r) => r.teamId === t.id)
          .map((r) => ({ playerId: r.playerId, code: r.code, name: r.name, teamCode: r.teamCode, role: r.role, price: r.price })),
        released: rights
          .filter((r) => r.teamId === t.id)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((r) => ({ playerId: r.playerId, code: r.code, name: r.name, teamCode: r.teamCode, role: r.role })),
      };
    }),
    players,
  };
}

function parseTopUp(raw: unknown): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_PURSE) fail(`The top-up must be a whole number of lakhs from 0 to ${MAX_PURSE}`, 400);
  return n;
}

function rowsOf(raw: unknown, sheet: string): RawRow[] {
  if (!Array.isArray(raw)) fail(`${sheet} must be a list of rows`, 400);
  if (raw.length > MAX_CARRY_OVER_ROWS) fail(`At most ${MAX_CARRY_OVER_ROWS} rows in the ${sheet} sheet`, 400);
  return raw.filter((r): r is RawRow => !!r && typeof r === "object" && !Array.isArray(r));
}

async function plan(info: CricketLeagueInfo, teamsSheet: RawRow[], squadsSheet: RawRow[], releasedSheet: RawRow[], topUp: number): Promise<CarryOverPlan> {
  const lid = info.league.id;
  const emails = [
    ...new Set(
      teamsSheet
        .flatMap((r) => Object.entries(r).filter(([k]) => /mail/i.test(k)).map(([, v]) => (typeof v === "string" ? v.trim().toLowerCase() : "")))
        .filter(Boolean),
    ),
  ];
  const [leagueTeams, realTeams, players, people, retained, states, reservations, [auction], rights] = await Promise.all([
    leagueTeamsOf(lid),
    db.select({ id: cricketTeams.id, code: cricketTeams.code, name: cricketTeams.name }).from(cricketTeams).where(eq(cricketTeams.tournamentId, info.tournament.id)),
    db
      .select({ id: cricketPlayers.id, code: cricketPlayers.code, name: cricketPlayers.name, teamId: cricketPlayers.teamId, role: cricketPlayers.role, overseas: cricketPlayers.overseas, basePrice: cricketPlayers.basePrice })
      .from(cricketPlayers)
      .where(eq(cricketPlayers.tournamentId, info.tournament.id)),
    emails.length
      ? db
          .select({ email: users.email, role: users.role, teamId: teamMembers.teamId })
          .from(users)
          .leftJoin(teamMembers, and(eq(teamMembers.userId, users.id), eq(teamMembers.leagueId, lid)))
          .where(inArray(sql`lower(${users.email})`, emails))
      : Promise.resolve([] as Array<{ email: string; role: string; teamId: string | null }>),
    db
      .select({ teamId: cricketSquadPlayers.teamId, playerId: cricketSquadPlayers.playerId, price: cricketSquadPlayers.price })
      .from(cricketSquadPlayers)
      .where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.acquiredVia, "retained"))),
    db.select({ teamId: cricketTeamState.teamId, carriedPurse: cricketTeamState.carriedPurse }).from(cricketTeamState).where(eq(cricketTeamState.leagueId, lid)),
    db.select({ teamId: teamReservations.teamId, email: teamReservations.email }).from(teamReservations).where(eq(teamReservations.leagueId, lid)),
    db.select({ n: count() }).from(cricketSquadPlayers).where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.acquiredVia, "auction"))),
    db.select({ teamId: cricketRtmRights.teamId, playerId: cricketRtmRights.playerId }).from(cricketRtmRights).where(eq(cricketRtmRights.leagueId, lid)),
  ]);
  return planCarryOver({
    teamsSheet,
    squadsSheet,
    releasedSheet,
    topUp,
    leagueTeams,
    realTeams,
    players,
    rules: info.config.squadRules,
    people: new Map(people.map((p) => [p.email.toLowerCase(), { superadmin: p.role === "superadmin", teamId: p.teamId }])),
    existing: {
      carried: info.config.carriedOverAt !== null,
      topUp: info.config.carryOverTopUp,
      retained,
      carriedPurse: new Map(states.map((s) => [s.teamId, s.carriedPurse])),
      reservations: new Map(reservations.map((r) => [r.teamId, r.email])),
      auctionRows: auction.n,
      rtmRights: rights,
    },
  });
}

function hashOf(info: CricketLeagueInfo, canonical: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify({ league: info.league.id, state: info.config.stateVersion, data: info.tournament.dataVersion, canonical }))
    .digest("hex")
    .slice(0, 32);
}

/** Validate (and, with mode "commit", save) a carry-over workbook. */
export async function runCarryOver(leagueId: string, input: CarryOverInput, userId: string | null): Promise<CarryOverResult> {
  const info = await requireCarryLeague(leagueId);
  const locked = await lockedReason(info.league.id);
  if (locked) fail(locked, 409);
  const topUp = parseTopUp(input.topUp ?? 0);
  const planned = await plan(info, rowsOf(input.teams, "Teams"), rowsOf(input.squads ?? [], "Squads"), rowsOf(input.released ?? [], "Released"), topUp);
  const errorCount = planned.issues.filter((i) => i.level === "error").length;
  const result: CarryOverResult = {
    committed: false,
    counts: planned.counts,
    issues: planned.issues.slice(0, MAX_ISSUES),
    errorCount,
    warningCount: planned.issues.length - errorCount,
    canCommit: errorCount === 0,
    changes: planned.changes.slice(0, MAX_ISSUES),
    changeCount: planned.changes.length,
    preview: planned.preview,
    validationHash: hashOf(info, planned.canonical),
  };
  if (input.mode !== "commit") return result;

  if (typeof input.validationHash !== "string" || input.validationHash !== result.validationHash) {
    throw new CarryOverError("The league or the file changed since this preview. Validate again before saving.", 409, result);
  }
  if (errorCount) throw new CarryOverError("Fix the errors before saving", 422, result);
  if (planned.changes.length && input.confirmChanges !== true) {
    throw new CarryOverError(`This changes ${planned.changes.length} saved item(s) — confirm the changes to save`, 428, result);
  }

  const lid = info.league.id;
  const now = new Date();
  const renamed = planned.teams.filter((t) => t.name !== t.oldName);
  const written = await db.transaction(async (tx) => {
    // Only onto the state the preview was made from, and never once the auction has started.
    const [cfg] = await tx.select({ v: cricketLeagueConfig.stateVersion }).from(cricketLeagueConfig).where(eq(cricketLeagueConfig.leagueId, lid)).limit(1);
    const [started] = await tx
      .select({ n: count() })
      .from(cricketAuctionSessions)
      .where(and(eq(cricketAuctionSessions.leagueId, lid), ne(cricketAuctionSessions.status, "pending")));
    if (!cfg || cfg.v !== info.config.stateVersion || started.n > 0) return false;

    await tx.delete(cricketSquadPlayers).where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.acquiredVia, "retained")));
    const squadRows = planned.teams.flatMap((t) =>
      t.players.map((p) => ({ id: generateId(), leagueId: lid, teamId: t.teamId, playerId: p.playerId, price: p.price, sessionId: null, lotId: null, acquiredVia: "retained" as const, acquiredAt: now })),
    );
    for (let i = 0; i < squadRows.length; i += 200) await tx.insert(cricketSquadPlayers).values(squadRows.slice(i, i + 200));

    // Team names are unique per league: park renamed teams on a unique name first, so two teams
    // can swap names.
    for (const t of renamed) await tx.update(teams).set({ name: `~carry-over~${t.teamId}` }).where(eq(teams.id, t.teamId));
    for (const t of renamed) await tx.update(teams).set({ name: t.name }).where(eq(teams.id, t.teamId));

    for (const t of planned.teams) {
      await tx
        .update(cricketTeamState)
        .set({ carriedPurse: t.purseLeft, purse: t.purseLeft + topUp, spent: 0, penaltySlots: 0, updatedAt: now })
        .where(eq(cricketTeamState.teamId, t.teamId));
    }
    await tx.delete(teamReservations).where(eq(teamReservations.leagueId, lid));
    const reserved = planned.teams.filter((t) => t.email).map((t) => ({ teamId: t.teamId, leagueId: lid, email: t.email!, createdAt: now }));
    if (reserved.length) await tx.insert(teamReservations).values(reserved);

    await tx.delete(cricketRtmRights).where(eq(cricketRtmRights.leagueId, lid));
    const rights = planned.teams.flatMap((t) => t.released.map((p) => ({ leagueId: lid, teamId: t.teamId, playerId: p.playerId, createdAt: now })));
    for (let i = 0; i < rights.length; i += 200) await tx.insert(cricketRtmRights).values(rights.slice(i, i + 200));

    await tx
      .update(cricketLeagueConfig)
      .set({ carryOverTopUp: topUp, carriedOverAt: now, stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`, updatedAt: now })
      .where(eq(cricketLeagueConfig.leagueId, lid));
    return true;
  });
  if (!written) throw new CarryOverError("The league changed while saving (or the auction started). Validate again.", 409, result);

  // Keep what was brought in (the Backup tab lists it). Best-effort: saving never fails on it.
  await saveSnapshot(lid, "carry-over", userId).catch((e) => console.error("cricket carry-over snapshot failed:", e));
  return { ...result, committed: true };
}

/** Change the top-up after an import: every carried purse becomes its purse left plus the new top-up. */
export async function setCarryOverTopUp(leagueId: string, rawTopUp: unknown): Promise<void> {
  const info = await requireCarryLeague(leagueId);
  const locked = await lockedReason(info.league.id);
  if (locked) fail(locked, 409);
  if (!info.config.carriedOverAt) fail("Bring the squads in first", 400);
  const topUp = parseTopUp(rawTopUp);
  const lid = info.league.id;
  const now = new Date();
  await db.batch([
    db
      .update(cricketTeamState)
      .set({ purse: sql`${cricketTeamState.carriedPurse} + ${topUp}`, spent: 0, updatedAt: now })
      .where(and(eq(cricketTeamState.leagueId, lid), isNotNull(cricketTeamState.carriedPurse))),
    db.update(cricketLeagueConfig).set({ carryOverTopUp: topUp, updatedAt: now }).where(eq(cricketLeagueConfig.leagueId, lid)),
    bumpStateVersion(lid),
  ]);
}

/** Undo the carry-over: retained players, RTM rights and reservations go, every team is back on the league purse. */
export async function clearCarryOver(leagueId: string): Promise<void> {
  const info = await requireCarryLeague(leagueId);
  const locked = await lockedReason(info.league.id);
  if (locked) fail(locked, 409);
  const lid = info.league.id;
  const now = new Date();
  await db.batch([
    db.delete(cricketSquadPlayers).where(and(eq(cricketSquadPlayers.leagueId, lid), eq(cricketSquadPlayers.acquiredVia, "retained"))),
    db.delete(teamReservations).where(eq(teamReservations.leagueId, lid)),
    db.delete(cricketRtmRights).where(eq(cricketRtmRights.leagueId, lid)),
    db.update(cricketTeamState).set({ carriedPurse: null, purse: info.config.purse, spent: 0, penaltySlots: 0, updatedAt: now }).where(eq(cricketTeamState.leagueId, lid)),
    db.update(cricketLeagueConfig).set({ carryOverTopUp: 0, carriedOverAt: null, updatedAt: now }).where(eq(cricketLeagueConfig.leagueId, lid)),
    bumpStateVersion(lid),
  ]);
}
