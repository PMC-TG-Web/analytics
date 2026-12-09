CREATE TABLE "tm_ticket_tasks" (
  "company_id" TEXT NOT NULL,
  "project_id" TEXT NOT NULL,
  "ticket_id" TEXT NOT NULL,
  "ticket_number" TEXT NOT NULL,
  "verified_at" TIMESTAMPTZ(6) NOT NULL,
  "due_date" VARCHAR(10) NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('historical','pending','sent')),
  "task_id" TEXT,
  "retry_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_error" TEXT,
  PRIMARY KEY ("company_id", "project_id", "ticket_id"),
  CHECK (("status" = 'sent') = ("task_id" IS NOT NULL))
);
CREATE INDEX "tm_ticket_tasks_due" ON "tm_ticket_tasks" ("company_id", "status", "retry_at");
