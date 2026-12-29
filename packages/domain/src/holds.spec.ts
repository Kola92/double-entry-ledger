import { describe, expect, it } from 'vitest';
import { available } from './accounts.js';
import { cash, find, wallet } from './test-fixtures.js';
import { captureHold, expireIfDue, heldAt, isActive, placeHold, releaseHold, type Hold } from './holds.js';

const NOW = 1_800_000_000_000;
const LATER = NOW + 60_000;

function placed(payerPosted: bigint, amount: bigint) {
  const result = placeHold(
    { id: 'h1', payer: wallet('ada', payerPosted), receiver: wallet('hotel'), amount, expiresAt: LATER },
    NOW,
  );
  if (!result.ok) throw new Error(`setup failed: ${result.code}`);
  return result.value;
}

describe('placeHold', () => {
  it('reserves money without moving it', () => {
    const { hold, payer } = placed(1_000_000n, 500_000n);
    expect(hold.state).toBe('active');
    expect(payer.posted).toBe(1_000_000n);
    expect(payer.held).toBe(500_000n);
    expect(available(payer)).toBe(500_000n);
  });

  it('can reserve the whole balance, and not one kobo more', () => {
    expect(placed(500_000n, 500_000n).payer.held).toBe(500_000n);
    const tooMuch = placeHold(
      {
        id: 'h2',
        payer: wallet('ada', 500_000n),
        receiver: wallet('hotel'),
        amount: 500_001n,
        expiresAt: LATER,
      },
      NOW,
    );
    expect(tooMuch).toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' });
  });

  it('refuses a hold for yourself and a hold to cash at bank', () => {
    const base = { id: 'h', payer: wallet('ada', 100n), amount: 10n, expiresAt: LATER };
    expect(placeHold({ ...base, receiver: wallet('ada') }, NOW)).toEqual({ ok: false, code: 'SAME_ACCOUNT' });
    expect(placeHold({ ...base, receiver: cash() }, NOW)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
  });
});

describe('expiry', () => {
  const hold: Hold = {
    id: 'h1',
    payerId: 'ada',
    receiverId: 'hotel',
    amount: 500_000n,
    captured: 0n,
    state: 'active',
    expiresAt: LATER,
  };

  it('is active one millisecond before expiresAt, and expired exactly on it', () => {
    expect(isActive(hold, LATER - 1)).toBe(true);
    expect(isActive(hold, LATER)).toBe(false);
  });

  it('frees the money as soon as it expires, with nothing written', () => {
    expect(heldAt([hold], 'ada', LATER - 1)).toBe(500_000n);
    expect(heldAt([hold], 'ada', LATER)).toBe(0n);
  });

  it('marks an overdue hold expired, and leaves others alone', () => {
    expect(expireIfDue(hold, LATER - 1).state).toBe('active');
    expect(expireIfDue(hold, LATER).state).toBe('expired');
    expect(expireIfDue({ ...hold, state: 'released' }, LATER).state).toBe('released');
  });

  it('refuses to capture or release an expired hold', () => {
    const payer = wallet('ada', 1_000_000n, 500_000n);
    expect(captureHold(hold, payer, wallet('hotel'), 100n, LATER)).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });
    expect(releaseHold(hold, payer, LATER)).toEqual({ ok: false, code: 'HOLD_NOT_ACTIVE' });
  });
});

describe('captureHold', () => {
  it('captures a hold on the whole balance', () => {
    // Releasing the hold before writing the lines is what makes this work: the money is never counted twice.
    const { hold, payer } = placed(500_000n, 500_000n);
    const result = captureHold(hold, payer, wallet('hotel'), 500_000n, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hold.state).toBe('captured');
    expect(find(result.value.posting.accounts, 'ada')).toMatchObject({ posted: 0n, held: 0n });
    expect(find(result.value.posting.accounts, 'hotel').posted).toBe(500_000n);
  });

  it('on a partial capture, moves part and frees the rest', () => {
    // Hold NGN 5,000, capture NGN 3,000: 3,000 moves and 2,000 is free again.
    const { hold, payer } = placed(1_000_000n, 500_000n);
    const result = captureHold(hold, payer, wallet('hotel'), 300_000n, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ada = find(result.value.posting.accounts, 'ada');
    expect(ada).toMatchObject({ posted: 700_000n, held: 0n });
    expect(available(ada)).toBe(700_000n);
    expect(result.value.hold.captured).toBe(300_000n);
  });

  it('refuses more than the held amount', () => {
    const { hold, payer } = placed(1_000_000n, 500_000n);
    expect(captureHold(hold, payer, wallet('hotel'), 500_001n, NOW)).toEqual({
      ok: false,
      code: 'CAPTURE_TOO_LARGE',
    });
  });

  it('captures once: a captured hold is no longer active', () => {
    const { hold, payer } = placed(1_000_000n, 500_000n);
    const first = captureHold(hold, payer, wallet('hotel'), 500_000n, NOW);
    if (!first.ok) throw new Error('setup failed');
    expect(captureHold(first.value.hold, payer, wallet('hotel'), 1n, NOW)).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });
  });
});

describe('releaseHold', () => {
  it('gives the whole amount back, once', () => {
    const { hold, payer } = placed(1_000_000n, 500_000n);
    const result = releaseHold(hold, payer, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.payer.held).toBe(0n);
    expect(releaseHold(result.value.hold, result.value.payer, NOW)).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });
  });
});
