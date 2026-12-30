-- The ledger's tables, the app's role and the rules the database enforces on its own.
--
-- Two roles. The one running this file owns every table and function. The app connects as ledger_app,
-- which can add rows but can't write a balance, edit history or delete anything. A bug in the app can
-- ask for something wrong. The database still refuses it.
--
-- Custom error codes, so the API can tell the reasons apart without reading messages:
--   LG001  an entry has fewer than two lines, or its debits and credits differ (checked at commit)
--   LG002  a line was added to an entry made in an earlier transaction
--   LG003  a reversal points at another reversal
--   LG004  a hold moved to a state it can't reach
--   LG005  a hold's amount, wallets, expiry or book changed
--   LG006  a hold was captured or released after its expiry, or expired before it
--   LG007  a hold names an account that is not a wallet
--   LG008  an idempotency key's saved response was changed

-- ledger_app has no LOGIN and no password. Both are added by hand on the server, never in a file.
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ledger_app') THEN
    CREATE ROLE ledger_app NOLOGIN;
  END IF;
END
$role$;

CREATE SCHEMA ledger;
GRANT USAGE ON SCHEMA ledger TO ledger_app;

CREATE TYPE ledger.account_type AS ENUM ('wallet', 'cash_at_bank');
CREATE TYPE ledger.side AS ENUM ('debit', 'credit');
CREATE TYPE ledger.entry_kind AS ENUM ('deposit', 'transfer', 'payout', 'capture', 'reversal');
CREATE TYPE ledger.hold_state AS ENUM ('active', 'captured', 'released', 'expired');

-- One private demo ledger per visitor. The database sets both times, so the app can't keep a book
-- alive for ever.
CREATE TABLE ledger.books (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);

CREATE TABLE ledger.accounts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  book_id uuid NOT NULL REFERENCES ledger.books (id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  type ledger.account_type NOT NULL,
  -- Wallets are money owed to customers, so they grow on the credit side. Cash at bank grows on the debit side.
  normal_side ledger.side NOT NULL GENERATED ALWAYS AS (
    CASE type WHEN 'wallet' THEN 'credit'::ledger.side ELSE 'debit'::ledger.side END
  ) STORED,
  currency char(3) NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Every foreign key below names the book as well as the row, so nothing can point into another book.
  UNIQUE (book_id, id)
);

-- One row per account, made by the database when the account is made. Only the triggers below change
-- posted_minor and held_minor.
CREATE TABLE ledger.account_balances (
  account_id uuid PRIMARY KEY,
  book_id uuid NOT NULL,
  posted_minor bigint NOT NULL DEFAULT 0,
  held_minor bigint NOT NULL DEFAULT 0,
  allow_negative boolean NOT NULL,
  -- Nothing reads this. It exists because SELECT ... FOR UPDATE needs UPDATE rights on at least one column.
  lock_token bigint,
  FOREIGN KEY (book_id, account_id) REFERENCES ledger.accounts (book_id, id),
  -- Two wrong numbers can cancel out: posted -5,000 and held -5,000 still give 0 available. So held is
  -- checked on its own as well as in the difference.
  CONSTRAINT account_balances_held_not_negative CHECK (held_minor >= 0),
  CONSTRAINT account_balances_available_not_negative CHECK (allow_negative OR posted_minor - held_minor >= 0)
);

CREATE TABLE ledger.journal_entries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  book_id uuid NOT NULL REFERENCES ledger.books (id),
  kind ledger.entry_kind NOT NULL,
  bank_ref text CHECK (length(bank_ref) BETWEEN 1 AND 64),
  effective_at timestamptz NOT NULL DEFAULT now(),
  reverses_entry_id uuid,
  -- The transaction that made the entry. Lines can only be added in that same transaction.
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (book_id, id),
  -- An entry is reversed at most once.
  CONSTRAINT journal_entries_reversed_once UNIQUE (reverses_entry_id),
  CONSTRAINT journal_entries_reversal_same_book
    FOREIGN KEY (book_id, reverses_entry_id) REFERENCES ledger.journal_entries (book_id, id),
  CONSTRAINT journal_entries_reversal_names_target CHECK ((kind = 'reversal') = (reverses_entry_id IS NOT NULL))
);

CREATE TABLE ledger.postings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  account_id uuid NOT NULL,
  direction ledger.side NOT NULL,
  amount_minor bigint NOT NULL,
  currency char(3) NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  -- Filled in by the trigger: the account's posted balance straight after this line.
  balance_after_minor bigint NOT NULL,
  CONSTRAINT postings_entry_same_book FOREIGN KEY (book_id, entry_id) REFERENCES ledger.journal_entries (book_id, id),
  CONSTRAINT postings_account_same_book FOREIGN KEY (book_id, account_id) REFERENCES ledger.accounts (book_id, id),
  -- 1 kobo to NGN 1 billion (ADR-003), the same range packages/domain checks.
  CONSTRAINT postings_amount_in_range CHECK (amount_minor > 0 AND amount_minor <= 100000000000)
);
CREATE INDEX postings_entry_id ON ledger.postings (entry_id);
CREATE INDEX postings_account_id ON ledger.postings (account_id, id);

-- A hold reserves money on the payer's wallet for a named receiver (ADR-002). It writes no entry.
CREATE TABLE ledger.holds (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  book_id uuid NOT NULL,
  payer_account_id uuid NOT NULL,
  receiver_account_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  captured_minor bigint NOT NULL DEFAULT 0,
  state ledger.hold_state NOT NULL DEFAULT 'active',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (book_id, id),
  CONSTRAINT holds_payer_same_book FOREIGN KEY (book_id, payer_account_id) REFERENCES ledger.accounts (book_id, id),
  CONSTRAINT holds_receiver_same_book
    FOREIGN KEY (book_id, receiver_account_id) REFERENCES ledger.accounts (book_id, id),
  CONSTRAINT holds_two_wallets CHECK (payer_account_id <> receiver_account_id),
  -- The same 1 kobo to NGN 1 billion range as a line.
  CONSTRAINT holds_amount_in_range CHECK (amount_minor > 0 AND amount_minor <= 100000000000),
  -- A captured hold moved between 1 kobo and the whole amount. Any other state moved nothing.
  CONSTRAINT holds_captured_amount CHECK (
    (state = 'captured' AND captured_minor BETWEEN 1 AND amount_minor)
    OR (state <> 'captured' AND captured_minor = 0)
  ),
  CONSTRAINT holds_expire_after_created CHECK (expires_at > created_at)
);
CREATE INDEX holds_payer_active ON ledger.holds (payer_account_id) WHERE state = 'active';

CREATE TABLE ledger.idempotency_keys (
  book_id uuid NOT NULL REFERENCES ledger.books (id),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, key)
);

-- ---------------------------------------------------------------------------------------------------
-- Triggers. Each one that writes a balance runs as the owner (SECURITY DEFINER), with an empty
-- search_path and every name written out in full. Without the empty search_path, a caller could put a
-- table of their own called account_balances earlier on the path and the trigger would write to it.
-- The read-only checks run as the caller, who can already read everything they look at.
-- ---------------------------------------------------------------------------------------------------

-- A new account gets its balance row at zero. The app can't insert one that already says NGN 1 million.
CREATE FUNCTION ledger.create_balance_row() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  INSERT INTO ledger.account_balances (account_id, book_id, allow_negative)
  VALUES (NEW.id, NEW.book_id, NEW.type = 'cash_at_bank');
  RETURN NULL;
END
$fn$;
CREATE TRIGGER accounts_create_balance_row
  AFTER INSERT ON ledger.accounts
  FOR EACH ROW EXECUTE FUNCTION ledger.create_balance_row();

-- A reversal may not point at another reversal. The unique constraint already stops a second reversal.
CREATE FUNCTION ledger.check_reversal_target() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
AS $fn$
DECLARE
  target_kind ledger.entry_kind;
BEGIN
  IF NEW.reverses_entry_id IS NOT NULL THEN
    SELECT kind INTO target_kind FROM ledger.journal_entries WHERE id = NEW.reverses_entry_id;
    IF target_kind = 'reversal' THEN
      RAISE EXCEPTION 'entry % is itself a reversal, and a reversal cannot be reversed', NEW.reverses_entry_id
        USING ERRCODE = 'LG003';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER journal_entries_check_reversal_target
  BEFORE INSERT ON ledger.journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger.check_reversal_target();

-- Each line moves its account's posted balance and records the balance after it. A line on the
-- account's normal side grows it, and the other side shrinks it. The balance CHECK refuses an overdraft
-- here, the moment the line is written.
CREATE FUNCTION ledger.apply_posting() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  entry_xid xid8;
  account_side ledger.side;
BEGIN
  -- A line can only join an entry made in this same transaction. Otherwise a balanced pair could be
  -- slipped into an old, closed entry. pg_current_xact_id() is the top-level transaction, so a line
  -- written after a savepoint still counts as the same transaction.
  SELECT created_xid INTO entry_xid FROM ledger.journal_entries WHERE id = NEW.entry_id;
  IF entry_xid IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'entry % was made in an earlier transaction and is closed to new lines', NEW.entry_id
      USING ERRCODE = 'LG002';
  END IF;

  -- The row's own CHECK runs only after this trigger. Without this, a line over the cap from a wallet
  -- would be refused as an overdraft instead of for its amount.
  IF NOT (NEW.amount_minor > 0 AND NEW.amount_minor <= 100000000000) THEN
    RAISE EXCEPTION 'line amount % is outside 1 kobo to NGN 1 billion', NEW.amount_minor
      USING ERRCODE = 'check_violation', CONSTRAINT = 'postings_amount_in_range';
  END IF;

  SELECT normal_side INTO account_side FROM ledger.accounts WHERE id = NEW.account_id;

  UPDATE ledger.account_balances
     SET posted_minor = posted_minor + CASE WHEN NEW.direction = account_side THEN NEW.amount_minor
                                            ELSE -NEW.amount_minor END
   WHERE account_id = NEW.account_id
  RETURNING posted_minor INTO NEW.balance_after_minor;

  RETURN NEW;
END
$fn$;
CREATE TRIGGER postings_apply
  BEFORE INSERT ON ledger.postings
  FOR EACH ROW EXECUTE FUNCTION ledger.apply_posting();

-- At commit, every entry touched in the transaction must have two or more lines whose debits equal its
-- credits. It fires for entries as well as lines, so an entry with no lines at all is caught too.
CREATE FUNCTION ledger.check_entry_balanced() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
AS $fn$
DECLARE
  checked_entry uuid;
  line_count bigint;
  debits numeric;
  credits numeric;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    checked_entry := NEW.id;
  ELSE
    checked_entry := NEW.entry_id;
  END IF;

  SELECT count(*),
         coalesce(sum(amount_minor) FILTER (WHERE direction = 'debit'), 0),
         coalesce(sum(amount_minor) FILTER (WHERE direction = 'credit'), 0)
    INTO line_count, debits, credits
    FROM ledger.postings
   WHERE entry_id = checked_entry;

  IF line_count < 2 THEN
    RAISE EXCEPTION 'entry % has % line(s), and an entry needs at least 2', checked_entry, line_count
      USING ERRCODE = 'LG001';
  END IF;
  IF debits <> credits THEN
    RAISE EXCEPTION 'entry % is unbalanced: debits % and credits %', checked_entry, debits, credits
      USING ERRCODE = 'LG001';
  END IF;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER journal_entries_balanced
  AFTER INSERT ON ledger.journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_entry_balanced();
CREATE CONSTRAINT TRIGGER postings_balanced
  AFTER INSERT ON ledger.postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger.check_entry_balanced();

-- A hold moves held_minor on the payer's wallet when it is placed, and moves it back when it leaves the
-- active state. A hold only goes from active to captured, released or expired, and never back.
CREATE FUNCTION ledger.apply_hold() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM ledger.accounts WHERE id = NEW.payer_account_id AND type = 'wallet')
       OR NOT EXISTS (SELECT 1 FROM ledger.accounts WHERE id = NEW.receiver_account_id AND type = 'wallet') THEN
      RAISE EXCEPTION 'a hold must name two wallets' USING ERRCODE = 'LG007';
    END IF;
    IF NEW.state <> 'active' THEN
      RAISE EXCEPTION 'a new hold must be active, not %', NEW.state USING ERRCODE = 'LG004';
    END IF;
    -- As for lines: refuse an amount out of range for that reason, before it can look like an overdraft.
    IF NOT (NEW.amount_minor > 0 AND NEW.amount_minor <= 100000000000) THEN
      RAISE EXCEPTION 'hold amount % is outside 1 kobo to NGN 1 billion', NEW.amount_minor
        USING ERRCODE = 'check_violation', CONSTRAINT = 'holds_amount_in_range';
    END IF;
    UPDATE ledger.account_balances
       SET held_minor = held_minor + NEW.amount_minor
     WHERE account_id = NEW.payer_account_id;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.id <> OLD.id OR NEW.book_id <> OLD.book_id OR NEW.payer_account_id <> OLD.payer_account_id
     OR NEW.receiver_account_id <> OLD.receiver_account_id OR NEW.amount_minor <> OLD.amount_minor
     OR NEW.expires_at <> OLD.expires_at OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'hold %: only its state and captured amount can change', OLD.id USING ERRCODE = 'LG005';
  END IF;
  -- Every update is a move out of active. Nothing else about a hold can be written.
  IF OLD.state <> 'active' OR NEW.state = 'active' THEN
    RAISE EXCEPTION 'hold % cannot move from % to %', OLD.id, OLD.state, NEW.state USING ERRCODE = 'LG004';
  END IF;
  -- clock_timestamp(), not now(): now() is fixed when the transaction starts, and would miss a hold that
  -- expired while this transaction waited for a lock.
  IF NEW.state IN ('captured', 'released') AND clock_timestamp() >= OLD.expires_at THEN
    RAISE EXCEPTION 'hold % expired at % and can no longer be %', OLD.id, OLD.expires_at, NEW.state
      USING ERRCODE = 'LG006';
  END IF;
  IF NEW.state = 'expired' AND clock_timestamp() < OLD.expires_at THEN
    RAISE EXCEPTION 'hold % does not expire until %', OLD.id, OLD.expires_at USING ERRCODE = 'LG006';
  END IF;

  UPDATE ledger.account_balances
     SET held_minor = held_minor - OLD.amount_minor
   WHERE account_id = OLD.payer_account_id;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER holds_apply
  BEFORE INSERT OR UPDATE ON ledger.holds
  FOR EACH ROW EXECUTE FUNCTION ledger.apply_hold();

-- A saved response is written once. A retry reads it, so changing it later would change history.
CREATE FUNCTION ledger.check_idempotency_response() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
AS $fn$
BEGIN
  IF OLD.response IS NOT NULL AND NEW.response IS DISTINCT FROM OLD.response THEN
    RAISE EXCEPTION 'the saved response for key % has already been written', OLD.key USING ERRCODE = 'LG008';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER idempotency_keys_response_once
  BEFORE UPDATE ON ledger.idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION ledger.check_idempotency_response();

-- The one way anything is deleted: whole demo books, only once they have expired. History inside a
-- live book can't be changed. Returns how many books it removed.
CREATE FUNCTION ledger.delete_expired_books(max_books integer DEFAULT 50) RETURNS integer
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
  DELETE FROM ledger.holds WHERE book_id = ANY (doomed);
  DELETE FROM ledger.journal_entries WHERE book_id = ANY (doomed);
  DELETE FROM ledger.account_balances WHERE book_id = ANY (doomed);
  DELETE FROM ledger.accounts WHERE book_id = ANY (doomed);
  DELETE FROM ledger.books WHERE id = ANY (doomed);
  RETURN cardinality(doomed);
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- What ledger_app may do. Grants are by column, so anything not named here is refused.
-- ---------------------------------------------------------------------------------------------------

-- Postgres lets every role run a new function. Take that away first, then give back only cleanup.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ledger FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.delete_expired_books(integer) TO ledger_app;

GRANT SELECT ON ALL TABLES IN SCHEMA ledger TO ledger_app;

GRANT INSERT (token_hash) ON ledger.books TO ledger_app;
GRANT INSERT (book_id, name, type, currency) ON ledger.accounts TO ledger_app;
GRANT UPDATE (lock_token) ON ledger.account_balances TO ledger_app;
GRANT INSERT (id, book_id, kind, bank_ref, effective_at, reverses_entry_id) ON ledger.journal_entries TO ledger_app;
GRANT INSERT (book_id, entry_id, account_id, direction, amount_minor, currency) ON ledger.postings TO ledger_app;
GRANT INSERT (id, book_id, payer_account_id, receiver_account_id, amount_minor, expires_at) ON ledger.holds TO ledger_app;
GRANT UPDATE (state, captured_minor) ON ledger.holds TO ledger_app;
GRANT INSERT (book_id, key, request_hash, response) ON ledger.idempotency_keys TO ledger_app;
GRANT UPDATE (response) ON ledger.idempotency_keys TO ledger_app;
