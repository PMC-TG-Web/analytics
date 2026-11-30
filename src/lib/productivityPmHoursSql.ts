// Shared Field Productivity adjustment. Bind company as $1 and optional Procore project as $2.
export const PRODUCTIVITY_PM_HOURS_SQL = `
SELECT
  c.company_id,
  c.procore_project_id AS project_id,
  '01-300-10-20' AS scope_code,
  'Project Management' AS labor_description,
  NULL::text AS cost_code_id,
  LEAST(
    c.adjustment_quantity,
    GREATEST(
      c.expected_quantity - COALESCE((
        SELECT SUM(COALESCE(t2.hours, t2."totalHoursWorked", 0))
        FROM "TimecardEntry" t2
        WHERE t2."procoreCompanyId" = c.company_id
          AND t2."procoreProjectId" = c.procore_project_id
          AND UPPER(BTRIM(COALESCE(t2."costCodeFullCode", ''))) = '01-300-10-20'
          AND t2."procoreDeletedAt" IS NULL
      ), 0),
      0
    )
  )::double precision AS actual_hours,
  1::bigint AS entry_count,
  0::bigint AS timecard_entry_count,
  c.accounting_date::timestamp AS entry_date
FROM forms_productivity_closeouts c
WHERE c.company_id = $1
  AND ($2::text IS NULL OR c.procore_project_id = $2)
  AND c.kind = 'project_management_closeout'
  AND c.status IN ('created', 'detected_existing')
  AND c.procore_log_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "ProductivityLog" p
    WHERE p."procoreCompanyId" = c.company_id
      AND p."procoreProjectId" = c.procore_project_id
      AND p."procoreId" = c.procore_log_id
      AND COALESCE(p."lineItemHolderTitle", '') ILIKE '%Billing File%'
  )
`;
