/**
 * Carry-over for a Simple Cricket Auction league moved in mid-cycle (league admins and the
 * superadmin). See lib/sports/cricket/carry-over.ts.
 *
 * GET  — the league's carry-over: teams, purses left, top-up, retained players, released players
 *        (RTM rights), reservations, and whether it can still change (not once the auction has started).
 * POST — { mode: "validate" | "commit", teams, squads, released?, topUp, fileName?, validationHash?, confirmChanges? }
 *          validate: a dry run with every problem and a hash; commit: save it (409 stale hash,
 *          422 errors, 428 changes to saved data without confirmChanges)
 *        { action: "top-up", topUp }  change the top-up (every carried purse follows)
 *        { action: "clear" }          remove the carry-over (everyone back on the league purse)
 * 400 unless the league is Simple; 409 once an auction session has started.
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthorizedLeagueId } from "@/lib/league-auth";
import { carryOverState, clearCarryOver, runCarryOver, setCarryOverTopUp, type CarryOverInput } from "@/lib/sports/cricket/carry-over";
import { errorResponse, sessionUserId } from "@/lib/sports/cricket/http";

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const leagueId = await getAuthorizedLeagueId(request);
  if (!leagueId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    return NextResponse.json(await carryOverState(leagueId), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err, "cricket carry-over GET");
  }
}

export async function POST(request: NextRequest) {
  const leagueId = await getAuthorizedLeagueId(request);
  if (!leagueId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const body = (await request.json().catch(() => null)) as (CarryOverInput & { action?: unknown }) | null;
    if (!body || typeof body !== "object") return NextResponse.json({ error: "A JSON body is required" }, { status: 400 });
    if (body.action === "top-up") {
      await setCarryOverTopUp(leagueId, body.topUp);
      return NextResponse.json(await carryOverState(leagueId));
    }
    if (body.action === "clear") {
      await clearCarryOver(leagueId);
      return NextResponse.json(await carryOverState(leagueId));
    }
    if (body.mode !== "validate" && body.mode !== "commit") return NextResponse.json({ error: 'mode must be "validate" or "commit"' }, { status: 400 });
    const result = await runCarryOver(leagueId, body, await sessionUserId(request));
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err, "cricket carry-over POST");
  }
}
