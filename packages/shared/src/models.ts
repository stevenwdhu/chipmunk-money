import { z } from 'zod'
import {
  CATEGORY_KINDS,
  LEFT_OUT_REASONS,
  COUNTING,
  ACCOUNT_TYPE_VALUES,
  AI_KINDS,
  BANK_PROVIDERS,
  CADENCE_VALUES,
  CATEGORY_SOURCES,
  LINK_KINDS,
  PAYEE_NAME_MATCHES,
  PAYEE_NAME_RULE_KINDS,
  PLAID_ENVIRONMENTS,
  TRANSACTION_COLUMNS,
} from './constants'
import { reportSpecSchema } from './filters'
import { columnMappingSchema } from './schemas'

/**
 * Response shapes returned by the API. Each is a Zod schema (used for the OpenAPI spec and the
 * response tests) and a type of the same name. Schemas with an `id` show up as named models in
 * the API docs.
 */

const date = z.string().meta({ format: 'date', description: 'A date (YYYY-MM-DD) in the app’s time zone.', examples: ['2026-10-03'] })
const month = z.string().meta({ description: 'A month (YYYY-MM).', examples: ['2026-10'] })
const timestamp = z.string().meta({ format: 'date-time' })
const minor = z.number().int().meta({ description: 'Money in minor units (cents). Negative is money out.' })
const id = z.number().int()

// Institutions & accounts ----------------------------------------------------

export const institutionSchema = z
  .object({
    id,
    name: z.string(),
    sort: z.number().int(),
    accountCount: z.number().int().describe('Archived accounts included.'),
  })
  .meta({ id: 'Institution' })
export type Institution = z.output<typeof institutionSchema>


export const accountBankSchema = z
  .object({
    connectionId: z.string(),
    bankAccountId: z.string(),
    provider: z.enum(BANK_PROVIDERS),
    institution: z.string().nullable(),
    name: z.string().describe('The account’s name at the bank.'),
    syncFrom: date.nullable().describe('Its transactions before this date are never imported. Null: no limit.'),
    lastSyncedAt: timestamp.nullable(),
    error: z.string().nullable(),
    balanceMinor: minor.nullable().describe('The balance the bank reported on the last sync.'),
    balanceDate: timestamp.nullable(),
  })
  .describe('Where this account syncs from, if it’s linked to a bank.')

const ledgerRef = z.object({ slug: z.string(), name: z.string() })

export const accountSharingBlockSchema = z
  .object({
    home: ledgerRef.describe('The ledger new transactions from sync and CSV go to, and where the account’s settings are changed.'),
    isHome: z.boolean().describe('Whether this ledger is the home.'),
    opening: ledgerRef.describe('The ledger whose balance on the account carries its opening balance and recorded balances.'),
    ledgers: z.array(ledgerRef).describe('Every ledger that has the account, the home first.'),
    totalBalanceMinor: minor.describe(
      'The account’s balance across every ledger that has it: for a synced account, the bank’s. For an API key limited to some ledgers, across the ledgers it can use only.',
    ),
  })
  .describe('How the account is shared between ledgers, or null when only this ledger has it. Each ledger’s `balanceMinor` is what it holds of the account.')

export const accountSchema = z
  .object({
    id,
    name: z.string(),
    type: z.enum(ACCOUNT_TYPE_VALUES),
    currency: z.string(),
    openingBalanceMinor: minor,
    openingDate: date.nullable(),
    institutionId: id,
    institution: z.string().describe('The institution’s name.'),
    notes: z.string().nullable(),
    archived: z.boolean(),
    sort: z.number().int(),
    isLiability: z.boolean(),
    balanceMinor: minor,
    monthMinor: minor.describe(
      'This month’s transactions so far that count in totals: no transfer inside the ledger and nothing excluded. For a credit card, this month’s spending (negative).',
    ),
    balanceAsOf: date.nullable().describe('Date of the latest recorded balance (by hand, or the bank’s for a synced investment, loan or property).'),
    transactionCount: z.number().int(),
    importMapping: columnMappingSchema.nullable().describe('The CSV column mapping remembered from the last import.'),
    bank: accountBankSchema.nullable().describe('Where this account syncs from, if it’s linked to a bank. Null in a ledger the account is shared with: it syncs into its home.'),
    sharing: accountSharingBlockSchema.nullable(),
  })
  .meta({ id: 'Account' })
export type Account = z.output<typeof accountSchema>

const ledgerPart = ledgerRef.extend({
  archived: z.boolean().describe('Whether the ledger is archived.'),
  transactionCount: z
    .number()
    .int()
    .nullable()
    .describe('The transactions it holds on the account, deleted ones left out. Null for a ledger the API key can’t use.'),
  balanceMinor: minor
    .nullable()
    .describe('Its balance on the account: what it holds, and for the opening ledger also the opening balance and recorded balances. Null for a ledger the API key can’t use.'),
})

export const accountSharingSchema = z
  .object({
    accountId: id,
    home: ledgerPart,
    opening: ledgerRef,
    members: z.array(ledgerPart).describe('The other ledgers the account is shared with. Empty when it isn’t shared.'),
    totalBalanceMinor: minor.describe('The sum of every ledger’s balance on the account. For an API key limited to some ledgers, of the ledgers it can use only.'),
  })
  .meta({ id: 'AccountSharing' })
export type AccountSharing = z.output<typeof accountSharingSchema>

/** A recurring item that went to another ledger with its payments. */
const movedRecurringItemSchema = z.object({
  itemId: id.describe('Its id in the ledger it left.'),
  item: z.string().describe('Its name, or its payee.'),
  payments: z.number().int().describe('Its payments that moved: the ones asked for and the rest of them.'),
  left: z
    .number()
    .int()
    .describe(
      'Its payments that didn’t move (on an account the other ledger doesn’t have, part of a split, or when a whole account moved, on another account). With any, the item also stays where it was, with those: it is active in the ledger that holds its newest payment and ended in the other (`staysActive`).',
    ),
  staysActive: z
    .boolean()
    .describe(
      'With `left`: the item stays active in the ledger it was in, which holds its newest payment (or, when the newest of each are of one date, more payments), and the one in the other ledger is ended. False when it is active in the ledger its payments went to, and ended where it was. An item that was ended already stays ended in both.',
    ),
  joined: z.boolean().describe('The other ledger had an active recurring item for the payee already (or, with none active, one it ended, which is active again), and the payments are all that one’s. Otherwise the other ledger had no active item for the payee, and the item is there as it was. With an active one that couldn’t take every payment, or would give up one of its own for the same due date, or when either is an instalment plan, the move is refused (400).'),
})

const leftSplitSchema = z.object({
  done: z
    .enum(['detachedSplit', 'droppedShare', 'detachedShare'])
    .describe(
      '`detachedSplit`: a payment the leaving ledger holds, whose split rows are ordinary transactions now, each where it is. `droppedShare`: its share of another ledger’s payment went back to that ledger. `detachedShare`: its share is an ordinary transaction of its own now, and so is what the payment’s holder gave for it.',
    ),
  holder: ledgerRef.describe('The ledger that holds the payment.'),
  date,
  paymentMinor: minor.describe('The payment’s amount.'),
  amountMinor: minor.describe('The leaving ledger’s share, or what it gave the others of a payment it holds, as a positive number.'),
  currency: z.string(),
})

const sharingLeftSchema = z.object({
  ledger: ledgerRef,
  rows: z.enum(['home', 'keep']).nullable().describe('What was said of its transactions on the account, or null when it had none.'),
  moved: z.number().int().describe('Transactions it moved to the home: with `keep`, its pending ones with a bank id, which the bank will post again.'),
  sentAsDeleted: z
    .number()
    .int()
    .describe('Deleted transactions it sent to the home, still deleted. Each keeps its transfer, its refund and payback links and its category (the home’s category of the same name), so restoring it there brings them back.'),
  kept: z.number().int().describe('With `keep`: its transactions now on its own account, deleted ones included.'),
  account: z
    .object({ id, name: z.string(), balanceMinor: minor })
    .nullable()
    .describe('With `keep`: the manual account made for them in that ledger, with its balance. Null otherwise.'),
  recurringItems: z.number().int().describe('Its recurring items that stay in it and were on the account: on no account now, or with `keep` on its own account.'),
  recurringItemsMoved: z
    .array(movedRecurringItemSchema)
    .describe('When the account moves to another ledger: the recurring items that went to the home with their payments, as a move of transactions answers them. Empty otherwise.'),
  transfers: z
    .number()
    .int()
    .describe('The transfers its transactions that went to the home are a side of, deleted ones included. All are kept: each record still names its other side, across the two ledgers when they hold one side each.'),
  links: z
    .number()
    .int()
    .describe('The refund and payback links of its transactions that went to the home, deleted ones included. All are kept, with their amounts: one whose two records are then in two ledgers counts in the ledger of the purchase or bill.'),
  recategorized: z.number().int().describe('Its transactions that went to the home whose category there isn’t the one they had (by name), or that have none there.'),
  recategorizedFrom: z.array(z.string()).describe('The categories those had in the ledger they left, by name, each once.'),
  matched: z
    .object({ refunds: z.number().int(), transfers: z.number().int(), payments: z.number().int(), cleared: z.number().int() })
    .describe('What the home’s matching found among the transactions that came, as a move of transactions answers it (`matched`): refunds and transfers it linked, and card payments it marked as looking like a transfer.'),
  waiting: z
    .number()
    .int()
    .describe('Its transfers that were waiting for their other side and no longer do, because the account they named and the record are no longer in one ledger. They keep their transfer category.'),
  importBatches: z.number().int().describe('Its imports into the account (it has some only if it was the home once), which go.'),
  splits: z.array(leftSplitSchema).describe('The split payments it took part in, let go of before its transactions went.'),
})

export const sharingChangeSchema = z
  .object({
    dryRun: z.boolean(),
    sharing: accountSharingSchema.describe('The sharing afterwards, as the home (the new one, after a home change) has it.'),
    added: z.array(ledgerRef).describe('The ledgers the account is now shared with too. Nothing moved, so no balance changed.'),
    home: z.object({ from: ledgerRef, to: ledgerRef }).nullable().describe('The home change, or null when the home stays.'),
    removed: z.array(sharingLeftSchema).describe('The ledgers that no longer have the account, each with what happened to what it had on it.'),
    opening: z
      .object({
        from: ledgerRef,
        to: ledgerRef,
        baseMinor: minor.describe('What the opening balance and recorded balances alone add to the home’s balance on the account today, before the leaving ledger’s transactions come home.'),
      })
      .nullable()
      .describe('The opening balance and recorded balances going to the home, because the ledger that carried them left. Null otherwise.'),
    parts: z
      .object({ before: z.record(z.string(), minor), after: z.record(z.string(), minor) })
      .describe('Each ledger’s balance on the account today, by slug, before and after. A ledger that left has none after, and a ledger the API key can’t use has neither.'),
    notices: z.array(z.string()).describe('What to tell the owner about it, in words.'),
  })
  .meta({ id: 'SharingChange' })
  .describe('What a change to how an account is shared did, or with `dryRun` would do.')
export type SharingChange = z.output<typeof sharingChangeSchema>

export const balanceSnapshotSchema = z
  .object({ id, date, balanceMinor: minor, source: z.enum(['manual', 'sync']) })
  .meta({ id: 'BalanceSnapshot' })
export type BalanceSnapshot = z.output<typeof balanceSnapshotSchema>

export const balancePointSchema = z
  .object({
    date,
    balanceMinor: minor,
    monthMinor: minor.describe(
      'The month’s transactions up to this date that count in totals: no transfer inside the ledger and nothing excluded. For a credit card, that month’s spending.',
    ),
  })
  .meta({ id: 'BalancePoint' })
export type BalancePoint = z.output<typeof balancePointSchema>

// Categories & tags --------------------------------------------------------

export const categoryGroupSchema = z
  .object({ id, name: z.string(), color: z.string().describe('Its categories show in this colour; they have none of their own.'), sort: z.number().int() })
  .meta({ id: 'CategoryGroup' })
export type CategoryGroup = z.output<typeof categoryGroupSchema>

export const categorySchema = z
  .object({
    id,
    groupId: id.nullable(),
    name: z.string(),
    kind: z
      .enum(CATEGORY_KINDS)
      .describe('What it is for: `expense`, `income`, or `transfer` (money moving between two of your accounts).'),
    isIncome: z.boolean().describe('`kind` is `income`.'),
    excludeFromTotals: z
      .boolean()
      .describe('Exclude from totals is on: its records are left out of spending and income, unless one is set to count (`counting: include`). On by default for a transfer category, off for the others. It no longer says the kind: read `kind`.'),
    labelIds: z.array(id).describe('Your labels on this category (see `labels` in the category list).'),
    archived: z.boolean().describe('Turned off in this ledger: not offered when you categorize. Always false in the shared list.'),
    sort: z.number().int(),
    transactionCount: z
      .number()
      .int()
      .optional()
      .describe('Transactions that use it: in this ledger, or (in the shared list) across the ledgers that use the shared list.'),
  })
  .meta({ id: 'Category' })
export type Category = z.output<typeof categorySchema>

export const categoryMergeResultSchema = z
  .object({
    into: categorySchema,
    transactions: z.number().int().describe('Transactions moved over (not counting deleted ones).'),
    recurring: z.number().int().describe('Recurring payments moved over.'),
  })
  .meta({ id: 'CategoryMergeResult' })
export type CategoryMergeResult = z.output<typeof categoryMergeResultSchema>

export const labelSchema = z
  .object({
    id,
    name: z.string(),
    color: z.string(),
    sort: z.number().int(),
    categoryCount: z.number().int().describe('Categories with this label.'),
  })
  .meta({ id: 'Label' })
  .describe('Your own way to sort categories across the groups, such as needs and wants. A category can have several labels.')
export type Label = z.output<typeof labelSchema>

export const categoryListSchema = z
  .object({
    groups: z.array(categoryGroupSchema),
    categories: z.array(categorySchema),
    labels: z.array(labelSchema),
    shared: z.boolean().optional().describe('In a ledger’s list: it uses the shared list (App settings) rather than its own.'),
  })
  .meta({ id: 'CategoryList' })
export type CategoryList = z.output<typeof categoryListSchema>

export const categoryJoinItemSchema = z
  .object({
    id,
    name: z.string(),
    group: z.string().nullable(),
    transactionCount: z.number().int(),
    suggestion: id.nullable().describe('A shared category that seems to fit, to match it with.'),
  })
  .meta({ id: 'CategoryJoinItem' })
  .describe('One of a ledger’s own categories that the shared list doesn’t have by name.')
export type CategoryJoinItem = z.output<typeof categoryJoinItemSchema>

// Payees ---------------------------------------------------------------------

export const payeeRuleSchema = z
  .object({
    payeeKey: z.string(),
    payee: z.string().describe('Its name for display, from its newest transaction (“A&W Restaurants”).'),
    mode: z.enum(['always', 'review']),
    categoryId: id.nullable().describe('For `always`: the category it’s set to.'),
    transactionCount: z.number().int(),
    updatedAt: timestamp,
  })
  .meta({ id: 'PayeeRule' })
  .describe('What you chose for a payee: always one category, or always review it yourself. Payees without one ask each time.')
export type PayeeRule = z.output<typeof payeeRuleSchema>

export const reviewRuleSchema = z
  .object({ id, pattern: z.string().describe('The text looked for in a payee as the bank or the file sent it, whatever its case.'), createdAt: timestamp })
  .meta({ id: 'ReviewRule' })
  .describe(
    'A review rule of the ledger: a record from a bank or a file whose payee has this text in it is left for you. It gets no category, no suggestion and no “looks like a transfer” mark, AI isn’t asked about it, and it is never linked as a transfer or a refund by itself.',
  )
export type ReviewRule = z.output<typeof reviewRuleSchema>

export const payeeNameRuleSchema = z
  .object({
    id,
    kind: z.enum(PAYEE_NAME_RULE_KINDS).describe('`same`: names that are one payee. `regex`: a pattern on the payee as sent.'),
    match: z.enum(PAYEE_NAME_MATCHES).nullable().describe('For `same`: a payee fits a pattern when it `is` it, `starts` with it or `contains` it.'),
    patterns: z.array(z.string()).describe('`same`: the names that are this payee. `regex`: one pattern.'),
    name: z.string().nullable().describe('`same`: the payee’s name. `regex`: what it becomes ($1: what the first group caught).'),
    enabled: z.boolean(),
    transactionCount: z.number().int().describe('Transactions it names, in every ledger.'),
    updatedAt: timestamp,
  })
  .meta({ id: 'PayeeNameRule' })
  .describe('One of your rules for what payees are called, in every ledger. They apply before AI tidying, in order.')
export type PayeeNameRule = z.output<typeof payeeNameRuleSchema>

export const payeeTidyNameSchema = z
  .object({
    original: z.string().describe('The payee as the bank or file sent it.'),
    tidied: z.string().describe('What AI tidying called it.'),
    name: z.string().describe('What it’s called: by your rule when one names it, else what AI tidying called it.'),
    ruleId: id.nullable().describe('Your payee name rule that names it.'),
    transactions: z.number().int().describe('Transactions with this payee, in every ledger.'),
    updatedAt: timestamp,
  })
  .meta({ id: 'PayeeTidyName' })
export type PayeeTidyName = z.output<typeof payeeTidyNameSchema>

export const payeeTidyStatusSchema = z
  .object({
    enabled: z.boolean().describe('AI tidying names payees (your rules still come first).'),
    available: z.boolean().describe('An AI provider is set up to do it.'),
    running: z.boolean().describe('Payees are being tidied in the background.'),
    done: z.number().int().describe('Payees tidied so far in this run.'),
    total: z.number().int().describe('Payees this run is tidying.'),
    error: z.string().nullable().describe('Why the last batch failed, if it did.'),
    names: z.array(payeeTidyNameSchema).describe('Every payee AI tidying has named, in alphabetical order of the payee as sent.'),
  })
  .meta({ id: 'PayeeTidyStatus' })
export type PayeeTidyStatus = z.output<typeof payeeTidyStatusSchema>

export const payeeTidyPreviewSchema = z
  .object({
    samples: z.array(z.object({ original: z.string().describe('The payee as sent.'), tidied: z.string().describe('What AI tidying calls it.') })),
    page: z.number().int().describe('Which batch of 20 this is, from 0: the messiest and most used payees first.'),
    total: z.number().int().describe('Payees there are, in every ledger.'),
  })
  .meta({ id: 'PayeeTidyPreview' })
  .describe('A batch of payees AI tidying named, to see what it does before it names the rest.')
export type PayeeTidyPreview = z.output<typeof payeeTidyPreviewSchema>

export const payeeNamePreviewSchema = z
  .object({
    transactions: z.number().int().describe('Transactions whose payee name changes.'),
    changes: z
      .array(z.object({ from: z.string(), to: z.string(), payees: z.array(z.string()).describe('A few of the payees as sent.'), transactions: z.number().int() }))
      .describe('Each name that changes, and what to: the most transactions first, up to 50.'),
  })
  .meta({ id: 'PayeeNamePreview' })
  .describe('What payee names a change to the rules makes, before it’s saved.')
export type PayeeNamePreview = z.output<typeof payeeNamePreviewSchema>

export const payeeChoiceSchema = z
  .object({
    payeeKey: z.string(),
    mode: z.enum(['always', 'ask', 'review']),
    categoryId: id.nullable(),
    pending: z.number().int().describe('Transactions `always` (with the category asked about) sets: ones waiting for review or uncategorized.'),
  })
  .meta({ id: 'PayeeChoice' })
export type PayeeChoice = z.output<typeof payeeChoiceSchema>

export const tagSchema = z.object({ id, name: z.string(), color: z.string().nullable() }).meta({ id: 'Tag' })
export type Tag = z.output<typeof tagSchema>

export const tagWithCountSchema = tagSchema
  .extend({ count: z.number().int().describe('Transactions with this tag.') })
  .meta({ id: 'TagWithCount' })
export type TagWithCount = z.output<typeof tagWithCountSchema>

// Transactions -------------------------------------------------------------

export const transactionLinkSchema = z
  .object({
    id,
    kind: z.enum(LINK_KINDS).describe('`refund`: money back from the merchant. `payback`: someone paying you back their share of a bill you paid.'),
    transactionId: id
      .nullable()
      .describe(
        'The other side: for money in, the purchase or bill it pays back. For money out, money in that pays it back. It can be a record another ledger holds (`ledger`): one of the two moved there, or they were linked across the two ledgers. Null when it is in a ledger this key can’t use: then only the link and its amount are told.',
      ),
    amountMinor: minor.describe('How much of the money in goes to that purchase or bill, as a positive number.'),
    ledger: z
      .object({ slug: z.string(), name: z.string() })
      .nullable()
      .describe(
        'The ledger that holds the other side, when it isn’t this one: read that record through that ledger. The link counts in the ledger of the purchase or bill, where its category’s spending goes down, and the linked part of the money in is no income in its own ledger. Null when the other side is in this ledger, and when it is in a ledger this key can’t use.',
      ),
  })
  .meta({ id: 'TransactionLink' })
export type TransactionLink = z.output<typeof transactionLinkSchema>

export const transactionSplitShareSchema = z
  .object({
    ledger: ledgerRef.describe('The ledger it’s given to.'),
    amountMinor: minor.describe('What that ledger counts as paid onto the account, as a positive number.'),
  })
  .meta({ id: 'TransactionSplitShare' })
export type TransactionSplitShare = z.output<typeof transactionSplitShareSchema>

export const transactionSplitSchema = z
  .discriminatedUnion('part', [
    z.object({
      part: z.literal('payment'),
      keptMinor: minor.describe(
        'What this ledger keeps of the payment: its amount less the shares. Below zero when the bank changed the payment’s amount and the shares are more than the payment now.',
      ),
      shares: z.array(transactionSplitShareSchema).describe('What each other ledger gets of it.'),
    }),
    z.object({
      part: z.literal('given'),
      shares: z.array(transactionSplitShareSchema).describe('The shares this row gives the other ledgers, of the payment beside it.'),
    }),
    z.object({
      part: z.literal('share'),
      from: ledgerRef.describe('The ledger that holds the payment.'),
    }),
  ])
  .meta({ id: 'TransactionSplit' })
  .describe(
    'A card payment on a shared account split between the ledgers that have it. `payment`: the payment itself, as the bank sent it. `given`: the row beside it, in the same ledger, for everything given to the other ledgers. `share`: another ledger’s share of a payment, as a payment onto the account. Split rows are in a transfer category, and change with the split only.',
  )
export type TransactionSplit = z.output<typeof transactionSplitSchema>

export const transactionPartSchema = z
  .object({
    categoryId: id.nullable().describe('The part’s category, or null when it has none.'),
    amountMinor: minor.describe('The part’s amount, of the transaction’s sign. The parts add up to the transaction’s amount.'),
    note: z.string().nullable(),
  })
  .meta({ id: 'TransactionPart' })
export type TransactionPart = z.output<typeof transactionPartSchema>

export const transactionSchema = z
  .object({
    id,
    accountId: id,
    date,
    amountMinor: minor,
    currency: z.string(),
    payee: z.string().describe('As the bank or file sent it (or as you entered it), never tidied.'),
    payeeKey: z.string().describe('Which payee it is: transactions with the same key are one payee. Made from `payee` by the payee name rules.'),
    payeeName: z.string().describe('What its payee is called: by your payee name rules, or AI tidying (“Walmart” for “Wal-Mart Supercenter#4217”), or as sent.'),
    payeeNameRule: id.nullable().describe('Your payee name rule that named it. Null: AI tidying named it, or it’s as sent.'),
    datetime: z
      .string()
      .nullable()
      .describe('When it happened, when known: local time like `date`, on the same day (YYYY-MM-DDTHH:MM:SS). Orders a day’s transactions; most banks only give the day.'),
    name: z.string().nullable().describe('What it is, like “Suitcase”: its recurring item’s name when it’s a payment of one that has a name, otherwise its own.'),
    categoryId: id.nullable(),
    categorySource: z.enum(CATEGORY_SOURCES).nullable(),
    categoryConfidence: z.number().nullable(),
    needsReview: z.boolean().describe('The category was suggested and is waiting for you to accept or change it.'),
    notes: z.string().nullable(),
    recurringItemId: id.nullable(),
    transferPairId: id.nullable().describe('The other side of a transfer between two of your accounts. With `transferLedger`, a record that ledger holds: read it there.'),
    transferLedger: ledgerRef
      .nullable()
      .describe(
        'The ledger that holds the other side, when it isn’t this one: the transfer is two records, one in each ledger, linked by hand (always `transferMatched`). Each ledger decides for its own side whether it counts (`counted`). Null when the other side is in this ledger, when there is none, and for a key that can’t use that ledger.',
      ),
    transferEntered: z
      .boolean()
      .describe(
        'A transfer entered in the app as one thing: both sides were entered by hand, and the app added the other one. Either side changes the whole (amount, date, status, payee, name, category), deleting one deletes both, and making it an expense or income deletes the other side.',
      ),
    transferMatched: z
      .boolean()
      .describe(
        'A transfer that is two records and a link: a side came from a bank or a file, or two records that were both there got linked. A side from a bank or a file keeps its amount, the two must balance, and unlinking leaves both records as expenses or income with no category. Only a hand-entered side the app added for it is deleted with the link.',
      ),
    transferPairAdded: z
      .boolean()
      .describe('Its other side is a hand-entered record the app added for this transfer. That record is deleted when the transfer ends or this record is deleted. Any other other side stays, with no category.'),
    transferAccountId: id
      .nullable()
      .describe(
        'The other account of a transfer: its other side’s account when it has one, else the account you named. With `transferLedger`, an account of that ledger. Null for anything that isn’t a transfer, and for a key that can’t use the ledger the other side is in.',
      ),
    transferWaiting: z.boolean().describe('It names its other account, and its other side isn’t there yet: it bonds when that record arrives from the bank.'),
    transferFeeMinor: minor.describe('This side’s fee, 0 or more. `amountMinor` counts it: money out is the transfer’s amount plus the fee less the discount, money in is the amount less the fee plus the discount. Reports have no line for it: a side that counts counts its `amountMinor`, fee and discount in it.'),
    transferDiscountMinor: minor.describe('This side’s discount, 0 or more. See `transferFeeMinor`.'),
    notCounted: z.boolean().describe('`counting` is `exclude`: the older way to read it. Always false on a transfer inside the ledger.'),
    counting: z
      .enum(COUNTING)
      .describe(
        '`category`: it follows its category’s Exclude from totals switch. `exclude`: set by hand to be left out of spending and income. `include`: set by hand to count. Always `category` on a transfer inside the ledger.',
      ),
    counted: z
      .boolean()
      .describe(
        'It counts in this ledger’s spending or income, any part or line of it, by `counting`, its category’s switch and the rest of the rules: a transfer inside the ledger, a share of a split payment and a record that looks like a transfer never count. The same for every key.',
      ),
    transferOutside: z
      .boolean()
      .describe(
        'A transfer with an account not in Chipmunk: it is in a transfer category, has no other side and names no account, and isn’t a share of a payment split between ledgers. It follows its category’s Exclude from totals switch, and `counting` sets it by hand.',
      ),
    transferHint: z
      .boolean()
      .describe('It looks like one half of a transfer and has no other side yet. Until you link it, give it a category or say it isn’t one, it has no category and isn’t counted in spending or income.'),
    adjustment: z
      .boolean()
      .describe(
        'A balance adjustment: the record POST /accounts/{id}/balance adds on an account that isn’t shared, for the difference from the account’s balance that day. It has no category, `counting` is always `exclude`, and no report counts it. Its amount is part of its account’s balance. Only its date, amount, name, payee, notes and tags change (400 otherwise). It is never a transfer, a refund or payback, split, or a recurring item’s payment, and no list of candidates offers it. Delete it to take it back.',
      ),
    links: z
      .array(transactionLinkSchema)
      .describe(
        'Refunds and paybacks. For money in, the purchases or bills it pays back: linked in full to one, it takes that one’s category (`categorySource` `linked`), and to several it has none of its own. Reports count each link in its bill’s category, a payback on the bill’s date. For money out, what paid it back.',
      ),
    bankCategory: z.string().nullable().describe('The bank’s own category for it (Plaid’s, e.g. “Transportation › Gas”), when the bank gives one.'),
    status: z.enum(['cleared', 'pending']),
    origin: z.enum(['manual', 'import', 'sync']),
    externalId: z.string().nullable().describe('Your own id for this transaction, unique per account.'),
    correctedAt: timestamp.nullable().describe('When you corrected its amount or date after it came from the bank; syncs leave those alone from then on.'),
    tags: z.array(tagSchema),
    split: transactionSplitSchema.nullable().describe('How it’s split between the ledgers that share its account, or null when it isn’t part of a split.'),
    parts: z
      .array(transactionPartSchema)
      .nullable()
      .describe(
        'Its parts when it’s split into categories, in order, or null. Reports count each part in its own category, with what’s linked to the transaction shared between the parts by their amounts. `categoryId` is then its largest part’s. Not the same as `split`.',
      ),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .meta({ id: 'Transaction' })
export type Transaction = z.output<typeof transactionSchema>

export const bankPayloadSchema = z
  .object({
    id,
    provider: z.enum(BANK_PROVIDERS),
    remoteId: z.string().describe('The provider’s id for the transaction.'),
    event: z.enum(['added', 'changed', 'removed']).describe('Sent as new, sent again with something different, or removed (Plaid).'),
    receivedAt: timestamp,
    payload: z.unknown().describe('Exactly what the provider sent (Plaid’s or SimpleFIN’s JSON).'),
  })
  .meta({ id: 'BankPayload' })
  .describe('What the bank sync service sent for a transaction, as it sent it.')
export type BankPayload = z.output<typeof bankPayloadSchema>

export const pendingCheckSchema = z
  .object({
    outcome: z
      .enum(['posted', 'removed', 'pending', 'unknown'])
      .describe(
        '`posted`: the bank has posted it, and it’s cleared now. `removed`: the bank no longer lists it, and it’s in the trash. `pending`: the bank still lists it as pending. `unknown`: this one couldn’t be judged, and `message` says why.',
      ),
    message: z.string().describe('What happened, as a sentence to show. For `unknown`, why: the bank’s error, or what keeps it from being asked.'),
  })
  .meta({ id: 'PendingCheck' })
  .describe('What checking a pending transaction with the bank found.')
export type PendingCheck = z.output<typeof pendingCheckSchema>

export const transactionListItemSchema = transactionSchema
  .extend({
    balanceAfterMinor: minor
      .nullable()
      .describe(
        'The account’s balance after this transaction, like a bank statement’s running balance. Only when listing one account’s transactions with no filter other than dates; null otherwise.',
      ),
  })
  .meta({ id: 'TransactionListItem' })
export type TransactionListItem = z.output<typeof transactionListItemSchema>

export const transactionPageSchema = z
  .object({
    items: z.array(transactionListItemSchema),
    nextCursor: z.string().nullable().describe('Pass as `cursor` to get the next page. Null on the last page.'),
  })
  .meta({ id: 'TransactionPage' })
export type TransactionPage = z.output<typeof transactionPageSchema>

export const moveResultSchema = z
  .object({
    moved: z.number().int(),
    carried: z.number().int().describe('Refund and payback links whose two records both moved (a purchase with its refund).'),
    links: z
      .array(
        z.object({
          moneyIn: id,
          moneyOut: id.describe('The purchase or bill the money in pays back.'),
          kind: z.enum(LINK_KINDS),
          amountMinor: minor,
          ledger: z.string().describe('The ledger that holds the record that didn’t move, by slug. The ledger they went to when both moved.'),
        }),
      )
      .describe(
        'The refund and payback links of the moved records. All are kept, with their amounts. With the two records in different ledgers afterwards the link counts in the ledger of the purchase or bill (its category’s spending goes down there), the linked part of the money in is no income in its own ledger, and the money in keeps its own category.',
      ),
    recategorized: z.number().int().describe('Moved transactions whose category there isn’t the one they had (by name), or that have none there.'),
    recategorizedFrom: z.array(z.string()).describe('The categories those had in the ledger they left, by name, each once.'),
    recurringDetached: z.number().int().describe('Moved transactions taken off a recurring item that stayed. None in a move you make: the item goes with them (`recurringItems`).'),
    recurringItems: z
      .array(movedRecurringItemSchema)
      .describe('The recurring items that went with their payments. Moving one payment of a recurring item moves all of them, and the item, and `moved` counts them all.'),
    tagsCreated: z.number().int().describe('Tags the ledger they went to didn’t have, added for them.'),
    matched: z
      .object({ refunds: z.number().int(), transfers: z.number().int(), payments: z.number().int(), cleared: z.number().int() })
      .describe('What the matching of the ledger they went to found afterwards, as POST /transactions/match counts it.'),
    transfers: z
      .array(
        z.object({
          id: id.describe('The moved record.'),
          pairId: id.describe('The record that is its other side.'),
          ledger: z.string().describe('The ledger that holds the other side once the move is done, by slug.'),
        }),
      )
      .describe(
        'The transfers the moved records are a side of, each once. All are kept: the two records name each other as before, with their fees and discounts. With the two in different ledgers afterwards it is a matched transfer across ledgers, each side in its own ledger’s transfer category. With both in the ledger they went to it is an ordinary transfer there, an entered one only when both sides moved together and it was one before.',
      ),
    dropped: z
      .object({
        waiting: z
          .array(z.object({ id, accountId: id.describe('The account it was waiting on.') }))
          .describe('Moved transfers that were waiting for their other side on an account the other ledger doesn’t have: they no longer wait there, and keep their transfer category.'),
        recurring: z.array(z.object({ id, itemId: id, item: z.string() })),
      })
      .describe('What the move lets go of, one by one: for a dry run to say before it happens.'),
    dryRun: z.boolean(),
  })
  .meta({ id: 'MoveResult' })
export type MoveResult = z.output<typeof moveResultSchema>

export const splitResultSchema = z
  .object({
    transaction: transactionSchema.describe('The payment, as it is with the split.'),
    keptMinor: minor.describe('What the ledger that holds it keeps: its amount less the shares.'),
    shares: z.array(transactionSplitShareSchema).describe('Each other ledger’s share. Empty when the split was undone.'),
    dryRun: z.boolean(),
  })
  .meta({ id: 'SplitResult' })
export type SplitResult = z.output<typeof splitResultSchema>

export const accountTransactionSplitSchema = z
  .object({
    keptMinor: minor.describe(
      'What the ledger that holds the payment keeps of it: its amount less the shares. Below zero when the shares are more than the payment now.',
    ),
    shares: z.array(transactionSplitShareSchema).describe('What each other ledger gets of it.'),
  })
  .meta({ id: 'AccountTransactionSplit' })
  .describe('A card payment split between the ledgers that have the account: each ledger’s share, as a payment onto the account.')
export type AccountTransactionSplit = z.output<typeof accountTransactionSplitSchema>

export const accountTransactionSchema = z
  .object({
    id,
    ledger: ledgerRef.describe('The ledger that holds it: change it through that ledger’s routes.'),
    here: z.boolean().describe('This ledger holds it.'),
    date,
    datetime: z.string().nullable().describe('When it happened, when known: local time like `date`, on the same day (YYYY-MM-DDTHH:MM:SS).'),
    amountMinor: minor,
    transferFeeMinor: minor.describe('Its fee as a side of a transfer, 0 or more, counted in `amountMinor`.'),
    transferDiscountMinor: minor.describe('Its discount as a side of a transfer, 0 or more, counted in `amountMinor`.'),
    currency: z.string(),
    payee: z.string().describe('As the bank or file sent it (or as it was entered), never tidied.'),
    payeeName: z.string().describe('What its payee is called: by your payee name rules, or AI tidying, or as sent.'),
    name: z.string().nullable().describe('What it is: its recurring item’s name when it’s a payment of one that has a name, otherwise its own.'),
    category: z.string().nullable().describe('Its category’s name in the ledger that holds it. Null when it has none.'),
    categoryColor: z
      .string()
      .nullable()
      .describe('Its category’s colour in the ledger that holds it: its group’s. Null when it has no category, or its category is in no group. The largest part’s when `splitByCategory`.'),
    splitByCategory: z.boolean().describe('It’s split into categories in the ledger that holds it: `category` is its largest part’s, and the transaction there has the parts.'),
    tags: z.array(z.string()).describe('Its tags’ names in the ledger that holds it, in the order a transaction gives them.'),
    transfer: z
      .object({
        account: z.object({ id, name: z.string() }).nullable().describe('The other account.'),
        ledger: ledgerRef.nullable().describe('The ledger that holds the other side: the one that holds this one when both sides are there, or when it waits.'),
      })
      .nullable()
      .describe(
        'For a side of a transfer, linked or waiting on an account you named: where the other side is. Both null for a key that can’t use the ledger the other side is in. Null when it isn’t a transfer.',
      ),
    transaction: transactionSchema.describe(
      'The transaction in full, as GET /transactions/{id} gives it in the ledger that holds it (`ledger`): its ids are that ledger’s.',
    ),
    notes: z.string().nullable(),
    status: z.enum(['cleared', 'pending']),
    origin: z.enum(['manual', 'import', 'sync']),
    split: accountTransactionSplitSchema
      .nullable()
      .describe(
        'How the payment is split between the ledgers, or null when it isn’t. The rows a split adds aren’t listed, since they sum to zero. An API key that can’t use the ledger that holds a payment gets the shares it can use as rows of their own.',
      ),
    balanceAfterMinor: minor.describe(
      'The account’s total balance after this transaction, every ledger’s rows counted, like a bank statement’s running balance. For an API key limited to some ledgers, the balance of the ledgers it can use.',
    ),
  })
  .meta({ id: 'AccountTransaction' })
  .describe('A transaction of a shared account, in whichever ledger holds it, of the ledgers the caller can use.')
export type AccountTransaction = z.output<typeof accountTransactionSchema>

export const accountTransactionPageSchema = z
  .object({
    items: z.array(accountTransactionSchema),
    nextCursor: z.string().nullable().describe('Pass as `cursor` to get the next page. Null on the last page.'),
  })
  .meta({ id: 'AccountTransactionPage' })
export type AccountTransactionPage = z.output<typeof accountTransactionPageSchema>

export const linkCandidateSchema = z
  .object({
    transaction: transactionSchema,
    leftMinor: minor.describe('How much of it is left to link, as a positive number: for a purchase or bill, its amount less what paid it back so far; for money in, what isn’t linked yet.'),
    likely: z.boolean().describe('A refund: from the same or a similar payee. A payback: the amounts fit (one is a whole share of the other, or what’s left matches).'),
    ledger: ledgerRef.nullable().describe('The ledger that holds the record, when it isn’t this one: the transaction is then as that ledger has it (its category and account are that ledger’s). Null for a record of this ledger.'),
  })
  .meta({ id: 'LinkCandidate' })
  .describe('A transaction one could be linked to: a purchase or bill money in pays back, or money in that pays a bill back.')
export type LinkCandidate = z.output<typeof linkCandidateSchema>

export const transferCandidateSchema = z
  .object({
    transaction: transactionSchema,
    ledger: ledgerRef.nullable().describe('The ledger that holds the record, when it isn’t this one. Null for a record of this ledger.'),
    auto: z.boolean().describe('The one the app picks by itself when none is chosen. Never a record another ledger holds.'),
    current: z.boolean().describe('The other side the transaction has now.'),
    exact: z.boolean().describe('Its transfer amount is this transfer’s, or it is the other side the transaction has now. False only with `near`: the amount differs, and `transferPairId` takes it only with a fee or a discount that makes up the difference.'),
  })
  .meta({ id: 'TransferCandidate' })
  .describe('A record that could be a transfer’s other side.')
export type TransferCandidate = z.output<typeof transferCandidateSchema>

export const linkedTransactionSchema = z
  .object({ link: transactionLinkSchema, transaction: transactionSchema })
  .meta({ id: 'LinkedTransaction' })
  .describe('A link and the transaction on its other side.')
export type LinkedTransaction = z.output<typeof linkedTransactionSchema>

const changedFields = z.record(z.string(), z.unknown())

export const bulkResultSchema = z
  .object({
    updated: z.number().int(),
    dryRun: z.boolean(),
    changes: z
      .array(
        z.object({
          id,
          payee: z.string(),
          date,
          amountMinor: minor,
          deleted: z.boolean(),
          before: changedFields.describe('The fields that change, before.'),
          after: changedFields.describe('The fields that change, after.'),
        }),
      )
      .describe('One entry per transaction that changes.'),
  })
  .meta({ id: 'BulkResult' })
export type BulkResult = z.output<typeof bulkResultSchema>

export const categorySuggestionSchema = z
  .object({
    categoryId: id.nullable(),
    source: z.enum(['history', 'fuzzy', 'ai', 'none']),
    confidence: z.number(),
    reason: z.string().describe('Short explanation, e.g. "You picked Groceries 4 times for loblaws".'),
    provider: z.enum(['primary', 'fallback']).optional(),
  })
  .meta({ id: 'CategorySuggestion' })
export type CategorySuggestion = z.output<typeof categorySuggestionSchema>

export const aiJobStatusSchema = z
  .object({
    running: z.boolean(),
    total: z.number().int().describe('Distinct payees to ask about.'),
    done: z.number().int(),
    categorized: z.number().int().describe('Transactions that got a suggested category.'),
    startedAt: timestamp.nullable(),
  })
  .meta({ id: 'AiJobStatus' })
export type AiJobStatus = z.output<typeof aiJobStatusSchema>

// Reports ------------------------------------------------------------------

export const categoryAmountSchema = z
  .object({
    categoryId: id.nullable(),
    name: z.string(),
    color: z.string().describe('Its group’s colour (categories have none of their own).'),
    groupId: id.nullable(),
    groupName: z.string().nullable(),
    amountMinor: minor.describe('Spending as a positive number (or income, for income reports).'),
    count: z.number().int(),
  })
  .meta({ id: 'CategoryAmount' })
export type CategoryAmount = z.output<typeof categoryAmountSchema>

export const monthSummarySchema = z
  .object({
    month,
    from: date,
    to: date,
    spentMinor: minor,
    incomeMinor: minor,
    netMinor: minor,
    savingsRate: z.number().nullable(),
    previousSpentMinor: minor,
    averageSpentMinor: minor.describe('Average spending over the previous three months.'),
    byCategory: z.array(categoryAmountSchema),
    needsReviewCount: z.number().int(),
    transactionCount: z.number().int(),
    uncategorizedCount: z.number().int(),
  })
  .meta({ id: 'MonthSummary' })
export type MonthSummary = z.output<typeof monthSummarySchema>

export const transactionSpanSchema = z
  .object({
    first: date.nullable().describe('The earliest transaction’s date; null when there are none.'),
    last: date.nullable(),
  })
  .meta({ id: 'TransactionSpan' })
export type TransactionSpan = z.output<typeof transactionSpanSchema>

export const transactionDaysSchema = z
  .object({
    days: z.array(
      z.object({
        date,
        count: z.number().int().describe('The transactions the list shows that day, transfers and what’s excluded from totals too.'),
        totalMinor: minor.describe('Their amounts added up, a transfer’s sides left out.'),
        spentMinor: minor,
        incomeMinor: minor,
      }),
    ),
  })
  .meta({ id: 'TransactionDays' })
export type TransactionDays = z.output<typeof transactionDaysSchema>

const amountCount = z.object({ amountMinor: minor, count: z.number().int().describe('Purchases, bills or deposits it comes from.') })
export const filteredOutSchema = amountCount
  .extend({
    amountMinor: minor.describe('Net of refunds and paybacks, as a positive number for spending (it can be negative).'),
    byRule: z.array(amountCount).describe('Each Filter out rule’s own share, in order. Rules can overlap, so these can add up to more than the total.'),
    picked: amountCount.describe('The share of what was picked.'),
  })
  .meta({ id: 'FilteredOut' })
export type FilteredOut = z.output<typeof filteredOutSchema>

export const periodSummarySchema = z
  .object({
    from: date,
    to: date,
    months: z.number().int().describe('Calendar months the period touches, for monthly averages.'),
    incomeMinor: minor,
    spentMinor: minor,
    netMinor: minor,
    income: z.array(categoryAmountSchema),
    expenses: z
      .array(z.object({ groupId: id.nullable(), name: z.string(), amountMinor: minor, categories: z.array(categoryAmountSchema) }))
      .describe('Spending by category group, in the groups’ order; categories without a group come last.'),
    excluded: z
      .object({
        amountMinor: minor,
        categories: z.array(
          categoryAmountSchema.extend({
            reason: z
              .enum(LEFT_OUT_REASONS)
              .describe(
                'Why it’s left out. `transfer`: a transfer that doesn’t count, a share of a split payment, or in a transfer category that is excluded. `notCounted`: set by hand to be excluded (`counting: exclude`). `category`: it follows an expense or income category whose Exclude from totals switch is on. `transferHint`: looks like a transfer and isn’t decided yet.',
              ),
          }),
        ),
      })
      .describe('What’s left out of spending and income, by reason and category, as net amounts (negative is money out): transfers, what’s excluded from totals by hand or by its category, and what looks like a transfer.'),
    labels: z
      .object({
        items: z.array(z.object({ labelId: id, name: z.string(), color: z.string(), spentMinor: minor, incomeMinor: minor })),
        unlabelledSpentMinor: minor.describe('Spending in categories without a label, and uncategorized spending.'),
      })
      .describe(
        'Spending and income by your category labels, in the labels’ order (only labels that are on a category). A category with several labels counts under each, so these can add up to more than the totals.',
      ),
    transactionCount: z.number().int(),
    uncategorizedCount: z.number().int(),
    filteredOut: z
      .object({ spending: filteredOutSchema, income: filteredOutSchema })
      .nullable()
      .describe('What the filter filters out, for spending and for income (null without a filter).'),
  })
  .meta({ id: 'PeriodSummary' })
export type PeriodSummary = z.output<typeof periodSummarySchema>

export const trendPointSchema = z.object({
  month,
  spentMinor: minor,
  incomeMinor: minor,
  netMinor: minor,
  filteredOutMinor: minor.describe('Spending the filter filters out that month (0 without one).'),
  byKey: z.record(z.string(), z.number()).describe('Spending per series key (category or group id).'),
})
export type TrendPoint = z.output<typeof trendPointSchema>

export const trendReportSchema = z
  .object({
    months: z.array(month),
    points: z.array(trendPointSchema),
    series: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        color: z.string().describe('By group: the group’s colour. By category: a chart colour by rank, so they’re easy to tell apart.'),
        totalMinor: minor,
      }),
    ),
  })
  .meta({ id: 'TrendReport' })
export type TrendReport = z.output<typeof trendReportSchema>

export const monthTotalsSchema = z
  .object({ month, incomeMinor: minor, spentMinor: minor, netMinor: minor })
  .meta({ id: 'MonthTotals' })
export type MonthTotals = z.output<typeof monthTotalsSchema>

export const payeeTotalSchema = z
  .object({ payeeKey: z.string(), payee: z.string(), amountMinor: minor, count: z.number().int(), categoryId: id.nullable() })
  .meta({ id: 'PayeeTotal' })
export type PayeeTotal = z.output<typeof payeeTotalSchema>

export const payeeSearchResultSchema = z
  .object({
    payeeKey: z.string(),
    payee: z.string().describe('What the payee name rules call it.'),
    count: z.number().int().describe('Its transactions.'),
    lastDate: date,
  })
  .meta({ id: 'PayeeSearchResult' })
export type PayeeSearchResult = z.output<typeof payeeSearchResultSchema>

export const tagTotalSchema = z
  .object({
    tagId: id,
    name: z.string(),
    color: z.string().nullable(),
    spentMinor: minor,
    incomeMinor: minor,
    count: z.number().int(),
  })
  .meta({ id: 'TagTotal' })
export type TagTotal = z.output<typeof tagTotalSchema>

export const reportPurchaseSchema = z.object({
  transaction: transactionSchema,
  inRangeMinor: minor.describe('How much of it falls in the period: the purchase, less its refunds and paybacks dated in it (positive for spending).'),
  shareMinor: minor.describe('Your share of it: what it cost, less all its refunds and paybacks (for a deposit: what came in, less what’s linked to bills).'),
  rules: z.array(z.number().int()).describe('The Filter out rules it matches, by index.'),
  picked: z.boolean(),
  kept: z.boolean().describe('Put back: counted, although a rule or pick would filter it out.'),
})
export const reportPurchasesSchema = z
  .object({
    totalMinor: minor.describe('All of them in the period, not just the ones listed.'),
    count: z.number().int(),
    items: z.array(reportPurchaseSchema),
  })
  .meta({ id: 'ReportPurchases' })
export type ReportPurchases = z.output<typeof reportPurchasesSchema>

export const netWorthPointSchema = z.object({ date, assetsMinor: minor, liabilitiesMinor: minor, netWorthMinor: minor })
export type NetWorthPoint = z.output<typeof netWorthPointSchema>

export const netWorthReportSchema = z
  .object({
    points: z.array(netWorthPointSchema).describe('Month ends, then today: every account’s balance, with what’s owed on credit cards and loans as liabilities.'),
    current: netWorthPointSchema,
    byAccount: z.array(
      z.object({
        accountId: id,
        name: z.string(),
        type: z.enum(ACCOUNT_TYPE_VALUES),
        balanceMinor: minor,
        isLiability: z.boolean(),
      }),
    ),
  })
  .meta({ id: 'NetWorthReport' })
export type NetWorthReport = z.output<typeof netWorthReportSchema>

export const CUSTOM_REPORT_REF_KINDS = ['category', 'group', 'label', 'tag', 'payee', 'account', 'recurring', 'transaction'] as const

export const customReportMissingSchema = z.object({
  kind: z.enum(CUSTOM_REPORT_REF_KINDS),
  id: z.union([id, z.string()]).describe('Its id, or a payee’s payee key.'),
  reason: z
    .enum(['deleted', 'off', 'unused'])
    .describe('`deleted`: it no longer exists (a transaction: or it was deleted). `off`: a category turned off in this ledger. `unused`: a payee no transaction has any more.'),
})
export type CustomReportMissing = z.output<typeof customReportMissingSchema>

export const customReportSchema = z
  .object({
    id,
    name: z.string(),
    spec: reportSpecSchema,
    description: z.string().describe('The filter in words, like “Spending: Filter out #trip-japan”, or “Everything”.'),
    missing: z.array(customReportMissingSchema).describe('What the filter refers to that’s gone or off. It matches nothing.'),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .meta({ id: 'CustomReport' })
  .describe('A report you saved: its filter, range and comparison, under a name.')
export type CustomReport = z.output<typeof customReportSchema>

// Recurring ----------------------------------------------------------------

export const RECURRING_STATUSES = ['suggested', 'active', 'dismissed', 'ended'] as const
export type RecurringStatus = (typeof RECURRING_STATUSES)[number]
export type RecurringAlert = 'missing' | 'price_changed'

export const recurringItemSchema = z
  .object({
    id,
    name: z.string().nullable().describe('What it is, like “Dyson vacuum”. Null: it goes by its payee.'),
    payee: z.string().describe('The payee as shown, like “Klarna”.'),
    payeeKey: z.string().describe('The payee as payments are matched by it.'),
    categoryId: id.nullable(),
    accountId: id.nullable(),
    expectedAmountMinor: minor,
    amountTolerancePct: z.number(),
    cadence: z.enum(CADENCE_VALUES),
    anchorDate: date,
    nextDueDate: date,
    status: z.enum(RECURRING_STATUSES).describe('`suggested` items were detected and wait for you to confirm or dismiss them.'),
    origin: z.enum(['detected', 'manual']),
    detectionScore: z.number().nullable(),
    occurrences: z.number().int(),
    lastSeenDate: date.nullable(),
    lastAmountMinor: minor.nullable(),
    alerts: z.array(z.enum(['missing', 'price_changed'])),
    monthlyCostMinor: minor,
    secondDay: z.number().int().nullable().describe('Semi-monthly: the other day of the month it’s due (31: the last day). The first is the anchor date’s.'),
    totalPayments: z.number().int().nullable().describe('An instalment plan: how many payments it has. Null for bills, subscriptions and income, which have no end.'),
    paidPayments: z.number().int().describe('Payments made: the linked ones (for a suggestion, the ones found), plus any from before your history.'),
    remainingPayments: z.number().int().nullable().describe('An instalment plan: payments still to make.'),
    remainingAmountMinor: minor.nullable().describe('An instalment plan: what’s left to pay, its last payment as `lastPaymentMinor` when it has a full price and the others at its amount.'),
    totalAmountMinor: minor.nullable().describe('An instalment plan: its full price. What’s been paid, plus what’s left (`remainingAmountMinor`). Payments from before your history count at the usual amount.'),
    endDate: date.nullable().describe('An instalment plan: when the last payment is due (or was made).'),
    fullPriceMinor: minor.nullable().describe('An instalment plan: the total of all its payments, as you gave it. Null: every payment is its amount.'),
    lastPaymentMinor: minor
      .nullable()
      .describe(
        'An instalment plan with a full price and payments to go: its last payment, what’s left of the full price after the payments made and the others to come at its amount. Null without a full price, once it’s paid off, or when the full price is less than its payments add up to.',
      ),
    transfer: z
      .boolean()
      .describe(
        'A transfer item: its newest payment (for a suggestion, the newest one found) is a side of a transfer between two accounts, like money put in savings every month. Worked out as it’s read, and false with no payments. Its payments that are transfers keep their transfer category and count only as a transfer does (`counted`).',
      ),
    instalmentService: z.boolean().describe('The payee is a buy-now-pay-later service (Klarna, Affirm…), so it’s likely an instalment plan.'),
    stopped: z.boolean().describe('A suggestion whose payments have stopped (or a plan that’s paid off): confirming it keeps it in Ended, its payments linked.'),
    otherPayees: z
      .array(z.string())
      .describe('More payees its payments come from besides its own, like “PayHub” for “PayHub Tax” (the bank started sending another name). Their payments match only within its price variation and on its schedule.'),
    possiblePayment: z
      .object({
        transactionId: id,
        date,
        payee: z.string(),
        amountMinor: minor,
        newAmount: z.boolean().describe('From its own payee, beyond its price variation: linking it makes this the item’s amount from its due date on. Not for a `role` payment.'),
        role: z
          .enum(['first', 'last'])
          .nullable()
          .describe(
            'An instalment plan’s `first` payment (one missing before its others, at exactly what makes its payments add up to its full price, like a down payment) or its `last` (what’s left of its price). Linking it adds it at its own amount: the plan’s amount stays.',
          ),
        dueDate: date.describe('The due date it would be the payment for: its next one, or one in its history that has none (it came early or late).'),
      })
      .nullable()
      .describe(
        'An active item: an unlinked payment near its next due date that may be its: from a similar payee within its price variation, or from its own payee at a new amount. Link it (a new payee is added; a new amount becomes the item’s) or say it isn’t this item’s.',
      ),
  })
  .meta({ id: 'RecurringItem' })
export type RecurringItem = z.output<typeof recurringItemSchema>

/** What a recurring item is called: its name, or its payee. */
export const recurringLabel = (i: { name: string | null; payee: string }) => i.name ?? i.payee

export const recurringPaymentCandidateSchema = z
  .object({
    transaction: transactionSchema,
    likely: z.boolean().describe('From one of its payees, or a payee like them.'),
  })
  .meta({ id: 'RecurringPaymentCandidate' })
  .describe('A payment you could add to a recurring item: not linked to one. A side of a transfer can be one.')
export type RecurringPaymentCandidate = z.output<typeof recurringPaymentCandidateSchema>

export const upcomingPaymentSchema = z
  .object({
    recurringItemId: id,
    name: z.string().nullable().describe('What it is; null: it goes by its payee.'),
    payee: z.string(),
    dueDate: date,
    amountMinor: minor,
    categoryId: id.nullable(),
    accountId: id.nullable(),
    overdue: z.boolean(),
    transfer: z.boolean().describe('Its item is a transfer item (`transfer` on the item) and not an instalment plan: money between two accounts, not a bill or income.'),
    paymentNumber: z.number().int().nullable().describe('An instalment plan: which payment this is, of `totalPayments`.'),
    totalPayments: z.number().int().nullable(),
  })
  .meta({ id: 'UpcomingPayment' })
export type UpcomingPayment = z.output<typeof upcomingPaymentSchema>

// Settings & AI ------------------------------------------------------------

export const aiProviderPublicSchema = z.object({
  kind: z.enum(AI_KINDS),
  model: z.string(),
  baseUrl: z.string().nullable().describe('The URL of an `openai-compatible` server, or of a `local` one when it isn’t at localhost:11434.'),
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().nullable().describe('The last few characters of the key.'),
  source: z.enum(['settings', 'env']),
})
export type AiProviderPublic = z.output<typeof aiProviderPublicSchema>

export const chatgptStatusSchema = z
  .object({
    signedIn: z.boolean(),
    email: z.string().nullable().describe('The ChatGPT account signed in.'),
    planUsage: z.boolean().describe('The sign-in allows requests on the ChatGPT plan (without it, sign in again to enable it).'),
    registered: z.boolean().describe('This app was registered with a ChatGPT account before (signed in at least once).'),
    usageUrl: z.string().describe('Where to see and manage the plan’s usage in ChatGPT.'),
  })
  .meta({ id: 'ChatgptStatus' })
  .describe('Signing in with ChatGPT, for the “ChatGPT plan” AI provider: requests use your ChatGPT plan instead of an API key.')
export type ChatgptStatus = z.output<typeof chatgptStatusSchema>

export const chatgptModelSchema = z
  .object({ slug: z.string().describe('What to set as the model.'), displayName: z.string() })
  .meta({ id: 'ChatgptModel' })
export type ChatgptModel = z.output<typeof chatgptModelSchema>

export const plaidPublicSchema = z
  .object({
    clientId: z.string().nullable(),
    hasSecret: z.boolean(),
    secretHint: z.string().nullable().describe('The last few characters of the secret.'),
    environment: z.enum(PLAID_ENVIRONMENTS),
    source: z.enum(['settings', 'env']).nullable().describe('Where the credentials come from; null when not set.'),
    configured: z.boolean().describe('A client id and secret are set, so banks can be connected.'),
  })
  .meta({ id: 'PlaidSettings' })
export type PlaidPublic = z.output<typeof plaidPublicSchema>

export const settingsSchema = z
  .object({
    timezone: z.string().nullable().describe('Null means the server’s time zone.'),
    systemTimezone: z.string(),
    effectiveTimezone: z.string(),
    today: date,
    baseCurrency: z.string(),
    firstDayOfWeek: z.union([z.literal(0), z.literal(1)]),
    transactionColumns: z.array(z.enum(TRANSACTION_COLUMNS)).describe('The transactions table’s column order, the same everywhere the app is used.'),
    transactionColumnWidths: z
      .partialRecord(z.enum(TRANSACTION_COLUMNS), z.number().int())
      .describe('Column widths (px) you set; columns not listed use their default width.'),
    sidebarWidth: z.number().int().describe('The main sidebar’s width (px).'),
    customColors: z.array(z.string()).describe('Colours you picked outside the palette, newest first.'),
    ai: z.object({
      primary: aiProviderPublicSchema.nullable(),
      fallback: aiProviderPublicSchema.nullable(),
      enabled: z.boolean(),
    }),
    bank: z.object({
      plaid: plaidPublicSchema,
      syncHours: z
        .object({ simplefin: z.number().int(), plaid: z.number().int(), wealthsimple: z.number().int() })
        .describe('How often bank sync runs, in hours, for each service. Change it with PATCH /settings (bankSyncHours).'),
    }),
    recurringDetection: z
      .object({ priceVariationPct: z.number(), dateVariationDays: z.number().int() })
      .describe('How much a payment may vary and still count toward a recurring pattern: its amount (% of the latest) and its date (± days, plus weekends).'),
  })
  .meta({ id: 'Settings' })
export type Settings = z.output<typeof settingsSchema>

/**
 * One thing AI was asked to do. The primary provider failing and the fallback answering is one
 * record, and so is a failure asked again later: the same record is corrected.
 */
export const aiRecordSchema = z
  .object({
    id,
    kind: z
      .enum(['categorize', 'names', 'test'])
      .nullable()
      .describe('What was asked: a category for a payee, names for payees, or a connection test. Null on a record from before this was kept: one call to one provider.'),
    subject: z.string().nullable().describe('The payee as the ledger calls it (`categorize`).'),
    again: z
      .boolean()
      .describe(
        'It was asked with POST /categorize/again about transactions that had a category: another thing asked than the payee’s uncategorized transactions. A retry asks about the ones of them that are still open, and no other.',
      ),
    payees: z.number().int().nullable().describe('How many payees were to be named (`names`).'),
    ledger: z.string().describe('The name of the ledger it was for.'),
    ledgerSlug: z.string().describe('That ledger’s slug, for POST /ledgers/{ledger}/ai/usage/{id}/retry.'),
    slot: z.enum(['primary', 'fallback']).describe('The provider that answered, or the last one tried.'),
    model: z.string().describe('Its model.'),
    ok: z.boolean().describe('It was answered.'),
    status: z
      .enum(['ok', 'failed', 'unneeded'])
      .describe(
        '`ok`: answered. `failed`: not answered. `unneeded`: not answered, and no longer needed: the payee has no uncategorized transaction left, or the payees all have names now. A request made with POST /categorize/again about transactions that had a category (`again`) remembers which ones it asked about. It is `failed` while one of them is still open: not deleted, with the category it had when asked, still waiting for review if it was then, and one POST /categorize/again would still ask about (not a transfer, linked to what it pays back, categorized by a recurring item or a split row, and its payee isn’t one you always set one way). It is `unneeded` once none is.',
      ),
    canRetry: z.boolean().describe('It failed, is still needed, and you can ask again (POST /ledgers/{ledger}/ai/usage/{id}/retry).'),
    noRetry: z
      .string()
      .nullable()
      .describe(
        'Why a failed record can’t be asked again for now, in words to show: its ledger is archived. Null otherwise, and for one that is no longer needed.',
      ),
    retrying: z.boolean().describe('It’s being asked again now.'),
    outcome: z.string().nullable().describe('The category picked (`categorize`, `test`). Null when it failed, or picked none the ledger uses.'),
    named: z.number().int().nullable().describe('How many payees got a name (`names`). Null when it failed.'),
    latencyMs: z.number().int().describe('How long the last try took, every provider asked counted.'),
    tries: z.number().int().describe('How many times it was asked.'),
    createdAt: timestamp.describe('When it was first asked.'),
    triedAt: timestamp.describe('When it was last asked.'),
    firstFailedAt: timestamp.nullable().describe('When it first failed. Kept when a later try answers, so a record with this that is `ok` was corrected.'),
    error: z.string().nullable().describe('Why the last try failed.'),
    primaryError: z.string().nullable().describe('Why the primary provider failed, when the fallback was asked after it.'),
  })
  .meta({ id: 'AiRecord' })
export type AiRecord = z.output<typeof aiRecordSchema>

export const aiUsageSchema = z
  .object({
    requests: z.number().int().describe('Things AI was asked to do.'),
    failed: z.number().int().describe('Those that failed and weren’t answered since, the ones no longer needed left out.'),
    retryable: z.number().int().describe('The failed ones you can ask again: all of them, not only those in `recent`. None in an archived ledger.'),
    retrying: z.number().int().describe('Those being asked again now, of the ones you get. Read this again until it’s 0.'),
    inputTokens: z.number().int().describe('Of every call to a provider, a failed primary’s and each retry’s too.'),
    outputTokens: z.number().int(),
    recent: z.array(aiRecordSchema).describe('The newest 20.'),
  })
  .meta({ id: 'AiUsage' })
export type AiUsage = z.output<typeof aiUsageSchema>

export const aiRetrySchema = z
  .object({
    started: z.number().int().describe('Records being asked again, in the background. GET /ai/usage says when they’re done (`retrying`).'),
    working: z.number().int().describe('Records left for now, because AI is already working in their ledger. Try again when it’s done.'),
  })
  .meta({ id: 'AiRetry' })
export type AiRetry = z.output<typeof aiRetrySchema>

export const aiTestResultSchema = z
  .object({
    ok: z.boolean(),
    category: z.string().optional(),
    confidence: z.number().optional(),
    model: z.string().optional(),
    latencyMs: z.number().int(),
    error: z.string().optional(),
  })
  .meta({ id: 'AiTestResult' })
export type AiTestResult = z.output<typeof aiTestResultSchema>

// Import -------------------------------------------------------------------

export const importPreviewRowSchema = z
  .object({
    line: z.number().int(),
    date,
    payee: z.string(),
    amountMinor: minor,
    notes: z.string().nullable(),
    category: z.string().nullable().optional().describe('The category the bank or another app gave it, kept as its bank category.'),
    externalId: z.string().nullable().optional(),
    duplicateOf: id.nullable().describe('An existing transaction that looks like the same one. Null when there’s none, or another ledger has it (`duplicateElsewhere`).'),
    duplicateElsewhere: z
      .boolean()
      .describe('It looks like a transaction another ledger has on this shared account: a duplicate too, so it isn’t imported, but that transaction isn’t named.'),
    suggestion: categorySuggestionSchema,
  })
  .meta({ id: 'ImportPreviewRow' })
export type ImportPreviewRow = z.output<typeof importPreviewRowSchema>

export const routedTransactionSchema = z
  .object({
    id,
    payee: z.string().describe('Its name, or its payee.'),
    ledger: z.string().describe('The ledger it went to, by name.'),
    item: z.string().describe('The recurring item there it’s a payment of.'),
  })
  .meta({ id: 'RoutedTransaction' })
  .describe(
    'A new transaction on a shared account that went from the account’s home to another ledger that has it, because it’s a payment of an active recurring item there, of none in the home, and of none in any other ledger that has the account.',
  )
export type RoutedTransaction = z.output<typeof routedTransactionSchema>

export const importResultSchema = z
  .object({
    batchId: id.nullable().describe('Null for a dry run.'),
    imported: z.number().int(),
    skippedDuplicates: z.number().int(),
    categorized: z.number().int(),
    needsReview: z.number().int(),
    routed: z.array(routedTransactionSchema).describe('Of the imported ones, those that went to another ledger for its recurring item. They’re no longer in this ledger.'),
    dryRun: z.boolean(),
  })
  .meta({ id: 'ImportResult' })
export type ImportResult = z.output<typeof importResultSchema>

export const importBatchSchema = z
  .object({
    id,
    accountId: id,
    accountName: z.string(),
    fileName: z.string().nullable(),
    rowCount: z.number().int(),
    createdAt: timestamp,
  })
  .meta({ id: 'ImportBatch' })
export type ImportBatch = z.output<typeof importBatchSchema>

// Ledgers & data -----------------------------------------------------------

export const ledgerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string().describe('Used in URLs. Changes when the ledger is renamed; the id never does.'),
    color: z.string(),
    icon: z.string().nullable(),
    sort: z.number().int(),
    archived: z.boolean(),
    isDefault: z.boolean(),
    createdAt: timestamp,
    accounts: z.number().int(),
    transactions: z.number().int(),
  })
  .meta({ id: 'Ledger' })
export type Ledger = z.output<typeof ledgerSchema>

export const setupStatusSchema = z
  .object({
    needsSetup: z.boolean().describe('True for a new ledger: no data yet and no choice made on the welcome screen.'),
    accounts: z.number().int(),
    transactions: z.number().int(),
  })
  .meta({ id: 'SetupStatus' })
export type SetupStatus = z.output<typeof setupStatusSchema>

export const demoResultSchema = z.object({ transactions: z.number().int(), recurringSuggestions: z.number().int() })
export type DemoResult = z.output<typeof demoResultSchema>

export const backupResultSchema = z.object({
  backup: z.string().nullable().describe('File name of the safety copy saved in data/backups: a copy of the whole database. Null when no copy was made.'),
})
export type BackupResult = z.output<typeof backupResultSchema>

export const ledgerQuestionSchema = z
  .object({
    id: z.string().describe('What to answer it by, in `answers`.'),
    text: z.string(),
    note: z.string().nullable().describe('What each choice does, in words: for a question about transactions, the change in each other ledger’s balance.'),
    options: z.array(z.object({ value: z.string().describe('What to send as the answer.'), label: z.string() })),
  })
  .meta({ id: 'LedgerQuestion' })
export type LedgerQuestion = z.output<typeof ledgerQuestionSchema>

export const ledgerQuestionsSchema = z
  .object({
    questions: z.array(ledgerQuestionSchema).describe('What must be answered before the action. Each needs an answer.'),
    notices: z.array(z.string()).describe('What the action does without a choice.'),
    blockers: z.array(z.string()).describe('Why the action can’t be done at all, whatever the answers. Empty when it can.'),
  })
  .meta({ id: 'LedgerQuestions' })
export type LedgerQuestions = z.output<typeof ledgerQuestionsSchema>

/** What deleting, erasing or archiving a ledger did, or would do in a dry run. */
const ledgerChanges = {
  changes: z.array(z.string()).describe('What was done, in words, in every ledger it touched.'),
  dryRun: z.boolean().describe('True when nothing was changed: `changes` is what would be done.'),
}
export const ledgerActionResultSchema = backupResultSchema.extend(ledgerChanges).meta({ id: 'LedgerActionResult' })
export type LedgerActionResult = z.output<typeof ledgerActionResultSchema>
export const ledgerUpdateResultSchema = ledgerSchema.extend(ledgerChanges).meta({ id: 'LedgerUpdateResult' })
export type LedgerUpdateResult = z.output<typeof ledgerUpdateResultSchema>

// API keys -----------------------------------------------------------------

export const API_SCOPES = ['read', 'write', 'admin'] as const
export type ApiScope = (typeof API_SCOPES)[number]

export const apiKeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    prefix: z.string().describe('The start of the key, to recognise it.'),
    scopes: z.array(z.enum(API_SCOPES)),
    ledgers: z.array(z.string()).nullable().describe('Ledger ids this key can use. Null means every ledger.'),
    expiresAt: timestamp.nullable(),
    lastUsedAt: timestamp.nullable(),
    createdAt: timestamp,
  })
  .meta({ id: 'ApiKey' })
export type ApiKey = z.output<typeof apiKeySchema>

export const apiKeyCreatedSchema = apiKeySchema
  .extend({ key: z.string().describe('The full key. It is only shown this once.') })
  .meta({ id: 'ApiKeyCreated' })
export type ApiKeyCreated = z.output<typeof apiKeyCreatedSchema>

// Activity -----------------------------------------------------------------

export const activitySchema = z
  .object({
    id,
    createdAt: timestamp,
    actor: z.string().describe('`web` for the app itself, otherwise the API key’s name.'),
    action: z.string().describe('What happened, e.g. `create`, `update`, `delete`, `bulk_update`, `import`.'),
    entity: z.string().describe('What it happened to, e.g. `transaction`, `account`, `category`.'),
    entityId: z.string().nullable(),
    summary: z.string(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
  })
  .meta({ id: 'Activity' })
export type Activity = z.output<typeof activitySchema>

export const activityPageSchema = z
  .object({ items: z.array(activitySchema), nextCursor: z.string().nullable() })
  .meta({ id: 'ActivityPage' })
export type ActivityPage = z.output<typeof activityPageSchema>

// Bank sync ----------------------------------------------------------------

export const bankAccountSchema = z
  .object({
    id: z.string(),
    remoteId: z.string(),
    name: z.string(),
    institution: z.string().nullable(),
    remoteInstitutionId: z.string().nullable().describe('The provider’s id for the institution.'),
    currency: z.string(),
    balanceMinor: minor.nullable(),
    availableMinor: minor.nullable(),
    balanceDate: timestamp.nullable(),
    link: z
      .object({ ledgerId: z.string(), ledgerSlug: z.string(), ledgerName: z.string(), accountId: id, accountName: z.string() })
      .nullable()
      .describe('The ledger account this syncs into. Null: not synced.'),
    syncFrom: date.nullable(),
    lastSyncedAt: timestamp.nullable(),
    error: z.string().nullable(),
  })
  .meta({ id: 'BankAccount' })
export type BankAccount = z.output<typeof bankAccountSchema>

export const linkableBankAccountSchema = bankAccountSchema
  .extend({ connectionId: z.string(), connectionName: z.string(), provider: z.enum(BANK_PROVIDERS).describe('The service its connection is at.') })
  .meta({ id: 'LinkableBankAccount' })
export type LinkableBankAccount = z.output<typeof linkableBankAccountSchema>

const previewLocal = z.object({
  id,
  date,
  payee: z.string(),
  amountMinor: minor,
  deleted: z.boolean().describe('You deleted it: matched, it stays deleted.'),
  split: z.boolean().describe('It’s a card payment split between the ledgers that have the account: it can be paired, and not removed (409) until its split is undone.'),
  elsewhere: z
    .object({ ledger: z.object({ slug: z.string(), name: z.string() }), account: z.string().nullable().describe('The account it’s on there. Null: this one.') })
    .optional()
    .describe(
      'Another ledger has it, on this shared account, or on an account split off from it when that ledger stopped sharing it: the switch changes or deletes it there (one on a split-off account only takes the bank’s id, and can’t be removed). Left out for this ledger’s own.',
    ),
})
const previewRemote = z.object({ remoteId: z.string(), date, payee: z.string(), amountMinor: minor, pending: z.boolean() })

export const linkPreviewSchema = z
  .object({
    from: date,
    to: date,
    earliest: date.describe('As far back as it can compare: the oldest of the bank account’s transactions kept from its syncs.'),
    first: date.nullable().describe('The account’s first transaction. The bank’s from before it are only the bank’s (`remote`).'),
    provider: z.enum(BANK_PROVIDERS),
    fetchedAt: timestamp
      .nullable()
      .describe('When the bank account’s transactions were last fetched (by a sync). The comparison uses those, without fetching. Null: never, so sync its connection first.'),
    version: z.string().describe('Send it with POST /accounts/{id}/bank/switch, so it applies to what you reviewed.'),
    rows: z
      .array(
        z.object({
          kind: z
            .enum(['matched', 'guessed', 'near', 'local', 'remote'])
            .describe(
              '`matched`: the same one (the same amount within a day, the only one or by far the closest payee). `guessed`: the same amount and day as others it couldn’t tell apart by payee. `near`: the same day and payee but not the same amount (not paired). `local`: only yours. `remote`: only the bank’s.',
            ),
          local: previewLocal.nullable(),
          remote: previewRemote.nullable(),
        }),
      )
      .describe('Newest first.'),
  })
  .meta({ id: 'LinkPreview' })
  .describe('An account’s transactions next to a bank account’s, before switching it to sync from there.')
export type LinkPreview = z.output<typeof linkPreviewSchema>

export const switchResultSchema = z
  .object({
    matched: z.number().int(),
    added: z.number().int(),
    skipped: z.number().int(),
    removed: z.number().int(),
    kept: z.number().int().describe('Yours the bank doesn’t have, kept as they are (syncs leave them alone).'),
  })
  .meta({ id: 'SwitchResult' })
export type SwitchResult = z.output<typeof switchResultSchema>

export const bankConnectionSchema = z
  .object({
    id: z.string(),
    provider: z
      .enum(BANK_PROVIDERS)
      .describe('`simplefin`: one connection to SimpleFIN Bridge for all your banks. `plaid`: one connection per bank login. `wealthsimple`: one per Wealthsimple login.'),
    name: z.string(),
    status: z.enum(['ok', 'attention', 'error']).describe('`attention`: the provider reported a problem, e.g. a bank needs you to sign in again.'),
    errors: z.array(z.object({ code: z.string(), message: z.string(), remoteAccountId: z.string().optional() })),
    notice: z.string().nullable(),
    lastAttemptAt: timestamp.nullable(),
    lastSyncedAt: timestamp.nullable(),
    nextSyncAt: timestamp.nullable().describe('When the next automatic sync runs. Null when it has no accounts.'),
    requestsLast24h: z.number().int().describe('Requests in the last day. SimpleFIN expects about 24 a day at most; Plaid has no such limit.'),
    needsSignIn: z.boolean().describe('The bank wants you to sign in again (Plaid: reconnect in Plaid Link; Wealthsimple: POST /bank/wealthsimple/connections with `connectionId`).'),
    createdAt: timestamp,
    accounts: z.array(bankAccountSchema),
  })
  .meta({ id: 'BankConnection' })
export type BankConnection = z.output<typeof bankConnectionSchema>

export const wealthsimpleConnectResultSchema = z
  .object({
    otpRequired: z.boolean().describe('Wealthsimple wants a 2FA code: send the same request again with `otp`.'),
    connection: bankConnectionSchema.nullable(),
  })
  .meta({ id: 'WealthsimpleConnectResult' })
export type WealthsimpleConnectResult = z.output<typeof wealthsimpleConnectResultSchema>

export const plaidLinkTokenSchema = z
  .object({ linkToken: z.string(), expiration: timestamp })
  .meta({ id: 'PlaidLinkToken' })
  .describe('Opens Plaid Link in the browser (Plaid.create({ token })).')
export type PlaidLinkToken = z.output<typeof plaidLinkTokenSchema>

export const syncResultSchema = z
  .object({
    connectionId: z.string(),
    ok: z.boolean(),
    error: z.string().nullable(),
    notice: z.string().nullable(),
    accounts: z.array(
      z.object({
        bankAccountId: z.string(),
        name: z.string(),
        ledger: z.string(),
        accountId: id,
        accountName: z.string(),
        added: z.number().int(),
        updated: z.number().int(),
        adopted: z.number().int().describe('Matched to transactions you had entered or imported.'),
        removed: z.number().int().describe('Pending transactions the bank no longer reports.'),
        routed: z.array(routedTransactionSchema).describe('Of the added ones, and of the pending ones that posted, those that went to another ledger for its recurring item.'),
        error: z.string().nullable(),
      }),
    ),
  })
  .meta({ id: 'SyncResult' })
export type SyncResult = z.output<typeof syncResultSchema>

// Errors -------------------------------------------------------------------

export const ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'payload_too_large',
  'rate_limited',
  'internal',
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

export const apiErrorSchema = z
  .object({
    error: z.object({
      code: z.enum(ERROR_CODES),
      message: z.string().describe('A sentence you can show to a person.'),
      issues: z
        .array(z.object({ path: z.string(), message: z.string() }))
        .optional()
        .describe('For `validation_failed`: each field that was wrong.'),
    }),
  })
  .meta({ id: 'Error' })
export type ApiErrorBody = z.output<typeof apiErrorSchema>
