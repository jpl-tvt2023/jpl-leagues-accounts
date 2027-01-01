"use client";

import { useEffect, useState } from "react";
import { formatLakhs } from "@/lib/format/currency";
import type { FinanceRow } from "@/lib/sports/cricket/admin";

/**
 * Finance: where each team's money went — players, its franchise and penalty redemptions — and,
 * after Auction 2, what its releases gave back. A league with no franchise auction
 * (`franchiseEnabled` false) has no Franchise column; one with no releases no Released column.
 */
export function CricketFinanceTab({ leagueId, franchiseEnabled }: { leagueId: string; franchiseEnabled: boolean }) {
  const [data, setData] = useState<{ startingPurse: number; carryOver: { topUp: number } | null; rows: FinanceRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch(`/api/admin/${leagueId}/cricket/finance`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (cancelled) return;
      if (res.ok) setData(body);
      else setError(body.error ?? "Couldn't load the finances");
    })();
    return () => {
      cancelled = true;
    };
  }, [leagueId]);

  if (error) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <p className="text-sm text-gray-400">Loading finances…</p>;
  const total = (f: FinanceRow) => f.players.spent + (f.franchise?.price ?? 0) + f.penalties.redemptionSpent;
  const carried = data.carryOver !== null;
  const anyRetained = data.rows.some((f) => f.retained.count > 0);
  const anyReleased = data.rows.some((f) => f.released.count > 0);

  return (
    <div>
      <div className="mb-6">
        <h2 className="text-2xl font-bold text-white">Finance</h2>
        <p className="mt-1 text-sm text-gray-400">
          {carried
            ? `Each team started with the purse it had left last season plus a ${formatLakhs(data.carryOver!.topUp)} top-up. Retained players came with the team and cost nothing here.`
            : `Every team started with ${formatLakhs(data.startingPurse)}.`}{" "}
          Spending is players bought{franchiseEnabled ? ", the franchise," : ""} and penalty slots redeemed.
          {anyReleased && " A player released in Auction 2 still counts as bought — that money was spent; his refund went back into the purse."}
        </p>
      </div>
      <div className="overflow-x-auto rounded-2xl border border-white/10 bg-white/5">
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-gray-400">
            <tr className="border-b border-white/10">
              <th className="px-4 py-3">Team</th>
              {carried && <th className="px-4 py-3 text-right">Opening purse</th>}
              {anyRetained && <th className="px-4 py-3 text-right">Retained</th>}
              <th className="px-4 py-3 text-right">Players bought</th>
              {franchiseEnabled && <th className="px-4 py-3">Franchise</th>}
              <th className="px-4 py-3 text-right">Penalties</th>
              <th className="px-4 py-3 text-right">Spent</th>
              {anyReleased && <th className="px-4 py-3 text-right">Released (Auction 2)</th>}
              <th className="px-4 py-3 text-right">Purse left</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((f) => {
              // Auction 2's refunds came back into the purse without undoing the spending.
              const adds = total(f) === f.spent && f.spent + f.purse - f.refunded === f.openingPurse && f.released.refund === f.refunded;
              return (
                <tr key={f.teamId} className="border-b border-white/5">
                  <td className="px-4 py-3 font-semibold text-white">{f.name}</td>
                  {carried && (
                    <td className="px-4 py-3 text-right text-gray-300">
                      {formatLakhs(f.openingPurse)}
                      {f.carriedPurse !== null && (
                        <span className="block text-xs text-gray-500">
                          {formatLakhs(f.carriedPurse)} left + {formatLakhs(data.carryOver!.topUp)}
                        </span>
                      )}
                    </td>
                  )}
                  {anyRetained && (
                    <td className="px-4 py-3 text-right text-gray-300">
                      {f.retained.count === 0 ? "—" : `${f.retained.count}${f.retained.value ? ` · ${formatLakhs(f.retained.value)}` : ""}`}
                    </td>
                  )}
                  <td className="px-4 py-3 text-right text-gray-300">
                    {f.players.count} · {formatLakhs(f.players.spent)}
                  </td>
                  {franchiseEnabled && <td className="px-4 py-3 text-gray-300">{f.franchise ? `${f.franchise.name} · ${formatLakhs(f.franchise.price)}` : "—"}</td>}
                  <td className="px-4 py-3 text-right text-gray-300">
                    {f.penalties.incurred === 0 ? (
                      "—"
                    ) : (
                      <>
                        {f.penalties.incurred} incurred · {f.penalties.redeemed} redeemed ({formatLakhs(f.penalties.redemptionSpent)})
                        {f.penalties.open > 0 && <span className="block text-xs text-amber-300">{f.penalties.open} open</span>}
                      </>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right text-gray-300">
                    {formatLakhs(f.spent)}
                    {!adds && (
                      <span
                        className="block text-xs text-amber-300"
                        title={`Players${franchiseEnabled ? " + franchise" : ""} + redemptions doesn't match the team's spending, or spent + purse left − refunds isn't the opening purse — check the auction's corrections`}
                      >
                        doesn&apos;t add up
                      </span>
                    )}
                  </td>
                  {anyReleased && (
                    <td className="px-4 py-3 text-right text-gray-300">
                      {f.released.count === 0 ? "—" : `${f.released.count} · ${formatLakhs(f.released.refund)} back`}
                    </td>
                  )}
                  <td className="px-4 py-3 text-right font-semibold text-white">{formatLakhs(f.purse)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
