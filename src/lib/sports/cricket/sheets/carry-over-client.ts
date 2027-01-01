"use client";

/**
 * The carry-over workbook in the browser (SheetJS): reading its Teams, Squads and (optional)
 * Released sheets, and the template, prefilled from the league. As with the tournament uploads,
 * only rows go to the server.
 */

import * as XLSX from "xlsx";
import { CARRY_OVER_COLUMNS, type CarryOverSheet } from "./carry-over";
import type { RawRow } from "./types";

function rowsOf(sheet: XLSX.WorkSheet): RawRow[] {
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: true, defval: "" });
  return rows.map((r) => {
    const rowNum = (r as { __rowNum__?: number }).__rowNum__;
    return { ...r, __row: typeof rowNum === "number" ? rowNum + 1 : undefined };
  });
}

const key = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "");

/**
 * The Teams, Squads and Released sheets of a carry-over .xlsx, found by name ("Teams", "teams
 * sheet", …). `missing` names a required sheet the workbook doesn't have; Released is optional.
 */
export async function readCarryOverWorkbook(file: File): Promise<{ teams: RawRow[]; squads: RawRow[]; released: RawRow[]; missing: CarryOverSheet[] }> {
  const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", raw: true });
  const find = (want: string) => workbook.SheetNames.find((n) => key(n).startsWith(want));
  const teams = find("team");
  // Not the template's Players sheet: that one is only for reference.
  const squads = find("squad") ?? find("retain");
  const released = find("release");
  const missing: CarryOverSheet[] = [...(teams ? [] : (["Teams"] as const)), ...(squads ? [] : (["Squads"] as const))];
  return {
    teams: teams ? rowsOf(workbook.Sheets[teams]) : [],
    squads: squads && squads !== teams ? rowsOf(workbook.Sheets[squads]) : [],
    released: released && released !== teams && released !== squads ? rowsOf(workbook.Sheets[released]) : [],
    missing,
  };
}

export interface CarryOverTemplateInput {
  slug: string;
  teams: Array<{
    name: string;
    managers: Array<{ name: string }>;
    reservedFor: string | null;
    carriedPurse: number | null;
    retained: Array<{ code: string; name: string; teamCode: string; price: number }>;
    released: Array<{ code: string; name: string; teamCode: string }>;
  }>;
  players: Array<{ code: string; name: string; teamCode: string; role: string }>;
}

/** The workbook to fill in: one Teams row per league team, the Squads and Released sheets, the tournament's players and notes. */
export function downloadCarryOverTemplate(input: CarryOverTemplateInput): void {
  const wb = XLSX.utils.book_new();
  const teamHeaders = CARRY_OVER_COLUMNS.Teams.map((c) => c.header);
  const teamRows = input.teams.map((t) => [t.name, t.name, t.carriedPurse ?? "", t.reservedFor ?? "", t.managers.map((m) => m.name).join(", ")]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([teamHeaders, ...teamRows]), "Teams");

  const squadHeaders = CARRY_OVER_COLUMNS.Squads.map((c) => c.header);
  const squadRows = input.teams.flatMap((t) => t.retained.map((p) => [t.name, p.name, p.teamCode, p.price || "", p.code]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([squadHeaders, ...squadRows]), "Squads");

  const releasedHeaders = CARRY_OVER_COLUMNS.Released.map((c) => c.header);
  const releasedRows = input.teams.flatMap((t) => t.released.map((p) => [t.name, p.name, p.teamCode, p.code]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([releasedHeaders, ...releasedRows]), "Released");

  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["ipl_team", "player_name", "player_id", "role"], ...input.players.map((p) => [p.teamCode, p.name, p.code, p.role])]),
    "Players",
  );

  const notes: Array<Array<string>> = [
    ["Carry-over: bring each team's kept players and purse left from its old league"],
    [""],
    ["Teams — one row per team of this league (the rows are already there)"],
    ...CARRY_OVER_COLUMNS.Teams.map((c) => [`${c.header}${c.required ? " (required)" : ""}`, c.help]),
    [""],
    ["Squads — one row per retained player"],
    ...CARRY_OVER_COLUMNS.Squads.map((c) => [`${c.header}${c.required ? " (required)" : ""}`, c.help]),
    ["", "A retained player's price is also what he refunds if his team releases him for Auction 2 — leave it blank and he refunds ₹0"],
    [""],
    ["Released — optional: one row per player a team released last season"],
    ...CARRY_OVER_COLUMNS.Released.map((c) => [`${c.header}${c.required ? " (required)" : ""}`, c.help]),
    ["", "The team holds a Right to Match (RTM) on each in the main auction, when the admin gives RTM cards. Leave the sheet empty for no RTM"],
    [""],
    ["Players — this tournament's players, for reference (not read)"],
    ["The top-up is set on the Carry-over tab, not in this file. Uploading again replaces the previous carry-over."],
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(notes), "Notes");
  XLSX.writeFile(wb, `carry-over-${input.slug}.xlsx`);
}
