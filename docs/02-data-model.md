# 02 · Data model

All tables are defined in [`src/lib/db/schema.ts`](../src/lib/db/schema.ts). Drizzle generates migrations into `drizzle/` (run `npm run db:generate` after schema changes, then `npm run db:push` to apply).

## Entity relationships (core)

```mermaid
erDiagram
  LEAGUES ||--o{ TEAMS : has
  LEAGUES ||--o{ GAMEWEEKS : has
  LEAGUES ||--o{ GROUPS : has
  LEAGUES ||--o{ PLAYOFF_TIES : has
  LEAGUES ||--o{ BACKUPS : has
  TEAMS ||--o{ PLAYERS : "2 per team"
  TEAMS }o--|| GROUPS : "optional"
  GAMEWEEKS ||--o{ FIXTURES : has
  FIXTURES ||--o| RESULTS : "0..1"
  GAMEWEEKS ||--o{ GAMEWEEK_CAPTAINS : has
  GAMEWEEKS ||--o{ GAMEWEEK_CHIPS : has
  PLAYERS ||--o{ GAMEWEEK_CAPTAINS : "1 capt/gw"
  TEAMS ||--o{ GAMEWEEK_CHIPS : has
  PLAYOFF_TIES }o--|| TEAMS : "home/away/winner/loser"
  USERS ||--o{ TEAM_MEMBERS : "is on (members leagues)"
  TEAMS ||--o{ TEAM_MEMBERS : has
  LEAGUES ||--o{ LEAGUE_INVITES : has
```

## Tables

### Core platform

| Table | Purpose |
|---|---|
| `users` | One row per **person**: `role` = `"superadmin"` \| `"admin"` \| `"user"` (player). Also `username` (unique, lowercase), `avatarUrl`, `fplEntryId`, `lastLoginAt` and `sessionVersion` (bump it to revoke every session). Google-only accounts store `password = ""`. In **legacy** leagues teams still log in via `teams.teamLoginId` + `teams.password`, not via this table. |
| `leagues` | One row per league. Holds `format` (`"tvt"` \| `"continental-championship"` \| `"auction"`), `teamSize`, `groupCount`, `playoffStartGw`, `enabledChips` (JSON array of 3 chip codes), `initialBudget` (auction), `season`, `slug`, `name`, and `authMode` (`"members"`: people join via invite and sign in with Google; `"legacy"`: an old team-login league not yet switched, where nobody can act for a team). |
| `league_admins` | Many-to-many between users and leagues. Defines which admin has access to which league. |
| `user_identities` | External sign-ins (Google `sub`) linked to a user. |
| `team_members` | Who is on which team in members-mode leagues. Unique `(leagueId, userId)`: one team per person per league. `role` owner/member; `playerId` = the FPL slot this person fills. |
| `league_invites` | Invite links: league invites (claim an open slot) and partner invites (`teamId` set). |
| `join_requests` | Joins awaiting admin approval. |
| `team_reservations` | A team kept for the person with this email (migration 0032): joining through the invite (or an approved request) gives them that team, and nobody else gets it. Written by the cricket carry-over import; deleted once claimed. |
| `auth_handoffs` | Short-lived iOS home-screen sign-in handoffs. |
| `settings` | Per-league key-value config (e.g. `groupsRevealed`, `captainAnnouncementEnabled`). Composite PK on `(key, leagueId)`. |
| `audit_logs` | Append-only timeline for diagnostic events. The orchestrator writes `CRON_RUN_START` / `CRON_RUN_END` pairs per superadmin run. |

### Teams and players

| Table | Purpose |
|---|---|
| `teams` | One row per team. Has `teamLoginId` (the "Team key": an internal identifier, not a login), `password` (unused; `""` — nobody signs in as a team), `groupId` (optional FK to `groups`), `leaguePoints` and `bonusPoints` running totals, plus per-chip-set "used" flags (`winWinSet1Used`, etc.). |
| `players` | One row per FPL manager. Two rows per team. Has `fplId` (the manager's FPL entry ID — used for fetching their picks). |
| `groups` | League groups (e.g. Group A / Group B for TVT; A/B/C/D for Continental Championship cup groups; "Playoffs" group for knockout fixtures). `groupType` distinguishes regular-season groups from playoff/cup groups. |

### Gameweeks, fixtures, results

| Table | Purpose |
|---|---|
| `gameweeks` | One row per GW number per league. Has `deadline` (FPL deadline). Composite uniqueness on `(leagueId, number)`. |
| `fixtures` | A scheduled match between two teams in a specific GW. Has `competitionType` (`null` \| `"jpl"` \| `"cup-group"` \| `"jcl-knockout"` \| `"jel-knockout"`), `isPlayoff` (boolean), `groupId`, `tieId` (links to `playoff_ties.tieId`), `leg` (for 2-leg ties). |
| `results` | One row per scored fixture. Carries `homeScore`, `awayScore`, `homeMatchPoints`, `awayMatchPoints`, `homeGotBonus`, `awayGotBonus`, `homeUsedDoublePointer`, `awayUsedDoublePointer`, plus JSON player breakdowns (`homePlayerScores`, `awayPlayerScores`). One `results` row exists only after the fixture has been scored. |

### Per-GW state

| Table | Purpose |
|---|---|
| `gameweek_captains` | One row per team per GW. Has `playerId` (which of the team's 2 players is captain), `fplScore`, `doubledScore`, `isValid` (false when auto-assigned post-deadline). |
| `gameweek_chips` | One row per chip play. Has `teamId`, `gameweekId`, `chipType` (`"W"` \| `"D"` \| `"C"` \| `"SL"` \| `"CB"` \| `"UD"`), `challengedTeamId` (Challenge Chip only), `isValid`, `isProcessed`, `pointsAwarded`, `hadNegativeHits`. |

### Playoffs

| Table | Purpose |
|---|---|
| `playoff_ties` | A bracket node. Primary key is `tieId` (e.g. `"16T-FINAL"`, `"JCL-FINAL"`, `"C-37-A"`). Has `homeTeamId`, `awayTeamId`, `homeAggregate`, `awayAggregate`, `winnerId`, `loserId`, `status` (`"pending"` \| `"leg1_done"` \| `"leg2_done"` \| `"complete"`), `gw1`/`gw2`/`gw3` (GW numbers per leg). |
| `challenger_survival_entries` | 16T-specific: per-team scores in the survival round at GW33. Used to rank survival into the C-34 KO. |

### Auction format

| Table | Purpose |
|---|---|
| `auction_sessions` | One per league per auction round (Initial + Mini). Tracks nomination order and live state. |
| `auction_ownership` | Active player-team ownership rows. Has `purchasePrice`, `status` (`"active"` \| `"released"`). |
| `auction_scores` | Per-team per-GW snapshot with `totalScore` and `playerBreakdown` JSON. Source of truth for cumulative standings. |
| `auction_wishlists` | Per-team prioritised lists used for nomination order in mini-auctions. |
| `trade_proposals` | Inter-team trade requests with money + player swap. |
| `notifications` | In-app notifications (currently used by the auction flow for trade events). |

### Cricket (`src/lib/db/schema-cricket.ts`)

Cricket keeps its own tables; see [11-cricket.md](11-cricket.md).

| Table | Purpose |
|---|---|
| `cricket_tournaments` | A tournament (IPL 2026, or a window of series) and its `data_version` |
| `cricket_teams` | Real teams (franchises/countries) with the franchise base price |
| `cricket_players` | Players: team, role, base price, overseas, expected matches per format |
| `cricket_fixtures` | Fixtures, unique per (tournament, series, fixture number); `stage` group or playoff (migration 0028; playoff numbers continue from the group stage); IST start stored as UTC |
| `cricket_player_points` | One points total per player per fixture |
| `cricket_uploads` | Audit row per committed upload |
| `cricket_league_config` | A league's tournament, purse, squad rules, franchise boost, timers, `state_version`; carry-over `carry_over_top_up` and `carried_over_at` (migration 0032) |
| `cricket_team_state` | Each team's purse, spend and penalty slots; `carried_purse` = purse left brought in by the carry-over (null = started on the league purse); `refunded` = Auction 2 release refunds credited to the purse (migration 0034; spent + purse − refunded = the opening purse) |
| `cricket_auction_sessions` / `_lots` / `_bid_logs` / `_turn_events` | The live auction (franchise and player sessions). RTM (migration 0033): a session's `rtm_cards` (0 = off), `rtm_final_raise`, `rtm_seconds`, `rtm_raise_seconds` and `rtm_card_use` (`win` or `match`); a lot's `rtm_phase` (null while bidding, then `offer`, `raise` or `rematch`), `rtm_team_id`, `rtm_matched` and `won_via` (`bid` or `rtm`). Auction 2 (migration 0034): a session's `round` (1 = the main auction, 2 = Auction 2; at most one per league, a partial unique index), `max_releases`, `release_refund_percent`, `releases_close_at` and `releases_confirmed_at` |
| `cricket_releases` | Auction 2's releases (migration 0034): a team's marks (`pending`) and, once confirmed, what each was — `price`, `refund`, `acquired_via` and the `source_session_id` / `source_lot_id` it came from. One row per player per session. Confirming deletes the squad row |
| `cricket_wishlists` | Auto-nomination priority lists |
| `cricket_squad_players` / `cricket_franchise_ownership` | What each team owns; a squad row's `acquired_via` is `auction` (bought here, with its sold lot) or `retained` (brought in by the carry-over, no lot) |
| `cricket_rtm_rights` | RTM (Right to Match) rights (migration 0033): the team that released each player last season, from the carry-over's Released sheet. One holder per player per league (primary key `league_id`, `player_id`) |
| `cricket_team_penalties` | Missed-nomination penalties and redemptions |
| `cricket_backups` | Stored snapshots of a league's auction state (console Backup tab; migration 0029), taken by hand, when the player auction completes, after a carry-over import, and when Auction 2's releases are confirmed and it completes |

### Cache + recovery

| Table | Purpose |
|---|---|
| `backups` | JSON-row snapshots of an entire league's teams/fixtures/captains/chips. Has `trigger` (`"gw1-lock"` \| `"manual"`). Round-trippable through the corresponding Bulk Upload importers. Written by `maybeWriteGw1Snapshot` (auto-snapshot once per league at first GW1 score) and the optional POST handler in `/api/admin/[leagueId]/backup`. |

### Team penalties / fines

| Table | Purpose |
|---|---|
| `team_penalties` | Optional admin-issued point deductions or warnings, e.g. for code-of-conduct breaches. Currently UI is minimal. |

## Critical relations to know

- **Every fixture's league** is inferred from its `gameweek.leagueId` — there's no direct `fixtures.leagueId` column. Joins always go through `gameweeks`.
- **Playoff fixtures and ties are decoupled** — `playoff_ties` is the bracket tree, `fixtures` are the actual playable matches that reference a tie via `fixtures.tieId`. A 2-leg tie has two fixture rows; both must be scored before `resolve2LegTie` flips the tie to `complete`.
- **`teamLoginId` (the "Team key") is globally unique** — across leagues. Backups, restores and the captain/chip/fixture importers find teams by it, so members-mode teams get one too. It is a login credential **only in legacy leagues**; sign-in refuses it for members leagues.
- **A person's team in a league** is the `team_members` row for `(leagueId, userId)` — at most one. Every team-scoped API resolves it through `src/lib/team-actor.ts`; see [10-accounts-and-membership.md](10-accounts-and-membership.md).
- **`teams.leagueId` is required** — every team belongs to exactly one league. Players inherit their league via their team.

## Schema migrations

```sh
cd jpl-leagues
npm run db:generate          # creates a new migration file in drizzle/
npm run db:push              # applies pending migrations to your DATABASE_URL
```

The latest migration is `drizzle/0034_cricket_auction_2.sql` (Auction 2: the sessions' round and release settings, `cricket_team_state.refunded` and `cricket_releases`, applied with `scripts/apply-0034-cricket-auction-2.mjs`). Migrations from 0021 on are hand-written and applied with idempotent `scripts/apply-*.mjs` scripts rather than `drizzle-kit migrate`.

⚠️ In this repo every database command is limited to a local `file:` database or the `jpl-india` Turso database — see `src/lib/db/target-guard.ts`.

## See also

- [03-formats.md](03-formats.md) — which format uses which tables and how.
- [04-scoring-pipeline.md](04-scoring-pipeline.md) — what gets written to `results` / `gameweek_captains` / `gameweek_chips`.
- [05-auto-processing.md](05-auto-processing.md) — when `playoff_ties.status` flips and what it triggers.
