"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatLakhs } from "@/lib/format/currency";
import { formatIst } from "@/lib/sports/cricket/sheets/ist";
import type { AuctionSnapshot } from "@/lib/sports/cricket/auction/snapshot";
import { RTM_DEFAULTS } from "@/lib/sports/cricket/auction/session-options";
import type { Auction2Info, ReleaseRow } from "@/lib/sports/cricket/auction/releases";
import { sessionLabel } from "@/components/cricket/view-helpers";
import { istWhen } from "@/components/cricket/auction/ReleasePanel";
import { releaseSettingsLine } from "@/components/cricket/auction/release-view";
import { SessionSettingsForm, type SessionSettingsValues } from "./SessionSettingsForm";

type AdminState = AuctionSnapshot & {
  short: Array<{ teamId: string; name: string; needed: number }>;
  /**
   * For new sessions: players with a Right to Match (RTM needs one), the league's timers, the most
   * releases per team (the squad size), the first match, and why Auction 2 can't be created now.
   */
  setup: { rtmRights: number; bidTimerSeconds: number; nominationTimeoutSeconds: number; squadMax: number; firstMatchAt: string | null; auction2Blocked: string | null };
  /** Auction 2's releases: every team's marks and confirmed releases (the room's snapshot never has the marks). */
  auction2: { auction2: Auction2Info | null; releases: ReleaseRow[] };
};

type AdminSession = AdminState["sessions"][number];

/** A session's settings in one line: its timers; with RTM, the cards and clocks; for Auction 2, its releases. */
function settingsLine(s: AdminSession): string {
  const timers = `Bid ${s.bidTimerSeconds}s · Nomination ${s.nominationTimeoutSeconds}s · Between lots ${s.intermissionSeconds}s`;
  if (s.releases) return `${timers} · ${releaseSettingsLine(s.releases, istWhen)}`;
  if (!s.rtm) return timers;
  const raise = s.rtm.finalRaise ? `final raise ${s.rtm.raiseSeconds}s` : "no final raise";
  return `${timers} · RTM ${s.rtm.cards} card${s.rtm.cards === 1 ? "" : "s"} each (decide ${s.rtm.seconds}s, ${raise}, a card is used ${s.rtm.cardUse === "match" ? "on a Match" : "when the team gets the player"})`;
}

function valuesOf(s: AdminSession): SessionSettingsValues {
  return {
    bidTimerSeconds: s.bidTimerSeconds,
    nominationTimeoutSeconds: s.nominationTimeoutSeconds,
    intermissionSeconds: s.intermissionSeconds,
    ...(s.rtm ? { rtmCards: s.rtm.cards, rtmFinalRaise: s.rtm.finalRaise, rtmSeconds: s.rtm.seconds, rtmRaiseSeconds: s.rtm.raiseSeconds, rtmCardUse: s.rtm.cardUse } : RTM_DEFAULTS),
    maxReleases: s.releases?.maxReleases ?? 0,
    releaseRefundPercent: s.releases?.refundPercent ?? 100,
    releasesCloseAt: s.releases?.closeAt ?? null,
  };
}

/**
 * A pending Auction 2's releases on its card: what each team has marked (or, once confirmed,
 * released), with each refund, and Close releases now. Teams mark their own in the auction room;
 * the admin can mark for any team in the host room.
 */
function Auction2Marks({
  session,
  data,
  teams,
  busy,
  onClose,
}: {
  session: AdminSession;
  data: AdminState["auction2"] | undefined;
  teams: AdminState["teams"];
  busy: boolean;
  onClose: () => void;
}) {
  const confirmed = !!session.releases?.confirmedAt;
  const rows = data?.releases ?? [];
  return (
    <div className="mt-2 rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs" aria-label="Auction 2 releases">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-amber-200">{confirmed ? "Released" : "Marked for release"}</span>
        {!confirmed && (
          <button type="button" disabled={busy || !data?.auction2?.open} className={btn} onClick={onClose}>
            Close releases now
          </button>
        )}
      </div>
      <ul className="mt-1 space-y-0.5 text-gray-300">
        {teams.map((t) => {
          const mine = rows.filter((r) => r.teamId === t.id);
          return (
            <li key={t.id}>
              <span className="text-white">{t.displayName}:</span> {mine.length ? mine.map((r) => `${r.name} (${formatLakhs(r.refund)} back)`).join(", ") : "none"}
            </li>
          );
        })}
      </ul>
      {!confirmed && data?.auction2 && !data.auction2.open && <p className="mt-1 text-gray-400">{data.auction2.closedReason}</p>}
      {!confirmed && <p className="mt-1 text-gray-500">Teams mark their own in the auction room; you can mark for a team in the host room.</p>}
    </div>
  );
}

const btn = "rounded-lg border border-white/15 px-3 py-1.5 text-sm text-gray-200 hover:bg-white/10 disabled:opacity-40";
const primary = "rounded-lg bg-green-500 px-3 py-1.5 text-sm font-semibold text-slate-900 hover:bg-green-400 disabled:opacity-40";

function shuffled<T>(items: readonly T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * A pending session's nomination order: the one the admin set, or drawn at random when Start is
 * pressed. Edited as a draft (up / down, shuffle) and saved in one go; the 3 s refresh leaves an
 * open draft alone.
 */
function NominationOrder({
  session,
  teams,
  busy,
  onSave,
}: {
  session: AdminState["sessions"][number];
  teams: AdminState["teams"];
  busy: boolean;
  onSave: (teamIds: string[] | null) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string[] | null>(null);
  const nameOf = (id: string) => teams.find((t) => t.id === id)?.displayName ?? "—";
  const byName = () => [...teams].sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { numeric: true })).map((t) => t.id);
  const move = (i: number, by: -1 | 1) =>
    setDraft((d) => {
      if (!d || i + by < 0 || i + by >= d.length) return d;
      const next = [...d];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });

  if (!draft) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
        <span>
          Nomination order:{" "}
          {session.orderPlanned ? session.ring.map((id, i) => `${i + 1}. ${nameOf(id)}`).join(" · ") : "drawn at random when you press Start."}
        </span>
        <button type="button" disabled={busy} className={btn} onClick={() => setDraft(session.orderPlanned ? [...session.ring] : byName())}>
          {session.orderPlanned ? "Change order" : "Set the order"}
        </button>
        {session.orderPlanned && (
          <button type="button" disabled={busy} className={btn} title="Go back to an order drawn at random at the start" onClick={() => void onSave(null)}>
            Clear order
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3">
      <div className="text-xs text-gray-400">Nomination order — the first team nominates first, then round in this order.</div>
      <ol aria-label="Nomination order" className="mt-2 space-y-1 text-xs">
        {draft.map((id, i) => (
          <li key={id} className="flex items-center gap-1.5 rounded-lg bg-white/5 px-2 py-1">
            <span className="w-5 text-right text-gray-500">{i + 1}</span>
            <span className="truncate text-white">{nameOf(id)}</span>
            <span className="ml-auto flex items-center gap-1 text-gray-400">
              <button type="button" aria-label={`Move ${nameOf(id)} up`} disabled={i === 0} onClick={() => move(i, -1)} className="px-1 hover:text-white disabled:opacity-30">
                ↑
              </button>
              <button type="button" aria-label={`Move ${nameOf(id)} down`} disabled={i === draft.length - 1} onClick={() => move(i, 1)} className="px-1 hover:text-white disabled:opacity-30">
                ↓
              </button>
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy} className={btn} onClick={() => setDraft(shuffled(draft))}>
          Shuffle
        </button>
        <button
          type="button"
          disabled={busy}
          className={primary}
          onClick={async () => {
            if (await onSave(draft)) setDraft(null);
          }}
        >
          Save order
        </button>
        <button type="button" disabled={busy} className={btn} onClick={() => setDraft(null)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The console's Auction tab: set up and start sessions — their timers and, in a league with
 * released players, the Right to Match (SessionSettingsForm, at creation and until the start), and
 * their nomination order — a summary of what's live, and starting over. Running the auction — the
 * live lot, turn corrections, nominating for a team, RTM decisions for a team, undoing or moving
 * sales — happens in the host room (/admin/[leagueId]/cricket/auction).
 */
export function CricketAuctionAdmin({
  leagueId,
  leagueSlug,
  franchiseEnabled,
  isSuperadmin,
  onChanged,
}: {
  leagueId: string;
  leagueSlug: string;
  franchiseEnabled: boolean;
  isSuperadmin: boolean;
  onChanged: () => void;
}) {
  const [state, setState] = useState<AdminState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [scheduleAt, setScheduleAt] = useState("");
  /** The settings form open now: for a new session (of a type, or Auction 2), or for editing a pending one. */
  const [form, setForm] = useState<{ create: "franchise" | "player" | "auction2" } | { edit: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const res = await fetch(`/api/admin/${leagueId}/cricket/auction`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (cancelled) return;
      if (res.ok) setState(body);
      else setError(body.error ?? "Couldn't load the auction");
    };
    const first = setTimeout(load, 0);
    const id = setInterval(load, 3000);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(id);
    };
  }, [leagueId, version]);

  /** Run an admin action; true if it went through. */
  const act = async (body: Record<string, unknown>, confirmText?: string): Promise<boolean> => {
    if (confirmText && !confirm(confirmText)) return false;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/${leagueId}/cricket/auction`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Completing with short squads: offer to force it.
        if (body.action === "complete" && res.status === 409 && /short of a full squad/.test(out.error ?? "")) {
          return confirm(`${out.error}\n\nComplete anyway? Squads are then final.`) ? act({ ...body, force: true }) : false;
        }
        setError(out.error ?? "That didn't work");
      }
      setVersion((v) => v + 1);
      onChanged();
      return res.ok;
    } finally {
      setBusy(false);
    }
  };

  if (!state) return <p className="text-sm text-gray-400">{error ?? "Loading…"}</p>;
  const name = (id: string | null | undefined) => state.teams.find((t) => t.id === id)?.displayName ?? "—";
  const cur = state.current;
  const hostRoom = `/admin/${leagueId}/cricket/auction`;
  const hasFranchise = state.sessions.some((s) => s.type === "franchise");
  const hasPlayer = state.sessions.some((s) => s.type === "player" && s.round === 1);
  const mainDone = state.sessions.some((s) => s.type === "player" && s.round === 1 && s.status === "completed");
  const hasAuction2 = state.sessions.some((s) => s.round === 2);
  const started = state.sessions.some((s) => s.status !== "pending");
  const label = (type: "franchise" | "player", round = 1) => sessionLabel(type, franchiseEnabled, round);
  // RTM is for the main player auction, in a league with released players (or to turn it off
  // again); Auction 2 has none.
  const rtmFields = (type: "franchise" | "player", s?: AdminSession) => type === "player" && (s?.round ?? 1) === 1 && (state.setup.rtmRights > 0 || !!s?.rtm);
  const newValues: SessionSettingsValues = {
    bidTimerSeconds: state.setup.bidTimerSeconds,
    nominationTimeoutSeconds: state.setup.nominationTimeoutSeconds,
    intermissionSeconds: 5,
    ...RTM_DEFAULTS,
    maxReleases: Math.min(2, state.setup.squadMax),
    releaseRefundPercent: 100,
    releasesCloseAt: null,
  };
  const startText = (s: AdminSession) =>
    s.round === 2 ? "Start Auction 2 now? Releases not yet confirmed are confirmed first — teams can't change them after." : `Start the ${label(s.type, s.round).toLowerCase()} now?`;

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</div>}

      <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-white">Sessions</h2>
          <span className="flex flex-wrap gap-4">
            <Link href={`/${leagueSlug}/cricket/auction`} className="text-sm text-gray-400 hover:text-white">
              Managers&apos; room →
            </Link>
            <Link href={hostRoom} className="text-sm font-semibold text-green-300 hover:underline">
              Open host room →
            </Link>
          </span>
        </div>
        {state.sessions.length === 0 && <p className="mt-2 text-sm text-gray-400">No sessions yet.</p>}
        <ul className="mt-3 space-y-3">
          {state.sessions.map((s) => (
            <li key={s.id} className="rounded-xl border border-white/10 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm text-white">
                  <span className="font-semibold">{label(s.type, s.round)}</span> · {s.status}
                  {s.scheduledAt && <span className="text-gray-400"> · {formatIst(new Date(s.scheduledAt))} IST</span>}
                </span>
                <span className="flex flex-wrap gap-2">
                  {s.status === "pending" && (
                    <>
                      <button type="button" disabled={busy} className={primary} onClick={() => act({ action: "start", sessionId: s.id }, startText(s))}>
                        Start
                      </button>
                      <button type="button" disabled={busy} className={btn} onClick={() => setForm({ edit: s.id })}>
                        Edit settings
                      </button>
                      <button type="button" disabled={busy || !scheduleAt} className={btn} onClick={() => act({ action: "schedule", sessionId: s.id, scheduledAt: new Date(scheduleAt).toISOString() })}>
                        Set time
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        className={btn}
                        onClick={() =>
                          act(
                            { action: "delete", sessionId: s.id },
                            s.round === 2 && s.releases?.confirmedAt ? "Delete Auction 2? Its released players go back to their teams and the refunds come back out of the purses." : "Delete this session?",
                          )
                        }
                      >
                        Delete
                      </button>
                    </>
                  )}
                  {s.status === "active" && (
                    <button type="button" disabled={busy} className={btn} onClick={() => act({ action: "pause", sessionId: s.id })}>
                      Pause
                    </button>
                  )}
                  {s.status === "paused" && (
                    <button type="button" disabled={busy} className={primary} onClick={() => act({ action: "resume", sessionId: s.id })}>
                      Resume
                    </button>
                  )}
                  {(s.status === "active" || s.status === "paused") && (
                    <button type="button" disabled={busy} className={btn} onClick={() => act({ action: "complete", sessionId: s.id }, `Finish the ${label(s.type, s.round).toLowerCase()}?`)}>
                      Complete
                    </button>
                  )}
                  {s.status !== "pending" && (
                    <Link href={hostRoom} className={btn}>
                      Host room →
                    </Link>
                  )}
                </span>
              </div>
              <p className="mt-1 text-xs text-gray-500">{settingsLine(s)}</p>
              {s.round === 2 && s.status === "pending" && (
                <Auction2Marks
                  session={s}
                  data={state.auction2}
                  teams={state.teams}
                  busy={busy}
                  onClose={() => void act({ action: "close-releases", sessionId: s.id }, "Close the releases now? The marked players leave their squads and the refunds go into the purses. Teams can't change their releases after this.")}
                />
              )}
              {s.status === "pending" && form && "edit" in form && form.edit === s.id && (
                <SessionSettingsForm
                  key={s.id}
                  title={`${label(s.type, s.round)} settings`}
                  initial={valuesOf(s)}
                  rtm={rtmFields(s.type, s)}
                  releases={s.round === 2 ? { squadMax: state.setup.squadMax, confirmed: !!s.releases?.confirmedAt } : undefined}
                  busy={busy}
                  submitLabel="Save settings"
                  onCancel={() => setForm(null)}
                  onSubmit={async (values) => {
                    const ok = await act({ action: "update", sessionId: s.id, ...values });
                    if (ok) setForm(null);
                    return ok;
                  }}
                />
              )}
              {s.status === "pending" && <NominationOrder session={s} teams={state.teams} busy={busy} onSave={(teamIds) => act({ action: "set-order", sessionId: s.id, teamIds })} />}
            </li>
          ))}
        </ul>
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <label className="text-xs text-gray-400">
            Start time (your local time)
            <input type="datetime-local" value={scheduleAt} onChange={(e) => setScheduleAt(e.target.value)} className="mt-1 block rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 text-sm text-white" />
          </label>
          {franchiseEnabled && !hasFranchise && (
            <button type="button" disabled={busy} className={btn} onClick={() => setForm({ create: "franchise" })}>
              + Franchise auction
            </button>
          )}
          {!hasPlayer && (
            <button type="button" disabled={busy} className={btn} onClick={() => setForm({ create: "player" })}>
              + {label("player")}
            </button>
          )}
          {mainDone && !hasAuction2 && (
            <button
              type="button"
              disabled={busy || !!state.setup.auction2Blocked}
              className={btn}
              title="One more player auction before the first match: teams may release players for a refund, then buy replacements"
              onClick={() => setForm({ create: "auction2" })}
            >
              + Auction 2
            </button>
          )}
        </div>
        {mainDone && !hasAuction2 && state.setup.auction2Blocked && <p className="mt-2 text-xs text-gray-400">Auction 2: {state.setup.auction2Blocked}.</p>}
        {form && "create" in form && (
          <SessionSettingsForm
            key={`new-${form.create}`}
            title={form.create === "auction2" ? "New Auction 2" : `New ${label(form.create).toLowerCase()}`}
            initial={newValues}
            rtm={form.create === "auction2" ? false : rtmFields(form.create)}
            releases={form.create === "auction2" ? { squadMax: state.setup.squadMax, confirmed: false } : undefined}
            busy={busy}
            submitLabel={form.create === "auction2" ? "Create Auction 2" : `Create ${label(form.create).toLowerCase()}`}
            onCancel={() => setForm(null)}
            onSubmit={async (values) => {
              const kind = form.create === "auction2" ? { type: "player", round: 2 } : { type: form.create };
              const ok = await act({ action: "create", ...kind, scheduledAt: scheduleAt ? new Date(scheduleAt).toISOString() : null, ...values });
              if (ok) setForm(null);
              return ok;
            }}
          />
        )}
      </section>

      {cur && (cur.status === "active" || cur.status === "paused") && (
        <section className="rounded-2xl border border-green-400/30 bg-white/5 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold text-white">
                Live: {label(cur.type, cur.round)} · {cur.status}
              </h2>
              <p className="mt-1 text-sm text-gray-300">
                {cur.lot
                  ? `Lot ${cur.lot.lotNumber}: ${cur.lot.name} — ${formatLakhs(cur.lot.currentHighBid)} by ${name(cur.lot.currentHighBidderId)}`
                  : cur.intermissionUntil
                    ? "Between lots."
                    : `${name(cur.nominatorTeamId)} to nominate.`}{" "}
                {cur.soldCount} sold so far.
              </p>
              {cur.type === "player" && state.short.length > 0 && (
                <p className="mt-1 text-xs text-amber-200">Still short of a full squad: {state.short.map((x) => `${x.name} (${x.needed})`).join(", ")}</p>
              )}
            </div>
            <Link href={hostRoom} className={primary}>
              Open host room →
            </Link>
          </div>
          <p className="mt-2 text-xs text-gray-400">Turn corrections, nominating for a team, and undoing or moving sales are in the host room.</p>
        </section>
      )}

      <section className="rounded-2xl border border-red-500/20 bg-red-500/5 p-5">
        <h2 className="font-semibold text-white">Start over</h2>
        <p className="mt-1 text-xs text-gray-400">
          Deletes every session, sale{franchiseEnabled ? ", franchise" : ""}, penalty and Auction 2 release and restores every purse. Retained players stay (one released in
          Auction 2 goes back to its team), and so do wishlists.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            className="rounded-lg border border-red-500/40 px-3 py-1.5 text-sm text-red-300 hover:bg-red-500/10 disabled:opacity-40"
            onClick={() => {
              const typed = prompt(`Type the league slug (${leagueSlug}) to reset the whole auction:`);
              if (typed === leagueSlug) void act({ action: "reset" });
            }}
          >
            Reset auction
          </button>
          {isSuperadmin && !started && (
            <button type="button" disabled={busy} className={btn} onClick={() => act({ action: "simulate" }, franchiseEnabled ? "Simulate both auctions instantly (rehearsals and testing)?" : "Simulate the auction instantly (rehearsals and testing)?")}>
              Simulate auction
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
