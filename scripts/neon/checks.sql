-- ---------------------------------------------------------------------------------------------------
-- The checks. Everything below runs inside the same transaction as the schema above, and the last line
-- rolls it all back.
-- ---------------------------------------------------------------------------------------------------

-- The migration made ledger_app as this role, which gives this role the right to grant it. Granting it to
-- ourselves lets each check switch to ledger_app, the way the API will connect.
GRANT ledger_app TO CURRENT_USER WITH SET TRUE, INHERIT FALSE;

CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid NOT NULL);
CREATE TEMP TABLE results (
  n int PRIMARY KEY,
  check_name text NOT NULL,
  expected text NOT NULL,
  got text NOT NULL,
  pass boolean NOT NULL
);
GRANT SELECT, INSERT ON ids TO ledger_app;

-- Runs one check in its own subtransaction and always rolls it back, so the checks can't affect each
-- other. `setup` runs as this role; `body` runs as ledger_app unless as_owner is true. The deferred
-- commit-time checks are fired with SET CONSTRAINTS ALL IMMEDIATE, because this script never commits.
-- A check passes when the error code matches and the constraint name or message contains `reason`.
-- LGOK0 is not a real error: it means the body ran without one.
CREATE FUNCTION pg_temp.attempt(
  n int, check_name text, want_code text, reason text, body text, setup text DEFAULT NULL,
  as_owner boolean DEFAULT false
) RETURNS void LANGUAGE plpgsql AS $attempt$
DECLARE
  code text;
  message text;
  constraint_name text;
BEGIN
  BEGIN
    IF setup IS NOT NULL THEN
      EXECUTE setup;
      SET CONSTRAINTS ALL IMMEDIATE;
      SET CONSTRAINTS ALL DEFERRED;
    END IF;
    IF NOT as_owner THEN
      SET LOCAL ROLE ledger_app;
    END IF;
    EXECUTE body;
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'no error' USING ERRCODE = 'LGOK0';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS code = RETURNED_SQLSTATE, message = MESSAGE_TEXT, constraint_name = CONSTRAINT_NAME;
  END;
  -- The subtransaction's rollback has already undone SET ROLE and SET CONSTRAINTS.
  INSERT INTO pg_temp.results VALUES (
    n, check_name, want_code || ' ' || reason,
    code || ' ' || coalesce(nullif(constraint_name, ''), message),
    code = want_code AND (position(reason IN coalesce(constraint_name, '')) > 0 OR position(reason IN message) > 0)
  );
END
$attempt$;

-- One demo book with cash at bank and three wallets, Ada holding NGN 100 (10,000 kobo), and a second
-- book for another visitor. Made as the owner, and checked for balance before any check runs.
WITH b AS (INSERT INTO ledger.books (token_hash) VALUES (repeat('a', 64)) RETURNING id)
INSERT INTO ids SELECT 'book', id FROM b;
WITH b AS (INSERT INTO ledger.books (token_hash) VALUES (repeat('b', 64)) RETURNING id)
INSERT INTO ids SELECT 'other_book', id FROM b;
WITH a AS (INSERT INTO ledger.accounts (book_id, name, type)
           SELECT id, 'Cash at bank', 'cash_at_bank' FROM ids WHERE name = 'book' RETURNING id)
INSERT INTO ids SELECT 'cash', id FROM a;
WITH a AS (INSERT INTO ledger.accounts (book_id, name, type)
           SELECT id, 'Ada', 'wallet' FROM ids WHERE name = 'book' RETURNING id)
INSERT INTO ids SELECT 'ada', id FROM a;
WITH a AS (INSERT INTO ledger.accounts (book_id, name, type)
           SELECT id, 'Bola', 'wallet' FROM ids WHERE name = 'book' RETURNING id)
INSERT INTO ids SELECT 'bola', id FROM a;
WITH a AS (INSERT INTO ledger.accounts (book_id, name, type)
           SELECT id, 'Hotel', 'wallet' FROM ids WHERE name = 'book' RETURNING id)
INSERT INTO ids SELECT 'hotel', id FROM a;
WITH a AS (INSERT INTO ledger.accounts (book_id, name, type)
           SELECT id, 'Eve', 'wallet' FROM ids WHERE name = 'other_book' RETURNING id)
INSERT INTO ids SELECT 'eve', id FROM a;

-- A helper for the bodies: the id of a named row.
CREATE FUNCTION pg_temp.id(row_name text) RETURNS uuid LANGUAGE sql STABLE
  RETURN (SELECT id FROM pg_temp.ids WHERE name = row_name);
GRANT EXECUTE ON FUNCTION pg_temp.id(text) TO ledger_app;

-- A helper that posts one deposit, as whoever calls it.
CREATE FUNCTION pg_temp.deposit(wallet text, amount bigint) RETURNS uuid LANGUAGE plpgsql AS $fn$
DECLARE
  entry uuid;
BEGIN
  INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'deposit') RETURNING id INTO entry;
  INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
  VALUES (pg_temp.id('book'), entry, pg_temp.id('cash'), 'debit'::ledger.side, amount),
         (pg_temp.id('book'), entry, pg_temp.id(wallet), 'credit'::ledger.side, amount);
  RETURN entry;
END
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.deposit(text, bigint) TO ledger_app;

-- A helper that posts one transfer, as whoever calls it.
CREATE FUNCTION pg_temp.transfer(from_wallet text, to_wallet text, amount bigint) RETURNS uuid LANGUAGE plpgsql AS $fn$
DECLARE
  entry uuid;
BEGIN
  INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'transfer') RETURNING id INTO entry;
  INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
  VALUES (pg_temp.id('book'), entry, pg_temp.id(from_wallet), 'debit'::ledger.side, amount),
         (pg_temp.id('book'), entry, pg_temp.id(to_wallet), 'credit'::ledger.side, amount);
  RETURN entry;
END
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.transfer(text, text, bigint) TO ledger_app;

-- A helper that writes a hold's capture entry: the payer debited, the receiver credited, naming the hold.
CREATE FUNCTION pg_temp.capture_entry(hold_name text, amount bigint) RETURNS uuid LANGUAGE plpgsql AS $fn$
DECLARE
  entry uuid;
  h ledger.holds%ROWTYPE;
BEGIN
  SELECT * INTO h FROM ledger.holds WHERE id = pg_temp.id(hold_name);
  INSERT INTO ledger.journal_entries (book_id, kind, hold_id)
  VALUES (pg_temp.id('book'), 'capture', h.id) RETURNING id INTO entry;
  INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
  VALUES (pg_temp.id('book'), entry, h.payer_account_id, 'debit', amount),
         (pg_temp.id('book'), entry, h.receiver_account_id, 'credit', amount);
  RETURN entry;
END
$fn$;
GRANT EXECUTE ON FUNCTION pg_temp.capture_entry(text, bigint) TO ledger_app;

SELECT pg_temp.deposit('ada', 10000);
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- What the database must refuse, and why.
SELECT pg_temp.attempt(1, 'Entry with no lines', 'LG001', 'has 0 line(s)',
  $b$INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'transfer')$b$);
SELECT pg_temp.attempt(2, 'Entry with one line', 'LG001', 'has 1 line(s)',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'payout') RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'debit'::ledger.side, 5 FROM e$b$);
SELECT pg_temp.attempt(3, 'Debits 5, credits 4, with money in the wallet', 'LG001', 'debits 5 and credits 4',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'transfer') RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'debit'::ledger.side, 5 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('bola'), 'credit'::ledger.side, 4 FROM e$b$);
-- Everything in this script is one transaction, so "an earlier transaction" is faked: the owner moves a
-- finished entry's created_xid back, which only the owner can do.
SELECT pg_temp.attempt(4, 'A balanced pair added to an old entry', 'LG002', 'closed to new lines',
  $b$INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), pg_temp.id('old_entry'), pg_temp.id('ada'), 'debit'::ledger.side, 1000
     UNION ALL SELECT pg_temp.id('book'), pg_temp.id('old_entry'), pg_temp.id('bola'), 'credit'::ledger.side, 1000$b$,
  $s$INSERT INTO pg_temp.ids VALUES ('old_entry', pg_temp.transfer('ada', 'bola', 100));
     UPDATE ledger.journal_entries SET created_xid = '1' WHERE id = pg_temp.id('old_entry')$s$);
SELECT pg_temp.attempt(5, 'Overdraw by 1 kobo', '23514', 'account_balances_available_not_negative',
  $b$SELECT pg_temp.transfer('ada', 'bola', 10001)$b$);
SELECT pg_temp.attempt(6, 'A line on another visitor''s account', '23503', 'postings_account_same_book',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'transfer') RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'debit'::ledger.side, 100 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('eve'), 'credit'::ledger.side, 100 FROM e$b$);
SELECT pg_temp.attempt(7, 'Set posted_minor', '42501', 'permission denied for table account_balances',
  $b$UPDATE ledger.account_balances SET posted_minor = 100000000 WHERE account_id = pg_temp.id('ada')$b$);
SELECT pg_temp.attempt(8, 'Set held_minor', '42501', 'permission denied for table account_balances',
  $b$UPDATE ledger.account_balances SET held_minor = 0 WHERE account_id = pg_temp.id('ada')$b$);
SELECT pg_temp.attempt(9, 'Insert a balance row', '42501', 'permission denied for table account_balances',
  $b$INSERT INTO ledger.account_balances (account_id, book_id, posted_minor, allow_negative)
     VALUES (uuidv7(), pg_temp.id('book'), 100000000, true)$b$);
SELECT pg_temp.attempt(10, 'Choose created_xid', '42501', 'permission denied for table journal_entries',
  $b$INSERT INTO ledger.journal_entries (book_id, kind, created_xid) VALUES (pg_temp.id('book'), 'transfer', '1')$b$);
SELECT pg_temp.attempt(11, 'Choose a book''s expires_at', '42501', 'permission denied for table books',
  $b$INSERT INTO ledger.books (token_hash, expires_at) VALUES (repeat('c', 64), '2099-01-01')$b$);
SELECT pg_temp.attempt(12, 'Choose balance_after_minor', '42501', 'permission denied for table postings',
  $b$INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor, balance_after_minor)
     VALUES (pg_temp.id('book'), uuidv7(), pg_temp.id('ada'), 'debit'::ledger.side, 1, 999)$b$);
SELECT pg_temp.attempt(13, 'Edit a line', '42501', 'permission denied for table postings',
  $b$UPDATE ledger.postings SET amount_minor = 1$b$);
SELECT pg_temp.attempt(14, 'Delete an entry', '42501', 'permission denied for table journal_entries',
  $b$DELETE FROM ledger.journal_entries$b$);
SELECT pg_temp.attempt(15, 'Truncate the lines', '42501', 'permission denied for table postings',
  $b$TRUNCATE ledger.postings$b$);
SELECT pg_temp.attempt(16, 'Switch the triggers off', '42501', 'session_replication_role',
  $b$SET session_replication_role = 'replica'$b$);
SELECT pg_temp.attempt(17, 'Hold more than is available', '23514', 'account_balances_available_not_negative',
  $b$INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
     VALUES (pg_temp.id('book'), pg_temp.id('ada'), pg_temp.id('hotel'), 10001, now() + interval '1 hour')$b$);
SELECT pg_temp.attempt(18, 'Move a captured hold back to active', 'LG004', 'cannot move from captured to active',
  $b$UPDATE ledger.holds SET state = 'active', captured_minor = 0 WHERE id = pg_temp.id('hold')$b$,
  $s$WITH h AS (INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
                VALUES (pg_temp.id('book'), pg_temp.id('ada'), pg_temp.id('hotel'), 5000, now() + interval '1 hour')
                RETURNING id)
     INSERT INTO pg_temp.ids SELECT 'hold', id FROM h;
     UPDATE ledger.holds SET state = 'captured', captured_minor = 5000 WHERE id = pg_temp.id('hold');
     SELECT pg_temp.capture_entry('hold', 5000)$s$);
SELECT pg_temp.attempt(19, 'Change a hold''s amount, as the owner', 'LG005', 'only its state and captured amount',
  $b$UPDATE ledger.holds SET amount_minor = 1 WHERE id = pg_temp.id('hold')$b$,
  $s$WITH h AS (INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
                VALUES (pg_temp.id('book'), pg_temp.id('ada'), pg_temp.id('hotel'), 5000, now() + interval '1 hour')
                RETURNING id)
     INSERT INTO pg_temp.ids SELECT 'hold', id FROM h$s$, true);
SELECT pg_temp.attempt(20, 'Reverse an entry twice', '23505', 'journal_entries_reversed_once',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind, reverses_entry_id)
                VALUES (pg_temp.id('book'), 'reversal', pg_temp.id('original')) RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('bola'), 'debit'::ledger.side, 100 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'credit'::ledger.side, 100 FROM e$b$,
  $s$INSERT INTO pg_temp.ids VALUES ('original', pg_temp.transfer('ada', 'bola', 100));
     WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind, reverses_entry_id)
                VALUES (pg_temp.id('book'), 'reversal', pg_temp.id('original')) RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('bola'), 'debit'::ledger.side, 100 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'credit'::ledger.side, 100 FROM e$s$);
SELECT pg_temp.attempt(21, 'Reverse a reversal', 'LG003', 'a reversal cannot be reversed',
  $b$INSERT INTO ledger.journal_entries (book_id, kind, reverses_entry_id)
     VALUES (pg_temp.id('book'), 'reversal', pg_temp.id('reversal'))$b$,
  $s$INSERT INTO pg_temp.ids VALUES ('original', pg_temp.transfer('ada', 'bola', 100));
     WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind, reverses_entry_id)
                VALUES (pg_temp.id('book'), 'reversal', pg_temp.id('original')) RETURNING id),
          l AS (INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
                SELECT pg_temp.id('book'), id, pg_temp.id('bola'), 'debit'::ledger.side, 100 FROM e
                UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'credit'::ledger.side, 100 FROM e)
     INSERT INTO pg_temp.ids SELECT 'reversal', id FROM e$s$);
SELECT pg_temp.attempt(22, 'Payout over the NGN 1 billion cap', '23514', 'postings_amount_in_range',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'payout') RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'debit'::ledger.side, 100000000001 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('cash'), 'credit'::ledger.side, 100000000001 FROM e$b$);
SELECT pg_temp.attempt(23, 'Run a trigger function directly', '42501', 'permission denied for function',
  $b$SELECT ledger.create_balance_row()$b$);
SELECT pg_temp.attempt(24, 'Clean up a live book: nothing deleted', 'LGOK0', 'no error',
  $b$DO $x$ BEGIN
       IF ledger.delete_expired_books() <> 0 OR (SELECT count(*) FROM ledger.postings) = 0 THEN
         RAISE EXCEPTION 'cleanup touched a live book';
       END IF;
     END $x$$b$);

-- What the database must allow. Each one is still rolled back afterwards.
SELECT pg_temp.attempt(25, 'Allowed: a deposit, as ledger_app', 'LGOK0', 'no error',
  $b$SELECT pg_temp.deposit('bola', 2000000)$b$);
SELECT pg_temp.attempt(26, 'Allowed: a three-line entry', 'LGOK0', 'no error',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'transfer') RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'debit'::ledger.side, 5000 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('bola'), 'credit'::ledger.side, 3000 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('hotel'), 'credit'::ledger.side, 2000 FROM e$b$);
-- A plpgsql exception block is a savepoint inside: the failed line is rolled back, the entry stays open.
SELECT pg_temp.attempt(27, 'Allowed: an entry that recovers from a failed line', 'LGOK0', 'no error',
  $b$DO $x$
     DECLARE entry uuid;
     BEGIN
       INSERT INTO ledger.journal_entries (book_id, kind) VALUES (pg_temp.id('book'), 'transfer') RETURNING id INTO entry;
       BEGIN
         INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
         VALUES (pg_temp.id('book'), entry, pg_temp.id('ada'), 'debit'::ledger.side, 10001);
       EXCEPTION WHEN check_violation THEN NULL;
       END;
       INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
       VALUES (pg_temp.id('book'), entry, pg_temp.id('ada'), 'debit'::ledger.side, 10000),
              (pg_temp.id('book'), entry, pg_temp.id('bola'), 'credit'::ledger.side, 10000);
     END $x$$b$);
SELECT pg_temp.attempt(28, 'Allowed: SELECT ... FOR UPDATE on a balance', 'LGOK0', 'no error',
  $b$SELECT account_id FROM ledger.account_balances WHERE account_id = pg_temp.id('ada') FOR UPDATE$b$);
SELECT pg_temp.attempt(29, 'Allowed: capture the whole balance, hold first', 'LGOK0', 'no error',
  $b$WITH h AS (INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
                VALUES (pg_temp.id('book'), pg_temp.id('ada'), pg_temp.id('hotel'), 10000, now() + interval '1 hour')
                RETURNING id)
     INSERT INTO pg_temp.ids SELECT 'full_hold', id FROM h;
     UPDATE ledger.holds SET state = 'captured', captured_minor = 10000 WHERE id = pg_temp.id('full_hold');
     SELECT pg_temp.capture_entry('full_hold', 10000)$b$);
SELECT pg_temp.attempt(30, 'Allowed: clean up an expired book with everything in it', 'LGOK0', 'no error',
  $b$DO $x$ BEGIN
       IF ledger.delete_expired_books() <> 1 THEN RAISE EXCEPTION 'expected one book removed'; END IF;
       IF EXISTS (SELECT 1 FROM ledger.postings WHERE book_id = pg_temp.id('book'))
          OR EXISTS (SELECT 1 FROM ledger.accounts WHERE book_id = pg_temp.id('book')) THEN
         RAISE EXCEPTION 'the expired book left rows behind';
       END IF;
       IF NOT EXISTS (SELECT 1 FROM ledger.accounts WHERE book_id = pg_temp.id('other_book')) THEN
         RAISE EXCEPTION 'the live book was removed too';
       END IF;
     END $x$$b$,
  $s$UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = pg_temp.id('book')$s$);

-- Migration 0002: a capture must match its hold, and a reversal must mirror its original.
SELECT pg_temp.attempt(33, 'Mark a hold captured with no entry', 'LG009', 'and its capture entry do not match',
  $b$UPDATE ledger.holds SET state = 'captured', captured_minor = 5000 WHERE id = pg_temp.id('hold')$b$,
  $s$WITH h AS (INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
                VALUES (pg_temp.id('book'), pg_temp.id('ada'), pg_temp.id('hotel'), 5000, now() + interval '1 hour')
                RETURNING id)
     INSERT INTO pg_temp.ids SELECT 'hold', id FROM h$s$);
-- Bola received the NGN 10, so taking 7 kobo back from Bola can't fail as an overdraft. Only the mirror
-- check can refuse it.
SELECT pg_temp.attempt(34, 'Reverse NGN 10 with 7 kobo', 'LG010', 'does not mirror',
  $b$WITH e AS (INSERT INTO ledger.journal_entries (book_id, kind, reverses_entry_id)
                VALUES (pg_temp.id('book'), 'reversal', pg_temp.id('original')) RETURNING id)
     INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
     SELECT pg_temp.id('book'), id, pg_temp.id('bola'), 'debit'::ledger.side, 7 FROM e
     UNION ALL SELECT pg_temp.id('book'), id, pg_temp.id('ada'), 'credit'::ledger.side, 7 FROM e$b$,
  $s$INSERT INTO pg_temp.ids VALUES ('original', pg_temp.transfer('ada', 'bola', 1000))$s$);

-- Migration 0003: one reference per entry in a book, runs that can't be edited, and the shape of an item.
SELECT pg_temp.attempt(35, 'Use one bank reference twice in a book', '23505', 'journal_entries_one_bank_ref',
  $b$INSERT INTO ledger.journal_entries (book_id, kind, bank_ref)
     VALUES (pg_temp.id('book'), 'deposit', 'DEP-NEONCHECK'), (pg_temp.id('book'), 'deposit', 'DEP-NEONCHECK')$b$);
SELECT pg_temp.attempt(36, 'Edit a finished reconciliation run', '42501', 'permission denied',
  $b$UPDATE ledger.recon_runs SET status = 'breaks' WHERE id = pg_temp.id('run')$b$,
  $s$WITH s AS (INSERT INTO ledger.statements (book_id, closing_date, seed, planted)
                VALUES (pg_temp.id('book'), current_date, 1, '[]') RETURNING id),
          r AS (INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
                SELECT pg_temp.id('book'), id, current_date, 'clean', 0, 0 FROM s RETURNING id)
     INSERT INTO pg_temp.ids SELECT 'run', id FROM r$s$);
SELECT pg_temp.attempt(37, 'Save a matched item with a difference', '23514', 'recon_items_shape',
  $b$INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, entry_id, statement_line_id, difference_minor)
     VALUES (pg_temp.id('book'), pg_temp.id('statement'), pg_temp.id('run'), 'matched', pg_temp.id('entry'),
             pg_temp.id('line'), 5)$b$,
  $s$WITH s AS (INSERT INTO ledger.statements (book_id, closing_date, seed, planted)
                VALUES (pg_temp.id('book'), current_date, 1, '[]') RETURNING id),
          l AS (INSERT INTO ledger.statement_lines
                  (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
                SELECT pg_temp.id('book'), id, 1, 'DEP-NEONCHECK', 'in', 1000, current_date FROM s RETURNING id),
          r AS (INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
                SELECT pg_temp.id('book'), id, current_date, 'clean', 0, 0 FROM s RETURNING id)
     INSERT INTO pg_temp.ids
     SELECT 'statement', id FROM s UNION ALL SELECT 'line', id FROM l UNION ALL SELECT 'run', id FROM r
     UNION ALL SELECT 'entry', pg_temp.transfer('ada', 'bola', 100)$s$);

-- The roles as Neon made them.
INSERT INTO results VALUES (31, 'ledger_app has no login', 'false',
  (SELECT rolcanlogin::text FROM pg_roles WHERE rolname = 'ledger_app'),
  (SELECT NOT rolcanlogin FROM pg_roles WHERE rolname = 'ledger_app'));
INSERT INTO results VALUES (32, 'This role is not a superuser', 'off', current_setting('is_superuser'),
  current_setting('is_superuser') = 'off');

SELECT n, check_name, expected, got, CASE WHEN pass THEN 'PASS' ELSE 'FAIL' END AS result
  FROM results
UNION ALL
SELECT 99, 'Summary: ' || current_setting('server_version'), count(*)::text || ' checks',
       count(*) FILTER (WHERE pass)::text || ' passed',
       CASE WHEN bool_and(pass) THEN 'PASS' ELSE 'FAIL' END
  FROM results
ORDER BY n;

ROLLBACK;
