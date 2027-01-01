"use client";

import { useCallback, useEffect, useState } from "react";
import { formatLakhs } from "@/lib/format/currency";
import { formatIst } from "@/lib/sports/cricket/sheets/ist";
import type { LeagueView } from "@/lib/sports/cricket/league";
import { ROLES } from "@/lib/sports/cricket/squad-rules";
import { PlayerChips } from "./PlayerChips";
import { refundText, releaseWindowText, type ReleaseSettingsView } from "./release-view";

/** A time as the cricket pages show it. */
export const istWhen = (iso: string) => `${formatIst(new Date(iso))} IST`;

type ViewPlayer = LeagueView["players"][number];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A team's squad in role order, then by name. */
export function squadOf(view: LeagueView, teamId: string): ViewPlayer[] {
  return view.players.filter((p) => p.ownerTeamId === teamId).sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || a.name.localeCompare(b.name));
}

/**
 * A team's squad with a Release / Keep toggle on each player, as the release window allows: what
 * each cost and what releasing him would give back. Shared by the team's panel and the host room.
 */
export function ReleaseRows({
  view,
  players,
  marked,
  refundPercent,
  open,
  atLimit,
  busy,
  onToggle,
}: {
  view: LeagueView;
  players: ViewPlayer[];
  marked: Set<number>;
  refundPercent: number;
  /** The window is open: marks can change. */
  open: boolean;
  /** The team has marked as many as it may: only Keep is left. */
  atLimit: boolean;
  busy: boolean;
  onToggle: (playerId: number, mark: boolean) => void;
}) {
  const code = (teamId: number) => view.realTeams.find((t) => t.id === teamId)?.code;
  if (players.length === 0) return <p className="text-sm text-gray-400">No players in the squad.</p>;
  return (
    <ul className="divide-y divide-white/5 text-sm">
      {players.map((p) => {
        const isMarked = marked.has(p.id);
        const price = p.price ?? 0;
        const paid = p.retained ? (price ? `Retained · ${formatLakhs(price)}` : "Retained · no price recorded") : `Bought for ${formatLakhs(price)}`;
        return (
          <li key={p.id} className={`flex flex-wrap items-center justify-between gap-2 py-2 ${isMarked ? "bg-amber-400/5" : ""}`}>
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <PlayerChips role={p.role} teamCode={code(p.teamId)} overseas={p.overseas} />
              <span className="font-medium text-white">{p.name}</span>
              {isMarked && <span className="rounded border border-amber-400/40 bg-amber-400/15 px-1 text-[10px] font-bold text-amber-200">Marked for release</span>}
              <span className="w-full text-xs text-gray-400">
                {paid} · releasing him gives {refundText(price, refundPercent, formatLakhs, p.retained)}
              </span>
            </span>
            {isMarked ? (
              <button
                type="button"
                aria-label={`Keep ${p.name}`}
                disabled={busy || !open}
                onClick={() => onToggle(p.id, false)}
                className="rounded-lg border border-white/20 px-3 py-1.5 text-xs font-semibold text-gray-100 hover:bg-white/10 disabled:opacity-40"
              >
                Keep
              </button>
            ) : (
              <button
                type="button"
                aria-label={`Release ${p.name}`}
                disabled={busy || !open || atLimit}
                onClick={() => onToggle(p.id, true)}
                className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 text-xs font-semibold text-amber-100 hover:bg-amber-400/20 disabled:opacity-40"
              >
                Release
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface TeamReleases {
  auction2: null | { open: boolean; closedReason: string | null; maxReleases: number; releaseRefundPercent: number };
  releases: Array<{ playerId: number; name: string; status: "pending" | "confirmed"; price: number; refund: number; acquiredVia: "auction" | "retained" }>;
}

/**
 * Auction 2, before it starts: your squad, to mark up to N players for release (each gives back its
 * share of what you paid), and when the releases close. Once confirmed: what you released and got
 * back. The marks are yours alone until then — this reads and writes them through your team's route.
 */
export function ReleasePanel({ slug, view, myTeamId, settings, now }: { slug: string; view: LeagueView; myTeamId: string; settings: ReleaseSettingsView; now: number }) {
  const [data, setData] = useState<TeamReleases | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/cricket/auction/releases?league=${encodeURIComponent(slug)}`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (res.ok) setData(body as TeamReleases);
      else setError(body.error ?? "Couldn't load your releases");
    } catch {
      setError("Couldn't reach the server");
    }
  }, [slug]);

  // Again whenever the settings change or the releases are confirmed.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load, settings.confirmedAt, settings.maxReleases, settings.refundPercent]);

  const toggle = async (playerId: number, mark: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/cricket/auction/releases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ league: slug, playerId, mark }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setError(body.error ?? "That didn't go through");
    } catch {
      setError("Couldn't reach the server");
    } finally {
      setBusy(false);
      await load();
    }
  };

  const win = releaseWindowText(settings, now, istWhen);
  const open = win.open && (data?.auction2?.open ?? false);
  // The server may know more (the first match has begun, say) than the clock here.
  const closedReason = !win.open ? null : data?.auction2 && !data.auction2.open ? data.auction2.closedReason : null;
  const percent = settings.refundPercent;
  const max = settings.maxReleases;
  const pending = (data?.releases ?? []).filter((r) => r.status === "pending");
  const confirmed = (data?.releases ?? []).filter((r) => r.status === "confirmed");
  const marked = new Set(pending.map((r) => r.playerId));

  return (
    <section aria-label="Your releases for Auction 2" className="mb-4 rounded-2xl border border-amber-400/30 bg-amber-400/5 p-4 backdrop-blur">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold text-white">Your releases for Auction 2{settings.confirmedAt ? " — confirmed" : ""}</h2>
        <span className={`text-xs ${win.open ? "text-amber-200" : "text-gray-400"}`}>{win.text}</span>
      </div>

      {settings.confirmedAt ? (
        confirmed.length === 0 ? (
          <p className="mt-2 text-sm text-gray-300">You didn&apos;t release anyone.</p>
        ) : (
          <>
            <ul className="mt-2 divide-y divide-white/5 text-sm">
              {confirmed.map((r) => (
                <li key={r.playerId} className="flex justify-between gap-2 py-1.5">
                  <span className="text-white">{r.name}</span>
                  <span className="text-gray-300">{formatLakhs(r.refund)} back</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-gray-400">
              {formatLakhs(confirmed.reduce((s, r) => s + r.refund, 0))} came back to your purse. Released players are in the pool now — anyone can buy them,
              you included.
            </p>
          </>
        )
      ) : (
        <>
          <p className="mt-1 text-xs text-gray-400">
            {max === 0
              ? "This Auction 2 takes no releases: it's for the players nobody owns."
              : `Release up to ${plural(max, "player")} before it starts; each gives back ${percent === 100 ? "the full price you paid" : `${percent}% of what you paid`}. Released players go back into the pool — anyone can buy them in Auction 2, you included.`}
          </p>
          {max > 0 && (
            <>
              <p aria-live="polite" className="mt-2 text-sm font-semibold text-amber-100">
                {pending.length} of {max} marked
              </p>
              {closedReason && <p className="mt-1 text-xs text-gray-400">{closedReason}</p>}
              <div className="mt-2">
                <ReleaseRows
                  view={view}
                  players={squadOf(view, myTeamId)}
                  marked={marked}
                  refundPercent={percent}
                  open={open}
                  atLimit={pending.length >= max}
                  busy={busy || !data}
                  onToggle={(playerId, mark) => void toggle(playerId, mark)}
                />
              </div>
            </>
          )}
        </>
      )}
      {error && <p className="mt-2 text-xs text-red-300">{error}</p>}
    </section>
  );
}

/** Everyone's confirmed releases (public once confirmed), by team. Nothing when there are none. */
export function ReleasedPlayers({ view, nameOf, title = "Released for Auction 2" }: { view: LeagueView; nameOf: (teamId: string) => string; title?: string }) {
  const rows = view.releases ?? [];
  if (rows.length === 0) return null;
  const playerName = (id: number) => view.players.find((p) => p.id === id)?.name ?? "—";
  const teamIds = [...new Set(rows.map((r) => r.teamId))].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  return (
    <section aria-label={title} className="mb-4 rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur">
      <h2 className="mb-2 text-xs font-bold uppercase tracking-wider text-white">{title}</h2>
      <ul className="space-y-1 text-sm">
        {teamIds.map((teamId) => (
          <li key={teamId}>
            <span className="font-semibold text-white">{nameOf(teamId)}:</span>{" "}
            <span className="text-gray-300">
              {rows
                .filter((r) => r.teamId === teamId)
                .map((r) => `${playerName(r.playerId)} (${formatLakhs(r.refund)} back)`)
                .join(", ")}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
