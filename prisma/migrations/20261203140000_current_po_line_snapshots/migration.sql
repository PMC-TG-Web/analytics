-- One complete company-service read per PO. An empty array is a verified
-- empty schedule of values. Historical detail and field-log rows are retained.
CREATE TABLE public.procore_po_line_snapshots (
  company_id text NOT NULL,
  project_id text NOT NULL,
  contract_id text NOT NULL,
  started_at timestamptz(6) NOT NULL,
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  PRIMARY KEY (company_id, project_id, contract_id)
);

CREATE VIEW public.analytics_current_po_lines_v AS
SELECT s.company_id, s.project_id, s.contract_id, l.*
FROM public.procore_po_line_snapshots s
CROSS JOIN LATERAL jsonb_to_recordset(s.lines) AS l(
  line_item_id text, position integer, description text, quantity double precision,
  uom text, cost_code text, cost_type text, wbs_code text
)
UNION ALL
SELECT h."procoreCompanyId", h."procoreProjectId", h."procorePurchaseOrderContractId",
       h."procoreId", h.position, h.description, h.quantity, h.uom, h."costCode", h."costType", h."wbsCode"
FROM public."PurchaseOrderLineItemContractDetail" h
WHERE NOT EXISTS (
  SELECT 1 FROM public.procore_po_line_snapshots s
  WHERE s.company_id = h."procoreCompanyId" AND s.project_id = h."procoreProjectId"
    AND s.contract_id = h."procorePurchaseOrderContractId"
);

CREATE OR REPLACE VIEW public.analytics_po_line_productivity_v AS
WITH productivity AS (
  SELECT
    p."procoreCompanyId" AS company_id,
    p."procoreProjectId" AS project_id,
    COALESCE(a.target_line_item_id, p."lineItemId") AS line_item_id,
    SUM(COALESCE(p."quantityUsed", 0))::NUMERIC AS used_quantity,
    SUM(COALESCE(p."quantityDelivered", 0))::NUMERIC AS delivered_quantity,
    COUNT(*)::BIGINT AS productivity_log_count,
    MIN(p.date) AS first_activity_date,
    MAX(p.date) AS last_activity_date
  FROM public."ProductivityLog" p
  LEFT JOIN public.analytics_po_line_aliases a
    ON a.company_id = p."procoreCompanyId"
   AND a.procore_project_id = p."procoreProjectId"
   AND a.source_line_item_id = p."lineItemId"
  WHERE p."procoreCompanyId" IS NOT NULL
    AND p."procoreProjectId" IS NOT NULL
    AND p."lineItemId" IS NOT NULL
    AND p."procoreDeletedAt" IS NULL
    AND COALESCE(p."lineItemHolderTitle", '') NOT ILIKE '%Billing File%'
  GROUP BY
    p."procoreCompanyId",
    p."procoreProjectId",
    COALESCE(a.target_line_item_id, p."lineItemId")
)
SELECT
  li.company_id AS company_id,
  li.project_id AS project_id,
  li.contract_id AS contract_id,
  li.line_item_id AS line_item_id,
  h.number AS po_number,
  h.title AS po_title,
  h.status AS po_status,
  h.vendor_name,
  li.position,
  li.description,
  li.cost_code AS cost_code,
  li.cost_type AS cost_type,
  li.wbs_code AS wbs_code,
  li.uom,
  li.quantity::NUMERIC AS expected_quantity,
  COALESCE(p.used_quantity, 0) AS used_quantity,
  COALESCE(p.delivered_quantity, 0) AS delivered_quantity,
  (COALESCE(li.quantity, 0)::NUMERIC - COALESCE(p.used_quantity, 0)) AS remaining_quantity,
  CASE
    WHEN COALESCE(li.quantity, 0) = 0 THEN NULL
    ELSE COALESCE(p.used_quantity, 0) / li.quantity::NUMERIC
  END AS quantity_complete_ratio,
  COALESCE(p.productivity_log_count, 0) AS productivity_log_count,
  p.first_activity_date,
  p.last_activity_date
FROM public.analytics_current_po_lines_v li
LEFT JOIN public.analytics_commitment_headers_v h
  ON h.company_id = li.company_id
 AND h.project_id = li.project_id
 AND h.contract_id = li.contract_id
LEFT JOIN productivity p
  ON p.company_id = li.company_id
 AND p.project_id = li.project_id
 AND p.line_item_id = li.line_item_id
WHERE li.company_id IS NOT NULL
  AND li.project_id IS NOT NULL
  AND li.line_item_id IS NOT NULL
  AND COALESCE(h.title, '') NOT ILIKE '%Billing File%';
