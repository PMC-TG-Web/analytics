CREATE TABLE "foreman_daily_deliveries" (
  "company_id" TEXT NOT NULL,
  "work_date" DATE NOT NULL,
  "employee_id" TEXT NOT NULL,
  "envelope" JSONB,
  "sent_at" TIMESTAMPTZ(6),
  "provider_message_id" TEXT,
  PRIMARY KEY ("company_id", "work_date", "employee_id"),
  CHECK (("sent_at" IS NULL AND "envelope" IS NOT NULL AND "provider_message_id" IS NULL)
      OR ("sent_at" IS NOT NULL AND "envelope" IS NULL AND "provider_message_id" IS NOT NULL))
);
