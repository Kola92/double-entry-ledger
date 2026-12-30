import { describe, expect, it } from 'vitest';
import { available, type Account } from './accounts.js';
import { deposit, payout, transfer, type Posting } from './entries.js';
import { captureHold, expireIfDue, heldAt, placeHold, releaseHold, type Hold } from './holds.js';
import { MAX_AMOUNT_KOBO } from './money.js';
import type { Result } from './result.js';
import { reverse, type PostedEntry } from './reversals.js';
import { cash, wallet } from './test-fixtures.js';

// A tiny seeded generator, so every run makes the same movements and a failure can be replayed.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ['deposit', 'transfer', 'payout', 'place', 'capture', 'release', 'reverse'] as const;
type Kind = (typeof KINDS)[number];

describe('1,000 random movements from a fixed seed, holds and reversals included', () => {
  it('keeps the books balanced, no wallet below zero, and held equal to the active holds, after every step', () => {
    const next = mulberry32(20261230);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const wallets = ['ada', 'bola', 'chidi', 'dami'];
    const book = new Map<string, Account>([
      ['cash', cash()],
      ...wallets.map((id) => [id, wallet(id)] as [string, Account]),
    ]);
    const get = (id: string): Account => {
      const account = book.get(id);
      if (!account) throw new Error(`missing ${id}`);
      return account;
    };
    const holds: Hold[] = [];
    const entries: PostedEntry[] = [];
    const tally = Object.fromEntries(KINDS.map((kind) => [kind, { accepted: 0, refused: 0 }])) as Record<
      Kind,
      { accepted: number; refused: number }
    >;
    let debits = 0n;
    let credits = 0n;
    let now = 1_800_000_000_000;
    let expired = 0;

    const record = (posting: Posting, reversesEntryId: string | null): string => {
      for (const account of posting.accounts) book.set(account.id, account);
      for (const line of posting.lines) {
        if (line.side === 'debit') debits += line.amount;
        else credits += line.amount;
      }
      const id = `e${entries.length + 1}`;
      entries.push({ id, kind: posting.kind, lines: posting.lines, reversesEntryId, reversedById: null });
      return id;
    };
    const amount = (): bigint => {
      // Mostly 1 kobo to NGN 5,000. A few are 0 or over the cap, so every kind gets refused sometimes.
      const roll = next();
      return roll < 0.03 ? 0n : roll < 0.06 ? MAX_AMOUNT_KOBO + 1n : BigInt(1 + Math.floor(next() * 500_000));
    };

    for (let step = 0; step < 1_000; step += 1) {
      now += Math.floor(next() * 20_000);
      // What the database does on each write: holds past their expiry are marked expired and their money freed.
      holds.forEach((hold, index) => {
        const after = expireIfDue(hold, now);
        if (after.state !== hold.state) {
          const payer = get(hold.payerId);
          book.set(payer.id, { ...payer, held: payer.held - hold.amount });
          holds[index] = after;
          expired += 1;
        }
      });

      const kind = pick(KINDS);
      let ok: boolean;
      if (kind === 'deposit' || kind === 'transfer' || kind === 'payout') {
        const a = get(pick(wallets));
        const b = get(pick(wallets));
        const result: Result<Posting> =
          kind === 'deposit'
            ? deposit(get('cash'), a, amount())
            : kind === 'payout'
              ? payout(a, get('cash'), amount())
              : transfer(a, b, amount());
        if (result.ok) record(result.value, null);
        ok = result.ok;
      } else if (kind === 'place') {
        const result = placeHold(
          {
            id: `h${holds.length + 1}`,
            payer: get(pick(wallets)),
            receiver: get(pick(wallets)),
            amount: amount(),
            expiresAt: now + 1 + Math.floor(next() * 60_000),
          },
          now,
        );
        if (result.ok) {
          holds.push(result.value.hold);
          book.set(result.value.payer.id, result.value.payer);
        }
        ok = result.ok;
      } else if (kind === 'capture' || kind === 'release') {
        // Mostly an active hold, sometimes any hold, so HOLD_NOT_ACTIVE comes up as well.
        const active = holds.flatMap((hold, at) => (hold.state === 'active' ? [at] : []));
        const choices = active.length > 0 && next() < 0.8 ? active : holds.map((_, at) => at);
        if (choices.length === 0) continue;
        const index = pick(choices);
        const hold = holds[index] as Hold;
        if (kind === 'capture') {
          // Sometimes more than the hold, so CAPTURE_TOO_LARGE comes up too.
          const take = BigInt(Math.floor(next() * Number(hold.amount) * 1.2));
          const result = captureHold(hold, get(hold.payerId), get(hold.receiverId), take, now);
          if (result.ok) {
            holds[index] = result.value.hold;
            record(result.value.posting, null);
          }
          ok = result.ok;
        } else {
          const result = releaseHold(hold, get(hold.payerId), now);
          if (result.ok) {
            holds[index] = result.value.hold;
            book.set(result.value.payer.id, result.value.payer);
          }
          ok = result.ok;
        }
      } else {
        if (entries.length === 0) continue;
        const index = Math.floor(next() * entries.length);
        const entry = entries[index] as PostedEntry;
        const touched = [...new Set(entry.lines.map((line) => line.accountId))].map(get);
        const result = reverse(entry, touched);
        if (result.ok) {
          const id = record(result.value, entry.id);
          entries[index] = { ...entry, reversedById: id };
        }
        ok = result.ok;
      }
      tally[kind][ok ? 'accepted' : 'refused'] += 1;

      expect(debits).toBe(credits);
      for (const id of wallets) {
        const account = get(id);
        expect(available(account)).toBeGreaterThanOrEqual(0n);
        expect(account.held).toBeGreaterThanOrEqual(0n);
        expect(account.held).toBe(heldAt(holds, id, now));
      }
      // Cash at bank always equals what the wallets hold between them.
      expect(get('cash').posted).toBe(wallets.reduce((sum, id) => sum + get(id).posted, 0n));
    }

    expect(expired, 'holds expired').toBeGreaterThan(0);
    // Without these, a run that refused everything (or accepted everything) would pass.
    for (const kind of KINDS) {
      expect(tally[kind].accepted, `${kind} accepted`).toBeGreaterThan(0);
      expect(tally[kind].refused, `${kind} refused`).toBeGreaterThan(0);
    }
  });
});
