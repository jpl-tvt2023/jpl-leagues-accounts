/**
 * The cricket room's feed lines, from the session feed (closed lots and turn events) and the open
 * lot's live bids and Right to Match moves. Pure, so the team room and the host room word things
 * the same way.
 */

import type { FeedEntry } from "@/components/auction/LiveFeed";
import type { SessionFeed } from "./feed";
import type { SnapshotLot } from "./snapshot";

interface Words {
  /** A team's display name. */
  nameOf: (teamId: string | null | undefined) => string;
  /** A team's own name — for franchise sales, whose buyer is renamed to the franchise at once. */
  ownNameOf?: (teamId: string | null | undefined) => string;
  money: (lakhs: number) => string;
}

const detailOf = (detail: unknown): Record<string, unknown> => (detail && typeof detail === "object" ? (detail as Record<string, unknown>) : {});

const RTM_TYPES = new Set(["rtm-match", "rtm-pass", "rtm-raise", "rtm-keep"]);

/**
 * An RTM move in words. `afterRaise`: it answers the final raise (a second Match, or none). With
 * `lotName` it reads on its own (the open lot's live lines); without, it sits under its lot.
 */
function rtmText(type: string, who: string, amount: string, afterRaise: boolean, lotName?: string): string {
  const on = lotName ? ` on ${lotName}` : "";
  if (type === "rtm-match") return afterRaise ? `${who} matched the final raise${on} at ${amount}` : `${who} used the Right to Match${on} at ${amount}`;
  if (type === "rtm-pass") return afterRaise ? `${who} didn't match the final raise${on}` : `${who} let ${lotName ?? "him"} go — no Right to Match`;
  if (type === "rtm-raise") return `${who} made the final raise${on} to ${amount}`;
  return `${who} made no final raise${on}`;
}

/** Each log's words, in order, knowing which RTM moves answer the final raise. */
function lotLines(logs: ReadonlyArray<{ teamId: string; amount: number; type: string; at: string }>, w: Words, lotName?: string): Array<{ text: string; type: string; at: string }> {
  let raised = false;
  const out: Array<{ text: string; type: string; at: string }> = [];
  for (const log of logs) {
    const who = w.nameOf(log.teamId);
    let text: string;
    if (RTM_TYPES.has(log.type)) {
      text = rtmText(log.type, who, w.money(log.amount), raised, lotName);
      if (log.type === "rtm-raise") raised = true;
    } else if (log.type === "nomination") {
      text = lotName ? `${who} nominated ${lotName} at ${w.money(log.amount)}` : `${who} nominated at ${w.money(log.amount)}`;
    } else if (log.type === "bid") {
      text = lotName ? `${who} bid ${w.money(log.amount)} on ${lotName}` : `${who} bid ${w.money(log.amount)}`;
    } else {
      text = log.type === "sold" ? `Sold to ${who}` : "Cancelled";
    }
    out.push({ text, type: log.type, at: log.at });
  }
  return out;
}

/**
 * Newest first: the open lot's bids and RTM moves as they come in, then each closed lot (SOLD, or
 * cancelled — opening shows its nomination, bids and RTM moves) and the turns that were missed,
 * automatic, timed out at the Right to Match, undone or moved.
 */
export function buildCricketFeed(feed: SessionFeed | null, openLot: SnapshotLot | null | undefined, w: Words): FeedEntry[] {
  const entries: FeedEntry[] = [];
  if (openLot) {
    lotLines(openLot.history, w, openLot.name).forEach((line, i) => {
      entries.push({ id: `live-${openLot.id}-${i}`, at: line.at, kind: line.type === "bid" ? "live" : "info", text: line.text });
    });
  }
  for (const lot of feed?.lots ?? []) {
    const shown = lot.logs.filter((l) => l.type === "nomination" || l.type === "bid" || RTM_TYPES.has(l.type));
    const children: FeedEntry[] = lotLines(shown, w).map((line, i) => ({ id: `${lot.id}-${i}`, at: line.at, kind: line.type === "nomination" ? "info" : "bid", text: line.text }));
    const buyer = (lot.kind === "franchise" && w.ownNameOf ? w.ownNameOf : w.nameOf)(lot.teamId);
    entries.push(
      lot.status === "sold"
        ? { id: lot.id, at: lot.at, kind: "sold", text: `SOLD: ${lot.name} → ${buyer} for ${w.money(lot.price)}${lot.viaRtm ? " (Right to Match)" : ""}`, children }
        : { id: lot.id, at: lot.at, kind: "info", text: `Nomination cancelled: ${lot.name}`, children },
    );
  }
  for (const e of feed?.events ?? []) {
    const d = detailOf(e.detail);
    const who = w.nameOf(e.teamId);
    const name = typeof d.name === "string" ? d.name : "a lot";
    const text =
      e.event === "penalised"
        ? `${who} missed their turn — penalty slot`
        : e.event === "skipped"
          ? `${who}'s turn was skipped${typeof d.reason === "string" ? ` (${d.reason})` : ""}`
          : e.event === "auto-nominated"
            ? `${who} ran out of time — ${name} nominated for them`
            : e.event === "rtm-timeout"
              ? d.phase === "raise"
                ? `${who} ran out of time for the final raise on ${name}`
                : `${who} ran out of time to use the Right to Match on ${name}`
              : e.event === "sale-undone"
                ? `Sale undone by the admin: ${name}`
                : `Sale moved by the admin: ${name} → ${who}${typeof d.price === "number" ? ` for ${w.money(d.price)}` : ""}`;
    entries.push({ id: e.id, at: e.at, kind: e.event === "penalised" ? "penalty" : "info", text });
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at));
}
