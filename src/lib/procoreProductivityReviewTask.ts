import { makeRequest } from '@/lib/procore';
import { notifyMissingProjectManager } from '@/lib/missingProjectManagerNotification';
import { dateKeyInTimeZone } from '@/lib/pmDashboard';
import {
  selectProjectManagerRecipientsForDomain,
  type ProjectRoleLike,
  type ProjectUserLike,
} from '@/lib/timecardNotification';

const TASK_TITLE = 'Field Productivity Review';
const TASK_TAG = '[analytics:auto-productivity-review]';
const TASK_DUE_OFFSET_DAYS = 30;
const PROJECT_MANAGER_EMAIL_DOMAIN = 'pmcdecor.com';

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function asRows(payload: unknown): JsonObject[] {
  if (Array.isArray(payload)) {
    return payload.map(asObject).filter((item): item is JsonObject => Boolean(item));
  }

  const record = asObject(payload);
  if (!record) return [];
  for (const candidate of [record.data, record.task_items, record.items, record.results]) {
    if (Array.isArray(candidate)) {
      return candidate.map(asObject).filter((item): item is JsonObject => Boolean(item));
    }
  }
  return [];
}

function readId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const id = String(value).trim();
  return id || null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function normalizeDate(value: unknown): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? raw.slice(0, 10) : formatDate(parsed);
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function officeReviewDueDate(createdAt: Date): string {
  if (!Number.isFinite(createdAt.getTime())) {
    throw new Error('A valid office review task creation timestamp is required to set its due date.');
  }
  // Procore stores a calendar date. Use PMC's date at creation + 24 elapsed hours.
  return dateKeyInTimeZone(new Date(createdAt.getTime() + 24 * 60 * 60 * 1000));
}

function readTaskAssigneeIds(task: JsonObject): number[] {
  const assignedId = readNumber(task.assigned_id ?? task.assignedId);
  const directIds = Array.isArray(task.assignee_ids)
    ? task.assignee_ids
    : [];
  const assigneeIds = Array.isArray(task.assignees)
    ? task.assignees.map((assignee) => asObject(assignee)?.id)
    : [];
  return [...new Set([assignedId, ...directIds, ...assigneeIds]
    .map(readNumber)
    .filter((id): id is number => id !== null))];
}

async function fetchAll(params: {
  path: string;
  token: string;
  companyId: string;
}) {
  const rows: JsonObject[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const separator = params.path.includes('?') ? '&' : '?';
    const payload = await makeRequest(
      `${params.path}${separator}page=${page}&per_page=100`,
      params.token,
      undefined,
      params.companyId,
      [404]
    );
    const pageRows = asRows(payload);
    rows.push(...pageRows);
    if (pageRows.length < 100) break;
    if (page === 10) throw new Error('Procore pagination limit reached; refusing to create a task from an incomplete list.');
  }
  return rows;
}

export async function resolveProjectManagerAssigneeIds(params: {
  token: string;
  companyId: string;
  projectId: string;
  requireActiveDirectoryUser?: boolean;
}) {
  // The background request lane admits one outbound call at a time.
  const roles = await fetchAll({
    ...params, path: `/rest/v1.0/project_roles?project_id=${encodeURIComponent(params.projectId)}`,
  });
  const users = await fetchAll({
    ...params, path: `/rest/v1.0/projects/${encodeURIComponent(params.projectId)}/users?company_id=${encodeURIComponent(params.companyId)}`,
  });
  const activeIds = params.requireActiveDirectoryUser
    ? new Set(users.filter(user => user.is_active !== false
      && String(user.email_address || user.email || user.login || '').trim().toLowerCase().endsWith(`@${PROJECT_MANAGER_EMAIL_DOMAIN}`))
      .map(user => readId(user.id ?? user.user_id)))
    : null;
  return selectProjectManagerRecipientsForDomain(
    roles as ProjectRoleLike[],
    users as ProjectUserLike[],
    PROJECT_MANAGER_EMAIL_DOMAIN,
  )
    .filter(({ id }) => !activeIds || activeIds.has(id))
    .map(({ id }) => readNumber(id))
    .filter((id): id is number => id !== null);
}

function taskWasNotified(task: JsonObject): boolean {
  return Boolean(String(task.date_notified || task.dateNotified || '').trim());
}

export async function ensureProductivityReviewTaskOnComplete(params: {
  token: string;
  companyId: string;
  projectId: string;
  projectNumber: string | null;
  projectName: string;
  completedAt?: Date;
}) {
  const completedAt = params.completedAt || new Date();
  const dueDate = formatDate(addDays(completedAt, TASK_DUE_OFFSET_DAYS));
  const existingTasks = await fetchAll({
    ...params,
    path: `/rest/v1.0/task_items?project_id=${encodeURIComponent(params.projectId)}`,
  });
  const existingTask = existingTasks.find((task) => (
    String(task.title || '').trim().toLowerCase() === TASK_TITLE.toLowerCase()
    && normalizeDate(task.due_date || task.dueDate) === dueDate
    && String(task.description || '').includes(TASK_TAG)
  ));

  const projectManagerAssigneeIds = await resolveProjectManagerAssigneeIds({
    token: params.token,
    companyId: params.companyId,
    projectId: params.projectId,
  });
  if (!projectManagerAssigneeIds.length) {
    const fallbackEmail = await notifyMissingProjectManager({
      companyId: params.companyId,
      projectId: params.projectId,
      projectNumber: params.projectNumber,
      projectName: params.projectName,
      taskTitle: TASK_TITLE,
      workflowKey: `project-completion-${formatDate(completedAt)}`,
      details: [`Review due: ${dueDate}`],
    });
    return {
      created: false,
      skipped: true,
      skipReason: 'no-pmc-project-manager',
      taskId: null,
      dueDate,
      projectManagerAssigneeIds,
      notified: false,
      sentTaskIds: [],
      fallbackEmail,
    };
  }

  if (existingTask) {
    const taskId = readId(existingTask.id);
    if (!taskId) {
      throw new Error('The existing automated Procore Task Item is missing its ID.');
    }
    const currentAssigneeIds = readTaskAssigneeIds(existingTask);
    const mergedAssigneeIds = [...new Set([...currentAssigneeIds, ...projectManagerAssigneeIds])];
    const patch: JsonObject = {};
    if (mergedAssigneeIds.length !== currentAssigneeIds.length) {
      patch.assigned_id = currentAssigneeIds[0] || projectManagerAssigneeIds[0];
      patch.assignee_ids = mergedAssigneeIds;
    }
    if (taskId && Object.keys(patch).length) {
      await makeRequest(
        `/rest/v1.0/task_items/${encodeURIComponent(taskId)}?project_id=${encodeURIComponent(params.projectId)}`,
        params.token,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task_item: patch }),
        },
        params.companyId
      );
    }
    const alreadyNotified = taskWasNotified(existingTask);
    return {
      created: false,
      taskId,
      dueDate,
      projectManagerAssigneeIds,
      notified: alreadyNotified,
      sentTaskIds: [],
    };
  }

  const projectLabel = [params.projectNumber, params.projectName]
    .filter((value) => Boolean(String(value || '').trim()))
    .join(' - ');
  const description = [
    TASK_TAG,
    'Automatically created when this project moved to Complete.',
    `Project: ${projectLabel || params.projectId}`,
    `Complete date: ${formatDate(completedAt)}`,
    `Review due: ${dueDate}`,
  ].join('\n');

  const createdTask = await makeRequest(
    `/rest/v1.0/task_items?project_id=${encodeURIComponent(params.projectId)}`,
    params.token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task_item: {
          title: TASK_TITLE,
          description,
          due_date: dueDate,
          status: 'initiated',
          assigned_id: projectManagerAssigneeIds[0],
          assignee_ids: projectManagerAssigneeIds,
          distribution_member_ids: [],
        },
      }),
    },
    params.companyId
  );
  const createdTaskObject = asObject(createdTask);
  const createdTaskInner = asObject(createdTaskObject?.task_item);
  const taskId = readId(createdTaskObject?.id) || readId(createdTaskInner?.id);
  if (!taskId) {
    throw new Error('Procore created the Task Item without returning its ID.');
  }
  return {
    created: true,
    taskId,
    dueDate,
    projectManagerAssigneeIds,
    notified: false,
    sentTaskIds: [],
  };
}

/** One office handoff per saved Field Productivity review, never per Procore task event. */
export async function ensureProductivityOfficeReviewTask(params: {
  token: string;
  companyId: string;
  projectId: string;
  reviewId: string;
  completionCount: number;
  projectName: string;
  reviewedByEmail: string;
  now?: Date;
}) {
  const tag = `[analytics:productivity-office-review:${params.reviewId}:${params.completionCount}]`;
  const tasks = await fetchAll({
    ...params,
    path: `/rest/v1.0/task_items?project_id=${encodeURIComponent(params.projectId)}`,
  });
  const existing = tasks.find((task) => String(task.description || '').includes(tag));
  if (existing) {
    const id = readId(existing.id);
    if (!id) throw new Error('The existing office review task is missing its ID.');
    const existingDueDate = normalizeDate(existing.due_date || existing.dueDate);
    if (existingDueDate) return { taskId: id, created: false, dueDate: existingDueDate };
    // A retry must retain the original deadline, even if the first attempt was days ago.
    const dueDate = officeReviewDueDate(new Date(String(existing.created_at || '')));
    await makeRequest(
      `/rest/v1.0/task_items/${encodeURIComponent(id)}?project_id=${encodeURIComponent(params.projectId)}`,
      params.token,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_item: { due_date: dueDate } }),
      },
      params.companyId,
    );
    return { taskId: id, created: false, dueDate };
  }
  const users = await fetchAll({
    ...params,
    path: `/rest/v1.0/projects/${encodeURIComponent(params.projectId)}/users?company_id=${encodeURIComponent(params.companyId)}`,
  });
  const assigneeIds = ['todd@pmcdecor.com', 'david@pmcdecor.com'].map((email) => {
    // The project directory returns email_address; older responses use email/login.
    const matches = users.filter((user) => user.is_active !== false
      && String(user.email_address || user.email || user.login || '').trim().toLowerCase() === email);
    const id = matches.length === 1 ? readNumber(matches[0].id) : null;
    if (!id || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`${email} must resolve to one active Procore project user before creating the office review task.`);
    }
    return id;
  });
  const dueDate = officeReviewDueDate(params.now ?? new Date());
  const result = asObject(await makeRequest(
    `/rest/v1.0/task_items?project_id=${encodeURIComponent(params.projectId)}`,
    params.token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_item: {
        title: 'Field Productivity Office Review',
        description: [tag, `Project: ${params.projectName}`,
          `Field Productivity review completed by: ${params.reviewedByEmail}`,
          'Todd and David: review the completed field productivity information.',
          `Open Job closeout in Analytics: https://analyticspmc.netlify.app/accounting/job-closeout?project=${encodeURIComponent(params.projectId)}`].join('\n'),
        due_date: dueDate,
        status: 'initiated',
        assigned_id: assigneeIds[0],
        assignee_ids: assigneeIds,
        distribution_member_ids: [],
      } }),
    },
    params.companyId,
  ));
  const taskId = readId(result?.id) || readId(asObject(result?.task_item)?.id);
  if (!taskId) throw new Error('Procore created the office review task without returning its ID.');
  return { taskId, created: true, dueDate };
}
