import type { Account } from './accounts.js';
import { post, type EntryKind, type Line, type Posting } from './entries.js';
import { refuse, type Result } from './result.js';

export interface PostedEntry {
  id: string;
  kind: EntryKind;
  lines: readonly Line[];
  /** Set when this entry is itself a reversal. */
  reversesEntryId: string | null;
  /** Set once another entry has reversed this one. */
  reversedById: string | null;
}

/**
 * History is never edited. A mistake is undone by a new entry with every line's side swapped.
 * It goes through the same `post` as any movement, so a reversal that would overdraw a wallet is refused:
 * a deposit can't be reversed once the money has been spent.
 */
export function reverse(entry: PostedEntry, accounts: readonly Account[]): Result<Posting> {
  // A reversal of a reversal would bring the original back with a confusing trail. Post a new entry instead.
  if (entry.reversesEntryId !== null) return refuse('CANNOT_REVERSE_REVERSAL');
  if (entry.reversedById !== null) return refuse('ALREADY_REVERSED');
  const swapped = entry.lines.map((line) => ({
    ...line,
    side: line.side === 'debit' ? ('credit' as const) : ('debit' as const),
  }));
  return post('reversal', swapped, accounts);
}
