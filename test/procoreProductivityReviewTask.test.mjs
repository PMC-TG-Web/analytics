import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";
import { dateKeyInTimeZone } from '../src/lib/pmDashboard.ts';

function loadModule(makeRequest, notifyMissingProjectManager = async () => ({
  recipient: "todd@pmcdecor.com",
  messageId: "email-1",
})) {
  const source = fs.readFileSync("src/lib/procoreProductivityReviewTask.ts", "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const require = (id) => {
    if (id === "@/lib/procore") return { makeRequest };
    if (id === "@/lib/pmDashboard") return { dateKeyInTimeZone };
    if (id === "@/lib/missingProjectManagerNotification") {
      return { notifyMissingProjectManager };
    }
    if (id === "@/lib/timecardNotification") {
      return {
        selectProjectManagerRecipientsForDomain: (roles, users, domain) => {
          assert.equal(domain, "pmcdecor.com");
          const managerIds = new Set(
            roles
              .filter((role) => role.role === "Project Manager" && role.is_active !== false)
              .map((role) => String(role.user_id)),
          );
          return users
            .filter((user) => managerIds.has(String(user.id)))
            .filter((user) => String(user.login).toLowerCase().endsWith(`@${domain}`))
            .map((user) => ({ id: String(user.id), name: user.name, email: user.login }));
        },
      };
    }
    throw new Error(`Unexpected import: ${id}`);
  };
  vm.runInNewContext(
    `(function(require, module, exports) { ${output} })(require, module, module.exports);`,
    { require, module, URLSearchParams },
  );
  return module.exports;
}

test("pricing tasks resolve active PMC project managers using the current project directory", async () => {
  const { resolveProjectManagerAssigneeIds } = loadModule(async path => path.includes('/project_roles?')
    ? [1, 2, 3, 4].map(user_id => ({ role: 'Project Manager', user_id }))
    : [
      { id: 1, login: 'manager@pmcdecor.com', is_active: true },
      { id: 2, login: 'inactive@pmcdecor.com', is_active: false },
      { id: 3, login: 'outside@example.com' },
      { id: 4, login: 'old@pmcdecor.com', email_address: 'now@example.com' },
      { id: 5, login: 'unassigned@pmcdecor.com' },
    ]);
  const ids = await resolveProjectManagerAssigneeIds({ token: 'token', companyId: '1', projectId: '2', requireActiveDirectoryUser: true });
  assert.deepEqual(Array.from(ids), [1]);
});

test("creates the productivity review task with PMC-only assignees and no broad email dispatch", async () => {
  let createdPayload;
  let sendCalls = 0;
  const makeRequest = async (path, _token, options) => {
    if (path.startsWith("/rest/v1.0/task_items/send_unsent?")) {
      sendCalls += 1;
      return [{ id: 456 }];
    }
    if (options?.method === "POST") {
      createdPayload = JSON.parse(options.body).task_item;
      return { id: 456 };
    }
    if (path.startsWith("/rest/v1.0/task_items?")) return [];
    if (path.includes("/distribution_groups?")) {
      return [{ name: "Project Review", users: [{ id: 900 }] }];
    }
    if (path.startsWith("/rest/v1.0/project_roles?")) {
      return [
        { role: "Project Manager", user_id: 123, is_active: true },
        { role: "Project Manager", user_id: 124, is_active: true },
      ];
    }
    if (path.includes("/users?")) {
      return [
        { id: 123, name: "Internal PM", login: "pm@pmcdecor.com" },
        { id: 124, name: "External PM", login: "pm@example.com" },
      ];
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { ensureProductivityReviewTaskOnComplete } = loadModule(makeRequest);

  const result = await ensureProductivityReviewTaskOnComplete({
    token: "token",
    companyId: "company",
    projectId: "project",
    projectNumber: "2601",
    projectName: "Test Project",
    completedAt: new Date("2026-08-01T12:00:00.000Z"),
  });

  assert.equal(result.created, true);
  assert.equal(createdPayload.assigned_id, 123);
  assert.deepEqual(createdPayload.assignee_ids, [123]);
  assert.deepEqual(createdPayload.distribution_member_ids, []);
  assert.equal(sendCalls, 0);
  assert.equal(result.notified, false);
  assert.deepEqual(Array.from(result.sentTaskIds), []);
});

test("adds the internal project manager without removing existing task recipients", async () => {
  let patchedPayload;
  let sendCalls = 0;
  const makeRequest = async (path, _token, options) => {
    if (path.startsWith("/rest/v1.0/task_items/send_unsent?")) {
      sendCalls += 1;
      return [{ id: 456 }];
    }
    if (options?.method === "PATCH") {
      patchedPayload = JSON.parse(options.body).task_item;
      return { id: 456 };
    }
    if (path.startsWith("/rest/v1.0/task_items?")) {
      return [{
        id: 456,
        title: "Field Productivity Review",
        due_date: "2026-08-31",
        description: "[analytics:auto-productivity-review]",
        assigned_id: 777,
        assignee_ids: [777],
        distribution_member_ids: [900],
      }];
    }
    if (path.includes("/distribution_groups?")) {
      return [{ name: "Project Review", users: [{ id: 900 }] }];
    }
    if (path.startsWith("/rest/v1.0/project_roles?")) {
      return [{ role: "Project Manager", user_id: 123, is_active: true }];
    }
    if (path.includes("/users?")) {
      return [{ id: 123, name: "Internal PM", login: "pm@pmcdecor.com" }];
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { ensureProductivityReviewTaskOnComplete } = loadModule(makeRequest);

  const result = await ensureProductivityReviewTaskOnComplete({
    token: "token",
    companyId: "company",
    projectId: "project",
    projectNumber: "2601",
    projectName: "Test Project",
    completedAt: new Date("2026-08-01T12:00:00.000Z"),
  });

  assert.equal(result.created, false);
  assert.equal(patchedPayload.assigned_id, 777);
  assert.deepEqual(patchedPayload.assignee_ids, [777, 123]);
  assert.equal(patchedPayload.distribution_member_ids, undefined);
  assert.equal(sendCalls, 0);
  assert.equal(result.notified, false);
});

test("does not alter recipients or resend an automated task that Procore already notified", async () => {
  let sendCalls = 0;
  const makeRequest = async (path, _token, options) => {
    if (path.startsWith("/rest/v1.0/task_items/send_unsent?")) {
      sendCalls += 1;
      return [{ id: 456 }];
    }
    if (options?.method === "PATCH") throw new Error("Existing recipients should not be changed");
    if (path.startsWith("/rest/v1.0/task_items?")) {
      return [{
        id: 456,
        title: "Field Productivity Review",
        due_date: "2026-08-31",
        description: "[analytics:auto-productivity-review]",
        assigned_id: 123,
        assignee_ids: [123],
        distribution_member_ids: [900],
        date_notified: "2026-08-01T13:00:00Z",
      }];
    }
    if (path.includes("/distribution_groups?")) {
      return [{ name: "Project Review", users: [{ id: 900 }] }];
    }
    if (path.startsWith("/rest/v1.0/project_roles?")) {
      return [{ role: "Project Manager", user_id: 123, is_active: true }];
    }
    if (path.includes("/users?")) {
      return [{ id: 123, name: "Internal PM", login: "pm@pmcdecor.com" }];
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { ensureProductivityReviewTaskOnComplete } = loadModule(makeRequest);

  const result = await ensureProductivityReviewTaskOnComplete({
    token: "token",
    companyId: "company",
    projectId: "project",
    projectNumber: "2601",
    projectName: "Test Project",
    completedAt: new Date("2026-08-01T12:00:00.000Z"),
  });

  assert.equal(result.created, false);
  assert.equal(result.notified, true);
  assert.equal(sendCalls, 0);
});

test("emails Todd and skips task creation when no internal project manager exists", async () => {
  const alerts = [];
  let taskCreateCalls = 0;
  const makeRequest = async (path, _token, options) => {
    if (options?.method === "POST") taskCreateCalls += 1;
    if (path.startsWith("/rest/v1.0/task_items?")) return [];
    if (path.startsWith("/rest/v1.0/project_roles?")) {
      return [{ role: "Project Manager", user_id: 777, is_active: true }];
    }
    if (path.includes("/users?")) {
      return [{ id: 777, name: "External PM", login: "pm@example.com" }];
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const { ensureProductivityReviewTaskOnComplete } = loadModule(makeRequest, async (params) => {
    alerts.push(params);
    return { recipient: "todd@pmcdecor.com", messageId: "email-1" };
  });

  const result = await ensureProductivityReviewTaskOnComplete({
    token: "token",
    companyId: "company",
    projectId: "project",
    projectNumber: "2601",
    projectName: "Test Project",
    completedAt: new Date("2026-08-01T12:00:00.000Z"),
  });

  assert.equal(taskCreateCalls, 0);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].taskTitle, "Field Productivity Review");
  assert.equal(result.skipped, true);
  assert.equal(result.taskId, null);
  assert.equal(result.fallbackEmail.recipient, "todd@pmcdecor.com");
});

const officeParams = {
  token: 'token', companyId: 'company', projectId: 'project',
  reviewId: 'review-1', completionCount: 1, projectName: 'Test Project',
  reviewedByEmail: 'pm@pmcdecor.com',
  now: new Date('2026-10-27T17:40:20Z'),
};

test('office handoff creates one task assigned to Todd and David due 24 hours after creation', async () => {
  let created;
  const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options) => {
    if (options?.method === 'POST') {
      created = JSON.parse(options.body).task_item;
      return { id: 99 };
    }
    if (path.includes('/users?')) return [
      { id: 1, email: 'todd@pmcdecor.com' },
      { id: 2, login: 'DAVID@pmcdecor.com' },
      { id: 3, email: 'pm@pmcdecor.com' },
    ];
    return [];
  });
  assert.equal((await ensureProductivityOfficeReviewTask(officeParams)).taskId, '99');
  assert.deepEqual(created.assignee_ids, [1, 2]);
  assert.equal(created.title, 'Field Productivity Office Review');
  assert.equal(created.due_date, '2026-10-28');
  assert.match(created.description, /office-review:review-1:1/);
});

test('office handoff retry finds its tag on later pages without another mutation', async () => {
  let calls = 0;
  const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options) => {
    assert.equal(options, undefined);
    calls++;
    return path.includes('page=1&')
      ? Array.from({ length: 100 }, (_, id) => ({ id, description: 'unrelated' }))
      : [{ id: 99, description: '[analytics:productivity-office-review:review-1:1]', due_date: '2026-11-05' }];
  });
  const result = await ensureProductivityOfficeReviewTask(officeParams);
  assert.equal(result.created, false);
  assert.equal(result.taskId, '99');
  assert.equal(result.dueDate, '2026-11-05', 'Preserve an existing deadline on retry');
  assert.equal(calls, 2);
});

test('office handoff resolves both fixed recipients from paginated Procore email_address fields', async () => {
  const mutations = [];
  const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options, companyId) => {
    assert.equal(companyId, officeParams.companyId);
    if (options?.method) {
      assert.equal(options.method, 'POST');
      mutations.push(JSON.parse(options.body).task_item);
      return { id: 99 };
    }
    if (!path.includes('/users?')) return [];
    return path.includes('page=1&')
      ? Array.from({ length: 100 }, (_, i) => ({ id: i + 10, email_address: `other${i}@example.com` }))
      : [
        { id: 1, email_address: ' TODD@pmcdecor.com ', is_active: true },
        { id: 2, email_address: 'david@pmcdecor.com', is_active: true },
        { id: 3, email_address: 'pm@pmcdecor.com', is_active: true },
      ];
  });
  await ensureProductivityOfficeReviewTask(officeParams);
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].assigned_id, 1);
  assert.deepEqual(mutations[0].assignee_ids, [1, 2]);
  assert.deepEqual(mutations[0].distribution_member_ids, []);
  assert.equal(mutations[0].due_date, '2026-10-28');
});

test('an undated office task retry sets only its original creation +24-hour deadline', async () => {
  const mutations = [];
  const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options, companyId) => {
    assert.equal(companyId, officeParams.companyId);
    if (options) {
      assert.equal(options.method, 'PATCH');
      assert.equal(path, '/rest/v1.0/task_items/99?project_id=project');
      mutations.push(JSON.parse(options.body));
      return { id: 99 };
    }
    assert.ok(path.startsWith('/rest/v1.0/task_items?'));
    return [{ id: 99, description: '[analytics:productivity-office-review:review-1:1]',
      created_at: '2026-10-27T17:40:20Z', due_date: null }];
  });
  const result = await ensureProductivityOfficeReviewTask({ ...officeParams, now: new Date('2026-11-06T15:00:00Z') });
  assert.equal(result.created, false);
  assert.equal(result.dueDate, '2026-10-28');
  assert.deepEqual(mutations, [{ task_item: { due_date: '2026-10-28' } }]);
});

for (const createdAt of [undefined, 'invalid']) {
  test(`an undated office task with ${createdAt} creation time fails without moving its deadline`, async () => {
    const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options) => {
      assert.equal(options, undefined);
      return [{ id: 99, description: '[analytics:productivity-office-review:review-1:1]', created_at: createdAt }];
    });
    await assert.rejects(ensureProductivityOfficeReviewTask(officeParams), /creation timestamp/);
  });
}

for (const [createdAt, expected] of [
  ['2026-10-28T02:30:00Z', '2026-10-28'], // Still October 27 in PMC's time zone.
  ['2026-03-08T04:30:00Z', '2026-03-09'], // +24 elapsed hours crosses the spring clock change.
  ['2026-11-01T04:30:00Z', '2026-11-01'], // +24 elapsed hours across the fall clock change.
  ['2026-12-31T17:00:00Z', '2027-01-01'],
]) {
  test(`office due date uses PMC's date at ${createdAt} +24 hours`, async () => {
    let dueDate;
    const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options) => {
      if (options?.method === 'POST') {
        dueDate = JSON.parse(options.body).task_item.due_date;
        return { id: 99 };
      }
      return path.includes('/users?') ? [
        { id: 1, email_address: 'todd@pmcdecor.com' },
        { id: 2, email_address: 'david@pmcdecor.com' },
      ] : [];
    });
    await ensureProductivityOfficeReviewTask({ ...officeParams, now: new Date(createdAt) });
    assert.equal(dueDate, expected);
  });
}

for (const [label, candidates] of [
  ['missing', []],
  ['inactive', [{ id: 2, email_address: 'david@pmcdecor.com', is_active: false }]],
  ['ambiguous', [
    { id: 2, email_address: 'david@pmcdecor.com', is_active: true },
    { id: 3, email_address: 'DAVID@pmcdecor.com', is_active: true },
  ]],
  ['invalid ID', [{ id: 'invalid', email_address: 'david@pmcdecor.com', is_active: true }]],
  ['conflicting legacy email', [{ id: 2, email_address: 'other@pmcdecor.com', email: 'david@pmcdecor.com', is_active: true }]],
]) {
  test(`office handoff does not create a partial task when email_address recipient is ${label}`, async () => {
    const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options) => {
      assert.equal(options?.method, undefined, 'No task mutation is allowed');
      return path.includes('/users?') ? [
        { id: 1, email_address: 'todd@pmcdecor.com', is_active: true },
        ...candidates,
      ] : [];
    });
    await assert.rejects(ensureProductivityOfficeReviewTask(officeParams), /david@pmcdecor.com/);
  });
}

test('office handoff fails without both exact active assignees and never creates a partial task', async () => {
  const { ensureProductivityOfficeReviewTask } = loadModule(async (path, token, options) => {
    assert.notEqual(options?.method, 'POST');
    return path.includes('/users?') ? [
      { id: 1, email: 'todd@pmcdecor.com' },
      { id: 2, email: 'david@pmcdecor.com', is_active: false },
      { id: 3, email: 'david@example.com' },
    ] : [];
  });
  await assert.rejects(ensureProductivityOfficeReviewTask(officeParams), /david@pmcdecor.com/);
});
