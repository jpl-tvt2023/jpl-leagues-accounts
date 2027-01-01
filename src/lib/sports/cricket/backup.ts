/**
 * Cricket league backups: the league's auction state as one JSON payload — teams (names, purses),
 * squads, franchises, penalties and sessions — downloadable as a zip, stored as snapshots, and
 * restorable. The cricket counterpart of the FPL console's Backup tab (lib/sports/fpl/backup/*).
 *
 * Players and franchises are recorded by their codes (player_id, team_code), not internal ids, so a
 * backup stays valid when the tournament's data is re-uploaded. Restore replaces the league's
 * auction state wholesale and writes one sold lot per purchase, so undo, move and the sales feed
 * keep working afterwards.
 *
 * Version 2 adds the carry-over: retained squad players (restored with no lot or session, as the
 * import writes them), each team's carried purse, the league's top-up, and reserved teams. A
 * version 1 backup still restores, as a league with no carry-over.
 *
 * Version 3 adds RTM (Right to Match): the rights from the carry-over's Released sheet, each
 * session's RTM settings, and each purchase's RTM record (won through RTM, the holder, whether it
 * matched — what RTM cards are counted from). It also adds Auction 2: each session's id, round and
 * release settings, the session each purchase was made in, each team's refunds, and the releases
 * (pending marks and confirmed releases). Restore maps purchases and releases to sessions by that
 * id. Every field v3 adds is optional on restore; a version 1 or 2 backup predates both and restores
 * as the main auction alone, with no rights, RTM off, no cards used and nothing released.
 */

import * as XLSX from "xlsx";
import JSZip from "jszip";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  teams,
  cricketPlayers,
  cricketTeams,
  cricketTeamState,
  cricketSquadPlayers,
  cricketFranchiseOwnership,
  cricketTeamPenalties,
  cricketAuctionSessions,
  cricketAuctionLots,
  cricketAuctionBidLogs,
  cricketAuctionTurnEvents,
  cricketLeagueConfig,
  cricketBackups,
  cricketRtmRights,
  cricketReleases,
  teamReservations,
} from "@/lib/db";
import { generateId } from "@/lib/id";
import { CricketAdminError, requireCricketLeague, settingsOf } from "./admin";
import type { CricketLeagueSettings } from "./league-settings";
import { rtmSettingsOf, RTM_DEFAULTS, type RtmSettings } from "./auction/session-options";
import { sortSessions } from "./auction/rounds";

const isWhole = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** A backed-up session's Auction 2 settings (older backups have none: the main auction, no releases). */
function definedAuction2(s: CricketBackup["sessions"][number]) {
  const round = s.round === 2 ? 2 : 1;
  return {
    round,
    maxReleases: round === 2 && isWhole(s.maxReleases, 0) ? s.maxReleases : 0,
    releaseRefundPercent: round === 2 && isWhole(s.releaseRefundPercent, 0, 100) ? s.releaseRefundPercent : 100,
    releasesCloseAt: round === 2 && s.releasesCloseAt ? new Date(s.releasesCloseAt) : null,
    releasesConfirmedAt: round === 2 && s.releasesConfirmedAt ? new Date(s.releasesConfirmedAt) : null,
  };
}

/** A backed-up session's RTM settings that are there and the right type (older backups have none). */
function definedRtm(s: CricketBackup["sessions"][number]): Partial<RtmSettings> {
  const out: Partial<RtmSettings> = {};
  if (typeof s.rtmCards === "number" && Number.isInteger(s.rtmCards) && s.rtmCards >= 0) out.rtmCards = s.rtmCards;
  if (typeof s.rtmFinalRaise === "boolean") out.rtmFinalRaise = s.rtmFinalRaise;
  if (typeof s.rtmSeconds === "number" && Number.isInteger(s.rtmSeconds) && s.rtmSeconds > 0) out.rtmSeconds = s.rtmSeconds;
  if (typeof s.rtmRaiseSeconds === "number" && Number.isInteger(s.rtmRaiseSeconds) && s.rtmRaiseSeconds > 0) out.rtmRaiseSeconds = s.rtmRaiseSeconds;
  if (s.rtmCardUse === "win" || s.rtmCardUse === "match") out.rtmCardUse = s.rtmCardUse;
  return out;
}

export const BACKUP_VERSION = 3;

export type SnapshotTrigger = "manual" | "player-auction-complete" | "carry-over" | "auction-2-releases" | "auction-2-complete";

export interface CricketBackup {
  /** 3 since RTM and Auction 2, 2 since the carry-over; 1 backups have none of their fields and restore as not carried over. */
  version: 1 | 2 | 3;
  takenAt: string;
  league: { id: string; slug: string; name: string };
  tournament: { id: string; name: string; dataVersion: number };
  settings: CricketLeagueSettings;
  completedAt: string | null;
  /** v3 `refunded`: Auction 2 release refunds credited to the purse (absent: none). */
  teams: Array<{ id: string; name: string; purse: number; spent: number; penaltySlots: number; carriedPurse?: number | null; refunded?: number }>;
  squads: Array<{
    teamId: string;
    playerCode: string;
    playerName: string;
    price: number;
    acquiredVia?: "auction" | "retained";
    /** v3: the session (its `sessions[].id`) the player was bought in; absent: the main player auction. */
    sessionId?: string | null;
    /** v3: the purchase's RTM record (absent: a plain sale). */
    wonVia?: "bid" | "rtm";
    rtmTeamId?: string | null;
    rtmMatched?: boolean;
  }>;
  /** v3: Auction 2's releases — marks still pending, and confirmed releases with their refunds. */
  releases?: Array<{
    sessionId: string;
    teamId: string;
    playerCode: string;
    playerName: string;
    status: "pending" | "confirmed";
    price: number;
    refund: number | null;
    acquiredVia: "auction" | "retained";
    /** The session the released player had been bought in (null: retained). */
    sourceSessionId: string | null;
    createdAt: string;
    confirmedAt: string | null;
  }>;
  /** v2: the league's carry-over (null when it wasn't carried over). */
  carryOver?: { topUp: number; carriedOverAt: string | null } | null;
  /** v2: teams kept for a person's email (carry-over). */
  reservations?: Array<{ teamId: string; email: string }>;
  /** v3: RTM rights — the team that released each player last season (carry-over). */
  rtmRights?: Array<{ teamId: string; playerCode: string; playerName: string }>;
  franchises: Array<{ teamId: string; teamCode: string; teamName: string; price: number }>;
  penalties: Array<{ teamId: string; createdAt: string; redeemedAt: string | null; redemptionPrice: number | null }>;
  sessions: Array<{
    /** v3: the session's id when backed up (what squads and releases point at). */
    id?: string;
    type: "franchise" | "player";
    /** v3: 1 = the main auction, 2 = Auction 2 (absent: 1). */
    round?: number;
    status: "pending" | "active" | "paused" | "completed";
    ringOrder: string[];
    currentNominatorIndex: number;
    bidTimerSeconds: number;
    nominationTimeoutSeconds: number;
    intermissionSeconds: number;
    scheduledAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    /** v3: RTM settings (absent: RTM off). */
    rtmCards?: number;
    rtmFinalRaise?: boolean;
    rtmSeconds?: number;
    rtmRaiseSeconds?: number;
    rtmCardUse?: "win" | "match";
    /** v3, Auction 2: releases per team, the refund %, the deadline, when they were confirmed. */
    maxReleases?: number;
    releaseRefundPercent?: number;
    releasesCloseAt?: string | null;
    releasesConfirmedAt?: string | null;
  }>;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const parseIds = (raw: string): string[] => {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** The league's auction state now. */
export async function buildBackup(leagueId: string): Promise<CricketBackup> {
  const info = await requireCricketLeague(leagueId);
  const lid = info.league.id;
  const [teamRows, squads, franchises, penalties, sessionRows, reservations, rights, releases] = await Promise.all([
    db
      .select({
        id: teams.id,
        name: teams.name,
        purse: cricketTeamState.purse,
        spent: cricketTeamState.spent,
        penaltySlots: cricketTeamState.penaltySlots,
        carriedPurse: cricketTeamState.carriedPurse,
        refunded: cricketTeamState.refunded,
      })
      .from(teams)
      .innerJoin(cricketTeamState, eq(cricketTeamState.teamId, teams.id))
      .where(eq(teams.leagueId, lid))
      .orderBy(asc(teams.name)),
    db
      .select({
        teamId: cricketSquadPlayers.teamId,
        code: cricketPlayers.code,
        name: cricketPlayers.name,
        price: cricketSquadPlayers.price,
        acquiredVia: cricketSquadPlayers.acquiredVia,
        sessionId: cricketSquadPlayers.sessionId,
        wonVia: cricketAuctionLots.wonVia,
        rtmTeamId: cricketAuctionLots.rtmTeamId,
        rtmMatched: cricketAuctionLots.rtmMatched,
      })
      .from(cricketSquadPlayers)
      .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketSquadPlayers.playerId))
      .leftJoin(cricketAuctionLots, eq(cricketAuctionLots.id, cricketSquadPlayers.lotId))
      .where(eq(cricketSquadPlayers.leagueId, lid)),
    db
      .select({ teamId: cricketFranchiseOwnership.teamId, code: cricketTeams.code, name: cricketTeams.name, price: cricketFranchiseOwnership.price })
      .from(cricketFranchiseOwnership)
      .innerJoin(cricketTeams, eq(cricketTeams.id, cricketFranchiseOwnership.cricketTeamId))
      .where(eq(cricketFranchiseOwnership.leagueId, lid)),
    db.select().from(cricketTeamPenalties).where(eq(cricketTeamPenalties.leagueId, lid)).orderBy(asc(cricketTeamPenalties.createdAt)),
    db.select().from(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, lid)),
    db.select({ teamId: teamReservations.teamId, email: teamReservations.email }).from(teamReservations).where(eq(teamReservations.leagueId, lid)),
    db
      .select({ teamId: cricketRtmRights.teamId, code: cricketPlayers.code, name: cricketPlayers.name })
      .from(cricketRtmRights)
      .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketRtmRights.playerId))
      .where(eq(cricketRtmRights.leagueId, lid)),
    db
      .select({ release: cricketReleases, code: cricketPlayers.code, name: cricketPlayers.name })
      .from(cricketReleases)
      .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketReleases.playerId))
      .where(eq(cricketReleases.leagueId, lid))
      .orderBy(asc(cricketReleases.createdAt)),
  ]);
  const sessions = sortSessions(sessionRows);
  return {
    version: BACKUP_VERSION,
    takenAt: new Date().toISOString(),
    league: { id: lid, slug: info.league.slug, name: info.league.name },
    tournament: { id: info.tournament.id, name: info.tournament.name, dataVersion: info.tournament.dataVersion },
    settings: settingsOf(info),
    completedAt: info.config.completedAt ?? null,
    teams: teamRows,
    squads: squads.map((s) => ({
      teamId: s.teamId,
      playerCode: s.code,
      playerName: s.name,
      price: s.price,
      acquiredVia: s.acquiredVia,
      sessionId: s.sessionId,
      ...(s.rtmTeamId ? { wonVia: s.wonVia ?? "bid", rtmTeamId: s.rtmTeamId, rtmMatched: s.rtmMatched ?? false } : {}),
    })),
    releases: releases.map(({ release: r, code, name }) => ({
      sessionId: r.sessionId,
      teamId: r.teamId,
      playerCode: code,
      playerName: name,
      status: r.status,
      price: r.price,
      refund: r.refund,
      acquiredVia: r.acquiredVia,
      sourceSessionId: r.sourceSessionId,
      createdAt: r.createdAt.toISOString(),
      confirmedAt: iso(r.confirmedAt),
    })),
    carryOver: info.config.carriedOverAt ? { topUp: info.config.carryOverTopUp, carriedOverAt: info.config.carriedOverAt } : null,
    reservations,
    rtmRights: rights.map((r) => ({ teamId: r.teamId, playerCode: r.code, playerName: r.name })),
    franchises: franchises.map((f) => ({ teamId: f.teamId, teamCode: f.code, teamName: f.name, price: f.price })),
    penalties: penalties.map((p) => ({ teamId: p.teamId, createdAt: p.createdAt.toISOString(), redeemedAt: iso(p.redeemedAt), redemptionPrice: p.redemptionPrice })),
    sessions: sessions.map((s) => ({
      id: s.id,
      type: s.type,
      round: s.round,
      status: s.status,
      ringOrder: parseIds(s.ringOrder),
      currentNominatorIndex: s.currentNominatorIndex,
      bidTimerSeconds: s.bidTimerSeconds,
      nominationTimeoutSeconds: s.nominationTimeoutSeconds,
      intermissionSeconds: s.intermissionSeconds,
      scheduledAt: iso(s.scheduledAt),
      startedAt: iso(s.startedAt),
      completedAt: iso(s.completedAt),
      rtmCards: s.rtmCards,
      rtmFinalRaise: s.rtmFinalRaise,
      rtmSeconds: s.rtmSeconds,
      rtmRaiseSeconds: s.rtmRaiseSeconds,
      rtmCardUse: s.rtmCardUse,
      ...(s.round === 2
        ? { maxReleases: s.maxReleases, releaseRefundPercent: s.releaseRefundPercent, releasesCloseAt: iso(s.releasesCloseAt), releasesConfirmedAt: iso(s.releasesConfirmedAt) }
        : {}),
    })),
  };
}

function sheet(rows: Record<string, unknown>[], name: string): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), name);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/** backup.json (what restore reads) plus readable sheets. */
export async function backupZip(b: CricketBackup): Promise<ArrayBuffer> {
  const teamName = new Map(b.teams.map((t) => [t.id, t.name]));
  const auction2Ids = new Set(b.sessions.filter((s) => s.round === 2 && s.id).map((s) => s.id));
  const zip = new JSZip();
  zip.file("backup.json", JSON.stringify(b, null, 2));
  zip.file(
    "teams.xlsx",
    sheet(
      b.teams.map((t) => ({ team: t.name, purse: t.purse, spent: t.spent, refunded: t.refunded ?? 0, penalty_slots: t.penaltySlots, carried_purse: t.carriedPurse ?? "" })),
      "Teams",
    ),
  );
  zip.file(
    "squads.xlsx",
    sheet(
      b.squads.map((s) => ({
        team: teamName.get(s.teamId) ?? s.teamId,
        player: s.playerName,
        player_id: s.playerCode,
        price: s.price,
        acquired_via: s.acquiredVia ?? "auction",
        bought_in: s.acquiredVia === "retained" ? "" : s.sessionId && auction2Ids.has(s.sessionId) ? "Auction 2" : "main auction",
        right_to_match: s.wonVia === "rtm" ? "won" : s.rtmMatched ? "matched, lost to the raise" : "",
      })),
      "Squads",
    ),
  );
  // Only when there are any: a league without Auction 2 keeps the same files as before.
  if (b.releases?.length) {
    zip.file(
      "releases.xlsx",
      sheet(
        b.releases.map((r) => ({
          team: teamName.get(r.teamId) ?? r.teamId,
          player: r.playerName,
          player_id: r.playerCode,
          status: r.status,
          price: r.price,
          refund: r.refund ?? "",
          acquired_via: r.acquiredVia,
          marked: r.createdAt,
          confirmed: r.confirmedAt ?? "",
        })),
        "Releases",
      ),
    );
  }
  zip.file("franchises.xlsx", sheet(b.franchises.map((f) => ({ team: teamName.get(f.teamId) ?? f.teamId, franchise: f.teamName, team_code: f.teamCode, price: f.price })), "Franchises"));
  zip.file(
    "penalties.xlsx",
    sheet(b.penalties.map((p) => ({ team: teamName.get(p.teamId) ?? p.teamId, incurred: p.createdAt, redeemed: p.redeemedAt ?? "", price: p.redemptionPrice ?? "" })), "Penalties"),
  );
  // Only when there are any: a league without RTM keeps the same files as before.
  if (b.rtmRights?.length) {
    zip.file("rtm-rights.xlsx", sheet(b.rtmRights.map((r) => ({ team: teamName.get(r.teamId) ?? r.teamId, player: r.playerName, player_id: r.playerCode })), "RTM rights"));
  }
  zip.file("settings.xlsx", sheet(Object.entries(b.settings).map(([key, value]) => ({ setting: key, value: typeof value === "object" ? JSON.stringify(value) : value })), "Settings"));
  return zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
}

export function backupFileName(slug: string, at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `cricket-backup-${slug}-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}.zip`;
}

/** The backup.json inside an uploaded zip. Only JSON is read from the file. */
export async function backupFromZip(data: ArrayBuffer): Promise<unknown> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new CricketAdminError("That isn't a backup .zip", 400);
  }
  const file = zip.file("backup.json");
  if (!file) throw new CricketAdminError("The zip has no backup.json — is it a cricket backup?", 400);
  try {
    return JSON.parse(await file.async("string"));
  } catch {
    throw new CricketAdminError("backup.json can't be read", 400);
  }
}

// ─── Stored snapshots ─────────────────────────────────────────────────────────

export async function saveSnapshot(leagueId: string, trigger: SnapshotTrigger, userId: string | null): Promise<{ id: string; createdAt: Date }> {
  const b = await buildBackup(leagueId);
  const id = generateId();
  const createdAt = new Date();
  await db.insert(cricketBackups).values({ id, leagueId: b.league.id, trigger, createdBy: userId, payload: JSON.stringify(b), createdAt });
  return { id, createdAt };
}

export async function listSnapshots(leagueId: string) {
  const rows = await db
    .select({ id: cricketBackups.id, trigger: cricketBackups.trigger, createdAt: cricketBackups.createdAt, payload: cricketBackups.payload })
    .from(cricketBackups)
    .where(eq(cricketBackups.leagueId, leagueId))
    .orderBy(desc(cricketBackups.createdAt))
    .limit(50);
  return rows.map((r) => {
    const b = JSON.parse(r.payload) as CricketBackup;
    const retained = b.squads.filter((s) => s.acquiredVia === "retained").length;
    const released = b.releases?.filter((x) => x.status === "confirmed").length ?? 0;
    return { id: r.id, trigger: r.trigger, createdAt: r.createdAt, squads: b.squads.length, retained, franchises: b.franchises.length, rtmRights: b.rtmRights?.length ?? 0, released };
  });
}

export async function getSnapshot(leagueId: string, backupId: string): Promise<{ backup: CricketBackup; createdAt: Date } | null> {
  const [row] = await db.select().from(cricketBackups).where(and(eq(cricketBackups.id, backupId), eq(cricketBackups.leagueId, leagueId))).limit(1);
  return row ? { backup: JSON.parse(row.payload) as CricketBackup, createdAt: row.createdAt } : null;
}

// ─── Restore ──────────────────────────────────────────────────────────────────

/** What a restore would do, or why it can't. Nothing is written unless `errors` is empty. */
export interface RestoreCheck {
  errors: string[];
  counts: { teams: number; squads: number; franchises: number; penalties: number; sessions: number };
}

function shapeOk(b: unknown): b is CricketBackup {
  const x = b as CricketBackup;
  return (
    !!x &&
    (x.version === 1 || x.version === 2 || x.version === 3) &&
    Array.isArray(x.teams) &&
    Array.isArray(x.squads) &&
    Array.isArray(x.franchises) &&
    Array.isArray(x.penalties) &&
    Array.isArray(x.sessions)
  );
}

/**
 * Replace the league's auction state with a backup's. Refused (nothing written) when the backup is
 * for another league, names a team, player or franchise this league's tournament doesn't have, or
 * an auction session is running.
 */
export async function restoreBackup(leagueId: string, raw: unknown): Promise<RestoreCheck> {
  const info = await requireCricketLeague(leagueId);
  const lid = info.league.id;
  if (!shapeOk(raw)) throw new CricketAdminError("This isn't a cricket backup this version of the site can read", 400);
  const b = raw;
  const errors: string[] = [];
  if (b.league.id !== lid) errors.push(`This backup is of ${b.league.name} (${b.league.slug}), not this league`);

  const [leagueTeams, players, realTeams, running] = await Promise.all([
    db.select({ id: teams.id }).from(teams).where(eq(teams.leagueId, lid)),
    db.select({ id: cricketPlayers.id, code: cricketPlayers.code }).from(cricketPlayers).where(eq(cricketPlayers.tournamentId, info.tournament.id)),
    db.select({ id: cricketTeams.id, code: cricketTeams.code, name: cricketTeams.name }).from(cricketTeams).where(eq(cricketTeams.tournamentId, info.tournament.id)),
    db
      .select({ id: cricketAuctionSessions.id })
      .from(cricketAuctionSessions)
      .where(and(eq(cricketAuctionSessions.leagueId, lid), eq(cricketAuctionSessions.status, "active"))),
  ]);
  if (running.length) errors.push("An auction session is running — pause it first");
  const teamIds = new Set(leagueTeams.map((t) => t.id));
  const playerByCode = new Map(players.map((p) => [p.code, p.id]));
  const realByCode = new Map(realTeams.map((t) => [t.code, t]));
  for (const t of b.teams) if (!teamIds.has(t.id)) errors.push(`Team "${t.name}" isn't in this league`);
  const seenPlayers = new Set<string>();
  for (const s of b.squads) {
    if (!teamIds.has(s.teamId)) errors.push(`${s.playerName}'s team isn't in this league`);
    if (!playerByCode.has(s.playerCode)) errors.push(`No player ${s.playerName} (${s.playerCode}) in ${info.tournament.name} any more`);
    if (seenPlayers.has(s.playerCode)) errors.push(`${s.playerName} is in two squads`);
    seenPlayers.add(s.playerCode);
  }
  const seenFranchise = new Set<string>();
  const seenOwner = new Set<string>();
  for (const f of b.franchises) {
    if (!realByCode.has(f.teamCode)) errors.push(`No franchise ${f.teamName} (${f.teamCode}) in ${info.tournament.name} any more`);
    if (seenFranchise.has(f.teamCode)) errors.push(`${f.teamName} has two owners`);
    if (seenOwner.has(f.teamId)) errors.push("A team owns two franchises");
    seenFranchise.add(f.teamCode);
    seenOwner.add(f.teamId);
  }
  const reservations = b.reservations ?? [];
  for (const r of reservations) if (!teamIds.has(r.teamId)) errors.push(`A team kept for ${r.email} isn't in this league`);
  // Before v3 there were no RTM rights: restoring an older backup restores none.
  const rights = b.rtmRights ?? [];
  const seenRights = new Set<string>();
  for (const r of rights) {
    if (!teamIds.has(r.teamId)) errors.push(`${r.playerName}'s Right to Match is held by a team that isn't in this league`);
    if (!playerByCode.has(r.playerCode)) errors.push(`No player ${r.playerName} (${r.playerCode}) in ${info.tournament.name} any more`);
    if (seenRights.has(r.playerCode)) errors.push(`${r.playerName} has two Right to Match holders`);
    seenRights.add(r.playerCode);
  }
  // Before v3 there was no Auction 2: restoring an older backup releases nobody.
  const releases = b.releases ?? [];
  const auction2Ids = new Set(b.sessions.flatMap((s) => (s.round === 2 && s.id ? [s.id] : [])));
  if (b.sessions.filter((s) => s.round === 2).length > 1) errors.push("The backup has more than one Auction 2");
  const seenReleases = new Set<string>();
  for (const r of releases) {
    if (!teamIds.has(r.teamId)) errors.push(`${r.playerName}'s release is by a team that isn't in this league`);
    if (!playerByCode.has(r.playerCode)) errors.push(`No player ${r.playerName} (${r.playerCode}) in ${info.tournament.name} any more`);
    if (!auction2Ids.has(r.sessionId)) errors.push(`${r.playerName}'s release isn't for the backup's Auction 2`);
    if (seenReleases.has(r.playerCode)) errors.push(`${r.playerName} is released twice`);
    seenReleases.add(r.playerCode);
  }
  const counts = { teams: b.teams.length, squads: b.squads.length, franchises: b.franchises.length, penalties: b.penalties.length, sessions: b.sessions.length };
  if (errors.length) return { errors: [...new Set(errors)], counts };

  // Wipe the auction state (as resetAuction does) and write the backup's back, in one batch.
  const now = new Date();
  const lotIds = (await db.select({ id: cricketAuctionLots.id }).from(cricketAuctionLots).where(eq(cricketAuctionLots.leagueId, lid))).map((l) => l.id);
  const date = (s: string | null) => (s ? new Date(s) : null);
  // A backed-up session's id → its new id; and each type's main-auction session, for what a backup
  // from before sessions had ids (v1, v2) hangs off.
  const newSessionId = new Map<string, string>();
  const mainSessionOf = new Map<string, string>();
  const sessionRows = b.sessions.map((s) => {
    const id = generateId();
    if (s.id) newSessionId.set(s.id, id);
    const auction2 = definedAuction2(s);
    if (auction2.round === 1 && !mainSessionOf.has(s.type)) mainSessionOf.set(s.type, id);
    const status = s.status === "active" ? "paused" : s.status; // never restore into a live clock
    return {
      id,
      leagueId: lid,
      type: s.type,
      status,
      ringOrder: JSON.stringify(s.ringOrder.filter((t) => teamIds.has(t))),
      currentNominatorIndex: s.currentNominatorIndex,
      bidTimerSeconds: s.bidTimerSeconds,
      nominationTimeoutSeconds: s.nominationTimeoutSeconds,
      intermissionSeconds: s.intermissionSeconds,
      scheduledAt: date(s.scheduledAt),
      startedAt: date(s.startedAt),
      completedAt: date(s.completedAt),
      pausedAt: status === "paused" ? now : null,
      ...rtmSettingsOf({ ...RTM_DEFAULTS, ...definedRtm(s), ...(auction2.round === 2 ? { rtmCards: 0 } : {}) }),
      ...auction2,
    };
  });
  // The restored session a purchase was made in: by its backed-up id, else the main player auction.
  const boughtIn = (s: CricketBackup["squads"][number]) => (s.sessionId ? newSessionId.get(s.sessionId) : undefined) ?? mainSessionOf.get("player");
  // Purchases need a session to hang off; a backup always has one, but be safe. Retained players
  // came with the team, not from a sale: they need no session (and making one would mark a freshly
  // imported league's squads final).
  const bought = b.squads.filter((s) => (s.acquiredVia ?? "auction") === "auction");
  for (const type of ["player", "franchise"] as const) {
    const needed = type === "player" ? bought.some((s) => !boughtIn(s)) : b.franchises.length > 0;
    if (needed && !mainSessionOf.has(type)) {
      const id = generateId();
      mainSessionOf.set(type, id);
      sessionRows.push({
        id, leagueId: lid, type, status: "completed", ringOrder: "[]", currentNominatorIndex: 0, bidTimerSeconds: info.config.bidTimerSeconds,
        nominationTimeoutSeconds: info.config.nominationTimeoutSeconds, intermissionSeconds: 5, scheduledAt: null, startedAt: now, completedAt: now, pausedAt: null,
        ...RTM_DEFAULTS,
        round: 1, maxReleases: 0, releaseRefundPercent: 100, releasesCloseAt: null, releasesConfirmedAt: null,
      });
    }
  }
  const lots: Array<typeof cricketAuctionLots.$inferInsert> = [];
  const squadRows: Array<typeof cricketSquadPlayers.$inferInsert> = [];
  const franchiseRows: Array<typeof cricketFranchiseOwnership.$inferInsert> = [];
  for (const s of b.squads) {
    const playerId = playerByCode.get(s.playerCode)!;
    if (s.acquiredVia === "retained") {
      squadRows.push({ id: generateId(), leagueId: lid, teamId: s.teamId, playerId, price: s.price, sessionId: null, lotId: null, acquiredVia: "retained" });
      continue;
    }
    const lotId = generateId();
    const sessionId = boughtIn(s)!;
    // The RTM record keeps the cards it used counted (a holder no longer in the league drops it).
    const rtmTeamId = s.rtmTeamId && teamIds.has(s.rtmTeamId) ? s.rtmTeamId : null;
    lots.push({
      id: lotId, leagueId: lid, sessionId, lotKind: "player", playerId, name: s.playerName, nominatorTeamId: s.teamId, openingPrice: s.price, currentHighBid: s.price, currentHighBidderId: s.teamId, status: "sold", expiresAt: now,
      wonVia: rtmTeamId && s.wonVia === "rtm" ? "rtm" : "bid", rtmTeamId, rtmMatched: !!rtmTeamId && s.rtmMatched === true,
    });
    squadRows.push({ id: generateId(), leagueId: lid, teamId: s.teamId, playerId, price: s.price, sessionId, lotId });
  }
  for (const f of b.franchises) {
    const lotId = generateId();
    const sessionId = mainSessionOf.get("franchise")!;
    const real = realByCode.get(f.teamCode)!;
    lots.push({ id: lotId, leagueId: lid, sessionId, lotKind: "franchise", cricketTeamId: real.id, name: real.name, nominatorTeamId: f.teamId, openingPrice: f.price, currentHighBid: f.price, currentHighBidderId: f.teamId, status: "sold", expiresAt: now });
    franchiseRows.push({ id: generateId(), leagueId: lid, teamId: f.teamId, cricketTeamId: real.id, price: f.price, sessionId, lotId });
  }
  // Releases keep their session, price, refund and where the player came from (his old lot isn't
  // restored, so deleting Auction 2 puts him back without one).
  const releaseRows: Array<typeof cricketReleases.$inferInsert> = releases.map((r) => ({
    id: generateId(),
    leagueId: lid,
    sessionId: newSessionId.get(r.sessionId)!,
    teamId: r.teamId,
    playerId: playerByCode.get(r.playerCode)!,
    status: r.status === "confirmed" ? "confirmed" : "pending",
    price: r.price,
    refund: r.refund,
    acquiredVia: r.acquiredVia === "retained" ? "retained" : "auction",
    sourceSessionId: r.sourceSessionId ? (newSessionId.get(r.sourceSessionId) ?? null) : null,
    sourceLotId: null,
    markedBy: null,
    createdAt: new Date(r.createdAt),
    confirmedAt: date(r.confirmedAt),
  }));
  const chunk = <T,>(items: T[], size = 200) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

  await db.batch([
    db.delete(cricketSquadPlayers).where(eq(cricketSquadPlayers.leagueId, lid)),
    ...(lotIds.length ? [db.delete(cricketAuctionBidLogs).where(inArray(cricketAuctionBidLogs.lotId, lotIds))] : []),
    db.delete(cricketFranchiseOwnership).where(eq(cricketFranchiseOwnership.leagueId, lid)),
    db.delete(cricketTeamPenalties).where(eq(cricketTeamPenalties.leagueId, lid)),
    db.delete(cricketAuctionTurnEvents).where(eq(cricketAuctionTurnEvents.leagueId, lid)),
    db.delete(cricketReleases).where(eq(cricketReleases.leagueId, lid)),
    db.delete(cricketAuctionLots).where(eq(cricketAuctionLots.leagueId, lid)),
    db.delete(cricketAuctionSessions).where(eq(cricketAuctionSessions.leagueId, lid)),
    ...(sessionRows.length ? [db.insert(cricketAuctionSessions).values(sessionRows)] : []),
    ...chunk(lots).map((c) => db.insert(cricketAuctionLots).values(c)),
    ...chunk(squadRows).map((c) => db.insert(cricketSquadPlayers).values(c)),
    ...chunk(franchiseRows).map((c) => db.insert(cricketFranchiseOwnership).values(c)),
    ...chunk(releaseRows).map((c) => db.insert(cricketReleases).values(c)),
    db.delete(teamReservations).where(eq(teamReservations.leagueId, lid)),
    ...(reservations.length ? [db.insert(teamReservations).values(reservations.map((r) => ({ teamId: r.teamId, leagueId: lid, email: r.email.toLowerCase() })))] : []),
    db.delete(cricketRtmRights).where(eq(cricketRtmRights.leagueId, lid)),
    ...chunk(rights).map((c) => db.insert(cricketRtmRights).values(c.map((r) => ({ leagueId: lid, teamId: r.teamId, playerId: playerByCode.get(r.playerCode)!, createdAt: now })))),
    ...(b.penalties.length
      ? [
          db.insert(cricketTeamPenalties).values(
            b.penalties.map((p) => ({ id: generateId(), leagueId: lid, teamId: p.teamId, createdAt: new Date(p.createdAt), redeemedAt: date(p.redeemedAt), redemptionPrice: p.redemptionPrice })),
          ),
        ]
      : []),
    ...b.teams.flatMap((t) => [
      db
        .update(cricketTeamState)
        .set({ purse: t.purse, spent: t.spent, refunded: isWhole(t.refunded, 0) ? t.refunded : 0, penaltySlots: t.penaltySlots, carriedPurse: t.carriedPurse ?? null, updatedAt: now })
        .where(eq(cricketTeamState.teamId, t.id)),
      db.update(teams).set({ name: t.name }).where(eq(teams.id, t.id)),
    ]),
    db
      .update(cricketLeagueConfig)
      .set({
        completedAt: date(b.completedAt),
        carryOverTopUp: b.carryOver?.topUp ?? 0,
        carriedOverAt: date(b.carryOver?.carriedOverAt ?? null),
        stateVersion: sql`${cricketLeagueConfig.stateVersion} + 1`,
        updatedAt: now,
      })
      .where(eq(cricketLeagueConfig.leagueId, lid)),
  ]);
  return { errors: [], counts };
}
