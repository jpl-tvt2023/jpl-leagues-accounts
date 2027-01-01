"use client";

import { useState } from "react";
import { INTERMISSION_SECONDS_MAX, RTM_CARDS_MAX, RTM_SECONDS_MAX, RTM_SECONDS_MIN } from "@/lib/sports/cricket/auction/session-options";

export interface SessionSettingsValues {
  bidTimerSeconds: number;
  nominationTimeoutSeconds: number;
  intermissionSeconds: number;
  rtmCards: number;
  rtmFinalRaise: boolean;
  rtmSeconds: number;
  rtmRaiseSeconds: number;
  rtmCardUse: "win" | "match";
  /** Auction 2: releases per team, the refund %, and the release deadline (ISO; null = at the start). */
  maxReleases: number;
  releaseRefundPercent: number;
  releasesCloseAt: string | null;
}

/** An ISO time as a datetime-local input's value, in the browser's time zone ("" for none). */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const input = "mt-1 block w-28 rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 text-sm text-white";
const btn = "rounded-lg border border-white/15 px-3 py-1.5 text-sm text-gray-200 hover:bg-white/10 disabled:opacity-40";
const primary = "rounded-lg bg-green-500 px-3 py-1.5 text-sm font-semibold text-slate-900 hover:bg-green-400 disabled:opacity-40";

/** A whole number from min to max, or null. */
function whole(text: string, min: number, max: number): number | null {
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * A session's settings, for a new session or one that hasn't started: its timers; in a main player
 * auction of a league with released players (carry-over), the Right to Match — cards per team, the
 * final raise, the two decision times, and when a card counts as used; and for Auction 2 its
 * releases — how many per team, the refund, the deadline. The server checks them again; this only
 * catches the obvious. Its own state, so the console's refresh leaves a draft alone.
 */
export function SessionSettingsForm({
  title,
  initial,
  rtm,
  releases,
  busy,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial: SessionSettingsValues;
  /** Show the RTM fields. */
  rtm: boolean;
  /** Auction 2: show the release fields (locked once its releases are confirmed). */
  releases?: { squadMax: number; confirmed: boolean };
  busy: boolean;
  submitLabel: string;
  /** Resolves true when it saved. */
  onSubmit: (values: Partial<SessionSettingsValues>) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [bid, setBid] = useState(String(initial.bidTimerSeconds));
  const [nomination, setNomination] = useState(String(initial.nominationTimeoutSeconds));
  const [between, setBetween] = useState(String(initial.intermissionSeconds));
  const [cards, setCards] = useState(String(initial.rtmCards));
  const [finalRaise, setFinalRaise] = useState(initial.rtmFinalRaise);
  const [rtmSeconds, setRtmSeconds] = useState(String(initial.rtmSeconds));
  const [raiseSeconds, setRaiseSeconds] = useState(String(initial.rtmRaiseSeconds));
  const [cardUse, setCardUse] = useState(initial.rtmCardUse);
  const [maxReleases, setMaxReleases] = useState(String(initial.maxReleases));
  const [refundPercent, setRefundPercent] = useState(String(initial.releaseRefundPercent));
  const [closeAt, setCloseAt] = useState(toLocalInput(initial.releasesCloseAt));
  const [problem, setProblem] = useState<string | null>(null);
  const rtmOn = rtm && (whole(cards, 1, RTM_CARDS_MAX) ?? 0) > 0;
  const releasesLocked = !!releases?.confirmed;

  const submit = async () => {
    const values: Partial<SessionSettingsValues> = {};
    // The two existing timers keep their existing (server) rule: any whole number of seconds.
    const b = whole(bid, 1, Number.MAX_SAFE_INTEGER);
    const n = whole(nomination, 1, Number.MAX_SAFE_INTEGER);
    const i = whole(between, 0, INTERMISSION_SECONDS_MAX);
    if (b === null) return setProblem("The bid timer is a whole number of seconds");
    if (n === null) return setProblem("The nomination timer is a whole number of seconds");
    if (i === null) return setProblem(`Between lots is 0–${INTERMISSION_SECONDS_MAX} seconds`);
    Object.assign(values, { bidTimerSeconds: b, nominationTimeoutSeconds: n, intermissionSeconds: i });
    if (rtm) {
      const c = whole(cards, 0, RTM_CARDS_MAX);
      const s = whole(rtmSeconds, RTM_SECONDS_MIN, RTM_SECONDS_MAX);
      const r = whole(raiseSeconds, RTM_SECONDS_MIN, RTM_SECONDS_MAX);
      if (c === null) return setProblem(`RTM cards are 0–${RTM_CARDS_MAX}`);
      if (s === null) return setProblem(`The RTM decision time is ${RTM_SECONDS_MIN}–${RTM_SECONDS_MAX} seconds`);
      if (r === null) return setProblem(`The final-raise time is ${RTM_SECONDS_MIN}–${RTM_SECONDS_MAX} seconds`);
      Object.assign(values, { rtmCards: c, rtmFinalRaise: finalRaise, rtmSeconds: s, rtmRaiseSeconds: r, rtmCardUse: cardUse });
    }
    if (releases && !releasesLocked) {
      const m = whole(maxReleases, 0, releases.squadMax);
      const p = whole(refundPercent, 0, 100);
      const at = closeAt ? new Date(closeAt) : null;
      if (m === null) return setProblem(`Releases per team are 0–${releases.squadMax} (the squad size)`);
      if (p === null) return setProblem("The refund is 0–100% of the price paid");
      if (at && Number.isNaN(at.getTime())) return setProblem("The release deadline isn't a date and time");
      Object.assign(values, { maxReleases: m, releaseRefundPercent: p, releasesCloseAt: at ? at.toISOString() : null });
    }
    setProblem(null);
    await onSubmit(values);
  };

  return (
    <form
      aria-label={title}
      className="mt-3 space-y-3 rounded-lg border border-white/10 bg-black/20 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="text-sm font-semibold text-white">{title}</div>
      <div className="flex flex-wrap gap-4">
        <label className="text-xs text-gray-400">
          Bid timer (seconds)
          <input type="number" inputMode="numeric" min={1} value={bid} onChange={(e) => setBid(e.target.value)} className={input} />
        </label>
        <label className="text-xs text-gray-400">
          Nomination timer (seconds)
          <input type="number" inputMode="numeric" min={1} value={nomination} onChange={(e) => setNomination(e.target.value)} className={input} />
        </label>
        <label className="text-xs text-gray-400">
          Between lots (seconds)
          <input type="number" inputMode="numeric" min={0} max={INTERMISSION_SECONDS_MAX} value={between} onChange={(e) => setBetween(e.target.value)} className={input} />
        </label>
      </div>

      {rtm && (
        <fieldset className="space-y-3 rounded-lg border border-amber-400/20 p-3">
          <legend className="px-1 text-xs font-semibold text-amber-200">Right to Match (RTM)</legend>
          <p className="text-xs text-gray-400">
            When bidding on a player ends, the team that released him last season may use a card to match the winning bid. The same number
            of cards for every team; 0 turns RTM off.
          </p>
          <div className="flex flex-wrap items-end gap-4">
            <label className="text-xs text-gray-400">
              RTM cards per team
              <input type="number" inputMode="numeric" min={0} max={RTM_CARDS_MAX} value={cards} onChange={(e) => setCards(e.target.value)} className={input} />
            </label>
            <label className="text-xs text-gray-400">
              RTM decision time (seconds)
              <input
                type="number"
                inputMode="numeric"
                min={RTM_SECONDS_MIN}
                max={RTM_SECONDS_MAX}
                value={rtmSeconds}
                disabled={!rtmOn}
                onChange={(e) => setRtmSeconds(e.target.value)}
                className={`${input} disabled:opacity-40`}
              />
            </label>
            <label className="text-xs text-gray-400">
              Final-raise time (seconds)
              <input
                type="number"
                inputMode="numeric"
                min={RTM_SECONDS_MIN}
                max={RTM_SECONDS_MAX}
                value={raiseSeconds}
                disabled={!rtmOn || !finalRaise}
                onChange={(e) => setRaiseSeconds(e.target.value)}
                className={`${input} disabled:opacity-40`}
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-gray-300">
            <input type="checkbox" checked={finalRaise} disabled={!rtmOn} onChange={(e) => setFinalRaise(e.target.checked)} />
            Final raise (IPL 2025): after a Match, the highest bidder gets one raise, and the team may match again
          </label>
          <label className="block text-xs text-gray-400">
            A card is used
            <select value={cardUse} disabled={!rtmOn} onChange={(e) => setCardUse(e.target.value === "match" ? "match" : "win")} className="mt-1 block rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 text-sm text-white disabled:opacity-40">
              <option value="win">When the team gets the player</option>
              <option value="match">As soon as it says Match</option>
            </select>
          </label>
        </fieldset>
      )}

      {releases && (
        <fieldset className="space-y-3 rounded-lg border border-amber-400/20 p-3" disabled={releasesLocked}>
          <legend className="px-1 text-xs font-semibold text-amber-200">Releases (Auction 2)</legend>
          <p className="text-xs text-gray-400">
            {releasesLocked
              ? "The releases are confirmed — these can't change now."
              : "Before Auction 2 starts, each team may release up to this many of its players, for this share of what it paid. Released players go back into the pool. Without a deadline, releases close when you press Start."}
          </p>
          <div className="flex flex-wrap items-end gap-4">
            <label className="text-xs text-gray-400">
              Releases per team
              <input type="number" inputMode="numeric" min={0} max={releases.squadMax} value={maxReleases} onChange={(e) => setMaxReleases(e.target.value)} className={`${input} disabled:opacity-40`} />
            </label>
            <label className="text-xs text-gray-400">
              Refund (% of the price paid)
              <input type="number" inputMode="numeric" min={0} max={100} value={refundPercent} onChange={(e) => setRefundPercent(e.target.value)} className={`${input} disabled:opacity-40`} />
            </label>
            <label className="text-xs text-gray-400">
              Release deadline (your local time, optional)
              <input
                type="datetime-local"
                value={closeAt}
                onChange={(e) => setCloseAt(e.target.value)}
                className="mt-1 block rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 text-sm text-white disabled:opacity-40"
              />
            </label>
          </div>
        </fieldset>
      )}

      {problem && <p className="text-xs text-red-300">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primary}>
          {submitLabel}
        </button>
        <button type="button" disabled={busy} className={btn} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
