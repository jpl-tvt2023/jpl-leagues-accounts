/** Lookups over the cricket league view, shared by the pages. Pure. */

import type { LeagueView, ViewPlayer, ViewTeam } from "@/lib/sports/cricket/league";

export interface ViewIndex {
  realTeam: Map<number, LeagueView["realTeams"][number]>;
  team: Map<string, ViewTeam>;
  player: Map<number, ViewPlayer>;
}

export function indexView(view: LeagueView): ViewIndex {
  return {
    realTeam: new Map(view.realTeams.map((t) => [t.id, t])),
    team: new Map(view.teams.map((t) => [t.id, t])),
    player: new Map(view.players.map((p) => [p.id, p])),
  };
}

/** "54", "12.5", "-3" — points without float noise or a trailing ".0". */
export function pts(n: number): string {
  const r = Math.round(n * 100) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0$/, "");
}

export const ROLE_STYLE: Record<string, string> = {
  WK: "bg-amber-500/20 text-amber-200",
  BAT: "bg-sky-500/20 text-sky-200",
  AR: "bg-violet-500/20 text-violet-200",
  BOWL: "bg-rose-500/20 text-rose-200",
};

/**
 * What an auction session is called. A league with no franchise auction (every Simple league) has
 * just the one main auction, so it is simply "Auction"; a Classic league names both. The one after
 * the main auction (round 2) is "Auction 2" in either.
 */
export function sessionLabel(type: "franchise" | "player", franchiseEnabled: boolean, round = 1): string {
  if (round === 2) return "Auction 2";
  if (type === "franchise") return "Franchise auction";
  return franchiseEnabled ? "Player auction" : "Auction";
}

/**
 * The room's order table title before the start: whether the admin set the order or Start draws
 * it. Undefined once the session is running or over (the table's own title).
 */
export function orderTableTitle(cur: { status: string; orderPlanned: boolean } | null): string | undefined {
  if (!cur || cur.status !== "pending") return undefined;
  return cur.orderPlanned ? "Nomination order (set by the admin)" : "Order drawn at the start";
}

/**
 * A squad's size against its rules, e.g. "4 / 4" (an exact size) or "12 / 15–18", with penalty
 * slots taken off the top. `complete` follows the auction's own squad target.
 */
export function squadSizeText(
  squadSize: number,
  rules: { minSize: number; maxSize: number },
  penaltySlots: number,
): { text: string; complete: boolean } {
  const cap = Math.max(0, rules.maxSize - penaltySlots);
  const target = Math.min(rules.minSize, cap);
  const range = target === cap ? `${cap}` : `${target}–${cap}`;
  return { text: `${squadSize} / ${range}`, complete: squadSize >= target };
}

/**
 * A squad player's price as shown: what the team paid, or — for a player retained from the old
 * league (carry-over) whose old price wasn't given — a dash. `money` formats lakhs.
 */
export function squadPriceText(p: { price: number | null; retained?: boolean }, money: (lakhs: number) => string): string {
  return p.retained && !p.price ? "—" : money(p.price ?? 0);
}
