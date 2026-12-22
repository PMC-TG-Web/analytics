// Banquet Bucks: the annual banquet auction and the award voting that feeds it.
// Pure rules shared by the API, the store, the pages and tests.

export const BANQUET_GAMES = [
  { key: 'mvp', label: 'MVP' },
  { key: 'motivating', label: 'Most Motivating' },
  { key: 'organized', label: 'Most Organized' },
  { key: 'safety', label: 'Most Safety Minded' },
  { key: 'humorous', label: 'Most Humorous' },
  { key: 'wordSearch', label: 'Concrete Word Search' },
  { key: 'yardage', label: 'Concrete Yardage' },
  { key: 'concreteUnscramble', label: 'Concrete Unscramble Challenge' },
  { key: 'rebarPieces', label: 'Rebar Pieces Competition' },
] as const;
export type BanquetGame = typeof BANQUET_GAMES[number]['key'];

// Voting categories award the auction game with the same key.
export const VOTING_CATEGORIES = ['motivating', 'organized', 'safety', 'humorous', 'mvp'] as const satisfies readonly BanquetGame[];
export type VotingCategory = typeof VOTING_CATEGORIES[number];

// Bucks paid by rank; tied vote counts share a rank (1, 1, 3, ...).
export const VOTING_PAYOUTS = [125, 100, 75, 50, 25] as const;

export const MAX_BUCKS = 1_000_000;
export const MAX_PARTICIPANTS = 500;
export const MAX_NAME_LENGTH = 120;

export type BanquetParticipant = {
  id: string;
  name: string;
  hireDate: string | null;
  yearsEmployed: number | null;
  bucks: number;
  games: Partial<Record<BanquetGame, { amount: number; source: 'manual' | 'voting' }>>;
  items: { itemNumber: number; price: number; awardedAt?: string; pending?: boolean }[];
  votes: Partial<Record<VotingCategory, number>>;
};

export type BanquetState = {
  year: number;
  years: number[];
  nextAuctionItem: number;
  participants: BanquetParticipant[];
  updatedAt: string | null;
};

export type AuctionWinner = {
  key: string;
  participantId: string;
  name: string;
  bucks: number;
  itemNumber: number;
  price: number;
  awardedAt?: string;
};

// Compare saved awards, not balances: adjustments, refunds and initial loads are not wins.
export function newAuctionWinner(previous: BanquetState | null, next: BanquetState): AuctionWinner | null {
  if (!previous || previous.year !== next.year) return null;
  const awardKey = (person: BanquetParticipant, item: BanquetParticipant['items'][number]) =>
    `${person.id}:${item.itemNumber}:${item.awardedAt ?? ''}`;
  const known = new Set(previous.participants.flatMap(person => person.items.map(item => awardKey(person, item))));
  const additions = next.participants.flatMap(person => person.items
    .filter(item => !known.has(awardKey(person, item)) && !previous.participants.some(prior =>
      prior.id === person.id && prior.items.some(old => old.pending && old.itemNumber === item.itemNumber && old.price === item.price)))
    .map(item => ({ key: awardKey(person, item), participantId: person.id, name: person.name, bucks: person.bucks, ...item })));
  additions.sort((a, b) => (b.awardedAt ?? '').localeCompare(a.awardedAt ?? '') || b.itemNumber - a.itemNumber);
  return additions[0] ?? null;
}

export type ParticipantInput = { name: string; hireDate: string | null; yearsEmployed: number | null; bucks: number };

export type BanquetAction =
  | { type: 'addParticipant'; participant: ParticipantInput }
  | { type: 'importParticipants'; participants: ParticipantInput[] }
  | { type: 'deleteParticipant'; participantId: string }
  | { type: 'adjustBucks'; participantId: string; delta: number }
  | { type: 'awardItem'; participantId: string; itemNumber: number; price: number }
  | { type: 'undoItem'; itemNumber: number }
  | { type: 'skipItem'; itemNumber: number }
  | { type: 'awardGame'; participantId: string; game: BanquetGame; amount: number }
  | { type: 'undoGame'; participantId: string; game: BanquetGame }
  | { type: 'vote'; participantId: string; category: VotingCategory; delta: 1 | -1 }
  | { type: 'resetVotes' }
  | { type: 'transferVotes' }
  | { type: 'resetPointsAndItems'; expectedUpdatedAt: string }
  | { type: 'resetEvent' };

/** Actions a voting-only user may perform; everything else needs the auction page. */
export const VOTING_ACTIONS: readonly BanquetAction['type'][] = ['vote', 'resetVotes'];

export type BanquetChange = { id: string; account: string; expectedUpdatedAt?: string };

export function canQueueBanquetAction(action: BanquetAction) {
  return ['awardItem', 'undoItem', 'skipItem', 'adjustBucks', 'awardGame', 'undoGame', 'vote'].includes(action.type);
}

export function participantNameKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function currentBanquetYear(now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(now));
}

export function parseBanquetYear(value: unknown, now = new Date()): number | null {
  if (value === null || value === undefined || value === '') return currentBanquetYear(now);
  const year = typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null;
}

/** Accepts M/D/YYYY or YYYY-MM-DD and returns YYYY-MM-DD, or null for blanks/invalid dates. */
export function parseHireDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let year: number, month: number, day: number;
  if (match) [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) [month, day, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

export function formatHireDate(isoDate: string | null): string {
  if (!isoDate) return '-';
  const [year, month, day] = isoDate.split('-').map(Number);
  return `${month}/${day}/${year}`;
}

const isWholeNumber = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);
const isGame = (value: unknown): value is BanquetGame => BANQUET_GAMES.some(game => game.key === value);
const isCategory = (value: unknown): value is VotingCategory => VOTING_CATEGORIES.includes(value as VotingCategory);

export function parseParticipantInput(value: unknown): ParticipantInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const name = typeof input.name === 'string' ? input.name.trim().replace(/\s+/g, ' ') : '';
  if (!name || name.length > MAX_NAME_LENGTH) return null;
  if (!isWholeNumber(input.bucks, 0, MAX_BUCKS)) return null;
  const hireDate = input.hireDate === null || input.hireDate === undefined || input.hireDate === '' ? null : parseHireDate(input.hireDate);
  if (input.hireDate && !hireDate) return null;
  const years = input.yearsEmployed;
  if (years !== null && years !== undefined && (typeof years !== 'number' || !Number.isFinite(years) || years < 0 || years > 100)) return null;
  return { name, hireDate, yearsEmployed: typeof years === 'number' ? Math.round(years * 100) / 100 : null, bucks: input.bucks };
}

/** Validates a POST body; returns null when the action is unknown or malformed. */
export function parseBanquetAction(value: unknown): BanquetAction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  switch (input.type) {
    case 'addParticipant': {
      const participant = parseParticipantInput(input.participant);
      return participant ? { type: 'addParticipant', participant } : null;
    }
    case 'importParticipants': {
      if (!Array.isArray(input.participants) || !input.participants.length || input.participants.length > MAX_PARTICIPANTS) return null;
      const participants = input.participants.map(parseParticipantInput);
      if (participants.some(participant => !participant)) return null;
      const keys = new Set(participants.map(participant => participantNameKey(participant!.name)));
      return keys.size === participants.length ? { type: 'importParticipants', participants: participants as ParticipantInput[] } : null;
    }
    case 'deleteParticipant':
      return isId(input.participantId) ? { type: 'deleteParticipant', participantId: input.participantId } : null;
    case 'adjustBucks':
      return isId(input.participantId) && isWholeNumber(input.delta, -MAX_BUCKS, MAX_BUCKS) && input.delta !== 0
        ? { type: 'adjustBucks', participantId: input.participantId, delta: input.delta } : null;
    case 'awardItem':
      return isId(input.participantId) && isWholeNumber(input.itemNumber, 1, 100_000) && isWholeNumber(input.price, 1, MAX_BUCKS)
        ? { type: 'awardItem', participantId: input.participantId, itemNumber: input.itemNumber, price: input.price } : null;
    case 'undoItem':
    case 'skipItem':
      return isWholeNumber(input.itemNumber, 1, 100_000) ? { type: input.type, itemNumber: input.itemNumber } : null;
    case 'awardGame':
      return isId(input.participantId) && isGame(input.game) && isWholeNumber(input.amount, 1, MAX_BUCKS)
        ? { type: 'awardGame', participantId: input.participantId, game: input.game, amount: input.amount } : null;
    case 'undoGame':
      return isId(input.participantId) && isGame(input.game) ? { type: 'undoGame', participantId: input.participantId, game: input.game } : null;
    case 'vote':
      return isId(input.participantId) && isCategory(input.category) && (input.delta === 1 || input.delta === -1)
        ? { type: 'vote', participantId: input.participantId, category: input.category, delta: input.delta } : null;
    case 'resetPointsAndItems':
      return typeof input.expectedUpdatedAt === 'string' && Number.isFinite(Date.parse(input.expectedUpdatedAt))
        ? { type: input.type, expectedUpdatedAt: input.expectedUpdatedAt } : null;
    case 'resetVotes':
    case 'transferVotes':
    case 'resetEvent':
      return { type: input.type };
    default:
      return null;
  }
}

export type VotingResult = { participantId: string; name: string; votes: number; rank: number; bucks: number };

/** Top five ranks per category. Participants with no votes are never ranked. */
export function rankVotingResults(participants: readonly Pick<BanquetParticipant, 'id' | 'name' | 'votes'>[]): Record<VotingCategory, VotingResult[]> {
  const results = {} as Record<VotingCategory, VotingResult[]>;
  for (const category of VOTING_CATEGORIES) {
    const ranked = participants
      .map(participant => ({ participantId: participant.id, name: participant.name, votes: participant.votes[category] || 0 }))
      .filter(entry => entry.votes > 0)
      .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name));
    const list: VotingResult[] = [];
    let rank = 0;
    for (let index = 0; index < ranked.length; index++) {
      if (index === 0 || ranked[index].votes !== ranked[index - 1].votes) rank = index;
      if (rank >= VOTING_PAYOUTS.length) break;
      list.push({ ...ranked[index], rank: rank + 1, bucks: VOTING_PAYOUTS[rank] });
    }
    results[category] = list;
  }
  return results;
}

/** Smallest item number after `from` that has not been awarded. */
export function nextOpenItem(from: number, awarded: Iterable<number>): number {
  const taken = new Set(awarded);
  let next = from + 1;
  while (taken.has(next)) next++;
  return next;
}

export type EmployeeFileResult = { participants: ParticipantInput[]; errors: string[]; bucksColumn?: string };

/** Splits one line on commas or tabs (honoring double quotes); lines with neither split on runs of 2+ spaces. */
function splitEmployeeLine(line: string): string[] {
  const delimiter = line.includes('\t') ? '\t' : line.includes(',') ? ',' : null;
  if (!delimiter) return line.split(/ {2,}/).map(part => part.trim());
  const parts: string[] = [];
  let current = '', quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { current += '"'; index++; } else quoted = !quoted;
    } else if (char === delimiter && !quoted) { parts.push(current.trim()); current = ''; }
    else current += char;
  }
  parts.push(current.trim());
  return parts;
}

/**
 * Parses the employee upload: `Name, Hire Date, Years, Bucks` (with or without a heading row)
 * or simply `Name, Bucks`. Commas, tabs or runs of spaces separate columns.
 */
export function parseEmployeeFile(content: string): EmployeeFileResult {
  return parseEmployeeRows(content.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/).map(splitEmployeeLine));
}

export function parseEmployeeRows(rows: string[][]): EmployeeFileResult {
  const participants: ParticipantInput[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const first = rows.findIndex(row => row.some(cell => cell.trim()));
  const headers = (rows[first] ?? []).map(cell => cell.trim().toLowerCase());
  const nameIndex = headers.findIndex(cell => ['employee name', 'name', 'employee'].includes(cell));
  const hasHeader = nameIndex >= 0;
  const bucksIndex = ['banquet beginning points', 'banquet bucks', 'initial bucks', 'bucks', 'available banquet bucks']
    .map(label => headers.indexOf(label)).find(index => index >= 0);
  if (hasHeader && bucksIndex === undefined) {
    return { participants, errors: ['Include a Banquet Beginning Points or Banquet Bucks column in the employee file.'] };
  }
  const dateIndex = headers.indexOf('hire date');
  const yearsIndex = headers.findIndex(cell => ['years', 'years employed', '# of years'].includes(cell));
  const standardLayout = nameIndex === 0 && dateIndex === 1 && yearsIndex === 2 && bucksIndex === 3;
  rows.forEach((parts, index) => {
    if (!parts.some(cell => cell.trim()) || (hasHeader && index === first)) return;
    const lineNumber = `Line ${index + 1}`;
    if (parts.length < 2) { errors.push(`${lineNumber}: needs at least a name and bucks.`); return; }
    // Original text files can mix Name,Bucks lines with the standard four-column layout.
    const named = hasHeader && !(standardLayout && parts.length === 2);
    const bucksText = (parts[named ? bucksIndex : parts.length - 1] ?? '').trim();
    const bucks = /^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.0+)?$/.test(bucksText) ? Number(bucksText.replace(/[$,]/g, '')) : NaN;
    const dateText = parts[named ? dateIndex : parts.length >= 4 ? 1 : -1];
    const yearsText = parts[named ? yearsIndex : parts.length >= 4 ? 2 : -1];
    const participant = parseParticipantInput({
      name: parts[named ? nameIndex : 0], bucks,
      hireDate: dateText && dateText !== '-' ? dateText : null,
      yearsEmployed: yearsText && yearsText !== '-' ? Number(yearsText) : null,
    });
    if (!participant) { errors.push(`${lineNumber}: check the name, whole-number bucks, hire date and years.`); return; }
    const key = participantNameKey(participant.name);
    if (seen.has(key)) { errors.push(`${lineNumber}: ${participant.name} is listed more than once.`); return; }
    seen.add(key);
    participants.push(participant);
  });
  if (participants.length > MAX_PARTICIPANTS) {
    errors.push(`Only the first ${MAX_PARTICIPANTS} employees can be imported.`);
    participants.length = MAX_PARTICIPANTS;
  }
  return { participants, errors, bucksColumn: hasHeader ? rows[first][bucksIndex] : undefined };
}

export function banquetExportRows(participants: readonly BanquetParticipant[]) {
  return participants.map((participant, index) => ({
    Row: index + 1,
    'Employee Name': participant.name,
    'Hire Date': formatHireDate(participant.hireDate),
    'Years Employed': participant.yearsEmployed === null ? '-' : participant.yearsEmployed.toFixed(2),
    'Banquet Bucks': participant.bucks,
    'Items Won': participant.items.length ? participant.items.map(item => `#${item.itemNumber} (${item.price})`).join(', ') : '-',
    ...Object.fromEntries(BANQUET_GAMES.map(game => [game.label, participant.games[game.key]?.amount ?? ''])),
  }));
}
