import { available, type Account } from './accounts.js';
import { post, CURRENCY, type Posting } from './entries.js';
import { checkAmount, type Kobo } from './money.js';
import { accept, refuse, type Result } from './result.js';

export type HoldState = 'active' | 'captured' | 'released' | 'expired';

/** Time is passed in, as milliseconds since 1970 UTC, so the rules never read a clock and tests control it. */
export type EpochMs = number;

export interface Hold {
  id: string;
  /** The wallet whose money is reserved. */
  payerId: string;
  /** The wallet that receives the money on capture, named when the hold is placed. See ADR-002. */
  receiverId: string;
  amount: Kobo;
  captured: Kobo;
  state: HoldState;
  expiresAt: EpochMs;
}

/** A hold counts while `now` is before `expiresAt`. At exactly `expiresAt` it has expired. */
export function isActive(hold: Hold, now: EpochMs): boolean {
  return hold.state === 'active' && now < hold.expiresAt;
}

/** What a set of holds reserves on one wallet right now. Expired holds free their money at once, even unwritten. */
export function heldAt(holds: readonly Hold[], walletId: string, now: EpochMs): Kobo {
  return holds
    .filter((hold) => hold.payerId === walletId && isActive(hold, now))
    .reduce((sum, hold) => sum + hold.amount, 0n);
}

export interface Placed {
  hold: Hold;
  payer: Account;
}

/** Reserves money for a named receiver. Writes no entry: the money stays posted, but can't be spent. */
export function placeHold(
  input: { id: string; payer: Account; receiver: Account; amount: Kobo; expiresAt: EpochMs },
  now: EpochMs,
): Result<Placed> {
  const { id, payer, receiver, amount, expiresAt } = input;
  if (payer.type !== 'wallet' || receiver.type !== 'wallet') return refuse('WRONG_ACCOUNT_TYPE');
  if (payer.id === receiver.id) return refuse('SAME_ACCOUNT');
  // Written as !(a > b) so that NaN is refused too: NaN <= now is false, and such a hold would never expire.
  if (!(expiresAt > now)) throw new Error('a hold must expire after it is placed');
  const checked = checkAmount(amount);
  if (!checked.ok) return refuse(checked.code);
  if (available(payer) < amount) return refuse('INSUFFICIENT_FUNDS');
  return accept({
    hold: {
      id,
      payerId: payer.id,
      receiverId: receiver.id,
      amount,
      captured: 0n,
      state: 'active',
      expiresAt,
    },
    payer: { ...payer, held: payer.held + amount },
  });
}

// The payer's held figure must already include this hold. If it doesn't, the caller passed a stale or wrong
// balance, and releasing the hold would push held below zero, which the overdraft check can't see.
function assertHeldCovers(payer: Account, hold: Hold): void {
  if (payer.held < hold.amount) {
    throw new Error(`payer ${payer.id} holds less than hold ${hold.id} reserves`);
  }
}

export interface Captured {
  hold: Hold;
  posting: Posting;
}

/**
 * Takes up to the held amount and releases the rest. Hold NGN 5,000 and capture 3,000: 3,000 moves to the
 * receiver and 2,000 is free again. The hold is released first, then the lines are written. The other way
 * round, a hold on the whole balance would count the money twice, as held and as spent.
 */
export function captureHold(
  hold: Hold,
  payer: Account,
  receiver: Account,
  amount: Kobo,
  now: EpochMs,
): Result<Captured> {
  if (!isActive(hold, now)) return refuse('HOLD_NOT_ACTIVE');
  if (payer.id !== hold.payerId || receiver.id !== hold.receiverId) {
    throw new Error('capture was given accounts that do not match the hold');
  }
  const checked = checkAmount(amount);
  if (!checked.ok) return refuse(checked.code);
  if (amount > hold.amount) return refuse('CAPTURE_TOO_LARGE');
  assertHeldCovers(payer, hold);

  const released: Account = { ...payer, held: payer.held - hold.amount };
  const posting = post(
    'capture',
    [
      { accountId: payer.id, side: 'debit', amount, currency: CURRENCY },
      { accountId: receiver.id, side: 'credit', amount, currency: CURRENCY },
    ],
    [released, receiver],
  );
  if (!posting.ok) return refuse(posting.code);
  return accept({ hold: { ...hold, state: 'captured', captured: amount }, posting: posting.value });
}

/** Gives the whole amount back. Only an active hold can be released. */
export function releaseHold(hold: Hold, payer: Account, now: EpochMs): Result<Placed> {
  if (!isActive(hold, now)) return refuse('HOLD_NOT_ACTIVE');
  if (payer.id !== hold.payerId) throw new Error('release was given a payer that does not match the hold');
  assertHeldCovers(payer, hold);
  return accept({
    hold: { ...hold, state: 'released' },
    payer: { ...payer, held: payer.held - hold.amount },
  });
}

/** Marks an overdue active hold as expired. Any other hold comes back unchanged. */
export function expireIfDue(hold: Hold, now: EpochMs): Hold {
  return hold.state === 'active' && now >= hold.expiresAt ? { ...hold, state: 'expired' } : hold;
}
