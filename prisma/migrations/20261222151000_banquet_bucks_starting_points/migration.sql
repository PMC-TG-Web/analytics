BEGIN;

ALTER TABLE "banquet_bucks_participants" ADD COLUMN "starting_bucks" INTEGER;

-- Older rosters stored only the running balance. Reverse sales and game payouts
-- separately so multiple awards and purchases cannot multiply one another.
-- Historical manual corrections without a ledger remain part of the baseline.
UPDATE "banquet_bucks_participants" p
SET "starting_bucks" = GREATEST(0, p."bucks"
  + COALESCE((SELECT SUM(s."price") FROM "banquet_bucks_auction_awards" s
              WHERE s."year" = p."year" AND s."participant_id" = p."id"), 0)
  - COALESCE((SELECT SUM(g."amount") FROM "banquet_bucks_game_awards" g
              WHERE g."participant_id" = p."id"), 0));

ALTER TABLE "banquet_bucks_participants" ALTER COLUMN "starting_bucks" SET NOT NULL;
COMMIT;
