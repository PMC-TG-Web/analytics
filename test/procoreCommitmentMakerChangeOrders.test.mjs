import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";
import { combineApprovedChangeOrderLines, commitmentMakerLineAmount, commitmentMakerLineCreatePayload } from "../src/lib/procore/commitmentMaker.ts";

function loadModule() {
  const source = fs.readFileSync("src/lib/procore/commitmentMakerChangeOrders.ts", "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const require = (id) => {
    if (id === "@/lib/procore/commitmentMaker") return { COMMITMENT_MAKER_COST_TYPE: "O" };
    throw new Error(`Unexpected import: ${id}`);
  };
  vm.runInNewContext(`(function(require, module, exports) { ${output} })(require, module, module.exports);`, {
    require,
    module,
  });
  return module.exports;
}

test("uses the specific PCO item description instead of the generic cost code name", () => {
  const { approvedChangeOrderCommitmentGroup } = loadModule();
  const group = approvedChangeOrderCommitmentGroup(
    { packageId: "500", number: "001", title: "Added sidewalk" },
    [{
      description: "#4 Rebar",
      quantity: "9.5",
      unit_cost: "144.3400",
      uom: "cy",
      wbs_code: { flat_code: "03-300-30-20.CON", description: "Site Concrete Material.Concrete" },
      cost_code: { full_code: "03-300-30-20", name: "Site Concrete Material" },
    }],
  );

  assert.equal(group.name, "CO 001 — Added sidewalk");
  assert.equal(group.lineItems.length, 1);
  assert.deepEqual(
    { ...group.lineItems[0] },
    {
      costCode: "03-300-30-20",
      costType: "CON",
      sourceWbsCodeId: null,
      description: "CO1 - #4 Rebar",
      quantity: 9.5,
      uom: "cy",
      unitCost: 144.34,
      subtotalOverride: null,
    },
  );
});

test("uses the customer CO reference in the title before the package sequence", () => {
  const {
    approvedChangeOrderCommitmentGroup,
    commitmentMakerChangeOrderReferenceNumber,
  } = loadModule();

  assert.equal(
    commitmentMakerChangeOrderReferenceNumber('CO#4: Credit Back Cut Off Walls', '003'),
    '4',
  );
  assert.equal(commitmentMakerChangeOrderReferenceNumber('Winter concrete costs', '002'), '2');
  assert.equal(commitmentMakerChangeOrderReferenceNumber('CO 005 - Added pier', '006'), '5');

  const group = approvedChangeOrderCommitmentGroup(
    { packageId: '500', number: '003', title: 'CO#4: Credit Back Cut Off Walls' },
    [{
      description: 'Site Concrete Labor',
      quantity: '10',
      unit_cost: '49.4',
      uom: 'hours',
      wbs_code: { id: 'labor', flat_code: '03-300-30-10.L' },
    }],
  );
  assert.equal(group.name, 'CO 4 — CO#4: Credit Back Cut Off Walls');
  assert.equal(group.lineItems[0].description, 'CO4 - Site Concrete Labor');
});


test("prefixes every split PCO commitment line with the normalized CO number", () => {
  const {
    approvedChangeOrderCommitmentGroup,
    enrichApprovedChangeOrderLinesFromEstimate,
  } = loadModule();
  const sourceLines = enrichApprovedChangeOrderLinesFromEstimate(
    [{ quantity: "8", amount: "77.74", uom: "ea", cost_code: "03-200-10-20" }],
    [
      { name: "#4 Rebar - 20' Pc", quantity: "6", uom: "ea", itemCost: "44.46" },
      { name: "#6 Rebar - 20' Pc", quantity: "2", uom: "ea", itemCost: "33.28" },
    ],
  );

  const group = approvedChangeOrderCommitmentGroup(
    { packageId: "500", number: "002", title: "P1 Pier" },
    sourceLines,
  );

  assert.deepEqual(
    group.lineItems.map((line) => line.description),
    ["CO2 - #4 Rebar - 20' Pc", "CO2 - #6 Rebar - 20' Pc"],
  );
});
test("splits uniquely matching estimate items into separate PCO lines", () => {
  const { enrichApprovedChangeOrderLinesFromEstimate } = loadModule();
  const lines = enrichApprovedChangeOrderLinesFromEstimate(
    [{ quantity: "8", unit_cost: "9.7175", amount: "77.74", uom: "ea" }],
    [
      { name: "#4 Rebar - 20' Pc", quantity: "6", uom: "EA", itemCost: "44.46" },
      { name: "#6 Rebar - 20' Pc", quantity: "2", uom: "EA", itemCost: "33.28" },
      { name: "Shop Drawings", quantity: "0.1", uom: "EA", itemCost: "4.90" },
    ],
  );

  assert.deepEqual(lines.map((line) => ({
    description: line.description,
    quantity: line.quantity,
    unitCost: line.unit_cost,
    amount: line.amount,
  })), [
    { description: "#4 Rebar - 20' Pc", quantity: 6, unitCost: 7.41, amount: 44.46 },
    { description: "#6 Rebar - 20' Pc", quantity: 2, unitCost: 16.64, amount: 33.28 },
  ]);
});

test("CO concrete splits become one payable line and keep the separately priced mud mat", () => {
  const { enrichApprovedChangeOrderLinesFromEstimate, approvedChangeOrderCommitmentGroup } = loadModule();
  const material = { cost_code: "03-300-00-20", wbs_code: { id: "123", flat_code: "03-300-00-20.M" }, uom: "cy" };
  const quantities = [6.5, 45, 14, 7];
  const enriched = enrichApprovedChangeOrderLinesFromEstimate([
    { ...material, quantity: 72.5, unit_cost: 141.11, amount: 10230.48 },
    { ...material, description: "3000 PSI mud mat", uom: "ea", quantity: 73, unit_cost: 139.11, amount: 10155.03 },
  ], quantities.map(quantity => ({ name: "4000 PSI concrete", uom: "cy", quantity, itemCost: quantity * 141.11 })));
  const group = approvedChangeOrderCommitmentGroup({ number: "2", title: "Footers" }, enriched);
  const planned = Array.from(group.lineItems, line => ({ ...line, wbsCodeId: line.sourceWbsCodeId }));
  const { lineItems, componentLines } = combineApprovedChangeOrderLines(planned);
  assert.deepEqual(componentLines.map(line => line.quantity), quantities);
  assert.deepEqual(lineItems.map(commitmentMakerLineCreatePayload).map(line => [line.quantity, line.unit_cost, line.amount]), [
    [72.5, 141.11, 10230.48], [73, 139.11, 10155.03],
  ]);
  assert.equal(lineItems.reduce((cents, line) => cents + Math.round(commitmentMakerLineAmount(line) * 100), 0), 2038551);
  assert.equal(planned.length, 5);
  assert.equal(planned[0].quantity, 6.5);
});

test("combined CO lines retain explicit cents, signed quantities, rates and source budget assignments", () => {
  const line = { costCode: "03-300-00-20", costType: "M", sourceWbsCodeId: "123", wbsCodeId: "123", description: "CO2 - concrete",
    uom: "cy", quantity: 3, unitCost: 1, subtotalOverride: 2.98 };
  const distinct = [{ unitCost: 1.0001 }, { uom: "ea" }, { sourceWbsCodeId: "456" }, { wbsCodeId: "789" }, { description: "CO2 - grout" },
    { quantity: -3, subtotalOverride: -2.98 }, { costType: "CON" }].map(change => ({ ...line, ...change }));
  const { lineItems } = combineApprovedChangeOrderLines([line, line, ...distinct]);
  assert.deepEqual(lineItems, [{ ...line, quantity: 6, subtotalOverride: 5.96 }, ...distinct]);
});

test("uses estimate sales details for marked-up credit PCO lines", () => {
  const { enrichApprovedChangeOrderLinesFromEstimate, approvedChangeOrderCommitmentGroup } = loadModule();
  const lines = enrichApprovedChangeOrderLinesFromEstimate(
    [{ quantity: "10", unit_cost: "-49.4", amount: "-494", uom: "hours" }],
    [
      {
        name: "Site Concrete Labor - Ramp",
        quantity: "6",
        uom: "HOURS",
        laborCost: "228",
        laborSales: "296.4",
      },
      {
        name: "Site Concrete Labor - Curb",
        quantity: "4",
        uom: "HOURS",
        laborCost: "152",
        laborSales: "197.6",
      },
    ],
  );

  assert.deepEqual(lines.map((line) => ({
    description: line.description,
    quantity: line.quantity,
    unitCost: line.unit_cost,
    amount: line.amount,
  })), [
    { description: "Site Concrete Labor - Ramp", quantity: 6, unitCost: -49.4, amount: -296.4 },
    { description: "Site Concrete Labor - Curb", quantity: 4, unitCost: -49.4, amount: -197.6 },
  ]);
  const group = approvedChangeOrderCommitmentGroup({ packageId: "credit", number: "002", title: "Credit" },
    lines.map((line) => ({ ...line, cost_code: "03-300-30-10" })));
  assert.equal(group.lineItems.length, 2);
  assert.equal(group.lineItems.reduce((total, line) => total + line.quantity * line.unitCost, 0), -494);
});

test("imports credits expressed as negative quantity or negative unit cost without flipping signs", () => {
  const { approvedChangeOrderCommitmentGroup } = loadModule();
  const group = approvedChangeOrderCommitmentGroup({ packageId: "credit", number: "002", title: "Credit Seal Hard" }, [
    { description: "Seal Hard", quantity: 10, unit_cost: -3.5, wbs_code: { id: "wbs-1", flat_code: "03-300-20-20.M" } },
    { description: "Labor", quantity: -2, unit_cost: 40, wbs_code: { id: "wbs-2", flat_code: "03-300-20-10.L" } },
  ]);
  assert.equal(group.lineItems.length, 2);
  assert.deepEqual(group.lineItems.map((line) => [line.quantity, line.unitCost, line.sourceWbsCodeId]), [[10, -3.5, "wbs-1"], [-2, 40, "wbs-2"]]);
  assert.equal(group.lineItems.reduce((total, line) => total + line.quantity * line.unitCost, 0), -115);
});

test("preserves the explicit credit amount when unit-price precision differs", () => {
  const { approvedChangeOrderCommitmentGroup } = loadModule();
  const group = approvedChangeOrderCommitmentGroup({ packageId: "credit", number: "002", title: "Credit" }, [
    { cost_code: "03-300-20-20", quantity: 10000, unit_cost: -0.307178, amount: -3071.78 },
  ]);
  assert.equal(group.lineItems[0].unitCost, -0.3072);
  assert.equal(group.lineItems[0].subtotalOverride, -3071.78);
  assert.equal(commitmentMakerLineCreatePayload({ ...group.lineItems[0], wbsCodeId: "123" }).amount, -3071.78);
});

test("credit enrichment matches absolute quantities and retains signed quantity and amount", () => {
  const { enrichApprovedChangeOrderLinesFromEstimate, approvedChangeOrderCommitmentGroup } = loadModule();
  const lines = enrichApprovedChangeOrderLinesFromEstimate([
    { cost_code: "03-300-20-20", quantity: -5, unit_cost: 10, amount: null, uom: "ea" },
  ], [{ name: "Seal Hard", quantity: 5, itemCost: 50, uom: "ea" }]);
  assert.equal(lines[0].description, "Seal Hard");
  assert.equal(lines[0].quantity, -5);
  assert.equal(lines[0].unit_cost, 10);
  assert.equal(lines[0].amount, -50);
  assert.equal(approvedChangeOrderCommitmentGroup({ packageId: "credit", number: "2", title: "Credit" }, lines).lineItems.length, 1);
});

test("missing, nonnumeric, and zero quantities remain invalid while zero-cost labor remains valid", () => {
  const { approvedChangeOrderCommitmentGroup } = loadModule();
  const base = { cost_code: "03-300-20-10", quantity: 2, unit_cost: -40 };
  const group = approvedChangeOrderCommitmentGroup({ packageId: "credit", number: "2", title: "Credit" }, [
    { ...base, quantity: 0 }, { ...base, quantity: null }, { ...base, quantity: "" },
    { ...base, quantity: "invalid" }, { ...base, unit_cost: null },
    { ...base, unit_cost: "" }, { ...base, unit_cost: NaN }, { ...base, quantity: true },
    { ...base, unit_cost: 0 },
  ]);
  assert.equal(group.lineItems.length, 1);
  assert.equal(group.lineItems[0].unitCost, 0);
});

test("does not invent an estimate description when more than one subset matches", () => {
  const { enrichApprovedChangeOrderLinesFromEstimate } = loadModule();
  const [line] = enrichApprovedChangeOrderLinesFromEstimate(
    [{ quantity: "2", amount: "20", uom: "ea" }],
    [
      { name: "First", quantity: "2", uom: "EA", itemCost: "20" },
      { name: "Second", quantity: "2", uom: "EA", itemCost: "20" },
    ],
  );

  assert.equal(line.description, undefined);
});

test("retains distinct source WBS assignments for same-code approved CO lines", () => {
  const { approvedChangeOrderCommitmentGroup } = loadModule();
  const group = approvedChangeOrderCommitmentGroup(
    { packageId: "500", number: "001", title: "Equipment" },
    [
      {
        quantity: "1",
        unit_cost: "137",
        uom: "ea",
        cost_code: { full_code: "03-300-20-30", name: "SOG Concrete Equipment" },
        wbs_code: { id: "equipment", flat_code: "03-300-20-30.E" },
        line_item_type: { code: "E", name: "Equipment" },
      },
      {
        quantity: "1",
        unit_cost: "1440",
        uom: "ea",
        cost_code: { full_code: "03-300-20-30", name: "SOG Concrete Equipment" },
        wbs_code: { id: "subcontract", flat_code: "03-300-20-30.S" },
        line_item_type: { code: "S", name: "Subcontractors" },
      },
    ],
  );

  assert.deepEqual(
    group.lineItems.map((line) => ({ costType: line.costType, sourceWbsCodeId: line.sourceWbsCodeId })),
    [
      { costType: "E", sourceWbsCodeId: "equipment" },
      { costType: "S", sourceWbsCodeId: "subcontract" },
    ],
  );
});

test("omits invalid source lines instead of inventing commitment values", () => {
  const { approvedChangeOrderCommitmentGroup } = loadModule();
  const group = approvedChangeOrderCommitmentGroup(
    { packageId: "500", number: "", title: "CO" },
    [{ cost_code: "03-100", quantity: 0, unit_cost: 10 }],
  );
  assert.equal(group.lineItems.length, 0);
});

test("exposes an approved PCO only while it is not already part of a PCCO", () => {
  const { isAvailableApprovedPotentialChangeOrder } = loadModule();
  assert.equal(isAvailableApprovedPotentialChangeOrder({
    id: 100,
    status: "approved",
    change_order_package_acronym_number: "PCCO #",
  }), true);
  assert.equal(isAvailableApprovedPotentialChangeOrder({
    id: 100,
    status: "approved",
    change_order_package_acronym_number: "PCCO #001",
  }), false);
  assert.equal(isAvailableApprovedPotentialChangeOrder({
    id: 100,
    status: "approved",
    change_order_package_acronym_number: "CCO #001",
  }), false);
  assert.equal(isAvailableApprovedPotentialChangeOrder({
    id: 100,
    status: "pending",
    change_order_package_acronym_number: "PCCO #",
  }), false);
});

test("reuses the approved PO for an already-created change order before a partial draft", () => {
  const { selectExistingChangeOrderPurchaseOrder } = loadModule();
  const selected = selectExistingChangeOrderPurchaseOrder([
    { id: "100", title: "CO 001 — Added concrete", status: "Draft", vendorName: "Paradise Masonry, LLC" },
    { id: "101", title: "CO 001 — Added concrete", status: "Approved", vendorName: "Paradise Masonry, LLC" },
    { id: "102", title: "CO 001 — Added concrete", status: "Approved", vendorName: "Different Vendor" },
  ], "  CO 001 — Added concrete  ", "Paradise Masonry, LLC");

  assert.equal(selected?.id, "101");
});

test("uses a source marker to resume only the matching commitment change order", () => {
  const {
    commitmentChangeOrderDescription,
    selectExistingCommitmentChangeOrder,
  } = loadModule();
  const source = { packageId: "700", number: "002", title: "Added pier" };
  const description = commitmentChangeOrderDescription(source, "fingerprint-1");
  const selected = selectExistingCommitmentChangeOrder([
    {
      id: "900",
      contractId: "800",
      description,
      externalOriginData: "",
      status: "draft",
    },
    {
      id: "901",
      contractId: "different-contract",
      description,
      externalOriginData: "",
      status: "approved",
    },
    {
      id: "902",
      contractId: "800",
      description: "Created from another source.",
      externalOriginData: "",
      status: "approved",
    },
  ], "800", "700", "fingerprint-1");

  assert.equal(selected?.id, "900");
  assert.match(description, /PMC-COMMITMENT-MAKER:700:fingerprint-1/);
});

test("claims a PCCO and every contained PCO as the same source operation", () => {
  const { commitmentMakerChangeOrderSourceAliases } = loadModule();
  const aliases = (changeOrder, potentialChangeOrderIds) => JSON.parse(JSON.stringify(
    commitmentMakerChangeOrderSourceAliases(changeOrder, potentialChangeOrderIds),
  ));

  assert.deepEqual(aliases({
    packageId: "700",
    number: "002",
    title: "Added pier",
    sourceKind: "change_order_package",
  }, ["100", "101", "100", ""]), [
    { sourceKind: "change_order_package", sourceId: "700" },
    { sourceKind: "potential_change_order", sourceId: "100" },
    { sourceKind: "potential_change_order", sourceId: "101" },
  ]);

  assert.deepEqual(aliases({
    packageId: "100",
    number: "PCO-1",
    title: "Added pier",
    sourceKind: "potential_change_order",
  }, ["ignored"]), [
    { sourceKind: "potential_change_order", sourceId: "100" },
  ]);
});

test("keeps commitment change order resource paths separate from legacy packages", () => {
  const {
    commitmentChangeOrderLineItemsPath,
    commitmentChangeOrderPath,
    commitmentChangeOrdersCollectionPath,
  } = loadModule();

  assert.equal(
    commitmentChangeOrdersCollectionPath("project id", "contract/id", 2),
    "/rest/v1.0/projects/project%20id/commitment_change_orders?view=extended&filters%5Bcontract_id%5D=contract%2Fid&page=2&per_page=100",
  );
  assert.equal(
    commitmentChangeOrderPath("project id", "co/id"),
    "/rest/v1.0/projects/project%20id/commitment_change_orders/co%2Fid",
  );
  assert.equal(
    commitmentChangeOrderLineItemsPath("company id", "project id", "co/id"),
    "/rest/v2.0/companies/company%20id/projects/project%20id/commitment_change_orders/co%2Fid/line_items",
  );
});

test("appends approved PCO lines directly to an existing commitment", () => {
  const route = fs.readFileSync("src/app/api/procore/commitments-live/maker/route.ts", "utf8");

  assert.match(route, /action: targetCommitment \? "append"/);
  assert.match(route, /commitment_contracts\/\$\{encodeURIComponent\(contractId\)\}\/line_items/);
  assert.doesNotMatch(route, /\/commitment_change_orders/);
});

test("loads Commitment Maker project data from synchronized tables without blocking on Procore", () => {
  const route = fs.readFileSync("src/app/api/procore/commitments-live/maker/route.ts", "utf8");
  const getHandler = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));

  assert.match(getHandler, /fetchApprovedChangeOrdersFromAllDatabaseSources/);
  assert.match(getHandler, /fetchExistingPurchaseOrdersFromDatabase/);
  assert.match(route, /procore_company_vendors_live\.findMany/);
  assert.match(route, /record\.vendorName \|\| vendorNames\.get\(record\.vendorId \|\| ""\)/);
  assert.match(route, /const targetVendorId = targetCommitment \? commitmentVendorId\(targetCommitment\) : ""/);
  assert.match(route, /preferredVendorUsage\.get\(readId\(right\)\)/);
  assert.match(route, /params\.target !== "existing_purchase_order"/);
  assert.doesNotMatch(getHandler, /getClientCredentialsToken|fetchApprovedChangeOrders\(|fetchCommitments\(/);
});

test("rejects failed preview responses before storing preview state", () => {
  const page = fs.readFileSync("src/app/procore/commitments-live/maker/page.tsx", "utf8");
  const responseFailureCheck = page.indexOf('if (!response.ok && mode === "preview")');
  const previewStateUpdate = page.indexOf("setPreview(nextPreview)");

  assert.ok(responseFailureCheck >= 0);
  assert.ok(previewStateUpdate > responseFailureCheck);
  assert.match(page, /typeof nextPreview\.success !== "boolean"/);
  assert.match(page, /!Array\.isArray\(nextPreview\.validationErrors\)/);
  assert.match(page, /!nextPreview\.totals/);
});

test("keeps approved change-order preview within the interactive response window", () => {
  const route = fs.readFileSync("src/app/api/procore/commitments-live/maker/route.ts", "utf8");
  const resolver = route.slice(
    route.indexOf("async function resolveApprovedChangeOrder"),
    route.indexOf("async function resolveChangeOrderSourceAliases"),
  );

  assert.match(resolver, /fetchApprovedChangeOrdersFromAllDatabaseSources/);
  assert.match(resolver, /if \(!params\.useLive\) return \{ changeOrder: storedMatch, liveLines: null \}/);
  assert.match(resolver, /potential_change_orders\/\$\{encodeURIComponent\(storedMatch\.packageId\)\}/);
  assert.match(resolver, /change_order_packages\/\$\{encodeURIComponent\(storedMatch\.packageId\)\}/);
  assert.match(resolver, /liveLines: storedMatch\.sourceKind === "change_order_package"/);
  assert.match(route, /resolvedSourceChangeOrder\?\.liveLines !== null/);
  assert.match(route, /fetchCommitmentMakerPlanDataFromDatabase/);
  assert.match(route, /useSynchronizedData: true/);
  assert.match(route, /const requiresLiveProcore = mode === "create";/);
  assert.match(route, /useLive: mode === "create"/);
  assert.match(route, /await enqueueCommitmentMakerTasks/);
  assert.doesNotMatch(route, /resolveCommitmentMakerChangeOrderTaskAssignees/);
  assert.doesNotMatch(route, /async function fetchApprovedChangeOrders\(/);
  assert.match(route, /const \[sourceAliases, plan\] = await Promise\.all/);
  assert.match(route, /mode === "preview" && sourceChangeOrder && rawSourceChangeOrderLines\.length === 0/);
  assert.match(route, /const freshSource = await resolveApprovedChangeOrder\(\{\s*accessToken, companyId, projectId, packageId: changeOrderPackageId, useLive: true/);
  assert.match(route, /if \(!freshSource\)/);
  assert.match(route, /rawSourceChangeOrderLines = freshSource\.liveLines \?\? await fetchApprovedChangeOrderLines/);
});

test("bounds live Procore calls and serializes resumable same-PO line creation", () => {
  const route = fs.readFileSync("src/app/api/procore/commitments-live/maker/route.ts", "utf8");
  const page = fs.readFileSync("src/app/procore/commitments-live/maker/page.tsx", "utf8");
  const client = fs.readFileSync("src/lib/procoreCommitmentMakerClient.ts", "utf8");

  assert.match(client, /PROCORE_READ_TIMEOUT_MS = 8_000/);
  assert.match(client, /PROCORE_MUTATION_TIMEOUT_MS = 12_000/);
  assert.match(client, /signal: AbortSignal\.timeout/);
  assert.ok(client.indexOf("await response.text()") < client.indexOf("} catch (error) {"));
  assert.match(route, /withProcoreClient\(\(\) => handleRequest\(request\)\)/);
  assert.match(route, /withProcoreClient\(\(\) => handleDelete\(request\)\)/);
  assert.match(route, /recordProcoreQuotaObservation\(\{ companyId, observation \}\)/);
  assert.match(route, /rateLimited: error instanceof CommitmentMakerRateLimitError/);
  assert.match(route, /failure\?\.rateLimited === true && failure.outcomeUnknown !== true \? 429/);
  assert.match(page, /runCommitmentMakerRequest/);
  assert.match(page, /Processing your request/);
  assert.doesNotMatch(page, /Creation paused|Requests may resume after|temporarily limiting requests/);
  assert.match(route, /for \(const line of missingLines\)/);
  assert.doesNotMatch(route, /Promise\.allSettled\(batch\.map/);
  assert.match(route, /findIncompleteChangeOrderOwnedLines/);
  assert.match(route, /for \(const audit of audits\.reverse\(\)\)/);
  assert.match(route, /ownedLinesById\.set\(ownedLine\.id, ownedLine\)/);
  assert.match(route, /verifiedPriorOwnedLines/);
  assert.match(route, /auditedCommitmentLinesById\(priorOwnedLineItems, existingLines\)/);
  assert.match(route, /matchingExistingLines\.some\(\(record\) => readId\(record\) === ownedLine\.id\)/);
  assert.match(route, /commitmentLineMatchesPayload\(ownedLine\.payload, matchingExistingLines\.find/);
  assert.match(route, /const lineId = readId\(unwrapData\(response\.payload\)\)/);
  assert.match(route, /ownedLineItems\.push\(\{ id: lineId, payload \}\)/);
  assert.match(route, /applicationId: changeOrderClaim\?\.applicationId/);
  assert.match(route, /ownedLineItems,/);
  assert.match(route, /if \(!errorAuditRecorded && changeOrderClaim && ownedLineItems\.length > 0\)/);
  assert.match(route, /markCommitmentMakerChangeOrderClaimUncertain/);
  assert.match(route, /Preview again to safely add the remaining lines/);
  assert.match(route, /error instanceof ProcoreMutationOutcomeUnknownError/);
  assert.match(route, /if \(failure\?\.outcomeUnknown !== true\)/);
  assert.match(route, /changeOrderClaim\?\.reconcileUnconfirmedCreate/);
  assert.match(route, /wbsRecordsOverride: workbookWbsRecords/);
  assert.match(route, /forceLive: mode === "create", load: loadLiveWbs/);
  assert.match(route, /could not be verified live on this project/);
  assert.match(route, /The selected change order could not be verified live/);
  assert.match(route, /Adding \$\{COMMITMENT_MAKER_VENDOR_NAME\} to the project/);
  assert.doesNotMatch(page, /No Procore changes were confirmed/);
  assert.match(page, /Procore may still have applied part or all of it/);
  assert.match(page, /!createOutcomeUnknown/);
  assert.match(page, /setCreateOutcomeUnknown\(true\)/);
  assert.match(page, /mode === "create" && !receivedResponse/);
  assert.match(page, /onResponse: \(\) => \{ receivedResponse = true; \}/);
  assert.match(page, /receivedResponse = false;\s*return fetch/);
});

test("removes only exact PCO lines before releasing the PO assignment", () => {
  const route = fs.readFileSync("src/app/api/procore/commitments-live/maker/route.ts", "utf8");
  const deleteHandler = route.slice(
    route.indexOf("async function handleDelete"),
    route.indexOf("export async function GET"),
  );
  const middleware = fs.readFileSync("middleware.ts", "utf8");
  const page = fs.readFileSync("src/app/procore/commitments-live/maker/page.tsx", "utf8");

  assert.match(deleteHandler, /!ownedLines && Number\(audit\.reusedLineItems\) !== 0/);
  assert.match(deleteHandler, /!audit\s*\|\| Number\(audit\.reusedLineItems\) !== 0/);
  assert.match(deleteHandler, /commitmentMakerOwnedLineItemsFromAudit\(audit, expectedLineCount\)/);
  assert.match(deleteHandler, /auditedCommitmentLinesById\(ownedLines, existingLines\)/);
  assert.match(deleteHandler, /historicalCommitmentLineRemovals\(plannedLines, existingLines\)/);
  assert.match(deleteHandler, /alreadyAbsentLineItems = expectedLineCount - lineIds\.length/);
  assert.match(deleteHandler, /retainedLineItems = Number\(audit\.reusedLineItems\) \|\| 0/);
  assert.match(deleteHandler, /readText\(audit\.fingerprint\) !== plan\.groups\[0\]\.fingerprint/);
  assert.match(deleteHandler, /line_items\/\$\{encodeURIComponent\(lineId\)\}/);
  assert.match(deleteHandler, /method: "DELETE"/);
  assert.match(deleteHandler, /remainingIds\.has\(lineId\)/);
  assert.match(deleteHandler, /body: removalLines\[index\]\.payload/);
  assert.match(deleteHandler, /removalLines\[index\] = \{ \.\.\.removalLines\[index\], id: restoredLineId \}/);
  assert.match(deleteHandler, /auditedCommitmentLinesById\(removalLines, restoredLines\)/);
  assert.match(deleteHandler, /updateCompletedChangeOrderOwnedLines/);
  assert.match(deleteHandler, /restoredLineIds\.set\(deletedLineId, restoredLineId\)/);
  assert.match(deleteHandler, /restoredLineIds\.get\(ownedLine\.id\) \|\| ownedLine\.id/);
  assert.match(deleteHandler, /markCommitmentMakerChangeOrderRemovalUncertain/);
  assert.ok(deleteHandler.indexOf('body: { status: "Approved" }') < deleteHandler.indexOf("completeCommitmentMakerChangeOrderRemoval(removalClaim)"));
  assert.ok(deleteHandler.indexOf("completeCommitmentMakerChangeOrderRemoval(removalClaim)") < deleteHandler.indexOf('action: "remove-lines"'));
  assert.match(deleteHandler, /failCommitmentMakerChangeOrderRemoval/);
  assert.doesNotMatch(deleteHandler, /method: "DELETE"[\s\S]{0,200}commitment_contracts[^\n]*,$/m);
  assert.match(middleware, /\['GET', 'POST', 'DELETE'\]/);
  assert.match(page, /Delete from PO/);
  assert.match(page, /The purchase order itself will not be deleted/);
  assert.match(page, /pre-existing matching line/);
  assert.match(page, /retained and will be reused/);
});
