export const postAngles = ['Job update', 'Crew spotlight', 'Finished work'] as const;
export const postStatuses = ['Draft', 'Ready', 'Posted'] as const;
export const maxPhotos = 8;
export type FacebookPost = {
  projectId?: string | null;
  id: string; revision: number; day: string; topic: string; angle: typeof postAngles[number];
  notes: string; caption: string; status: typeof postStatuses[number]; photoIds: string[];
};
export type PhotoInfo = { id: string; name: string };
export const validPhotoId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
export const validProcoreId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id);
export function validDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(day)) return false;
  const time = Date.parse(day + 'T12:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}
export function shiftDay(day: string, offset: number) {
  const date = new Date(day + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
export function weekStart(day: string) {
  return shiftDay(day, -((new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7));
}
export function draftCaption(angle: FacebookPost['angle'], topic: string, notes: string) {
  const lead = { 'Job update': 'A look at', 'Crew spotlight': 'In the spotlight this week', 'Finished work': 'A look at the finished work' }[angle];
  const subject = topic.trim().replace(/[.!?]+$/, '');
  if (!subject) return '';
  const opening = angle === 'Job update' ? `${lead} ${subject}.` : `${lead} — ${subject}.`;
  return [opening, notes.trim()].filter(Boolean).join('\n\n');
}
export function parsePost(value: unknown): FacebookPost | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as FacebookPost;
  if (typeof p.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(p.id)
    || !Number.isSafeInteger(p.revision) || p.revision < 0 || !validDay(p.day)
    || (p.projectId != null && !validProcoreId(p.projectId)) || !postAngles.includes(p.angle) || !postStatuses.includes(p.status)
    || typeof p.topic !== 'string' || !p.topic.trim() || p.topic.length > 120
    || typeof p.notes !== 'string' || p.notes.length > 1500 || typeof p.caption !== 'string' || p.caption.length > 5000
    || (p.status !== 'Draft' && !p.caption.trim()) || !Array.isArray(p.photoIds) || p.photoIds.length > maxPhotos
    || !p.photoIds.every(validPhotoId) || new Set(p.photoIds).size !== p.photoIds.length) return null;
  return { id: p.id, revision: p.revision, ...('projectId' in p ? { projectId: p.projectId } : {}), day: p.day, topic: p.topic.trim(), angle: p.angle,
    notes: p.notes.trim(), caption: p.caption.trim(), status: p.status, photoIds: p.photoIds };
}
