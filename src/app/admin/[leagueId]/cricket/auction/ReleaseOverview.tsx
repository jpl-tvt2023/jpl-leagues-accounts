"use client";

import { formatLakhs } from "@/lib/format/currency";
import type { LeagueView } from "@/lib/sports/cricket/league";
import type { Auction2Info, ReleaseRow } from "@/lib/sports/cricket/auction/releases";
import { istWhen, ReleaseRows, squadOf } from "@/components/cricket/auction/ReleasePanel";
import { releaseWindowText, type ReleaseSettingsView } from "@/components/cricket/auction/release-view";

type Act = (body: Record<string, unknown>, confirmText?: string) => Promise<boolean>;

const btn = "rounded-lg border border-white/15 px-3 py-1.5 text-xs font-semibold text-gray-200 hover:bg-white/10 disabled:opacity-40";

/**
 * Auction 2's releases in the host room, before it starts: every team's squad with its marks —
 * the admin can mark or cancel for any team — and Close releases now. Once they're confirmed: what
 * each team released and got back.
 */
export function ReleaseOverview({
  view,
  teams,
  data,
  settings,
  sessionId,
  now,
  busy,
  act,
}: {
  view: LeagueView;
  teams: Array<{ id: string; name: string }>;
  /** The console's view of the releases (every team's marks); null until loaded. */
  data: { auction2: Auction2Info | null; releases: ReleaseRow[] } | null;
  settings: ReleaseSettingsView;
  sessionId: string;
  now: number;
  busy: boolean;
  act: Act;
}) {
  const win = releaseWindowText(settings, now, istWhen);
  const open = win.open && (data?.auction2?.open ?? false);
  const rows = data?.releases ?? [];
  const confirmed = !!settings.confirmedAt;
  const max = settings.maxReleases;

  return (
    <section aria-label="Auction 2 releases" className="mb-4 rounded-2xl border border-amber-400/30 bg-amber-400/5 p-4 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xs font-bold uppercase tracking-wider text-white">Releases</h2>
          <p className="text-xs text-amber-200">{win.text}</p>
          {!confirmed && data?.auction2 && !data.auction2.open && win.open && <p className="text-xs text-gray-400">{data.auction2.closedReason}</p>}
        </div>
        {!confirmed && (
          <button
            type="button"
            disabled={busy || !data?.auction2?.open}
            className={btn}
            onClick={() => void act({ action: "close-releases", sessionId }, "Close the releases now? The marked players leave their squads and the refunds go into the purses. Teams can't change their releases after this.")}
          >
            Close releases now
          </button>
        )}
      </div>
      {max === 0 ? (
        <p className="mt-2 text-sm text-gray-300">This Auction 2 takes no releases.</p>
      ) : (
        <div className="mt-3 space-y-2">
          {teams.map((team) => {
            const mine = rows.filter((r) => r.teamId === team.id);
            if (confirmed) {
              return (
                <p key={team.id} className="text-sm">
                  <span className="font-semibold text-white">{team.name}:</span>{" "}
                  <span className="text-gray-300">{mine.length ? mine.map((r) => `${r.name} (${formatLakhs(r.refund)} back)`).join(", ") : "released nobody"}</span>
                </p>
              );
            }
            const marked = new Set(mine.filter((r) => r.status === "pending").map((r) => r.playerId));
            return (
              <details key={team.id} className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                <summary className="cursor-pointer text-sm text-white">
                  <span className="font-semibold">{team.name}</span>{" "}
                  <span className="text-xs text-gray-400">
                    · {marked.size} of {max} marked{mine.length ? `: ${mine.map((r) => r.name).join(", ")}` : ""}
                  </span>
                </summary>
                <div className="mt-2">
                  <ReleaseRows
                    view={view}
                    players={squadOf(view, team.id)}
                    marked={marked}
                    refundPercent={settings.refundPercent}
                    open={open}
                    atLimit={marked.size >= max}
                    busy={busy || !data}
                    onToggle={(playerId, mark) => void act({ action: "release", teamId: team.id, playerId, mark })}
                  />
                </div>
              </details>
            );
          })}
        </div>
      )}
    </section>
  );
}
