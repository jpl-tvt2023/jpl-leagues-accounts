/**
 * Carry-over: a Simple league moved in mid-cycle brings its teams, purses left and retained players
 * (a Teams + Squads workbook), keeps teams for their managers' emails, and then runs one ordinary
 * auction, in the order the admin set, over everyone nobody kept. Through the real admin API, the
 * invite join, and once through the console tabs in the browser.
 *
 * Run with: npm run test:e2e -- tests/league-types/cricket-carry-over.spec.ts
 */

import { test, expect, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";
import * as XLSX from "xlsx";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  apiSignInSuperadmin,
  apiSignInUser,
  commitCarryOver,
  createCricketAuctionLeague,
  postCarryOver,
  seedMiniTournament,
  testDb,
  uiSignInSuperadmin,
  uniqueSlug,
  waitForCricketAuction,
  type CricketLeagueRef,
} from "../harness";
import { cricketLeagueConfig, cricketPlayers, cricketRtmRights, cricketSquadPlayers, cricketTeamState } from "../../src/lib/db/schema-cricket";
import { teamMembers, teamReservations, teams, users } from "../../src/lib/db/schema";

type Row = Record<string, string | number>;
type Playwright = PlaywrightWorkerArgs["playwright"];
const run = Date.now().toString(36).slice(-5);
const email = (who: string) => `${who}-${run}@carry.test`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TEAMS: Row[] = [
  { league_team: "Team 1", team: "Alpha XI", purse_left: 300, manager_email: email("alice") },
  { league_team: "Team 2", team: "Bravo XI", purse_left: 250, manager_email: email("bob") },
  { league_team: "Team 3", team: "Charlie XI", purse_left: 400 },
  { league_team: "Team 4", team: "Delta XI", purse_left: 100 },
];
const SQUADS: Row[] = [
  { team: "Alpha XI", player_name: "MI Player 1", price: 300 },
  { team: "Alpha XI", player_name: "CSK Player 2", ipl_team: "CSK" },
  { team: "Bravo XI", player_name: "RCB Player 4", price: 150 },
  { team: "Delta XI", player_name: "KKR Player 5" },
];

async function teamsOf(leagueId: string) {
  // By name: the placeholder teams share a creation second, so creation order isn't stable.
  return testDb().select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.leagueId, leagueId)).orderBy(asc(teams.name));
}

async function retainedOf(leagueId: string) {
  return testDb()
    .select({ teamId: cricketSquadPlayers.teamId, code: cricketPlayers.code, price: cricketSquadPlayers.price, via: cricketSquadPlayers.acquiredVia, lotId: cricketSquadPlayers.lotId })
    .from(cricketSquadPlayers)
    .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketSquadPlayers.playerId))
    .where(and(eq(cricketSquadPlayers.leagueId, leagueId), eq(cricketSquadPlayers.acquiredVia, "retained")));
}

async function pursesOf(leagueId: string): Promise<Record<string, [number, number | null]>> {
  const rows = await testDb()
    .select({ name: teams.name, purse: cricketTeamState.purse, carried: cricketTeamState.carriedPurse })
    .from(cricketTeamState)
    .innerJoin(teams, eq(teams.id, cricketTeamState.teamId))
    .where(eq(cricketTeamState.leagueId, leagueId));
  return Object.fromEntries(rows.map((r) => [r.name, [r.purse, r.carried]]));
}

function workbook(teamRows: Row[], squadRows: Row[]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(teamRows, { header: ["league_team", "team", "purse_left", "manager_email"] }), "Teams");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(squadRows, { header: ["team", "player_name", "ipl_team", "price"] }), "Squads");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

test.describe.serial("cricket: carry-over", () => {
  test.setTimeout(180_000);
  let league: CricketLeagueRef;
  let classic: CricketLeagueRef;
  let tournamentId = "";
  let baseURL = "";

  async function person(pw: Playwright, who: string): Promise<APIRequestContext> {
    const ctx = await pw.request.newContext({ baseURL });
    await apiSignInUser(ctx, { email: email(who), name: who[0].toUpperCase() + who.slice(1), username: `${who}_${run}`.slice(0, 20) });
    return ctx;
  }

  test.beforeAll(async ({ request }, testInfo) => {
    baseURL = String(testInfo.project.use.baseURL ?? "");
    await apiSignInSuperadmin(request);
    tournamentId = (await seedMiniTournament(request, uniqueSlug("co"))).id;
    league = await createCricketAuctionLeague(request, { tournamentId, format: "cricket-simple" });
    classic = await createCricketAuctionLeague(request, { tournamentId });
  });

  test("admin: only a Simple league can take a carry-over", async ({ request }) => {
    const res = await postCarryOver(request, classic.slug, { mode: "validate", teams: TEAMS, squads: SQUADS, topUp: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Simple Cricket Auction/);
  });

  test("admin: a bad workbook lists its problems by sheet, row and column, and writes nothing", async ({ request }) => {
    const bad = {
      teams: [
        { league_team: "Team 1", team: "A", purse_left: 10 },
        { league_team: "Team 2", team: "B", purse_left: "lots" },
        { league_team: "Team 3", team: "C", purse_left: 5 },
      ],
      squads: [{ team: "A", player_name: "Nobody Special" }],
      topUp: 0,
    };
    const v = await postCarryOver(request, league.slug, { mode: "validate", ...bad });
    expect(v.status).toBe(200);
    expect(v.body.canCommit).toBe(false);
    const issues = v.body.issues as Array<{ sheet?: string; row: number; column?: string; message: string; level: string }>;
    expect(issues).toContainEqual(expect.objectContaining({ sheet: "Teams", row: 0, level: "error", message: expect.stringMatching(/Team 4 has no row/) }));
    expect(issues).toContainEqual(expect.objectContaining({ sheet: "Teams", row: 3, column: "purse_left", level: "error" }));
    expect(issues).toContainEqual(expect.objectContaining({ sheet: "Squads", row: 2, level: "error", message: expect.stringMatching(/No player called "Nobody Special"/) }));

    const c = await postCarryOver(request, league.slug, { mode: "commit", ...bad, validationHash: v.body.validationHash });
    expect(c.status).toBe(422);
    expect((await teamsOf(league.id)).map((t) => t.name)).toEqual(["Team 1", "Team 2", "Team 3", "Team 4"]);
    expect(await retainedOf(league.id)).toHaveLength(0);
  });

  test("admin: a good workbook renames teams, brings retained players and purses, and keeps teams for emails", async ({ request }) => {
    const saved = await commitCarryOver(request, league.slug, { teams: TEAMS, squads: SQUADS, topUp: 100 });
    expect(saved.committed).toBe(true);
    expect(saved.counts).toEqual({ teams: 4, retained: 4, released: 0, renamed: 4, reserved: 2 });

    const named = await teamsOf(league.id);
    expect(named.map((t) => t.name)).toEqual(["Alpha XI", "Bravo XI", "Charlie XI", "Delta XI"]);
    const retained = await retainedOf(league.id);
    expect(retained.map((r) => r.code).sort()).toEqual(["CSK2", "KKR5", "MI1", "RCB4"]);
    expect(retained.every((r) => r.via === "retained" && r.lotId === null)).toBe(true);
    expect(retained.find((r) => r.code === "MI1")?.price).toBe(300);
    expect(await pursesOf(league.id)).toEqual({ "Alpha XI": [400, 300], "Bravo XI": [350, 250], "Charlie XI": [500, 400], "Delta XI": [200, 100] });

    const [config] = await testDb().select().from(cricketLeagueConfig).where(eq(cricketLeagueConfig.leagueId, league.id));
    expect(config.carryOverTopUp).toBe(100);
    expect(config.carriedOverAt).toBeTruthy();
    const reserved = await testDb().select().from(teamReservations).where(eq(teamReservations.leagueId, league.id));
    expect(reserved.map((r) => [named.find((t) => t.id === r.teamId)?.name, r.email]).sort()).toEqual([
      ["Alpha XI", email("alice")],
      ["Bravo XI", email("bob")],
    ]);

    await apiSignInSuperadmin(request);
    const snaps = await request.get(`/api/admin/${league.slug}/cricket/backups`).then((r) => r.json());
    expect(snaps.backups.some((b: { trigger: string; retained: number }) => b.trigger === "carry-over" && b.retained === 4)).toBe(true);
    const state = await request.get(`/api/admin/${league.slug}/cricket/carry-over`).then((r) => r.json());
    expect(state).toMatchObject({ allowed: true, lockedReason: null, topUp: 100 });
    expect(state.teams.find((t: { name: string }) => t.name === "Alpha XI")).toMatchObject({ reservedFor: email("alice"), carriedPurse: 300, openingPurse: 400 });
  });

  test("admin: uploading again lists the changes and needs confirming; the top-up alone recomputes purses", async ({ request }) => {
    const again = {
      teams: TEAMS.map((t) => ({ ...t, league_team: t.team, ...(t.team === "Delta XI" ? { purse_left: 150 } : {}) })),
      squads: SQUADS.filter((s) => s.player_name !== "KKR Player 5"),
      topUp: 100,
    };
    const v = await postCarryOver(request, league.slug, { mode: "validate", ...again });
    expect(v.status).toBe(200);
    expect(v.body.canCommit).toBe(true);
    const changes = (v.body.changes as Array<{ item: string; change: string }>).map((c) => `${c.item} · ${c.change}`);
    expect(changes).toContain("Delta XI · purse left: 100 → 150");
    expect(changes.some((c) => /KKR Player 5 \(KKR\) · Delta XI · removed/.test(c))).toBe(true);

    const unconfirmed = await postCarryOver(request, league.slug, { mode: "commit", ...again, validationHash: v.body.validationHash });
    expect(unconfirmed.status).toBe(428);
    const confirmed = await postCarryOver(request, league.slug, { mode: "commit", ...again, validationHash: v.body.validationHash, confirmChanges: true });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect((await retainedOf(league.id)).map((r) => r.code).sort()).toEqual(["CSK2", "MI1", "RCB4"]);

    const topUp = await postCarryOver(request, league.slug, { action: "top-up", topUp: 200 });
    expect(topUp.status, JSON.stringify(topUp.body)).toBe(200);
    expect(await pursesOf(league.id)).toEqual({ "Alpha XI": [500, 300], "Bravo XI": [450, 250], "Charlie XI": [600, 400], "Delta XI": [350, 150] });
  });

  test("user: a kept team goes only to its manager's email; everyone else gets an open one", async ({ playwright }) => {
    expect(league.inviteToken).toBeTruthy();
    const join = async (who: string) => {
      const ctx = await person(playwright, who);
      const res = await ctx.post("/api/join", { data: { token: league.inviteToken }, failOnStatusCode: false });
      const body = await res.json().catch(() => ({}));
      await ctx.dispose();
      return { status: res.status(), body };
    };
    const teamOf = async (who: string) => {
      const [row] = await testDb()
        .select({ name: teams.name })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(and(eq(users.email, email(who)), eq(teamMembers.leagueId, league.id)));
      return row?.name ?? null;
    };

    // Carol and Dave have no kept team: they get the two nobody reserved, in either order (the
    // placeholder teams share a creation second, so "first open" isn't a fixed one of the two).
    expect((await join("carol")).body.status).toBe("joined");
    expect((await join("dave")).body.status).toBe("joined");
    expect([await teamOf("carol"), await teamOf("dave")].sort()).toEqual(["Charlie XI", "Delta XI"]);
    const erin = await join("erin");
    expect(erin.status).toBe(409);
    expect(erin.body.code).toBe("reserved");
    expect(await teamOf("erin")).toBeNull();
    expect((await join("bob")).body.status).toBe("joined");
    expect(await teamOf("bob")).toBe("Bravo XI");
    expect((await join("alice")).body.status).toBe("joined");
    expect(await teamOf("alice")).toBe("Alpha XI");
    expect(await testDb().select().from(teamReservations).where(eq(teamReservations.leagueId, league.id))).toHaveLength(0);
  });

  test("admin: the auction runs on top — retained players can't be nominated, others are bought, finance adds up", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const admin = async (body: Record<string, unknown>) => {
      const res = await request.post(`/api/admin/${league.slug}/cricket/auction`, { data: body });
      return { status: res.status(), body: await res.json() };
    };
    const created = await admin({ action: "create", type: "player", bidTimerSeconds: 5, nominationTimeoutSeconds: 60 });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    // The admin sets the order the teams nominate in; Start uses it.
    const order = (await teamsOf(league.id)).map((t) => t.id).reverse();
    expect((await admin({ action: "set-order", sessionId: created.body.sessionId, teamIds: order })).status).toBe(200);
    expect((await admin({ action: "start", sessionId: created.body.sessionId })).status).toBe(200);
    // The first nomination window opens on the next read of the room.
    const live = await waitForCricketAuction(request, league.slug, (x) => !!x.current?.nominationDeadline);
    expect(live.current!.ring).toEqual(order);
    expect(live.current!.nominatorTeamId).toBe(order[0]);

    const codes = await testDb()
      .select({ id: cricketPlayers.id, code: cricketPlayers.code })
      .from(cricketPlayers)
      .where(and(eq(cricketPlayers.tournamentId, tournamentId), inArray(cricketPlayers.code, ["MI1", "MI3"])));
    const idOf = new Map(codes.map((c) => [c.code, c.id]));
    const retained = await admin({ action: "nominate", sessionId: created.body.sessionId, playerId: idOf.get("MI1") });
    expect(retained.status).toBe(400);
    expect(retained.body.error).toMatch(/already in a squad/);

    const open = await admin({ action: "nominate", sessionId: created.body.sessionId, playerId: idOf.get("MI3") });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    // Nobody outbids the nominator; the lot sells when its 5 s timer runs out (state reads advance the clock).
    let bought: { teamId: string } | undefined;
    for (let i = 0; i < 40 && !bought; i++) {
      await request.get(`/api/cricket/auction/state?league=${league.slug}`);
      [bought] = await testDb()
        .select({ teamId: cricketSquadPlayers.teamId })
        .from(cricketSquadPlayers)
        .where(and(eq(cricketSquadPlayers.leagueId, league.id), eq(cricketSquadPlayers.playerId, idOf.get("MI3")!), eq(cricketSquadPlayers.acquiredVia, "auction")));
      if (!bought) await sleep(1000);
    }
    expect(bought).toBeTruthy();

    const fin = await request.get(`/api/admin/${league.slug}/cricket/finance`).then((r) => r.json());
    for (const row of fin.rows) {
      expect(row.players.spent + row.penalties.redemptionSpent, row.name).toBe(row.spent);
      expect(row.spent + row.purse, row.name).toBe(row.openingPurse);
    }
    expect(fin.rows.find((r: { teamId: string }) => r.teamId === bought!.teamId).players.count).toBe(1);

    const locked = await postCarryOver(request, league.slug, { mode: "validate", teams: TEAMS, squads: SQUADS, topUp: 100 });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toMatch(/auction has started/);
  });

  test("admin: the Carry-over tab — Simple leagues only; a bad file pops up its problems, a good one saves", async ({ page, request }) => {
    await apiSignInSuperadmin(request);
    const fresh = await createCricketAuctionLeague(request, { tournamentId, format: "cricket-simple" });
    await uiSignInSuperadmin(page);

    await page.goto(`/admin/${classic.slug}/cricket`);
    await expect(page.getByRole("group", { name: "Section" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Carry-over", exact: true })).toHaveCount(0);

    await page.goto(`/admin/${fresh.slug}/cricket`);
    await page.getByRole("button", { name: "Carry-over", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Bring squads in" })).toBeVisible();
    await page.getByLabel("Top-up (lakhs)").fill("50");

    await page.getByLabel("Carry-over workbook").setInputFiles({
      name: "bad.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: workbook([{ league_team: "Team 1", team: "Only One", purse_left: 10 }], []),
    });
    await expect(page.getByText("bad.xlsx can't be saved")).toBeVisible();
    await expect(page.getByText(/Team 2 has no row/)).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();

    const good = TEAMS.map((t) => ({ league_team: t.league_team, team: `${t.team} ${run}`, purse_left: t.purse_left }));
    await page.getByLabel("Carry-over workbook").setInputFiles({
      name: "good.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: workbook(good, [{ team: `Alpha XI ${run}`, player_name: "MI Player 1", ipl_team: "MI", price: 300 }]),
    });
    await expect(page.getByText("Brought in 4 teams and 1 retained players.")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/top-up ₹50 L/)).toBeVisible();
    expect(await pursesOf(fresh.id)).toEqual({ [`Alpha XI ${run}`]: [350, 300], [`Bravo XI ${run}`]: [300, 250], [`Charlie XI ${run}`]: [450, 400], [`Delta XI ${run}`]: [150, 100] });

    // Then the year-3 auction: the admin sets its nomination order on the Auction tab.
    await page.getByRole("button", { name: "Auction", exact: true }).click();
    await page.getByRole("button", { name: "+ Auction", exact: true }).click();
    // A league with nobody released has no Right to Match settings, only the timers.
    const settings = page.getByRole("form", { name: "New auction" });
    await expect(settings.getByLabel("Bid timer (seconds)")).toHaveValue("20");
    await expect(settings.getByText("Right to Match (RTM)")).toHaveCount(0);
    await settings.getByRole("button", { name: "Create auction" }).click();
    await expect(page.getByText("Nomination order: drawn at random when you press Start.")).toBeVisible();
    await page.getByRole("button", { name: "Set the order" }).click();
    await expect(page.getByRole("list", { name: "Nomination order" }).getByRole("listitem")).toHaveText([/Alpha XI/, /Bravo XI/, /Charlie XI/, /Delta XI/]);
    await page.getByRole("button", { name: `Move Delta XI ${run} up` }).click();
    await page.getByRole("button", { name: "Save order" }).click();
    await expect(page.getByText(`Nomination order: 1. Alpha XI ${run} · 2. Bravo XI ${run} · 3. Delta XI ${run} · 4. Charlie XI ${run}`)).toBeVisible();
    const [alpha, bravo, charlie, delta] = (await teamsOf(fresh.id)).map((t) => t.id);
    const snap = await request.get(`/api/admin/${fresh.slug}/cricket/auction`).then((r) => r.json());
    expect(snap.sessions[0]).toMatchObject({ status: "pending", orderPlanned: true, ring: [alpha, bravo, delta, charlie] });
    // The host room shows that order before the start.
    await page.goto(`/admin/${fresh.slug}/cricket/auction`);
    await expect(page.getByRole("heading", { name: "Nomination order (set by the admin)" })).toBeVisible({ timeout: 30_000 });
  });
});

test.describe.serial("cricket: carry-over Released sheet (RTM rights)", () => {
  test.setTimeout(120_000);
  let league: CricketLeagueRef;
  const RELEASED: Row[] = [
    { team: "Alpha XI", player_name: "MI Player 2" },
    { team: "Bravo XI", player_name: "CSK Player 3", ipl_team: "CSK" },
    { team: "Bravo XI", player_name: "RCB Player 6" },
  ];
  const rightsOf = async (leagueId: string) =>
    (
      await testDb()
        .select({ code: cricketPlayers.code, team: teams.name })
        .from(cricketRtmRights)
        .innerJoin(cricketPlayers, eq(cricketPlayers.id, cricketRtmRights.playerId))
        .innerJoin(teams, eq(teams.id, cricketRtmRights.teamId))
        .where(eq(cricketRtmRights.leagueId, leagueId))
    )
      .map((r) => `${r.code}:${r.team}`)
      .sort();

  test.beforeAll(async ({ request }) => {
    await apiSignInSuperadmin(request);
    const tournamentId = (await seedMiniTournament(request, uniqueSlug("rtmr"))).id;
    league = await createCricketAuctionLeague(request, { tournamentId, format: "cricket-simple" });
  });

  test("admin: released players become RTM rights; a player can't be both retained and released", async ({ request }) => {
    const clash = await postCarryOver(request, league.slug, { mode: "validate", teams: TEAMS, squads: SQUADS, released: [...RELEASED, { team: "Delta XI", player_name: "KKR Player 5" }], topUp: 0 });
    expect(clash.status).toBe(200);
    expect(clash.body.canCommit).toBe(false);
    expect(clash.body.issues).toContainEqual(expect.objectContaining({ sheet: "Released", row: 5, message: expect.stringMatching(/KKR Player 5 is retained/) }));

    const saved = await commitCarryOver(request, league.slug, { teams: TEAMS, squads: SQUADS, released: RELEASED, topUp: 0 });
    expect(saved.counts).toMatchObject({ retained: 4, released: 3 });
    expect(await rightsOf(league.id)).toEqual(["CSK3:Bravo XI", "MI2:Alpha XI", "RCB6:Bravo XI"]);
    const state = await request.get(`/api/admin/${league.slug}/cricket/carry-over`).then((r) => r.json());
    expect(state.teams.find((t: { name: string }) => t.name === "Bravo XI").released.map((p: { code: string }) => p.code).sort()).toEqual(["CSK3", "RCB6"]);
  });

  test("admin: a re-import that drops or moves a right lists it and needs confirming", async ({ request }) => {
    const teamsNow = TEAMS.map((t) => ({ ...t, league_team: t.team }));
    const released = [{ team: "Charlie XI", player_name: "MI Player 2" }, { team: "Bravo XI", player_name: "CSK Player 3" }];
    const v = await postCarryOver(request, league.slug, { mode: "validate", teams: teamsNow, squads: SQUADS, released, topUp: 0 });
    expect(v.status).toBe(200);
    const changes = (v.body.changes as Array<{ item: string; change: string }>).map((c) => `${c.item} · ${c.change}`);
    expect(changes).toContain("RTM right: MI Player 2 (MI) · team: Alpha XI → Charlie XI");
    expect(changes).toContain("RTM right: RCB Player 6 (RCB) · Bravo XI · removed");
    const unconfirmed = await postCarryOver(request, league.slug, { mode: "commit", teams: teamsNow, squads: SQUADS, released, topUp: 0, validationHash: v.body.validationHash });
    expect(unconfirmed.status).toBe(428);
    const confirmed = await postCarryOver(request, league.slug, { mode: "commit", teams: teamsNow, squads: SQUADS, released, topUp: 0, validationHash: v.body.validationHash, confirmChanges: true });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(await rightsOf(league.id)).toEqual(["CSK3:Bravo XI", "MI2:Charlie XI"]);
  });

  test("admin: a backup brings the rights back after the carry-over is removed; Remove clears them", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const listed = await request.get(`/api/admin/${league.slug}/cricket/backups`).then((r) => r.json());
    // The re-import's snapshot (two rights); the first import's had three.
    const snap = listed.backups.find((b: { trigger: string; rtmRights: number }) => b.trigger === "carry-over" && b.rtmRights === 2);
    expect(snap).toBeTruthy();
    expect((await postCarryOver(request, league.slug, { action: "clear" })).status).toBe(200);
    expect(await rightsOf(league.id)).toEqual([]);
    const restored = await request.post(`/api/admin/${league.slug}/cricket/restore`, { data: { backupId: snap.id } });
    expect(restored.status(), await restored.text()).toBe(200);
    expect(await rightsOf(league.id)).toEqual(["CSK3:Bravo XI", "MI2:Charlie XI"]);
    const zip = await request.get(`/api/admin/${league.slug}/cricket/backup`);
    expect(zip.status()).toBe(200);
  });
});
