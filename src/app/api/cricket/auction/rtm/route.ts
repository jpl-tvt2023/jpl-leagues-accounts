/**
 * POST /api/cricket/auction/rtm — { league, lotId, decision, amount? }: a Right to Match decision on
 * the open lot, when it's yours to make. The holder says "match" or "pass" (let him go) at the offer,
 * and again after a final raise; the highest bidder makes the final raise ("raise" with an amount in
 * lakhs — at least the next step, at most what it may bid) or "keep"s the price.
 */

import { NextRequest, NextResponse } from "next/server";
import { decideRtm } from "@/lib/sports/cricket/auction/engine";
import { parseRtmDecision } from "@/lib/sports/cricket/auction/rtm";
import { cricketTeamActor, runningSession } from "@/lib/sports/cricket/auction/request";
import { errorResponse } from "@/lib/sports/cricket/http";

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as { league?: unknown; lotId?: unknown; decision?: unknown; amount?: unknown };
    const who = await cricketTeamActor(request, body.league);
    if ("response" in who) return who.response;
    const decision = parseRtmDecision(body.decision, body.amount);
    if (!decision) return NextResponse.json({ error: 'decision must be "match", "pass" or "keep", or "raise" with an amount' }, { status: 400 });
    if (typeof body.lotId !== "string" || !body.lotId) return NextResponse.json({ error: "lotId is required" }, { status: 400 });
    const auctionSession = await runningSession(who.leagueId);
    if (!auctionSession) return NextResponse.json({ error: "The auction isn't live" }, { status: 400 });
    const result = await decideRtm(auctionSession.id, who.teamId, body.lotId, decision);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err, "cricket rtm");
  }
}
