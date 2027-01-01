"use client";

import { useEffect, useRef, useState } from "react";
import { Sheet } from "@/components/ui/Sheet";
import { ChangesTable, IssuesTable, byLevelThenRow } from "@/components/cricket/upload/IssuesTable";
import { formatLakhs } from "@/lib/format/currency";
import { downloadCarryOverTemplate, readCarryOverWorkbook } from "@/lib/sports/cricket/sheets/carry-over-client";
import type { CarryOverResult, CarryOverState } from "@/lib/sports/cricket/carry-over";
import type { RawRow } from "@/lib/sports/cricket/sheets/types";

const BTN = "rounded-lg border border-white/15 px-4 py-2 text-sm font-semibold text-gray-200 hover:bg-white/10 disabled:opacity-50";
const PRIMARY = "rounded-lg bg-yellow-500 px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-yellow-400 disabled:opacity-50";
const INPUT = "w-40 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-white focus:border-yellow-500 focus:outline-none";

type Message = { type: "success" | "error"; text: string };

/**
 * Carry-over, for a Simple league moved in mid-cycle: bring in each team's name, its purse left, the
 * players it kept and (optionally) the ones it released last season, which give it a Right to Match
 * (a workbook: Teams + Squads + Released), set one top-up for every team, and optionally keep each
 * team for its manager's email. It can be uploaded again (the changes are listed first) or removed
 * until the auction starts.
 */
export function CricketCarryOverTab({ leagueId, leagueSlug, onMessage, onChanged }: { leagueId: string; leagueSlug: string; onMessage: (m: Message) => void; onChanged: () => void }) {
  const [state, setState] = useState<CarryOverState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [topUp, setTopUp] = useState<string>("0");
  const [busy, setBusy] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [pending, setPending] = useState<{ fileName: string; teams: RawRow[]; squads: RawRow[]; released: RawRow[]; topUp: number; result: CarryOverResult } | null>(null);
  const [dialog, setDialog] = useState<"problems" | "changes" | null>(null);
  const [problemNote, setProblemNote] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<CarryOverResult["issues"]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch(`/api/admin/${leagueId}/cricket/carry-over`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (cancelled) return;
      if (!res.ok) {
        setLoadError(body.error ?? "Couldn't load the carry-over");
        return;
      }
      setState(body);
      setTopUp(String(body.topUp ?? 0));
    })();
    return () => {
      cancelled = true;
    };
  }, [leagueId, version]);

  if (loadError) return <p className="text-sm text-red-300">{loadError}</p>;
  if (!state) return <p className="text-sm text-gray-400">Loading the carry-over…</p>;
  const locked = state.lockedReason !== null;
  const carried = state.carriedOverAt !== null;
  const topUpValue = Number(topUp);
  const topUpOk = topUp.trim() !== "" && Number.isInteger(topUpValue) && topUpValue >= 0;

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(`/api/admin/${leagueId}/cricket/carry-over`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const saved = (result: CarryOverResult) => {
    const c = result.counts;
    const players = c.released ? `, ${c.retained} retained players and ${c.released} released players (Right to Match)` : ` and ${c.retained} retained players`;
    onMessage({ type: "success", text: `Brought in ${c.teams} teams${players}${c.reserved ? `; ${c.reserved} team(s) kept for their manager's email` : ""}.` });
    setWarnings(result.issues.filter((i) => i.level === "warning"));
    setPending(null);
    setDialog(null);
    setVersion((v) => v + 1);
    onChanged();
  };

  const commit = async (confirmChanges: boolean) => {
    if (!pending) return;
    setBusy("committing");
    try {
      const { status, body } = await post({
        mode: "commit",
        teams: pending.teams,
        squads: pending.squads,
        released: pending.released,
        topUp: pending.topUp,
        fileName: pending.fileName,
        validationHash: pending.result.validationHash,
        confirmChanges,
      });
      if (status === 200) return saved(body as CarryOverResult);
      if (status === 428 && body.result) {
        setPending({ ...pending, result: body.result });
        setDialog("changes");
        return;
      }
      if (status === 422 && body.result) {
        setPending({ ...pending, result: body.result });
        setProblemNote(null);
        setDialog("problems");
        return;
      }
      onMessage({ type: "error", text: body.error ?? "Couldn't save the carry-over" });
      setDialog(null);
    } finally {
      setBusy(null);
    }
  };

  const upload = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = "";
    if (!file) return;
    if (!topUpOk) {
      onMessage({ type: "error", text: "Set the top-up first (a whole number of lakhs, 0 for none)" });
      return;
    }
    setBusy("validating");
    setWarnings([]);
    try {
      let wb: Awaited<ReturnType<typeof readCarryOverWorkbook>>;
      try {
        wb = await readCarryOverWorkbook(file);
      } catch {
        setPending(null);
        setProblemNote(`${file.name} can't be read as a spreadsheet. Use the .xlsx template.`);
        setDialog("problems");
        return;
      }
      if (wb.missing.includes("Teams")) {
        setPending(null);
        setProblemNote(`${file.name} has no Teams sheet. Start from the template: it has Teams and Squads sheets.`);
        setDialog("problems");
        return;
      }
      const { status, body } = await post({ mode: "validate", teams: wb.teams, squads: wb.squads, released: wb.released, topUp: topUpValue, fileName: file.name });
      if (status !== 200) {
        onMessage({ type: "error", text: body.error ?? "Couldn't check the file" });
        return;
      }
      const result = body as CarryOverResult;
      const next = { fileName: file.name, teams: wb.teams, squads: wb.squads, released: wb.released, topUp: topUpValue, result };
      setPending(next);
      if (!result.canCommit) {
        setProblemNote(null);
        setDialog("problems");
      } else if (result.changeCount > 0) {
        setDialog("changes");
      } else {
        // New data that passes just saves.
        setBusy("committing");
        const saveRes = await post({
          mode: "commit",
          teams: next.teams,
          squads: next.squads,
          released: next.released,
          topUp: next.topUp,
          fileName: next.fileName,
          validationHash: result.validationHash,
        });
        if (saveRes.status === 200) saved(saveRes.body as CarryOverResult);
        else onMessage({ type: "error", text: saveRes.body.error ?? "Couldn't save the carry-over" });
      }
    } finally {
      setBusy(null);
    }
  };

  const changeTopUp = async () => {
    setBusy("top-up");
    try {
      const { status, body } = await post({ action: "top-up", topUp: topUpValue });
      if (status !== 200) return onMessage({ type: "error", text: body.error ?? "Couldn't change the top-up" });
      onMessage({ type: "success", text: `Top-up set to ${formatLakhs(topUpValue)}; every carried purse updated.` });
      setVersion((v) => v + 1);
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    const typed = prompt(`Remove the carry-over? Retained players and reserved teams go, and every team is back on ${formatLakhs(state.purse)}.\n\nType the league slug (${leagueSlug}) to confirm:`);
    if (typed !== leagueSlug) return;
    setBusy("clear");
    try {
      const { status, body } = await post({ action: "clear" });
      if (status !== 200) return onMessage({ type: "error", text: body.error ?? "Couldn't remove the carry-over" });
      onMessage({ type: "success", text: "Carry-over removed." });
      setWarnings([]);
      setVersion((v) => v + 1);
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  const issues = [...(pending?.result.issues ?? [])].sort(byLevelThenRow);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-white">Carry-over</h2>
        <p className="mt-1 text-sm text-gray-400">
          For a league that is already running elsewhere and moves here mid-cycle. Bring in each team&apos;s name, the purse it has left and the players
          it kept. The auction is then for everyone nobody kept — the unsold and released players.
        </p>
      </div>

      {locked && <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">{state.lockedReason}</p>}

      {!locked && (
        <section className="rounded-2xl border border-white/10 bg-white/5 p-6">
          <h3 className="text-xl font-bold text-white">{carried ? "Upload again" : "Bring squads in"}</h3>
          <ol className="mt-2 list-inside list-decimal space-y-1 text-sm text-gray-300">
            <li>Download the template. It has a row for every team of this league{carried ? ", filled in with what is saved now" : ""}.</li>
            <li>
              Fill in <strong>Teams</strong> (name, purse left in lakhs, optionally the manager&apos;s Google email), <strong>Squads</strong> (one row
              per retained player) and, optionally, <strong>Released</strong> (the players each team released last season: it holds a Right to Match
              on them in the main auction).
            </li>
            <li>Set the top-up every team gets, then upload the file. Problems are listed; changes to what is saved are shown before anything is saved.</li>
          </ol>
          <div className="mt-4 flex flex-wrap items-end gap-3">
            <button type="button" className={BTN} onClick={() => downloadCarryOverTemplate({ slug: leagueSlug, teams: state.teams, players: state.players })}>
              Download template
            </button>
            <label className="text-sm text-gray-300">
              Top-up for every team (lakhs)
              <input type="number" min={0} step={5} value={topUp} onChange={(e) => setTopUp(e.target.value)} className={`mt-1 block ${INPUT}`} aria-label="Top-up (lakhs)" />
              <span className="mt-1 block text-xs text-gray-500">{topUpOk ? formatLakhs(topUpValue) : "A whole number of lakhs"}</span>
            </label>
            <button type="button" disabled={busy !== null || !topUpOk} className={PRIMARY} onClick={() => fileInput.current?.click()}>
              {busy === "validating" ? "Checking…" : busy === "committing" ? "Saving…" : "Upload workbook"}
            </button>
            {carried && (
              <button type="button" disabled={busy !== null || !topUpOk || topUpValue === state.topUp} className={BTN} onClick={changeTopUp}>
                Change top-up only
              </button>
            )}
            <input ref={fileInput} type="file" accept=".xlsx" aria-label="Carry-over workbook" className="hidden" onChange={(e) => upload(e.target.files?.[0])} />
          </div>
          <p className="mt-3 text-xs text-gray-500">
            A team with a manager_email is kept for that person: whoever signs in with that Google email through the invite link gets it, and nobody else
            does. Teams without one go to whoever joins first.
          </p>
        </section>
      )}

      {warnings.length > 0 && (
        <section className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4">
          <h3 className="text-sm font-semibold text-amber-200">Saved, with {warnings.length} thing(s) to check</h3>
          <IssuesTable issues={warnings} className="mt-2 max-h-72" />
        </section>
      )}

      <section className="rounded-2xl border border-white/10 bg-white/5 p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-white">
            {carried ? `Brought in on ${new Date(state.carriedOverAt!).toLocaleString("en-IN")} · top-up ${formatLakhs(state.topUp)}` : "Nothing brought in yet"}
          </h3>
          {carried && !locked && (
            <button type="button" disabled={busy !== null} onClick={clear} className="rounded-lg border border-red-500/40 px-3 py-1.5 text-sm text-red-300 hover:bg-red-500/10 disabled:opacity-40">
              Remove carry-over
            </button>
          )}
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-gray-400">
              <tr className="border-b border-white/10">
                <th className="px-3 py-2">Team</th>
                <th className="px-3 py-2">Manager</th>
                <th className="px-3 py-2 text-right">Purse left</th>
                <th className="px-3 py-2 text-right">Opening purse</th>
                <th className="px-3 py-2">Retained</th>
                <th className="px-3 py-2">Released (RTM)</th>
              </tr>
            </thead>
            <tbody>
              {state.teams.map((t) => (
                <tr key={t.id} className="border-b border-white/5 align-top">
                  <td className="px-3 py-2 font-semibold text-white">{t.name}</td>
                  <td className="px-3 py-2 text-gray-300">
                    {t.managers.length ? t.managers.map((m) => m.name).join(", ") : t.reservedFor ? <span className="text-sky-300">kept for {t.reservedFor}</span> : <span className="text-gray-500">open</span>}
                  </td>
                  <td className="px-3 py-2 text-right text-gray-300">{t.carriedPurse === null ? "—" : formatLakhs(t.carriedPurse)}</td>
                  <td className="px-3 py-2 text-right font-semibold text-white">{formatLakhs(t.openingPurse)}</td>
                  <td className="px-3 py-2 text-xs text-gray-300">
                    {t.retained.length === 0 ? (
                      <span className="text-gray-500">—</span>
                    ) : (
                      <>
                        <span className="text-gray-400">{t.retained.length} · </span>
                        {t.retained.map((p) => `${p.name} (${p.teamCode})`).join(", ")}
                      </>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-gray-300">
                    {t.released.length === 0 ? (
                      <span className="text-gray-500">—</span>
                    ) : (
                      <>
                        <span className="text-gray-400">{t.released.length} · </span>
                        {t.released.map((p) => `${p.name} (${p.teamCode})`).join(", ")}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-gray-500">
          Squads: {state.squadSize.min === state.squadSize.max ? state.squadSize.max : `${state.squadSize.min}–${state.squadSize.max}`} players, retained ones included.
        </p>
      </section>

      <Sheet
        open={dialog === "problems"}
        onClose={() => setDialog(null)}
        title={`${pending?.fileName ?? "This file"} can't be saved`}
        description={problemNote ?? (pending ? `${pending.result.errorCount} problem${pending.result.errorCount === 1 ? "" : "s"} to fix in the file, then upload it again. Nothing has been saved.` : undefined)}
        size="2xl"
        hideClose
        footer={
          <button type="button" onClick={() => setDialog(null)} className="min-h-11 w-full rounded-lg border border-white/15 px-4 py-2 text-sm text-gray-200 hover:bg-white/10">
            Close
          </button>
        }
      >
        {!problemNote && issues.length > 0 ? <IssuesTable issues={issues} className="max-h-[60dvh]" /> : <p className="text-sm text-gray-300">{problemNote}</p>}
      </Sheet>

      <Sheet
        open={dialog === "changes"}
        onClose={() => setDialog(null)}
        title="This changes what is saved"
        description={pending ? `${pending.result.changeCount} saved ${pending.result.changeCount === 1 ? "entry changes" : "entries change"}:` : undefined}
        size="2xl"
        hideClose
        footer={
          <div className="flex gap-2">
            <button type="button" disabled={busy !== null} onClick={() => setDialog(null)} className="min-h-11 flex-1 rounded-lg border border-white/15 px-4 py-2 text-sm text-gray-200 hover:bg-white/10">
              Cancel
            </button>
            <button
              type="button"
              disabled={busy !== null || !pending?.result.canCommit}
              onClick={() => commit(true)}
              className="min-h-11 flex-1 rounded-lg bg-amber-400 px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-amber-300 disabled:opacity-40"
            >
              {busy === "committing" ? "Saving…" : "Save anyway"}
            </button>
          </div>
        }
      >
        {pending && <ChangesTable changes={pending.result.changes} total={pending.result.changeCount} className="max-h-[60dvh]" />}
      </Sheet>
    </div>
  );
}
