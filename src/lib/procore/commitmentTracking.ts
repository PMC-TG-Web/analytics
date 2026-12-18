import type { CommitmentMakerGroup, CommitmentMakerLineItem } from "./commitmentMaker";

export const TRACKING_PREFIX = "Production Qty - ";
export const TRACKING_COST_CODE = "01-300-10-90";
export const TRACKING_COST_TYPE = "O";
export const TRACKING_BUDGET_CODE = `${TRACKING_COST_CODE}.${TRACKING_COST_TYPE}`;

export type ProductionQuantity = { quantity: number; uom: "sf" | "lf" | "ea" };

export function productionUnit(unit: string): ProductionQuantity["uom"] | null {
  const key = unit.toLowerCase().replace(/[.\s_]+/g, "");
  if (["sf", "sqft", "squarefeet", "squarefoot"].includes(key)) return "sf";
  if (["ft", "lf", "lnft", "linft", "linearfeet", "linearfoot"].includes(key)) return "lf";
  if (["ea", "each", "count"].includes(key)) return "ea";
  return null;
}

export function isProductionTrackingLine(line: {
  description?: string | null; uom?: string | null; costCode?: string | null;
}) {
  return line.costCode?.trim().split(".")[0] === TRACKING_COST_CODE
    && Boolean(line.description?.trim().startsWith(TRACKING_PREFIX) && productionUnit(line.uom || ""));
}

// Round the estimate's six-place input before adding the displayed rows.
// Intermediate binary sums like 1.005 must still round to 1.01.
function hundredths(value: number) {
  return Math.round(Math.round(value * 1_000_000) / 10_000);
}

// Only read the original scope's leading quantity. Later numbers can be
// slab thicknesses, footing sizes or incidental counts such as "(2 Each)".
function titleQuantity(title: string): ProductionQuantity | undefined {
  const match = /^(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(.*)$/.exec(title.trim());
  if (!match) return;
  const quantity = hundredths(Number(match[1].replaceAll(",", "") + (match[2] || ""))) / 100;
  if (!Number.isFinite(quantity) || quantity <= 0) return;
  const unit = /^(sq\.?\s*ft|square\s*(?:feet|foot)|sf|l(?:n|in)\.?\s*ft|linear\s*(?:feet|foot)|lf|ft|each|ea|count)\b/i.exec(match[3]);
  const uom = unit && productionUnit(unit[1]);
  if (uom) return { quantity, uom };
  // The estimating convention for counts is "2 - CF5.5 Column Footings".
  if (!match[2] && /^[-–—]\s+[A-Za-z]/.test(match[3])) return { quantity, uom: "ea" };
}

/** Capture each displayed Quantity before combining POs. Incidental perimeter
 * measurements in an area group must not be added to the installed area. */
export function addProductionTracking(group: CommitmentMakerGroup, measures: ProductionQuantity[], warnings: string[]) {
  if (!group.lineItems.length || group.lineItems.some(isProductionTrackingLine)) return;
  const uom = (["sf", "lf", "ea"] as const).find(unit => measures.some(m => m.uom === unit));
  let production: ProductionQuantity | undefined;
  if (uom) {
    const total = measures.filter(m => m.uom === uom)
      .reduce((sum, m) => sum + hundredths(m.quantity), 0);
    if (total > 0) production = { uom, quantity: total / 100 };
  } else {
    // A subcontract-only scope can have a Quantity but no takeoff. Equipment,
    // purchased parts, labor and incidental pumping are not installed units.
    const scope = group.lineItems.filter(line => line.costType === "S" && line.quantity > 0
      && productionUnit(line.uom) && /\bsubcontractor\b/i.test(line.description));
    if (scope.length === 1) {
      production = { quantity: hundredths(scope[0].quantity) / 100, uom: productionUnit(scope[0].uom)! };
    }
  }
  if (!production?.quantity) production = titleQuantity(group.name);
  if (!production) {
    warnings.push(`No production quantity for "${group.name}". Check the estimate measurement or start the group title with a quantity and SF, LF or EA.`);
    return;
  }
  const tracking: CommitmentMakerLineItem = {
    costCode: TRACKING_COST_CODE, costType: TRACKING_COST_TYPE,
    description: TRACKING_PREFIX + group.name, ...production, unitCost: 0, subtotalOverride: 0,
  };
  group.lineItems.push(tracking);
}
