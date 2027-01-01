/**
 * The carry-over workbook: a Simple Cricket Auction league that moves in mid-cycle brings each
 * team's name, the purse it has left and the players it kept (retained) from its old league, and
 * optionally the manager's email, so that person lands on their own team when they join. Pure: the
 * server hands in the league's teams, the tournament's players and what is saved now.
 *
 * Three sheets:
 *   Teams    — league_team (the league's current team, prefilled by the template), team (the name
 *              to use), purse_left (lakhs), manager_email (optional)
 *   Squads   — team, player_name, ipl_team (optional), price (optional, lakhs), player_id (optional)
 *   Released — optional: team, player_name, ipl_team, player_id — players each team released last
 *              season. The team holds an RTM (Right to Match) right on each in the main auction.
 *
 * Players are named the way people type them (sheets/names.ts). ipl_team is optional because
 * players change teams between seasons: without it, a name must be unique in the tournament.
 */

import type { CricketRole } from "@/lib/db/schema-cricket";
import { ROLES, ROLE_LABELS, type SquadRules } from "../squad-rules";
import { playersStillNeeded, squadStateOf } from "../auction/rules";
import { cellText, mapColumns, type ColumnSpec, type MappedSheet } from "./columns";
import { PlayerLookup, TeamLookup, editDistance, normalizeName, type NamedPlayer } from "./names";
import { REMOVED, fieldChanges, rowNumber, type RawRow, type SheetChange, type SheetIssue } from "./types";
import { isBlank, parseWhole } from "./values";

export type CarryOverSheet = "Teams" | "Squads" | "Released";

export const CARRY_OVER_COLUMNS: Record<CarryOverSheet, ColumnSpec[]> = {
  Teams: [
    {
      field: "leagueTeam",
      header: "league_team",
      aliases: ["leagueteamname", "currentteam", "currentname", "slot", "teamslot"],
      required: false,
      help: "The league's team this row is (the template fills it in). Leave it as it is",
    },
    { field: "team", header: "team", aliases: ["teamname", "name", "newname", "newteamname"], required: true, help: "The team's name in the league (up to 60 characters)" },
    {
      field: "purseLeft",
      header: "purse_left",
      aliases: ["purse", "remainingpurse", "pursebalance", "balance", "lakhsleft", "left"],
      required: true,
      help: "What the team has left to spend from last season, in lakhs (the top-up is added on the page)",
    },
    {
      field: "email",
      header: "manager_email",
      aliases: ["email", "owneremail", "manageremailid", "emailid", "gmail"],
      required: false,
      help: "Optional: the manager's Google sign-in email. They get this team when they join through the invite link",
    },
    { field: "currentManager", header: "current_manager", aliases: [], required: false, help: "For reference only (the template fills it in); ignored" },
  ],
  Squads: [
    { field: "team", header: "team", aliases: ["teamname", "leagueteam", "fantasyteam", "owner", "ownedby"], required: true, help: "The team from the Teams sheet" },
    { field: "player", header: "player_name", aliases: ["player", "playername", "name", "players"], required: true, help: "The player's name, as in the tournament" },
    {
      field: "iplTeam",
      header: "ipl_team",
      aliases: ["iplteamcode", "realteam", "teamcode", "franchise", "country", "side", "playerteam"],
      required: false,
      help: "Optional: the player's team in this tournament (code or name). Needed only when two players share a name",
    },
    { field: "price", header: "price", aliases: ["cost", "amount", "pricelakhs", "boughtfor", "soldfor", "retainprice", "retentionprice"], required: false, help: "Optional: what the player cost, in lakhs — for the record, not charged" },
    { field: "playerCode", header: "player_id", aliases: ["playercode", "id", "code"], required: false, help: "Optional: the player_id, for teammates with the same name" },
  ],
  Released: [
    { field: "team", header: "team", aliases: ["teamname", "leagueteam", "fantasyteam", "releasedby", "owner"], required: true, help: "The team from the Teams sheet that released the player" },
    { field: "player", header: "player_name", aliases: ["player", "playername", "name", "players"], required: true, help: "The player's name, as in the tournament" },
    {
      field: "iplTeam",
      header: "ipl_team",
      aliases: ["iplteamcode", "realteam", "teamcode", "franchise", "country", "side", "playerteam"],
      required: false,
      help: "Optional: the player's team in this tournament (code or name). Needed only when two players share a name",
    },
    { field: "playerCode", header: "player_id", aliases: ["playercode", "id", "code"], required: false, help: "Optional: the player_id, for teammates with the same name" },
  ],
};

/** Map rows onto `specs`; an empty sheet has no headers to read, so nothing is missing from it. */
function mapRows(specs: ColumnSpec[], raws: RawRow[]): MappedSheet {
  const mapped = mapColumns(specs, raws);
  return raws.length ? mapped : { ...mapped, missing: [] };
}

/** A team name as stored: trimmed, inner spaces collapsed. */
export function normalizeTeamName(raw: unknown): string {
  return typeof raw === "string" || typeof raw === "number" ? String(raw).trim().replace(/\s+/g, " ") : "";
}

/** Team names compare without regard to case or spaces (as team setup does). */
function nameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "");
}

const PLACEHOLDER = /^team (\d+)$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_TEAM_NAME = 60;
export const MAX_PURSE = 1_000_000;

export interface CarryOverPlayer extends NamedPlayer {
  role: CricketRole;
  overseas: boolean;
  basePrice: number;
}

export interface CarryOverContext {
  teamsSheet: RawRow[];
  squadsSheet: RawRow[];
  /** The optional Released sheet ([] when the workbook has none). */
  releasedSheet: RawRow[];
  /** Lakhs added to every team's purse left. */
  topUp: number;
  /** The league's teams, by name (placeholders "Team 1", "Team 2" … until renamed). */
  leagueTeams: Array<{ id: string; name: string; managers: Array<{ name: string; email: string }> }>;
  realTeams: Array<{ id: number; code: string; name: string }>;
  players: CarryOverPlayer[];
  rules: SquadRules;
  /** People by lower-cased email: superadmins can't play; `teamId` = their team in this league. */
  people: Map<string, { superadmin: boolean; teamId: string | null }>;
  /** What is saved now. */
  existing: {
    carried: boolean;
    topUp: number;
    retained: Array<{ teamId: string; playerId: number; price: number }>;
    carriedPurse: Map<string, number | null>;
    reservations: Map<string, string>;
    /** Squad rows bought in this league's auction: a carry-over can't go on top of those. */
    auctionRows: number;
    /** RTM rights saved now (from the last import's Released sheet). */
    rtmRights: Array<{ teamId: string; playerId: number }>;
  };
}

export interface PlannedCarryTeam {
  teamId: string;
  /** Row in the Teams sheet. */
  row: number;
  oldName: string;
  name: string;
  purseLeft: number;
  openingPurse: number;
  /** Reserve the team for this (lower-cased) email; null = no reservation. */
  email: string | null;
  players: Array<{ playerId: number; price: number; row: number }>;
  /** Released last season: this team holds the RTM right on each. Rows of the Released sheet. */
  released: Array<{ playerId: number; row: number }>;
}

export interface CarryOverPlan {
  teams: PlannedCarryTeam[];
  issues: SheetIssue[];
  changes: SheetChange[];
  counts: { teams: number; retained: number; renamed: number; reserved: number; released: number };
  preview: Array<Record<string, string | number | boolean | null>>;
  /** What the hash covers: the whole import, in a stable order. */
  canonical: unknown;
}

type Issue = SheetIssue;
const err = (sheet: CarryOverSheet | undefined, row: number, message: string, column?: string): Issue => ({ sheet, row, column, message, level: "error" });
const warn = (sheet: CarryOverSheet | undefined, row: number, message: string, column?: string): Issue => ({ sheet, row, column, message, level: "warning" });

export function planCarryOver(ctx: CarryOverContext): CarryOverPlan {
  const issues: Issue[] = [];
  const teamCols = CARRY_OVER_COLUMNS.Teams;
  const header = (sheet: CarryOverSheet, field: string) => CARRY_OVER_COLUMNS[sheet].find((c) => c.field === field)!.header;

  if (ctx.existing.auctionRows > 0) {
    issues.push(err(undefined, 0, "Players have already been bought in this league's auction — reset the auction before bringing squads in"));
  }

  // ── Teams sheet ───────────────────────────────────────────────────────────
  const teamsMapped = mapRows(teamCols, ctx.teamsSheet);
  if (ctx.teamsSheet.length === 0) issues.push(err("Teams", 0, "The Teams sheet is empty — it needs a row per team"));
  for (const m of teamsMapped.missing) issues.push(err("Teams", 0, `The Teams sheet has no "${m}" column`, m));
  if (teamsMapped.unknown.length) issues.push(warn("Teams", 0, `Columns ignored: ${teamsMapped.unknown.join(", ")}`));

  const byLeagueKey = new Map(ctx.leagueTeams.map((t) => [nameKey(t.name), t]));
  const taken = new Map<string, number>(); // league team id → Teams row
  interface TeamRow {
    row: number;
    leagueTeamId: string | null;
    name: string;
    purseLeft: number | null;
    email: string | null;
    leagueTeamText: string;
  }
  const teamRows: TeamRow[] = [];
  teamsMapped.rows.forEach(({ row: raw, values }, i) => {
    const row = rowNumber(raw, i);
    const name = normalizeTeamName(values.team);
    const leagueTeamText = normalizeTeamName(values.leagueTeam);
    const emailText = cellText(values.email).toLowerCase();
    const purseRaw = values.purseLeft;
    // A row with nothing that matters in it is a blank line, not a team.
    if (!name && !leagueTeamText && isBlank(purseRaw) && !emailText) return;
    if (!name) issues.push(err("Teams", row, "The team name is blank", header("Teams", "team")));
    else if (name.length > MAX_TEAM_NAME) issues.push(err("Teams", row, `"${name}" is longer than ${MAX_TEAM_NAME} characters`, header("Teams", "team")));
    const purse = parseWhole(purseRaw, 0);
    let purseLeft: number | null = null;
    if (purse === undefined) issues.push(err("Teams", row, "purse_left is blank — put 0 if the team has nothing left", header("Teams", "purseLeft")));
    else if (purse === null || purse > MAX_PURSE) issues.push(err("Teams", row, `purse_left must be a whole number of lakhs from 0 to ${MAX_PURSE}`, header("Teams", "purseLeft")));
    else purseLeft = purse;
    let email: string | null = null;
    if (emailText) {
      if (!EMAIL.test(emailText)) issues.push(err("Teams", row, `"${emailText}" isn't an email address`, header("Teams", "email")));
      else email = emailText;
    }
    let leagueTeamId: string | null = null;
    if (leagueTeamText) {
      const t = byLeagueKey.get(nameKey(leagueTeamText));
      if (!t) issues.push(err("Teams", row, `This league has no team called "${leagueTeamText}" — keep league_team as the template wrote it`, header("Teams", "leagueTeam")));
      else if (taken.has(t.id)) issues.push(err("Teams", row, `${t.name} is already on row ${taken.get(t.id)}`, header("Teams", "leagueTeam")));
      else {
        leagueTeamId = t.id;
        taken.set(t.id, row);
      }
    }
    teamRows.push({ row, leagueTeamId, name, purseLeft, email, leagueTeamText });
  });

  // Rows without league_team: the league team of the same name, then the next placeholder.
  for (const r of teamRows) {
    if (r.leagueTeamId || r.leagueTeamText || !r.name) continue;
    const same = byLeagueKey.get(nameKey(r.name));
    if (same && !taken.has(same.id)) {
      r.leagueTeamId = same.id;
      taken.set(same.id, r.row);
    }
  }
  const placeholders = ctx.leagueTeams
    .filter((t) => PLACEHOLDER.test(t.name) && !taken.has(t.id))
    .sort((a, b) => Number(PLACEHOLDER.exec(a.name)![1]) - Number(PLACEHOLDER.exec(b.name)![1]));
  for (const r of teamRows) {
    if (r.leagueTeamId || r.leagueTeamText || !r.name) continue;
    const next = placeholders.shift();
    if (next) {
      r.leagueTeamId = next.id;
      taken.set(next.id, r.row);
    }
  }

  const sheetTeams = teamRows.filter((r) => r.name);
  if (sheetTeams.length > ctx.leagueTeams.length) {
    issues.push(err("Teams", 0, `The league has ${ctx.leagueTeams.length} teams but the sheet lists ${sheetTeams.length} — a team can't be added once the league exists`));
  } else {
    for (const r of teamRows) {
      if (r.name && !r.leagueTeamId && !r.leagueTeamText) {
        issues.push(err("Teams", r.row, `Which of the league's teams is "${r.name}"? Fill in league_team (the template lists them)`, header("Teams", "leagueTeam")));
      }
    }
    for (const t of ctx.leagueTeams) {
      if (!taken.has(t.id)) issues.push(err("Teams", 0, `${t.name} has no row in the Teams sheet — every team needs its purse left`));
    }
  }

  const seenName = new Map<string, number>();
  const seenEmail = new Map<string, number>();
  const leagueTeamById = new Map(ctx.leagueTeams.map((t) => [t.id, t]));
  for (const r of teamRows) {
    if (r.name) {
      const k = nameKey(r.name);
      if (seenName.has(k)) issues.push(err("Teams", r.row, `Two teams are called "${r.name}" (rows ${seenName.get(k)} and ${r.row})`, header("Teams", "team")));
      else seenName.set(k, r.row);
    }
    const lt = r.leagueTeamId ? leagueTeamById.get(r.leagueTeamId) : undefined;
    if (lt && r.name && r.name !== lt.name && lt.managers.length) {
      issues.push(warn("Teams", r.row, `${lt.name} already has a manager (${lt.managers.map((m) => m.name).join(", ")}) and will be renamed to ${r.name}`, header("Teams", "team")));
    }
    if (!r.email) continue;
    if (seenEmail.has(r.email)) {
      issues.push(err("Teams", r.row, `${r.email} is on two teams (rows ${seenEmail.get(r.email)} and ${r.row})`, header("Teams", "email")));
      continue;
    }
    seenEmail.set(r.email, r.row);
    const person = ctx.people.get(r.email);
    if (person?.superadmin) {
      issues.push(err("Teams", r.row, `${r.email} is a superadmin — superadmins can't manage a team`, header("Teams", "email")));
      continue;
    }
    if (person?.teamId && person.teamId !== r.leagueTeamId) {
      const other = leagueTeamById.get(person.teamId);
      issues.push(err("Teams", r.row, `${r.email} already manages ${other?.name ?? "another team"} in this league`, header("Teams", "email")));
      continue;
    }
    if (lt && lt.managers.length) {
      const already = lt.managers.some((m) => m.email.toLowerCase() === r.email);
      if (!already) issues.push(warn("Teams", r.row, `${lt.name} already has a manager, so ${r.email} isn't kept a place`, header("Teams", "email")));
      r.email = null; // the team isn't open: nothing to reserve
    } else if (person?.teamId === r.leagueTeamId) {
      r.email = null;
    }
  }

  // ── Squads sheet ──────────────────────────────────────────────────────────
  const squadsMapped = mapRows(CARRY_OVER_COLUMNS.Squads, ctx.squadsSheet);
  for (const m of squadsMapped.missing) issues.push(err("Squads", 0, `The Squads sheet has no "${m}" column`, m));
  if (squadsMapped.unknown.length) issues.push(warn("Squads", 0, `Columns ignored: ${squadsMapped.unknown.join(", ")}`));

  // A squad row's team may be written as its new name, or the league's current name.
  const rowByTeamKey = new Map<string, TeamRow>();
  for (const r of teamRows) {
    if (!r.leagueTeamId) continue;
    if (r.name) rowByTeamKey.set(nameKey(r.name), r);
    const lt = leagueTeamById.get(r.leagueTeamId);
    if (lt && !rowByTeamKey.has(nameKey(lt.name))) rowByTeamKey.set(nameKey(lt.name), r);
  }
  const realLookup = new TeamLookup(ctx.realTeams);
  const realIdByCode = new Map(ctx.realTeams.map((t) => [t.code, t.id]));
  const realLabel = new Map(ctx.realTeams.map((t) => [t.id, t.code]));
  const lookup = new PlayerLookup(ctx.players);
  const playerById = new Map(ctx.players.map((p) => [p.id, p]));
  const sameName = new Map<string, CarryOverPlayer[]>();
  for (const p of ctx.players) {
    const k = normalizeName(p.name);
    sameName.set(k, [...(sameName.get(k) ?? []), p]);
  }
  /** A Squads or Released row's player: by player_id, by ipl_team + name, or by a name unique in the tournament. */
  const resolvePlayer = (sheet: "Squads" | "Released", row: number, values: Record<string, unknown>, playerText: string, codeText: string): CarryOverPlayer | undefined => {
    if (codeText) {
      const byCode = lookup.code(codeText);
      if (!byCode) issues.push(err(sheet, row, `No player with player_id "${codeText}" in this tournament`, header(sheet, "playerCode")));
      return byCode;
    }
    if (!playerText) {
      issues.push(err(sheet, row, "The player's name is blank", header(sheet, "player")));
      return undefined;
    }
    if (!isBlank(values.iplTeam)) {
      const code = realLookup.resolve(values.iplTeam);
      if (!code) {
        issues.push(err(sheet, row, realLookup.unknownMessage(values.iplTeam).replace("isn't in the Teams sheet", "isn't in this tournament"), header(sheet, "iplTeam")));
        return undefined;
      }
      const res = lookup.resolve(realIdByCode.get(code)!, playerText, (id) => realLabel.get(id) ?? "?");
      if ("error" in res) {
        issues.push(err(sheet, row, res.error, header(sheet, "player")));
        return undefined;
      }
      return res.player;
    }
    const hits = sameName.get(normalizeName(playerText)) ?? [];
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      issues.push(err(sheet, row, `${hits.length} players are called "${playerText}" (${hits.map((h) => realLabel.get(h.teamId)).join(", ")}) — add their ipl_team`, header(sheet, "iplTeam")));
    } else {
      issues.push(err(sheet, row, `No player called "${playerText}" in this tournament${suggest(playerText, ctx.players)}`, header(sheet, "player")));
    }
    return undefined;
  };

  const picks = new Map<string, Array<{ playerId: number; price: number; row: number }>>();
  const playerRow = new Map<number, number>();
  squadsMapped.rows.forEach(({ row: raw, values }, i) => {
    const row = rowNumber(raw, i);
    const teamText = normalizeTeamName(values.team);
    const playerText = cellText(values.player);
    const codeText = cellText(values.playerCode);
    if (!teamText && !playerText && !codeText) return; // blank line
    const teamRow = rowByTeamKey.get(nameKey(teamText));
    if (!teamText) issues.push(err("Squads", row, "The team is blank", header("Squads", "team")));
    else if (!teamRow) issues.push(err("Squads", row, `"${teamText}" isn't a team in the Teams sheet`, header("Squads", "team")));

    const player = resolvePlayer("Squads", row, values, playerText, codeText);

    const price = parseWhole(values.price, 0);
    if (price === null) issues.push(err("Squads", row, "price must be a whole number of lakhs (or blank)", header("Squads", "price")));

    if (!player || !teamRow?.leagueTeamId) return;
    if (playerRow.has(player.id)) {
      issues.push(err("Squads", row, `${player.name} is already on row ${playerRow.get(player.id)} — a player can be in one squad only`, header("Squads", "player")));
      return;
    }
    playerRow.set(player.id, row);
    const list = picks.get(teamRow.leagueTeamId) ?? [];
    list.push({ playerId: player.id, price: price ?? 0, row });
    picks.set(teamRow.leagueTeamId, list);
  });

  // ── Released sheet (optional): last season's releases → RTM rights ───────
  const releasedMapped = mapRows(CARRY_OVER_COLUMNS.Released, ctx.releasedSheet);
  for (const m of releasedMapped.missing) issues.push(err("Released", 0, `The Released sheet has no "${m}" column`, m));
  if (releasedMapped.unknown.length) issues.push(warn("Released", 0, `Columns ignored: ${releasedMapped.unknown.join(", ")}`));
  const releases = new Map<string, Array<{ playerId: number; row: number }>>();
  const releasedRow = new Map<number, { row: number; teamId: string }>();
  releasedMapped.rows.forEach(({ row: raw, values }, i) => {
    const row = rowNumber(raw, i);
    const teamText = normalizeTeamName(values.team);
    const playerText = cellText(values.player);
    const codeText = cellText(values.playerCode);
    if (!teamText && !playerText && !codeText) return; // blank line
    const teamRow = rowByTeamKey.get(nameKey(teamText));
    if (!teamText) issues.push(err("Released", row, "The team is blank", header("Released", "team")));
    else if (!teamRow) issues.push(err("Released", row, `"${teamText}" isn't a team in the Teams sheet`, header("Released", "team")));
    const player = resolvePlayer("Released", row, values, playerText, codeText);
    if (!player || !teamRow?.leagueTeamId) return;
    const retainedOn = playerRow.get(player.id);
    if (retainedOn !== undefined) {
      issues.push(err("Released", row, `${player.name} is retained (Squads row ${retainedOn}) — a retained player can't also be released`, header("Released", "player")));
      return;
    }
    const before = releasedRow.get(player.id);
    if (before) {
      // The team as the sheet names it (its new name), not the league's placeholder.
      const other = teamRows.find((r) => r.leagueTeamId === before.teamId);
      const by = before.teamId === teamRow.leagueTeamId ? "" : ` by ${other?.name || leagueTeamById.get(before.teamId)?.name || "another team"}`;
      issues.push(err("Released", row, `${player.name} is already released${by} on row ${before.row} — one team holds his Right to Match`, header("Released", "player")));
      return;
    }
    releasedRow.set(player.id, { row, teamId: teamRow.leagueTeamId });
    const list = releases.get(teamRow.leagueTeamId) ?? [];
    list.push({ playerId: player.id, row });
    releases.set(teamRow.leagueTeamId, list);
  });

  // ── Per team: squad rules, purse ─────────────────────────────────────────
  const rules = ctx.rules;
  const retainedIds = new Set(playerRow.keys());
  let cheapest = Infinity;
  for (const p of ctx.players) if (!retainedIds.has(p.id) && p.basePrice < cheapest) cheapest = p.basePrice;
  if (!Number.isFinite(cheapest)) cheapest = 0;

  const planned: PlannedCarryTeam[] = [];
  for (const r of teamRows) {
    if (!r.leagueTeamId) continue;
    const lt = leagueTeamById.get(r.leagueTeamId)!;
    const players = picks.get(r.leagueTeamId) ?? [];
    const traits = players.map((x) => playerById.get(x.playerId)!);
    const state = squadStateOf(traits);
    const label = r.name || lt.name;
    if (state.size > rules.maxSize) {
      issues.push(err("Squads", 0, `${label} has ${state.size} retained players, more than a squad of ${rules.maxSize} — raise the squad size in Settings first`));
    } else {
      for (const role of ROLES) {
        const max = rules.roleMax[role];
        if (max !== null && state.roleCounts[role] > max) issues.push(warn("Squads", 0, `${label} keeps ${state.roleCounts[role]} ${ROLE_LABELS[role].toLowerCase()}s, more than the ${max} allowed`));
      }
      if (rules.maxOverseas !== null && state.overseas > rules.maxOverseas) issues.push(warn("Squads", 0, `${label} keeps ${state.overseas} overseas players, more than the ${rules.maxOverseas} allowed`));
      if (rules.maxPerRealTeam !== null) {
        for (const [realId, n] of state.perRealTeam) {
          if (n > rules.maxPerRealTeam) issues.push(warn("Squads", 0, `${label} keeps ${n} ${realLabel.get(realId)} players, more than the ${rules.maxPerRealTeam} allowed from one team`));
        }
      }
      const roleShort = ROLES.reduce((s, role) => s + Math.max(0, rules.roleMin[role] - state.roleCounts[role]), 0);
      if (roleShort > rules.maxSize - state.size) {
        issues.push(warn("Squads", 0, `${label} can't meet the role minimums any more: it needs ${roleShort} more by role but has ${rules.maxSize - state.size} places`));
      }
      if (state.size === rules.maxSize) issues.push(warn("Squads", 0, `${label}'s squad is already full (${state.size}), so it sits out the auction`));
    }
    const opening = r.purseLeft === null ? 0 : r.purseLeft + ctx.topUp;
    const needed = playersStillNeeded(state, rules);
    if (r.purseLeft !== null && needed > 0 && opening < needed * cheapest) {
      issues.push(warn("Teams", r.row, `${label} starts with ${opening} L but needs ${needed} more player(s) at ${cheapest} L or more`, header("Teams", "purseLeft")));
    }
    planned.push({
      teamId: r.leagueTeamId,
      row: r.row,
      oldName: lt.name,
      name: r.name || lt.name,
      purseLeft: r.purseLeft ?? 0,
      openingPurse: opening,
      email: r.email,
      players: players.sort((a, b) => a.playerId - b.playerId),
      released: (releases.get(r.leagueTeamId) ?? []).sort((a, b) => a.playerId - b.playerId),
    });
  }
  planned.sort((a, b) => a.row - b.row);

  // ── What this changes in saved data ──────────────────────────────────────
  const changes: SheetChange[] = [];
  const ex = ctx.existing;
  const playerLabel = (id: number) => {
    const p = playerById.get(id);
    return p ? `${p.name} (${realLabel.get(p.teamId) ?? "?"})` : `player ${id}`;
  };
  for (const t of planned) {
    const renamedKept = t.name !== t.oldName && !PLACEHOLDER.test(t.oldName);
    const fields: Array<[string, unknown, unknown]> = [];
    if (renamedKept || (ex.carried && t.name !== t.oldName)) fields.push(["name", t.oldName, t.name]);
    if (ex.carried) {
      fields.push(["purse left", ex.carriedPurse.get(t.teamId) ?? null, t.purseLeft]);
      fields.push(["kept for", ex.reservations.get(t.teamId) ?? null, t.email]);
    }
    const text = fieldChanges(fields);
    if (text) changes.push({ row: t.row, item: t.oldName, change: text });
  }
  if (ex.carried && ex.topUp !== ctx.topUp) changes.push({ row: 0, item: "Top-up", change: fieldChanges([["top-up", ex.topUp, ctx.topUp]]) });
  const newOwner = new Map(planned.flatMap((t) => t.players.map((p) => [p.playerId, { teamId: t.teamId, price: p.price, row: p.row }] as const)));
  const teamName = new Map(planned.map((t) => [t.teamId, t.name]));
  for (const old of ex.retained) {
    const now = newOwner.get(old.playerId);
    const oldTeam = leagueTeamById.get(old.teamId)?.name ?? "?";
    if (!now) changes.push({ row: 0, item: `${playerLabel(old.playerId)} · ${oldTeam}`, change: REMOVED });
    else if (now.teamId !== old.teamId || now.price !== old.price) {
      changes.push({
        row: now.row,
        item: playerLabel(old.playerId),
        change: fieldChanges([
          ["team", oldTeam, teamName.get(now.teamId) ?? "?"],
          ["price", old.price, now.price],
        ]),
      });
    }
  }

  const newHolder = new Map(planned.flatMap((t) => t.released.map((p) => [p.playerId, { teamId: t.teamId, row: p.row }] as const)));
  for (const old of ex.rtmRights) {
    const now = newHolder.get(old.playerId);
    const oldTeam = leagueTeamById.get(old.teamId)?.name ?? "?";
    if (!now) changes.push({ row: 0, item: `RTM right: ${playerLabel(old.playerId)} · ${oldTeam}`, change: REMOVED });
    else if (now.teamId !== old.teamId) {
      changes.push({ row: now.row, item: `RTM right: ${playerLabel(old.playerId)}`, change: fieldChanges([["team", oldTeam, teamName.get(now.teamId) ?? "?"]]) });
    }
  }

  const retained = planned.reduce((s, t) => s + t.players.length, 0);
  const preview = planned.map((t) => {
    const lt = leagueTeamById.get(t.teamId)!;
    const roles = t.players.map((p) => playerById.get(p.playerId)!.role);
    return {
      league_team: t.oldName,
      team: t.name,
      manager: lt.managers.map((m) => m.name).join(", ") || (t.email ? `kept for ${t.email}` : ""),
      purse_left: t.purseLeft,
      top_up: ctx.topUp,
      opening_purse: t.openingPurse,
      retained: t.players.length,
      ...Object.fromEntries(ROLES.map((role) => [role, roles.filter((x) => x === role).length])),
      released: t.released.length,
    };
  });

  return {
    teams: planned,
    issues,
    changes,
    counts: {
      teams: planned.length,
      retained,
      renamed: planned.filter((t) => t.name !== t.oldName).length,
      reserved: planned.filter((t) => t.email).length,
      released: planned.reduce((s, t) => s + t.released.length, 0),
    },
    preview,
    canonical: {
      topUp: ctx.topUp,
      teams: [...planned]
        .sort((a, b) => a.teamId.localeCompare(b.teamId))
        .map((t) => [t.teamId, t.name, t.purseLeft, t.email, t.players.map((p) => [p.playerId, p.price]), t.released.map((p) => p.playerId)]),
    },
  };
}

/** " — did you mean X?" when one player's name is close enough to be a typo. */
function suggest(typed: string, players: NamedPlayer[]): string {
  const n = normalizeName(typed);
  let best: NamedPlayer | null = null;
  let bestD = Infinity;
  for (const p of players) {
    const d = editDistance(n, normalizeName(p.name));
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best && bestD <= Math.max(2, Math.floor(n.length / 3)) ? ` — did you mean ${best.name}?` : "";
}

