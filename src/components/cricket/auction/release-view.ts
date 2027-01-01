/**
 * Auction 2's release wording, shared by the team's release panel, the host room's overview, the
 * console and the squads page. Pure; unit-tested in tests/unit/cricket-auction-views.test.ts.
 */

import { releaseRefund } from "@/lib/sports/cricket/auction/rounds";

/** "3d 4h", "2h 5m", "4m 10s", "45s" — to the second once it's close. */
export function countdownText(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

/**
 * What releasing a player gives back: "₹2 Cr back (50% of ₹4 Cr)", "₹4 Cr back (the full price)",
 * or — a retained player whose old price wasn't recorded — "₹0 L back (no price recorded)".
 */
export function refundText(price: number, percent: number, money: (lakhs: number) => string, retained = false): string {
  if (retained && price === 0) return `${money(0)} back (no price recorded)`;
  const refund = releaseRefund(price, percent);
  return percent === 100 ? `${money(refund)} back (the full price)` : `${money(refund)} back (${percent}% of ${money(price)})`;
}

export interface ReleaseSettingsView {
  maxReleases: number;
  refundPercent: number;
  closeAt: string | null;
  confirmedAt: string | null;
}

/**
 * Where the release window stands: open until the deadline (counting down) or the start, closed
 * and about to be confirmed, or confirmed. `when` words a time.
 */
export function releaseWindowText(s: Pick<ReleaseSettingsView, "closeAt" | "confirmedAt">, now: number, when: (iso: string) => string): { text: string; open: boolean } {
  if (s.confirmedAt) return { text: `Releases confirmed ${when(s.confirmedAt)}`, open: false };
  if (!s.closeAt) return { text: "Releases close when the auction starts", open: true };
  const left = Date.parse(s.closeAt) - now;
  if (left <= 0) return { text: "Releases have closed — they're being confirmed", open: false };
  return { text: `Releases close in ${countdownText(left)} (${when(s.closeAt)})`, open: true };
}

/** Auction 2's release settings in one line: "Up to 2 releases each · the full price back · releases close at the start". */
export function releaseSettingsLine(s: ReleaseSettingsView, when: (iso: string) => string): string {
  if (s.maxReleases === 0) return "No releases — only players nobody owns";
  const count = `Up to ${s.maxReleases} release${s.maxReleases === 1 ? "" : "s"} each`;
  const back = s.refundPercent === 100 ? "the full price back" : `${s.refundPercent}% of the price back`;
  const close = s.confirmedAt ? `confirmed ${when(s.confirmedAt)}` : s.closeAt ? `close ${when(s.closeAt)}` : "close at the start";
  return `${count} · ${back} · releases ${close}`;
}
