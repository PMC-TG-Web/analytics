import { addProductionTracking, productionUnit, type ProductionQuantity } from "./commitmentTracking.ts";

export const COMMITMENT_MAKER_VENDOR_NAME = "Paradise Masonry, LLC";
export const COMMITMENT_MAKER_COST_TYPE = "M";

export type CommitmentMakerCell = string | number | boolean | null | undefined;

export type CommitmentMakerLineItem = {
  costCode: string;
  costType: string;
  sourceWbsCodeId?: string | null;
  preserveDescription?: true;
  description: string;
  quantity: number;
  uom: string;
  unitCost: number;
  subtotalOverride: number | null;
};

export function commitmentMakerLineAmount(line: Pick<CommitmentMakerLineItem, "quantity" | "unitCost" | "subtotalOverride">): number {
  return Math.round((line.subtotalOverride ?? line.quantity * line.unitCost) * 100) / 100;
}

export type CommitmentMakerPlannedLineItem = CommitmentMakerLineItem & {
  wbsCodeId: string | null;
};

export function commitmentMakerLineCreatePayload(line: CommitmentMakerPlannedLineItem) {
  if (!line.wbsCodeId) {
    throw new Error(`Commitment line "${line.description}" is missing its required Procore Budget Code.`);
  }
  return {
    description: line.description,
    quantity: line.quantity,
    unit_cost: line.unitCost,
    amount: commitmentMakerLineAmount(line),
    uom: line.uom,
    wbs_code_id: line.wbsCodeId,
  };
}

export type CommitmentMakerOwnedLineItem = {
  id: string;
  payload: ReturnType<typeof commitmentMakerLineCreatePayload>;
};

function ownedLineRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function commitmentMakerVendorIsAssignedToProject(vendor: unknown, projectId: string): boolean {
  const record = ownedLineRecord(vendor);
  const projectIds = record.project_ids ?? record.projectIds;
  return Boolean(projectId) && Array.isArray(projectIds)
    && projectIds.some((value) => String(value).trim() === projectId);
}

export function commitmentMakerOwnedLineItemsFromAudit(
  auditValue: unknown,
  expectedCount: number,
): CommitmentMakerOwnedLineItem[] | null {
  const audit = ownedLineRecord(auditValue);
  if (!("ownedLineItems" in audit)) return null;
  if (!Array.isArray(audit.ownedLineItems) || audit.ownedLineItems.length !== expectedCount) {
    throw new Error("The saved PO line ownership is incomplete.");
  }

  const ownedLines = audit.ownedLineItems.map((value) => {
    const item = ownedLineRecord(value);
    const payload = ownedLineRecord(item.payload);
    const id = String(item.id || "").trim();
    const description = String(payload.description || "").trim();
    const uom = String(payload.uom || "").trim();
    const wbsCodeId = String(payload.wbs_code_id || "").trim();
    const quantity = Number(payload.quantity);
    const unitCost = Number(payload.unit_cost);
    const amount = Number(payload.amount);
    if (
      !/^\d+$/.test(id)
      || !description
      || !uom
      || !/^\d+$/.test(wbsCodeId)
      || !Number.isFinite(quantity)
      || !Number.isFinite(unitCost)
      || !Number.isFinite(amount)
    ) {
      throw new Error("The saved PO line ownership contains an invalid line or replay payload.");
    }
    return {
      id,
      payload: {
        description,
        quantity,
        unit_cost: unitCost,
        amount,
        uom,
        wbs_code_id: wbsCodeId,
      },
    };
  });
  if (new Set(ownedLines.map((line) => line.id)).size !== ownedLines.length) {
    throw new Error("The saved PO line ownership contains duplicate Procore line IDs.");
  }
  return ownedLines;
}

export type CommitmentMakerGroup = {
  name: string;
  lineItems: CommitmentMakerLineItem[];
};

function normalizedLineKeyPart(value: unknown): string {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function commitmentMakerLineKey(line: CommitmentMakerLineItem & { wbsCodeId?: string | null }, combineDifferentUnitCosts: boolean): string {
  return JSON.stringify([
    normalizedLineKeyPart(line.costCode).replace(/\s+/g, ""),
    normalizedLineKeyPart(line.costType),
    normalizedLineKeyPart(line.sourceWbsCodeId),
    normalizedLineKeyPart(line.wbsCodeId),
    normalizedLineKeyPart(line.description),
    normalizedLineKeyPart(line.uom),
    // Keep credits and positive quantities separate so their sum cannot erase
    // a priced line or produce a zero-quantity weighted unit cost.
    String(Math.sign(line.quantity)),
    ...(combineDifferentUnitCosts ? [] : [String(line.unitCost)]),
  ]);
}

const LABOR_DESCRIPTIONS_BY_CODE: Record<string, string> = {
  "03-300-20-10": "Labor Slab On Grade",
  "05-100-10-30": "Labor Bollards",
  "03-300-00-10": "Labor Foundation",
  "03-100-10-10": "Labor Foundation Forms",
  "03-200-10-10": "Labor Foundation Rebar",
  "03-300-00-12": "Labor Continuous Footing",
  "03-300-00-16": "Labor Spreadfooting",
  "03-300-00-14": "Labor Pier",
  "03-100-20-10": "Labor Wall Forms",
  "03-300-10-10": "Labor Wall",
  "03-200-20-10": "Labor Wall Rebar",
  "03-100-30-10": "Labor Site Concrete Forms",
  "03-200-30-10": "Labor Slab on Grade Rebar",
  "03-300-20-70": "Labor Non Contracted",
  "03-300-30-10": "Labor Site Concrete",
  "03-200-40-10": "Labor Site Rebar",
  "02-400-10-10": "Labor Demo",
  "03-400-10-10": "Labor Concrete Sawing",
  "02-500-10-10": "Labor Remediation",
  "01-300-10-30": "Labor Travel",
  "03-150-10-10": "Labor Waterstop",
  "03-300-40-70": "Labor Interior Sealer",
  "31-100-10-10": "Labor Stone Grading",
  "31-100-10-20": "Labor Excavation And Backfill"
};

/** Scope generic hourly labels by the exact company cost code, never group names. */
export function commitmentMakerLaborDescription(description: string, costCode: string, uom: string): string {
  if (!["hr", "hrs", "hour", "hours"].includes(uom.trim().toLowerCase())) return description;
  const label = description.trim().replace(/^\d+[.)]\s*/, "");
  if (!/^(?:hours?\s+)?labor$/i.test(label)) return description;
  return LABOR_DESCRIPTIONS_BY_CODE[costCode.trim().split(".")[0]] || description;
}

function matchingCommitmentLines<T extends CommitmentMakerLineItem>(lines: T[], combineDifferentUnitCosts: boolean): T[][] {
  const groups = new Map<string, T[]>();
  for (const line of lines) {
    const key = commitmentMakerLineKey(line, combineDifferentUnitCosts);
    const matches = groups.get(key);
    if (matches) matches.push(line);
    else groups.set(key, [line]);
  }
  return [...groups.values()];
}

function sumCommitmentLines<T extends CommitmentMakerLineItem>(matches: T[], preserveRate: boolean): T {
  const line = { ...matches[0] };
  if (preserveRate && matches.length === 1) return line;
  let amountCents = Math.round(commitmentMakerLineAmount(line) * 100);
  let weighted = line.subtotalOverride !== null;
  for (const next of matches.slice(1)) {
    amountCents += Math.round(commitmentMakerLineAmount(next) * 100);
    line.quantity = Math.round((line.quantity + next.quantity) * 1_000_000) / 1_000_000;
    weighted ||= line.unitCost !== next.unitCost || next.subtotalOverride !== null;
  }
  const amount = amountCents / 100;
  if (!preserveRate && weighted && line.quantity !== 0) {
    line.unitCost = Math.round(amount / line.quantity * 10_000) / 10_000;
  }
  line.subtotalOverride = weighted || Math.round(line.quantity * line.unitCost * 100) !== amountCents ? amount : null;
  return line;
}

export function consolidateCommitmentMakerLineItems(
  lineItems: CommitmentMakerLineItem[],
  options: { combineDifferentUnitCosts?: boolean } = {},
): CommitmentMakerLineItem[] {
  const lines = lineItems.map(line => ({
    ...line, description: line.preserveDescription ? line.description : commitmentMakerLaborDescription(line.description, line.costCode, line.uom),
  }));
  return matchingCommitmentLines(lines, options.combineDifferentUnitCosts === true).map(matches => sumCommitmentLines(matches, false));
}

export function combineApprovedChangeOrderLines<T extends CommitmentMakerLineItem>(lines: T[]) {
  const matches = matchingCommitmentLines(lines, false);
  return {
    lineItems: matches.map(group => sumCommitmentLines(group, true)),
    componentLines: matches.filter(group => group.length > 1).flat(),
  };
}

function normalizedGroupName(value: unknown): string {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function commitmentMakerCombinedTitle(selectedGroupNames: string[]): string {
  return selectedGroupNames.map((name) => Array.from(name.trim()).slice(0, 40).join("")).join(" | ");
}

export function combineCommitmentMakerGroups(
  groups: CommitmentMakerGroup[],
  selectedGroupNames: string[],
  combinedGroupName: string,
): CommitmentMakerGroup[] {
  const combinedName = String(combinedGroupName || "").trim().replace(/\s+/g, " ");
  if (!combinedName) throw new Error("Enter a title for the combined purchase order.");
  if (combinedName.length > 255) throw new Error("The combined purchase order title cannot exceed 255 characters.");

  const selectedNames = new Set(selectedGroupNames.map(normalizedGroupName).filter(Boolean));
  const selected = groups.filter((group) => selectedNames.has(normalizedGroupName(group.name)));
  if (selected.length < 2) throw new Error("Select at least two purchase orders to combine.");
  if (selected.length !== selectedNames.size) {
    throw new Error("One or more selected purchase orders are no longer available. Preview the workbook again.");
  }

  const combinedNameKey = normalizedGroupName(combinedName);
  const conflictsWithUnselected = groups.some((group) => (
    !selectedNames.has(normalizedGroupName(group.name))
    && normalizedGroupName(group.name) === combinedNameKey
  ));
  if (conflictsWithUnselected) {
    throw new Error("Another purchase order already uses that title. Select it too or enter a different title.");
  }

  const firstSelectedIndex = groups.findIndex((group) => selectedNames.has(normalizedGroupName(group.name)));
  const combined: CommitmentMakerGroup = {
    name: combinedName,
    lineItems: consolidateCommitmentMakerLineItems(selected.flatMap((group) => group.lineItems), { combineDifferentUnitCosts: true }),
  };
  const result: CommitmentMakerGroup[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    if (index === firstSelectedIndex) result.push(combined);
    if (!selectedNames.has(normalizedGroupName(groups[index].name))) result.push(groups[index]);
  }
  return result;
}

export type CommitmentMakerWbsCandidate = {
  id: string;
  flatCode: string;
  costCode: string;
  costType: string;
};

export type CommitmentMakerParseResult = {
  headerRowIndex: number;
  groups: CommitmentMakerGroup[];
  sourceRowCount: number;
  skippedRows: number;
  warnings: string[];
};

const COLUMN_ALIASES = {
  costCode: ["Budget Code", "Cost Code"],
  costType: ["Cost Type", "Cost Code Type"],
  description: ["Cost Catalog Item", "Description", "Cost item", "Cost Name"],
  quantity: ["Quantity", "Total Quantity"],
  uom: ["UoM (Quantity)", "UoM", "UOM", "Unit of Measure"],
  unitCost: ["Unit Cost", "Unit Price", "Total Cost"],
} as const;

function text(value: CommitmentMakerCell): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function normalizeHeader(value: CommitmentMakerCell): string {
  return text(value)
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findHeaderIndex(headers: CommitmentMakerCell[], aliases: readonly string[]): number {
  const normalizedHeaders = headers.map((value) => text(value).toLowerCase());
  const normalizedAliases = aliases.map((value) => value.toLowerCase());

  for (const alias of normalizedAliases) {
    const exact = normalizedHeaders.findIndex((header) => header === alias);
    if (exact !== -1) return exact;
  }
  for (const alias of normalizedAliases) {
    const fuzzy = normalizedHeaders.findIndex((header) => header.includes(alias));
    if (fuzzy !== -1) return fuzzy;
  }
  return -1;
}

function findQuantityUomColumnIndex(headers: CommitmentMakerCell[]): number {
  const normalized = headers.map(normalizeHeader);
  const hasQuantity = (header: string) => header.includes("quantity") || header.includes("qty");
  const hasUom = (header: string) =>
    header.includes("uom") || header === "u m" || header.includes("unit of measure");

  let index = normalized.findIndex((header) =>
    ["uom quantity", "quantity uom", "uom qty", "qty uom"].includes(header)
  );
  if (index !== -1) return index;
  index = normalized.findIndex((header) => hasUom(header) && hasQuantity(header) && !header.includes("labor"));
  if (index !== -1) return index;
  index = normalized.findIndex(
    (header) => header.includes("unit of measure") && hasQuantity(header) && !header.includes("labor")
  );
  if (index !== -1) return index;
  index = normalized.findIndex(
    (header) => ["uom", "u m", "unit of measure"].includes(header) && !header.includes("labor")
  );
  if (index !== -1) return index;
  return normalized.findIndex((header) => hasUom(header) && !header.includes("labor"));
}

function findHeaderRowIndex(rows: CommitmentMakerCell[][]): number {
  let bestIndex = -1;
  let bestScore = 0;
  const inspectCount = Math.min(rows.length, 25);

  for (let index = 0; index < inspectCount; index += 1) {
    const headers = (rows[index] || []).map(normalizeHeader);
    let score = 0;
    if (headers.some((header) => header.includes("uom") || header === "u m" || header.includes("unit of measure"))) score += 4;
    if (headers.some((header) => header.includes("quantity") || header.includes("qty"))) score += 4;
    if (headers.some((header) => header.includes("description") || header.includes("cost catalog item") || header === "cost item" || header.includes("cost name"))) score += 3;
    if (headers.some((header) => header.includes("cost code") || header.includes("budget code"))) score += 3;
    if (headers.some((header) => header.includes("unit cost") || header.includes("unit price") || header.includes("total cost") || header.includes("subtotal item cost"))) score += 2;
    if (headers.some((header) => header.includes("cost type"))) score += 1;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }

  return bestScore >= 8 ? bestIndex : -1;
}

function rowHasMixedMarker(row: CommitmentMakerCell[], preferredIndex: number): boolean {
  if (preferredIndex !== -1 && text(row[preferredIndex]).toLowerCase() === "mixed") return true;
  return row.some((value) => text(value).toLowerCase() === "mixed");
}

function parsePositiveNumber(value: CommitmentMakerCell): number | null {
  const parsed = Number.parseFloat(text(value).replace(/[^0-9.-]+/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function suffixDescription(description: string, originalBudgetCode: string): string {
  const upper = originalBudgetCode.toUpperCase();
  if (upper.includes("SOG")) return `${description} - SOG`;
  if (upper.includes("SITE")) return `${description} - Site`;
  if (upper.includes("WALL")) return `${description} - Wall`;
  if (upper.includes("FOUNDATION")) return `${description} - Foundation`;
  return description;
}

function normalizeUom(value: CommitmentMakerCell): string {
  const normalized = text(value).toLowerCase();
  if (normalized === "cu yd") return "cy";
  if (normalized === "sq ft") return "sf";
  return text(value);
}

function safeGroupName(value: CommitmentMakerCell, fallback: string): string {
  return text(value) || fallback;
}

/**
 * Estimate exports can contain a one-cent Over/Under row whose only purpose is
 * to reconcile the estimate with its contract total. It is not real PO scope
 * and must never become a commitment line item.
 */
export function isCommitmentMakerEstimateMatchingLine(
  costCodeValue: unknown,
  descriptionValue: unknown,
): boolean {
  const costCode = String(costCodeValue ?? "").substring(0, 12).trim();
  const description = String(descriptionValue ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const describesEstimateMatching =
    description.includes("match estimate") ||
    description.includes("match the estimate");

  return describesEstimateMatching || (
    costCode === "90-100-10-10" &&
    (description.includes("over under") || description.includes("contract line"))
  );
}

export function isCommitmentMakerExcludedLine(
  costCodeValue: unknown,
  descriptionValue: unknown,
): boolean {
  const costCode = String(costCodeValue ?? "").substring(0, 12).trim();
  const description = String(descriptionValue ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return costCode === "90-100-10-10"
    || /\boverhead(?: and)? profit\b/.test(description)
    || /(?:^|\s)shop draw/.test(description);
}

/**
 * Ports the production converter's "New Commitment with Labor - Split by Groups"
 * transformation. The caller is responsible for turning an XLSX sheet into a
 * two-dimensional value array.
 */
export function parseCommitmentMakerRows(
  rows: CommitmentMakerCell[][],
  options: { fallbackGroupName?: string } = {}
): CommitmentMakerParseResult {
  if (!Array.isArray(rows) || rows.length < 2) {
    throw new Error("The selected sheet does not contain enough rows to import.");
  }

  const headerRowIndex = findHeaderRowIndex(rows);
  if (headerRowIndex === -1) {
    throw new Error("Could not find the estimate header row in the selected sheet.");
  }

  const headers = rows[headerRowIndex] || [];
  const uomMarkerIndex = findQuantityUomColumnIndex(headers);
  if (uomMarkerIndex === -1) {
    throw new Error("Could not find the UoM (Quantity) column.");
  }

  const indices = {
    costCode: findHeaderIndex(headers, COLUMN_ALIASES.costCode),
    description: findHeaderIndex(headers, COLUMN_ALIASES.description),
    quantity: findHeaderIndex(headers, COLUMN_ALIASES.quantity),
    uom: findHeaderIndex(headers, COLUMN_ALIASES.uom),
    unitCost: findHeaderIndex(headers, COLUMN_ALIASES.unitCost),
  };
  // Optional: estimate exports that carry a Cost Type column drive the budget-code type per line.
  const costTypeIndex = findHeaderIndex(headers, COLUMN_ALIASES.costType);
  const missing = Object.entries(indices)
    .filter(([, index]) => index === -1)
    .map(([field]) => field);
  if (missing.length > 0) {
    throw new Error(`Missing required estimate column(s): ${missing.join(", ")}.`);
  }

  type RawGroup = { name: string; rows: CommitmentMakerCell[][] };
  const detectedGroups: RawGroup[] = [];
  let currentGroup: RawGroup | null = null;
  for (let index = headerRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] || [];
    if (rowHasMixedMarker(row, uomMarkerIndex)) {
      if (currentGroup) detectedGroups.push(currentGroup);
      currentGroup = {
        name: safeGroupName(row[0], `Group ${detectedGroups.length + 1}`),
        rows: [],
      };
    } else if (currentGroup) {
      currentGroup.rows.push(row);
    }
  }
  if (currentGroup) detectedGroups.push(currentGroup);

  const fallbackGroupName = safeGroupName(options.fallbackGroupName, "All Items");
  if (detectedGroups.length === 0) {
    detectedGroups.push({ name: fallbackGroupName, rows: rows.slice(headerRowIndex + 1) });
  }

  // Repeated group headers become one PO because the title/business key is the group name.
  const mergedGroups = new Map<string, RawGroup>();
  for (const group of detectedGroups) {
    const key = group.name.toLowerCase().replace(/\s+/g, " ").trim();
    const existing = mergedGroups.get(key);
    if (existing) existing.rows.push(...group.rows);
    else mergedGroups.set(key, { name: group.name, rows: [...group.rows] });
  }

  let skippedRows = 0;
  const warnings: string[] = [];
  const groups: CommitmentMakerGroup[] = [];
  for (const group of mergedGroups.values()) {
    const parsedLineItems: CommitmentMakerLineItem[] = [];
    const measures: ProductionQuantity[] = [];
    for (const row of group.rows) {
      const originalBudgetCode = text(row[indices.costCode]);
      const costCode = originalBudgetCode.substring(0, 12).trim();
      let description = text(row[indices.description]);
      const quantity = parsePositiveNumber(row[indices.quantity]);
      let uom = normalizeUom(row[indices.uom]);
      const hourly = ["hr", "hrs", "hour", "hours"].includes(uom.toLowerCase());
      const management = `${description} ${originalBudgetCode}`.toLowerCase().includes("management");
      const unitCost = hourly ? 0 : parsePositiveNumber(row[indices.unitCost]);

      if (
        isCommitmentMakerEstimateMatchingLine(costCode, description)
        || isCommitmentMakerExcludedLine(costCode, description)
      ) {
        skippedRows += 1;
        continue;
      }

      // Exported takeoff rows have no assigned budget code or price. Keep
      // priced SF forms, labor, equipment and supplies on their normal path.
      const measureUnit = productionUnit(uom);
      if (measureUnit && description && quantity && !/^\s*-/.test(text(row[indices.quantity]))
        && !originalBudgetCode.replace(/[*.\s-]/g, "") && !unitCost) {
        measures.push({ uom: measureUnit, quantity });
        continue;
      }

      if (
        !costCode ||
        !description ||
        !quantity ||
        uom.toLowerCase() === "mixed" ||
        (hourly && management) ||
        (!hourly && unitCost === null)
      ) {
        skippedRows += 1;
        continue;
      }

      if (hourly) uom = "hours";
      description = suffixDescription(description, originalBudgetCode);
      const columnType = costTypeIndex === -1 ? "" : normalizeCommitmentMakerCostType(row[costTypeIndex]);
      const concreteCode = isCommitmentMakerCubicYard(uom) && /^\.CON\b/i.test(originalBudgetCode.slice(costCode.length));
      parsedLineItems.push({
        costCode,
        costType: columnType || (concreteCode ? "CON" : COMMITMENT_MAKER_COST_TYPE),
        description,
        quantity,
        uom,
        unitCost: Math.round((unitCost || 0) * 100) / 100,
        subtotalOverride: null,
      });
    }

    const lineItems = consolidateCommitmentMakerLineItems(parsedLineItems);
    if (lineItems.length === 0) warnings.push(`Group "${group.name}" has no importable line items.`);
    const parsedGroup = { name: group.name, lineItems };
    addProductionTracking(parsedGroup, measures, warnings);
    groups.push(parsedGroup);
  }

  if (groups.length === 0) throw new Error("No commitment groups were found in the selected sheet.");

  return {
    headerRowIndex,
    groups,
    sourceRowCount: Math.max(0, rows.length - headerRowIndex - 1),
    skippedRows,
    warnings,
  };
}

export function normalizeCommitmentMakerVendorName(value: unknown): string {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(limited liability company|llc|incorporated|inc|corporation|corp|company|co)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function commitmentMakerProjectIdFromSearch(search: string): string {
  const params = new URLSearchParams(search);
  const projectId = String(params.get("projectId") || params.get("project_id") || "").trim();
  return /^\d+$/.test(projectId) ? projectId : "";
}

function canonicalCostType(value: unknown): string {
  const normalized = String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  if (["L", "LAB", "LABOR"].includes(normalized)) return "L";
  if (["M", "MAT", "MATERIAL", "MATERIALS"].includes(normalized)) return "M";
  if (["E", "EQUIP", "EQUIPMENT"].includes(normalized)) return "E";
  if (["S", "SUB", "SUBCONTRACT", "SUBCONTRACTOR", "SUBCONTRACTORS"].includes(normalized)) return "S";
  if (["C", "COMMITMENT", "COMMITMENTS"].includes(normalized)) return "C";
  if (["CON", "CONC", "CONCRETE"].includes(normalized)) return "CON";
  if (["O", "OTHER"].includes(normalized)) return "O";
  return normalized;
}

export function normalizeCommitmentMakerCostType(value: unknown): string {
  return canonicalCostType(value);
}

const COMMITMENT_MAKER_FALLBACK_COST_TYPES = ["O", "C"];

export function isCommitmentMakerCubicYard(uom: string): boolean {
  return ["cy", "cuyd", "cubicyard", "cubicyards"].includes(uom.toLowerCase().replace(/[.\s_]+/g, ""));
}

export function commitmentMakerSourceWbsCandidate(
  line: CommitmentMakerLineItem,
): CommitmentMakerWbsCandidate | null {
  if (isCommitmentMakerCubicYard(line.uom)) return null;
  const id = String(line.sourceWbsCodeId || "").trim();
  const costCode = String(line.costCode || "").trim().toUpperCase().split(".")[0];
  const costType = canonicalCostType(line.costType) || COMMITMENT_MAKER_COST_TYPE;
  if (!id || !costCode) return null;
  return {
    id,
    flatCode: `${costCode}.${costType}`,
    costCode,
    costType,
  };
}

/**
 * Prefer the converter's requested cost type when it exists. When the project
 * does not carry that type for the cost code, prefer the company's Other (`O`)
 * catch-all, then its Commitments (`C`) code. Older projects can carry C alongside
 * equipment/material codes instead of the estimate's subcontract cost type.
 * Each fallback must identify exactly one WBS code.
 * Any other multi-type ambiguity is left unresolved rather than guessed.
 */
export function selectCommitmentMakerWbsCandidate<T extends CommitmentMakerWbsCandidate>(
  candidates: T[],
  requestedCostType: string,
  sourceWbsCodeId?: string | null,
  uom?: string,
): T | null {
  const requested = canonicalCostType(requestedCostType);
  if (isCommitmentMakerCubicYard(uom || "")) {
    const suffixes = requested === "CON" ? [".CON", ".M"] : [".M", ".CON"];
    for (const suffix of suffixes) {
      const matches = candidates.filter(candidate => candidate.flatCode.trim().toUpperCase().endsWith(suffix));
      if (matches.length) return matches.length === 1 ? matches[0] : null;
    }
    return null;
  }
  const sourceId = String(sourceWbsCodeId || "").trim();
  if (sourceId) {
    const sourceMatch = candidates.find((candidate) => String(candidate.id) === sourceId);
    if (sourceMatch) return sourceMatch;
  }
  const typed = candidates.filter((candidate) => canonicalCostType(candidate.costType) === requested);
  if (typed.length === 1) return typed[0];
  if (typed.length > 1) return null;
  // Laser screeding must retain its dedicated budget assignment.
  if (requested === "LS") return null;
  if (candidates.length === 1) return candidates[0];
  for (const costType of COMMITMENT_MAKER_FALLBACK_COST_TYPES) {
    const fallback = candidates.filter((candidate) => canonicalCostType(candidate.costType) === costType);
    if (fallback.length > 0) return fallback.length === 1 ? fallback[0] : null;
  }
  return null;
}

export function planNextPurchaseOrderNumbers(existingNumbers: unknown[], count: number): string[] {
  const values = existingNumbers
    .map((value) => String(value ?? "").trim())
    .filter(Boolean);
  const numeric = values.filter((value) => /^\d+$/.test(value));
  let sequence = numeric;
  let prefix = "";

  // Preserve a consistent PO prefix (for example PO-001) when a project has no
  // plain-numeric PO sequence.
  if (sequence.length === 0) {
    const byPrefix = new Map<string, string[]>();
    for (const value of values) {
      const match = value.match(/^(.*?)(\d+)$/);
      if (!match) continue;
      byPrefix.set(match[1], [...(byPrefix.get(match[1]) || []), match[2]]);
    }
    const selected = [...byPrefix.entries()].sort(
      (left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0])
    )[0];
    if (selected) {
      [prefix, sequence] = selected;
    }
  }

  const max = sequence.reduce((current, value) => Math.max(current, Number.parseInt(value, 10)), 0);
  const width = Math.max(3, ...sequence.map((value) => value.length));
  return Array.from({ length: Math.max(0, count) }, (_, index) =>
    `${prefix}${String(max + index + 1).padStart(width, "0")}`
  );
}
