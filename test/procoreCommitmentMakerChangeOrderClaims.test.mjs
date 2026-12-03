import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

function loadModule(prisma = {}) {
  const source = fs.readFileSync("src/lib/procoreCommitmentMakerChangeOrderClaims.ts", "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const require = (id) => {
    if (id === "node:crypto") return { randomUUID: () => "lease-token" };
    if (id === "@prisma/client") return { Prisma: { PrismaClientKnownRequestError: class extends Error {} } };
    if (id === "@/lib/prisma") return { prisma };
    throw new Error(`Unexpected import: ${id}`);
  };
  vm.runInNewContext(`(function(require, module, exports) { ${output} })(require, module, module.exports);`, {
    require,
    module,
  });
  return module.exports;
}

const now = new Date("2026-09-01T16:00:00.000Z");

function claim(overrides = {}) {
  return {
    targetKind: "existing_purchase_order",
    requestedTargetCommitmentId: "800",
    targetCommitmentId: "800",
    status: "failed",
    leaseExpiresAt: new Date("2026-09-01T15:59:00.000Z"),
    ...overrides,
  };
}

test("blocks a source CO from a different PO", () => {
  const { commitmentMakerChangeOrderClaimBlockReason } = loadModule();
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim(),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "801" },
      now,
    ),
    "This change order is already assigned to PO 800 and cannot be added to a different PO.",
  );
});

test("blocks completed and concurrently leased source CO applications", () => {
  const { commitmentMakerChangeOrderClaimBlockReason } = loadModule();
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim({ status: "completed" }),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" },
      now,
    ),
    "This change order was already added to PO 800.",
  );
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim({ status: "claimed", leaseExpiresAt: new Date("2026-09-01T16:05:00.000Z") }),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" },
      now,
    ),
    "This change order is already being added to a purchase order.",
  );
});

test("keeps an uncertain partial PO update blocked after its lease expires", () => {
  const { commitmentMakerChangeOrderClaimBlockReason } = loadModule();
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim({ status: "uncertain" }),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" },
      now,
    ),
    "This change order has an uncertain partial update on PO 800 and requires review before retrying.",
  );
});

test("allows only failed or expired retries for the original target", () => {
  const { commitmentMakerChangeOrderClaimBlockReason } = loadModule();
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim(),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" },
      now,
    ),
    null,
  );
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim({ status: "claimed" }),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" },
      now,
    ),
    null,
  );
});

test("allows title recovery only for an expired unconfirmed create claim", () => {
  const { commitmentMakerClaimCanReconcileByTitle } = loadModule();

  assert.equal(commitmentMakerClaimCanReconcileByTitle(claim({
    status: "claimed",
    targetCommitmentId: null,
  }), now), true);
  assert.equal(commitmentMakerClaimCanReconcileByTitle(claim({
    status: "failed",
    targetCommitmentId: null,
  }), now), false);
  assert.equal(commitmentMakerClaimCanReconcileByTitle(claim({
    status: "claimed",
    targetCommitmentId: null,
    leaseExpiresAt: new Date("2026-09-01T16:05:00.000Z"),
  }), now), false);
  assert.equal(commitmentMakerClaimCanReconcileByTitle(claim({
    status: "claimed",
    targetCommitmentId: "800",
  }), now), false);
});

test("allows a verified removal to be re-added but keeps an in-progress removal blocked", () => {
  const { commitmentMakerChangeOrderClaimBlockReason } = loadModule();
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim({ status: "removed", requestedTargetCommitmentId: null, targetCommitmentId: null }),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "801" },
      now,
    ),
    null,
  );
  assert.equal(
    commitmentMakerChangeOrderClaimBlockReason(
      claim({ status: "removing" }),
      { targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" },
      now,
    ),
    "This change order is being removed from PO 800.",
  );
});

test("leases removal and clears the target only on verified completion", async () => {
  const updates = [];
  const application = {
    id: "application-1",
    status: "completed",
    targetCommitmentId: "800",
  };
  const prisma = {
    $transaction: async (work) => work(prisma),
    commitmentMakerChangeOrderAlias: {
      findMany: async () => [{ applicationId: application.id, application }],
    },
    commitmentMakerChangeOrderApplication: {
      updateMany: async (request) => {
        updates.push(request);
        return { count: 1 };
      },
    },
  };
  const {
    claimCommitmentMakerChangeOrderRemoval,
    completeCommitmentMakerChangeOrderRemoval,
  } = loadModule(prisma);
  const lease = await claimCommitmentMakerChangeOrderRemoval({
    companyId: "company-1",
    projectId: "project-1",
    aliases: [{ sourceKind: "potential_change_order", sourceId: "100" }],
  });
  await completeCommitmentMakerChangeOrderRemoval(lease);

  assert.equal(updates[0].data.status, "removing");
  assert.equal(updates[1].where.status, "removing");
  assert.equal(updates[1].data.status, "removed");
  assert.equal(updates[1].data.targetCommitmentId, null);
  assert.equal(updates[1].data.requestedTargetCommitmentId, null);
});

test("restores the completed claim when Procore removal fails", async () => {
  let update;
  const prisma = {
    commitmentMakerChangeOrderApplication: {
      updateMany: async (request) => {
        update = request;
        return { count: 1 };
      },
    },
  };
  const { failCommitmentMakerChangeOrderRemoval } = loadModule(prisma);
  await failCommitmentMakerChangeOrderRemoval({
    applicationId: "application-1",
    leaseToken: "lease-token",
    targetCommitmentId: "800",
    error: "Procore deletion failed",
  });

  assert.equal(update.where.status, "removing");
  assert.equal(update.data.status, "completed");
  assert.equal(update.data.lastError, "Procore deletion failed");
});

test("marks a claim uncertain when accepted line ownership cannot be saved", async () => {
  let update;
  const prisma = {
    commitmentMakerChangeOrderApplication: {
      updateMany: async (request) => {
        update = request;
        return { count: 1 };
      },
    },
  };
  const { markCommitmentMakerChangeOrderClaimUncertain } = loadModule(prisma);
  await markCommitmentMakerChangeOrderClaimUncertain({
    applicationId: "application-1",
    leaseToken: "lease-token",
    targetCommitmentId: "800",
    error: "Accepted PO line ownership could not be saved",
  });

  assert.equal(update.where.status, "claimed");
  assert.equal(update.data.status, "uncertain");
  assert.equal(update.data.targetCommitmentId, "800");
  assert.equal(update.data.lastError, "Accepted PO line ownership could not be saved");
});

test("keeps an uncertain Procore removal blocked", async () => {
  let update;
  const prisma = {
    commitmentMakerChangeOrderApplication: {
      updateMany: async (request) => {
        update = request;
        return { count: 1 };
      },
    },
  };
  const { markCommitmentMakerChangeOrderRemovalUncertain } = loadModule(prisma);
  await markCommitmentMakerChangeOrderRemovalUncertain({
    applicationId: "application-1",
    leaseToken: "lease-token",
    targetCommitmentId: "800",
    error: "Could not verify the restored lines",
  });

  assert.equal(update.where.status, "removing");
  assert.equal(update.data.status, undefined);
  assert.equal(update.data.lastError, "Could not verify the restored lines");
});

test("leases only an expired uncertain removal for recovery", async () => {
  let update;
  const application = {
    id: "application-1",
    status: "removing",
    targetCommitmentId: "800",
    leaseExpiresAt: new Date(0),
  };
  const prisma = {
    $transaction: async (callback) => callback(prisma),
    commitmentMakerChangeOrderAlias: {
      findMany: async () => [{ applicationId: application.id, application }],
    },
    commitmentMakerChangeOrderApplication: {
      updateMany: async (request) => {
        update = request;
        return { count: 1 };
      },
    },
  };
  const { claimCommitmentMakerChangeOrderRemovalRecovery } = loadModule(prisma);
  const recovery = await claimCommitmentMakerChangeOrderRemovalRecovery({
    companyId: "company-1",
    projectId: "project-1",
    aliases: [{ sourceKind: "potential_change_order", sourceId: "100" }],
  });

  assert.equal(update.where.status, "removing");
  assert.equal(Number.isNaN(Date.parse(String(update.where.leaseExpiresAt.lte))), false);
  assert.equal(update.data.leaseToken, "lease-token");
  assert.equal(recovery.targetCommitmentId, "800");
});

test("returns a verified uncertain removal to completed", async () => {
  let update;
  const prisma = {
    commitmentMakerChangeOrderApplication: {
      updateMany: async (request) => {
        update = request;
        return { count: 1 };
      },
    },
  };
  const { completeCommitmentMakerChangeOrderRemovalRecovery } = loadModule(prisma);
  await completeCommitmentMakerChangeOrderRemovalRecovery({
    applicationId: "application-1",
    leaseToken: "lease-token",
    targetCommitmentId: "800",
  });

  assert.equal(update.where.status, "removing");
  assert.equal(update.data.status, "completed");
  assert.equal(update.data.lastError, null);
  assert.equal(update.data.targetCommitmentId, undefined);
});

test("blocks historical successful imports that are not yet in the claim ledger", async () => {
  const prisma = {
    commitmentMakerChangeOrderAlias: {
      findMany: async () => [],
    },
    auditLog: {
      findMany: async () => [{
        entityId: "800",
        changes: {
          projectId: "project-1",
          sourceChangeOrder: { sourceKind: "potential_change_order", packageId: "100" },
        },
      }],
    },
  };
  const { inspectCommitmentMakerChangeOrderClaim } = loadModule(prisma);

  const result = await inspectCommitmentMakerChangeOrderClaim({
    companyId: "company-1",
    projectId: "project-1",
    aliases: [{ sourceKind: "potential_change_order", sourceId: "100" }],
    targetKind: "existing_purchase_order",
    requestedTargetCommitmentId: "801",
  });
  assert.equal(result.blockReason, "This change order is already assigned to PO 800 and cannot be added to a different PO.");
  assert.equal(result.resumeFingerprint, null);
});

test("a failed split import cannot resume by adding the grouped quantity to the same PO", async () => {
  const application = claim({ id: "application-1", requestFingerprint: "source" });
  const prisma = {
    $transaction: callback => callback(prisma),
    commitmentMakerChangeOrderAlias: { findMany: async () => [{ applicationId: application.id, application }] },
  };
  const { inspectCommitmentMakerChangeOrderClaim, claimCommitmentMakerChangeOrder } = loadModule(prisma);
  const params = { companyId: "company", projectId: "project", aliases: [{ sourceKind: "change_order_package", sourceId: "1" }],
    targetKind: "existing_purchase_order", requestedTargetCommitmentId: "800" };
  assert.equal((await inspectCommitmentMakerChangeOrderClaim(params)).resumeFingerprint, "source");
  await assert.rejects(claimCommitmentMakerChangeOrder({ ...params, requestFingerprint: "combined-co:source" }), /changed since the previous attempt/);
});

test("enforces source uniqueness before any Procore mutation", () => {
  const migration = fs.readFileSync(
    "prisma/migrations/20260901160000_add_commitment_maker_change_order_claims/migration.sql",
    "utf8",
  );
  const route = fs.readFileSync("src/app/api/procore/commitments-live/maker/route.ts", "utf8");

  assert.match(migration, /PRIMARY KEY \(company_id, project_id, source_kind, source_id\)/);
  assert.match(migration, /FROM "AuditLog" audit/);
  assert.match(migration, /potential_change_order\.package_id = application\.source_id/);
  assert.ok(route.indexOf("claimCommitmentMakerChangeOrder({") < route.indexOf("addVendorToProject({"));
  assert.ok(route.indexOf("setCommitmentMakerChangeOrderTarget({") < route.indexOf("fetchContractLineItems({"));
  assert.match(route, /const claimedCommitment = liveCommitments\.find/);
  assert.match(route, /!commitmentUsesParadiseVendor\(claimedCommitment, plan\.vendor\.id\)/);
});
