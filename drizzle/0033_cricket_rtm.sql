-- RTM (Right to Match), IPL style, in a moved league's main player auction.
--   cricket_rtm_rights                   who may match the winning bid for a player: the team
--                                        that released him last season (the carry-over's Released sheet)
--   cricket_auction_sessions.rtm_*       per auction: cards per team (0 = off), the final raise,
--                                        decision / final-raise seconds, and when a card counts as
--                                        used ('win' = the team gets the player, 'match' = it says Match)
--   cricket_auction_lots.rtm_phase       null while bidding; 'offer' | 'raise' | 'rematch' once the
--                                        right is in play (expires_at is then that phase's deadline)
--   cricket_auction_lots.rtm_team_id     the holder the right was offered to
--   cricket_auction_lots.rtm_matched     the holder said Match (what 'match' card use counts)
--   cricket_auction_lots.won_via         'bid' | 'rtm', stamped at the sale
-- See docs/11-cricket.md ("RTM"). Additive: apply with scripts/apply-0033-cricket-rtm.mjs.
ALTER TABLE `cricket_auction_sessions` ADD `rtm_cards` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `rtm_final_raise` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `rtm_seconds` integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `rtm_raise_seconds` integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_sessions` ADD `rtm_card_use` text DEFAULT 'win' NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_lots` ADD `rtm_phase` text;--> statement-breakpoint
ALTER TABLE `cricket_auction_lots` ADD `rtm_team_id` text;--> statement-breakpoint
ALTER TABLE `cricket_auction_lots` ADD `rtm_matched` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `cricket_auction_lots` ADD `won_via` text DEFAULT 'bid' NOT NULL;--> statement-breakpoint
CREATE TABLE `cricket_rtm_rights` (
	`league_id` text NOT NULL,
	`team_id` text NOT NULL,
	`player_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`league_id`, `player_id`),
	FOREIGN KEY (`league_id`) REFERENCES `leagues`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`player_id`) REFERENCES `cricket_players`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
CREATE INDEX `cricket_rtm_rights_team` ON `cricket_rtm_rights` (`team_id`);
