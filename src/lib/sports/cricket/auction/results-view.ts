/**
 * What a finished cricket auction session came to, team by team, from the league view: the players
 * (or the franchise) each team bought in it and for how much, and the purse it has left. Players the
 * team has from elsewhere — retained (carry-over) or, for Auction 2, bought in the main auction —
 * are left out of the list and only counted in the note. Pure.
 */

import type { CricketRole } from "@/lib/db/schema-cricket";
import type { LeagueView } from "../league";

export interface CricketResultItem {
  id: string;
  name: string;
  price: number;
  role?: CricketRole;
  teamCode?: string;
  overseas?: boolean;
}

export interface CricketResultTeam {
  id: string;
  name: string;
  purseLeft: number;
  countLabel: string;
  note?: string;
  items: CricketResultItem[];
}

export function cricketFinalResults(
  view: Pick<LeagueView, "teams" | "players" | "realTeams">,
  session: { id: string; type: "franchise" | "player"; round?: number },
): CricketResultTeam[] {
  const code = new Map(view.realTeams.map((t) => [t.id, t.code]));
  const round = session.round ?? 1;
  // A league view cached before players carried their session has none: then every purchase is this one's.
  const inSession = (p: LeagueView["players"][number]) => (p.sessionId === undefined ? round === 1 : p.sessionId === session.id);
  return view.teams.map((team) => {
    if (session.type === "franchise") {
      const f = team.franchise;
      return {
        id: team.id,
        name: team.ownName,
        purseLeft: team.purse,
        countLabel: f ? "Franchise" : "No franchise",
        items: f ? [{ id: `f${f.id}`, name: f.name, price: f.price, teamCode: f.code }] : [],
      };
    }
    const owned = view.players.filter((p) => p.ownerTeamId === team.id);
    const retained = owned.filter((p) => p.retained).length;
    const bought = owned.filter((p) => !p.retained && inSession(p));
    const fromMain = round === 2 ? owned.filter((p) => !p.retained && !inSession(p)).length : 0;
    const items = bought.map((p) => ({ id: String(p.id), name: p.name, price: p.price ?? 0, role: p.role, teamCode: code.get(p.teamId), overseas: p.overseas }));
    return {
      id: team.id,
      name: team.name,
      purseLeft: team.purse,
      countLabel: `${items.length} player${items.length === 1 ? "" : "s"}`,
      note:
        [
          team.franchise ? `${team.ownName} · owns ${team.franchise.name}` : null,
          fromMain ? `+${fromMain} from the main auction` : null,
          retained ? `+${retained} retained` : null,
        ]
          .filter(Boolean)
          .join(" · ") || undefined,
      items,
    };
  });
}
