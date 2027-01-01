import { ROLE_STYLE } from "@/components/cricket/view-helpers";

/** A player's role, real team and overseas mark as small chips (lot card, lists, results). */
export function PlayerChips({ role, teamCode, overseas }: { role?: string | null; teamCode?: string | null; overseas?: boolean }) {
  return (
    <>
      {role && <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${ROLE_STYLE[role] ?? "bg-white/10 text-gray-300"}`}>{role}</span>}
      {teamCode && <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-gray-300">{teamCode}</span>}
      {overseas && (
        <span title="Overseas player" className="text-[11px] text-sky-300">
          ✈
        </span>
      )}
    </>
  );
}

/** A player whose Right to Match a team holds (it released him last season). */
export function RtmChip({ holderName, mine }: { holderName: string; mine: boolean }) {
  return (
    <span
      title={`${mine ? "You hold" : `${holderName} holds`} his Right to Match: if another team wins him, ${mine ? "you" : "they"} can match the price`}
      className="whitespace-nowrap rounded border border-amber-400/40 bg-amber-400/15 px-1 py-0.5 text-[9px] font-bold text-amber-200"
    >
      {mine ? "Your RTM" : `RTM · ${holderName}`}
    </span>
  );
}
