-- Carry-over: a Simple Cricket Auction league moved in mid-cycle brings its squads and purses.
--   cricket_squad_players.acquired_via   'auction' (bought here) | 'retained' (brought in; no lot)
--   cricket_team_state.carried_purse     purse left brought in; null = started on the league purse
--   cricket_league_config.carry_over_top_up  added to every carried purse (0 = not carried)
--   cricket_league_config.carried_over_at    when squads were last brought in
--   team_reservations                    a team kept for the person with this email (generic)
-- See docs/11-cricket.md ("Carry-over"). Additive: apply with scripts/apply-0032-cricket-carry-over.mjs.
ALTER TABLE `cricket_squad_players` ADD `acquired_via` text DEFAULT 'auction' NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_team_state` ADD `carried_purse` integer;--> statement-breakpoint
ALTER TABLE `cricket_league_config` ADD `carry_over_top_up` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_league_config` ADD `carried_over_at` integer;--> statement-breakpoint
CREATE TABLE `team_reservations` (
	`team_id` text PRIMARY KEY NOT NULL,
	`league_id` text NOT NULL,
	`email` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`league_id`) REFERENCES `leagues`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE UNIQUE INDEX `team_reservations_league_email` ON `team_reservations` (`league_id`,`email`);
