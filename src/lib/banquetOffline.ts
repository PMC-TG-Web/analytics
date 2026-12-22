import {
  BANQUET_GAMES, canQueueBanquetAction, nextOpenItem, parseBanquetAction,
  type BanquetAction, type BanquetState,
} from './banquetBucks.ts';

export type PendingBanquetChange = { id: string; action: BanquetAction; description: string };
export type BanquetBackup = {
  state: BanquetState;
  pending: PendingBanquetChange[];
  conflict?: string;
  syncedAt: number;
};

// Project a single validated edit onto the browser copy. Only the server can confirm a change.
export function queueBanquetChange(backup: BanquetBackup, input: BanquetAction): BanquetBackup {
  const action = parseBanquetAction(input);
  if (!action || !canQueueBanquetAction(action)) throw new Error('This action requires a connection.');
  if (backup.conflict) throw new Error('Review the unsynced changes first.');
  const state = structuredClone(backup.state);
  const people = state.participants;
  const sold = people.flatMap(person => person.items.map(item => item.itemNumber));
  let description: string;
  if (action.type === 'skipItem') {
    if (action.itemNumber !== state.nextAuctionItem) throw new Error('The current item changed. Check the item number.');
    state.nextAuctionItem = nextOpenItem(action.itemNumber, sold);
    description = `Skip item #${action.itemNumber}`;
  } else if (action.type === 'undoItem') {
    const buyer = people.find(person => person.items.some(item => item.itemNumber === action.itemNumber));
    const sale = buyer?.items.find(item => item.itemNumber === action.itemNumber);
    if (!sale) throw new Error(`Item #${action.itemNumber} has no sale to undo.`);
    buyer.bucks += sale.price;
    buyer.items = buyer.items.filter(item => item !== sale);
    state.nextAuctionItem = action.itemNumber;
    description = `Return #${action.itemNumber} and refund ${buyer.name} ${sale.price} bucks`;
  } else {
    const person = 'participantId' in action && people.find(entry => entry.id === action.participantId);
    if (!person) throw new Error('Choose an employee on the current roster.');
    switch (action.type) {
      case 'awardItem':
        if (sold.includes(action.itemNumber)) throw new Error(`Item #${action.itemNumber} was already sold.`);
        if (person.bucks < action.price) throw new Error(`${person.name} has only ${person.bucks} bucks left.`);
        person.bucks -= action.price;
        person.items.push({ itemNumber: action.itemNumber, price: action.price, awardedAt: new Date().toISOString(), pending: true });
        if (action.itemNumber === state.nextAuctionItem) state.nextAuctionItem = nextOpenItem(action.itemNumber, sold);
        description = `Sell #${action.itemNumber} to ${person.name} for ${action.price} bucks`;
        break;
      case 'adjustBucks':
        person.bucks = Math.max(0, person.bucks + action.delta);
        description = `Adjust ${person.name} by ${action.delta} bucks`;
        break;
      case 'awardGame':
      case 'undoGame': {
        const label = BANQUET_GAMES.find(game => game.key === action.game).label;
        const award = person.games[action.game];
        if (action.type === 'awardGame') {
          if (award) throw new Error(`${person.name} already won ${label}.`);
          person.games[action.game] = { amount: action.amount, source: 'manual' };
          person.bucks += action.amount;
          description = `Award ${person.name} ${action.amount} bucks for ${label}`;
        } else {
          if (!award) throw new Error(`${person.name} has no ${label} win to undo.`);
          person.bucks -= award.amount;
          delete person.games[action.game];
          description = `Undo ${person.name}’s ${label} win of ${award.amount} bucks`;
        }
        break;
      }
      case 'vote': {
        const label = BANQUET_GAMES.find(game => game.key === action.category).label;
        const count = person.votes[action.category] || 0;
        if (!count && action.delta < 0) throw new Error('There are no votes to remove.');
        person.votes[action.category] = count + action.delta;
        description = `${action.delta > 0 ? 'Add' : 'Remove'} one ${label} vote for ${person.name}`;
        break;
      }
      default: throw new Error('This action requires a connection.');
    }
  }
  const change = { id: crypto.randomUUID(), action, description };
  return { ...backup, state, pending: [...backup.pending, change] };
}
