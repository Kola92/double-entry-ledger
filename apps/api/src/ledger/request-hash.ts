import { createHash } from 'node:crypto';

export type Operation =
  | { kind: 'deposit'; walletId: string; amount: bigint }
  | { kind: 'transfer'; fromId: string; toId: string; amount: bigint }
  | { kind: 'payout'; walletId: string; amount: bigint };

/**
 * The fingerprint saved with an idempotency key. It covers the operation's name and every field, in a
 * fixed order, so a retry matches only the exact same request. The name matters: a payout and a deposit
 * of the same amount from the same wallet have the same fields.
 */
export function requestHash(operation: Operation): string {
  const fields =
    operation.kind === 'transfer'
      ? [operation.kind, operation.fromId, operation.toId, operation.amount.toString()]
      : [operation.kind, operation.walletId, operation.amount.toString()];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
