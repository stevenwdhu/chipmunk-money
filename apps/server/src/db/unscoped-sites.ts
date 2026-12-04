/**
 * Every place that runs with every ledger in scope (`allLedgers` in scope.ts): its SQL isn't pin
 * checked, and its writes may touch any ledger's rows. Each is here with why it needs to be, so
 * the list is the whole of what to review. A test keeps it equal to the calls in the source.
 */
export const UNSCOPED_SITES = {
  'ledger counts': {
    file: 'src/storage.ts',
    why: "The ledger list shows each ledger's accounts and transactions, counted for all of them in one grouped query.",
  },
  'seed the shared category list': {
    file: 'src/storage.ts',
    why: 'The shared list belongs to no ledger (ledger_id is null), so its rows are written with every ledger in scope.',
  },
  'the shared category list': {
    file: 'src/services/catalog.ts',
    why: "The shared list's rows belong to no ledger (ledger_id is null): App settings edits, reading it, and a ledger joining it (which can add to it). Deleting or merging a shared category also clears it from every ledger's transactions in the same transaction.",
  },
  'bank links': {
    file: 'src/services/bank/service.ts',
    why: "A bank connection is app-wide and its accounts can feed accounts in different ledgers: each link shows its account's home ledger, which a shared account syncs into (the ledgers it's shared with don't count as where it is).",
  },
  'one account in every ledger': {
    file: 'src/services/account-rows.ts',
    why: "A shared account is held by its home and the ledgers it's shared with, so its parts, its total, its own facts and the ledgers that have it are read by account, across those ledgers. One private wrapper makes the call for every read of the module. Sums, counts and names leave it, and the account's rows, with the ledger that holds each, leave it for the bank code (what a sync matches against and a switch pairs), a CSV import's duplicate check, the all-ledgers list and a split payment's rows (which splits.ts writes each through the context of the ledger that holds it) only. Of those, only a switch's review and the all-ledgers list show another ledger's rows: the review to a caller allowed in every ledger that has the account, and the list only the rows of the ledgers its caller may use, with balances that count those ledgers only. A transfer whose two sides two ledgers hold is read here too: where a record is (its ledger, its account and the record it names), and which records of other ledgers name a ledger's rows. The ledger and the account's name reach a response only for a caller allowed in that ledger, and each side is written through its own ledger's context. So is a refund or payback link whose two records two ledgers hold: the link, with each record's id and ledger, of which another ledger's reach a response only for a caller allowed there. The reads a bank or a CSV matches against also cover the rows a ledger kept on an account split off from it, which a sync never changes.",
  },
  'full backup': {
    file: 'src/storage.ts',
    why: 'The full backup is the whole database, every ledger included.',
  },
} as const satisfies Record<string, { file: string; why: string }>

export type UnscopedReason = keyof typeof UNSCOPED_SITES
