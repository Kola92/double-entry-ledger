// The ledger's rules live in this package as pure functions, so they can be tested with no database.
// Step 1 only proves the package builds and loads. The money code arrives in step 2.

/** The one currency the ledger books in. Amounts are whole kobo. */
export const LEDGER_CURRENCY = 'NGN' as const;
export type LedgerCurrency = typeof LEDGER_CURRENCY;
