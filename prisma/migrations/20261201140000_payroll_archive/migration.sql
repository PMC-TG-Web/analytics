CREATE TABLE IF NOT EXISTS "payroll_archive" (
  "id" TEXT PRIMARY KEY,
  "encrypted_payload" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

UPDATE "User"
SET "permissions" = array_append(
  ARRAY(SELECT permission FROM unnest("permissions") AS permission
        WHERE lower(permission) NOT IN ('page:/accounting/pay-stubs', '!page:/accounting/pay-stubs')),
  'page:/accounting/pay-stubs'
), "updatedAt" = CURRENT_TIMESTAMP
WHERE lower("email") = 'todd@pmcdecor.com' AND "isActive" = true;
