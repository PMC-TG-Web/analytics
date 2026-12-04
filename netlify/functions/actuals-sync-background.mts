import type { Config } from "@netlify/functions";
import { procoreWorkerRetryPlan } from "../../src/lib/procoreWorkerBackoff.js";

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MAX_WORKER_BUSY_RETRIES = 20;
const MAX_COOLDOWN_WAITS = 6;

const handler = async (request: Request) => {
  const expected = (process.env.PROCORE_SYNC_SECRET || "").trim();
  const provided = request.headers.get("x-sync-secret")?.trim() || "";
  if (!expected || provided !== expected) {
    return Response.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const baseUrl = (process.env.APP_BASE_URL || process.env.URL || "").replace(/\/$/, "");
  const body = await request.json().catch(() => ({}));
  const deadline = Date.now() + 12 * 60_000;
  const results: unknown[] = [];
  const reconciliation = String(body?.mode || "") === "reconcile";
  let bidBoardHeaders: unknown = null;
  let onboarding: unknown = null;
  let projectLinkSync: unknown = null;
  const purchaseOrderDiscovery: unknown[] = [];
  const estimateDetails: unknown[] = [];
  const structureCatchUp: unknown[] = [];
  const reconciliationCatchUp: unknown[] = [];
  const estimateCap = Math.min(
    12,
    Math.max(3, Number.parseInt(process.env.PROCORE_ESTIMATE_MAX_PROJECTS_PER_TICK || "6", 10) || 6),
  );
  const configuredCap = Math.min(
    12,
    Math.max(3, Number.parseInt(process.env.PROCORE_ACTUALS_MAX_PROJECTS_PER_TICK || "8", 10) || 8)
  );
  const reconciliationCap = Math.min(
    3,
    Math.max(1, Number.parseInt(process.env.PROCORE_RECONCILIATION_MAX_PROJECTS_PER_TICK || "3", 10) || 3)
  );
  let maxProjects = reconciliation ? reconciliationCap : 3;
  let projectAttempts = 0;
  let workerBusyRetries = 0;
  let cooldownWaits = 0;
  let sharedWorkerAvailable = true;
  while (projectAttempts < maxProjects && Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/cron/actuals`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-secret": expected },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    results.push({ status: response.status, result });
    console.log(JSON.stringify({
      event: "actuals-sync-background",
      status: response.status,
      success: result?.success,
      skipped: result?.skipped,
      reason: result?.reason,
      projectId: result?.projectId,
      totalMs: result?.totalMs,
      queue: result?.queue,
    }));
    const plan = procoreWorkerRetryPlan(result, { deadlineMs: deadline });
    if (plan.action === "wait") {
      if (plan.reason === "worker_busy") {
        workerBusyRetries += 1;
        if (workerBusyRetries >= MAX_WORKER_BUSY_RETRIES) { sharedWorkerAvailable = false; break; }
      } else {
        cooldownWaits += 1;
        if (cooldownWaits >= MAX_COOLDOWN_WAITS) { sharedWorkerAvailable = false; break; }
      }
      console.log(JSON.stringify({ event: "actuals-sync-background-wait", reason: plan.reason, waitMs: plan.waitMs }));
      await wait(plan.waitMs);
      continue;
    }
    if (plan.action === "stop") {
      sharedWorkerAvailable = plan.reason !== "rate_limit_cooldown" && plan.reason !== "deadline";
      break;
    }
    workerBusyRetries = 0;
    projectAttempts += 1;
    if (!reconciliation) {
      const recommended = Number(result?.queue?.recommendedBatchSize || 3);
      if (Number.isFinite(recommended)) {
        maxProjects = Math.min(configuredCap, Math.max(maxProjects, Math.ceil(recommended)));
      }
    }
    if (!response.ok || result?.success === false) continue;
  }

  secondaryWork: if (!reconciliation && sharedWorkerAvailable && Date.now() < deadline) {
    let headerPlan = procoreWorkerRetryPlan(null);
    for (let attempt = 0; attempt < MAX_COOLDOWN_WAITS && Date.now() < deadline; attempt += 1) {
      const headerResponse = await fetch(`${baseUrl}/api/cron/nightly-structure`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-secret": expected },
        body: JSON.stringify({ mode: "bid-board-headers" }),
      });
      const headerResult = await headerResponse.json().catch(() => null);
      bidBoardHeaders = { status: headerResponse.status, result: headerResult };
      console.log(JSON.stringify({
        event: "bid-board-header-sync-background",
        status: headerResponse.status,
        success: headerResult?.success,
        skipped: headerResult?.skipped,
        reason: headerResult?.reason,
        totalMs: headerResult?.totalMs,
      }));
      headerPlan = procoreWorkerRetryPlan(headerResult, { deadlineMs: deadline });
      if (headerPlan.action !== "wait") break;
      await wait(headerPlan.waitMs);
    }
    if (headerPlan.action !== "proceed" && headerPlan.reason === "rate_limit_cooldown") {
      break secondaryWork;
    }

    // Estimate details are customer-facing dashboard data. Drain them before
    // onboarding and purchase-order discovery so slower secondary work cannot
    // consume the whole background-function window first.
    for (let index = 0; index < estimateCap && Date.now() < deadline; index += 1) {
      const estimateResponse = await fetch(`${baseUrl}/api/cron/nightly-structure`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-secret": expected },
        body: JSON.stringify({ mode: "estimates" }),
      });
      const estimateResult = await estimateResponse.json().catch(() => null);
      estimateDetails.push({ status: estimateResponse.status, result: estimateResult });
      console.log(JSON.stringify({
        event: "estimate-detail-sync-background",
        batch: index + 1,
        status: estimateResponse.status,
        success: estimateResult?.success,
        skipped: estimateResult?.skipped,
        reason: estimateResult?.reason,
        projectIds: estimateResult?.projectIds,
      }));
      const estimatePlan = procoreWorkerRetryPlan(estimateResult, { deadlineMs: deadline });
      if (estimatePlan.action === "wait") {
        await wait(estimatePlan.waitMs);
        continue;
      }
      if (estimatePlan.action === "stop") {
        if (estimatePlan.reason === "rate_limit_cooldown") break secondaryWork;
        break;
      }
      if (!estimateResponse.ok || estimateResult?.success === false) continue;
    }

    // Resume missed nightly work after Actuals and estimates. Each request runs
    // one checkpointed stage; keep daytime catch-up bounded to five stages and
    // yield immediately on contention, quota deferral, or a project failure.
    for (let stage = 0; stage < 5 && Date.now() < deadline; stage += 1) {
      const structureResponse = await fetch(`${baseUrl}/api/cron/nightly-structure`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-secret": expected },
        body: JSON.stringify({ mode: "structure" }),
        signal: AbortSignal.timeout(55_000),
      });
      const structureResult = await structureResponse.json().catch(() => null);
      structureCatchUp.push({ status: structureResponse.status, result: structureResult });
      console.log(JSON.stringify({
        event: "structure-catch-up-background",
        status: structureResponse.status,
        success: structureResult?.success,
        pending: structureResult?.pending,
        reason: structureResult?.reason,
      }));
      const plan = procoreWorkerRetryPlan(structureResult, { deadlineMs: deadline });
      if (plan.reason === "rate_limit_cooldown") break secondaryWork;
      if (plan.action !== "proceed" || !structureResponse.ok || !structureResult?.success) break;
    }

    const projectLinkResponse = await fetch(`${baseUrl}/api/cron/project-link-sync`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-secret": expected },
      body: JSON.stringify({}),
    });
    const projectLinkResult = await projectLinkResponse.json().catch(() => null);
    projectLinkSync = { status: projectLinkResponse.status, result: projectLinkResult };
    console.log(JSON.stringify({
      event: "project-link-sync-background",
      status: projectLinkResponse.status,
      success: projectLinkResult?.success,
      skipped: projectLinkResult?.skipped,
      reason: projectLinkResult?.reason,
      projectId: projectLinkResult?.projectId,
      result: projectLinkResult?.result,
    }));

    for (let stage = 0; stage < 9 && Date.now() + 60_000 < deadline; stage += 1) {
      const response = await fetch(`${baseUrl}/api/cron/project-onboarding`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-secret": expected },
        body: "{}",
      });
      const result = await response.json().catch(() => null);
      onboarding = { status: response.status, result };
      console.log(JSON.stringify({
        event: "project-onboarding-background",
        status: response.status,
        success: result?.success,
        skipped: result?.skipped,
        reason: result?.reason,
        projectId: result?.projectId,
        totalMs: result?.totalMs,
      }));
      const rateLimited = Array.isArray(result?.steps)
        && result.steps.some((step: { rateLimited?: boolean }) => step?.rateLimited === true);
      if (result?.deferred || rateLimited) {
        break secondaryWork;
      }
      if (!result?.pending || !result?.success) break;
    }

    for (let index = 0; index < 2 && Date.now() < deadline; index += 1) {
      const poResponse = await fetch(`${baseUrl}/api/cron/nightly-structure`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-secret": expected },
        body: JSON.stringify({ mode: "po-discovery" }),
      });
      const poResult = await poResponse.json().catch(() => null);
      purchaseOrderDiscovery.push({ status: poResponse.status, result: poResult });
      console.log(JSON.stringify({
        event: "purchase-order-discovery-background",
        status: poResponse.status,
        success: poResult?.success,
        skipped: poResult?.skipped,
        reason: poResult?.reason,
        projectId: poResult?.projectId,
        projectNumber: poResult?.projectNumber,
        lineCount: poResult?.lineCount,
        totalMs: poResult?.totalMs,
      }));
      const poPlan = procoreWorkerRetryPlan(poResult, { deadlineMs: deadline });
      if (poPlan.action === "wait") {
        await wait(poPlan.waitMs);
        continue;
      }
      if (poPlan.action === "stop") {
        if (poPlan.reason === "rate_limit_cooldown") break secondaryWork;
        break;
      }
      if (!poResponse.ok || poResult?.success === false) continue;
    }
    // The hourly lane handles 72 chunks per day. With four chunks per project
    // it cannot cover the active roster alone. Give due history the unused tail
    // of each daytime tick after current data, honoring the shared Procore gate.
    for (let i = 0; i < 2 && Date.now() + 60_000 < deadline; i++) {
      const response = await fetch(`${baseUrl}/api/cron/actuals`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-secret": expected },
        body: JSON.stringify({ mode: "reconcile" }),
      });
      const result = await response.json().catch(() => null);
      reconciliationCatchUp.push({ status: response.status, projectId: result?.projectId, reason: result?.reason });
      if (!response.ok || !result?.success || result.skipped || result.deferred
        || procoreWorkerRetryPlan(result, { deadlineMs: deadline }).action !== "proceed") break;
    }
  }
  return Response.json({
    success: true,
    bidBoardHeaders,
    projectLinkSync,
    onboarding,
    purchaseOrderDiscovery,
    estimateDetails,
    structureCatchUp,
    reconciliationCatchUp,
    results,
  });
};

export default handler;

export const config: Config = {
  path: "/api/background/actuals-sync",
  method: "POST",
};
