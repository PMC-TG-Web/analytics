"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import Navigation from "@/components/Navigation";
import { runCommitmentMakerRequest } from "@/lib/commitmentMakerRequest";
import { isProductionTrackingLine, TRACKING_BUDGET_CODE } from "@/lib/procore/commitmentTracking";
import { applyPrimaryEstimateCombinations, type EstimateCombination } from "@/lib/procore/commitmentMakerEstimate";
import {
  combineCommitmentMakerGroups,
  commitmentMakerCombinedTitle,
  commitmentMakerLineAmount,
  commitmentMakerProjectIdFromSearch,
  parseCommitmentMakerRows,
  type CommitmentMakerParseResult,
} from "@/lib/procore/commitmentMaker";

type ProjectOption = {
  id: string;
  name: string;
  number: string;
  status: string;
};

type ApprovedChangeOrder = {
  packageId: string;
  contractId: string;
  number: string;
  title: string;
  status: string;
  amount: number | null;
  updatedAt: string;
  sourceKind: "change_order_package" | "potential_change_order";
};

type ExistingCommitment = {
  id: string;
  number: string;
  title: string;
  status: string;
  vendorId: string;
  vendorName: string;
};

type PreviewLine = {
  costCode: string;
  costType: string;
  description: string;
  quantity: number;
  uom: string;
  unitCost: number;
  subtotalOverride: number | null;
  wbsCodeId: string | null;
  wbsFlatCode: string | null;
};

type PreviewGroup = {
  name: string;
  number: string;
  action: "create" | "resume" | "append";
  existingContractId: string;
  lineItems: PreviewLine[];
  total: number;
};

type PreviewResponse = {
  success: boolean;
  error?: string;
  projectId: string;
  fileName: string;
  sheetName: string;
  previewFingerprint: string;
  sourceRowCount: number;
  skippedRows: number;
  warnings: string[];
  validationErrors: string[];
  vendor: {
    id: string;
    name: string;
    assignedToProject: boolean;
    willAddToProject: boolean;
  };
  contractType: string;
  finalStatus: string;
  sourceType: "estimate" | "primary_estimate" | "approved_change_order";
  sourceEstimate?: { proposalId: string; name: string; syncedAt: string } | null;
  parsedSource?: CommitmentMakerParseResult | null;
  estimateCombinations?: EstimateCombination[];
  sourceChangeOrder: ApprovedChangeOrder | null;
  removableTargetCommitmentId: string;
  removalStatus: "completed" | "removing" | "";
  removalError: string;
  target: "new_purchase_order" | "existing_purchase_order";
  existingCommitmentId: string;
  groups: PreviewGroup[];
  totals: { groups: number; lineItems: number; amount: number };
};

type CreateResult = {
  success: boolean;
  error?: string;
  outcomeUnknown?: boolean;
  rateLimited?: boolean;
  rateLimitUntil?: string;
  created: number;
  resumed: number;
  failed: number;
  addedToExisting?: number;
  sourceChangeOrder?: ApprovedChangeOrder | null;
  taskError?: string;
  tasksQueued?: boolean;
  taskResult?: {
    tasks: Array<{
      kind: "aia_billing" | "commitment_verification";
      taskId: string;
      title: string;
      created: boolean;
      updated: boolean;
      notified: boolean;
    }>;
  } | null;
  results: Array<{
    success: boolean;
    group: string;
    number: string;
    contractId?: string | null;
    createdContract?: boolean;
    createdLineItems?: number;
    reusedLineItems?: number;
    status: string;
    error?: string;
  }>;
};

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function projectOptions(payload: unknown): ProjectOption[] {
  const root = asRecord(payload);
  const candidates = Array.isArray(payload)
    ? payload
    : Array.isArray(root.projects)
      ? root.projects
      : Array.isArray(root.data)
        ? root.data
        : [];
  return candidates
    .map((entry) => {
      const record = asRecord(entry);
      const project = asRecord(record.project);
      const id = text(record.id ?? record.project_id ?? record.procore_project_id ?? project.id);
      const name = text(record.name ?? record.project_name ?? record.display_name ?? project.name);
      const number = text(record.project_number ?? record.number ?? project.project_number ?? project.number);
      const status = text(record.status ?? record.project_status ?? project.status);
      return { id, name: name || id, number, status };
    })
    .filter((project) => project.id)
    .sort((a, b) => `${a.number} ${a.name}`.localeCompare(`${b.number} ${b.name}`));
}

function formatCurrency(value: number, maximumFractionDigits = 2): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits }).format(value || 0);
}

export default function CommitmentMakerPage() {
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [projectsBusy, setProjectsBusy] = useState(true);
  const [projectId, setProjectId] = useState("");
  const [projectLocked, setProjectLocked] = useState(false);
  const [sourceType, setSourceType] = useState<"estimate" | "primary_estimate" | "approved_change_order">("primary_estimate");
  const [primaryEstimate, setPrimaryEstimate] = useState<{ proposalId: string; name: string; syncedAt: string; error?: string } | null>(null);
  const [estimateCombinations, setEstimateCombinations] = useState<EstimateCombination[]>([]);
  const [approvedChangeOrders, setApprovedChangeOrders] = useState<ApprovedChangeOrder[]>([]);
  const [changeOrdersBusy, setChangeOrdersBusy] = useState(false);
  const [changeOrderWarning, setChangeOrderWarning] = useState("");
  const [changeOrderPackageId, setChangeOrderPackageId] = useState("");
  const [commitmentTarget, setCommitmentTarget] = useState<"new_purchase_order" | "existing_purchase_order">("new_purchase_order");
  const [existingCommitments, setExistingCommitments] = useState<ExistingCommitment[]>([]);
  const [existingCommitmentId, setExistingCommitmentId] = useState("");
  const [fileName, setFileName] = useState("");
  const [workbookBuffer, setWorkbookBuffer] = useState<ArrayBuffer | null>(null);
  const [parsedWorkbook, setParsedWorkbook] = useState<CommitmentMakerParseResult | null>(null);
  const [originalParsedWorkbook, setOriginalParsedWorkbook] = useState<CommitmentMakerParseResult | null>(null);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [sheetName, setSheetName] = useState("");
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [result, setResult] = useState<CreateResult | null>(null);
  const [busy, setBusy] = useState(false);
  const makerRequest = useRef<AbortController | null>(null);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [createOutcomeUnknown, setCreateOutcomeUnknown] = useState(false);
  const [removeConfirmation, setRemoveConfirmation] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [combineSelection, setCombineSelection] = useState<Record<string, boolean>>({});
  const [combinedGroupName, setCombinedGroupName] = useState("");
  const [combineMessage, setCombineMessage] = useState("");

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === projectId) || null,
    [projects, projectId]
  );
  const selectedChangeOrder = useMemo(
    () => approvedChangeOrders.find((changeOrder) => changeOrder.packageId === changeOrderPackageId) || null,
    [approvedChangeOrders, changeOrderPackageId],
  );

  useEffect(() => {
    let cancelled = false;
    async function loadProjects() {
      try {
        const linkedProjectId = commitmentMakerProjectIdFromSearch(window.location.search);
        if (linkedProjectId) {
          if (!cancelled) {
            setProjectId(linkedProjectId);
            setProjectLocked(true);
            setProjects([{
              id: linkedProjectId,
              name: "Loading project…",
              number: "",
              status: "",
            }]);
          }
          return;
        }
        const response = await fetch("/api/procore/commitments-live/maker/projects", { cache: "no-store" });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(text(asRecord(payload).error) || "Projects could not be loaded.");
        if (!cancelled) {
          const options = projectOptions(payload);
          setProjects(options);
        }
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : String(loadError));
      } finally {
        if (!cancelled) setProjectsBusy(false);
      }
    }
    void loadProjects();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loadApprovedChangeOrders() {
      setApprovedChangeOrders([]);
      setExistingCommitments([]);
      setChangeOrderPackageId("");
      setExistingCommitmentId("");
      setChangeOrderWarning("");
      setPrimaryEstimate(null);
      if (!projectId) return;
      setChangeOrdersBusy(true);
      try {
        const search = new URLSearchParams(window.location.search);
        const linkedProjectId = commitmentMakerProjectIdFromSearch(window.location.search);
        const accessToken = text(search.get("access"));
        const headers: Record<string, string> = {};
        if (linkedProjectId === projectId && accessToken) {
          headers["X-Commitment-Maker-Project-Id"] = linkedProjectId;
          headers["X-Commitment-Maker-Access"] = accessToken;
        }
        const response = await fetch(
          `/api/procore/commitments-live/maker?projectId=${encodeURIComponent(projectId)}`,
          { cache: "no-store", headers },
        );
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(text(asRecord(payload).error) || "Approved change orders could not be loaded.");
        }
        const records = Array.isArray(asRecord(payload).approvedChangeOrders)
          ? asRecord(payload).approvedChangeOrders as ApprovedChangeOrder[]
          : [];
        const commitments = Array.isArray(asRecord(payload).existingCommitments)
          ? asRecord(payload).existingCommitments as ExistingCommitment[]
          : [];
        if (!cancelled) {
          const project = asRecord(asRecord(payload).project);
          if (linkedProjectId === projectId) {
            setProjects([{
              id: text(project.id) || projectId,
              name: text(project.name) || `Project ${projectId}`,
              number: text(project.number),
              status: text(project.status),
            }]);
          }
          setApprovedChangeOrders(records);
          setExistingCommitments(commitments);
          setChangeOrderWarning(text(asRecord(payload).changeOrderWarning));
          const primary = asRecord(asRecord(payload).primaryEstimate);
          setPrimaryEstimate({ proposalId: text(primary.proposalId), name: text(primary.name), syncedAt: text(primary.syncedAt), error: text(primary.error) });
        }
      } catch (loadError) {
        if (!cancelled) {
          setChangeOrderWarning(loadError instanceof Error ? loadError.message : String(loadError));
          setPrimaryEstimate({ proposalId: "", name: "", syncedAt: "", error: "Project information could not be loaded. Preview to check the primary estimate." });
        }
      } finally {
        if (!cancelled) setChangeOrdersBusy(false);
      }
    }
    void loadApprovedChangeOrders();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  function invalidatePreview() {
    setPreview(null);
    setResult(null);
    setConfirmed(false);
    setRemoveConfirmation(false);
    setExpandedGroups({});
    setCombineSelection({});
    setCombinedGroupName("");
    setCombineMessage("");
  }

  async function handleFile(file: File | null) {
    invalidatePreview();
    setError("");
    setFileName("");
    setWorkbookBuffer(null);
    setParsedWorkbook(null);
    setOriginalParsedWorkbook(null);
    setSheetNames([]);
    setSheetName("");
    if (!file) return;
    if (file.size > 15 * 1024 * 1024) {
      setError("The workbook exceeds the 15 MB upload limit.");
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      const XLSX = await import("xlsx");
      const workbook = XLSX.read(buffer, { type: "array" });
      const names = workbook.SheetNames || [];
      if (names.length === 0) throw new Error("The workbook has no readable worksheets.");
      setFileName(file.name);
      setWorkbookBuffer(buffer);
      setSheetNames(names);
      setSheetName(names[0]);
      const rows = XLSX.utils.sheet_to_json<(string | number | boolean | null)[]>(workbook.Sheets[names[0]], {
        header: 1,
        raw: false,
        defval: "",
      });
      const parsed = parseCommitmentMakerRows(rows, { fallbackGroupName: file.name.replace(/\.[^.]+$/, "") });
      setParsedWorkbook(parsed);
      setOriginalParsedWorkbook(parsed);
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : String(uploadError));
    }
  }

  async function handleSheetChange(nextSheetName: string) {
    setSheetName(nextSheetName);
    invalidatePreview();
    setError("");
    setParsedWorkbook(null);
    setOriginalParsedWorkbook(null);
    if (!nextSheetName || !workbookBuffer) return;
    try {
      const XLSX = await import("xlsx");
      const workbook = XLSX.read(workbookBuffer, { type: "array" });
      const sheet = workbook.Sheets[nextSheetName];
      if (!sheet) throw new Error(`Worksheet "${nextSheetName}" could not be read.`);
      const rows = XLSX.utils.sheet_to_json<(string | number | boolean | null)[]>(sheet, {
        header: 1,
        raw: false,
        defval: "",
      });
      const parsed = parseCommitmentMakerRows(rows, { fallbackGroupName: fileName.replace(/\.[^.]+$/, "") });
      setParsedWorkbook(parsed);
      setOriginalParsedWorkbook(parsed);
    } catch (sheetError) {
      setError(sheetError instanceof Error ? sheetError.message : String(sheetError));
    }
  }

  function makerHeaders() {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const linkedProjectId = commitmentMakerProjectIdFromSearch(window.location.search);
    const accessToken = text(new URLSearchParams(window.location.search).get("access"));
    if (linkedProjectId && linkedProjectId === projectId && accessToken) {
      headers["X-Commitment-Maker-Project-Id"] = linkedProjectId;
      headers["X-Commitment-Maker-Access"] = accessToken;
    }
    return headers;
  }

  async function setupProductionTracking() {
    if (busy || !preview || preview.projectId !== projectId || makerRequest.current) return;
    if (!window.confirm(`Add ${TRACKING_BUDGET_CODE} (Production Quantities, Other) to ${selectedProject?.number || projectId} in Procore? This sets up the budget code without creating POs or entering a budget amount.`)) return;
    setBusy(true);
    setConfirmed(false);
    setError("");
    try {
      const response = await fetch("/api/procore/commitments-live/maker", {
        method: "POST", headers: makerHeaders(),
        body: JSON.stringify({ projectId, mode: "setup_tracking", confirmTrackingCode: TRACKING_BUDGET_CODE }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.error || "Check the project code and preview again.");
      await callMaker("preview");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Check the project code and preview again.");
    } finally {
      setBusy(false);
    }
  }

  async function callMaker(
    mode: "preview" | "create",
    parsedOverride: CommitmentMakerParseResult | null = parsedWorkbook,
    combinationsOverride: EstimateCombination[] = estimateCombinations,
    refreshEstimate = false,
    resetEstimateGrouping = false,
  ) {
    if (makerRequest.current) return;
    const controller = new AbortController();
    makerRequest.current = controller;
    let receivedResponse = false;
    setBusy(true);
    setError("");
    if (mode === "create") setResult(null);
    try {
      const requestOptions: RequestInit = {
        method: "POST",
        headers: makerHeaders(),
        body: JSON.stringify({
          mode,
          projectId,
          sourceType,
          estimateCombinations: sourceType === "primary_estimate" && (parsedOverride || combinationsOverride.length || refreshEstimate) ? combinationsOverride : undefined,
          resetEstimateGrouping: sourceType === "primary_estimate" && resetEstimateGrouping,
          refreshEstimate: sourceType === "primary_estimate" && refreshEstimate,
          fileName,
          sheetName,
          groups: sourceType === "primary_estimate" ? undefined : parsedOverride?.groups,
          sourceRowCount: parsedOverride?.sourceRowCount,
          skippedRows: parsedOverride?.skippedRows,
          warnings: parsedOverride?.warnings,
          changeOrderPackageId: sourceType === "approved_change_order" ? changeOrderPackageId : undefined,
          target: sourceType === "approved_change_order" ? commitmentTarget : "new_purchase_order",
          existingCommitmentId: sourceType === "approved_change_order" && commitmentTarget === "existing_purchase_order"
            ? existingCommitmentId
            : undefined,
          previewFingerprint: mode === "create" ? preview?.previewFingerprint : undefined,
        }),
        signal: controller.signal,
      };
      const { response, payload } = await runCommitmentMakerRequest({
        signal: controller.signal,
        readCreationStatus: mode === "create" && sourceType === "primary_estimate" && preview?.previewFingerprint
          ? () => fetch(`/api/procore/commitments-live/maker?${new URLSearchParams({ projectId, creationFingerprint: preview.previewFingerprint })}`, {
              headers: requestOptions.headers, cache: "no-store",
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
            })
          : undefined,
        request: (preparationId) => {
          receivedResponse = false;
          return fetch("/api/procore/commitments-live/maker", { ...requestOptions,
            body: preparationId ? JSON.stringify({ ...JSON.parse(String(requestOptions.body)), estimatePreparationId: preparationId }) : requestOptions.body,
          });
        },
        onResponse: () => { receivedResponse = true; },
      });
      if (controller.signal.aborted) return;
      if (!response.ok && mode === "preview") {
        throw new Error(
          text(asRecord(payload).error)
          || `The preview request failed (${response.status}). No creation request was sent; refresh and preview again.`,
        );
      }
      if (mode === "preview") {
        const nextPreview = payload as PreviewResponse;
        if (
          typeof nextPreview.success !== "boolean"
          || !Array.isArray(nextPreview.groups)
          || !Array.isArray(nextPreview.warnings)
          || !Array.isArray(nextPreview.validationErrors)
          || !nextPreview.totals
        ) {
          throw new Error("Procore returned an incomplete preview. Refresh and try again.");
        }
        setPreview(nextPreview);
        if (resetEstimateGrouping && nextPreview.success) setCombineMessage("Restored the original estimate groupings.");
        if (sourceType === "primary_estimate" && nextPreview.parsedSource) {
          setOriginalParsedWorkbook(nextPreview.parsedSource);
          setEstimateCombinations(nextPreview.estimateCombinations || []);
          setParsedWorkbook({ ...nextPreview.parsedSource, groups: applyPrimaryEstimateCombinations(nextPreview.parsedSource.groups, nextPreview.estimateCombinations || []) });
          if (nextPreview.sourceEstimate) setPrimaryEstimate(nextPreview.sourceEstimate);
        }
        setCreateOutcomeUnknown(false);
        setResult(null);
        setConfirmed(false);
        setRemoveConfirmation(false);
        setCombineSelection({});
        setCombinedGroupName("");
        setExpandedGroups(
          Object.fromEntries((nextPreview.groups || []).map((group, index) => [group.name, index === 0]))
        );
      } else if (Array.isArray(asRecord(payload).results)) {
        setResult(payload as CreateResult);
        if (asRecord(payload).outcomeUnknown === true) {
          setCreateOutcomeUnknown(true);
          setConfirmed(false);
        }
      }
      if (!response.ok) {
        if (mode === "create" && (response.status === 504 || asRecord(payload).outcomeUnknown === true)) {
          setCreateOutcomeUnknown(true);
          setConfirmed(false);
        }
        throw new Error(
          text(asRecord(payload).error)
          || (sourceType === "primary_estimate"
            ? "We could not confirm the final import result. Some or all POs may have been created. Check the project's POs before starting another import."
            : `The creation request ended without a final response (${response.status}). Procore may still have applied part or all of it. Wait five minutes, refresh the preview, and create again only if the change order is still available.`),
        );
      }
    } catch (requestError) {
      if (controller.signal.aborted) return;
      if (mode === "create" && !receivedResponse) {
        setCreateOutcomeUnknown(true);
        setConfirmed(false);
      }
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      makerRequest.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => () => makerRequest.current?.abort(), []);

  async function deleteFromPurchaseOrder() {
    if (!preview?.sourceChangeOrder || !preview.removableTargetCommitmentId) return;
    const target = existingCommitments.find((commitment) => commitment.id === preview.removableTargetCommitmentId);
    const targetLabel = target
      ? `PO ${target.number}${target.title ? ` - ${target.title}` : ""}`
      : `PO ${preview.removableTargetCommitmentId}`;

    setBusy(true);
    setError("");
    setRemoveConfirmation(false);
    let removedLineItems = 0;
    let alreadyAbsentLineItems = 0;
    let retainedLineItems = 0;
    try {
      const response = await fetch("/api/procore/commitments-live/maker", {
        method: "DELETE",
        headers: (() => {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          const search = new URLSearchParams(window.location.search);
          const linkedProjectId = commitmentMakerProjectIdFromSearch(window.location.search);
          const accessToken = text(search.get("access"));
          if (linkedProjectId && linkedProjectId === projectId && accessToken) {
            headers["X-Commitment-Maker-Project-Id"] = linkedProjectId;
            headers["X-Commitment-Maker-Access"] = accessToken;
          }
          return headers;
        })(),
        body: JSON.stringify({
          projectId,
          changeOrderPackageId: preview.sourceChangeOrder.packageId,
        }),
      });
      const responseText = await response.text();
      let payload: unknown = {};
      try {
        payload = responseText ? JSON.parse(responseText) : {};
      } catch {
        payload = {};
      }
      if (!response.ok) {
        throw new Error(text(asRecord(payload).error) || `Removal failed (${response.status}).`);
      }
      removedLineItems = Number(asRecord(payload).removedLineItems) || 0;
      alreadyAbsentLineItems = Number(asRecord(payload).alreadyAbsentLineItems) || 0;
      retainedLineItems = Number(asRecord(payload).retainedLineItems) || 0;
      setPreview(null);
      setResult(null);
      setConfirmed(false);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
      return;
    } finally {
      setBusy(false);
    }

    await callMaker("preview");
    const absentMessage = alreadyAbsentLineItems > 0
      ? ` ${alreadyAbsentLineItems} line${alreadyAbsentLineItems === 1 ? " was" : "s were"} already absent from the PO.`
      : "";
    const retainedMessage = retainedLineItems > 0
      ? ` ${retainedLineItems} pre-existing matching line${retainedLineItems === 1 ? " was" : "s were"} retained and will be reused.`
      : "";
    setCombineMessage(
      `${removedLineItems} line${removedLineItems === 1 ? " was" : "s were"} deleted from ${targetLabel}.${absentMessage}${retainedMessage} The change order can now be added again.`,
    );
  }

  async function repairPurchaseOrderAssignment() {
    if (!preview?.sourceChangeOrder || !preview.removableTargetCommitmentId) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/procore/commitments-live/maker", {
        method: "DELETE",
        headers: (() => {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          const search = new URLSearchParams(window.location.search);
          const linkedProjectId = commitmentMakerProjectIdFromSearch(window.location.search);
          const accessToken = text(search.get("access"));
          if (linkedProjectId && linkedProjectId === projectId && accessToken) {
            headers["X-Commitment-Maker-Project-Id"] = linkedProjectId;
            headers["X-Commitment-Maker-Access"] = accessToken;
          }
          return headers;
        })(),
        body: JSON.stringify({
          projectId,
          changeOrderPackageId: preview.sourceChangeOrder.packageId,
          recoverRemoval: true,
        }),
      });
      const responseText = await response.text();
      let payload: unknown = {};
      try {
        payload = responseText ? JSON.parse(responseText) : {};
      } catch {
        payload = {};
      }
      if (!response.ok) {
        throw new Error(text(asRecord(payload).error) || `PO recovery failed (${response.status}).`);
      }
      const verifiedLineItems = Number(asRecord(payload).verifiedLineItems) || 0;
      await callMaker("preview");
      setCombineMessage(
        `${verifiedLineItems} original PO line${verifiedLineItems === 1 ? " was" : "s were"} verified. The PO assignment is ready again.`,
      );
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function combineSelectedGroups() {
    if (!parsedWorkbook || !preview) return;
    const selectedNames = preview.groups
      .filter((group) => combineSelection[group.name] === true)
      .map((group) => group.name);
    const selectedExisting = preview.groups.filter((group) => (
      combineSelection[group.name] === true && group.action === "resume"
    ));
    if (selectedExisting.length > 0) {
      setError("Existing Procore purchase orders cannot be combined here. Only new proposed POs can be combined before creation.");
      return;
    }
    try {
      setError("");
      const combinedGroups = combineCommitmentMakerGroups(
        parsedWorkbook.groups,
        selectedNames,
        combinedGroupName,
      );
      const nextParsed = { ...parsedWorkbook, groups: combinedGroups };
      const nextCombinations = sourceType === "primary_estimate"
        ? [...estimateCombinations, { selectedNames, name: combinedGroupName }]
        : estimateCombinations;
      setEstimateCombinations(nextCombinations);
      setParsedWorkbook(nextParsed);
      setPreview(null);
      setResult(null);
      setConfirmed(false);
      setExpandedGroups({});
      setCombineSelection({});
      setCombinedGroupName("");
      setCombineMessage(`Combined ${selectedNames.length} proposed POs into "${combinedGroupName.trim()}" and consolidated matching quantities.`);
      await callMaker("preview", nextParsed, nextCombinations);
    } catch (combineError) {
      setError(combineError instanceof Error ? combineError.message : String(combineError));
    }
  }

  async function resetCombinedGroups() {
    if (!originalParsedWorkbook) return;
    setParsedWorkbook(originalParsedWorkbook);
    setPreview(null);
    setResult(null);
    setConfirmed(false);
    setExpandedGroups({});
    setCombineSelection({});
    setCombinedGroupName("");
    setCombineMessage("");
    setEstimateCombinations([]);
    await callMaker("preview", originalParsedWorkbook, [], false, true);
  }

  const readyToPreview = Boolean(
    projectId
    && (sourceType !== "estimate" || (parsedWorkbook && sheetName))
    && !busy
    && (sourceType !== "primary_estimate" || !changeOrdersBusy)
    && (sourceType !== "approved_change_order" || changeOrderPackageId)
    && (sourceType !== "approved_change_order" || commitmentTarget === "new_purchase_order" || existingCommitmentId)
  );
  const selectedCombineNames = preview?.groups
    .filter((group) => combineSelection[group.name] === true)
    .map((group) => group.name) || [];
  const combinableGroupCount = preview?.groups.filter((group) => group.action === "create").length || 0;
  const groupingChanged = Boolean(
    parsedWorkbook
    && originalParsedWorkbook
    && JSON.stringify(parsedWorkbook.groups) !== JSON.stringify(originalParsedWorkbook.groups)
  );
  const combinedTitleTooLong = combinedGroupName.trim().length > 255;
  const readyToCombine = Boolean(selectedCombineNames.length >= 2 && combinedGroupName.trim() && !combinedTitleTooLong && !busy);
  const readyToCreate = Boolean(
    preview?.success && confirmed && selectedCombineNames.length === 0 && !busy && !result?.success && !createOutcomeUnknown
  );
  const trackingLines = preview && !preview.sourceChangeOrder
    ? preview.groups.flatMap(group => group.lineItems.filter(isProductionTrackingLine)) : [];
  const visibleWarnings = (preview?.warnings || []).filter((message) => (
    !/^\d+ change-order line\(s\) without usable quantity, cost, or WBS data were excluded\.$/.test(message)
  ));

  return (
    <div className="min-h-screen bg-slate-100">
      {!projectLocked && <Navigation />}

      <main className="mx-auto w-full max-w-[1500px] space-y-5 px-4 py-8">
        <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs font-black uppercase tracking-[0.2em] text-indigo-700">Procore Commitments</p>
              <h1 className="mt-1 text-2xl font-black text-slate-900">Commitment Maker</h1>
              <p className="mt-2 max-w-3xl text-sm text-slate-600">
                Turn an estimate into approved purchase orders, or add approved Procore change-order lines to a new or existing PO.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <a
                href="https://pmc-tg-web.github.io/commitment_converter/Commitment_Maker.html"
                target="_blank"
                rel="noreferrer"
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-black uppercase tracking-wider text-slate-700 hover:bg-slate-50"
              >
                Legacy CSV Converter
              </a>
              <Link
                href="/procore/commitments-live"
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-black uppercase tracking-wider text-slate-700 hover:bg-slate-50"
              >
                Commitment Lines
              </Link>
            </div>
          </div>

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-5">
            <label className="block">
              <span className="text-xs font-black uppercase tracking-wider text-slate-600">1. Procore Project</span>
              <select
                value={projectId}
                disabled={projectsBusy || busy || projectLocked}
                onChange={(event) => {
                  setProjectId(event.target.value);
                  setSourceType("primary_estimate");
                  setPrimaryEstimate(null);
                  setEstimateCombinations([]);
                  setParsedWorkbook(null);
                  setOriginalParsedWorkbook(null);
                  setChangeOrderPackageId("");
                  setCommitmentTarget("new_purchase_order");
                  setExistingCommitmentId("");
                  invalidatePreview();
                }}
                className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
              >
                <option value="">{projectsBusy ? "Loading projects..." : "Select a project"}</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {[project.number, project.name, project.status].filter(Boolean).join(" — ")}
                  </option>
                ))}
              </select>
              {projectLocked && (
                <p className="mt-1.5 text-xs font-semibold text-emerald-700">
                  Locked to the project that opened this link in Procore.
                </p>
              )}
            </label>

            <label className="block">
              <span className="text-xs font-black uppercase tracking-wider text-slate-600">2. Work Source</span>
              <select
                value={sourceType}
                disabled={busy || !projectId}
                onChange={(event) => {
                  const nextSource = event.target.value === "approved_change_order"
                    ? "approved_change_order"
                    : event.target.value === "primary_estimate" ? "primary_estimate" : "estimate";
                  setSourceType(nextSource);
                  setEstimateCombinations([]);
                  setParsedWorkbook(null);
                  setOriginalParsedWorkbook(null);
                  setSheetNames([]);
                  setSheetName("");
                  setFileName("");
                  setWorkbookBuffer(null);
                  setChangeOrderPackageId("");
                  setCommitmentTarget("new_purchase_order");
                  setExistingCommitmentId("");
                  invalidatePreview();
                }}
                className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
              >
                <option value="primary_estimate">Procore Primary Estimate</option>
                <option value="estimate">Upload Estimate Workbook</option>
                <option value="approved_change_order">Approved Change Order</option>
              </select>
            </label>

            {sourceType === "approved_change_order" && (
              <label className="block xl:col-span-2">
                <span className="text-xs font-black uppercase tracking-wider text-slate-600">3. Approved Change Order</span>
                <select
                  value={changeOrderPackageId}
                  disabled={busy || changeOrdersBusy || !projectId}
                  onChange={(event) => {
                    setChangeOrderPackageId(event.target.value);
                    invalidatePreview();
                  }}
                  className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
                >
                  <option value="">
                    {changeOrdersBusy
                      ? "Loading approved change orders..."
                      : approvedChangeOrders.length
                        ? "Select an approved change order"
                        : "No approved change orders found"}
                  </option>
                  {approvedChangeOrders.map((changeOrder) => (
                    <option key={changeOrder.packageId} value={changeOrder.packageId}>
                      {[`CO ${changeOrder.number || changeOrder.packageId}`, changeOrder.title, formatCurrency(changeOrder.amount || 0)]
                        .filter(Boolean)
                        .join(" — ")}
                    </option>
                  ))}
                </select>
                  {changeOrderWarning && (
                  <p className="mt-1.5 text-xs font-semibold text-amber-700">{changeOrderWarning}</p>
                )}
              </label>
            )}

            {sourceType === "approved_change_order" ? (
              <>
                <label className="block">
                  <span className="text-xs font-black uppercase tracking-wider text-slate-600">4. Add CO To</span>
                  <select
                    value={commitmentTarget}
                    disabled={busy || !changeOrderPackageId}
                    onChange={(event) => {
                      setCommitmentTarget(event.target.value === "existing_purchase_order" ? "existing_purchase_order" : "new_purchase_order");
                      setExistingCommitmentId("");
                      invalidatePreview();
                    }}
                    className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
                  >
                    <option value="new_purchase_order">New Purchase Order</option>
                    <option value="existing_purchase_order">Existing Purchase Order</option>
                  </select>
                </label>
                {commitmentTarget === "existing_purchase_order" && (
                  <label className="block xl:col-span-2">
                    <span className="text-xs font-black uppercase tracking-wider text-slate-600">5. Existing Purchase Order</span>
                    <select
                      value={existingCommitmentId}
                      disabled={busy || !changeOrderPackageId}
                      onChange={(event) => {
                        setExistingCommitmentId(event.target.value);
                        invalidatePreview();
                      }}
                      className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
                    >
                      <option value="">Select an existing purchase order</option>
                      {existingCommitments.map((commitment) => (
                        <option key={commitment.id} value={commitment.id}>
                          {[`PO ${commitment.number || commitment.id}`, commitment.title, commitment.vendorName, commitment.status]
                            .filter(Boolean)
                            .join(" — ")}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            ) : sourceType === "primary_estimate" ? (
              <div className="xl:col-span-3">
                <p className="text-xs font-black uppercase tracking-wider text-slate-600">3. Primary Estimate</p>
                <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm">
                  {changeOrdersBusy ? (
                    <span role="status" className="flex items-center gap-2 text-slate-600">
                      <span aria-hidden="true" className="h-4 w-4 animate-spin rounded-full border-2 border-slate-200 border-t-indigo-600" />
                      Loading primary estimate…
                    </span>
                  ) : primaryEstimate?.name ? (
                    <>
                      <p className="font-bold text-slate-900">{primaryEstimate.name} <span className="ml-2 text-xs text-emerald-700">Primary</span></p>
                      {primaryEstimate.syncedAt && <p className="mt-1 text-xs text-slate-500">Last refreshed {new Date(primaryEstimate.syncedAt).toLocaleString()}</p>}
                    </>
                  ) : <p className="text-slate-600">{primaryEstimate?.error || "Select a project to load its primary estimate."}</p>}
                </div>
              </div>
            ) : (
              <>
                <label className="block">
                  <span className="text-xs font-black uppercase tracking-wider text-slate-600">3. Estimate Workbook</span>
                  <input
                    type="file"
                    accept=".xlsx,.xls"
                    disabled={busy}
                    onChange={(event) => void handleFile(event.target.files?.[0] || null)}
                    className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700"
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-black uppercase tracking-wider text-slate-600">4. Worksheet</span>
                  <select
                    value={sheetName}
                    disabled={!sheetNames.length || busy}
                    onChange={(event) => void handleSheetChange(event.target.value)}
                    className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
                  >
                    <option value="">Select a worksheet</option>
                    {sheetNames.map((name) => (
                      <option key={name} value={name}>{name}</option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={!readyToPreview}
              onClick={() => void callMaker("preview")}
              className="rounded-lg bg-indigo-700 px-5 py-2.5 text-sm font-black text-white hover:bg-indigo-800 disabled:cursor-not-allowed disabled:bg-slate-400"
            >
              {busy ? "Checking Procore..." : "Preview and Validate"}
            </button>
            {sourceType === "primary_estimate" && (
              <button type="button" disabled={!readyToPreview} onClick={() => {
                invalidatePreview();
                setEstimateCombinations([]);
                void callMaker("preview", null, [], true);
              }} className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-bold text-slate-700 disabled:opacity-50">
                Refresh from Procore
              </button>
            )}
            <p className="text-xs text-slate-500">
              Previewing does not create or change anything in Procore.
            </p>
          </div>
        </section>

        {busy && (
          <div role="status" aria-live="polite" className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-4 text-sm font-semibold text-slate-700">
            <span aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-slate-200 border-t-indigo-600 motion-reduce:animate-none" />
            <span>Processing your request…</span>
          </div>
        )}

        <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-5">
          {[
            [
              "Source",
              sourceType === "approved_change_order"
                ? selectedChangeOrder
                  ? `CO ${selectedChangeOrder.number || selectedChangeOrder.packageId} — ${selectedChangeOrder.title}`
                  : "Select an approved change order"
                : sourceType === "primary_estimate" ? `Primary Estimate${primaryEstimate?.name ? ` — ${primaryEstimate.name}` : ""}` : "Estimate Workbook",
            ],
            ["Vendor", "Paradise Masonry, LLC"],
            ["Type", sourceType === "approved_change_order" && commitmentTarget === "existing_purchase_order" ? "Purchase Order Lines" : "Purchase Order"],
            ["Title", sourceType === "approved_change_order" ? "Selected approved change order" : "Estimate group or combined name"],
            ["Final Status", "Approved"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl border border-slate-200 bg-white p-4">
              <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">{label}</p>
              <p className="mt-1 text-sm font-bold text-slate-900">{value}</p>
            </div>
          ))}
        </section>

        {error && (
          <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm font-semibold text-red-800">
            {error}
          </div>
        )}

        {preview && (
          <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-black text-slate-900">Validated Preview</h2>
                <p className="mt-1 text-sm text-slate-600">
                  {selectedProject ? `${selectedProject.number} — ${selectedProject.name}` : preview.projectId}
                  {preview.sourceType !== "approved_change_order" ? ` · ${preview.fileName} · ${preview.sheetName}` : " · Live Procore change-order lines"}
                </p>
                {preview.sourceChangeOrder && (
                  <p className="mt-1 text-sm font-bold text-indigo-700">
                    CO {preview.sourceChangeOrder.number || preview.sourceChangeOrder.packageId} — {preview.sourceChangeOrder.title}
                  </p>
                )}
              </div>
              <div className={`rounded-lg px-4 py-2 text-sm font-black ${preview.success ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-800"}`}>
                {preview.success ? "Ready to create" : "Creation blocked"}
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
              <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">{preview.target === "existing_purchase_order" ? "Target POs" : "POs"}</p><p className="text-lg font-black">{preview.totals.groups}</p></div>
              <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Line items</p><p className="text-lg font-black">{preview.totals.lineItems}</p></div>
              <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Total</p><p className="text-lg font-black">{formatCurrency(preview.totals.amount)}</p></div>
              <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Source rows</p><p className="text-lg font-black">{preview.sourceRowCount}</p></div>
              <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Rows excluded</p><p className="text-lg font-black">{preview.skippedRows}</p></div>
            </div>

            <div className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
              <strong>{preview.vendor.name}</strong> {preview.vendor.assignedToProject ? "is assigned to this project." : "will be added to this project before the POs are created."}
            </div>

            {combineMessage && (
              <div className="mt-4 rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900">
                {combineMessage}
              </div>
            )}

            {trackingLines.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-950">
                <div>
                  <strong>Production quantities · {trackingLines.length} {trackingLines.length === 1 ? "line" : "lines"}</strong>
                  <p>Each original group keeps its own $0 line. Quantity sets Expected Qty in Field Productivity.</p>
                </div>
                {trackingLines.some(line => !line.wbsCodeId) && (
                  <button type="button" disabled={busy} onClick={() => void setupProductionTracking()}
                    className="rounded-md bg-teal-800 px-4 py-2 font-bold text-white hover:bg-teal-900 disabled:opacity-50">
                    Set up {TRACKING_BUDGET_CODE} in Procore
                  </button>
                )}
              </div>
            )}
            {preview.validationErrors.length > 0 && (
              <div className="mt-4 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
                <p className="font-black">Fix these items before creating:</p>
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  {preview.validationErrors.map((message) => <li key={message}>{message}</li>)}
                </ul>
                {preview.sourceChangeOrder && preview.removableTargetCommitmentId && (
                  preview.removalStatus === "removing" ? (
                    <div className="mt-4 border-t border-red-200 pt-3">
                      <p className="font-semibold">
                        The previous removal had an uncertain Procore response. Verify the original lines before trying again.
                      </p>
                      <button
                        type="button"
                        onClick={() => void repairPurchaseOrderAssignment()}
                        disabled={busy}
                        className="mt-3 rounded-md bg-amber-700 px-4 py-2 font-black text-white hover:bg-amber-800 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {busy ? "Repairing PO..." : "Repair PO assignment"}
                      </button>
                    </div>
                  ) : removeConfirmation ? (
                    <div className="mt-4 border-t border-red-200 pt-3">
                      <p className="font-semibold">
                        Delete this change order&apos;s lines from PO {preview.removableTargetCommitmentId}? The purchase order itself will not be deleted.
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void deleteFromPurchaseOrder()}
                          disabled={busy}
                          className="rounded-md bg-red-700 px-4 py-2 font-black text-white hover:bg-red-800 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {busy ? "Deleting from PO..." : "Confirm delete from PO"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRemoveConfirmation(false)}
                          disabled={busy}
                          className="rounded-md border border-red-300 bg-white px-4 py-2 font-black text-red-800 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setRemoveConfirmation(true)}
                      disabled={busy}
                      className="mt-4 rounded-md bg-red-700 px-4 py-2 font-black text-white hover:bg-red-800 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Delete from PO
                    </button>
                  )
                )}
              </div>
            )}

            {visibleWarnings.length > 0 && (
              <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                {visibleWarnings.map((message) => <p key={message}>{message}</p>)}
              </div>
            )}

            {groupingChanged && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void resetCombinedGroups()}
                className="rounded-lg border border-violet-300 bg-white px-3 py-2 text-xs font-black text-violet-800 hover:bg-violet-100 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Reset to Original Groups
              </button>
            )}

            {combinableGroupCount >= 2 && (
              <div className="mt-5 rounded-xl border-2 border-violet-200 bg-violet-50 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-black text-violet-950">Combine proposed purchase orders</h3>
                    <p className="mt-1 text-xs text-violet-800">
                      Select two or more new POs below. Matching purchase lines combine at a weighted unit cost to preserve the total. Each original group keeps its own production quantity.
                    </p>
                  </div>

                </div>
                <div className="mt-3 flex flex-col gap-3 lg:flex-row lg:items-end">
                  <label className="block flex-1">
                    <span className="text-xs font-black uppercase tracking-wider text-violet-800">Combined PO title</span>
                    <input
                      type="text"
                      value={combinedGroupName}
                      aria-invalid={combinedTitleTooLong}
                      aria-describedby="combined-po-title-help"
                      disabled={busy}
                      onChange={(event) => setCombinedGroupName(event.target.value)}
                      placeholder="Select POs to fill in the title automatically"
                      className="mt-1.5 w-full rounded-lg border border-violet-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-900"
                    />
                    <span id="combined-po-title-help" className={`mt-1 block text-xs ${combinedTitleTooLong ? "font-semibold text-red-700" : "text-violet-800"}`}>
                      {combinedTitleTooLong
                        ? `Title is ${combinedGroupName.trim().length} characters. Shorten it to 255 or fewer before combining.`
                        : "Uses the first 40 characters of each selected PO title. You can edit it before combining."}
                    </span>
                  </label>
                  <button
                    type="button"
                    disabled={!readyToCombine}
                    onClick={() => void combineSelectedGroups()}
                    className="rounded-lg bg-violet-700 px-5 py-2.5 text-sm font-black text-white hover:bg-violet-800 disabled:cursor-not-allowed disabled:bg-slate-400"
                  >
                    {busy ? "Revalidating..." : `Combine ${selectedCombineNames.length} Selected POs`}
                  </button>
                </div>
                <p className="mt-2 text-xs font-semibold text-violet-800">
                  {selectedCombineNames.length} selected. Existing or previously resumed Procore POs are protected and cannot be combined here.
                </p>
              </div>
            )}

            <div className="mt-5 space-y-3">
              {preview.groups.map((group) => {
                const expanded = expandedGroups[group.name] === true;
                return (
                  <div key={group.name} className="overflow-hidden rounded-xl border border-slate-200">
                    <div className="flex items-stretch bg-slate-50">
                      {combinableGroupCount >= 2 && (
                        <label
                          className={`flex items-center border-r border-slate-200 px-4 ${group.action === "resume" ? "cursor-not-allowed bg-slate-100" : "cursor-pointer hover:bg-violet-100"}`}
                          title={group.action === "resume" ? "Existing Procore POs cannot be combined." : "Select this proposed PO to combine."}
                        >
                          <input
                            type="checkbox"
                            aria-label={`Select PO ${group.number} ${group.name} to combine`}
                            checked={combineSelection[group.name] === true}
                            disabled={busy || group.action === "resume"}
                            onChange={(event) => {
                              setConfirmed(false);
                              const nextSelection = { ...combineSelection, [group.name]: event.target.checked };
                              setCombineSelection(nextSelection);
                              setCombinedGroupName(commitmentMakerCombinedTitle(
                                preview.groups.filter((candidate) => nextSelection[candidate.name] === true)
                                  .map((candidate) => candidate.name),
                              ));
                            }}
                            className="h-5 w-5 rounded border-slate-300 text-violet-700"
                          />
                        </label>
                      )}
                      <button
                        type="button"
                        onClick={() => setExpandedGroups((current) => ({ ...current, [group.name]: !expanded }))}
                        className="flex flex-1 items-center justify-between gap-4 px-4 py-3 text-left hover:bg-slate-100"
                      >
                        <span>
                          <span className="font-black text-slate-900">
                            PO {group.number} — {group.name}
                          </span>
                          <span className="ml-2 text-xs font-semibold text-slate-500">{group.lineItems.length} lines · {formatCurrency(group.total)}</span>
                        </span>
                        <span className={`rounded-full px-2.5 py-1 text-[10px] font-black uppercase ${group.action === "resume" ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}`}>
                          {group.action === "append" ? "Append lines" : group.action === "resume" ? "Resume existing" : "New PO"}
                        </span>
                      </button>
                    </div>
                    {expanded && (
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[900px] text-left text-xs">
                          <thead className="bg-white text-slate-500">
                            <tr>
                              <th className="px-3 py-2">Budget Code</th>
                              <th className="px-3 py-2">Description</th>
                              <th className="px-3 py-2 text-right">Quantity</th>
                              <th className="px-3 py-2">UOM</th>
                              <th className="px-3 py-2 text-right">Unit Cost</th>
                              <th className="px-3 py-2 text-right">Amount</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {group.lineItems.map((line, index) => (
                              <tr key={`${line.wbsCodeId}-${line.description}-${index}`} className={isProductionTrackingLine(line) ? "bg-teal-50 font-semibold text-teal-950" : undefined}>
                                <td className="px-3 py-2 font-mono font-semibold">{line.wbsFlatCode || `${line.costCode} (unassigned)`}</td>
                                <td className="px-3 py-2">{line.description}</td>
                                <td className="px-3 py-2 text-right">{isProductionTrackingLine(line) ? line.quantity.toLocaleString("en-US", { minimumFractionDigits: 2 }) : line.quantity}</td>
                                <td className="px-3 py-2">{isProductionTrackingLine(line) ? line.uom.toUpperCase() : line.uom}</td>
                                <td className="px-3 py-2 text-right">{formatCurrency(line.unitCost, 4)}</td>
                                <td className="px-3 py-2 text-right font-semibold">{formatCurrency(commitmentMakerLineAmount(line))}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {preview.success && !result?.success && (
              <div className="mt-6 rounded-xl border-2 border-indigo-300 bg-indigo-50 p-4">
                <label className="flex items-start gap-3 text-sm font-semibold text-indigo-950">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                    className="mt-0.5 h-4 w-4"
                  />
                  <span>
                    I reviewed the project, {preview.sourceChangeOrder ? "approved change order, " : ""}{preview.target === "existing_purchase_order" ? "target PO, " : "PO numbers, groups, "}budget codes, quantities, and costs above.
                  </span>
                </label>
                <button
                  type="button"
                  disabled={!readyToCreate}
                  aria-busy={busy}
                  onClick={() => void callMaker("create")}
                  className="mt-4 inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-5 py-2.5 text-sm font-black text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-400"
                >
                  {busy && <span aria-hidden="true" className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white motion-reduce:animate-none" />}
                  {busy
                    ? preview.target === "existing_purchase_order" ? "Adding Lines..." : "Creating Purchase Orders..."
                    : preview.target === "existing_purchase_order"
                      ? "Add PCO Lines to Existing PO"
                      : `Create ${preview.totals.groups} Approved Purchase Order${preview.totals.groups === 1 ? "" : "s"}`}
                </button>
                <p className="mt-2 text-xs text-indigo-800">
                  {preview.target === "existing_purchase_order"
                    ? "Only missing PCO lines are added directly to the selected purchase order. No commitment change order is created."
                    : "Each PO is staged as Draft while its line items are added, then changed to Approved after the PO is complete."}
                  {preview.sourceChangeOrder
                    ? " Only approval of a Prime Contract Change Order (PCCO) triggers billing and commitment-verification tasks."
                    : ""}
                </p>
                {selectedCombineNames.length > 0 && (
                  <p className="mt-2 text-xs font-black text-violet-800">
                    Combine the selected POs or clear their selections before creating.
                  </p>
                )}
              </div>
            )}
          </section>
        )}

        {result && (
          <section className={`rounded-2xl border p-6 shadow-sm ${result.success ? "border-emerald-300 bg-emerald-50" : "border-red-300 bg-red-50"}`}>
            <h2 className={`text-lg font-black ${result.success ? "text-emerald-900" : "text-red-900"}`}>
              {result.success ? "Commitments created successfully" : "Commitment creation needs attention"}
            </h2>
            <p className="mt-1 text-sm">
              Completed {(result.created || 0) + (result.resumed || 0)} purchase order(s), updated {result.addedToExisting || 0} existing purchase order(s).
              {result.failed ? ` ${result.failed} purchase order(s) need attention.` : ""}
            </p>
            {result.error && <p className="mt-2 text-sm font-semibold text-red-800">{result.error}</p>}
            <div className="mt-4 space-y-2">
              {(result.results || []).map((item) => (
                <div key={`${item.group}-${item.contractId || item.number}`} className="rounded-lg border border-white/80 bg-white px-4 py-3 text-sm">
                  <p className="font-black">PO {item.number} — {item.group}</p>
                  <p className="mt-1 text-xs text-slate-600">
                    {item.status}{item.contractId ? ` · PO ID ${item.contractId}` : ""}
                    {item.createdLineItems !== undefined ? ` · ${item.createdLineItems} lines created` : ""}
                    {item.reusedLineItems ? ` · ${item.reusedLineItems} existing lines reused` : ""}
                  </p>
                  {item.error && <p className="mt-2 text-xs font-semibold text-red-700">{item.error}</p>}
                </div>
              ))}
            </div>
            {result.taskResult?.tasks?.length ? (
              <div className="mt-4 rounded-xl border border-white/80 bg-white p-4">
                <p className="text-sm font-black text-slate-900">Change-order follow-up tasks</p>
                <div className="mt-2 space-y-2">
                  {result.taskResult.tasks.map((task) => (
                    <div key={task.taskId} className="text-sm text-slate-700">
                      <span className="font-bold">{task.title}</span>
                      <span className="text-xs text-slate-500">
                        {` · Task ${task.taskId} · ${task.created ? "created" : task.updated ? "updated" : "already existed"} · ${task.notified ? "notification sent" : "notification pending"}`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {result.tasksQueued && !result.taskResult && (
              <p className="mt-3 text-sm font-semibold text-emerald-800">
                Commitment Maker will check for this PCCO’s AIA billing task and create it if it is missing.
              </p>
            )}
            {result.taskError && (
              <p className="mt-3 text-sm font-semibold text-red-800">Task error: {result.taskError}</p>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
