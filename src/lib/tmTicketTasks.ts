import { dateKeyAfter, dateKeyInTimeZone, DEFAULT_PROCORE_WEB_ORIGIN } from './pmDashboard.ts';

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

function id(value: unknown): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '';
  return /^[1-9]\d*$/.test(String(value ?? '')) ? String(value) : '';
}

export function procoreRows(payload: unknown, key: string): RecordValue[] {
  const outer = record(payload);
  const rows = Array.isArray(payload) ? payload : outer?.[key] ?? outer?.data;
  if (!Array.isArray(rows) || !rows.every(row => record(row))) throw new Error('Invalid Procore list response.');
  return rows;
}

export function ticketDueDate(verifiedAt: Date, holidays: Set<string>) {
  let day = dateKeyInTimeZone(verifiedAt);
  do {
    day = dateKeyAfter(day);
    const weekday = new Date(day + 'T12:00:00Z').getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !holidays.has(day)) return day;
  } while (true);
}

export type TicketScope = { companyId: string; projectId: string };
export type PricingTicket = TicketScope & { ticketId: string; ticketNumber: string; dueDate: string };

export function signedTicketPage(payload: unknown, scope: TicketScope, activatedAt: Date, holidays: Set<string>) {
  const rows = procoreRows(payload, 'time_and_material_entries');
  let awaitingSignature = false;
  let missingSignatureDate = 0;
  const tickets = rows.flatMap(row => {
    if (row.deleted_at) return [];
    if (id(row.company_id) !== scope.companyId || id(row.project_id) !== scope.projectId || !id(row.id)) {
      throw new Error('T&M ticket source identity mismatch.');
    }
    const status = String(row.status ?? '').toLowerCase();
    if (status !== 'field_verified' && status !== 'closed') {
      if (row.open !== false) awaitingSignature = true;
      return [];
    }
    const signature = record(row.customer_signature);
    const verifiedAt = new Date(String(signature?.created_at ?? ''));
    if (!id(signature?.id) || !Number.isFinite(verifiedAt.getTime())) {
      if (signature || status === 'field_verified') missingSignatureDate++;
      return [];
    }
    return [{ ...scope, ticketId: id(row.id), ticketNumber: String(row.number ?? row.id), verifiedAt,
      dueDate: ticketDueDate(verifiedAt, holidays), status: verifiedAt >= activatedAt ? 'pending' : 'historical' }];
  });
  return { tickets, count: rows.length, awaitingSignature, missingSignatureDate };
}

type TaskRequest = (path: string, options?: RequestInit) => Promise<unknown>;

/** On a lost POST acknowledgment, recover the task by its durable source tag before retrying. */
export async function ensureTicketPricingTask(ticket: PricingTicket, request: TaskRequest, resolvePMs: () => Promise<number[]>) {
  const { companyId, projectId, ticketId, ticketNumber, dueDate } = ticket;
  const path = '/rest/v1.0/task_items?project_id=' + encodeURIComponent(projectId);
  const tag = `[analytics:tm-pricing:${companyId}:${projectId}:${ticketId}]`;
  for (let page = 1; ; page++) {
    const rows = procoreRows(await request(`${path}&page=${page}&per_page=100`), 'task_items');
    const existing = rows.find(row => String(row.description ?? '').includes(tag));
    if (existing) {
      if (!id(existing.id)) throw new Error('Matched pricing task has no ID.');
      return id(existing.id);
    }
    if (rows.length < 100) break;
  }
  const assigneeIds = (await resolvePMs()).filter(pm => Number.isSafeInteger(pm) && pm > 0);
  if (!assigneeIds.length) throw new Error('No active PMC project manager.');
  const link = `${DEFAULT_PROCORE_WEB_ORIGIN}/webclients/host/companies/${companyId}/projects/${projectId}/tools/timeandmaterials/${ticketId}/show`;
  const created = record(await request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_item: {
      title: `Price T&M ticket #${ticketNumber} and prepare a change event`,
      description: [`Price the work on signed T&M ticket #${ticketNumber} and prepare its change event.`, link, tag].join('\n\n'),
      assigned_id: assigneeIds[0], assignee_ids: assigneeIds, due_date: dueDate,
      status: 'initiated', private: true, distribution_member_ids: [],
    } }),
  }));
  const taskId = id(created?.id) || id(record(created?.task_item)?.id);
  if (!taskId) throw new Error('Pricing task creation returned no task ID.');
  return taskId;
}
