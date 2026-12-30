import { createHash } from 'node:crypto';

export type Operation =
  | { kind: 'deposit'; walletId: string; amount: bigint }
  | { kind: 'transfer'; fromId: string; toId: string; amount: bigint }
  | { kind: 'payout'; walletId: string; amount: bigint }
  | { kind: 'hold'; payerId: string; receiverId: string; amount: bigint; expiresInSeconds: number }
  | { kind: 'capture'; holdId: string; amount: bigint }
  | { kind: 'release'; holdId: string }
  | { kind: 'reversal'; entryId: string };

/**
 * The fingerprint saved with an idempotency key. It covers the operation's name and every field, in a
 * fixed order, so a retry matches only the exact same request. The name matters: a payout and a deposit
 * of the same amount from the same wallet have the same fields.
 *
 * A hold is hashed with the seconds it was asked to last, not the time it ends. The end time is worked
 * out from the clock, so every retry would look like a new request.
 */
export function requestHash(operation: Operation): string {
  return createHash('sha256')
    .update(JSON.stringify(fields(operation)))
    .digest('hex');
}

function fields(operation: Operation): string[] {
  switch (operation.kind) {
    case 'deposit':
    case 'payout':
      return [operation.kind, operation.walletId, operation.amount.toString()];
    case 'transfer':
      return [operation.kind, operation.fromId, operation.toId, operation.amount.toString()];
    case 'hold':
      return [
        operation.kind,
        operation.payerId,
        operation.receiverId,
        operation.amount.toString(),
        operation.expiresInSeconds.toString(),
      ];
    case 'capture':
      return [operation.kind, operation.holdId, operation.amount.toString()];
    case 'release':
      return [operation.kind, operation.holdId];
    case 'reversal':
      return [operation.kind, operation.entryId];
  }
}
