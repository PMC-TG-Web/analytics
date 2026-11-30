CREATE TABLE "productivity_office_reviews" (
  "company_id" TEXT NOT NULL,
  "project_id" TEXT NOT NULL,
  "reviewed" BOOLEAN NOT NULL,
  "updated_by" TEXT NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  PRIMARY KEY ("company_id", "project_id"),
  CONSTRAINT "productivity_office_reviews_project_fkey"
    FOREIGN KEY ("company_id", "project_id")
    REFERENCES "pmc_projects" ("company_id", "procore_project_id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);
