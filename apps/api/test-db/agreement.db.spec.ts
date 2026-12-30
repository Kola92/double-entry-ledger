import {
  captureHold,
  deposit,
  payout,
  placeHold,
  releaseHold,
  reverse,
  transfer,
  type Account,
  type Hold,
  type PostedEntry,
  type Posting,
  type RefusalCode,
  type Result,
} from '@ledger/domain';
import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase, type TestDatabase } from './helpers';
import { SqlLedger } from './sql-ledger';

// The rules live in two places: packages/domain, which the API asks first, and the database, which has
// the last word. This runs the same seeded list of movements through both and checks, after every one,
// that they accepted or refused it together, for matching reasons, and that every balance matches.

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

// Which database refusal stands for each refusal from the rules.
const SAME_REASON: Partial<Record<RefusalCode, string[]>> = {
  INSUFFICIENT_FUNDS: ['23514 account_balances_available_not_negative'],
  INVALID_AMOUNT: [
    '23514 postings_amount_in_range',
    '23514 holds_amount_in_range',
    '23514 holds_captured_amount',
  ],
  AMOUNT_TOO_LARGE: ['23514 postings_amount_in_range', '23514 holds_amount_in_range'],
  CAPTURE_TOO_LARGE: ['23514 holds_captured_amount'],
  HOLD_NOT_ACTIVE: ['LG004 '],
  ALREADY_REVERSED: ['23505 journal_entries_reversed_once'],
  CANNOT_REVERSE_REVERSAL: ['LG003 '],
};

const KINDS = ['deposit', 'transfer', 'payout', 'place', 'capture', 'release', 'reverse'] as const;
const STEPS = 400;
const NOW = 1_800_000_000_000;
const CAP_PLUS_ONE = 100_000_000_001n;

let db: TestDatabase;

beforeAll(async () => {
  db = await freshDatabase('agreement');
});
afterAll(async () => {
  await db?.drop();
});

describe('the rules and the database agree', () => {
  it(`on ${STEPS} seeded movements, step by step`, async () => {
    const sql = new SqlLedger(db.app);
    const next = mulberry32(20261231);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;

    const book = await sql.book();
    const names = ['ada', 'bola', 'chidi', 'dami'];
    const sqlId = new Map<string, string>([
      ['cash', await sql.account(book, 'Cash at bank', 'cash_at_bank')],
    ]);
    for (const name of names) sqlId.set(name, await sql.account(book, name, 'wallet'));
    const domain = new Map<string, Account>([
      ['cash', { id: 'cash', type: 'cash_at_bank', posted: 0n, held: 0n }],
      ...names.map((name) => [name, { id: name, type: 'wallet', posted: 0n, held: 0n }] as [string, Account]),
    ]);
    const get = (id: string): Account => domain.get(id) as Account;
    const holds: { domain: Hold; sqlId: string }[] = [];
    const entries: { domain: PostedEntry; sqlId: string }[] = [];
    const tally = Object.fromEntries(KINDS.map((kind) => [kind, { accepted: 0, refused: 0 }]));

    const amount = (): bigint => {
      const roll = next();
      return roll < 0.03 ? 0n : roll < 0.05 ? CAP_PLUS_ONE : BigInt(1 + Math.floor(next() * 300_000));
    };
    const twoWallets = (): [string, string] => {
      const first = pick(names);
      return [first, pick(names.filter((name) => name !== first))];
    };
    const applyPosting = (posting: Posting): void => {
      for (const account of posting.accounts) domain.set(account.id, account);
    };
    const recordEntry = (posting: Posting, id: string, reversesEntryId: string | null): void => {
      entries.push({
        domain: { id, kind: posting.kind, lines: posting.lines, reversesEntryId, reversedById: null },
        sqlId: id,
      });
    };
    // Runs the database side. Returns its id on success, or "code constraint" on a refusal.
    const attempt = async (
      action: () => Promise<string>,
    ): Promise<{ ok: true; id: string } | { ok: false; why: string }> => {
      try {
        return { ok: true, id: await action() };
      } catch (error) {
        if (!(error instanceof DatabaseError)) throw error;
        return { ok: false, why: `${error.code} ${error.constraint ?? ''}` };
      }
    };

    for (let step = 0; step < STEPS; step += 1) {
      const kind = pick(KINDS);
      let rules: Result<unknown> | undefined;
      let database: { ok: true; id: string } | { ok: false; why: string } | undefined;

      if (kind === 'deposit' || kind === 'payout' || kind === 'transfer') {
        const [a, b] = twoWallets();
        const value = amount();
        const result =
          kind === 'deposit'
            ? deposit(get('cash'), get(a), value)
            : kind === 'payout'
              ? payout(get(a), get('cash'), value)
              : transfer(get(a), get(b), value);
        rules = result;
        database = await attempt(() =>
          kind === 'deposit'
            ? sql.deposit(book, sqlId.get('cash')!, sqlId.get(a)!, value)
            : kind === 'payout'
              ? sql.payout(book, sqlId.get(a)!, sqlId.get('cash')!, value)
              : sql.transfer(book, sqlId.get(a)!, sqlId.get(b)!, value),
        );
        if (result.ok && database.ok) {
          applyPosting(result.value);
          recordEntry(result.value, database.id, null);
        }
      } else if (kind === 'place') {
        const [payer, receiver] = twoWallets();
        const value = amount();
        const result = placeHold(
          {
            id: `h${step}`,
            payer: get(payer),
            receiver: get(receiver),
            amount: value,
            expiresAt: NOW + 3_600_000,
          },
          NOW,
        );
        rules = result;
        database = await attempt(() => sql.placeHold(book, sqlId.get(payer)!, sqlId.get(receiver)!, value));
        if (result.ok && database.ok) {
          domain.set(payer, result.value.payer);
          holds.push({ domain: result.value.hold, sqlId: database.id });
        }
      } else if (kind === 'capture' || kind === 'release') {
        if (holds.length === 0) continue;
        const active = holds.filter((hold) => hold.domain.state === 'active');
        const chosen = active.length > 0 && next() < 0.8 ? pick(active) : pick(holds);
        const { domain: hold, sqlId: holdSql } = chosen;
        if (kind === 'capture') {
          const value = BigInt(Math.floor(next() * Number(hold.amount) * 1.2));
          const result = captureHold(hold, get(hold.payerId), get(hold.receiverId), value, NOW);
          rules = result;
          database = await attempt(() => sql.capture(book, holdSql, value));
          if (result.ok && database.ok) {
            chosen.domain = result.value.hold;
            applyPosting(result.value.posting);
            recordEntry(result.value.posting, database.id, null);
          }
        } else {
          const result = releaseHold(hold, get(hold.payerId), NOW);
          rules = result;
          database = await attempt(async () => {
            await sql.release(holdSql);
            return holdSql;
          });
          if (result.ok && database.ok) {
            chosen.domain = result.value.hold;
            domain.set(hold.payerId, result.value.payer);
          }
        }
      } else {
        if (entries.length === 0) continue;
        const chosen = pick(entries);
        const touched = [...new Set(chosen.domain.lines.map((line) => line.accountId))].map(get);
        const result = reverse(chosen.domain, touched);
        rules = result;
        database = await attempt(() => sql.reverse(book, chosen.sqlId));
        if (result.ok && database.ok) {
          applyPosting(result.value);
          chosen.domain = { ...chosen.domain, reversedById: database.id };
          recordEntry(result.value, database.id, chosen.sqlId);
        }
      }

      if (!rules || !database) continue;
      const label = `step ${step}, ${kind}`;
      expect({ label, accepted: database.ok }).toEqual({ label, accepted: rules.ok });
      if (!rules.ok && !database.ok) {
        const allowed = SAME_REASON[rules.code] ?? [];
        expect(allowed, `${label}: rules said ${rules.code}, database said ${database.why}`).toContain(
          database.why,
        );
      }
      tally[kind]![rules.ok ? 'accepted' : 'refused'] += 1;

      for (const [name, id] of sqlId) {
        const stored = await sql.balance(id);
        const expected = get(name);
        expect({ label, name, ...stored }).toEqual({
          label,
          name,
          posted: expected.posted,
          held: expected.held,
        });
      }
    }

    for (const kind of KINDS) {
      expect(tally[kind]!.accepted, `${kind} accepted`).toBeGreaterThan(0);
      expect(tally[kind]!.refused, `${kind} refused`).toBeGreaterThan(0);
    }
    console.log(`agreement tally: ${JSON.stringify(tally)}`);
  });
});
