import { commitmentMakerCreationBatch, CommitmentMakerBatchPending } from '@/lib/commitmentMakerCreationBatch';
import { withCommitmentMakerProcoreConnection } from '@/lib/procoreConnection';
import { getCommitmentMakerProcoreToken } from '@/lib/procoreCommitmentMakerAuth';
import { createHash } from "node:crypto";
import { primaryEstimateCreationStatus } from "@/lib/commitmentMakerCreationStatus";

import { NextRequest, NextResponse } from "next/server";
import { acquireProcoreRequestPermit, completeProcoreRequestPermit } from "@/lib/procoreRequestGate";
import { readCommitmentMakerWbs } from "@/lib/procoreWbsCache";
import { isProductionTrackingLine, TRACKING_BUDGET_CODE } from "@/lib/procore/commitmentTracking";
import { prepareTrackingCode } from "@/lib/procore/commitmentTrackingSetup";
import { primaryCommitmentEstimateSummary, readPrimaryCommitmentEstimate } from "@/lib/procoreCommitmentMakerEstimateSource";
import { EstimateReadPending } from "@/lib/procoreCommitmentEstimateRead";
import { applyPrimaryEstimateCombinations, parsePrimaryCommitmentEstimate, primaryEstimateLineDescription, PrimaryEstimateError } from "@/lib/procore/commitmentMakerEstimate";
import { claimPrimaryEstimateImport, primaryEstimateImportBlock, readPrimaryEstimateImport, savePrimaryEstimateImport, resetPrimaryEstimateGrouping, verifyDeletedEstimateTargets, releaseDeletedEstimateImport } from "@/lib/procoreCommitmentMakerEstimateImport";
import * as XLSX from "xlsx";

import { prisma } from "@/lib/prisma";
import { validateCsrfRequest } from "@/lib/csrfProtection";
import {
  procoreConfig,
} from "@/lib/procore";
import {
  COMMITMENT_MAKER_COST_TYPE,
  COMMITMENT_MAKER_VENDOR_NAME,
  commitmentMakerLineCreatePayload,
  commitmentMakerLineAmount,
  commitmentMakerOwnedLineItemsFromAudit,
  isCommitmentMakerCubicYard,
  commitmentMakerSourceWbsCandidate,
  commitmentMakerVendorIsAssignedToProject,
  combineApprovedChangeOrderLines,
  consolidateCommitmentMakerLineItems,
  isCommitmentMakerExcludedLine,
  isCommitmentMakerEstimateMatchingLine,
  normalizeCommitmentMakerCostType,
  normalizeCommitmentMakerVendorName,
  parseCommitmentMakerRows,
  planNextPurchaseOrderNumbers,
  selectCommitmentMakerWbsCandidate,
  type CommitmentMakerGroup,
  type CommitmentMakerLineItem,
  type CommitmentMakerOwnedLineItem,
} from "@/lib/procore/commitmentMaker";
import {
  approvedChangeOrderCommitmentGroup,
  commitmentMakerChangeOrderReferenceNumber,
  commitmentMakerChangeOrderSourceAliases,
  enrichApprovedChangeOrderLinesFromEstimate,
  isAvailableApprovedPotentialChangeOrder,
  selectExistingChangeOrderPurchaseOrder,
} from "@/lib/procore/commitmentMakerChangeOrders";
import { getCurrentUserEmail } from "@/lib/requestUser";
import { procoreBackgroundReserve } from "@/lib/procoreRateLimit";
import { recordProcoreQuotaObservation } from "@/lib/procoreQuotaControl";
import {
  commitmentMakerProcoreJson as procoreJson,
  CommitmentMakerRateLimitError,
  withCommitmentMakerProcoreClient,
  type CommitmentMakerProcoreResponse as ProcoreResponse,
} from "@/lib/procoreCommitmentMakerClient";
import {
  COMMITMENT_MAKER_ACCESS_HEADER,
  COMMITMENT_MAKER_PROJECT_HEADER,
  verifyCommitmentMakerAccessToken,
} from "@/lib/commitmentMakerAccess";
import {
  type CommitmentMakerChangeOrderContext,
} from "@/lib/procoreCommitmentMakerTasks";
import { enqueueCommitmentMakerTasks } from "@/lib/procoreCommitmentMakerTaskQueue";
import {
  claimCommitmentMakerChangeOrder,
  claimCommitmentMakerChangeOrderRemoval,
  claimCommitmentMakerChangeOrderRemovalRecovery,
  CommitmentMakerChangeOrderClaimError,
  completeCommitmentMakerChangeOrderClaim,
  completeCommitmentMakerChangeOrderRemoval,
  completeCommitmentMakerChangeOrderRemovalRecovery,
  failCommitmentMakerChangeOrderClaim,
  failCommitmentMakerChangeOrderRemoval,
  getCommitmentMakerChangeOrderRemovalTarget,
  inspectCommitmentMakerChangeOrderClaim,
  markCommitmentMakerChangeOrderClaimUncertain,
  markCommitmentMakerChangeOrderRemovalUncertain,
  setCommitmentMakerChangeOrderTarget,
} from "@/lib/procoreCommitmentMakerChangeOrderClaims";

export const dynamic = "force-dynamic";
const COMBINED_CO_FINGERPRINT_PREFIX = "combined-co:";

type UnknownRecord = Record<string, unknown>;
type ApprovedChangeOrder = CommitmentMakerChangeOrderContext & {
  contractId: string;
  status: string;
  updatedAt: string;
  sourceKind: "change_order_package" | "potential_change_order";
  containedPotentialChangeOrderIds: string[];
};
type CommitmentTarget = "new_purchase_order" | "existing_purchase_order";

const MAX_WORKBOOK_BYTES = 15 * 1024 * 1024;
const MAX_GROUPS = 100;
const MAX_LINE_ITEMS = 5_000;
const PROJECT_BUDGET_CODE_HELP = "Check the project's Budget in Procore. If you changed the budget code in Estimating, send the updated estimate to the budget again; changing the estimate alone does not update the project budget. Confirm the required code is in the project budget, then preview again.";

class ProcoreMutationOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcoreMutationOutcomeUnknownError";
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function readId(record: unknown): string {
  if (!isRecord(record)) return "";
  return readText(record.id ?? (isRecord(record.data) ? record.data.id : ""));
}

function unwrapData(value: unknown): unknown {
  if (!isRecord(value)) return value;
  return value.data ?? value;
}

function asArray(value: unknown, keys: string[]): UnknownRecord[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const key of keys) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate.filter(isRecord);
    if (isRecord(candidate)) {
      const nested = asArray(candidate, keys);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

function upstreamError(response: ProcoreResponse): string {
  const detail = JSON.stringify(response.payload);
  return detail && detail !== "{}" ? `: ${detail.slice(0, 2_000)}` : "";
}

function withProcoreClient<T>(operation: () => Promise<T>) {
  return withCommitmentMakerProcoreConnection(() => withCommitmentMakerProcoreClient({
    apiUrl: procoreConfig.apiUrl,
    reserve: procoreBackgroundReserve(process.env.PROCORE_API_BACKGROUND_RESERVE),
    observeQuota: (companyId, observation) => recordProcoreQuotaObservation({ companyId, observation }),
    acquirePermit: (companyId) => acquireProcoreRequestPermit(companyId, "interactive"),
    completePermit: completeProcoreRequestPermit,
  }, operation));
}

function rateLimitResponse(error: CommitmentMakerRateLimitError) {
  return NextResponse.json({
    success: false,
    rateLimited: true,
    retryable: true,
    rateLimitUntil: error.rateLimitUntil,
    error: `${error.message} Wait until the rate limit resets, then preview again to continue.`,
  }, {
    status: 429,
    headers: { "Retry-After": String(Math.max(1, Math.ceil((Date.parse(error.rateLimitUntil) - Date.now()) / 1_000))) },
  });
}

function rejectedMutation(action: string, response: ProcoreResponse): Error {
  if (response.status === 504) {
    return new ProcoreMutationOutcomeUnknownError(
      `${action} was not confirmed before the Procore timeout. Procore may still have applied it. Wait five minutes, refresh the preview, and retry only if Commitment Maker still shows the change order as available.`,
    );
  }
  return new Error(`${action} (${response.status}): ${JSON.stringify(response.payload)}`);
}

async function fetchPaged(params: {
  accessToken: string;
  companyId: string;
  keys: string[];
  pathForPage: (page: number) => string;
  maxPages?: number;
}): Promise<UnknownRecord[]> {
  const records: UnknownRecord[] = [];
  const maxPages = params.maxPages || 50;
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await procoreJson({
      path: params.pathForPage(page),
      accessToken: params.accessToken,
      companyId: params.companyId,
    });
    if (!response.ok) {
      throw new Error(`Procore API ${response.status} while reading ${response.path}.`);
    }
    const pageRecords = asArray(response.payload, params.keys);
    records.push(...pageRecords);
    if (pageRecords.length < 100) break;
  }
  return records;
}

async function fetchCompanyVendors(accessToken: string, companyId: string): Promise<UnknownRecord[]> {
  const paths = [
    (page: number) => `/rest/v1.0/vendors?company_id=${encodeURIComponent(companyId)}&page=${page}&per_page=100`,
    (page: number) => `/rest/v1.0/companies/${encodeURIComponent(companyId)}/vendors?page=${page}&per_page=100`,
  ];
  let lastError: unknown = null;
  for (const pathForPage of paths) {
    try {
      const records = await fetchPaged({
        accessToken,
        companyId,
        keys: ["vendors", "data"],
        pathForPage,
      });
      if (records.length > 0) return records;
    } catch (error) {
      if (error instanceof CommitmentMakerRateLimitError) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return [];
}

async function fetchProjectVendors(
  accessToken: string,
  companyId: string,
  projectId: string
): Promise<UnknownRecord[]> {
  const versions = ["v1.1", "v1.0"];
  let lastError: unknown = null;
  for (const version of versions) {
    try {
      return await fetchPaged({
        accessToken,
        companyId,
        keys: ["vendors", "data"],
        pathForPage: (page) =>
          `/rest/${version}/projects/${encodeURIComponent(projectId)}/vendors?page=${page}&per_page=100`,
      });
    } catch (error) {
      if (error instanceof CommitmentMakerRateLimitError) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return [];
}

async function fetchCommitments(
  accessToken: string,
  companyId: string,
  projectId: string
): Promise<UnknownRecord[]> {
  return fetchPaged({
    accessToken,
    companyId,
    keys: ["data", "commitment_contracts"],
    pathForPage: (page) =>
      `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(
        projectId
      )}/commitment_contracts?page=${page}&per_page=100&view=extended`,
  });
}

function approvedChangeOrder(record: UnknownRecord, fallbackContractId = ""): ApprovedChangeOrder | null {
  const status = readText(record.status).toLowerCase();
  const packageId = readId(record);
  if (status !== "approved" || !packageId) return null;
  const rawAmount = Number(record.grand_total ?? record.amount ?? record.value);
  return {
    packageId,
    contractId: readText(record.contract_id ?? fallbackContractId),
    number: readText(record.number),
    title: readText(record.title) || `Change Order ${readText(record.number) || packageId}`,
    status,
    amount: Number.isFinite(rawAmount) ? rawAmount : null,
    updatedAt: readText(record.updated_at ?? record.reviewed_at ?? record.created_at),
    sourceKind: "change_order_package",
    containedPotentialChangeOrderIds: [],
  };
}

function approvedPotentialChangeOrder(record: UnknownRecord): ApprovedChangeOrder | null {
  const status = readText(record.status).toLowerCase();
  const packageId = readId(record);
  if (!isAvailableApprovedPotentialChangeOrder(record)) return null;
  const rawAmount = Number(record.grand_total ?? record.amount ?? record.value);
  return {
    packageId,
    contractId: readText(record.contract_id),
    number: readText(record.number),
    title: readText(record.title) || `Change Order ${readText(record.number) || packageId}`,
    status,
    amount: Number.isFinite(rawAmount) ? rawAmount : null,
    updatedAt: readText(record.updated_at ?? record.reviewed_at ?? record.created_at),
    sourceKind: "potential_change_order",
    containedPotentialChangeOrderIds: [],
  };
}

async function fetchApprovedChangeOrdersFromDatabase(
  companyId: string,
  projectId: string,
): Promise<ApprovedChangeOrder[]> {
  const rows = await prisma.procoreChangeOrderPackage.findMany({
    where: {
      companyId,
      projectId,
      status: { equals: "approved", mode: "insensitive" },
    },
    select: {
      packageId: true,
      contractId: true,
      number: true,
      title: true,
      status: true,
      amount: true,
      sourceUpdatedAt: true,
    },
    orderBy: [{ number: "asc" }, { title: "asc" }],
  });
  return rows.map((record) => ({
    packageId: record.packageId,
    contractId: record.contractId,
    number: record.number || "",
    title: record.title || `Change Order ${record.number || record.packageId}`,
    status: String(record.status || "approved").toLowerCase(),
    amount: record.amount === null ? null : Number(record.amount),
    updatedAt: record.sourceUpdatedAt?.toISOString() || "",
    sourceKind: "change_order_package" as const,
    containedPotentialChangeOrderIds: [],
  }));
}

async function fetchApprovedPotentialChangeOrdersFromDatabase(
  companyId: string,
  projectId: string,
): Promise<ApprovedChangeOrder[]> {
  const rows = await prisma.procorePotentialChangeOrder.findMany({
    where: {
      companyId,
      projectId,
      packageId: null,
      status: { equals: "approved", mode: "insensitive" },
    },
    select: {
      changeOrderId: true,
      contractId: true,
      number: true,
      title: true,
      status: true,
      amount: true,
      sourceUpdatedAt: true,
      payload: true,
    },
    orderBy: [{ number: "asc" }, { title: "asc" }],
  });
  return rows
    .map((record) => approvedPotentialChangeOrder({
      ...(isRecord(record.payload) ? record.payload : {}),
      id: record.changeOrderId,
      contract_id: record.contractId,
      number: record.number,
      title: record.title,
      status: record.status || "approved",
      amount: record.amount === null ? null : Number(record.amount),
      updated_at: record.sourceUpdatedAt?.toISOString(),
    }))
    .filter((record): record is ApprovedChangeOrder => Boolean(record));
}

async function fetchApprovedChangeOrdersFromAllDatabaseSources(companyId: string, projectId: string) {
  const [packages, potentialChangeOrders] = await Promise.all([
    fetchApprovedChangeOrdersFromDatabase(companyId, projectId),
    fetchApprovedPotentialChangeOrdersFromDatabase(companyId, projectId),
  ]);
  return [...packages, ...potentialChangeOrders]
    .sort((left, right) => `${left.number} ${left.title}`.localeCompare(`${right.number} ${right.title}`));
}

async function fetchExistingPurchaseOrdersFromDatabase(companyId: string, projectId: string) {
  const [rows, projectVendors, companyVendors] = await Promise.all([
    prisma.purchaseOrderContract.findMany({
      where: {
        procoreCompanyId: companyId,
        procoreProjectId: projectId,
        procoreId: { not: null },
        procoreDeletedAt: null,
      },
      select: {
        procoreId: true,
        number: true,
        title: true,
        status: true,
        vendorId: true,
        vendorName: true,
      },
      orderBy: [{ number: "asc" }, { title: "asc" }],
    }),
    prisma.procoreProjectVendor.findMany({
      where: { companyId, projectId, softDeleted: false },
      select: { procoreVendorId: true, name: true, abbreviatedName: true },
    }),
    prisma.procore_company_vendors_live.findMany({
      where: { company_id: companyId },
      select: { vendor_id: true, name: true },
    }),
  ]);
  const vendorNames = new Map([
    ...companyVendors.map((vendor) => [vendor.vendor_id, vendor.name || ""] as const),
    ...projectVendors.map((vendor) => [
      vendor.procoreVendorId,
      vendor.name || vendor.abbreviatedName || "",
    ] as const),
  ]);
  return rows
    .map((record) => ({
      id: record.procoreId || "",
      number: record.number || "",
      title: record.title || "",
      status: record.status || "",
      vendorId: record.vendorId || "",
      vendorName: record.vendorName || vendorNames.get(record.vendorId || "") || "",
    }))
    .filter((commitment) => (
      commitment.id
      && normalizeCommitmentMakerVendorName(commitment.vendorName)
        === normalizeCommitmentMakerVendorName(COMMITMENT_MAKER_VENDOR_NAME)
    ));
}

async function fetchCommitmentMakerPlanDataFromDatabase(companyId: string, projectId: string) {
  const [companyVendorRows, projectVendorRows, commitmentRows, budgetRows] = await Promise.all([
    prisma.procore_company_vendors_live.findMany({
      where: { company_id: companyId },
      select: { vendor_id: true, name: true, payload: true },
    }),
    prisma.procoreProjectVendor.findMany({
      where: { companyId, projectId, softDeleted: false },
      select: { procoreVendorId: true, name: true, abbreviatedName: true, payload: true },
    }),
    prisma.purchaseOrderContract.findMany({
      where: {
        procoreCompanyId: companyId,
        procoreProjectId: projectId,
        procoreId: { not: null },
        procoreDeletedAt: null,
      },
      select: {
        procoreId: true,
        number: true,
        title: true,
        status: true,
        vendorId: true,
        vendorName: true,
        customFields: true,
      },
    }),
    prisma.budgetLineItem.findMany({
      where: { companyId, projectId, sourceMissingAt: null },
      select: {
        budgetLineItemId: true,
        costCode: true,
        lineItemType: true,
        wbsCodeId: true,
        payload: true,
      },
    }),
  ]);
  const companyVendorNames = new Map(companyVendorRows.map((vendor) => [vendor.vendor_id, vendor.name || ""]));
  const commitments = commitmentRows.map((commitment) => {
    const customFields = isRecord(commitment.customFields) ? commitment.customFields : {};
    return {
      id: commitment.procoreId,
      number: commitment.number,
      title: commitment.title,
      status: commitment.status,
      type: "purchase_order",
      vendor_id: commitment.vendorId,
      vendor_name: commitment.vendorName || companyVendorNames.get(commitment.vendorId || "") || "",
      origin_data: readText(customFields.origin_data ?? customFields.originData),
    };
  });
  const preferredVendorUsage = commitments
    .filter((commitment) => (
      normalizeCommitmentMakerVendorName(commitment.vendor_name)
        === normalizeCommitmentMakerVendorName(COMMITMENT_MAKER_VENDOR_NAME)
    ))
    .map((commitment) => readText(commitment.vendor_id))
    .filter(Boolean)
    .reduce((counts, vendorId) => counts.set(vendorId, (counts.get(vendorId) || 0) + 1), new Map<string, number>());
  const companyVendors = companyVendorRows
    .map((vendor) => {
      const payload = isRecord(vendor.payload) ? vendor.payload : {};
      return {
        ...payload,
        id: vendor.vendor_id,
        name: vendor.name,
        company_vendor: payload.company_vendor === true,
      };
    })
    .sort((left, right) => (
      Number(right.company_vendor === true) - Number(left.company_vendor === true)
      || (preferredVendorUsage.get(readId(right)) || 0) - (preferredVendorUsage.get(readId(left)) || 0)
      || readId(left).localeCompare(readId(right))
    ));
  const projectVendors = projectVendorRows.map((vendor) => ({
    ...(isRecord(vendor.payload) ? vendor.payload : {}),
    id: vendor.procoreVendorId,
    name: vendor.name || vendor.abbreviatedName,
  }));
  const wbsRecords = budgetRows.map((line) => ({
    ...(isRecord(line.payload) ? line.payload : {}),
    id: line.budgetLineItemId,
    wbs_code_id: line.wbsCodeId,
    cost_code_string: line.costCode,
    line_item_type: line.lineItemType,
  }));
  return { companyVendors, projectVendors, commitments, wbsRecords };
}

async function resolveApprovedChangeOrder(params: {
  accessToken: string;
  companyId: string;
  projectId: string;
  packageId: string;
  useLive: boolean;
}): Promise<{ changeOrder: ApprovedChangeOrder; liveLines: UnknownRecord[] | null } | null> {
  const stored = await fetchApprovedChangeOrdersFromAllDatabaseSources(params.companyId, params.projectId);
  const storedMatch = stored.find((record) => record.packageId === params.packageId) || null;
  if (!storedMatch) return null;
  if (!params.useLive) return { changeOrder: storedMatch, liveLines: null };

  // Procore's Show PCO endpoint requires contract_id alongside project_id; omitting it returns 404.
  const path = storedMatch.sourceKind === "potential_change_order"
    ? `/rest/v1.0/potential_change_orders/${encodeURIComponent(storedMatch.packageId)}?project_id=${encodeURIComponent(
        params.projectId
      )}&contract_id=${encodeURIComponent(storedMatch.contractId)}`
    : `/rest/v1.0/change_order_packages/${encodeURIComponent(storedMatch.packageId)}?project_id=${encodeURIComponent(
        params.projectId
      )}&contract_id=${encodeURIComponent(storedMatch.contractId)}`;
  const response = await procoreJson({
    path,
    accessToken: params.accessToken,
    companyId: params.companyId,
  });
  if (!response.ok) {
    throw new Error(`The selected change order could not be verified live (${response.status})${upstreamError(response)}.`);
  }

  const liveRecord = unwrapData(response.payload);
  if (!isRecord(liveRecord)) throw new Error("Procore returned an invalid live change-order record.");
  const liveMatch = storedMatch.sourceKind === "potential_change_order"
    ? approvedPotentialChangeOrder(liveRecord)
    : approvedChangeOrder(liveRecord, storedMatch.contractId);
  if (liveMatch?.packageId !== storedMatch.packageId) return null;
  return {
    changeOrder: liveMatch,
    liveLines: storedMatch.sourceKind === "change_order_package"
      ? asArray(liveRecord, ["line_items", "data"])
      : null,
  };
}

async function resolveChangeOrderSourceAliases(
  companyId: string,
  projectId: string,
  changeOrder: ApprovedChangeOrder,
) {
  const storedPotentialChangeOrders = changeOrder.sourceKind === "change_order_package"
    ? await prisma.procorePotentialChangeOrder.findMany({
        where: { companyId, projectId, packageId: changeOrder.packageId },
        select: { changeOrderId: true },
      })
    : [];
  return commitmentMakerChangeOrderSourceAliases(changeOrder, [
    ...changeOrder.containedPotentialChangeOrderIds,
    ...storedPotentialChangeOrders.map((record) => record.changeOrderId),
  ]);
}

async function fetchApprovedChangeOrderLines(params: {
  accessToken: string;
  companyId: string;
  projectId: string;
  changeOrder: ApprovedChangeOrder;
  useLive?: boolean;
}): Promise<UnknownRecord[]> {
  if (params.changeOrder.sourceKind === "potential_change_order" && params.useLive !== false) {
    return fetchPaged({
      accessToken: params.accessToken,
      companyId: params.companyId,
      keys: ["data", "line_items"],
      pathForPage: (page) =>
        `/rest/v1.0/potential_change_orders/${encodeURIComponent(params.changeOrder.packageId)}/line_items?project_id=${encodeURIComponent(
          params.projectId
        )}&page=${page}&per_page=100`,
    });
  }
  if (params.changeOrder.sourceKind === "potential_change_order") {
    const storedLines = await prisma.procorePotentialChangeOrderLine.findMany({
      where: {
        companyId: params.companyId,
        projectId: params.projectId,
        changeOrderId: params.changeOrder.packageId,
      },
      orderBy: { id: "asc" },
      select: {
        description: true,
        costCode: true,
        wbsCode: true,
        uom: true,
        quantity: true,
        unitCost: true,
        payload: true,
      },
    });
    return storedLines.map((line) => ({
      ...(isRecord(line.payload) ? line.payload : {}),
      description: line.description,
      cost_code_string: line.costCode,
      wbsCode: line.wbsCode,
      uom: line.uom,
      quantity: line.quantity === null ? null : Number(line.quantity),
      unitCost: line.unitCost === null ? null : Number(line.unitCost),
    }));
  }

  if (params.useLive !== false) {
    const live = await procoreJson({
      path: `/rest/v1.0/change_order_packages/${encodeURIComponent(params.changeOrder.packageId)}?project_id=${encodeURIComponent(
        params.projectId
      )}&contract_id=${encodeURIComponent(params.changeOrder.contractId)}`,
      accessToken: params.accessToken,
      companyId: params.companyId,
    }).catch(() => null);
    if (live?.ok) {
      const detail = unwrapData(live.payload);
      const lines = asArray(detail, ["line_items", "data"]);
      if (lines.length > 0) return lines;
    }
  }

  const stored = await prisma.procoreChangeOrderPackageLine.findMany({
    where: {
      companyId: params.companyId,
      projectId: params.projectId,
      packageId: params.changeOrder.packageId,
    },
    orderBy: { id: "asc" },
    select: {
      description: true,
      costCode: true,
      wbsCode: true,
      uom: true,
      quantity: true,
      unitCost: true,
      payload: true,
    },
  });
  return stored.map((line) => ({
    ...(isRecord(line.payload) ? line.payload : {}),
    description: line.description,
    cost_code_string: line.costCode,
    wbsCode: line.wbsCode,
    uom: line.uom,
    quantity: line.quantity === null ? null : Number(line.quantity),
    unitCost: line.unitCost === null ? null : Number(line.unitCost),
  }));
}

async function enrichChangeOrderLinesFromEstimate(params: {
  companyId: string;
  projectId: string;
  changeOrder: ApprovedChangeOrder;
  sourceLines: UnknownRecord[];
}): Promise<UnknownRecord[]> {
  const referenceNumber = commitmentMakerChangeOrderReferenceNumber(
    params.changeOrder.title,
    params.changeOrder.number,
  );
  if (!referenceNumber) return params.sourceLines;

  const proposals = await prisma.procoreEstimateProposal.findMany({
    where: {
      companyId: params.companyId,
      procoreProjectId: params.projectId,
    },
    select: {
      bidBoardProjectId: true,
      proposalId: true,
      proposalName: true,
    },
  }).catch(() => []);
  const matchingProposals = proposals.filter(
    (proposal) => commitmentMakerChangeOrderReferenceNumber(proposal.proposalName) === referenceNumber,
  );
  if (matchingProposals.length !== 1) return params.sourceLines;
  const proposal = matchingProposals[0];
  const estimateLines = await prisma.procoreEstimateLineItem.findMany({
    where: {
      companyId: params.companyId,
      bidBoardProjectId: proposal.bidBoardProjectId,
      proposalId: proposal.proposalId,
    },
    select: {
      name: true,
      uom: true,
      quantity: true,
      itemCost: true,
      itemSales: true,
      laborCost: true,
      laborSales: true,
    },
    orderBy: { id: "asc" },
  }).catch(() => []);
  return enrichApprovedChangeOrderLinesFromEstimate(
    params.sourceLines,
    estimateLines.map((line) => ({
      name: line.name,
      uom: line.uom,
      quantity: line.quantity === null ? null : Number(line.quantity),
      itemCost: line.itemCost === null ? null : Number(line.itemCost),
      itemSales: line.itemSales === null ? null : Number(line.itemSales),
      laborCost: line.laborCost === null ? null : Number(line.laborCost),
      laborSales: line.laborSales === null ? null : Number(line.laborSales),
    })),
  );
}

async function fetchProjectWbsRecords(
  accessToken: string,
  companyId: string,
  projectId: string
): Promise<UnknownRecord[]> {
  const failures: Error[] = [];
  // WBS is authoritative and includes codes without budget lines. Read the
  // budget only as a fallback, rather than spending quota on both collections.
  try {
    const wbsCodes = await fetchPaged({
      accessToken,
      companyId,
      keys: ["data", "wbs_codes", "codes"],
      pathForPage: (page) =>
        `/rest/v1.0/projects/${encodeURIComponent(
          projectId
        )}/work_breakdown_structure/wbs_codes?page=${page}&per_page=100`,
    });
    if (wbsCodes.length > 0) return wbsCodes;
  } catch (error) {
    // Preserve the typed pause so the browser keeps its loading state and
    // continues after the provider reset, before any PO mutation takes place.
    if (error instanceof CommitmentMakerRateLimitError) throw error;
    failures.push(error instanceof Error ? error : new Error(String(error)));
  }
  try {
    const budgetLineItems = await fetchPaged({
      accessToken,
      companyId,
      keys: ["data", "budget_line_items"],
      pathForPage: (page) =>
        `/rest/v1.1/budget_line_items?project_id=${encodeURIComponent(projectId)}&page=${page}&per_page=100`,
    });
    if (budgetLineItems.length > 0) return budgetLineItems;
  } catch (error) {
    if (error instanceof CommitmentMakerRateLimitError) throw error;
    failures.push(error instanceof Error ? error : new Error(String(error)));
  }
  if (failures.length > 0) {
    throw new Error(`Could not read budget codes for Procore project ${projectId}. ${failures.map((error) => error.message).join(" ")}`);
  }
  throw new Error(`Procore returned no WBS or budget codes for project ${projectId}.`);
}

function nestedRecord(record: UnknownRecord, key: string): UnknownRecord {
  return isRecord(record[key]) ? record[key] : {};
}

function wbsId(record: UnknownRecord): string {
  const wbs = nestedRecord(record, "wbs_code");
  return readText(wbs.id ?? record.wbs_code_id ?? (readText(record.flat_code) ? record.id : ""));
}

function wbsFlatCode(record: UnknownRecord): string {
  const wbs = nestedRecord(record, "wbs_code");
  return readText(wbs.flat_code ?? record.flat_code ?? record.cost_code_string);
}

function wbsCostCode(record: UnknownRecord): string {
  const wbs = nestedRecord(record, "wbs_code");
  const costCode = nestedRecord(record, "cost_code");
  return readText(
    record.cost_code_string ?? wbs.flat_code ?? wbs.code ?? costCode.code ?? costCode.name ?? record.cost_code
  );
}

function wbsCostType(record: UnknownRecord): string {
  const lineType = nestedRecord(record, "line_item_type");
  const costType = nestedRecord(record, "cost_type");
  const flatCode = wbsFlatCode(record);
  const flatCodeParts = flatCode.split(".");
  const flatCodeSuffix = flatCodeParts.length > 1 ? flatCodeParts.at(-1) : "";
  return readText(
    lineType.code ??
      lineType.abbreviation ??
      lineType.name ??
      costType.code ??
      costType.abbreviation ??
      costType.name ??
      record.line_item_type ??
      record.cost_type ??
      flatCodeSuffix
  );
}

function normalizeCode(value: unknown): string {
  return readText(value).toUpperCase().replace(/\s+/g, "");
}

function baseCostCode(value: unknown): string {
  return normalizeCode(value).split(".")[0];
}

type WbsMatch = { id: string; flatCode: string; costCode: string; costType: string; inactive?: boolean };

function buildWbsIndex(records: UnknownRecord[]): Map<string, WbsMatch[]> {
  const index = new Map<string, WbsMatch[]>();
  const seen = new Set<string>();
  for (const record of records) {
    const id = wbsId(record);
    const flatCode = wbsFlatCode(record);
    const costCode = baseCostCode(wbsCostCode(record) || flatCode);
    const normalizedFlatCode = normalizeCode(flatCode);
    const flatCodeParts = normalizedFlatCode.split(".");
    const flatCodeSuffix = flatCodeParts.length > 1 ? flatCodeParts.at(-1) : "";
    const costType = normalizeCode(wbsCostType(record) || flatCodeSuffix);
    if (!id || !costCode || seen.has(id)) continue;
    seen.add(id);
    const status = readText(nestedRecord(record, "wbs_code").status ?? record.status);
    index.set(costCode, [...(index.get(costCode) || []), { id, flatCode, costCode, costType, inactive: !!status && status !== "active" }]);
  }
  return index;
}

function resolveWbs(line: CommitmentMakerLineItem, index: Map<string, WbsMatch[]>): WbsMatch | null {
  const candidates = index.get(normalizeCode(line.costCode)) || [];
  if (isProductionTrackingLine(line)) {
    const matches = candidates.filter(item => item.flatCode === TRACKING_BUDGET_CODE);
    return matches.length === 1 && !matches[0].inactive ? matches[0] : null;
  }
  return selectCommitmentMakerWbsCandidate(candidates, line.costType, line.sourceWbsCodeId, line.uom);
}

function vendorName(record: UnknownRecord): string {
  return readText(record.name ?? record.company_name ?? record.company ?? record.vendor_name);
}

function findParadiseVendor(records: UnknownRecord[]): UnknownRecord | null {
  const normalizeExactName = (value: string) =>
    value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  const expected = normalizeExactName(COMMITMENT_MAKER_VENDOR_NAME);
  return records.find((record) => normalizeExactName(vendorName(record)) === expected) || null;
}

function groupFingerprint(projectId: string, importFingerprint: string, group: CommitmentMakerGroup): string {
  return createHash("sha256")
    .update(JSON.stringify({ projectId, importFingerprint, name: group.name, lineItems: group.lineItems }))
    .digest("hex");
}

function originDataFor(fingerprint: string): string {
  return JSON.stringify({ source: "pmc_commitment_maker", fingerprint });
}

function commitmentOriginData(record: UnknownRecord): string {
  return readText(record.origin_data ?? record.originData);
}

function commitmentVendorId(record: UnknownRecord): string {
  return readText(record.vendor_id ?? nestedRecord(record, "vendor").id);
}

function commitmentVendorName(record: UnknownRecord): string {
  return vendorName(nestedRecord(record, "vendor")) || readText(record.vendor_name);
}

function commitmentUsesParadiseVendor(record: UnknownRecord, companyVendorId: string): boolean {
  const name = commitmentVendorName(record);
  if (name) {
    return normalizeCommitmentMakerVendorName(name)
      === normalizeCommitmentMakerVendorName(COMMITMENT_MAKER_VENDOR_NAME);
  }
  return Boolean(companyVendorId) && commitmentVendorId(record) === companyVendorId;
}

function findExistingByFingerprint(records: UnknownRecord[], fingerprint: string): UnknownRecord | null {
  return records.find((record) => commitmentOriginData(record).includes(fingerprint)) || null;
}

function purchaseOrderCommitments(records: UnknownRecord[]): UnknownRecord[] {
  const typed = records.filter((record) => readText(record.type ?? record.contract_type ?? record.kind));
  if (typed.length === 0) return records;
  return records.filter((record) =>
    readText(record.type ?? record.contract_type ?? record.kind).toLowerCase().includes("purchase")
  );
}

function findExistingChangeOrderPurchaseOrder(
  records: UnknownRecord[],
  title: string,
  vendorName: string,
): UnknownRecord | null {
  const selected = selectExistingChangeOrderPurchaseOrder(
    records.map((record) => ({
      record,
      id: readId(record),
      title: readText(record.title),
      status: readText(record.status),
      vendorName: commitmentVendorName(record),
    })),
    title,
    vendorName,
  );
  return selected?.record || null;
}

function workbookFromBase64(base64: string, sheetName: string, fileName: string) {
  if (!base64) throw new Error("Missing workbook data.");
  const buffer = Buffer.from(base64, "base64");
  if (buffer.byteLength === 0) throw new Error("The uploaded workbook is empty.");
  if (buffer.byteLength > MAX_WORKBOOK_BYTES) throw new Error("The workbook exceeds the 15 MB upload limit.");

  const workbook = XLSX.read(buffer, { type: "buffer" });
  const selectedSheetName = sheetName || workbook.SheetNames[0] || "";
  const sheet = workbook.Sheets[selectedSheetName];
  if (!sheet) throw new Error(`Sheet "${selectedSheetName}" was not found in the workbook.`);
  const rows = XLSX.utils.sheet_to_json<(string | number | boolean | null)[]>(sheet, {
    header: 1,
    raw: false,
    defval: "",
  });
  const fallbackGroupName = fileName.replace(/\.[^.]+$/, "") || selectedSheetName || "All Items";
  const parsed = parseCommitmentMakerRows(rows, { fallbackGroupName });
  const totalLineItems = parsed.groups.reduce((sum, group) => sum + group.lineItems.length, 0);
  if (parsed.groups.length > MAX_GROUPS) throw new Error(`The workbook contains more than ${MAX_GROUPS} groups.`);
  if (totalLineItems > MAX_LINE_ITEMS) throw new Error(`The workbook contains more than ${MAX_LINE_ITEMS} line items.`);
  return { parsed, selectedSheetName, buffer };
}

function groupsFromPayload(value: unknown): CommitmentMakerGroup[] {
  if (!Array.isArray(value)) throw new Error("Missing parsed commitment groups.");
  if (value.length === 0) throw new Error("No commitment groups were found in the selected sheet.");
  if (value.length > MAX_GROUPS) throw new Error(`The workbook contains more than ${MAX_GROUPS} groups.`);

  let totalLineItems = 0;
  const groups = value.map((rawGroup, groupIndex) => {
    if (!isRecord(rawGroup)) throw new Error(`Group ${groupIndex + 1} is invalid.`);
    const name = readText(rawGroup.name);
    if (!name) throw new Error(`Group ${groupIndex + 1} is missing its name.`);
    if (!Array.isArray(rawGroup.lineItems)) throw new Error(`Group "${name}" is missing its line items.`);
    const lineItems = consolidateCommitmentMakerLineItems(rawGroup.lineItems.map((rawLine, lineIndex): CommitmentMakerLineItem | null => {
      if (!isRecord(rawLine)) throw new Error(`Group "${name}" line ${lineIndex + 1} is invalid.`);
      const costCode = readText(rawLine.costCode).substring(0, 12);
      const description = readText(rawLine.description);
      const uom = readText(rawLine.uom);
      const quantity = Number(rawLine.quantity);
      const unitCost = Number(rawLine.unitCost);
      const subtotalOverride = rawLine.subtotalOverride == null ? null : Number(rawLine.subtotalOverride);
      if (!costCode || !description || !uom || !Number.isFinite(quantity) || quantity <= 0) {
        throw new Error(`Group "${name}" line ${lineIndex + 1} is missing a valid cost code, description, quantity, or UOM.`);
      }
      if (!Number.isFinite(unitCost) || unitCost < 0) {
        throw new Error(`Group "${name}" line ${lineIndex + 1} has an invalid unit cost.`);
      }
      if (subtotalOverride !== null && (!Number.isFinite(subtotalOverride) || subtotalOverride < 0)) {
        throw new Error(`Group "${name}" line ${lineIndex + 1} has an invalid amount.`);
      }
      if (isCommitmentMakerEstimateMatchingLine(costCode, description)) return null;
      return {
        costCode,
        costType: normalizeCommitmentMakerCostType(rawLine.costType) || COMMITMENT_MAKER_COST_TYPE,
        description,
        quantity,
        uom,
        unitCost: Math.round(unitCost * 10_000) / 10_000,
        subtotalOverride: subtotalOverride === null ? null : Math.round(subtotalOverride * 100) / 100,
      };
    }).filter((line): line is CommitmentMakerLineItem => line !== null));
    totalLineItems += lineItems.length;
    return { name, lineItems };
  });
  if (totalLineItems > MAX_LINE_ITEMS) throw new Error(`The workbook contains more than ${MAX_LINE_ITEMS} line items.`);
  return groups;
}

async function addVendorToProject(params: {
  accessToken: string;
  companyId: string;
  projectId: string;
  vendorId: string;
}) {
  // The synchronized project directory can lag the company directory. Verify
  // the exact selected ID before attempting an unnecessary enrollment write.
  const projectVendors = await fetchProjectVendors(params.accessToken, params.companyId, params.projectId);
  const existingVendor = projectVendors.find((vendor) => readId(vendor) === params.vendorId);
  if (existingVendor) {
    if (normalizeCommitmentMakerVendorName(vendorName(existingVendor)) !== normalizeCommitmentMakerVendorName(COMMITMENT_MAKER_VENDOR_NAME)) {
      throw new Error("The selected vendor no longer matches Paradise Masonry in this project's directory.");
    }
    if (existingVendor.is_active === false) {
      throw new Error("Paradise Masonry is inactive in this project's Procore directory. Activate the vendor before creating the PO.");
    }
    return;
  }
  for (const version of ["v1.1", "v1.0"]) {
    const response = await procoreJson({
      path: `/rest/${version}/projects/${encodeURIComponent(params.projectId)}/vendors/${encodeURIComponent(
        params.vendorId
      )}/actions/add?view=normal`,
      method: "POST",
      accessToken: params.accessToken,
      companyId: params.companyId,
    });
    const responseText = JSON.stringify(response.payload).toLowerCase();
    if (response.ok || response.status === 409 || (response.status === 422 && /already|exists|added/.test(responseText))) {
      return;
    }
    if (response.status === 504) {
      throw rejectedMutation(`Adding ${COMMITMENT_MAKER_VENDOR_NAME} to the project`, response);
    }
  }
  throw new Error(`Paradise Masonry could not be added to Procore project ${params.projectId}.`);
}

type PlannedLine = CommitmentMakerLineItem & { wbsCodeId: string | null; wbsFlatCode: string | null };
type PlannedGroup = {
  name: string;
  number: string;
  action: "create" | "resume" | "append";
  existingContractId: string;
  fingerprint: string;
  lineItems: PlannedLine[];
  total: number;
};

async function buildPlan(params: {
  accessToken: string;
  companyId: string;
  projectId: string;
  groups: CommitmentMakerGroup[];
  importFingerprint: string;
  target: CommitmentTarget;
  existingCommitmentId: string;
  sourceChangeOrderId: string;
  useSynchronizedData?: boolean;
  useLiveWbsRecords?: boolean;
  wbsRecordsOverride?: UnknownRecord[];
}) {
  const planData = params.useSynchronizedData
    ? await fetchCommitmentMakerPlanDataFromDatabase(params.companyId, params.projectId)
    : await Promise.all([
        fetchCompanyVendors(params.accessToken, params.companyId),
        fetchProjectVendors(params.accessToken, params.companyId, params.projectId),
        fetchCommitments(params.accessToken, params.companyId, params.projectId),
        fetchProjectWbsRecords(params.accessToken, params.companyId, params.projectId),
      ]).then(([companyVendors, projectVendors, commitments, wbsRecords]) => ({
        companyVendors,
        projectVendors,
        commitments,
        wbsRecords,
      }));
  const { companyVendors, projectVendors, commitments } = planData;
  const wbsRecords = params.wbsRecordsOverride ?? (params.useLiveWbsRecords
    ? await fetchProjectWbsRecords(params.accessToken, params.companyId, params.projectId)
    : planData.wbsRecords);
  const purchaseOrders = purchaseOrderCommitments(commitments);
  const targetCommitment = params.target === "existing_purchase_order"
    ? purchaseOrders.find((record) => readId(record) === params.existingCommitmentId) || null
    : null;
  const targetVendorId = targetCommitment ? commitmentVendorId(targetCommitment) : "";
  const companyVendor = companyVendors.find((vendor) => (
    readId(vendor) === targetVendorId
    && normalizeCommitmentMakerVendorName(vendorName(vendor))
      === normalizeCommitmentMakerVendorName(COMMITMENT_MAKER_VENDOR_NAME)
  )) || findParadiseVendor(companyVendors);
  const validationErrors: string[] = [];
  const warnings: string[] = [];
  if (!companyVendor) validationErrors.push(`${COMMITMENT_MAKER_VENDOR_NAME} was not found in the Procore company directory.`);
  const vendorId = readId(companyVendor);
  const projectVendor = projectVendors.find((vendor) => readId(vendor) === vendorId)
    || findParadiseVendor(projectVendors);
  const assignedFromCompanyDirectory = commitmentMakerVendorIsAssignedToProject(companyVendor, params.projectId);
  const assignedToProject = Boolean(
    (targetCommitment && commitmentVendorId(targetCommitment) === vendorId)
    || assignedFromCompanyDirectory
    || (projectVendor && readId(projectVendor) === vendorId),
  );
  if (companyVendor && !vendorId) validationErrors.push(`${COMMITMENT_MAKER_VENDOR_NAME} does not have a usable Procore vendor ID.`);
  if (projectVendor && vendorId && readId(projectVendor) !== vendorId && !assignedFromCompanyDirectory) {
    validationErrors.push(`${COMMITMENT_MAKER_VENDOR_NAME} resolved to inconsistent company and project vendor IDs.`);
  }

  const projectWbsIndex = buildWbsIndex(wbsRecords);
  const wbsIndex = new Map(projectWbsIndex);
  if (params.useSynchronizedData) {
    for (const line of params.groups.flatMap((group) => group.lineItems)) {
      const sourceCandidate = commitmentMakerSourceWbsCandidate(line);
      if (!sourceCandidate) continue;
      const candidates = wbsIndex.get(sourceCandidate.costCode) || [];
      if (!candidates.some((candidate) => candidate.id === sourceCandidate.id)) {
        wbsIndex.set(sourceCandidate.costCode, [...candidates, sourceCandidate]);
      }
    }
  }
  if (params.target === "existing_purchase_order" && !params.existingCommitmentId) {
    validationErrors.push("Select the existing purchase order that will receive these lines.");
  } else if (params.target === "existing_purchase_order" && !targetCommitment) {
    validationErrors.push("The selected existing purchase order is no longer available on this project.");
  } else if (targetCommitment && !commitmentUsesParadiseVendor(targetCommitment, vendorId)) {
    validationErrors.push(`The selected purchase order is not assigned to ${COMMITMENT_MAKER_VENDOR_NAME}.`);
  }
  if (params.target === "existing_purchase_order" && params.groups.length !== 1) {
    validationErrors.push("One approved change order can be added to one existing purchase order at a time.");
  }

  const existingNumbers = purchaseOrders.map((record) => record.number);
  const newGroupCount = params.target === "existing_purchase_order" ? 0 : params.groups.filter((group) => {
    const fingerprint = groupFingerprint(params.projectId, params.importFingerprint, group);
    const existing = findExistingByFingerprint(commitments, fingerprint);
    return !existing;
  }).length;
  const availableNumbers = planNextPurchaseOrderNumbers(existingNumbers, newGroupCount);
  let nextNumberIndex = 0;
  const groups: PlannedGroup[] = [];

  for (const group of params.groups) {
    if (group.lineItems.length === 0) {
      validationErrors.push(`Group "${group.name}" has no importable line items.`);
      continue;
    }
    const fingerprint = groupFingerprint(params.projectId, params.importFingerprint, group);
    const existing = targetCommitment
      || findExistingByFingerprint(commitments, fingerprint);
    if (existing && !commitmentUsesParadiseVendor(existing, vendorId)) {
      validationErrors.push(
        `Group "${group.name}" matches an earlier import, but that Procore PO is no longer assigned to ${COMMITMENT_MAKER_VENDOR_NAME}.`
      );
    }
    const plannedLines: PlannedLine[] = [];
    for (const line of group.lineItems) {
      if (!line.costCode) {
        validationErrors.push(`Group "${group.name}": "${line.description}" has no usable budget code. Check its estimate assignment and the matching project budget code in Procore, then refresh the estimate.`);
        plannedLines.push({ ...line, wbsCodeId: null, wbsFlatCode: null });
        continue;
      }
      const cubicYards = isCommitmentMakerCubicYard(line.uom);
      const tracking = isProductionTrackingLine(line);
      const match = resolveWbs(line, cubicYards || tracking ? projectWbsIndex : wbsIndex);
      if (tracking && (line.unitCost !== 0 || commitmentMakerLineAmount(line) !== 0)) {
        validationErrors.push("Production quantities must have zero unit cost and amount.");
      }
      if (!match) {
        if (tracking) {
          validationErrors.push(`Production quantities require one active ${TRACKING_BUDGET_CODE} (Production Quantities, Other) on this project.`);
          plannedLines.push({ ...line, wbsCodeId: null, wbsFlatCode: null });
          continue;
        }
        if (cubicYards) {
          validationErrors.push(`Group "${group.name}": "${line.description}" uses CY. Check ${line.costCode}.M (Materials) or ${line.costCode}.CON (Concrete) in the project budget/WBS. Either type is valid, and the selected code must have one match. ${PROJECT_BUDGET_CODE_HELP}`);
          plannedLines.push({ ...line, wbsCodeId: null, wbsFlatCode: null });
          continue;
        }
        if (normalizeCommitmentMakerCostType(line.costType) === "LS") {
          validationErrors.push(`Group "${group.name}": "${line.description}" requires exactly one ${line.costCode}.LS Budget Code in this project's budget/WBS. ${PROJECT_BUDGET_CODE_HELP}`);
          plannedLines.push({ ...line, wbsCodeId: null, wbsFlatCode: null });
          continue;
        }
        const candidates = wbsIndex.get(normalizeCode(line.costCode)) || [];
        const candidateCodes = [...new Set(candidates.map((candidate) => candidate.flatCode).filter(Boolean))];
        if (candidateCodes.length > 0) {
          validationErrors.push(
            `Group "${group.name}": ${line.costCode} did not resolve to one required code in this project's budget/WBS (${candidateCodes.join(", ")}). ${PROJECT_BUDGET_CODE_HELP}`
          );
          plannedLines.push({ ...line, wbsCodeId: null, wbsFlatCode: null });
          continue;
        }
        validationErrors.push(
          `Group "${group.name}": ${line.costCode} is not in this project's budget/WBS, so its required Procore Budget Code cannot be assigned. ${PROJECT_BUDGET_CODE_HELP}`
        );
        plannedLines.push({ ...line, wbsCodeId: null, wbsFlatCode: null });
        continue;
      }
      plannedLines.push({ ...line, wbsCodeId: match.id, wbsFlatCode: match.flatCode });
    }
    const number = existing ? readText(existing.number) : availableNumbers[nextNumberIndex++];
    groups.push({
      name: group.name,
      number,
      action: targetCommitment ? "append" : existing ? "resume" : "create",
      existingContractId: readId(existing),
      fingerprint,
      lineItems: plannedLines,
      total: plannedLines.reduce(
        (sum, line) => sum + commitmentMakerLineAmount(line),
        0,
      ),
    });
  }

  return {
    vendor: {
      id: vendorId,
      name: companyVendor ? vendorName(companyVendor) : COMMITMENT_MAKER_VENDOR_NAME,
      assignedToProject,
      willAddToProject: Boolean(
        companyVendor
        && params.target !== "existing_purchase_order"
        && (!projectVendor || readId(projectVendor) !== vendorId),
      ),
    },
    commitments,
    groups,
    validationErrors: [...new Set(validationErrors)],
    warnings: [...new Set(warnings)],
  };
}

async function fetchContractLineItems(params: {
  accessToken: string;
  companyId: string;
  projectId: string;
  contractId: string;
}): Promise<UnknownRecord[]> {
  return fetchPaged({
    accessToken: params.accessToken,
    companyId: params.companyId,
    keys: ["data", "line_items"],
    pathForPage: (page) =>
      `/rest/v2.0/companies/${encodeURIComponent(params.companyId)}/projects/${encodeURIComponent(
        params.projectId
      )}/commitment_contracts/${encodeURIComponent(params.contractId)}/line_items?page=${page}&per_page=100`,
  });
}

function commitmentOption(record: UnknownRecord) {
  return {
    id: readId(record),
    number: readText(record.number),
    title: readText(record.title),
    status: readText(record.status),
    vendorId: commitmentVendorId(record),
      vendorName: commitmentVendorName(record),
  };
}

function commitmentLineMatches(line: PlannedLine, record: UnknownRecord): boolean {
  const recordWbsId = readText(record.wbs_code_id ?? nestedRecord(record, "wbs_code").id);
  const quantity = Number(record.quantity);
  const unitCost = Number(record.unit_cost);
  return (
    recordWbsId === (line.wbsCodeId || "") &&
    readText(record.description) === line.description &&
    Number.isFinite(quantity) &&
    Math.abs(quantity - line.quantity) < 0.0001 &&
    Number.isFinite(unitCost) &&
    Math.abs(unitCost - line.unitCost) < 0.005 &&
    (line.subtotalOverride === null || (record.amount != null && Math.abs(Number(record.amount) - commitmentMakerLineAmount(line)) < 0.005)) &&
    readText(record.uom).toLowerCase() === line.uom.toLowerCase()
  );
}

function lineAlreadyExists(line: PlannedLine, records: UnknownRecord[]): boolean {
  return records.some((record) => commitmentLineMatches(line, record));
}

function exactCommitmentLines(lines: PlannedLine[], records: UnknownRecord[]): UnknownRecord[] {
  const matchesByLine = lines.map((line) => {
    const matches = records.filter((record) => commitmentLineMatches(line, record));
    if (matches.length !== 1) {
      throw new CommitmentMakerChangeOrderClaimError(
        `Line "${line.description}" has ${matches.length} exact matches on the PO; no lines were deleted.`,
      );
    }
    const id = readId(matches[0]);
    if (!id) {
      throw new CommitmentMakerChangeOrderClaimError(
        `Line "${line.description}" does not have a usable Procore line ID; no lines were deleted.`,
      );
    }
    return matches[0];
  });
  const ids = matchesByLine.map(readId);
  if (new Set(ids).size !== ids.length) {
    throw new CommitmentMakerChangeOrderClaimError(
      "Two source lines resolve to the same PO line; no lines were deleted.",
    );
  }
  return matchesByLine;
}

function commitmentLineMatchesPayload(
  payload: CommitmentMakerOwnedLineItem["payload"],
  record: UnknownRecord,
): boolean {
  const recordWbsId = readText(record.wbs_code_id ?? nestedRecord(record, "wbs_code").id);
  const quantity = Number(record.quantity);
  const unitCost = Number(record.unit_cost);
  return (
    recordWbsId === payload.wbs_code_id
    && readText(record.description) === payload.description
    && Number.isFinite(quantity)
    && Math.abs(quantity - payload.quantity) < 0.0001
    && Number.isFinite(unitCost)
    && Math.abs(unitCost - payload.unit_cost) < 0.005
    && (payload.amount === Math.round(payload.quantity * payload.unit_cost * 100) / 100
      || (record.amount != null && Math.abs(Number(record.amount) - payload.amount) < 0.005))
    && readText(record.uom).toLowerCase() === payload.uom.toLowerCase()
  );
}

function commitmentLinePayloadMatchesPlanned(
  payload: CommitmentMakerOwnedLineItem["payload"],
  line: PlannedLine,
): boolean {
  return (
    payload.wbs_code_id === (line.wbsCodeId || "")
    && payload.description === line.description
    && Math.abs(payload.quantity - line.quantity) < 0.0001
    && Math.abs(payload.unit_cost - line.unitCost) < 0.005
    && Math.abs(payload.amount - commitmentMakerLineAmount(line)) < 0.005
    && payload.uom.toLowerCase() === line.uom.toLowerCase()
  );
}

type CommitmentLineRemoval = {
  id: string;
  payload: CommitmentMakerOwnedLineItem["payload"];
};

function auditedCommitmentLinesById(
  ownedLines: CommitmentMakerOwnedLineItem[],
  records: UnknownRecord[],
): CommitmentLineRemoval[] {
  const recordIds = new Set(records.map(readId).filter(Boolean));
  return ownedLines.filter((ownedLine) => recordIds.has(ownedLine.id));
}

function auditedCommitmentLineRemovals(
  ownedLines: CommitmentMakerOwnedLineItem[],
  records: UnknownRecord[],
): CommitmentLineRemoval[] {
  const removals = ownedLines.flatMap((ownedLine) => {
    const idMatch = records.find((record) => readId(record) === ownedLine.id);
    if (idMatch) return [{ id: ownedLine.id, payload: ownedLine.payload }];
    const payloadMatches = records.filter((record) => commitmentLineMatchesPayload(ownedLine.payload, record));
    if (payloadMatches.length > 1) {
      throw new CommitmentMakerChangeOrderClaimError(
        `Saved line "${ownedLine.payload.description}" has more than one exact match on the PO; no lines were deleted.`,
      );
    }
    return payloadMatches.length === 1
      ? [{ id: readId(payloadMatches[0]), payload: ownedLine.payload }]
      : [];
  });
  if (new Set(removals.map((line) => line.id)).size !== removals.length) {
    throw new CommitmentMakerChangeOrderClaimError(
      "Two saved source lines resolve to the same PO line; no lines were deleted.",
    );
  }
  return removals;
}

function reconciledOwnedLineItems(
  ownedLines: CommitmentMakerOwnedLineItem[],
  records: UnknownRecord[],
): CommitmentMakerOwnedLineItem[] {
  return ownedLines.map((ownedLine) => {
    if (records.some((record) => readId(record) === ownedLine.id)) return ownedLine;
    const payloadMatches = records.filter((record) => commitmentLineMatchesPayload(ownedLine.payload, record));
    if (payloadMatches.length > 1) {
      throw new CommitmentMakerChangeOrderClaimError(
        `Saved line "${ownedLine.payload.description}" has more than one exact match on the PO; ownership was not changed.`,
      );
    }
    return payloadMatches.length === 1
      ? { ...ownedLine, id: readId(payloadMatches[0]) }
      : ownedLine;
  });
}

function historicalCommitmentLineRemovals(
  lines: PlannedLine[],
  records: UnknownRecord[],
): CommitmentLineRemoval[] {
  const removals = lines.flatMap((line) => {
    const matches = records.filter((record) => commitmentLineMatches(line, record));
    if (matches.length > 1) {
      throw new CommitmentMakerChangeOrderClaimError(
        `Line "${line.description}" has more than one exact match on the PO; no lines were deleted.`,
      );
    }
    return matches.length === 1
      ? [{ id: readId(matches[0]), payload: commitmentMakerLineCreatePayload(line) }]
      : [];
  });
  if (removals.some((line) => !line.id) || new Set(removals.map((line) => line.id)).size !== removals.length) {
    throw new CommitmentMakerChangeOrderClaimError(
      "The historical source lines do not resolve to unique Procore line IDs; no lines were deleted.",
    );
  }
  return removals;
}

function countExactCommitmentLines(lines: PlannedLine[], records: UnknownRecord[]): number {
  const usedIds = new Set<string>();
  let count = 0;
  for (const line of lines) {
    const matches = records.filter((record) => {
      const id = readId(record);
      return id && !usedIds.has(id) && commitmentLineMatches(line, record);
    });
    if (matches.length !== 1) continue;
    usedIds.add(readId(matches[0]));
    count += 1;
  }
  return count;
}

async function writeAudit(params: {
  action: string;
  entityId: string;
  userEmail: string;
  changes: unknown;
}): Promise<boolean> {
  try {
    await prisma.auditLog.create({
      data: {
        action: params.action,
        entity: "ProcoreCommitmentMaker",
        entityId: params.entityId,
        userEmail: params.userEmail,
        changes: JSON.parse(JSON.stringify(params.changes)),
      },
    });
    return true;
  } catch (error) {
    console.error("Commitment Maker audit log write failed:", error);
    return false;
  }
}

async function findCompletedChangeOrderAudit(params: {
  projectId: string;
  sourceChangeOrderId: string;
  targetCommitmentId: string;
}): Promise<UnknownRecord | null> {
  const audits = await prisma.auditLog.findMany({
    where: {
      entity: "ProcoreCommitmentMaker",
      entityId: params.targetCommitmentId,
      action: { in: ["create", "resume", "append-lines"] },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, changes: true },
  });
  for (const audit of audits) {
    const changes = isRecord(audit.changes) ? audit.changes : {};
    const source = isRecord(changes.sourceChangeOrder) ? changes.sourceChangeOrder : {};
    if (
      readText(changes.projectId) === params.projectId
      && readText(source.packageId) === params.sourceChangeOrderId
    ) {
      return { ...changes, auditLogId: audit.id };
    }
  }
  return null;
}

async function findIncompleteChangeOrderOwnedLines(params: {
  applicationId: string;
  targetCommitmentId: string;
}): Promise<CommitmentMakerOwnedLineItem[]> {
  const audits = await prisma.auditLog.findMany({
    where: {
      entity: "ProcoreCommitmentMaker",
      entityId: params.targetCommitmentId,
      action: "error",
    },
    orderBy: { createdAt: "desc" },
    select: { changes: true },
  });
  const ownedLinesById = new Map<string, CommitmentMakerOwnedLineItem>();
  for (const audit of audits.reverse()) {
    const changes = isRecord(audit.changes) ? audit.changes : {};
    if (readText(changes.applicationId) !== params.applicationId) continue;
    const expectedCount = Array.isArray(changes.ownedLineItems) ? changes.ownedLineItems.length : 0;
    for (const ownedLine of commitmentMakerOwnedLineItemsFromAudit(changes, expectedCount) || []) {
      ownedLinesById.set(ownedLine.id, ownedLine);
    }
  }
  return [...ownedLinesById.values()];
}

async function updateCompletedChangeOrderOwnedLines(
  audit: UnknownRecord,
  ownedLineItems: CommitmentMakerOwnedLineItem[],
): Promise<void> {
  const auditLogId = readText(audit.auditLogId);
  if (!auditLogId) throw new Error("The successful PO ownership audit ID is missing.");
  const changes: UnknownRecord = { ...audit, ownedLineItems };
  delete changes.auditLogId;
  await prisma.auditLog.update({
    where: { id: auditLogId },
    data: { changes: JSON.parse(JSON.stringify(changes)) },
  });
}

async function handleRequest(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as UnknownRecord;
  const mode = readText(body.mode).toLowerCase();
  const projectId = readText(body.projectId ?? body.project_id);
  const companyId = readText(body.companyId ?? procoreConfig.companyId);
  const workbookBase64 = readText(body.workbookBase64);
  const sheetName = readText(body.sheetName);
  const fileName = readText(body.fileName) || "estimate.xlsx";
  const previewFingerprint = readText(body.previewFingerprint);
  const changeOrderPackageId = readText(body.changeOrderPackageId ?? body.change_order_package_id);
  const usePrimaryEstimate = body.sourceType === "primary_estimate";
  const target: CommitmentTarget = body.target === "existing_purchase_order"
    ? "existing_purchase_order"
    : "new_purchase_order";
  const existingCommitmentId = readText(body.existingCommitmentId ?? body.existing_commitment_id);

  if (!projectId) return NextResponse.json({ error: "Select a Procore project." }, { status: 400 });
  if (!companyId) return NextResponse.json({ error: "Missing Procore company ID." }, { status: 400 });
  if (usePrimaryEstimate && (changeOrderPackageId || workbookBase64 || companyId !== procoreConfig.companyId)) {
    return NextResponse.json({ error: "Select one source in the configured Procore company." }, { status: 400 });
  }
  if (mode !== "setup_tracking" && !usePrimaryEstimate && !changeOrderPackageId && !workbookBase64 && !Array.isArray(body.groups)) {
    return NextResponse.json({ error: "Upload an estimate workbook." }, { status: 400 });
  }
  if (!changeOrderPackageId && target === "existing_purchase_order") {
    return NextResponse.json({ error: "Only an approved change order can be added to an existing purchase order." }, { status: 400 });
  }
  if (mode !== "preview" && mode !== "create" && mode !== "setup_tracking") {
    return NextResponse.json({ error: "Mode must be preview or create." }, { status: 400 });
  }

  const accessProjectId = readText(request.headers.get(COMMITMENT_MAKER_PROJECT_HEADER));
  const signedAccessToken = readText(request.headers.get(COMMITMENT_MAKER_ACCESS_HEADER));
  const hasSignedProjectAccess = accessProjectId === projectId
    && await verifyCommitmentMakerAccessToken(accessProjectId, signedAccessToken).catch(() => false);
  const sessionUserEmail = hasSignedProjectAccess ? null : await getCurrentUserEmail();
  if (!hasSignedProjectAccess && !sessionUserEmail) {
    return NextResponse.json({ error: "Authentication or a valid Procore Project Home link is required." }, { status: 401 });
  }
  const userEmail = sessionUserEmail || "procore-project-link@pmcdecor.com";

  const cookieToken = readText(request.cookies.get("procore_access_token")?.value);
  let accessToken = "";
  let tokenSource = "client_credentials";
  const requiresLiveProcore = mode === "create";
  const getEstimateToken = async () => {
    if (!accessToken) {
      ({ accessToken, tokenSource } = await getCommitmentMakerProcoreToken(cookieToken));
    }
    return accessToken;
  };
  if (mode === "setup_tracking") {
    if (companyId !== procoreConfig.companyId || !/^\d+$/.test(projectId) || changeOrderPackageId
      || body.confirmTrackingCode !== TRACKING_BUDGET_CODE || !await prisma.pmcProject.findUnique({
        where: { companyId_procoreProjectId: { companyId, procoreProjectId: projectId } }, select: { procoreProjectId: true },
      })) return NextResponse.json({ error: "Confirm the tracking code for a valid project." }, { status: 400 });
    const token = await getEstimateToken();
    const code = await prepareTrackingCode({
      companyId, projectId,
      wbs: () => readCommitmentMakerWbs({ companyId, projectId, forceLive: true, load: () => fetchPaged({
        companyId, accessToken: token, keys: ["data", "wbs_codes", "codes"],
        pathForPage: page => `/rest/v1.0/projects/${projectId}/work_breakdown_structure/wbs_codes?page=${page}&per_page=100`,
      }) }),
      read: async path => {
        const response = await procoreJson({ companyId, accessToken: token, path });
        if (!response.ok) throw new PrimaryEstimateError(`Procore could not read the tracking code setup (${response.status}).`);
        return asArray(response.payload, ["data", "segments", "segment_items", "lists"]);
      },
      post: async (path, body) => {
        const response = await procoreJson({ companyId, accessToken: token, method: "POST", path, body });
        if (!response.ok) throw new PrimaryEstimateError(`Procore did not confirm the tracking code setup (${response.status}). Check the project's WBS and preview again.`);
      },
    });
    await prisma.auditLog.create({ data: { entity: "ProcoreCommitmentMaker", action: "setup-production-quantities",
      entityId: projectId, userEmail, changes: { companyId, projectId, code: TRACKING_BUDGET_CODE, wbsCodeId: String(code.id) } } });
    return NextResponse.json({ success: true }, { headers: { "Cache-Control": "no-store" } });
  }
  if (requiresLiveProcore) {
    ({ accessToken, tokenSource } = await getCommitmentMakerProcoreToken(cookieToken));
  }
  const resolvedSourceChangeOrder = changeOrderPackageId
    ? await resolveApprovedChangeOrder({
        accessToken,
        companyId,
        projectId,
        packageId: changeOrderPackageId,
        useLive: mode === "create",
      })
    : null;
  let sourceChangeOrder = resolvedSourceChangeOrder?.changeOrder || null;
  if (changeOrderPackageId && !sourceChangeOrder) {
    return NextResponse.json(
      { error: "The selected change order is not currently approved for this Procore project." },
      { status: 409 },
    );
  }
  let rawSourceChangeOrderLines = sourceChangeOrder
    ? resolvedSourceChangeOrder?.liveLines !== null
      ? resolvedSourceChangeOrder.liveLines
      : await fetchApprovedChangeOrderLines({
          accessToken,
          companyId,
          projectId,
          changeOrder: sourceChangeOrder,
          useLive: mode === "create",
        })
    : [];
  // Header sync can precede line sync. Only an empty mirror needs this bounded
  // live read; ordinary previews continue to use their synchronized detail.
  if (mode === "preview" && sourceChangeOrder && rawSourceChangeOrderLines.length === 0) {
    ({ accessToken, tokenSource } = await getCommitmentMakerProcoreToken(cookieToken));
    const freshSource = await resolveApprovedChangeOrder({
      accessToken, companyId, projectId, packageId: changeOrderPackageId, useLive: true,
    });
    if (!freshSource) {
      return NextResponse.json(
        { error: "The selected change order is not currently approved for this Procore project." },
        { status: 409 },
      );
    }
    sourceChangeOrder = freshSource.changeOrder;
    rawSourceChangeOrderLines = freshSource.liveLines ?? await fetchApprovedChangeOrderLines({
      accessToken, companyId, projectId, changeOrder: sourceChangeOrder, useLive: true,
    });
  }
  const sourceChangeOrderLines = sourceChangeOrder
    ? await enrichChangeOrderLinesFromEstimate({
        companyId,
        projectId,
        changeOrder: sourceChangeOrder,
        sourceLines: rawSourceChangeOrderLines,
      })
    : rawSourceChangeOrderLines;
  const primarySnapshot = usePrimaryEstimate ? await readPrimaryCommitmentEstimate({
    companyId, projectId, forceLive: mode === "create" || body.refreshEstimate === true, getToken: getEstimateToken,
    mode, preparationId: readText(body.estimatePreparationId),
  }) : null;
  let loadedWbsLive = false;
  const loadLiveWbs = async () => {
    loadedWbsLive = true;
    return fetchProjectWbsRecords(await getEstimateToken(), companyId, projectId);
  };
  let workbookWbsRecords: UnknownRecord[] | undefined;
  let primaryParsed = primarySnapshot?.lines.every(primaryEstimateLineDescription)
    ? parsePrimaryCommitmentEstimate(primarySnapshot.lines, primarySnapshot.groups) : null;
  if (primarySnapshot && (!primaryParsed || primaryParsed.groups.some(group => group.lineItems.some(line => !line.costCode)))) {
    // Resolve missing codes or labels before grouping and fingerprinting the reviewed lines.
    workbookWbsRecords = await readCommitmentMakerWbs({ companyId, projectId, forceLive: true, load: loadLiveWbs });
    primaryParsed = parsePrimaryCommitmentEstimate(primarySnapshot.lines, primarySnapshot.groups, workbookWbsRecords);
  }
  let verifiedEstimateCommitments: UnknownRecord[] | null = null;
  let estimateImportState = usePrimaryEstimate ? await readPrimaryEstimateImport({ companyId, projectId }) : null;
  if (estimateImportState && ["completed", "deleted"].includes(estimateImportState.status)) {
    const deleted = await verifyDeletedEstimateTargets(estimateImportState, {
      listIds: async () => {
        verifiedEstimateCommitments = await fetchCommitments(await getEstimateToken(), companyId, projectId);
        return verifiedEstimateCommitments.map(readId);
      },
      isNotFound: async (id) => {
        const response = await procoreJson({ accessToken: await getEstimateToken(), companyId,
          path: `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(projectId)}/commitment_contracts/${encodeURIComponent(id)}` });
        return response.status === 404 && isRecord(response.payload) && nestedRecord(response.payload, "error").code === "NOT_FOUND";
      },
    });
    if (!deleted && estimateImportState.status === "deleted") throw new PrimaryEstimateError("The previously deleted POs could not be confirmed absent. Review the project commitments before importing again.");
    if (deleted && estimateImportState.status === "completed") estimateImportState = await releaseDeletedEstimateImport({ companyId, projectId }, estimateImportState, userEmail);
  }
  if (body.resetEstimateGrouping === true) {
    if (!usePrimaryEstimate || mode !== "preview") throw new PrimaryEstimateError("Grouping can only be reset from a primary-estimate preview.");
    await resetPrimaryEstimateGrouping({ companyId, projectId }, userEmail);
  }
  const estimateCombinations = body.resetEstimateGrouping === true ? [] : body.estimateCombinations ?? estimateImportState?.combinations ?? [];
  const sourceEstimate = primarySnapshot ? {
    proposalId: String(primarySnapshot.proposal.id), name: String(primarySnapshot.proposal.name || "Primary Estimate"),
    bidBoardProjectId: primarySnapshot.bidBoardProjectId, syncedAt: primarySnapshot.fetchedAt,
  } : null;
  const workbookImport = !sourceChangeOrder && !usePrimaryEstimate && workbookBase64
    ? workbookFromBase64(workbookBase64, sheetName, fileName)
    : null;
  const selectedSheetName = sourceChangeOrder
    ? "Approved Change Order"
    : primarySnapshot ? "Primary Estimate" : workbookImport?.selectedSheetName || sheetName || "Imported Estimate";
  const sourceGroups = sourceChangeOrder
    ? [approvedChangeOrderCommitmentGroup(sourceChangeOrder, sourceChangeOrderLines)]
    : primaryParsed ? applyPrimaryEstimateCombinations(primaryParsed.groups, estimateCombinations)
      : workbookImport?.parsed.groups || groupsFromPayload(body.groups);
  const groups = sourceGroups.map((group) => ({
    ...group,
    lineItems: group.lineItems.filter((line) => (
      !isCommitmentMakerExcludedLine(line.costCode, line.description)
    )),
  }));
  const sourceRowCount = sourceChangeOrder
    ? rawSourceChangeOrderLines.length
    : primaryParsed?.sourceRowCount ?? (workbookImport?.parsed.sourceRowCount || Number(body.sourceRowCount) || 0);
  const skippedRows = sourceChangeOrder
    ? sourceChangeOrderLines.length - groups[0].lineItems.length
    : primaryParsed?.skippedRows ?? (workbookImport?.parsed.skippedRows || Number(body.skippedRows) || 0);
  const warnings = sourceChangeOrder
    ? skippedRows > 0 ? [`${skippedRows} change-order line(s) without usable quantity, cost, or WBS data were excluded.`] : []
    : primaryParsed?.warnings || workbookImport?.parsed.warnings || (Array.isArray(body.warnings) ? body.warnings.map(readText).filter(Boolean) : []);
  const effectiveFileName = sourceChangeOrder
    ? `Procore CO ${sourceChangeOrder.number || sourceChangeOrder.packageId}`
    : sourceEstimate ? sourceEstimate.name : fileName;
  const importFingerprint = createHash("sha256")
    .update(JSON.stringify({ projectId, changeOrderPackageId, target, existingCommitmentId, selectedSheetName, groups,
      ...(sourceEstimate ? { estimateIdentity: [companyId, sourceEstimate.bidBoardProjectId, sourceEstimate.proposalId],
        estimateUpdatedAt: primarySnapshot?.proposal.updated_at } : {}),
    }))
    .digest("hex");
  workbookWbsRecords ??= sourceChangeOrder ? undefined : await readCommitmentMakerWbs({
    companyId, projectId, forceLive: mode === "create", load: loadLiveWbs,
  });
  if (mode === "preview" && workbookWbsRecords && !loadedWbsLive) {
    const index = buildWbsIndex(workbookWbsRecords);
    // New project codes may have been added since the last preview. Refresh once
    // if the cached snapshot cannot resolve this workbook, before rejecting it.
    if (groups.some(group => group.lineItems.some(line => !resolveWbs(line, index)))) {
      workbookWbsRecords = await readCommitmentMakerWbs({ companyId, projectId, forceLive: true, load: loadLiveWbs });
    }
  }
  const [sourceAliases, plan] = await Promise.all([
    sourceChangeOrder
      ? resolveChangeOrderSourceAliases(companyId, projectId, sourceChangeOrder)
      : [],
    buildPlan({
      accessToken,
      companyId,
      projectId,
      groups,
      importFingerprint,
      target,
      existingCommitmentId,
      sourceChangeOrderId: sourceChangeOrder?.packageId || "",
      useSynchronizedData: true,
      wbsRecordsOverride: workbookWbsRecords,
    }),
  ]);
  const liveCommitments = mode === "create"
    ? await fetchCommitments(accessToken, companyId, projectId)
    : [];
  if (usePrimaryEstimate) {
    if (estimateImportState?.status === "deleted") {
      const deletedIds = new Set(estimateImportState.targets.map(target => target.id));
      for (const group of plan.groups) {
        if (deletedIds.has(group.existingContractId)) { group.existingContractId = ""; group.action = "create"; }
      }
      const numbers = planNextPurchaseOrderNumbers((verifiedEstimateCommitments || []).map(record => record.number), plan.groups.length);
      plan.groups.forEach((group, index) => { if (group.action === "create") group.number = numbers[index]; });
    }
    const block = primaryEstimateImportBlock(estimateImportState, importFingerprint);
    if (block) plan.validationErrors.push(block);
    if (!block && estimateImportState && estimateImportState.status !== "deleted") {
      for (const group of plan.groups) {
        const prior = estimateImportState.targets.find(target => target.name === group.name);
        if (prior) {
          group.existingContractId = prior.id;
          group.number = prior.number;
          group.action = "resume";
        }
      }
    }
  }
  if (mode === "create") {
    for (const group of plan.groups.filter((candidate) => candidate.existingContractId)) {
      const liveCommitment = liveCommitments.find(
        (commitment) => readId(commitment) === group.existingContractId,
      );
      if (!liveCommitment) {
        plan.validationErrors.push(`PO ${group.number || group.existingContractId} could not be verified live on this project.`);
      } else if (!commitmentUsesParadiseVendor(liveCommitment, plan.vendor.id)) {
        plan.validationErrors.push(`PO ${group.number || group.existingContractId} is not currently assigned to ${COMMITMENT_MAKER_VENDOR_NAME}.`);
      }
    }
  }
  let removableTargetCommitmentId = "";
  let removalStatus: "completed" | "removing" | "" = "";
  let removalError = "";
  let plannedFingerprint = importFingerprint;
  let combinedComponents: PlannedLine[] = [];
  if (sourceChangeOrder) {
    const [claim, removalTarget] = await Promise.all([
      inspectCommitmentMakerChangeOrderClaim({
        companyId,
        projectId,
        aliases: sourceAliases,
        targetKind: target,
        requestedTargetCommitmentId: target === "existing_purchase_order" ? existingCommitmentId : "",
      }),
      getCommitmentMakerChangeOrderRemovalTarget({ companyId, projectId, aliases: sourceAliases }),
    ]);
    if (claim.blockReason) plan.validationErrors.push(claim.blockReason);
    const group = plan.groups[0];
    // A partial import must resume the same line layout it started writing.
    if (group && claim.resumeFingerprint !== importFingerprint) {
      const combined = combineApprovedChangeOrderLines(group.lineItems);
      if (combined.componentLines.length) {
        group.lineItems = combined.lineItems;
        group.total = combined.lineItems.reduce((cents, line) => cents + Math.round(commitmentMakerLineAmount(line) * 100), 0) / 100;
        combinedComponents = combined.componentLines;
        plannedFingerprint = COMBINED_CO_FINGERPRINT_PREFIX + importFingerprint;
      }
    }
    if (!claim.blockReason && claim.resumeFingerprint && claim.resumeFingerprint !== plannedFingerprint) {
      plan.validationErrors.push("The change-order lines changed since the previous attempt. Review the lines already on the PO before retrying.");
    }
    removableTargetCommitmentId = removalTarget?.targetCommitmentId || "";
    removalStatus = removalTarget?.status || "";
    removalError = removalTarget?.lastError || "";
  }

  const preview = {
    success: plan.validationErrors.length === 0,
    mode: "preview",
    projectId,
    companyId,
    fileName: effectiveFileName,
    sheetName: selectedSheetName,
    vendor: plan.vendor,
    contractType: "Purchase Order",
    finalStatus: "Approved",
    sourceType: sourceChangeOrder ? "approved_change_order" : usePrimaryEstimate ? "primary_estimate" : "estimate",
    sourceEstimate,
    parsedSource: primaryParsed,
    estimateCombinations: usePrimaryEstimate ? estimateCombinations : undefined,
    sourceChangeOrder,
    removableTargetCommitmentId,
    removalStatus,
    removalError,
    target,
    existingCommitmentId: target === "existing_purchase_order" ? existingCommitmentId : "",
    taskAssignees: null,
    costType: COMMITMENT_MAKER_COST_TYPE,
    previewFingerprint: plannedFingerprint,
    sourceRowCount,
    skippedRows,
    warnings: [...new Set([...warnings, ...plan.warnings])],
    validationErrors: plan.validationErrors,
    groups: plan.groups,
    totals: {
      groups: plan.groups.length,
      lineItems: plan.groups.reduce((sum, group) => sum + group.lineItems.length, 0),
      amount: plan.groups.reduce((sum, group) => sum + group.total, 0),
    },
  };

  if (mode === "preview") return NextResponse.json(preview);
  if (!previewFingerprint || previewFingerprint !== plannedFingerprint) {
    return NextResponse.json(
      { error: "The source, project, or target changed after preview. Preview it again before creating commitments." },
      { status: 409 }
    );
  }
  if (plan.validationErrors.length > 0) {
    return NextResponse.json({ ...preview, error: "Commitment creation is blocked by validation errors." }, { status: 409 });
  }

  let changeOrderClaim: Awaited<ReturnType<typeof claimCommitmentMakerChangeOrder>> | null = null;
  if (sourceChangeOrder) {
    try {
      changeOrderClaim = await claimCommitmentMakerChangeOrder({
        companyId,
        projectId,
        sourceKind: sourceChangeOrder.sourceKind,
        sourceId: sourceChangeOrder.packageId,
        sourceNumber: sourceChangeOrder.number,
        sourceTitle: sourceChangeOrder.title,
        aliases: sourceAliases,
        targetKind: target,
        requestedTargetCommitmentId: target === "existing_purchase_order" ? existingCommitmentId : "",
        requestFingerprint: plannedFingerprint,
      });
    } catch (error) {
      if (error instanceof CommitmentMakerChangeOrderClaimError) {
        return NextResponse.json({ ...preview, success: false, error: error.message }, { status: error.status });
      }
      throw error;
    }

    if (changeOrderClaim.targetCommitmentId) {
      const claimedCommitment = liveCommitments.find(
        (commitment) => readId(commitment) === changeOrderClaim?.targetCommitmentId,
      );
      if (!claimedCommitment) {
        await failCommitmentMakerChangeOrderClaim({
          ...changeOrderClaim,
          error: `Previously claimed PO ${changeOrderClaim.targetCommitmentId} is no longer available.`,
        });
        return NextResponse.json(
          { ...preview, success: false, error: `The originally claimed PO ${changeOrderClaim.targetCommitmentId} is no longer available; another PO will not be created.` },
          { status: 409 },
        );
      }
      if (!commitmentUsesParadiseVendor(claimedCommitment, plan.vendor.id)) {
        const error = `The originally claimed PO ${changeOrderClaim.targetCommitmentId} is no longer assigned to ${COMMITMENT_MAKER_VENDOR_NAME}.`;
        await failCommitmentMakerChangeOrderClaim({
          ...changeOrderClaim,
          error,
        });
        return NextResponse.json({ ...preview, success: false, error }, { status: 409 });
      }
      for (const group of plan.groups) {
        group.existingContractId = changeOrderClaim.targetCommitmentId;
        group.number = readText(claimedCommitment.number);
        group.action = target === "existing_purchase_order" ? "append" : "resume";
      }
    }
  }

  if (plan.vendor.willAddToProject) {
    try {
      await addVendorToProject({ accessToken, companyId, projectId, vendorId: plan.vendor.id });
    } catch (error) {
      if (changeOrderClaim) {
        await failCommitmentMakerChangeOrderClaim({
          ...changeOrderClaim,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  const checkCreationBatch = commitmentMakerCreationBatch(usePrimaryEstimate);
  const results: UnknownRecord[] = [];
  const estimateClaim = usePrimaryEstimate ? await claimPrimaryEstimateImport({ companyId, projectId,
    fingerprint: importFingerprint, combinations: estimateCombinations }) : null;
  const estimateTargets = estimateImportState?.status === "deleted" ? [] : [...(estimateImportState?.targets || [])];
  let failure: UnknownRecord | null = null;
  const currentCommitments = [...liveCommitments];
  for (const group of plan.groups) {
    const completed = estimateTargets.find(target => target.id === group.existingContractId)?.completedResult;
    if (completed && liveCommitments.some(record => readId(record) === group.existingContractId && readText(record.status).toLowerCase() === "approved")) {
      results.push(completed);
      continue;
    }
    let contractId = group.existingContractId;
    let createdContract = false;
    let actualNumber = group.number;
    let reusedLineItems = 0;
    const ownedLineItems: CommitmentMakerOwnedLineItem[] = [];
    try {
      checkCreationBatch();
      if (!contractId) {
        const duplicate = findExistingByFingerprint(currentCommitments, group.fingerprint)
          || (sourceChangeOrder && changeOrderClaim?.reconcileUnconfirmedCreate
            ? findExistingChangeOrderPurchaseOrder(
                currentCommitments,
                group.name,
                COMMITMENT_MAKER_VENDOR_NAME,
              )
            : null);
        if (duplicate) {
          if (commitmentVendorId(duplicate) !== plan.vendor.id) {
            throw new Error(
              `The existing PO for group "${group.name}" is not assigned to ${COMMITMENT_MAKER_VENDOR_NAME}.`
            );
          }
          contractId = readId(duplicate);
        } else {
          const refreshedNumber = planNextPurchaseOrderNumbers(
            purchaseOrderCommitments(currentCommitments).map((record) => record.number),
            1
          )[0];
          actualNumber = refreshedNumber;
          const response = await procoreJson({
            path: `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(
              projectId
            )}/commitment_contracts`,
            method: "POST",
            accessToken,
            companyId,
            body: {
              type: "PurchaseOrderContract",
              number: refreshedNumber,
              title: group.name,
              status: "Draft",
              vendor_id: Number(plan.vendor.id) || plan.vendor.id,
              accounting_method: "unit",
              private: false,
              show_line_items_to_non_admins: true,
              origin_data: originDataFor(group.fingerprint),
            },
          });
          if (!response.ok) {
            throw rejectedMutation(`Procore rejected PO ${refreshedNumber}`, response);
          }
          const created = unwrapData(response.payload);
          contractId = readId(created);
          createdContract = true;
          if (!contractId) throw new Error(`Procore created PO ${refreshedNumber} without returning its ID.`);
          currentCommitments.push({
            id: contractId,
            number: refreshedNumber,
            title: group.name,
            status: "Draft",
            type: "purchase_order",
            vendor_id: plan.vendor.id,
          });
        }
      }

      if (changeOrderClaim && contractId) {
        await setCommitmentMakerChangeOrderTarget({
          ...changeOrderClaim,
          targetCommitmentId: contractId,
        });
      }
      if (estimateClaim && contractId && !estimateTargets.some(target => target.id === contractId)) {
        estimateTargets.push({ name: group.name, id: contractId, number: actualNumber });
        // Persist the PO ID before adding any lines so a rate-limit continuation
        // resumes the same target even though Procore omits origin_data on reads.
        await savePrimaryEstimateImport(estimateClaim, estimateTargets);
      }
      checkCreationBatch();
      const existingLines = await fetchContractLineItems({ accessToken, companyId, projectId, contractId });
      const existingComponent = combinedComponents.find(line => lineAlreadyExists(line, existingLines));
      if (existingComponent) {
        throw new Error(`PO ${actualNumber} already contains a separate ${existingComponent.quantity} ${existingComponent.uom} line for "${existingComponent.description}". Review that line before adding the combined quantity.`);
      }
      const priorOwnedLineItems = changeOrderClaim
        ? await findIncompleteChangeOrderOwnedLines({
            applicationId: changeOrderClaim.applicationId,
            targetCommitmentId: contractId,
          })
        : estimateTargets.find(target => target.id === contractId)?.ownedLineItems || [];
      const verifiedPriorOwnedLines = auditedCommitmentLinesById(priorOwnedLineItems, existingLines);
      const usedPriorOwnedLineIds = new Set<string>();
      const missingLines: PlannedLine[] = [];
      for (const line of group.lineItems) {
        const matchingExistingLines = existingLines.filter((record) => commitmentLineMatches(line, record));
        if (matchingExistingLines.length > 0) {
          const priorOwnedLine = verifiedPriorOwnedLines.find((ownedLine) => (
            !usedPriorOwnedLineIds.has(ownedLine.id)
            && matchingExistingLines.some((record) => readId(record) === ownedLine.id)
            && commitmentLineMatchesPayload(ownedLine.payload, matchingExistingLines.find(
              (record) => readId(record) === ownedLine.id,
            ) || {})
            &&
            commitmentLinePayloadMatchesPlanned(ownedLine.payload, line)
          ));
          if (priorOwnedLine) {
            ownedLineItems.push(priorOwnedLine);
            usedPriorOwnedLineIds.add(priorOwnedLine.id);
          } else {
            reusedLineItems += 1;
          }
          continue;
        }
        missingLines.push(line);
      }
      for (const line of missingLines) {
        checkCreationBatch();
        const payload = commitmentMakerLineCreatePayload(line);
        const response = await procoreJson({
          path: `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(
            projectId
          )}/commitment_contracts/${encodeURIComponent(contractId)}/line_items`,
          method: "POST",
          accessToken,
          companyId,
          body: payload,
        });
        if (!response.ok) {
          throw rejectedMutation(`Procore rejected line "${line.description}"`, response);
        }
        const lineId = readId(unwrapData(response.payload));
        if (!lineId) {
          throw new ProcoreMutationOutcomeUnknownError(
            `Procore accepted line "${line.description}" without returning its ID. Refresh after five minutes so the PO can be reviewed safely.`,
          );
        }
        ownedLineItems.push({ id: lineId, payload });
        if (estimateClaim) {
          const checkpoint = estimateTargets.find(target => target.id === contractId);
          if (!checkpoint) throw new Error("The PO checkpoint is missing.");
          checkpoint.ownedLineItems = [...ownedLineItems];
          await savePrimaryEstimateImport(estimateClaim, estimateTargets);
        }
      }

      checkCreationBatch();
      const populatedLines = await fetchContractLineItems({ accessToken, companyId, projectId, contractId });
      const verifiedOwnedLineItems = auditedCommitmentLinesById(ownedLineItems, populatedLines);
      if (verifiedOwnedLineItems.length !== ownedLineItems.length) {
        throw new ProcoreMutationOutcomeUnknownError(
          `Only ${verifiedOwnedLineItems.length} of ${ownedLineItems.length} confirmed PO lines could be verified after creation. Refresh after five minutes so the PO can be reviewed safely.`,
        );
      }

      checkCreationBatch();
      const approveResponse = await procoreJson({
        path: `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(
          projectId
        )}/commitment_contracts/${encodeURIComponent(contractId)}`,
        method: "PATCH",
        accessToken,
        companyId,
        body: { status: "Approved" },
      });
      if (!approveResponse.ok) {
        throw rejectedMutation(`PO ${actualNumber} was populated but could not be approved`, approveResponse);
      }

      const result = {
        success: true,
        group: group.name,
        number: actualNumber,
        contractId,
        createdContract,
        createdLineItems: ownedLineItems.length,
        reusedLineItems,
        status: "Approved",
      };
      const auditRecorded = await writeAudit({
        action: createdContract ? "create" : group.action === "append" ? "append-lines" : "resume",
        entityId: contractId,
        userEmail,
        changes: {
          projectId,
          fileName: effectiveFileName,
          sheetName: selectedSheetName,
          sourceChangeOrder,
          sourceEstimate,
          fingerprint: group.fingerprint,
          ownedLineItems,
          ...result,
        },
      });
      if (!auditRecorded) {
        throw new Error("The PO was updated, but its line ownership audit could not be saved.");
      }
      if (estimateClaim) {
        const checkpoint = estimateTargets.find(target => target.id === contractId);
        if (!checkpoint) throw new Error("The PO checkpoint is missing.");
        checkpoint.completedResult = result;
        checkpoint.ownedLineItems = [...ownedLineItems];
        await savePrimaryEstimateImport(estimateClaim, estimateTargets);
      }
      results.push(result);
    } catch (error) {
      failure = {
        success: false,
        group: group.name,
        number: actualNumber,
        contractId: contractId || null,
        status: error instanceof CommitmentMakerRateLimitError
          ? "Paused - Procore rate limit"
          : contractId ? "Draft - attention required" : "Not created",
        continuing: error instanceof CommitmentMakerBatchPending,
        rateLimited: error instanceof CommitmentMakerRateLimitError,
        rateLimitUntil: error instanceof CommitmentMakerRateLimitError ? error.rateLimitUntil : undefined,
        error: error instanceof Error ? error.message : String(error),
        outcomeUnknown: error instanceof ProcoreMutationOutcomeUnknownError,
        createdLineItems: ownedLineItems.length,
        reusedLineItems,
      };
      results.push(failure);
      const errorAuditRecorded = await writeAudit({
        action: "error",
        entityId: contractId || group.fingerprint,
        userEmail,
        changes: {
          projectId,
          fileName: effectiveFileName,
          sheetName: selectedSheetName,
          applicationId: changeOrderClaim?.applicationId,
          sourceEstimate,
          ownedLineItems,
          ...failure,
        },
      });
      if (!errorAuditRecorded && changeOrderClaim && ownedLineItems.length > 0) {
        failure.outcomeUnknown = true;
        failure.error = `${readText(failure.error)} The accepted PO line ownership could not be saved, so automated retry is blocked.`;
        await markCommitmentMakerChangeOrderClaimUncertain({
          ...changeOrderClaim,
          targetCommitmentId: contractId || changeOrderClaim.targetCommitmentId,
          error: readText(failure.error),
        });
      }
      break;
    }
  }

  let taskError = "";
  if (estimateClaim) {
    await savePrimaryEstimateImport(estimateClaim, estimateTargets,
      !failure ? "completed" : (failure.rateLimited === true || failure.continuing === true) && failure.outcomeUnknown !== true ? "retryable" : "uncertain");
  }
  let tasksQueued = false;
  if (!failure && sourceChangeOrder?.sourceKind === "change_order_package") {
    try {
      await enqueueCommitmentMakerTasks({
        companyId,
        projectId,
        changeOrder: sourceChangeOrder,
        sourceKind: sourceChangeOrder.sourceKind,
        userEmail,
        taskKinds: ["aia_billing"],
      });
      tasksQueued = true;
      await writeAudit({
        action: "change-order-tasks-queued",
        entityId: sourceChangeOrder.packageId,
        userEmail,
        changes: { projectId, changeOrder: sourceChangeOrder },
      });
      const syncSecret = String(process.env.PROCORE_SYNC_SECRET || "").trim();
      if (syncSecret) {
        try {
          const dispatchResponse = await fetch(`${request.nextUrl.origin}/api/background/commitment-maker-tasks`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-sync-secret": syncSecret },
            body: "{}",
            signal: AbortSignal.timeout(3_000),
          });
          if (!dispatchResponse.ok && dispatchResponse.status !== 202) {
            console.warn(`Commitment Maker task background dispatch returned ${dispatchResponse.status}; the durable queue will retry.`);
          }
        } catch (dispatchError) {
          console.warn("Commitment Maker task background dispatch failed; the durable queue will retry.", dispatchError);
        }
      }
    } catch (queueError) {
      taskError = queueError instanceof Error ? queueError.message : String(queueError);
      await writeAudit({
        action: "change-order-task-error",
        entityId: sourceChangeOrder.packageId,
        userEmail,
        changes: { projectId, changeOrder: sourceChangeOrder, error: taskError },
      });
    }
  }

  if (changeOrderClaim) {
    const targetCommitmentId = readText(results.find((result) => result.contractId)?.contractId)
      || changeOrderClaim.targetCommitmentId;
    if (failure || taskError) {
      if (failure?.outcomeUnknown !== true) {
        await failCommitmentMakerChangeOrderClaim({
          ...changeOrderClaim,
          targetCommitmentId,
          error: taskError || readText(failure?.error) || "Commitment Maker stopped before completion.",
        });
      }
    } else if (targetCommitmentId) {
      await completeCommitmentMakerChangeOrderClaim({
        ...changeOrderClaim,
        targetCommitmentId,
      });
    } else {
      await failCommitmentMakerChangeOrderClaim({
        ...changeOrderClaim,
        error: "Commitment Maker finished without a target PO ID.",
      });
      taskError = "The change order could not be tied to its target PO.";
    }
  }

  return NextResponse.json(
    {
      success: !failure && !taskError,
      mode: "create",
      projectId,
      companyId,
      tokenSource,
      vendor: plan.vendor,
      results,
      sourceChangeOrder,
      taskResult: null,
      tasksQueued,
      outcomeUnknown: failure?.outcomeUnknown === true,
      taskError: taskError || undefined,
      continuing: failure?.continuing === true && failure.outcomeUnknown !== true,
      resumeAt: failure?.continuing === true ? new Date(Date.now() + 250).toISOString() : undefined,
      rateLimited: failure?.rateLimited === true,
      rateLimitUntil: failure?.rateLimitUntil,
      // Durable CO/primary-estimate claims bind continuations to their POs.
      // Workbook imports can repeat automatically only before a PO is created.
      retryable: (failure?.rateLimited === true || failure?.continuing === true) && failure?.outcomeUnknown !== true && !taskError
        && (Boolean(changeOrderClaim) || Boolean(estimateClaim) || results.every((result) => !result.contractId && result.success !== true)),
      created: results.filter((result) => result.success === true && result.createdContract === true).length,
      resumed: results.filter((result) => result.success === true && result.createdContract === false && target !== "existing_purchase_order").length,
      addedToExisting: results.filter((result) => result.success === true && target === "existing_purchase_order").length,
      failed: failure ? 1 : 0,
      error: failure
        ? failure.outcomeUnknown === true
          ? readText(failure.error)
          : `${readText(failure.error)} ${Number(failure.createdLineItems) || 0} line(s) from this import are confirmed on the PO. ${failure.rateLimited ? "Wait until the rate limit resets. " : ""}Preview again to safely add the remaining lines.`
        : taskError
          ? "The commitments were created, but the required change-order follow-up tasks need attention. Retry to repair the tasks without duplicating the POs."
          : undefined,
    },
    {
      status: failure?.continuing === true && failure.outcomeUnknown !== true ? 202 : failure?.rateLimited === true && failure.outcomeUnknown !== true ? 429 : failure || taskError ? 502 : 200,
      headers: failure?.rateLimited === true ? {
        "Retry-After": String(Math.max(1, Math.ceil((Date.parse(readText(failure.rateLimitUntil)) - Date.now()) / 1_000))),
      } : undefined,
    }
  );
}

async function handleDelete(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as UnknownRecord;
  const projectId = readText(body.projectId ?? body.project_id);
  const companyId = readText(body.companyId ?? procoreConfig.companyId);
  const changeOrderPackageId = readText(body.changeOrderPackageId ?? body.change_order_package_id);
  if (!projectId || !changeOrderPackageId) {
    return NextResponse.json({ error: "Select the project and approved change order to remove." }, { status: 400 });
  }
  if (!companyId) return NextResponse.json({ error: "Missing Procore company ID." }, { status: 400 });

  const accessProjectId = readText(request.headers.get(COMMITMENT_MAKER_PROJECT_HEADER));
  const signedAccessToken = readText(request.headers.get(COMMITMENT_MAKER_ACCESS_HEADER));
  const hasSignedProjectAccess = accessProjectId === projectId
    && await verifyCommitmentMakerAccessToken(accessProjectId, signedAccessToken).catch(() => false);
  const sessionUserEmail = hasSignedProjectAccess ? null : await getCurrentUserEmail();
  if (!hasSignedProjectAccess && !sessionUserEmail) {
    return NextResponse.json({ error: "Authentication or a valid Procore Project Home link is required." }, { status: 401 });
  }
  const userEmail = sessionUserEmail || "procore-project-link@pmcdecor.com";

  const cookieToken = readText(request.cookies.get("procore_access_token")?.value);
  const { accessToken } = await getCommitmentMakerProcoreToken(cookieToken);

  const resolved = await resolveApprovedChangeOrder({
    accessToken,
    companyId,
    projectId,
    packageId: changeOrderPackageId,
    useLive: true,
  });
  const sourceChangeOrder = resolved?.changeOrder || null;
  if (!sourceChangeOrder) {
    return NextResponse.json({ error: "The selected approved change order is no longer available." }, { status: 409 });
  }
  const sourceAliases = await resolveChangeOrderSourceAliases(companyId, projectId, sourceChangeOrder);
  const removalTarget = await getCommitmentMakerChangeOrderRemovalTarget({
    companyId,
    projectId,
    aliases: sourceAliases,
  });
  if (!removalTarget) {
    return NextResponse.json({ error: "This change order does not have a completed PO assignment to remove." }, { status: 409 });
  }

  const rawLines = resolved?.liveLines !== null
    ? resolved.liveLines
    : await fetchApprovedChangeOrderLines({
        accessToken,
        companyId,
        projectId,
        changeOrder: sourceChangeOrder,
        useLive: true,
      });
  const enrichedLines = await enrichChangeOrderLinesFromEstimate({
    companyId,
    projectId,
    changeOrder: sourceChangeOrder,
    sourceLines: rawLines,
  });
  const sourceGroup = approvedChangeOrderCommitmentGroup(sourceChangeOrder, enrichedLines);
  sourceGroup.lineItems = sourceGroup.lineItems.filter((line) => (
    !isCommitmentMakerExcludedLine(line.costCode, line.description)
  ));
  const importFingerprint = createHash("sha256")
    .update(JSON.stringify({
      projectId,
      changeOrderPackageId,
      target: "existing_purchase_order",
      existingCommitmentId: removalTarget.targetCommitmentId,
      selectedSheetName: "Approved Change Order",
      groups: [sourceGroup],
    }))
    .digest("hex");
  const plan = await buildPlan({
    accessToken,
    companyId,
    projectId,
    groups: [sourceGroup],
    importFingerprint,
    target: "existing_purchase_order",
    existingCommitmentId: removalTarget.targetCommitmentId,
    sourceChangeOrderId: sourceChangeOrder.packageId,
  });
  if (plan.validationErrors.length > 0 || plan.groups.length !== 1 || plan.groups[0].lineItems.length === 0) {
    return NextResponse.json({
      error: plan.validationErrors[0] || "The original change-order lines could not be reconstructed safely.",
    }, { status: 409 });
  }
  const targetCommitment = plan.commitments.find((record) => readId(record) === removalTarget.targetCommitmentId);
  if (!targetCommitment || readText(targetCommitment.status).toLowerCase() !== "approved") {
    return NextResponse.json({ error: "The assigned PO must be Approved before these lines can be removed." }, { status: 409 });
  }

  const audit = await findCompletedChangeOrderAudit({
    projectId,
    sourceChangeOrderId: sourceChangeOrder.packageId,
    targetCommitmentId: removalTarget.targetCommitmentId,
  });
  const plannedLines = removalTarget.requestFingerprint.startsWith(COMBINED_CO_FINGERPRINT_PREFIX)
    ? combineApprovedChangeOrderLines(plan.groups[0].lineItems).lineItems
    : plan.groups[0].lineItems;
  const expectedLineCount = Number(audit?.createdLineItems);
  let ownedLines: CommitmentMakerOwnedLineItem[] | null = null;
  try {
    ownedLines = audit
      ? commitmentMakerOwnedLineItemsFromAudit(audit, expectedLineCount)
      : null;
  } catch (error) {
    return NextResponse.json({
      error: `${error instanceof Error ? error.message : String(error)} No Procore changes were made.`,
    }, { status: 409 });
  }
  if (body.recoverRemoval === true) {
    if (removalTarget.status !== "removing") {
      return NextResponse.json({ error: "This PO assignment does not need recovery." }, { status: 409 });
    }
    if (
      !audit
      || Number(audit.reusedLineItems) !== 0
      || !Number.isInteger(expectedLineCount)
      || expectedLineCount < 1
    ) {
      return NextResponse.json({
        error: "The original successful PO append audit could not be verified. No Procore changes were made.",
      }, { status: 409 });
    }
    const recoveryClaim = await claimCommitmentMakerChangeOrderRemovalRecovery({
      companyId,
      projectId,
      aliases: sourceAliases,
    });
    const currentLines = await fetchContractLineItems({
      accessToken,
      companyId,
      projectId,
      contractId: recoveryClaim.targetCommitmentId,
    });
    const recoveredOwnedLines = ownedLines
      ? reconciledOwnedLineItems(ownedLines, currentLines)
      : null;
    const verifiedLineCount = recoveredOwnedLines
      ? auditedCommitmentLinesById(recoveredOwnedLines, currentLines).length
      : countExactCommitmentLines(plannedLines, currentLines);
    if (verifiedLineCount !== expectedLineCount) {
      const recoveryError = `Recovery verified ${verifiedLineCount} of ${expectedLineCount} original PO lines. No Procore changes were made.`;
      await markCommitmentMakerChangeOrderRemovalUncertain({ ...recoveryClaim, error: recoveryError });
      return NextResponse.json({ error: recoveryError }, { status: 409 });
    }
    if (recoveredOwnedLines && audit) {
      await updateCompletedChangeOrderOwnedLines(audit, recoveredOwnedLines);
    }
    await completeCommitmentMakerChangeOrderRemovalRecovery(recoveryClaim);
    await writeAudit({
      action: "remove-recovered",
      entityId: recoveryClaim.targetCommitmentId,
      userEmail,
      changes: {
        projectId,
        sourceChangeOrder,
        verifiedLineItems: verifiedLineCount,
        applicationId: recoveryClaim.applicationId,
      },
    });
    return NextResponse.json({
      success: true,
      recovered: true,
      targetCommitmentId: recoveryClaim.targetCommitmentId,
      verifiedLineItems: verifiedLineCount,
    });
  }
  if (removalTarget.status !== "completed") {
    return NextResponse.json({
      error: "This PO removal is uncertain and must be repaired before it can be deleted again.",
    }, { status: 409 });
  }
  if (
    !audit
    || (!ownedLines && Number(audit.reusedLineItems) !== 0)
    || !Number.isInteger(expectedLineCount)
    || expectedLineCount < 1
    || (!ownedLines && expectedLineCount !== plannedLines.length)
    || (!ownedLines && readText(audit.fingerprint) !== plan.groups[0].fingerprint)
  ) {
    return NextResponse.json({
      error: "The original add did not create every matched PO line, so automatic removal is blocked.",
    }, { status: 409 });
  }

  let removalClaim: Awaited<ReturnType<typeof claimCommitmentMakerChangeOrderRemoval>> | null = null;
  let contractPath = "";
  let claimCanReturnToCompleted = true;
  const restoreApprovedStatus = async () => {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await procoreJson({
        path: contractPath,
        method: "PATCH",
        accessToken,
        companyId,
        body: { status: "Approved" },
      });
      if (response.ok) return;
      lastStatus = response.status;
    }
    throw new Error(`The PO could not be restored to Approved (${lastStatus}).`);
  };
  try {
    removalClaim = await claimCommitmentMakerChangeOrderRemoval({ companyId, projectId, aliases: sourceAliases });
    const existingLines = await fetchContractLineItems({
      accessToken,
      companyId,
      projectId,
      contractId: removalClaim.targetCommitmentId,
    });
    const removalLines = ownedLines
      ? auditedCommitmentLinesById(ownedLines, existingLines)
      : historicalCommitmentLineRemovals(plannedLines, existingLines);
    const lineIds = removalLines.map((line) => line.id);
    const alreadyAbsentLineItems = expectedLineCount - lineIds.length;
    const retainedLineItems = Number(audit.reusedLineItems) || 0;
    contractPath = `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(
      projectId
    )}/commitment_contracts/${encodeURIComponent(removalClaim.targetCommitmentId)}`;
    if (lineIds.length > 0) {
      const draftResponse = await procoreJson({
        path: contractPath,
        method: "PATCH",
        accessToken,
        companyId,
        body: { status: "Draft" },
      });
      if (!draftResponse.ok) {
        throw new Error(`Procore would not move the PO to Draft (${draftResponse.status}); no lines were deleted.`);
      }
      claimCanReturnToCompleted = false;
    }

    let deleteError = "";
    for (const lineId of lineIds) {
      try {
        const response = await procoreJson({
          path: `${contractPath}/line_items/${encodeURIComponent(lineId)}`,
          method: "DELETE",
          accessToken,
          companyId,
        });
        if (!response.ok) {
          deleteError = `Procore rejected a line deletion (${response.status})${upstreamError(response)}.`;
          break;
        }
      } catch (error) {
        deleteError = `A Procore line deletion request failed: ${error instanceof Error ? error.message : String(error)}.`;
        break;
      }
    }
    const remainingLines = await fetchContractLineItems({
      accessToken,
      companyId,
      projectId,
      contractId: removalClaim.targetCommitmentId,
    });
    const remainingIds = new Set(remainingLines.map(readId));
    const undeletedIds = lineIds.filter((lineId) => remainingIds.has(lineId));
    if (deleteError || undeletedIds.length > 0) {
      const deletionFailure = deleteError
        || `Procore retained ${undeletedIds.length} targeted line${undeletedIds.length === 1 ? "" : "s"}.`;
      const missingLineIndexes = lineIds
        .map((lineId, index) => remainingIds.has(lineId) ? -1 : index)
        .filter((index) => index >= 0);
      const restoredLineIds = new Map<string, string>();
      try {
        for (const index of missingLineIndexes) {
          const deletedLineId = removalLines[index].id;
          const response = await procoreJson({
            path: `${contractPath}/line_items`,
            method: "POST",
            accessToken,
            companyId,
            body: removalLines[index].payload,
          });
          if (!response.ok) {
            throw new Error(
              `Not every deleted PO line could be restored: Procore returned ${response.status}${upstreamError(response)}`,
            );
          }
          const restoredLineId = readId(unwrapData(response.payload));
          if (!restoredLineId) {
            throw new Error("A restored PO line did not return its new Procore line ID.");
          }
          restoredLineIds.set(deletedLineId, restoredLineId);
          removalLines[index] = { ...removalLines[index], id: restoredLineId };
        }
        const restoredLines = await fetchContractLineItems({
          accessToken,
          companyId,
          projectId,
          contractId: removalClaim.targetCommitmentId,
        });
        const restoredLineCount = auditedCommitmentLinesById(removalLines, restoredLines).length;
        if (restoredLineCount !== removalLines.length) {
          throw new Error(`Only ${restoredLineCount} of ${removalLines.length} deleted PO lines could be verified after restoration.`);
        }
        if (ownedLines && audit) {
          await updateCompletedChangeOrderOwnedLines(
            audit,
            ownedLines.map((ownedLine) => ({
              ...ownedLine,
              id: restoredLineIds.get(ownedLine.id) || ownedLine.id,
            })),
          );
        }
        await restoreApprovedStatus();
      } catch (recoveryError) {
        const recoveryMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
        throw new Error(`${deletionFailure} Automatic recovery also failed: ${recoveryMessage}`);
      }
      claimCanReturnToCompleted = true;
      throw new CommitmentMakerChangeOrderClaimError(
        `${deletionFailure} The original PO lines were restored and no assignment changed.`,
      );
    }

    if (lineIds.length > 0) {
      try {
        await restoreApprovedStatus();
      } catch (approvalError) {
        const approvalMessage = approvalError instanceof Error ? approvalError.message : String(approvalError);
        throw new Error(`All ${lineIds.length} target lines were deleted, but ${approvalMessage}`);
      }
    }

    await completeCommitmentMakerChangeOrderRemoval(removalClaim);
    await writeAudit({
      action: "remove-lines",
      entityId: removalClaim.targetCommitmentId,
      userEmail,
      changes: {
        projectId,
        sourceChangeOrder,
        removedLineItems: lineIds.length,
        alreadyAbsentLineItems,
        retainedLineItems,
        applicationId: removalClaim.applicationId,
      },
    });
    return NextResponse.json({
      success: true,
      targetCommitmentId: removalClaim.targetCommitmentId,
      removedLineItems: lineIds.length,
      alreadyAbsentLineItems,
      retainedLineItems,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (removalClaim) {
      if (!claimCanReturnToCompleted && contractPath) {
        await restoreApprovedStatus().catch(() => undefined);
      }
      if (claimCanReturnToCompleted) {
        await failCommitmentMakerChangeOrderRemoval({ ...removalClaim, error: message });
      } else {
        await markCommitmentMakerChangeOrderRemovalUncertain({ ...removalClaim, error: message });
      }
    }
    if (error instanceof CommitmentMakerChangeOrderClaimError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}

export async function GET(request: NextRequest) {
  try {
    const projectId = readText(request.nextUrl.searchParams.get("projectId"));
    const accessProjectId = readText(request.headers.get(COMMITMENT_MAKER_PROJECT_HEADER));
    const signedAccessToken = readText(request.headers.get(COMMITMENT_MAKER_ACCESS_HEADER));
    const hasSignedProjectAccess = accessProjectId === projectId
      && await verifyCommitmentMakerAccessToken(accessProjectId, signedAccessToken).catch(() => false);
    const sessionUserEmail = hasSignedProjectAccess ? null : await getCurrentUserEmail();

    if (!projectId || (!hasSignedProjectAccess && !sessionUserEmail)) {
      return NextResponse.json(
        { error: "Authentication or a valid Procore Project Home link is required." },
        { status: 401 }
      );
    }

    const project = await prisma.pmcProject.findFirst({
      where: {
        companyId: procoreConfig.companyId,
        procoreProjectId: projectId,
      },
      select: {
        procoreProjectId: true,
        projectNumber: true,
        projectName: true,
        status: true,
      },
    });

    if (!project) {
      return NextResponse.json({ error: "This project was not found in Analytics." }, { status: 404 });
    }

    const creationFingerprint = readText(request.nextUrl.searchParams.get("creationFingerprint"));
    if (creationFingerprint) {
      if (!/^[a-f0-9]{64}$/.test(creationFingerprint)) {
        return NextResponse.json({ error: "Invalid creation fingerprint." }, { status: 400 });
      }
      const state = await readPrimaryEstimateImport({ companyId: procoreConfig.companyId, projectId });
      const audits = state?.status === "completed" && state.fingerprint === creationFingerprint
        ? await prisma.auditLog.findMany({ where: { entity: "ProcoreCommitmentMaker",
            entityId: { in: state.targets.map(target => target.id) },
            action: { in: ["create", "resume"] }, changes: { path: ["projectId"], equals: projectId } },
          orderBy: { createdAt: "desc" }, select: { entityId: true, changes: true } })
        : [];
      return NextResponse.json(primaryEstimateCreationStatus(state, creationFingerprint, audits), {
        headers: { "Cache-Control": "no-store" },
      });
    }

    const [approvedChangeOrders, existingCommitments, primaryEstimate] = await Promise.all([
      fetchApprovedChangeOrdersFromAllDatabaseSources(procoreConfig.companyId, projectId),
      fetchExistingPurchaseOrdersFromDatabase(procoreConfig.companyId, projectId),
      primaryCommitmentEstimateSummary(procoreConfig.companyId, projectId),
    ]);

    return NextResponse.json({
      success: true,
      project: {
        id: project.procoreProjectId,
        number: project.projectNumber || "",
        name: project.projectName,
        status: project.status || "",
      },
      approvedChangeOrders,
      existingCommitments,
      primaryEstimate,
      changeOrderSource: "database",
      changeOrderWarning: "",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Commitment Maker project lookup error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const csrf = validateCsrfRequest({
    method: request.method,
    requestUrl: request.url,
    origin: request.headers.get("origin"),
    referer: request.headers.get("referer"),
  });
  if (!csrf.allowed) {
    return NextResponse.json({ error: "Cross-site request rejected." }, { status: 403 });
  }
  try {
    return await withProcoreClient(() => handleRequest(request));
  } catch (error) {
    if (error instanceof EstimateReadPending) return NextResponse.json({
      preparing: true, retryable: true, preparationId: error.preparationId, resumeAt: new Date(error.resumeAt).toISOString(),
    }, { status: 202, headers: { "Cache-Control": "no-store" } });
    if (error instanceof CommitmentMakerRateLimitError) return rateLimitResponse(error);
    if (error instanceof PrimaryEstimateError) return NextResponse.json({ error: error.message }, { status: error.status });
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Procore Commitment Maker error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const csrf = validateCsrfRequest({
    method: request.method,
    requestUrl: request.url,
    origin: request.headers.get("origin"),
    referer: request.headers.get("referer"),
  });
  if (!csrf.allowed) {
    return NextResponse.json({ error: "Cross-site request rejected." }, { status: 403 });
  }
  try {
    return await withProcoreClient(() => handleDelete(request));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Procore Commitment Maker removal error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
