# 11 · Cricket — the Simple and Classic Cricket Auction

Cricket is its own sport module. It shares only the generic league plumbing with football (`leagues`,
team identity and membership, auth, the UI shell); its logic lives in `src/lib/sports/cricket/`, its
tables in `src/lib/db/schema-cricket.ts`, its pages under `src/app/[leagueSlug]/cricket/`. The FPL
code is untouched by it.

There are two formats (`sport = "cricket"`), in the create wizard's order:

- **Simple Cricket Auction** (`format = "cricket-simple"`): one player auction. Managers buy a squad of
  N players, every squad player scores, the highest total wins. No franchises and no synergy: the
  franchise switch is forced off and the boost to 0 (`validateCricketSettings`). Only a Simple league
  can bring in squads from a league already running (carry-over, below).
- **Classic Cricket Auction** (`format = "cricket-auction"`): a franchise auction first, then the
  player auction; players from the franchise a manager owns score a synergy boost.

Both run on the same engine, tables and pages: managers build squads of real players in live
auctions, every squad player scores their fantasy points from every match, and the highest total
wins. No captains, no transfers, no gameweeks — though either format may run one **Auction 2**
before the first match, to release players and buy replacements (below). Both use the cricket green (`format-palette.ts`; the
badge reads SCA or CCA), and labels come from the registry (`formatCaps(format).label`).

## Data: tournaments and uploads

There is no cricket API. A **tournament** (e.g. "IPL 2026") is uploaded by the superadmin at
the Cricket dashboard's **Tournaments** tab (`/superadmin/cricket?tab=tournaments`) as four spreadsheets, and any number of leagues play on it.

| Sheet | Columns (aliases accepted, see `sheets/columns.ts`) | Replaces |
|---|---|---|
| Teams | `team_code`, `name`, `base_price` (franchise opening price, lakhs) | the whole list |
| Players | `player_id` (optional), `name`, `team`, `role` (WK/BAT/AR/BOWL), `base_price` (lakhs), `overseas` (Y/N), `Test`, `ODI`, `T20` (expected **group-stage** matches) | the whole list |
| Fixtures | `series`, `fixture_id` (restarts at 1 per series), `format` (Test/ODI/T20), `team_a`, `team_b`, `start_time_ist`, `time`, `venue` | the whole list **of one stage** (group stage or playoffs) |
| Points | a **grid**: `team_code`, `player_name`, then one column per **fixture id** (`1`, `2`, `3` … n); optional `player_id` | nothing — new scores are added, changed ones updated (**upsert**) |

- **Names, not ids.** Scores are typed in by hand, so every sheet names teams by **code or full name**
  and players by **name within their team** (`sheets/names.ts`: case, spaces, dots, apostrophes and
  accents are ignored). An unknown name is an error with a "did you mean …?"; a name that belongs to
  another team says so; it never guesses. A blank `player_id` is filled in: an already-uploaded
  player with the same name (same team, or the only one anywhere — a move) keeps theirs, a new one
  gets a slug of the name (`virat-kohli`, or `rahul-sharma-csk` when the plain slug is taken). Two
  teammates with one name need `player_id`s, and points rows then use them.
- **Points grid.** The points sheet is laid out the way scorers keep it: `team_code`, `player_name`,
  then one column per match headed by its fixture id; a cell = that player's points (blank = didn't
  play). Rows can be in any order — each is identified by its team and name. The Points card's
  **Template** is the tournament's own grid: every player, and the series' fixture ids 1 … n.
  - A row that names an unknown team/player, a player of another team, or a repeated player is an
    error when it holds points, a warning when it doesn't. A player under a match their team didn't
    play is an error. Columns whose header isn't a fixture id (`Adjustment`, `Total`, notes) are
    ignored with one warning; there is no total column.
  - **The same sheet is uploaded after every game**, so a commit is an **upsert** (`planPoints`): new
    cells are inserted, changed ones updated, unchanged ones skipped. Nothing is deleted — a saved
    score whose cell is now blank, or whose player has no row, is kept and reported; the fixture's
    **Clear points** removes scores. With several series, the Points card asks which series the
    columns are (`series` in the upload body). See `sheets/points.ts`.
- **Group stage and playoffs.** A league tournament (the IPL) uploads its fixtures in two modes, picked
  on the Fixtures card (`stage: "group" | "playoff"` → `cricket_fixtures.stage`, migration 0028). Each
  replaces only its own stage. Playoff ids **continue** from the series' last group-stage fixture with
  no gaps (group 1–70 → playoffs 71, 72 …); a blank `fixture_id` is numbered automatically and a wrong
  one is an error naming the range. The playoffs template starts at the next id.
- **Match counts.** The Players sheet's count is the group stage. Until playoff fixtures are uploaded
  a league tournament shows it as **"14 + playoffs\*"**; afterwards the team's playoff fixtures are
  added (**"14 + 2"**, or just "14" for a team that didn't qualify). See `match-counts.ts`.
- **Tables.** The tournament page's Teams, Players, Fixtures and Upload history tables sort by any
  column (`components/ui/SortableTh.tsx`).

- **Flow.** The browser parses the file (SheetJS, `sheets/client.ts`) and posts its rows to
  `POST /api/superadmin/cricket/tournaments/[id]/upload`. `mode: "validate"` is a dry run returning every
  error/warning with its row, insert/update/delete counts, a preview, a hash and **`changes`** — every
  saved row the upload would change or remove, as old → new (`SheetChange`, built by each sheet's
  plan). `mode: "commit"` re-validates; it returns **409** if the hash no longer matches (someone
  uploaded since — the hash includes the tournament's `data_version`), **422** on errors, and **428**
  when there are changes without `confirmChanges: true`. A commit is one atomic `db.batch` that also
  bumps `data_version` and writes a `cricket_uploads` audit row.
- **What the superadmin sees.** A file that fails validation pops up its problems (row, column, what's
  wrong). An upload that only adds data saves straight away. One that changes or removes saved rows
  pops up the list of changes first; **Save anyway** commits with `confirmChanges`, **Cancel** doesn't.
- **Safety.** A row still in use can't be deleted (a team with players or fixtures, a player with points,
  in a squad or holding a Right to Match in a league — `heldPlayerIds` — and a fixture with points). A scored fixture can't change teams. Moving an owned player to
  another team after an auction started is an *overridable* error: the superadmin may tick "override",
  which is recorded in the audit row.
- **Times.** The sheet is IST (UTC+5:30); `ist.ts` reads ISO text, day-first text and Excel serials and
  stores UTC.
- **Fixture status.** Uploading points marks a fixture `completed`. The superadmin can mark one
  `abandoned` (it then doesn't count toward completion), reinstate it, or clear its points.

## League settings (`cricket_league_config`)

Set in the create wizard (`components/cricket/CricketSettingsForm.tsx`) and the league console's
Settings tab: tournament (fixed), purse, squad rules (min/max size, role min/max, max per real team,
max overseas — `squad-rules.ts`), franchise auction on/off (Classic on league tournaments only) and
boost %, penalty redeem price, bid and nomination timers. Everything but the timers locks once any
auction session exists. Money is **lakhs** everywhere (`formatLakhs`: 200 → "₹2 Cr").

- **Simple** defaults to a squad size only (`SIMPLE_SQUAD_RULES`: exactly 15, any mix of roles), shown
  as one "Players per squad" field; **Add squad rules** opens the full set (role, per-team and overseas
  limits, a min–max range) and **Remove squad rules** goes back to a size. It has no franchise section.
- **Classic** defaults to 15–18 players with role minimums (`DEFAULT_SQUAD_RULES`), franchises on and a
  20 % boost. The boost is only checked while the franchise auction is on.

## Auctions (`src/lib/sports/cricket/auction/`)

| File | Role |
|---|---|
| `rules.ts` | Pure: bid ladder, rising floor, squad checks, reserve rule |
| `data.ts` | Loads the pool (cached per data version) and league state; eligibility checks |
| `engine.ts` | Turns, lots, bids, sales (`sellLot`), RTM moves, timeouts, `tick` |
| `rtm.ts` | Pure: RTM (Right to Match) — when it's offered, each phase's move, cards counted |
| `rounds.ts` | Pure: session order, when sales are final, Auction 2's rules (when, releases, refunds) |
| `releases.ts` | Auction 2's releases on the database: marking, confirming, deleting Auction 2 |
| `session-options.ts` | Pure: a session's own settings (RTM, Auction 2's releases, and timers on an edit) checked |
| `actions.ts` | Sessions, corrections, reset, redemption, wishlists, simulator |
| `snapshot.ts` | The room's state as one JSON payload |

- **Order.** The main auction (round 1): the franchise session (if enabled) → the player session, one
  of each. Then, optionally, **Auction 2** (round 2, below) before the season's first match. The
  admin creates, schedules, starts, pauses/resumes and completes them (league admins and the
  superadmin). Nothing starts by itself: at the scheduled time the host presses Start. Everything
  that lists sessions sorts them with `sessionOrder` (round, franchise before player, creation, id —
  times are whole seconds, so the simulator's two sessions tie).
- **Nomination order.** Until a session starts, the admin can set the order its teams nominate in
  (the Auction tab; `set-order` with every team once, or `null` to go back to random). It is kept in
  the session's `ring_order` and used at the start if it still names every team exactly once
  (`orderForStart` in `turns.ts`); otherwise Start draws the order at random, as before. Start is a
  compare-and-swap on the order it read, so an order saved at the same moment asks for Start again.
  The start's turn event records `planned: true | false`. Before the start the snapshot shows the
  planned order (or `[]`) with `orderPlanned`, nobody is the nominator, no make-up turn can be
  granted, and both rooms title the order table "Nomination order (set by the admin)" or "Order
  drawn at the start".
- **Bid ladder.** +5 L under ₹1 Cr, +10 L to ₹2 Cr, +20 L to ₹5 Cr, +25 L above.
- **Reserve rule.** A team may never bid more than its purse less (players still needed for its
  squad target × cheapest unsold base price).
- **Franchise auction.** One per team, from the same purse. A franchise opens at
  `max(base price, average sold so far rounded onto the ladder)` — the "rising floor", so the last
  franchises aren't a bargain. On a missed turn a random unsold franchise the team can afford is
  nominated with them as opening bidder; none affordable → the turn is skipped.
- **Player auction.** A lot opens at the player's base price with the nominator as first bidder. On a
  missed turn the first affordable, allowed wishlist player is nominated; otherwise the team gets a
  penalty slot (one fewer squad slot), which it can redeem for the league's price until the last
  player auction ends — the main one, or Auction 2 once there is one (`penaltyRedeemOpen`; Auction 2
  reopens redemption, and a missed turn there costs a slot too). A penalty slot **lowers the squad target** when it pushes the cap below the minimum
  (`squadTarget` in `rules.ts`): an "exactly 15" squad with one open penalty is complete at 14, so
  the reserve rule and the short-squad check on completing both use the smaller number.
- **RTM (Right to Match, IPL 2025 style).** In a player session with RTM cards, when bidding on a
  player ends, the team that released him last season (its **RTM right**, from the carry-over's
  Released sheet) may use a card to match the winning bid. Settings, per session, at create or with
  `update` until the start (`session-options.ts`): **cards** per team (0–25, 0 = off, the same for
  every team), the **final raise** (on by default), the **RTM decision time** and the **final-raise
  time** (5–120 s each, 20 s by default), and when a **card counts as used** — when the team gets the
  player (`win`, the default) or as soon as it says Match (`match`). Cards need a player session in a
  league with at least one right; a franchise session never has RTM.
  - *The offer.* It is offered when the holder doesn't already lead (it simply wins him, no card
    used), has a card left and could pay the price and still complete its squad; otherwise the lot
    sells as usual and a `rtm-not-offered` turn event says why (`no-cards`, `cant-afford`).
  - *The phases* (`rtmStep` in `rtm.ts`; H the holder, B the highest bidder, P the price). The lot stays
    `open` and moves through `rtm_phase`, each phase's deadline in `expires_at`:

    | Phase | Who | Action | Result |
    |---|---|---|---|
    | offer | H | Let go (`pass`), or time runs out | sold to B at P |
    | offer | H | `match` | final raise on: the raise phase; off: sold to H at P |
    | raise | B | `keep` (no raise), or time runs out | sold to H at P (to B if H can no longer pay) |
    | raise | B | `raise` R — whole lakhs, at least the next ladder step, at most B's max | H can pay R: the rematch; otherwise sold to B at R at once |
    | rematch | H | `match` | sold to H at R |
    | rematch | H | `pass`, or time runs out | sold to B at R |

    A buyer who can't pay voids the lot (cancelled; the turn moves on). A sale through RTM has
    `won_via = 'rtm'`; `rtm_team_id` and `rtm_matched` record the holder and its Match.
  - *Deciding.* Teams decide with `POST /api/cricket/auction/rtm { league, lotId, decision, amount? }`;
    the host can decide for whichever team the lot waits on (admin action `rtm`). A decision is sold
    in the same request. While the auction is paused the decision waits (resume moves the deadline
    on, as for bids). No bids land once the offer is made.
  - *Cards* are counted from sold lots, never stored (`rtmCardsUsed`): with `win`, the players a team
    got through RTM; with `match`, every sold lot where it said Match. Undoing or moving a sale
    therefore gives the card back (a move is a plain sale: `won_via = 'bid'`, `rtm_matched = 0`).
  - *The snapshot* gets `current.rtm` (the settings), each team's `rtmCardsLeft`, `rtmRights` (who
    holds each player's right), the open lot's `rtm` (holder, its cards left, phase, whether it can
    match, the smallest raise), `viaRtm` on sales and the SOLD moment, and the moves in the lot's
    history and the feed ("used the Right to Match", "made the final raise", "(Right to Match)").
  - *In the rooms* (`RtmPanel` in the lot card): while bidding, a line says who holds the player's
    right (to the holder: "You hold his Right to Match"). Once bidding ends the panel takes the bid
    buttons' place, with the lot's timer on the phase's clock: the holder gets **Match ₹P** (saying
    when the card is used) and **Let go**; at the final raise the highest bidder gets quick raises
    from the next step, a custom amount up to its max, and **Don't raise**; everyone else sees whose
    decision it waits on. A decision waiting on you raises the room's alert ("Your Right to Match
    decision", "Your final raise"). The Nominate list and the Wishlist mark released players ("RTM ·
    team", "Your RTM"), your strip and the order table show cards left, and the SOLD moment carries
    a "Right to Match" pill. In the host room the same panel has the buttons for whichever team the
    lot waits on, and the settings line shows the RTM settings.
  - *Console.* The Auction tab's **+ Auction** opens `SessionSettingsForm`: the timers and, in a
    player auction of a league with released players, the RTM fields. **Edit settings** on a session
    that hasn't started opens it again (`update`). Each session lists its settings in one line.
  - *Rules and help.* The rules page has a Right to Match section, and the help page an RTM answer,
    when the player auction gives cards.
  - A team can't redeem a penalty slot while it leads the open lot or holds its player's right: the
    money is promised.
- **Auction 2 (release and replace).** One more player auction, for players ruled out or who don't
  turn up: each team may first release up to N of its players for a refund, then everyone buys in an
  ordinary player auction (no RTM). Simple and Classic leagues alike; one per league (a partial unique
  index, `round = 2`, closes a double create). `rounds.ts` has the rules, `releases.ts` the writes.
  - *When.* It can be created once the main player auction has completed, and created or started
    only **before the season's first match** (the earliest fixture's start; with no fixtures, no
    limit). Squads never change once matches are played — scoring has no time windows — so once the
    first match begins it can't start, its releases can't be marked or confirmed, and the admin
    deletes it instead. `auction2Block` gives the reason (the admin GET's `setup.auction2Blocked`).
  - *Settings* (`create { type: "player", round: 2, … }`, `update` until the start; checked by
    `parseAuction2Settings`): **releases per team** (`maxReleases`, 0 to the squad size, default 2;
    never below what a team has already marked), the **refund** (`releaseRefundPercent`, 0–100% of
    the price paid, default 100, rounded down to whole lakhs — a retained player refunds that share of
    his carry-over price, ₹0 if none was recorded), and an optional **release deadline**
    (`releasesCloseAt`: in the future, no later than the scheduled start, before the first match).
    The release settings lock once the releases are confirmed; the timers don't until the start.
  - *Marking.* A team marks (or cancels) its own players — `GET/POST /api/cricket/auction/releases
    { league, playerId, mark }` — and an admin can for any team (admin action `release { teamId,
    playerId, mark }`). Marks are `cricket_releases` rows (`pending`), checked in one write
    transaction against the session as it is then (the window, the squad, the limit); repeats change
    nothing. They are **private**: only the team and the console see them — the room's snapshot is
    public (the stream needs no sign-in), so it only has the settings (`current.releases`).
  - *Confirming.* At the deadline, or at the start if that comes first, `confirmReleasesTx` claims
    the confirmation (a CAS on `releases_confirmed_at IS NULL`), deletes each marked player's squad
    row (so every squad reader is unchanged: he is simply unowned again), stores his refund at the
    session's % at that moment with the price and where he came from (`source_session_id`,
    `source_lot_id`), and adds the refunds to each team's `purse` and `refunded`. The start does this
    in the same transaction as its own compare-and-swap. Nothing runs on a timer: `confirmDueReleases`
    confirms a passed deadline from the reads that show squads or purses — the room's state and
    stream, the admin auction, finance and teams GETs, the league view's route, the home dashboard —
    best-effort (a collision leaves it to the next read). Afterwards a `releases-confirmed` turn event
    and an `auction-2-releases` backup.
  - *Buying.* Released players are back in the pool: anyone may buy them, **including the team that
    released them**. Auction 2's sales can be undone or moved until it completes; the main auction's
    are final from the moment its player auction completed (`salesFinal`). Completing it keeps an
    `auction-2-complete` backup, and short squads need `force`, as in the main auction.
  - *Deleting it* before the start puts everything back (`deleteAuction2`): each confirmed release's
    player returns to his team with the session and lot he came from, and each team's refunds come
    off its purse and `refunded` — refused when a team's purse no longer covers them (it has spent
    part of them, e.g. on a penalty redemption). Pending marks go with it.
  - *Money.* A release doesn't undo the spending — the player was bought. So `spent + purse −
    refunded` is the opening purse, and Finance counts a released bought player among "players
    bought", with the releases and refunds beside them (`financeRows`).
  - *Reset* deletes every release and puts `refunded` back to 0; a retained player released in
    Auction 2 comes back to his team as retained.
  - *Console.* Once the main auction is complete, the Auction tab offers **+ Auction 2** (or says why
    it can't yet — `setup.auction2Blocked`), which opens `SessionSettingsForm` with the timers and
    the release fields: releases per team, the refund %, and an optional deadline in the admin's
    local time (empty: releases close at the start). The pending card lists each team's marks with
    their refunds, and has **Close releases now** (admin action `close-releases`: confirm them as
    they stand, ahead of the deadline) and **Edit settings** (the release fields lock once
    confirmed). Deleting it after confirmation warns that players and refunds go back.
  - *In the rooms.* While Auction 2 is pending the team room shows its release settings, the
    team's own **release panel** (`ReleasePanel`: its squad with **Release** and **Keep** on each
    player, what each cost and what releasing him gives back — "₹2 Cr back (50% of ₹4 Cr)" —, "n of
    N marked", and the window: a countdown to the deadline, "close when the auction starts", or
    confirmed), then everyone's confirmed releases ("Released for Auction 2") and the main auction's
    results. The host room's **release overview** (`ReleaseOverview`, fed by the admin poll's
    `auction2`) has every team's squad and marks, which the admin can change for any team, and
    Close releases now. The host room's sales corrections come in groups, each with its own `final`
    flag: during Auction 2 its own sales (correctable) and the main auction's (final). The wording
    is in `release-view.ts` (pure).
  - *Elsewhere.* The squads page lists each team's players released for Auction 2 with what came
    back (the league view's `releases`: confirmed only); Finance adds a Released column; the Backup
    tab names the two new triggers; the rules page has an Auction 2 section and the help page an
    answer, when there is one, and "Can I change my squad?" mentions it either way.
- **No franchises.** In a league without a franchise auction (every Simple league) the session is
  just "Auction" (`sessionLabel`; Auction 2 is "Auction 2" in either format), the snapshot's
  `franchises` list is empty, and the pages, the console tabs and the help page leave franchises and
  synergy out.
- **Concurrency.** Every connected room's SSE stream (`/api/cricket/auction/stream`) runs `tick` every
  2s, as do state reads. Like the FPL engine, every turn move is a compare-and-swap on the state the
  caller saw, and "lot sold + purchase + purse + pause" and "claim window + open lot" each commit in one
  transaction. Bids are a CAS on the current high bid (and on bidding not being over: `rtm_phase IS
  NULL`). Every RTM move — a decision, or a phase running out — is one CAS on the lot exactly as read
  (open, the same phase, bid and bidder; a timeout also past its deadline and grace, a decision
  within them), so exactly one lands. Every sale goes through `sellLot`, whose purse update is guarded
  (`purse >= price`): a purse that can't pay cancels the lot instead of overdrawing. Advancing the clock from a state read is
  best-effort: if it collides with another write, the read still returns the snapshot. A 12-poller
  soak (`tests/league-types/cricket-auction-soak.spec.ts`, opt-in with `SOAK=1`, run on its own)
  checks turns follow the ring exactly.
- **Corrections.** Cancel the open lot (same team nominates again; also mid-RTM, which uses no card), undo a sale (refund; unsold again),
  move a sale to another team (at the same or a new price: the old owner is refunded, the new one is
  charged and must be able to take it exactly as if buying — squad rules, one franchise each, reserve
  rule; not while a lot is open), give a team a make-up turn, reset the whole auction. Undo and move
  stop for the main auction's sales once its player auction completes, and for Auction 2's once it
  completes (`salesFinal`). Completing a player auction with short squads needs `force`. The
  superadmin can **simulate** the main auction instantly for rehearsals and tests.

## League console (`/admin/[slug]/cricket`)

Laid out like the FPL auction console, with its sections in its order (`admin/[leagueId]/cricket/page.tsx`):

| Tab | What it does | Code |
|---|---|---|
| Manager Management | Every team with its managers, squad size, spent and purse left; rename a team (unique in the league, 60 characters) | `CricketManagersTab`, `GET/PATCH api/admin/[slug]/cricket/teams`, `listManagerTeams` / `renameTeam` in `admin.ts` |
| Members | The league's invite link, join requests and rosters (shared with FPL) | `../MembersTab` |
| Backup | Download a backup, take one now, restore from a file or a saved snapshot | `CricketBackupTab`, `backup.ts`, `api/admin/[slug]/cricket/{backup,backups,backups/[id],restore}` |
| Scoring | Tournament data status (fixtures, playoffs, scored), link to the data, standings | — |
| Carry-over | **Simple leagues only.** Bring in teams, purses left and retained players from a league already running; top-up; reserved teams (see below) | `CricketCarryOverTab`, `GET/POST api/admin/[slug]/cricket/carry-over`, `carry-over.ts` |
| Auction | Sessions with their settings (timers; RTM in a league with released players; Auction 2's releases) at creation and until the start, the nomination order (before the start), Auction 2's marks and Close releases now, the live lot, corrections | `CricketAuctionAdmin`, `SessionSettingsForm` |
| Finance | Per team: opening purse, retained players (not charged), players bought (including those since released in Auction 2), franchise, penalty redemptions, spent, released (count and refunds, when any), purse left — flagged unless spent + purse − refunds is the opening purse | `CricketFinanceTab`, `GET api/admin/[slug]/cricket/finance`, `financeRows` |
| Settings | League settings, Mark complete / Reopen (a carried league shows a note in place of the purse) | `CricketSettingsForm` |
| Feedback | League feedback (shared with FPL) | `../FeedbackTab` |

A cricket league's teams are made when it is created (their purses live in `cricket_team_state`), so
the FPL team routes (add, delete, bulk upload, edit) refuse cricket leagues (`refuseIfCricket`).

**Backups** (`backup.ts`, table `cricket_backups`, migration 0029). A backup is the league's auction
state as one JSON payload: team names and purses, squads, franchises, penalties and sessions, with
players and franchises recorded by **code** so a backup survives tournament re-uploads. The download
is a zip of `backup.json` plus readable sheets. Snapshots are stored when taken by hand and
automatically: when the player auction completes, after a carry-over, and for Auction 2 when its
releases are confirmed and when it completes (`auction-2-releases`, `auction-2-complete`). **Restore** (typed-slug confirmation) first checks
everything — the backup is this league's, every team, player and franchise still exists, no session is
running — and writes nothing if any check fails; otherwise one batch wipes the auction state, recreates
the sessions (an active one comes back paused) and writes one sold lot per purchase, so undo, move and
the sales feed keep working. Tournament data is not part of a backup.
Backups are **version 2** since the carry-over: squads carry `acquiredVia`, teams their
`carriedPurse`, plus the league's `carryOver` (top-up and date) and reserved teams. Retained players
are restored with no lot and no session, and a synthetic completed player session is only made for
*bought* players — so a backup taken after an import but before the auction restores with the
auction still to run. Version 1 backups still restore, as a league with no carry-over.
Backups are **version 3** since RTM: they add the league's RTM rights (`rtmRights`, by player code;
`rtm-rights.xlsx` in the zip when there are any), each session's RTM settings, and each purchase's
RTM record (`wonVia`, `rtmTeamId`, `rtmMatched` — what cards are counted from; the squads sheet
gains a `right_to_match` column). Version 3 also carries Auction 2: each session's `id`, `round`
and release settings, the session each purchase was made in (`squads[].sessionId`; the squads sheet's
`bought_in`), each team's `refunded`, and the releases — pending and confirmed, with their price,
refund and source session (`releases.xlsx` when there are any). Restore maps purchases and releases to
the restored sessions **by that id** (a released player's old lot isn't restored, so deleting Auction
2 afterwards puts him back without one). Every field v3 adds is optional on restore; a version 1 or
2 backup predates RTM and Auction 2 and restores as the main auction alone, with no rights, RTM off,
no cards used and nothing released.

## Carry-over (a league moved in mid-cycle)

For leagues that already run elsewhere — e.g. a 3-year cycle in its third year, with releases made.
The league is created here as a **Simple** league on the new tournament; its teams then arrive with
the players they kept and the purse they have left, and **one ordinary auction** runs over everyone
nobody kept (the unsold and released players — the pool already excludes owned players).

- **Workbook** (`sheets/carry-over.ts`, `.xlsx` only, parsed in the browser by
  `sheets/carry-over-client.ts`; the template is prefilled from the league):
  - **Teams**: `league_team` (the league's current team, prefilled — keep it), `team` (the name to
    use, ≤ 60), `purse_left` (lakhs), `manager_email` (optional).
  - **Squads**: `team`, `player_name`, `ipl_team` (optional — players change teams between seasons;
    without it the name must be unique in the tournament), `price` (optional, lakhs, for the record;
    blank = 0, shown as "—"), `player_id` (optional, for teammates with one name).
  - **Released** (optional): `team`, `player_name`, `ipl_team`, `player_id` — the players each team
    released last season. Each becomes an **RTM right** (`cricket_rtm_rights`): that team may match
    the winning bid for him in the main auction, when the admin gives RTM cards (see RTM below).
  - The template also has the tournament's **Players** (reference only) and **Notes**.
- **Matching.** A Teams row is the league team named in `league_team`; else the team of the same
  name; else the next placeholder ("Team 1", "Team 2" …). Every league team needs a row; a team can't
  be added.
- **Errors** (nothing saved): unknown/duplicate teams, names over 60, a missing or bad `purse_left`,
  a bad or repeated email, an email that is a superadmin's or already on another team of the league,
  unknown or ambiguous players (with "did you mean"), a player on two rows, a squad bigger than the
  squad size, auction purchases already made, or on the Released sheet a player twice, released by two
  teams, or both retained and released. **Warnings** (saved): role, overseas or per-team
  limits broken, role minimums that can no longer fit, a purse that can't complete the squad at the
  cheapest base price, a full squad (it sits out), renaming a team that already has a manager.
- **Saving** follows the upload contract (`validate` → `commit`; 409 stale, 422 errors, 428 changes
  without `confirmChanges`) and is one transaction: retained squad rows (`acquired_via = 'retained'`,
  no lot), team renames (parked on a unique name first, so two teams can swap), each team's
  `carried_purse` and purse = purse left + **top-up**, reservations, RTM rights, and the league's
  `carry_over_top_up` / `carried_over_at`. A `carry-over` snapshot is stored afterwards.
- **Top-up** is one number for every team (on the tab, not in the file); changing it alone
  recomputes every carried purse. **Remove carry-over** puts everyone back on the league purse and
  removes the RTM rights.
- **Reserved teams.** A team with a `manager_email` is kept for that person (`team_reservations`):
  joining through the invite with that Google email lands them on it; nobody else is given it.
- **Locks** once any auction session leaves "pending". Until then it can be uploaded again — what
  changes (names, purses, the top-up, kept players removed/moved/repriced, reservations, RTM rights
  removed/moved) is listed for confirmation first.
- **Afterwards**: retained players score like any squad player, count towards the squad size, show
  a "Retained" tag, are left out of "bought" in the final results and of spending in Finance, can't be
  nominated ("already in a squad"), and survive an auction reset. Resets and settings saves put each
  team back to its opening purse (`openingPurse`: carried purse + top-up, else the league purse).

## Scoring (`scoring.ts`)

Pure and computed on demand — no gameweeks and no processing step:

- every squad player's uploaded points count;
- a player from the franchise their manager owns scores `points × boost%` extra (applied to the total,
  negatives included);
- tiebreakers: total, synergy (boost) points, the team's highest-scoring player, purse left;
- complete when every non-abandoned fixture has points, or when the admin marks it complete.

`league.ts` builds the **league view** every cricket page renders (teams named after their franchise,
standings with per-player and per-fixture breakdown, the pool with owners, fixtures, auction sessions)
and caches it under `crk:league:v5:{leagueId}:d{dataVersion}:s{stateVersion}` (`cache.ts`, its own Redis
client). Uploads bump `data_version`; sales, settings and session changes bump `state_version` — so old
entries are simply never read again.

## Keeping cricket out of FPL code

`src/lib/sports/registry.ts` declares each format's capabilities. Cricket has no gameweeks, so:
gameweek/TVT routes return 400 for it (`route-guards.ts`), the auto-processing plan skips it,
`/api/standings` and the team dashboard refuse it, the league layout redirects any FPL page of a cricket
league to its `/cricket/*` counterpart (`cricket/routes.ts`), and the FPL admin console sends it to
`/admin/[slug]/cricket`. The FPL auction's API (`/api/auction/*`) only serves `format = "auction"`:
creating a session checks the format, so the endpoints keyed by an FPL auction session can never reach
a cricket league, and the ones keyed by a league or team (wishlist, redeem-slot, finance, unsold,
club-tiers) call `refuseUnlessFplAuction`.

## Later (not built yet)

Multi-series windows (tournament `kind = "window"` and per-series fixtures are already modelled),
retention and release between seasons *inside* the portal (the carry-over covers a league arriving
mid-cycle; a league that finishes a season here can't yet roll into the next one), Triple Crown
per-format tables (points are stored per fixture with its format), and chips.
