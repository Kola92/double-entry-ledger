-- Bank statements and reconciliation (ADR-006). A demo book can have several pretend statements, each with
-- mistakes planted in it, and several reconciliation runs against each one. Runs and statements are records:
-- once the transaction that made one commits, nothing can be added to it, changed or deleted.
--
-- New error code:
--   LG011  a line or item was added to a statement or run made in an earlier transaction

-- A movement's bank reference is how the statement finds it, so two entries in a book can't share one.
-- Entries with no reference are left alone: NULLs never clash in a unique index.
CREATE UNIQUE INDEX journal_entries_one_bank_ref ON ledger.journal_entries (book_id, bank_ref);

-- From our side: money into the bank, or out of it. Not debit and credit, which a bank's statement uses the
-- other way round: a deposit is a credit on the statement and a debit on our cash account.
CREATE TYPE ledger.bank_direction AS ENUM ('in', 'out');
CREATE TYPE ledger.recon_type AS ENUM
  ('matched', 'in_transit', 'missing_from_bank', 'missing_from_ledger', 'duplicate_at_bank', 'wrong_amount', 'late');

-- One more table than the design had. Each statement needs its own closing date, seed and the list of what
-- was planted, which the matcher never reads. Only the tests compare the two.
CREATE TABLE ledger.statements (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  book_id uuid NOT NULL REFERENCES ledger.books (id),
  closing_date date NOT NULL,
  seed integer NOT NULL,
  planted jsonb NOT NULL,
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (book_id, id)
);

CREATE TABLE ledger.statement_lines (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  book_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  -- The line's place on the statement, from 1. The planted list names lines by it, because the list is
  -- written with the statement, before the lines have ids.
  line_no integer NOT NULL CHECK (line_no >= 1),
  bank_ref text NOT NULL CHECK (length(bank_ref) BETWEEN 1 AND 64),
  direction ledger.bank_direction NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 100000000000),
  value_date date NOT NULL,
  UNIQUE (book_id, statement_id, id),
  CONSTRAINT statement_lines_line_no_once UNIQUE (statement_id, line_no),
  CONSTRAINT statement_lines_statement_same_book
    FOREIGN KEY (book_id, statement_id) REFERENCES ledger.statements (book_id, id)
);

CREATE TABLE ledger.recon_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Its own key to the book, not only through the statement. It locks the book row before anything else, so the
  -- cleanup skips this book instead of deadlocking with a run that's still being saved.
  book_id uuid NOT NULL REFERENCES ledger.books (id),
  statement_id uuid NOT NULL,
  as_of date NOT NULL,
  status text NOT NULL CHECK (status IN ('clean', 'breaks')),
  ledger_total_minor bigint NOT NULL,
  bank_total_minor bigint NOT NULL,
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (book_id, statement_id, id),
  CONSTRAINT recon_runs_statement_same_book
    FOREIGN KEY (book_id, statement_id) REFERENCES ledger.statements (book_id, id)
);

-- One row per movement or bank line in a run. The database checks each row's shape. It doesn't check that
-- the differences add up to the gap between the totals: the matcher's tests do, and a third copy of that rule
-- in SQL was turned down.
CREATE TABLE ledger.recon_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  run_id uuid NOT NULL,
  type ledger.recon_type NOT NULL,
  entry_id uuid,
  statement_line_id uuid,
  difference_minor bigint NOT NULL,
  CONSTRAINT recon_items_run_same_book
    FOREIGN KEY (book_id, statement_id, run_id) REFERENCES ledger.recon_runs (book_id, statement_id, id),
  CONSTRAINT recon_items_entry_same_book
    FOREIGN KEY (book_id, entry_id) REFERENCES ledger.journal_entries (book_id, id),
  CONSTRAINT recon_items_line_same_statement
    FOREIGN KEY (book_id, statement_id, statement_line_id) REFERENCES ledger.statement_lines (book_id, statement_id, id),
  CONSTRAINT recon_items_entry_once UNIQUE (run_id, entry_id),
  CONSTRAINT recon_items_line_once UNIQUE (run_id, statement_line_id),
  -- Ours alone, the bank's alone, both and different, or both and equal.
  CONSTRAINT recon_items_shape CHECK (CASE
    WHEN type IN ('in_transit', 'missing_from_bank')
      THEN entry_id IS NOT NULL AND statement_line_id IS NULL AND difference_minor <> 0
    WHEN type IN ('missing_from_ledger', 'duplicate_at_bank')
      THEN entry_id IS NULL AND statement_line_id IS NOT NULL AND difference_minor <> 0
    WHEN type = 'wrong_amount'
      THEN entry_id IS NOT NULL AND statement_line_id IS NOT NULL AND difference_minor <> 0
    ELSE entry_id IS NOT NULL AND statement_line_id IS NOT NULL AND difference_minor = 0 END)
);

-- A statement's lines and a run's items join it only in the transaction that made it, as lines do an entry
-- (LG002). Without this, the app could add items to a finished run, which is editing it.
CREATE FUNCTION ledger.check_record_open() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
AS $fn$
DECLARE
  parent text;
  parent_xid xid8;
BEGIN
  -- Each table has its own column, so each branch reads only the one its row has.
  IF TG_TABLE_NAME = 'statement_lines' THEN
    parent := 'statement ' || NEW.statement_id;
    SELECT created_xid INTO parent_xid FROM ledger.statements WHERE id = NEW.statement_id;
  ELSE
    parent := 'run ' || NEW.run_id;
    SELECT created_xid INTO parent_xid FROM ledger.recon_runs WHERE id = NEW.run_id;
  END IF;
  -- A missing parent is left to the foreign key, which reports it properly.
  IF parent_xid IS NOT NULL AND parent_xid <> pg_current_xact_id() THEN
    RAISE EXCEPTION '% was made in an earlier transaction and is closed', parent USING ERRCODE = 'LG011';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER statement_lines_statement_open
  BEFORE INSERT ON ledger.statement_lines
  FOR EACH ROW EXECUTE FUNCTION ledger.check_record_open();
CREATE TRIGGER recon_items_run_open
  BEFORE INSERT ON ledger.recon_items
  FOR EACH ROW EXECUTE FUNCTION ledger.check_record_open();
REVOKE EXECUTE ON FUNCTION ledger.check_record_open() FROM PUBLIC;

-- The app can add and read. It can't edit or delete, and it can't choose created_xid or created_at.
GRANT SELECT ON ledger.statements, ledger.statement_lines, ledger.recon_runs, ledger.recon_items TO ledger_app;
GRANT INSERT (book_id, closing_date, seed, planted) ON ledger.statements TO ledger_app;
GRANT INSERT (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
  ON ledger.statement_lines TO ledger_app;
GRANT INSERT (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor) ON ledger.recon_runs TO ledger_app;
GRANT INSERT (book_id, statement_id, run_id, type, entry_id, statement_line_id, difference_minor)
  ON ledger.recon_items TO ledger_app;

-- The same cleanup as 0002, with the four new tables deleted first: items point at runs, lines and entries,
-- runs and lines point at statements. The old function failed with 23503 on a book with a run in it.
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

  DELETE FROM ledger.recon_items WHERE book_id = ANY (doomed);
  DELETE FROM ledger.recon_runs WHERE book_id = ANY (doomed);
  DELETE FROM ledger.statement_lines WHERE book_id = ANY (doomed);
  DELETE FROM ledger.statements WHERE book_id = ANY (doomed);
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
