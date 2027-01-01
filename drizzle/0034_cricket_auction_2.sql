-- Auction 2: one more player auction per league, after the main auction and before the season's
-- first match. Each team may first release up to a set number of players for a refund (a % of what
-- it paid), then buy replacements — for players ruled out or who don't turn up.
--   cricket_auction_sessions.round                   1 = the main auction; 2 = Auction 2
--   cricket_auction_sessions.max_releases            Auction 2: releases per team (0 = none)
--   cricket_auction_sessions.release_refund_percent  Auction 2: the % of the price paid that comes back
--   cricket_auction_sessions.releases_close_at       Auction 2: the release deadline (null = at the start)
--   cricket_auction_sessions.releases_confirmed_at   Auction 2: when the releases were confirmed
--   cricket_auction_sessions_one_auction_2           at most one Auction 2 per league
--   cricket_team_state.refunded                      release refunds credited to the purse, lakhs
--                                                    (spent + purse − refunded = the opening purse)
--   cricket_releases                                 each release: pending (marked) or confirmed,
--                                                    with its price, refund and where it came from
-- See docs/11-cricket.md ("Auction 2"). Additive: apply with scripts/apply-0034-cricket-auction-2.mjs.
ALTER TABLE `cricket_auction_sessions` ADD `round` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `max_releases` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `release_refund_percent` integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `releases_close_at` integer;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `releases_confirmed_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `cricket_auction_sessions_one_auction_2` ON `cricket_auction_sessions` (`league_id`) WHERE round = 2;--> statement-breakpoint
ALTER TABLE `cricket_team_state` ADD `refunded` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE `cricket_releases` (
	`id` text PRIMARY KEY NOT NULL,
	`league_id` text NOT NULL,
	`session_id` text NOT NULL,
	`team_id` text NOT NULL,
	`player_id` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`price` integer NOT NULL,
	`refund` integer,
	`acquired_via` text DEFAULT 'auction' NOT NULL,
	`source_session_id` text,
	`source_lot_id` text,
	`marked_by` text,
	`created_at` integer NOT NULL,
	`confirmed_at` integer,
	FOREIGN KEY (`league_id`) REFERENCES `leagues`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `cricket_auction_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`player_id`) REFERENCES `cricket_players`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`marked_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);--> statement-breakpoint
CREATE UNIQUE INDEX `cricket_releases_session_player` ON `cricket_releases` (`session_id`,`player_id`);--> statement-breakpoint
CREATE INDEX `cricket_releases_team` ON `cricket_releases` (`team_id`);
