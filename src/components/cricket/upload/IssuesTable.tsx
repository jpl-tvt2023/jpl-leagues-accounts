"use client";

import type { SheetChange, SheetIssue } from "@/lib/sports/cricket/sheets/types";

/** Errors first, then by row. */
export const byLevelThenRow = (a: SheetIssue, b: SheetIssue) => (a.level === b.level ? a.row - b.row : a.level === "error" ? -1 : 1);

/**
 * An upload's problems: (Sheet ·) Row · Column · Problem, errors in red and warnings in amber. The
 * Sheet column appears when the issues come from a workbook of several sheets (the carry-over).
 */
export function IssuesTable({ issues, className }: { issues: Array<SheetIssue & { sheet?: string }>; className: string }) {
  const withSheet = issues.some((i) => i.sheet);
  return (
    <div className={`overflow-auto rounded-lg border border-white/10 ${className}`}>
      <table className="w-full text-left text-xs">
        <thead className="sticky top-0 bg-slate-800 text-gray-400">
          <tr>
            {withSheet && <th className="px-3 py-2">Sheet</th>}
            <th className="px-3 py-2">Row</th>
            <th className="px-3 py-2">Column</th>
            <th className="px-3 py-2">Problem</th>
          </tr>
        </thead>
        <tbody>
          {issues.map((i, n) => (
            <tr key={n} className="border-t border-white/5">
              {withSheet && <td className="px-3 py-1.5 text-gray-400">{i.sheet ?? ""}</td>}
              <td className="px-3 py-1.5 text-gray-400">{i.row || "—"}</td>
              <td className="px-3 py-1.5 text-gray-400">{i.column ?? ""}</td>
              <td className={`px-3 py-1.5 ${i.level === "error" ? "text-red-300" : "text-amber-300"}`}>
                {i.message}
                {i.overridable && <span className="ml-1 text-gray-400">(can be overridden)</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What an upload changes in saved data: Row · Saved entry · Change (removals in red). */
export function ChangesTable({ changes, total, className }: { changes: SheetChange[]; total: number; className: string }) {
  return (
    <div className={`overflow-auto rounded-lg border border-white/10 ${className}`}>
      <table className="w-full text-left text-xs">
        <thead className="sticky top-0 bg-slate-800 text-gray-400">
          <tr>
            <th className="px-3 py-2">Row</th>
            <th className="px-3 py-2">Saved entry</th>
            <th className="px-3 py-2">Change</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((c, n) => (
            <tr key={n} className="border-t border-white/5">
              <td className="px-3 py-1.5 text-gray-400">{c.row || "—"}</td>
              <td className="px-3 py-1.5 text-gray-200">{c.item}</td>
              <td className={`px-3 py-1.5 ${c.change === "removed" ? "text-red-300" : "text-amber-300"}`}>{c.change}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {total > changes.length && <p className="px-3 py-2 text-xs text-gray-500">…and {total - changes.length} more.</p>}
    </div>
  );
}
