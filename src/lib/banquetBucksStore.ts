import { Prisma, type PrismaClient } from '@prisma/client';
import {
  BANQUET_GAMES, VOTING_CATEGORIES, nextOpenItem, participantNameKey, rankVotingResults,
  type BanquetAction, type BanquetChange, type BanquetGame, type BanquetParticipant, type BanquetState, type ParticipantInput, type VotingCategory,
} from './banquetBucks.ts';

/** A rejected action; `status` is the HTTP status the route returns with the message. */
export class BanquetActionError extends Error {
  readonly status: 404 | 409;
  constructor(message: string, status: 404 | 409 = 409) { super(message); this.status = status; }
}

type Db = Pick<PrismaClient, '$transaction' | 'banquetBucksEvent' | 'banquetBucksParticipant'>;
type Tx = Prisma.TransactionClient;

const GAME_KEYS = new Set<string>(BANQUET_GAMES.map(game => game.key));
const CATEGORY_KEYS = new Set<string>(VOTING_CATEGORIES);
const toDate = (isoDate: string | null) => isoDate ? new Date(`${isoDate}T00:00:00.000Z`) : null;

export async function loadBanquetState(db: Pick<Db, 'banquetBucksEvent' | 'banquetBucksParticipant'>, year: number): Promise<BanquetState> {
  const [event, events, rows] = await Promise.all([
    db.banquetBucksEvent.findUnique({ where: { year } }),
    db.banquetBucksEvent.findMany({ select: { year: true }, orderBy: { year: 'desc' } }),
    db.banquetBucksParticipant.findMany({
      where: { year },
      orderBy: [{ nameKey: 'asc' }],
      include: { gameAwards: true, auctionAwards: { orderBy: { itemNumber: 'asc' } }, votes: true },
    }),
  ]);
  const participants: BanquetParticipant[] = rows.map(row => ({
    id: row.id,
    name: row.name,
    hireDate: row.hireDate ? row.hireDate.toISOString().slice(0, 10) : null,
    yearsEmployed: row.yearsEmployed,
    bucks: row.bucks,
    games: Object.fromEntries(row.gameAwards.filter(award => GAME_KEYS.has(award.game))
      .map(award => [award.game, { amount: award.amount, source: award.source === 'voting' ? 'voting' : 'manual' }])),
    items: row.auctionAwards.map(award => ({ itemNumber: award.itemNumber, price: award.price, awardedAt: award.awardedAt.toISOString() })),
    votes: Object.fromEntries(row.votes.filter(vote => CATEGORY_KEYS.has(vote.category) && vote.count > 0)
      .map(vote => [vote.category, vote.count])),
  }));
  const years = new Set(events.map(entry => entry.year));
  years.add(year);
  return {
    year,
    years: [...years].sort((a, b) => b - a),
    nextAuctionItem: event?.nextAuctionItem ?? 1,
    participants,
    updatedAt: event?.updatedAt.toISOString() ?? null,
  };
}

async function lockEvent(tx: Tx, year: number, actor: string) {
  await tx.banquetBucksEvent.upsert({ where: { year }, create: { year, updatedBy: actor }, update: {} });
  // Serialize changes to one year's banquet so balance checks and item numbers stay consistent.
  const [event] = await tx.$queryRaw<{ next_auction_item: number; updated_at: Date }[]>`
    SELECT next_auction_item, updated_at FROM banquet_bucks_events WHERE year = ${year} FOR UPDATE`;
  return event;
}

async function participantFor(tx: Tx, year: number, participantId: string) {
  const participant = await tx.banquetBucksParticipant.findFirst({ where: { id: participantId, year } });
  if (!participant) throw new BanquetActionError('That participant is no longer on the list. Refresh and try again.', 404);
  return participant;
}

const participantData = (year: number, actor: string, input: ParticipantInput) => ({
  year, name: input.name, nameKey: participantNameKey(input.name), hireDate: toDate(input.hireDate),
  yearsEmployed: input.yearsEmployed, startingBucks: input.bucks, bucks: input.bucks, createdBy: actor,
});

async function advancePast(tx: Tx, year: number, itemNumber: number) {
  const awarded = await tx.banquetBucksAuctionAward.findMany({ where: { year, itemNumber: { gt: itemNumber } }, select: { itemNumber: true } });
  return nextOpenItem(itemNumber, awarded.map(award => award.itemNumber));
}

async function setGameAward(tx: Tx, participantId: string, game: BanquetGame, amount: number | null, source: 'manual' | 'voting', actor: string) {
  const existing = await tx.banquetBucksGameAward.findUnique({ where: { participantId_game: { participantId, game } } });
  const delta = (amount ?? 0) - (existing?.amount ?? 0);
  if (amount === null) {
    if (existing) await tx.banquetBucksGameAward.delete({ where: { participantId_game: { participantId, game } } });
  } else {
    await tx.banquetBucksGameAward.upsert({
      where: { participantId_game: { participantId, game } },
      create: { participantId, game, amount, source, awardedBy: actor },
      update: { amount, source, awardedBy: actor, awardedAt: new Date() },
    });
  }
  if (delta) await tx.banquetBucksParticipant.update({ where: { id: participantId }, data: { bucks: { increment: delta } } });
}

async function applyInTransaction(tx: Tx, year: number, action: BanquetAction, actor: string, nextItem: number): Promise<string> {
  switch (action.type) {
    case 'addParticipant': {
      const duplicate = await tx.banquetBucksParticipant.findUnique({ where: { year_nameKey: { year, nameKey: participantNameKey(action.participant.name) } } });
      if (duplicate) throw new BanquetActionError(`${duplicate.name} is already on the list.`);
      await tx.banquetBucksParticipant.create({ data: participantData(year, actor, action.participant) });
      return `Added ${action.participant.name}.`;
    }
    case 'importParticipants': {
      await tx.banquetBucksParticipant.deleteMany({ where: { year } });
      await tx.banquetBucksParticipant.createMany({ data: action.participants.map(participant => participantData(year, actor, participant)) });
      await tx.banquetBucksEvent.update({ where: { year }, data: { nextAuctionItem: 1 } });
      return `Loaded ${action.participants.length} employees. Awards, auction items and votes were cleared.`;
    }
    case 'deleteParticipant': {
      const participant = await participantFor(tx, year, action.participantId);
      await tx.banquetBucksParticipant.delete({ where: { id: participant.id } });
      return `Removed ${participant.name}.`;
    }
    case 'adjustBucks': {
      const participant = await participantFor(tx, year, action.participantId);
      const bucks = Math.max(0, participant.bucks + action.delta);
      await tx.banquetBucksParticipant.update({ where: { id: participant.id }, data: { bucks } });
      return `${participant.name} now has ${bucks} bucks.`;
    }
    case 'awardItem': {
      const participant = await participantFor(tx, year, action.participantId);
      const sold = await tx.banquetBucksAuctionAward.findUnique({ where: { year_itemNumber: { year, itemNumber: action.itemNumber } }, include: { participant: true } });
      if (sold) throw new BanquetActionError(`Item #${action.itemNumber} was already awarded to ${sold.participant.name}.`);
      if (participant.bucks < action.price) {
        throw new BanquetActionError(`${participant.name} has ${participant.bucks} bucks, not enough for a price of ${action.price}.`);
      }
      await tx.banquetBucksParticipant.update({ where: { id: participant.id }, data: { bucks: { decrement: action.price } } });
      await tx.banquetBucksAuctionAward.create({ data: { year, itemNumber: action.itemNumber, participantId: participant.id, price: action.price, awardedBy: actor } });
      if (action.itemNumber === nextItem) {
        await tx.banquetBucksEvent.update({ where: { year }, data: { nextAuctionItem: await advancePast(tx, year, nextItem) } });
      }
      return `Item #${action.itemNumber} awarded to ${participant.name} for ${action.price} bucks.`;
    }
    case 'undoItem': {
      const sold = await tx.banquetBucksAuctionAward.findUnique({ where: { year_itemNumber: { year, itemNumber: action.itemNumber } }, include: { participant: true } });
      if (!sold) throw new BanquetActionError(`Item #${action.itemNumber} is not awarded.`, 404);
      await tx.banquetBucksAuctionAward.delete({ where: { year_itemNumber: { year, itemNumber: action.itemNumber } } });
      await tx.banquetBucksParticipant.update({ where: { id: sold.participantId }, data: { bucks: { increment: sold.price } } });
      await tx.banquetBucksEvent.update({ where: { year }, data: { nextAuctionItem: action.itemNumber } });
      return `${sold.participant.name} was refunded ${sold.price} bucks. Item #${action.itemNumber} is up again.`;
    }
    case 'skipItem': {
      if (action.itemNumber !== nextItem) throw new BanquetActionError(`Item #${action.itemNumber} is no longer the current item. Refresh and try again.`);
      const next = await advancePast(tx, year, nextItem);
      await tx.banquetBucksEvent.update({ where: { year }, data: { nextAuctionItem: next } });
      return `Skipped item #${action.itemNumber}. Item #${next} is up next.`;
    }
    case 'awardGame': {
      const participant = await participantFor(tx, year, action.participantId);
      const existing = await tx.banquetBucksGameAward.findUnique({ where: { participantId_game: { participantId: participant.id, game: action.game } } });
      if (existing) throw new BanquetActionError(`${participant.name} has already won this game.`);
      await setGameAward(tx, participant.id, action.game, action.amount, 'manual', actor);
      return `${participant.name} won ${action.amount} bucks.`;
    }
    case 'undoGame': {
      const participant = await participantFor(tx, year, action.participantId);
      const existing = await tx.banquetBucksGameAward.findUnique({ where: { participantId_game: { participantId: participant.id, game: action.game } } });
      if (!existing) throw new BanquetActionError(`${participant.name} has not won this game.`, 404);
      await setGameAward(tx, participant.id, action.game, null, 'manual', actor);
      return `Removed ${participant.name}'s win and ${existing.amount} bucks.`;
    }
    case 'vote': {
      const participant = await participantFor(tx, year, action.participantId);
      await tx.$executeRaw`
        INSERT INTO banquet_bucks_votes (participant_id, category, count)
        VALUES (${participant.id}, ${action.category}, ${Math.max(0, action.delta)})
        ON CONFLICT (participant_id, category)
        DO UPDATE SET count = GREATEST(banquet_bucks_votes.count + ${action.delta}, 0)`;
      return 'Vote saved.';
    }
    case 'resetVotes': {
      await tx.banquetBucksVote.deleteMany({ where: { participant: { year } } });
      return 'All votes were cleared.';
    }
    case 'transferVotes': {
      const state = await loadBanquetState(tx, year);
      const results = rankVotingResults(state.participants);
      let awarded = 0;
      for (const category of VOTING_CATEGORIES as readonly VotingCategory[]) {
        // A category nobody voted in keeps whatever was awarded manually.
        if (!results[category].length) continue;
        const payout = new Map(results[category].map(result => [result.participantId, result.bucks]));
        for (const participant of state.participants) {
          const amount = payout.get(participant.id) ?? null;
          if (amount !== null) awarded++;
          if ((participant.games[category]?.amount ?? null) !== amount) await setGameAward(tx, participant.id, category, amount, 'voting', actor);
        }
      }
      return awarded ? `Voting results applied: ${awarded} awards.` : 'No votes have been recorded yet.';
    }
    case 'resetPointsAndItems': {
      // Restore each employee from their own starting balance without replacing IDs or votes.
      await tx.$executeRaw`
        UPDATE banquet_bucks_participants SET bucks = starting_bucks, updated_at = NOW()
        WHERE year = ${year}`;
      await tx.banquetBucksGameAward.deleteMany({ where: { participant: { year } } });
      await tx.banquetBucksAuctionAward.deleteMany({ where: { year } });
      await tx.banquetBucksEvent.update({ where: { year }, data: { nextAuctionItem: 1 } });
      return `Restored ${year} starting points and cleared awards and sales. Employees and votes kept. Item #1 is up next.`;
    }
    case 'resetEvent': {
      await tx.banquetBucksParticipant.deleteMany({ where: { year } });
      await tx.banquetBucksEvent.update({ where: { year }, data: { nextAuctionItem: 1 } });
      return `All ${year} Banquet Bucks data was cleared.`;
    }
  }
}

export async function applyBanquetAction(db: Db, year: number, action: BanquetAction, actor: string, change?: BanquetChange) {
  try {
    return await db.$transaction(async tx => {
      const event = await lockEvent(tx, year, actor);
      if (action.type === 'resetPointsAndItems' && action.expectedUpdatedAt !== event.updated_at.toISOString()) {
        throw new BanquetActionError('The banquet changed. Refresh and review the points before resetting.');
      }
      const updatedAt = new Date(Math.max(Date.now(), event.updated_at.getTime() + 1));
      if (change) {
        // Reserve a unique receipt inside the year lock. A failed action rolls back its receipt too.
        const payload = JSON.stringify(action);
        const inserted = await tx.$executeRaw`
          INSERT INTO banquet_bucks_receipts (year, change_id, actor, action, applied_at)
          VALUES (${year}, ${change.id}::uuid, ${actor}, ${payload}, ${updatedAt})
          ON CONFLICT (year, change_id) DO NOTHING`;
        if (!inserted) {
          const [prior] = await tx.$queryRaw<{ actor: string; action: string; applied_at: Date }[]>`
            SELECT actor, action, applied_at FROM banquet_bucks_receipts
            WHERE year = ${year} AND change_id = ${change.id}::uuid`;
          if (prior.actor !== actor || prior.action !== payload) throw new BanquetActionError('This change ID is already in use.');
          return { message: 'Already saved.', state: await loadBanquetState(tx, year), appliedAt: prior.applied_at.toISOString() };
        }
        if (change.expectedUpdatedAt && change.expectedUpdatedAt !== event.updated_at.toISOString()) {
          throw new BanquetActionError('Another device updated this banquet. Review the pending changes before continuing.');
        }
      }
      const message = await applyInTransaction(tx, year, action, actor, event.next_auction_item);
      await tx.banquetBucksEvent.update({ where: { year }, data: { updatedBy: actor, updatedAt } });
      return { message, state: await loadBanquetState(tx, year), ...(change && { appliedAt: updatedAt.toISOString() }) };
    }, { timeout: 15_000 }); // Prisma Accelerate rejects interactive transactions longer than 15s.
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new BanquetActionError('Someone else just made the same change. Refresh and try again.');
    }
    throw error;
  }
}
