-- Two gaps closed (ADR-005). Without them the books still add up, but they can tell a false story:
--
--   A hold could be marked captured with no entry, so it said money moved when none did.
--   A reversal only had to balance, so NGN 10 could be "reversed" with 7 kobo from another wallet.
--
-- New error codes:
--   LG009  a captured hold and its capture entry don't match (checked at commit)
--   LG010  a reversal's lines aren't the original's lines with the sides swapped (checked at commit)

-- A capture entry names the hold it captures. Nothing else may name a hold, and a hold is captured at most once.
ALTER TABLE ledger.journal_entries
  ADD COLUMN hold_id uuid,
  ADD CONSTRAINT journal_entries_hold_same_book FOREIGN KEY (book_id, hold_id) REFERENCES ledger.holds (book_id, id),
  ADD CONSTRAINT journal_entries_captured_once UNIQUE (hold_id),
  ADD CONSTRAINT journal_entries_capture_names_hold CHECK ((kind = 'capture') = (hold_id IS NOT NULL));
GRANT INSERT (hold_id) ON ledger.journal_entries TO ledger_app;

-- Each book has one cash at bank account. The posting code picks it by book, so a second would be ambiguous.
CREATE UNIQUE INDEX accounts_one_cash_at_bank ON ledger.accounts (book_id) WHERE type = 'cash_at_bank';

-- At commit: a captured hold has exactly one entry, with exactly two lines, the payer debited and the receiver
-- credited, each for the captured amount. An entry that names a hold needs that hold to be captured.
--
-- It fires on all three tables. On the hold, so a hold can't be marked captured with no entry. On the lines, so the
-- app can't run the check early with SET CONSTRAINTS ALL IMMEDIATE and then slip in more lines afterwards. On the
-- entry too, though an entry with no lines is refused anyway (LG001), so the lines trigger already covers it.
CREATE FUNCTION ledger.check_capture() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
AS $fn$
DECLARE
  target uuid;
  hold ledger.holds%ROWTYPE;
  entry uuid;
  line_count bigint;
  payer_lines bigint;
  receiver_lines bigint;
BEGIN
  IF TG_TABLE_NAME = 'holds' THEN
    target := NEW.id;
  ELSIF TG_TABLE_NAME = 'journal_entries' THEN
    target := NEW.hold_id;
  ELSE
    SELECT hold_id INTO target FROM ledger.journal_entries WHERE id = NEW.entry_id;
  END IF;
  IF target IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO hold FROM ledger.holds WHERE id = target;
  SELECT id INTO entry FROM ledger.journal_entries WHERE hold_id = target;
  -- Released, expired or still active, with no entry: nothing to check.
  IF hold.state <> 'captured' AND entry IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT count(*),
         count(*) FILTER (WHERE account_id = hold.payer_account_id AND direction = 'debit'
                            AND amount_minor = hold.captured_minor),
         count(*) FILTER (WHERE account_id = hold.receiver_account_id AND direction = 'credit'
                            AND amount_minor = hold.captured_minor)
    INTO line_count, payer_lines, receiver_lines
    FROM ledger.postings
   WHERE entry_id = entry;

  -- One line each way. Two payer lines can't stand in for a payer and a receiver line: counted together they
  -- would pass here, though the balance check (LG001) refuses them too.
  IF hold.state <> 'captured' OR entry IS NULL OR line_count <> 2 OR payer_lines <> 1 OR receiver_lines <> 1 THEN
    RAISE EXCEPTION 'hold % (%) and its capture entry do not match: % line(s), % from the payer, % to the receiver',
      target, hold.state, line_count, payer_lines, receiver_lines
      USING ERRCODE = 'LG009';
  END IF;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER holds_capture_matches
  AFTER UPDATE ON ledger.holds
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_capture();
CREATE CONSTRAINT TRIGGER journal_entries_capture_matches
  AFTER INSERT ON ledger.journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_capture();
CREATE CONSTRAINT TRIGGER postings_capture_matches
  AFTER INSERT ON ledger.postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_capture();

-- At commit: a reversal's lines are exactly the original's lines with the sides swapped, compared as two
-- lists of (account, side, amount, how many times). It fires for a new reversal, for a line added to a
-- reversal, and for a line added to an original that already has a reversal. The last case matters when the
-- original and its reversal are made in one transaction and the checks are forced to run early: a line added
-- to the original afterwards would otherwise go unchecked.
CREATE FUNCTION ledger.check_reversal_mirrors() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
AS $fn$
DECLARE
  touched uuid;
  pair record;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    touched := NEW.id;
  ELSE
    touched := NEW.entry_id;
  END IF;

  -- The touched entry if it's a reversal, and the reversal of the touched entry if it has one.
  FOR pair IN
    SELECT id AS reversal, reverses_entry_id AS original
      FROM ledger.journal_entries
     WHERE (id = touched AND reverses_entry_id IS NOT NULL) OR reverses_entry_id = touched
  LOOP
    IF EXISTS (
      SELECT 1
        FROM (SELECT account_id, direction = 'debit' AS is_debit, amount_minor, count(*) AS n
                FROM ledger.postings WHERE entry_id = pair.reversal
               GROUP BY 1, 2, 3) AS mirror
        FULL JOIN
             (SELECT account_id, direction = 'credit' AS is_debit, amount_minor, count(*) AS n
                FROM ledger.postings WHERE entry_id = pair.original
               GROUP BY 1, 2, 3) AS original
       USING (account_id, is_debit, amount_minor, n)
       WHERE mirror IS NULL OR original IS NULL
    ) THEN
      RAISE EXCEPTION 'reversal % does not mirror entry %: its lines must be the same lines with the sides swapped',
        pair.reversal, pair.original
        USING ERRCODE = 'LG010';
    END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER journal_entries_reversal_mirrors
  AFTER INSERT ON ledger.journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_reversal_mirrors();
CREATE CONSTRAINT TRIGGER postings_reversal_mirrors
  AFTER INSERT ON ledger.postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_reversal_mirrors();

-- Postgres lets every role run a new function. These two only ever run as triggers.
REVOKE EXECUTE ON FUNCTION ledger.check_capture(), ledger.check_reversal_mirrors() FROM PUBLIC;

-- The same cleanup as 0001, with one change: entries now point at holds, so entries are deleted before holds.
-- In the old order, a book with a captured hold failed with 23503, and createBook only logs a failed cleanup,
-- so expired books would have piled up unnoticed. CREATE OR REPLACE keeps the function's grants as they were.
CREATE OR REPLACE FUNCTION ledger.delete_expired_books(max_books integer DEFAULT 50) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  doomed uuid[];
BEGIN
  SELECT coalesce(array_agg(id), '{}') INTO doomed
    FROM (SELECT id FROM ledger.books
           WHERE expires_at <= clock_timestamp()
           ORDER BY expires_at
           LIMIT greatest(max_books, 0)
             FOR UPDATE SKIP LOCKED) AS expired;

  DELETE FROM ledger.idempotency_keys WHERE book_id = ANY (doomed);
  DELETE FROM ledger.postings WHERE book_id = ANY (doomed);
  DELETE FROM ledger.journal_entries WHERE book_id = ANY (doomed);
  DELETE FROM ledger.holds WHERE book_id = ANY (doomed);
  DELETE FROM ledger.account_balances WHERE book_id = ANY (doomed);
  DELETE FROM ledger.accounts WHERE book_id = ANY (doomed);
  DELETE FROM ledger.books WHERE id = ANY (doomed);
  RETURN cardinality(doomed);
END
$fn$;
