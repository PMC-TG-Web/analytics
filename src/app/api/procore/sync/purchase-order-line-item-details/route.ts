import { streamSyncResponse } from '@/lib/procoreSyncStream';
import { hasValidProcoreSyncSecret } from '@/lib/procore';
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { currentProcoreConnection } from "@/lib/procoreConnection";
import { makeRequest, procoreConfig, getClientCredentialsToken, withProcoreLiveApiBypassForSyncSecret } from "@/lib/procore";
import { prisma } from "@/lib/prisma";
import {
  persistPurchaseOrderLineItemDetails,
  type ProcoreLineItemContractDetail,
  type ProcorePurchaseOrderContract,
} from "@/lib/procorePurchaseOrderLineItemDetails";
import { refreshCommitmentsAggMaterializedView } from "@/lib/commitmentsAggMv";
import { readProcoreSyncCookieValues } from "@/lib/procoreSyncRequestCookies";
import { fetchCompletePurchaseOrderSnapshot, retireMissingPurchaseOrders } from "@/lib/procorePurchaseOrderSnapshot";
import { orderRosterChunk } from "@/lib/procoreChangeOrderSnapshot";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type ProcoreProject = Record<string, unknown>;

const RATE_LIMIT_MAX_RETRIES = 6;
const RATE_LIMIT_BASE_DELAY_MS = 1200;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstText(...values: unknown[]) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return "";
}

function parseCsvIds(value: unknown): string[] {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isNotFoundError(err: unknown): boolean {
  const status = Number((err as { status?: number })?.status || 0);
  if (status === 404) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:^|\D)404(?:\D|$)/.test(msg);
}

function isRateLimitedError(err: unknown): boolean {
  const status = Number((err as { status?: number })?.status || 0);
  if (status === 429) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:^|\D)429(?:\D|$)/.test(msg) || msg.toLowerCase().includes("rate limit");
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function makeRequestWithRateLimitRetry(
  endpoint: string,
  accessToken: string,
  companyId: string,
  acceptedStatuses?: number[]
) {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RATE_LIMIT_MAX_RETRIES; attempt += 1) {
    try {
      return await makeRequest(endpoint, accessToken, undefined, companyId, acceptedStatuses);
    } catch (err) {
      lastError = err;
      if (!isRateLimitedError(err) || attempt >= RATE_LIMIT_MAX_RETRIES) {
        throw err;
      }

      const exponentialDelay = RATE_LIMIT_BASE_DELAY_MS * Math.pow(2, attempt);
      const jitter = Math.floor(Math.random() * 400);
      const delayMs = Math.min(30_000, exponentialDelay + jitter);
      console.warn(
        `[PO Sync] Rate limited on ${endpoint}; retry ${attempt + 1}/${RATE_LIMIT_MAX_RETRIES} in ${delayMs}ms`
      );
      await sleep(delayMs);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function isIgnorableProbeError(err: unknown): boolean {
  const status = Number((err as { status?: number })?.status || 0);
  const msg = err instanceof Error ? err.message : String(err);
  if (
    status === 400 &&
    msg.includes("BAD_REQUEST") &&
    msg.toLowerCase().includes("missing project or company id")
  ) {
    return true;
  }

  // Some unsupported endpoint variants respond with a generic 500 in Procore.
  if (
    status === 500 &&
    msg.toLowerCase().includes("internal server error")
  ) {
    return true;
  }

  return false;
}

async function fetchAllProjects(accessToken: string, companyId: string, maxProjects?: number) {
  const projects: ProcoreProject[] = [];
  let page = 1;
  while (true) {
    const endpoint = `/rest/v1.0/projects?company_id=${encodeURIComponent(companyId)}&page=${page}&per_page=100`;
    const response = await makeRequestWithRateLimitRetry(endpoint, accessToken, companyId);
    const pageItems = Array.isArray(response) ? (response as ProcoreProject[]) : [];
    if (!pageItems.length) break;
    projects.push(...pageItems);
    if ((maxProjects || 0) > 0 && projects.length >= (maxProjects || 0)) return projects.slice(0, maxProjects);
    if (pageItems.length < 100) break;
    page += 1;
    if (page > 100) break;
  }
  return projects;
}

async function fetchProjectsFromStaging(companyId: string, maxProjects?: number): Promise<ProcoreProject[]> {
  const rows = await prisma.procoreProjectStaging.findMany({
    where: {
      companyId,
      source: "procore_v1_projects",
      procoreProjectId: { not: null },
    },
    select: {
      procoreProjectId: true,
      projectNumber: true,
      name: true,
      displayName: true,
    },
    orderBy: { syncedAt: "desc" },
    take: maxProjects && maxProjects > 0 ? maxProjects : undefined,
  });

  return rows
    .map((row) => ({
      id: row.procoreProjectId,
      project_number: row.projectNumber,
      name: row.name || row.displayName || row.procoreProjectId,
    }))
    .filter((row) => String(row.id || "").trim().length > 0);
}

async function fetchPurchaseOrderContractsForProject(
  accessToken: string,
  companyId: string,
  projectId: string,
  perPage: number
): Promise<{ records: ProcorePurchaseOrderContract[]; notEnabled: boolean }> {
  let notEnabled = false;
  const records = await fetchCompletePurchaseOrderSnapshot(async (page) => {
    const endpoint = `/rest/v1.0/purchase_order_contracts?company_id=${encodeURIComponent(companyId)}&project_id=${encodeURIComponent(projectId)}&page=${page}&per_page=${perPage}`;
    try {
      return await makeRequestWithRateLimitRetry(endpoint, accessToken, companyId);
    } catch (err) {
      if (page === 1 && isNotFoundError(err)) {
        notEnabled = true;
        return [];
      }
      throw err;
    }
  }, perPage);
  return { records, notEnabled };
}

async function fetchLineItemContractDetailsForContract(
  accessToken: string,
  companyId: string,
  projectId: string,
  purchaseOrderContractId: string,
  perPage: number,
  requireEmptyPage: boolean,
): Promise<{ records: ProcoreLineItemContractDetail[]; notEnabled: boolean }> {
  const encProjectId = encodeURIComponent(projectId);
  const encContractId = encodeURIComponent(purchaseOrderContractId);

  function candidateEndpoints(page: number) {
    const encCompanyId = encodeURIComponent(companyId);
    return [
      `/rest/v1.0/purchase_order_contracts/${encContractId}/line_items?company_id=${encCompanyId}&project_id=${encProjectId}&page=${page}&per_page=${perPage}`,
      `/rest/v1.0/purchase_order_contracts/${encContractId}/line_items?company_id=${encCompanyId}&page=${page}&per_page=${perPage}`,
      `/rest/v1.0/projects/${encProjectId}/purchase_order_contracts/${encContractId}/line_items?company_id=${encCompanyId}&page=${page}&per_page=${perPage}`,
      `/rest/v1.0/purchase_order_contracts/${encContractId}/line_item_contract_details?company_id=${encCompanyId}&project_id=${encProjectId}&page=${page}&per_page=${perPage}`,
      `/rest/v1.0/purchase_order_contracts/${encContractId}/line_item_contract_details?company_id=${encCompanyId}&page=${page}&per_page=${perPage}`,
      `/rest/v1.0/projects/${encProjectId}/purchase_order_contracts/${encContractId}/line_item_contract_details?company_id=${encCompanyId}&page=${page}&per_page=${perPage}`,
      `/rest/v2.0/companies/${encodeURIComponent(companyId)}/projects/${encProjectId}/commitment_contracts/${encContractId}/line_items?page=${page}&per_page=${perPage}`,
    ];
  }

  const firstPageEndpoints = candidateEndpoints(1);
  for (const [index, endpoint] of firstPageEndpoints.entries()) {
    let firstPage: unknown;
    try {
      firstPage = await makeRequestWithRateLimitRetry(endpoint, accessToken, companyId, [400, 404, 500]);
    } catch (error) {
      if (isNotFoundError(error) || isIgnorableProbeError(error)) continue;
      throw error;
    }
    // Discover a compatible resource on page one only. A failed later page
    // must never publish a mixture of endpoints or an incomplete line list.
    const records = await fetchCompletePurchaseOrderSnapshot(
      async page => page === 1 ? firstPage : makeRequestWithRateLimitRetry(candidateEndpoints(page)[index], accessToken, companyId),
      perPage, 101, requireEmptyPage,
    );
    return { records, notEnabled: false };
  }
  return { records: [], notEnabled: true };
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  async function runner() {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, () => runner()));
  return results;
}

export async function POST(request: Request) {
  if (hasValidProcoreSyncSecret(request)) return streamSyncResponse(() => runSync(request));
  return runSync(request);
}

async function runSync(request: Request) {
  return withProcoreLiveApiBypassForSyncSecret(request, async () => {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const cookieValues = await readProcoreSyncCookieValues(hasValidProcoreSyncSecret(request), cookies);
    const explicitAccessToken = String(body.accessToken || "").trim() || undefined;
    const cookieAccessToken = cookieValues.accessToken || undefined;
    // Dedicated syncs must not consume a browser token belonging to another app.
    let accessToken = currentProcoreConnection() === 'shared' ? explicitAccessToken || cookieAccessToken : undefined;
    const companyId = String(
      body.companyId || cookieValues.companyId || procoreConfig.companyId || ''
    ).trim();

    if (!accessToken) {
      try {
        accessToken = await getClientCredentialsToken();
      } catch {
        return NextResponse.json({ error: "Missing access token.", connectUrl: "/api/auth/procore/login" }, { status: 401 });
      }
    }
    if (!companyId) {
      return NextResponse.json({ error: "Missing companyId" }, { status: 400 });
    }

    const perPage = Math.min(200, Math.max(1, Number.parseInt(String(body.perPage || "100"), 10) || 100));
    const concurrency = Math.min(8, Math.max(1, Number.parseInt(String(body.concurrency || "2"), 10) || 2));
    const requestDelayMs = Math.min(10_000, Math.max(0, Number.parseInt(String(body.requestDelayMs || "0"), 10) || 0));
    const maxProjects = Math.max(0, Number.parseInt(String(body.maxProjects || "0"), 10) || 0);
    const persist = body.persist === undefined ? true : Boolean(body.persist);
    const persistUnpackedFields =
      body.persistUnpackedFields === undefined ? true : Boolean(body.persistUnpackedFields);

    const publishLineSnapshots = persist && hasValidProcoreSyncSecret(request)
      && currentProcoreConnection() === "analytics-sync" && companyId === procoreConfig.companyId;

    const explicitProjectIds = Array.isArray(body.projectIds)
      ? body.projectIds.map((value) => String(value || "").trim()).filter(Boolean)
      : parseCsvIds(body.projectIds);

    let projects: ProcoreProject[] = [];
    let projectSource: "procore_api" | "staging_fallback" = "procore_api";
    let projectFetchWarning: string | null = null;

    if (explicitProjectIds.length > 0) {
      projects = explicitProjectIds.map((id) => ({ id }));
      projectSource = "procore_api";
    } else {
      try {
        projects = await fetchAllProjects(accessToken, companyId, maxProjects || undefined);
      } catch (err) {
        if (!isRateLimitedError(err)) throw err;

        const fallbackProjects = await fetchProjectsFromStaging(companyId, maxProjects || undefined);
        if (!fallbackProjects.length) {
          const message = err instanceof Error ? err.message : String(err);
          return NextResponse.json(
            {
              success: false,
              companyId,
              retryable: true,
              error: "Rate limited while loading projects and no local fallback project list is available.",
              details: message,
            },
            { status: 503 }
          );
        }

        projects = fallbackProjects;
        projectSource = "staging_fallback";
        projectFetchWarning =
          "Procore project list was rate-limited (429). Continued using local staged projects for this run.";
      }
    }

    const chunked = publishLineSnapshots && explicitProjectIds.length === 1 && body.chunkPurchaseOrders === true;
    let nextPurchaseOrderCursor: string | null = null;
    const summary = {
      success: true,
      companyId,
      projectSource,
      projectFetchWarning,
      totalProjectsChecked: projects.length,
      projectsWithPurchaseOrderContracts: 0,
      projectsNotEnabled: 0,
      projectsWithoutPurchaseOrderContracts: 0,
      totalPurchaseOrderContractsFetched: 0,
      retiredPurchaseOrderContracts: 0,
      totalLineItemContractDetailsFetched: 0,
      totalLineItemContractDetailsSaved: 0,
      totalProjectsCreated: 0,
      activeProjects: [] as Array<{
        projectId: string;
        projectNumber: string | null;
        projectName: string;
        purchaseOrderContractCount: number;
        lineItemContractDetailCount: number;
        savedCount: number;
        projectCreated: boolean;
        status: string;
      }>,
      errors: [] as string[],
    };

    await mapWithConcurrency(projects, concurrency, async (project) => {
      const projectId = String(asObject(project).id ?? "").trim();
      if (!projectId) return;

      const projectNumber = firstText(asObject(project).project_number, asObject(project).number);
      const projectName = firstText(asObject(project).name, asObject(project).project_name, `Procore Project ${projectId}`);

      try {
        const snapshotStartedAt = publishLineSnapshots
          ? (await prisma.$queryRaw<Array<{ started_at: Date }>>`SELECT clock_timestamp() AS started_at`)[0].started_at
          : new Date();
        const { records: contracts, notEnabled } = await fetchPurchaseOrderContractsForProject(
          accessToken,
          companyId,
          projectId,
          perPage
        );

        if (notEnabled) {
          summary.projectsNotEnabled += 1;
          summary.activeProjects.push({
            projectId,
            projectNumber: projectNumber || null,
            projectName,
            purchaseOrderContractCount: 0,
            lineItemContractDetailCount: 0,
            savedCount: 0,
            projectCreated: false,
            status: "Not enabled (404)",
          });
          return;
        }

        if (!contracts.length) {
          if (publishLineSnapshots) summary.retiredPurchaseOrderContracts += await retireMissingPurchaseOrders(prisma, {
            companyId, projectId, contracts, startedAt: snapshotStartedAt,
          });
          summary.projectsWithoutPurchaseOrderContracts += 1;
          summary.activeProjects.push({
            projectId,
            projectNumber: projectNumber || null,
            projectName,
            purchaseOrderContractCount: 0,
            lineItemContractDetailCount: 0,
            savedCount: 0,
            projectCreated: false,
            status: "No purchase order contracts",
          });
          return;
        }

        summary.projectsWithPurchaseOrderContracts += 1;
        summary.totalPurchaseOrderContractsFetched += contracts.length;

        let detailCount = 0;
        let savedCount = 0;
        let detailsNotEnabled = false;
        let persistenceComplete = true;
        let projectCreated = false;

        const chunk = chunked ? orderRosterChunk(contracts, body.purchaseOrderCursor) : null;
        for (const contract of chunk?.records ?? contracts) {
          if (requestDelayMs > 0) {
            await sleep(requestDelayMs);
          }
          const contractId = String(asObject(contract).id ?? "").trim();
          if (!contractId) continue;
          const { records: details, notEnabled: contractDetailsNotEnabled } = await fetchLineItemContractDetailsForContract(
            accessToken,
            companyId,
            projectId,
            contractId,
            perPage,
            publishLineSnapshots,
          );
          if (contractDetailsNotEnabled) {
            detailsNotEnabled = true;
            if (publishLineSnapshots) summary.errors.push(`Could not read lines for purchase order ${contractId} in project ${projectId}.`);
            continue;
          }

          if (persist) {
            const persisted = await persistPurchaseOrderLineItemDetails(contract, details, {
              companyId,
              projectId,
              projectName,
              projectNumber: projectNumber || undefined,
              createProjectIfMissing: true,
              persistUnpackedFields,
              snapshotStartedAt: publishLineSnapshots ? snapshotStartedAt : undefined,
            });
            savedCount += persisted.saved;
            if (persisted.skipped > 0) persistenceComplete = false;
            summary.totalLineItemContractDetailsSaved += persisted.saved;
            if (persisted.projectCreated) {
              projectCreated = true;
            }
          } else {
            savedCount += details.length;
          }

          detailCount += details.length;
          summary.totalLineItemContractDetailsFetched += details.length;
        }

        if (chunked && !persistenceComplete) summary.errors.push(`Incomplete purchase order lines for project ${projectId}.`);
        nextPurchaseOrderCursor = chunk?.next ?? null;
        if (publishLineSnapshots && !nextPurchaseOrderCursor && !detailsNotEnabled && persistenceComplete) {
          summary.retiredPurchaseOrderContracts += await retireMissingPurchaseOrders(prisma, {
            companyId, projectId, contracts, startedAt: snapshotStartedAt,
          });
        }

        if (projectCreated) {
          summary.totalProjectsCreated += 1;
        }

        summary.activeProjects.push({
          projectId,
          projectNumber: projectNumber || null,
          projectName,
          purchaseOrderContractCount: contracts.length,
          lineItemContractDetailCount: detailCount,
          savedCount,
          projectCreated,
          status: detailsNotEnabled ? "Detail endpoint unavailable (404)" : detailCount > 0 ? "Found details" : "No line item details",
        });
      } catch (err) {
        summary.errors.push(`Project ${projectId} (${projectName}): ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    if (persist && (summary.totalLineItemContractDetailsSaved > 0 || summary.retiredPurchaseOrderContracts > 0)) {
      await refreshCommitmentsAggMaterializedView();
    }

    return NextResponse.json(chunked ? { ...summary, nextPurchaseOrderCursor } : summary);
  } catch (err) {
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
  });
}
