import { describe, expect, it } from 'vitest';
import { available } from './accounts.js';
import { cash, find, wallet } from './test-fixtures.js';
import { captureHold, expireIfDue, heldAt, isActive, placeHold, releaseHold, type Hold } from './holds.js';
import { MAX_AMOUNT_KOBO } from './money.js';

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

describe('guards on holds', () => {
  const place = (amount: bigint, expiresAt: number = LATER) =>
    placeHold(
      { id: 'h9', payer: wallet('ada', 1_000_000n), receiver: wallet('hotel'), amount, expiresAt },
      NOW,
    );

  it('refuses a hold of 0, a negative hold, and the cap plus 1', () => {
    expect(place(0n)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(place(-1n)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(place(MAX_AMOUNT_KOBO + 1n)).toEqual({ ok: false, code: 'AMOUNT_TOO_LARGE' });
  });

  it('refuses an expiry equal to now, and one that is not a number', () => {
    expect(() => place(100n, NOW)).toThrow('a hold must expire after it is placed');
    expect(() => place(100n, NaN)).toThrow('a hold must expire after it is placed');
    expect(place(100n, NOW + 1).ok).toBe(true);
  });

  it('refuses to capture 0 or a negative amount', () => {
    const { hold, payer } = placed(1_000_000n, 500_000n);
    expect(captureHold(hold, payer, wallet('hotel'), 0n, NOW)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(captureHold(hold, payer, wallet('hotel'), -1n, NOW)).toEqual({
      ok: false,
      code: 'INVALID_AMOUNT',
    });
  });

  it('throws when capture is given a different payer or a different receiver', () => {
    const { hold, payer } = placed(1_000_000n, 500_000n);
    const other = wallet('bola', 1_000_000n, 500_000n);
    expect(() => captureHold(hold, other, wallet('hotel'), 100n, NOW)).toThrow('do not match the hold');
    expect(() => captureHold(hold, payer, wallet('chidi'), 100n, NOW)).toThrow('do not match the hold');
  });

  it('throws when the payer holds less than the hold reserves, instead of creating money', () => {
    // The case that found the gap: an active NGN 5,000 hold, and a payer whose held figure doesn't include it.
    const { hold } = placed(1_000_000n, 500_000n);
    const stale = wallet('ada', 0n, 0n);
    expect(() => captureHold(hold, stale, wallet('hotel'), 500_000n, NOW)).toThrow('holds less than');
    expect(() => releaseHold(hold, stale, NOW)).toThrow('holds less than');
  });

  it('throws when release is given a different payer', () => {
    const { hold } = placed(1_000_000n, 500_000n);
    expect(() => releaseHold(hold, wallet('bola', 1_000_000n, 500_000n), NOW)).toThrow(
      'does not match the hold',
    );
  });
});
