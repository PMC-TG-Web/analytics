-- CreateTable
CREATE TABLE "banquet_bucks_events" (
    "year" INTEGER NOT NULL,
    "next_auction_item" INTEGER NOT NULL DEFAULT 1,
    "updated_by" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "banquet_bucks_events_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "banquet_bucks_participants" (
    "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "year" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "hire_date" DATE,
    "years_employed" DOUBLE PRECISION,
    "bucks" INTEGER NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "banquet_bucks_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "banquet_bucks_game_awards" (
    "participant_id" TEXT NOT NULL,
    "game" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "awarded_by" TEXT NOT NULL,
    "awarded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "banquet_bucks_game_awards_pkey" PRIMARY KEY ("participant_id","game")
);

-- CreateTable
CREATE TABLE "banquet_bucks_auction_awards" (
    "year" INTEGER NOT NULL,
    "item_number" INTEGER NOT NULL,
    "participant_id" TEXT NOT NULL,
    "price" INTEGER NOT NULL,
    "awarded_by" TEXT NOT NULL,
    "awarded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "banquet_bucks_auction_awards_pkey" PRIMARY KEY ("year","item_number")
);

-- CreateTable
CREATE TABLE "banquet_bucks_votes" (
    "participant_id" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "banquet_bucks_votes_pkey" PRIMARY KEY ("participant_id","category")
);

-- CreateIndex
CREATE UNIQUE INDEX "banquet_bucks_participants_year_name_key_key" ON "banquet_bucks_participants"("year", "name_key");

-- CreateIndex
CREATE INDEX "banquet_bucks_auction_awards_participant_id_idx" ON "banquet_bucks_auction_awards"("participant_id");

-- AddForeignKey
ALTER TABLE "banquet_bucks_participants" ADD CONSTRAINT "banquet_bucks_participants_year_fkey" FOREIGN KEY ("year") REFERENCES "banquet_bucks_events"("year") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "banquet_bucks_game_awards" ADD CONSTRAINT "banquet_bucks_game_awards_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "banquet_bucks_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "banquet_bucks_auction_awards" ADD CONSTRAINT "banquet_bucks_auction_awards_year_fkey" FOREIGN KEY ("year") REFERENCES "banquet_bucks_events"("year") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "banquet_bucks_auction_awards" ADD CONSTRAINT "banquet_bucks_auction_awards_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "banquet_bucks_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "banquet_bucks_votes" ADD CONSTRAINT "banquet_bucks_votes_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "banquet_bucks_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Guard balances and tallies the application already keeps in range.
ALTER TABLE "banquet_bucks_events" ADD CONSTRAINT "banquet_bucks_events_next_item_check" CHECK ("next_auction_item" > 0);
ALTER TABLE "banquet_bucks_game_awards" ADD CONSTRAINT "banquet_bucks_game_awards_amount_check" CHECK ("amount" > 0);
ALTER TABLE "banquet_bucks_game_awards" ADD CONSTRAINT "banquet_bucks_game_awards_source_check" CHECK ("source" IN ('manual', 'voting'));
ALTER TABLE "banquet_bucks_auction_awards" ADD CONSTRAINT "banquet_bucks_auction_awards_price_check" CHECK ("price" > 0 AND "item_number" > 0);
ALTER TABLE "banquet_bucks_votes" ADD CONSTRAINT "banquet_bucks_votes_count_check" CHECK ("count" >= 0);
