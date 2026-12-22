CREATE TABLE "banquet_bucks_receipts" (
    "year" INTEGER NOT NULL,
    "change_id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "applied_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "banquet_bucks_receipts_pkey" PRIMARY KEY ("year", "change_id")
);
