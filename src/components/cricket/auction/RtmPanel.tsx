"use client";

import { useState } from "react";
import type { RoomTheme } from "@/components/auction/theme";
import { formatLakhs } from "@/lib/format/currency";
import { jumpBids } from "@/lib/sports/cricket/auction/rules";
import type { RoomState } from "./useAuctionFeed";

export type RtmDecision = "match" | "pass" | "raise" | "keep";
/** Sends a decision: resolves to an error to show, or null when it went through. */
export type RtmDecideFn = (decision: RtmDecision, amount?: number) => Promise<string | null>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The open lot's Right to Match (RTM), in the lot card. While bidding: a line saying who holds the
 * right. Once bidding ends: the holder's Match or Let go, the highest bidder's one final raise (or
 * none), and the holder's answer to it — buttons for whoever the lot waits on, and a waiting line
 * for everyone else. The host (`asHost`) gets the buttons for whichever team it waits on.
 */
export function RtmPanel({
  theme,
  state,
  nameOf,
  decide,
  asHost = false,
}: {
  theme: RoomTheme;
  state: RoomState;
  nameOf: (teamId: string | null | undefined) => string;
  decide?: RtmDecideFn;
  asHost?: boolean;
}) {
  const cur = state.current!;
  const lot = cur.lot!;
  const rtm = lot.rtm!;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [custom, setCustom] = useState("");

  const holder = nameOf(rtm.holderTeamId);
  const bidder = nameOf(lot.currentHighBidderId);
  const price = formatLakhs(lot.currentHighBid);
  const meId = asHost ? null : state.myTeamId;
  const cards = plural(rtm.holderCardsLeft, "RTM card");

  // While bidding: who holds the right, and whether it could still be used.
  if (!rtm.phase) {
    const blocked = rtm.holderCardsLeft === 0 ? "no RTM card left" : !rtm.holderCanMatch ? "can't pay this much" : null;
    return (
      <div className="mb-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-center text-xs text-amber-100">
        {meId === rtm.holderTeamId ? (
          <>You hold his Right to Match{blocked ? ` — ${blocked}` : " — if another team wins the bidding, you can match it"}.</>
        ) : (
          <>
            RTM: {holder} holds his Right to Match{blocked ? ` (${blocked})` : ""}.
          </>
        )}
      </div>
    );
  }

  const deciderId = rtm.phase === "raise" ? lot.currentHighBidderId : rtm.holderTeamId;
  const canAct = !!decide && cur.status === "active" && (asHost || meId === deciderId);
  const forWhom = asHost ? ` for ${nameOf(deciderId)}` : "";
  const bidderMax = state.teams.find((t) => t.id === lot.currentHighBidderId)?.maxBid ?? 0;
  const finalRaise = cur.rtm?.finalRaise ?? true;
  const cardUse = cur.rtm?.cardUse ?? "win";

  const send = async (decision: RtmDecision, amount?: number) => {
    if (!decide) return;
    setBusy(true);
    setMsg(null);
    try {
      const error = await decide(decision, amount);
      if (error) setMsg(error);
      else setCustom("");
    } finally {
      setBusy(false);
    }
  };

  const story =
    rtm.phase === "offer"
      ? `${bidder} won the bidding at ${price}. ${holder} released him last season and can match it${finalRaise ? ` — then ${bidder} gets one final raise` : ""}.`
      : rtm.phase === "raise"
        ? `${holder} matched ${price}. ${bidder} gets one final raise; with none, ${holder} gets him at ${price}.`
        : `${bidder} made the final raise to ${price}. ${holder} can match it or let him go.`;
  const waiting =
    rtm.phase === "offer" ? `Waiting for ${holder}'s Right to Match decision` : rtm.phase === "raise" ? `Waiting for ${bidder}'s final raise` : `Waiting for ${holder} to match the final raise`;
  // Who pays a card for a Match, worded for the holder (or the host).
  const cardNote = asHost
    ? cardUse === "match"
      ? `Uses one of ${holder}'s ${cards}`
      : `Uses an RTM card if ${holder} gets him (${rtm.holderCardsLeft} left)`
    : cardUse === "match"
      ? `Uses one of your ${cards}`
      : `Uses an RTM card if you get him (you have ${rtm.holderCardsLeft})`;

  // The final raise: whole lakhs, from the next step up to what the bidder may bid.
  const customAmount = Number(custom);
  const customProblem = !custom
    ? null
    : !Number.isInteger(customAmount)
      ? "Whole lakhs only"
      : customAmount < rtm.raiseMin
        ? `At least ${formatLakhs(rtm.raiseMin)}`
        : customAmount > bidderMax
          ? `Up to ${formatLakhs(bidderMax)}`
          : null;

  return (
    <div role="group" aria-label="Right to Match" className="space-y-2 rounded-xl border border-amber-400/40 bg-amber-400/10 p-3">
      <div className="text-center">
        <div className="text-[10px] font-bold uppercase tracking-widest text-amber-300">Right to Match</div>
        <p className="mt-1 text-sm text-amber-50">{story}</p>
      </div>

      {cur.status === "paused" ? (
        <p className="text-center text-xs text-yellow-300">Paused — the decision waits until the auction resumes.</p>
      ) : !canAct ? (
        <p className="text-center text-xs text-gray-300">{waiting}…</p>
      ) : rtm.phase === "raise" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {jumpBids(lot.currentHighBid)
              .filter((amount) => amount <= bidderMax)
              .map((amount, i) => (
                <button
                  key={amount}
                  type="button"
                  disabled={busy}
                  onClick={() => void send("raise", amount)}
                  className={`min-w-[80px] flex-1 rounded-lg px-2 py-2.5 text-sm font-bold transition disabled:opacity-50 ${i === 0 ? theme.primaryButton : "border border-white/20 bg-white/10 text-white hover:bg-white/20"}`}
                >
                  Raise to {formatLakhs(amount)}
                </button>
              ))}
          </div>
          <div className="flex gap-2">
            <input
              type="number"
              inputMode="numeric"
              value={custom}
              min={rtm.raiseMin}
              onChange={(e) => setCustom(e.target.value)}
              placeholder={`Final raise, lakhs (≥ ${rtm.raiseMin})`}
              aria-label="Final raise in lakhs"
              className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white"
            />
            <button
              type="button"
              disabled={busy || !custom || !!customProblem}
              onClick={() => void send("raise", customAmount)}
              className="rounded-lg border border-white/15 px-4 py-2 text-sm font-semibold text-gray-200 hover:bg-white/10 disabled:opacity-40"
            >
              Raise{forWhom}
            </button>
          </div>
          {customProblem && <p className="text-xs text-amber-300">{customProblem}</p>}
          <button
            type="button"
            disabled={busy}
            onClick={() => void send("keep")}
            className="w-full rounded-lg border border-white/20 bg-white/5 py-2 text-sm font-semibold text-gray-100 hover:bg-white/10 disabled:opacity-50"
          >
            Don&apos;t raise{forWhom} — {holder} gets him at {price}
          </button>
        </div>
      ) : (
        <div className="space-y-1">
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => void send("match")} className={`flex-1 rounded-lg px-2 py-2.5 text-sm font-bold transition disabled:opacity-50 ${theme.primaryButton}`}>
              Match {price}
              {forWhom}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void send("pass")}
              className="flex-1 rounded-lg border border-white/20 bg-white/10 px-2 py-2.5 text-sm font-bold text-white hover:bg-white/20 disabled:opacity-50"
            >
              Let go{forWhom}
            </button>
          </div>
          <p className="text-center text-[11px] text-amber-200/80">
            {rtm.holderCanMatch ? cardNote : `${asHost ? holder : "You"} can't pay ${price} and still complete the squad`}
          </p>
        </div>
      )}
      {msg && <p className="text-center text-xs text-red-300">{msg}</p>}
    </div>
  );
}
