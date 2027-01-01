/**
 * GET  /api/cricket/auction/releases?league=<slug> — your team's releases for Auction 2:
 *      { auction2: { sessionId, status, maxReleases, releaseRefundPercent, releasesCloseAt,
 *        releasesConfirmedAt, open, closedReason } | null, releases: [{ playerId, name, status,
 *        price, refund, acquiredVia }] } — pending marks show the refund they would give now.
 * POST /api/cricket/auction/releases — { league, playerId, mark: boolean }: mark one of your squad
 *      players for release (or cancel it), until the releases are confirmed — at the admin's
 *      deadline, or when Auction 2 starts.
 *
 * Only your own team's marks: they're private until confirmed (the auction room's snapshot, which
 * anyone can read, never has them).
 */

import { NextRequest, NextResponse } from "next/server";
import { confirmDueReleases, releasesView, setRelease } from "@/lib/sports/cricket/auction/releases";
import { cricketTeamActor } from "@/lib/sports/cricket/auction/request";
import { errorResponse } from "@/lib/sports/cricket/http";

export async function GET(request: NextRequest) {
  try {
    const who = await cricketTeamActor(request, request.nextUrl.searchParams.get("league"));
    if ("response" in who) return who.response;
    // Best-effort: a deadline that just passed is confirmed here, or on the next read.
    await confirmDueReleases(who.leagueId).catch((err) => console.warn("cricket releases GET: confirming skipped:", err instanceof Error ? err.message : err));
    const view = await releasesView(who.leagueId, who.teamId);
    const releases = view.releases.map((r) => ({ playerId: r.playerId, name: r.name, status: r.status, price: r.price, refund: r.refund, acquiredVia: r.acquiredVia }));
    return NextResponse.json({ auction2: view.auction2, releases }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err, "cricket releases GET");
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as { league?: unknown; playerId?: unknown; mark?: unknown };
    const who = await cricketTeamActor(request, body.league);
    if ("response" in who) return who.response;
    if (typeof body.playerId !== "number" || typeof body.mark !== "boolean") {
      return NextResponse.json({ error: "Say which player (playerId) and whether to release him (mark: true or false)" }, { status: 400 });
    }
    const result = await setRelease(who.leagueId, who.teamId, body.playerId, body.mark, { userId: who.userId, actor: "team" });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err, "cricket releases POST");
  }
}
