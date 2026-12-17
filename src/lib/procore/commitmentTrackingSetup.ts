import { TRACKING_BUDGET_CODE, TRACKING_COST_CODE, TRACKING_COST_TYPE } from "./commitmentTracking.ts";

type Row = Record<string, unknown>;
type Setup = {
  companyId: string;
  projectId: string;
  wbs: () => Promise<Row[]>;
  read: (path: string) => Promise<Row[]>;
  post: (path: string, body: Row) => Promise<void>;
};

function one(rows: Row[], description: string) {
  if (rows.length !== 1 || !/^[1-9]\d*$/.test(String(rows[0].id))) {
    throw new Error(`Check the project's ${description} in Procore. Expected one match.`);
  }
  return rows[0];
}

function active(rows: Row[], label: string) {
  const item = one(rows, label);
  if (item.status !== "active" || item.is_parent === true) throw new Error(`Check the active ${label} in Procore.`);
  return item;
}

/** Explicit project setup only. Copy the company's standard code, never create
 * a local lookalike or a budget amount. Re-read after each independent write. */
export async function prepareTrackingCode({ companyId, projectId, wbs, read, post }: Setup) {
  if (![companyId, projectId].every(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))) {
    throw new Error("Invalid company or project for production tracking.");
  }
  const findCode = (rows: Row[]) => rows.filter(row => row.flat_code === TRACKING_BUDGET_CODE);
  const existing = findCode(await wbs());
  if (existing.length) return active(existing, TRACKING_BUDGET_CODE);

  const base = `/rest/v1.0/projects/${projectId}/work_breakdown_structure`;
  const segments = (await read(base + "/segments")).filter(row => row.is_included_in_project_pattern !== false);
  if (segments.length !== 2) throw new Error("Set up Production Quantities in Procore for this project's custom WBS pattern.");
  const cost = one(segments.filter(row => row.type === "cost_code"), "Cost Code segment");
  const type = one(segments.filter(row => row.type === "line_item_type"), "Cost Type segment");
  const items = (segment: Row) => read(`${base}/segments/${segment.id}/segment_items`);
  const other = active((await items(type)).filter(row => row.code === TRACKING_COST_TYPE), "Other cost type");
  const costs = await items(cost);
  const matching = (rows: Row[]) => rows.filter(row => row.path_code === TRACKING_COST_CODE);
  let projectItems = matching(costs);
  if (!projectItems.length) {
    const companySegment = `/rest/v1.0/companies/${companyId}/work_breakdown_structure/segments/${cost.id}`;
    const list = one((await read(companySegment + "/lists")).filter(row => row.erp_integrated === true), "ERP cost code list");
    const standard = await read(`${companySegment}/segment_items?segment_item_list_id=${list.id}&per_page=500&page=1`);
    if (standard.length !== Number(list.segment_items_count)) throw new Error("The company cost code list was incomplete.");
    const source = active(matching(standard), "company Production Quantities code");
    const ids = source.path_ids;
    // The subset API requires the existing ancestors as well as the new leaf.
    if (source.name !== "Production Quantities" || !Array.isArray(ids) || ids.length !== 4 || ids[3] !== source.id
      || !ids.slice(0, 3).every((id, index) => costs.some(row => row.standard_cost_code_id === id
        && row.status === "active" && row.path_code === TRACKING_COST_CODE.split("-").slice(0, index + 1).join("-")))) {
      throw new Error("This project's cost code hierarchy does not match the company standard. Check Project Coordination in Procore.");
    }
    await post("/rest/v1.0/cost_codes/copy_subset_from_standard_list", {
      project_id: Number(projectId), standard_cost_code_list_id: list.id, standard_cost_code_ids: ids,
    });
    projectItems = matching(await items(cost));
    if (projectItems[0]?.standard_cost_code_id !== source.id) throw new Error("Procore has not confirmed the company code on this project. Preview again.");
  }
  const production = active(projectItems, TRACKING_COST_CODE);
  if (production.name !== "Production Quantities") throw new Error(`Review the project name for ${TRACKING_COST_CODE} before continuing.`);
  await post(base + "/wbs_codes", { description: production.name, segment_items: [
    { segment_id: cost.id, segment_item_id: production.id },
    { segment_id: type.id, segment_item_id: other.id },
  ] });
  return active(findCode(await wbs()), TRACKING_BUDGET_CODE);
}
