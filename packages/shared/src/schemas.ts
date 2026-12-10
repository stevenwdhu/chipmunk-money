import { z } from 'zod'
import {
  CATEGORY_KINDS,
  COUNTING,
  ACCOUNT_TYPE_VALUES,
  AI_KINDS,
  BANK_PROVIDERS,
  CADENCE_VALUES,
  LINK_KINDS,
  COLUMN_WIDTH_RANGE,
  CUSTOM_COLORS_MAX,
  PLAID_ENVIRONMENTS,
  RECURRING_DETECTION,
  SIDEBAR_WIDTH,
  SYNC_INTERVALS,
  TRANSACTION_COLUMNS,
  type BankProviderKind,
  PAYEE_NAME_MATCHES,
  PAYEE_NAME_RULE_KINDS,
} from './constants'
import { DATE_FORMATS } from './csv'
import { isISODate, isValidTimeZone } from './dates'
import { FILTER_LIMITS, FILTER_SIDES, filterParam, reportSpecSchema } from './filters'

export const isoDate = z
  .string()
  .refine(isISODate, { message: 'Use a valid date (YYYY-MM-DD)' })
  .meta({ format: 'date', examples: ['2026-10-03'] })
export const monthKey = z
  .string()
  .regex(/^\d{4}-\d{2}$/, 'Use a month like 2026-09')
  .meta({ examples: ['2026-10'] })
const minor = z.number().int().safe()
const id = z.number().int().positive()
const externalId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('Your own id for the transaction, e.g. from a bank export. Sending the same one twice for an account adds it only once.')
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #16a34a')
const name = (max = 80) => z.string().trim().min(1, 'Required').max(max)
const optionalText = z
  .string()
  .trim()
  .max(1000)
  .nullish()
  .transform((v) => (v ? v : null))

// Institutions & accounts -------------------------------------------------

export const institutionCreateSchema = z.object({ name: name() })
export type InstitutionCreate = z.input<typeof institutionCreateSchema>

export const institutionUpdateSchema = z.object({
  name: name().optional(),
  sort: z.number().int().optional(),
})
export type InstitutionUpdate = z.input<typeof institutionUpdateSchema>

export const institutionDeleteQuerySchema = z.object({
  moveTo: z.coerce.number().int().positive().optional().describe('Move its accounts to this institution first. Without it, only an institution with no accounts can be deleted.'),
})

/** Which institution an account is under: an existing one by id, or one by name (created if it's new). */
const institutionRef = {
  institutionId: id.optional().describe('An existing institution (see GET /institutions).'),
  institution: name().optional().describe('Or an institution by name: the one already called that, or a new one.'),
}

/** Switches an account to synced: which bank account feeds it, and from when. */
export const accountBankLinkSchema = z.object({
  bankAccountId: z.string().min(1),
  syncFrom: isoDate
    .nullish()
    .describe(
      'Don’t import transactions before this date. `null`: no limit, all the history the bank provides. Left out: no limit, except that the same bank account again keeps its date.',
    ),
})
export type AccountBankLink = z.input<typeof accountBankLinkSchema>

export const accountBankPreviewSchema = z.object({
  bankAccountId: z.string().min(1),
  from: isoDate.nullish().describe('Compare from this date. Default: the oldest of the bank account’s transactions kept from its syncs.'),
})
export type AccountBankPreview = z.input<typeof accountBankPreviewSchema>

export const accountBankSwitchSchema = z.object({
  bankAccountId: z.string().min(1),
  from: isoDate.describe('The start of what was compared (the preview’s `from`). Nothing before it is imported.'),
  version: z.string().min(1).describe('The preview’s `version`. When either side changed since (a sync), nothing is switched and you get a 409: preview again.'),
  pairs: z
    .array(
      z.object({
        transactionId: id,
        remoteId: z.string().min(1),
        keepAmount: z.boolean().default(false).describe('Keep your amount (one you corrected) instead of the bank’s. Syncs then leave it alone.'),
      }),
    )
    .max(20000)
    .describe('Your transactions and the bank’s that are the same one: yours takes the bank’s id, date and time.'),
  skip: z.array(z.string().min(1)).max(20000).default([]).describe('The bank’s transactions (by `remoteId`) not to bring in, now or later.'),
  remove: z.array(id).max(20000).default([]).describe('Your transactions to delete (they can be restored for 30 days). The others the bank doesn’t have stay.'),
})
export type AccountBankSwitch = z.input<typeof accountBankSwitchSchema>

export const accountCreateSchema = z.object({
  name: name(),
  type: z.enum(ACCOUNT_TYPE_VALUES),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/, 'A three-letter currency code, like CAD')
    .toUpperCase()
    .default('CAD').describe('Ignored for a synced account, which takes the bank’s currency.'),
  openingBalanceMinor: minor.default(0),
  openingDate: isoDate.optional(),
  ...institutionRef,
  notes: optionalText,
  /** Sync it from a bank account (see GET /bank-accounts). Its opening balance is then set from the bank's balance. */
  bank: accountBankLinkSchema.optional(),
})
export type AccountCreate = z.input<typeof accountCreateSchema>

export const accountUpdateSchema = z.object({
  name: name().optional(),
  type: z.enum(ACCOUNT_TYPE_VALUES).optional(),
  openingBalanceMinor: minor.optional(),
  ...institutionRef,
  notes: optionalText.optional(),
  archived: z.boolean().optional(),
  sort: z.number().int().optional(),
})
export type AccountUpdate = z.input<typeof accountUpdateSchema>

export const balanceUpdateSchema = z.object({
  date: isoDate,
  balanceMinor: minor,
})
export type BalanceUpdate = z.input<typeof balanceUpdateSchema>

// Categories & tags ------------------------------------------------------

export const groupCreateSchema = z.object({
  name: name(40),
  color: color.optional().describe('Its categories show in this colour. Left out: a colour no other group has yet.'),
})
export const groupUpdateSchema = z.object({ name: name(40).optional(), color: color.optional(), sort: z.number().int().optional() })

export const categoryCreateSchema = z.object({
  name: name(40),
  groupId: id.nullable().default(null),
  kind: z
    .enum(CATEGORY_KINDS)
    .optional()
    .describe('What it is for: `expense`, `income`, or `transfer` (money moving between two of your accounts). Left out: `isIncome` says income or expense.'),
  isIncome: z.boolean().default(false).describe('The older way to say `kind` is `income`. Left aside when `kind` is sent.'),
  excludeFromTotals: z
    .boolean()
    .optional()
    .describe('The Exclude from totals switch: its records are left out of spending and income, unless one is set to count. Left out: on for a transfer category, off for an expense or income one. It no longer says the kind: send `kind: "transfer"` for a transfer category.'),
  labelIds: z.array(id).max(50).optional().describe('Labels to put on it.'),
})
export type CategoryCreate = z.input<typeof categoryCreateSchema>

export const categoryUpdateSchema = z.object({
  name: name(40).optional(),
  groupId: id.nullable().optional(),
  kind: z.enum(CATEGORY_KINDS).optional().describe('`expense`, `income` or `transfer`. Left out: `isIncome` changes it, as before. A category whose switch was never set differently from its kind’s default follows its new kind.'),
  isIncome: z.boolean().optional().describe('Left aside when `kind` is sent.'),
  excludeFromTotals: z.boolean().optional().describe('The Exclude from totals switch. It no longer changes the kind. Turning it off on a category that shares of a split payment use is refused (409).'),
  labelIds: z.array(id).max(50).optional().describe('Its labels, replacing the ones it has.'),
  sort: z.number().int().optional(),
})
export type CategoryUpdate = z.input<typeof categoryUpdateSchema>

/**
 * A category in one ledger. A ledger using the shared list only turns its categories on and off
 * (`enabled`, with `moveTo`); one with its own list edits them here (everything else).
 */
export const ledgerCategoryUpdateSchema = categoryUpdateSchema.extend({
  enabled: z
    .boolean()
    .optional()
    .describe('On: offered when you categorize in this ledger. Off: not. With the shared list, turning off one its transactions use needs `moveTo`.'),
  moveTo: id
    .nullable()
    .optional()
    .describe('Turning off a category transactions use (shared list): the category they move to, or null to leave them uncategorized.'),
  archived: z.boolean().optional().describe('Own list only: archived categories keep their transactions but aren’t offered.'),
})
export type LedgerCategoryUpdate = z.input<typeof ledgerCategoryUpdateSchema>

export const categorySharingSchema = z.object({
  shared: z
    .boolean()
    .describe(
      'True: the ledger uses the shared list (App settings); its categories are matched to it by name. False: it keeps a copy of the shared list as its own, to edit here.',
    ),
  resolve: z
    .array(
      z.object({
        category: id.describe('One of the ledger’s own categories the shared list doesn’t have by name (GET /categories/sharing lists them).'),
        action: z
          .enum(['match', 'add', 'move', 'uncategorize'])
          .describe('`match`: it is the shared category `to`. `add`: add it to the shared list. `move`: move its transactions to `to`. `uncategorize`: leave its transactions uncategorized.'),
        to: id.optional().describe('For `match` and `move`: a category in the shared list.'),
      }),
    )
    .optional()
    .describe('Joining: what happens to each category the shared list doesn’t have by name. Ones left out are added to the shared list.'),
})
export type CategorySharing = z.input<typeof categorySharingSchema>

export const categoryMergeSchema = z.object({ into: id.describe('The category that takes over its transactions.') })
export type CategoryMerge = z.input<typeof categoryMergeSchema>

export const labelCreateSchema = z.object({ name: name(40), color: color.optional().describe('Left out: a colour no other label has yet.') })
export type LabelCreate = z.input<typeof labelCreateSchema>
export const labelUpdateSchema = z.object({ name: name(40).optional(), color: color.optional(), sort: z.number().int().optional() })
export type LabelUpdate = z.input<typeof labelUpdateSchema>
export const labelCategoriesSchema = z
  .object({ add: z.array(id).max(500).default([]), remove: z.array(id).max(500).default([]) })
  .describe('Categories to put the label on, and to take it off.')
export type LabelCategories = z.input<typeof labelCategoriesSchema>

export const tagCreateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((s) => s.replace(/^#/, '').toLowerCase().replace(/\s+/g, '-')),
  color: color.nullish(),
})
export const tagUpdateSchema = tagCreateSchema.partial()

// Transactions -----------------------------------------------------------

/** A transfer's fee or discount on one side: minor units, 0 or more. */
const feeMinor = minor.min(0)
const tagNames = z.array(z.string().trim().min(1).max(40)).max(20)
/** Local time on the transaction's day, like 2026-09-22T14:30 (seconds optional). */
const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, 'A local date and time, like 2026-09-22T14:30')
  .transform((v) => (v.length === 16 ? `${v}:00` : v))

/** A transaction's parts by category: PUT /transactions/{id}/parts, and `parts` when one is created or updated. */
const partsInput = z
  .array(
    z.object({
      categoryId: id.nullable().describe('A category of the ledger, or null for none. An income category only takes money in.'),
      amountMinor: minor.describe('Not zero, and of the transaction’s sign (negative for money out).'),
      note: optionalText,
    }),
  )
  .max(50)
  .describe(
    'Splits it into categories: two or more parts that add up to its amount. Parts in the same category become one. Empty: the split is undone, and it keeps its category (its largest part’s). Not for a transfer, money in that has the category of what it pays back, or part of a payment split between ledgers. No part can be in a transfer category.',
  )

export const transactionPartsSetSchema = z.object({ parts: partsInput })
export type TransactionPartsSet = z.input<typeof transactionPartsSetSchema>

export const transactionCreateSchema = z.object({
  accountId: id,
  date: isoDate,
  datetime: localDateTime.nullish().describe('When it happened, when known: local time on `date`, like 2026-09-22T14:30. Orders the day’s transactions.'),
  amountMinor: minor,
  payee: name(200),
  name: z.string().trim().max(200).nullish().describe('What it is, like “Suitcase”. A recurring item’s payments go by the item’s name instead.'),
  /** Omit (or null) to let the app categorize from history / AI. */
  categoryId: id
    .nullish()
    .describe('Leave out to let the app suggest one from your history (or AI). A transfer category is only for a transfer: with no `transferAccountId` or `transferPairId`, and without `transferOutside`, it is refused (400). On a transfer it is the category of both sides.'),
  notes: optionalText,
  tags: tagNames.default([]),
  status: z.enum(['cleared', 'pending']).default('cleared'),
  counting: z.enum(COUNTING).optional().describe(
    'Whether it counts in spending and income. `category` (the default): it follows its category’s Exclude from totals switch. `exclude`: left out, whatever its category says. `include`: counted, whatever its category says. Left aside on a transfer inside the ledger, which never counts. On a transfer with a record in another ledger it is this ledger’s side only.',
  ),
  notCounted: z.boolean().optional().describe('The older way to say `counting` is `exclude` (true). Left aside when `counting` is sent, and on any transfer.'),
  transferAccountId: id
    .nullish()
    .describe(
      'Makes this a transfer with another account of the ledger. A record in that account that fits (the other direction, the same transfer amount, within 5 days) becomes its other side. With none, it waits for the record when that account is synced with a bank, and otherwise the record is added there. `amountMinor` is this side’s total: what leaves or reaches this account, fee and discount counted. An account of another ledger needs `transferPairId` with it (400 otherwise): across ledgers a transfer links two records that are already there.',
    ),
  transferFeeMinor: feeMinor.optional().describe('This side’s fee, 0 or more. Money out is the transfer’s amount plus the fee less the discount, money in is the amount less the fee plus the discount. Only for a transfer. Reports have no line for it: a side that counts counts its `amountMinor`, fee and discount in it.'),
  transferDiscountMinor: feeMinor.optional().describe('This side’s discount, 0 or more. See `transferFeeMinor`.'),
  pairFeeMinor: feeMinor.optional().describe('The other side’s fee, when `transferAccountId` names its account.'),
  pairDiscountMinor: feeMinor.optional().describe('The other side’s discount, when `transferAccountId` names its account.'),
  transferPairId: id
    .nullish()
    .describe(
      'The record that is its other side, chosen from GET /transactions/transfer-candidates. `transferAccountId` may be left out (the record’s account is taken). Refused (400, and nothing is added) when the record isn’t one of the candidates. It may be a record another ledger holds: the two are linked, each in its own ledger’s transfer category, and a key limited to some ledgers must be allowed in both (403).',
    ),
  transferNew: z
    .boolean()
    .optional()
    .describe('true, with `transferAccountId`: none of the records in that account is its other side, and the matching never bonds it with one that’s there now. It waits for the bank’s record when the account is synced, and otherwise the record is added. Not with `transferPairId`.'),
  transferOutside: z
    .boolean()
    .optional()
    .describe(
      'true: a transfer with an account not in Chipmunk, money to or from an account the app doesn’t keep. It has no other side, and no fee or discount (400). Its category is a transfer category: `categoryId` must be one (400), and left out it is the ledger’s transfer category (400 when the ledger has none). Not with `transferAccountId`, `transferPairId` or `transferNew` (400).',
    ),
  externalId: externalId.nullish(),
  parts: partsInput.optional().describe('Splits it into categories, as PUT /transactions/{id}/parts does: `categoryId` is then left aside.'),
})
export type TransactionCreate = z.input<typeof transactionCreateSchema>

export const transactionUpdateSchema = z.object({
  accountId: id.optional(),
  date: isoDate.optional(),
  datetime: localDateTime.nullable().optional().describe('When it happened: local time on its date (null: the day only). Moving the date keeps the time.'),
  amountMinor: minor
    .optional()
    .describe(
      'Its total. On a transfer: for an entered one (`transferEntered`) the other side follows. On a matched one, a side from a bank or a file keeps its amount (400 naming the side), a hand-entered side’s can change, and the two sides must balance afterwards (400 saying by how much). With both sides from a bank or a file, no amount can change: set a fee or a discount.',
    ),
  payee: name(200)
    .optional()
    .describe('Only for one you entered: a synced or imported one’s payee is what the bank or file sent. Give the payee an alias instead (PUT /payees/aliases).'),
  name: z
    .string()
    .trim()
    .max(200)
    .nullable()
    .optional()
    .describe('What it is (null or empty: none). For a recurring item’s payment, it renames the item, so all its payments share it. A refund of one purchase has that purchase’s name, so it can’t be changed.'),
  categoryId: id
    .nullable()
    .optional()
    .describe(
      'Setting one category on a transaction split into categories undoes the split. A transfer category is for a transfer: on a record with no other side it is refused (400), unless `transferOutside` is true or the record is a transfer with an account not in Chipmunk already (`transferOutside`), which may take another transfer category. An expense or income category (or null) on one of those makes it an expense or income. On a transfer, a transfer category is set on both sides, and an expense or income category (or null) makes it an expense or income again: it loses its fee, discount and other side, as `transferPairId: null` does.',
    ),
  notes: optionalText.optional(),
  tags: tagNames.optional(),
  status: z.enum(['cleared', 'pending']).optional(),
  notCounted: z
    .boolean()
    .optional()
    .describe('The older way to set `counting`: true is `exclude`, false takes an `exclude` off (it then follows its category, and an `include` stays). Left aside when `counting` is sent, and on any transfer.'),
  counting: z.enum(COUNTING).optional().describe(
    '`exclude`: left out of spending and income, whatever its category says. `include`: counted, whatever its category says. `category`: it follows its category’s Exclude from totals switch again. Changing its category never changes this. Left aside on a transfer inside the ledger, which never counts. On a transfer with a record in another ledger it is this ledger’s side only, and money out then counts as spending and money in as income. `include` on a share of a split payment is refused (409). Becoming a transfer, or no longer being one, sets it back to `category` unless this is sent.',
  ),
  transferHint: z
    .literal(false)
    .optional()
    .describe(
      '“It’s not a transfer”, for a record the app marked as looking like one (`transferHint`): the mark goes for good, the record counts again, and what your history says of its payee is suggested, transfer categories passed over (AI is asked after, when it’s set up and nothing was found). Nothing happens on a record without the mark. A category, or another account, takes the mark off too.',
    ),
  recurringItemId: id
    .nullable()
    .optional()
    .describe(
      'A recurring item: adds it to the item as one of its payments, whatever its amount, as POST /recurring/{id}/add-payment does (from another item, it moves). It takes the item’s category, and `categoryId` is then left aside (one split into categories keeps its parts and its category). Refused (400, and nothing changes) when the item is a suggestion not confirmed yet, the transaction is on another account than the item’s, is money in for an item that’s money out (or the other way), or a plan has all its payments. A side of a transfer can be an item’s payment: it stays a transfer and keeps its transfer category. null: takes it off its item, which doesn’t take it back.',
    ),
  parts: partsInput.optional().describe('Splits it into categories, as PUT /transactions/{id}/parts does, after the other changes (so the parts add up to a new `amountMinor`): `categoryId` is then left aside. Left out, a split stays, and its largest part takes a change of amount.'),
  transferPairId: id
    .nullable()
    .optional()
    .describe(
      'An id: the record that is its other side, chosen from GET /transactions/transfer-candidates, whatever the app picked before. Refused (400, and nothing changes) when the record isn’t one of the candidates. It may be a record another ledger holds: the two are linked, each in its own ledger’s transfer category, and a key limited to some ledgers must be allowed in both (403). The other side it had is deleted when the app added it for the transfer, and any other record stays, with no category. null: it isn’t a transfer any more, and the matching never bonds the two again (naming its account again with `transferAccountId` does). Both records are expenses or income again, with no category. An entered transfer (`transferEntered`) is one thing, so its other side is deleted. So is a hand-entered other side the app added for a matched transfer. Any other record stays. A record another ledger holds always stays there, counted again with no category, and ending the link needs a key allowed in both ledgers (403).',
    ),
  transferNew: z
    .boolean()
    .optional()
    .describe('true, with `transferAccountId`: none of the records in that account is its other side, and the matching never bonds it with one that’s there now. A record it was linked with that the app didn’t add stays, no longer linked. It then waits for the bank’s record when the account is synced, and otherwise the record is added. Not with `transferPairId`.'),
  transferOutside: z
    .boolean()
    .optional()
    .describe(
      'true: makes it a transfer with an account not in Chipmunk, money to or from an account the app doesn’t keep. It keeps the transfer category it has, or takes the one sent in `categoryId` (400 when that isn’t a transfer category), or the ledger’s (400 when the ledger has none). A transfer with another account loses its other side as with `transferAccountId: null`, and keeps a transfer category. The “looks like a transfer” mark goes, and so do a fee and a discount (sending one is 400). Not with a `transferAccountId` or `transferPairId` that isn’t null, or `transferNew` (400). false, on a transfer with an account not in Chipmunk: it is an expense or income, with the `categoryId` sent or none. false on any other record changes nothing.',
    ),
  transferAccountId: id
    .nullable()
    .optional()
    .describe(
      'An account of the ledger: makes it a transfer with that account, or changes the account, as when one is created. null: the same as `transferPairId: null`, no other account any more. When the other side changes, the old one is deleted when the app added it for the transfer, and any other record stays. Refused (400 or 409, and nothing changes) for a refund or payback that’s linked, or part of a payment split between ledgers. A payment of a recurring item stays its payment. A split into categories is undone. An account of another ledger needs `transferPairId` with it (400 otherwise).',
    ),
  transferFeeMinor: feeMinor
    .optional()
    .describe(
      'This side’s fee, 0 or more. Only for a transfer. `amountMinor` stays this side’s total. A hand-entered other side follows: its total is worked out again. With a bank’s or file’s other side, this side follows when it was entered by hand and `amountMinor` isn’t sent. The two sides must balance afterwards (400 saying by how much): what leaves, less its fee, plus its discount, is what arrives, plus its fee, less its discount.',
    ),
  transferDiscountMinor: feeMinor.optional().describe('This side’s discount, 0 or more. Only for a transfer.'),
  pairFeeMinor: feeMinor.optional().describe('The other side’s fee, on any transfer. A hand-entered side then follows as for `transferFeeMinor`, and the two sides must balance.'),
  pairDiscountMinor: feeMinor.optional().describe('The other side’s discount. See `pairFeeMinor`.'),
  corrected: z
    .boolean()
    .optional()
    .describe('false: let bank syncs update its amount and date again. true: keep them as they are. Changing the amount or date of a synced transaction marks it on its own.'),
})
export type TransactionUpdate = z.input<typeof transactionUpdateSchema>

/** In any of these categories, as a query parameter: ids, and `none` for uncategorized, comma-separated. */
const categoryIdsParam = z
  .union([z.number().int().positive(), z.string().regex(/^(none|\d+)(,(none|\d+))*$/, 'Category ids or `none`, comma-separated')])
  .transform((v) => String(v).split(',').map((c) => (c === 'none' ? ('none' as const) : Number(c))))

const boolish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1')

export const transferCandidatesQuerySchema = z.object({
  accountId: z.coerce
    .number()
    .int()
    .positive()
    .describe('The other account, where the other side is looked for. It may be an account of another ledger you can use: the records on it in every such ledger that has it are listed.'),
  ownAccountId: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .describe('The transaction’s own account. With it, a record waiting for this account is a candidate.'),
  amountMinor: z.coerce.number().int().positive().describe('The transfer’s amount, more than zero: without either side’s fee or discount.'),
  side: z.enum(['in', 'out']).describe('The side looked for: `in` for a transaction that is money out, `out` for one that is money in.'),
  date: isoDate.describe('The transaction’s date.'),
  feeMinor: z.coerce.number().int().min(0).optional().describe('The fee typed for the other side. Left out: each record’s own counts.'),
  discountMinor: z.coerce.number().int().min(0).optional().describe('The discount typed for the other side. Left out: each record’s own counts.'),
  exceptId: z.coerce.number().int().positive().optional().describe('The transaction being edited: it is never a candidate, and its present other side is one.'),
  near: boolish.default(false).describe('Also list the records that fit in all but the amount, after the others (`exact` is false on them). Choosing one needs a fee or a discount that makes up the difference.'),
})
export type TransferCandidatesQuery = z.input<typeof transferCandidatesQuerySchema>

export const linkCandidatesQuerySchema = z.object({
  kind: z.enum(LINK_KINDS).default('refund'),
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe(
      'Search payees, names, notes and amounts, at any date. Left out: for a refund, purchases from the 6 months before it; for a payback, bills from 60 days before it to 7 days after (from a bill: money in from 7 days before it to 60 days after).',
    ),
  categoryId: categoryIdsParam
    .optional()
    .describe('Only ones in any of these categories (ids, and `none` for uncategorized, comma-separated), at any date, like a search.'),
})

export const transactionLinksSetSchema = z.object({
  links: z
    .array(
      z.object({
        transactionId: id.describe('The other side: a purchase or bill for money in, money in for a purchase or bill.'),
        amountMinor: z.number().int().positive().describe('How much of the money in goes to that purchase or bill.'),
        kind: z.enum(LINK_KINDS),
      }),
    )
    .max(100)
    .describe('All of its links, replacing the ones it has (an empty list unlinks it). Together they can’t be more than its amount, nor more than what’s left on each other side.'),
})
export type TransactionLinksSet = z.input<typeof transactionLinksSetSchema>

export const transactionLinksSetTogetherSchema = z.object({
  sets: z
    .array(z.object({ id: id.describe('Money in.'), links: transactionLinksSetSchema.shape.links }))
    .min(1)
    .max(50)
    .describe('Each money in with all of its links, replacing the ones it has.'),
})
export type TransactionLinksSetTogether = z.input<typeof transactionLinksSetTogetherSchema>

export const transactionMatchSchema = z.object({
  since: isoDate.optional().describe('Only transactions from this date on. Left out: all of them.'),
})

export const transactionQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  accountId: z.coerce.number().int().positive().optional(),
  categoryId: categoryIdsParam.optional().describe('In any of these categories: ids, and `none` for uncategorized, comma-separated (`12,none`).'),
  tagId: z.coerce.number().int().positive().optional(),
  recurringItemId: z.coerce.number().int().positive().optional(),
  q: z.string().trim().max(100).optional(),
  needsReview: boolish.optional(),
  notCounted: boolish.optional().describe('Only the ones excluded from totals by hand (`counting` is `exclude`) or by an expense or income category whose Exclude from totals switch is on (any part of a split).'),
  labelId: z
    .union([z.literal('none'), z.coerce.number().int().positive()])
    .optional()
    .describe('Transactions in categories with this label; `none` for spending in categories without a label (or uncategorized).'),
  filter: filterParam
    .optional()
    .describe('A report’s filter (ReportFilter, as JSON): transactions with something it counts, a refund or payback judged by its purchase. Transfers and what’s excluded from totals stay listed, as without one.'),
  filteredOut: boolish.optional().describe('Instead, the transactions `filter` filters out of totals.'),
  side: z
    .enum(FILTER_SIDES)
    .optional()
    .describe('Only what reports count as spending (purchases and bills, with their refunds and paybacks) or as income: no transfers that don’t count, nor what’s excluded from totals.'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().optional(),
})
export type TransactionQuery = z.input<typeof transactionQuerySchema>

export const transactionDaysQuerySchema = transactionQuerySchema.omit({ limit: true, cursor: true })
export type TransactionDaysQuery = z.input<typeof transactionDaysQuerySchema>

export const payeeSearchQuerySchema = z.object({
  q: z.string().trim().max(100).optional().describe('Words in the payee’s name, as the name rules call it or as the bank sent it.'),
  keys: z
    .string()
    .max(FILTER_LIMITS.json)
    .transform((s, ctx) => {
      try {
        return JSON.parse(s) as unknown
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Use payee keys as a JSON array' })
        return z.NEVER
      }
    })
    .pipe(z.array(z.string()).max(FILTER_LIMITS.ids))
    .optional()
    .describe('Just these payee keys, as a JSON array (to name the ones a filter has).'),
  limit: z.coerce.number().int().min(1).max(200).default(20),
})

export const bulkUpdateSchema = z.object({
  ids: z.array(id).min(1).max(1000),
  categoryId: id.nullable().optional(),
  notCounted: z.boolean().optional().describe('The older way to set `counting`: true is `exclude`, false takes an `exclude` off. A transfer is skipped. Left aside when `counting` is sent.'),
  counting: z.enum(COUNTING).optional().describe('Sets each to `exclude`, `include` or back to `category` (see PATCH /transactions/{id}). A transfer inside the ledger and a share of a split payment are skipped.'),
  addTags: tagNames.optional(),
  removeTags: tagNames.optional(),
  delete: z.boolean().optional(),
  acceptSuggestions: z.boolean().optional(),
})
export type BulkUpdate = z.input<typeof bulkUpdateSchema>

export const transactionMoveSchema = z.object({
  ids: z.array(id).min(1).max(1000).describe('Transactions this ledger holds, not deleted, on accounts shared with `to`. All of them move, or none.'),
  to: z.string().trim().min(1).max(100).describe('The ledger they go to, by slug or id: another ledger that has their account.'),
})
export type TransactionMove = z.input<typeof transactionMoveSchema>

export const transactionSplitSetSchema = z.object({
  shares: z
    .array(
      z.object({
        ledger: z.string().trim().min(1).max(100).describe('A ledger that has the account, by slug. Not the account’s home, which keeps the rest.'),
        amountMinor: minor.describe('What that ledger counts as paid onto the account: whole cents, above zero.'),
      }),
    )
    .max(100)
    .describe(
      'One amount for each ledger other than the account’s home that gets part of the payment. Together they can’t be more than the payment. When the ledger that holds the payment isn’t the home, its own amount is what it keeps, and the home gets the rest. Empty: the split is undone.',
    ),
})
export type TransactionSplitSet = z.input<typeof transactionSplitSetSchema>

export const accountSharingSetSchema = z.object({
  ledgers: z.array(z.string().trim().min(1).max(100)).min(1).max(100).describe('Every ledger that will have the account, by slug, its home included. Only the home: the account is no longer shared.'),
  home: z.string().trim().min(1).max(100).optional().describe('The ledger that will be its home, by slug: one of `ledgers`. The current home when left out.'),
  rows: z
    .record(z.string().max(100), z.string().max(20))
    .optional()
    .describe(
      'For each ledger taken out that holds transactions on the account, by slug: `home` moves them to the home, `keep` keeps them in that ledger on a new manual account of its own (its pending ones from the bank still go home).',
    ),
})
export type AccountSharingSet = z.input<typeof accountSharingSetSchema>

export const accountTransactionsQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(100).optional().describe('The `nextCursor` of the page before.'),
})

export const recategorizeSchema = z.object({
  ids: z.array(id).min(1).max(1000).describe('Transactions to ask AI about again.'),
})

export const suggestCategorySchema = z.object({
  payee: z.string().trim().min(1).max(200),
  amountMinor: minor.optional(),
  accountId: id.optional(),
  date: isoDate.optional(),
  useAi: z.boolean().default(true),
})
export type SuggestCategoryInput = z.input<typeof suggestCategorySchema>

// Payees -----------------------------------------------------------------

export const PAYEE_CHOICES = ['always', 'ask', 'review'] as const
export type PayeeChoiceMode = (typeof PAYEE_CHOICES)[number]

const payeeKey = z.string().trim().min(1).max(200).describe('The payee as the app matches it (a transaction’s `payeeKey`).')
const payeeChoiceMode = z
  .enum(PAYEE_CHOICES)
  .describe(
    '`always`: always set this category, without review (it’s set now on the payee’s transactions waiting for review or uncategorized, too). `ask`: suggest one each time to review. `review`: never set one on its own, even when the bank and AI agree.',
  )

export const reviewRuleCreateSchema = z.object({
  pattern: z.string().trim().min(1, 'Required').max(100).describe('The text to look for in a payee as the bank or the file sent it, whatever its case. Like “e-transfer”.'),
})
export type ReviewRuleCreate = z.input<typeof reviewRuleCreateSchema>

export const payeeChoiceUpdateSchema = z
  .object({
    payeeKey: payeeKey.optional(),
    payee: z.string().trim().min(1).max(200).optional().describe('Or the payee as a transaction has it, made into its key by the payee name rules.'),
    mode: payeeChoiceMode,
    categoryId: id.optional().describe('For `always`: the category.'),
  })
  .refine((v) => v.payeeKey || v.payee, { message: 'Say which payee: `payeeKey` or `payee`', path: ['payeeKey'] })
  .refine((v) => v.mode !== 'always' || v.categoryId !== undefined, { message: 'Choose the category to always set', path: ['categoryId'] })
export type PayeeChoiceUpdate = z.input<typeof payeeChoiceUpdateSchema>

const payeeNameRuleFields = {
  kind: z.enum(PAYEE_NAME_RULE_KINDS).describe('`same`: names that are one payee. `regex`: a pattern on the payee as sent.'),
  match: z.enum(PAYEE_NAME_MATCHES).nullable().default(null).describe('For `same`: a payee fits a pattern when it `is` it, `starts` with it or `contains` it.'),
  patterns: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(50)
    .describe('`same`: the names that are this payee. `regex`: one pattern, tried without regard to case.'),
  name: z.string().trim().max(120).nullable().default(null).describe('`same`: the payee’s name. `regex`: what it becomes ($1: what the first group caught).'),
  enabled: z.boolean().default(true),
}
export const payeeNameRuleCreateSchema = z.object(payeeNameRuleFields)
export type PayeeNameRuleCreate = z.input<typeof payeeNameRuleCreateSchema>
export const payeeNameRuleUpdateSchema = z.object(payeeNameRuleFields).partial()
export type PayeeNameRuleUpdate = z.input<typeof payeeNameRuleUpdateSchema>

export const payeeNameRuleOrderSchema = z.object({ ids: z.array(id).max(500).describe('All your rules, in the order they apply.') })

export const payeeTidyUpdateSchema = z.object({
  enabled: z.boolean().describe('On: every payee not tidied yet is, in the background, and new ones as they come. Off: payees are called what the bank sent again.'),
})
export const payeeTidyPreviewQuerySchema = z.object({
  page: z.number().int().min(0).default(0).describe('Which batch of 20, from 0: the messiest and most used payees first. One asked about before isn’t asked again.'),
})
export const payeeTidyAgainSchema = z.object({ originals: z.array(z.string().min(1).max(200)).min(1).max(1000).describe('Payees as sent, to tidy again, together.') })

export const payeeNamePreviewQuerySchema = z.object({
  rule: z
    .object({ id: id.optional().describe('The rule it changes. Left out: a new one.'), ...payeeNameRuleFields })
    .optional()
    .describe('A rule as it would be saved.'),
  remove: id.optional().describe('Or a rule to remove.'),
})
export type PayeeNamePreviewQuery = z.input<typeof payeeNamePreviewQuerySchema>

export const payeeRenameSchema = z.object({
  payee: z.string().trim().min(1).max(200).describe('The payee as a transaction has it (its `payee`).'),
  name: z
    .string()
    .trim()
    .max(120)
    .nullable()
    .describe(
      'What to call it, and every payee named the same way: a rule for it is made or changed. A name another payee has makes them one payee. Null or empty: the name the rules give it otherwise.',
    ),
})
export type PayeeRename = z.input<typeof payeeRenameSchema>

export const payeeWordingsNameSchema = z.object({
  payees: z.array(z.string().trim().min(1).max(200)).min(1).max(1000).describe('Payees as the bank or file sent them.'),
  name: z
    .string()
    .trim()
    .max(120)
    .nullable()
    .describe('What they’re called, by one rule of yours: one with this name already, or a new one. Null or empty: off your rules, they go by what AI tidying called them.'),
})
export type PayeeWordingsName = z.input<typeof payeeWordingsNameSchema>

export const payeeChoiceQuerySchema = z.object({
  payeeKey,
  categoryId: z.coerce.number().int().positive().optional().describe('How many transactions `always` this category would set.'),
})
export type PayeeChoiceQuery = z.input<typeof payeeChoiceQuerySchema>

// Reports ----------------------------------------------------------------

const reportName = name(60).describe('Unique in the ledger, whatever its case.')

export const customReportCreateSchema = z.object({ name: reportName, spec: reportSpecSchema })
export type CustomReportCreate = z.input<typeof customReportCreateSchema>

export const customReportUpdateSchema = z.object({
  name: reportName.optional(),
  spec: reportSpecSchema.optional().describe('Replaces the saved one.'),
})
export type CustomReportUpdate = z.input<typeof customReportUpdateSchema>

export const customReportOrderSchema = z.object({ ids: z.array(id).min(1).max(50).describe('Report ids in the order you want them. Ones left out follow, as they were.') })
export type CustomReportOrder = z.input<typeof customReportOrderSchema>

// Recurring --------------------------------------------------------------

const totalPayments = z
  .number()
  .int()
  .min(2)
  .max(600)
  .nullable()
  .describe('An instalment plan: how many payments it has. It ends after the last one. Null: no end (a bill, subscription or income).')
const paidPayments = z
  .number()
  .int()
  .min(0)
  .max(600)
  .describe('An instalment plan: how many are paid so far, counting ones from before your history. The app counts the ones it links itself.')

const fullPrice = minor
  .nullable()
  .describe(
    'An instalment plan: the total of all its payments, as the lender shows it, interest included (negative for money out, like its amount). Its last payment is what’s left of it, so a last payment of another amount is expected and matched. Null: every payment is its amount.',
  )

const secondDay = z
  .number()
  .int()
  .min(1)
  .max(31)
  .nullable()
  .describe('Semi-monthly: the other day of the month it’s due, 31 for the last day. Left out: the 1st goes with the 15th, the 15th with the last day, otherwise 15 days apart.')

const recurringName = name(120).nullable().describe('What it is, like “Dyson vacuum”, shown in place of the payee. Null: it goes by its payee.')

export const recurringCreateSchema = z.object({
  payee: z.string().trim().min(1, 'Enter the payee').max(200).describe('The payee as it appears on payments, like “Klarna”. Payments are matched by it.'),
  name: recurringName.default(null),
  categoryId: id.nullable().default(null),
  accountId: id.nullable().default(null),
  expectedAmountMinor: minor,
  amountTolerancePct: z.number().min(0).max(100).default(10),
  cadence: z.enum(CADENCE_VALUES),
  anchorDate: isoDate,
  totalPayments: totalPayments.default(null),
  paidPayments: paidPayments.optional(),
  fullPriceMinor: fullPrice.optional(),
  secondDay: secondDay.optional(),
})
export type RecurringCreate = z.input<typeof recurringCreateSchema>

export const recurringUpdateSchema = z.object({
  name: recurringName.optional(),
  payee: z.string().trim().min(1).max(200).optional().describe('The payee as shown. Payments stay matched by the one it started with.'),
  categoryId: id.nullable().optional(),
  accountId: id.nullable().optional(),
  expectedAmountMinor: minor.optional(),
  amountTolerancePct: z.number().min(0).max(100).optional(),
  cadence: z.enum(CADENCE_VALUES).optional(),
  nextDueDate: isoDate.optional(),
  status: z.enum(['suggested', 'active', 'dismissed', 'ended']).optional(),
  totalPayments: totalPayments.optional(),
  paidPayments: paidPayments.optional(),
  fullPriceMinor: fullPrice.optional(),
  secondDay: secondDay.optional(),
  otherPayees: z.array(z.string().trim().min(1).max(200)).max(20).optional().describe('More payees its payments come from, besides its own. Replaces the list.'),
})
export type RecurringUpdate = z.input<typeof recurringUpdateSchema>

/** A payment from a similar payee: link it to a recurring item, or say it isn't the item's. */
export const recurringPaymentSchema = z.object({ transactionId: id })

export const recurringPaymentCandidatesQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('Search payees, names, notes and amounts, at any date. Left out: payments from around its dates, from its first payment (or next due date) back 3 periods until 1 after its next due date.'),
})
export type RecurringPaymentCandidatesQuery = z.input<typeof recurringPaymentCandidatesQuerySchema>

// Settings ---------------------------------------------------------------

export const aiProviderInputSchema = z
  .object({
    kind: z.enum(AI_KINDS),
    model: z.string().trim().min(1).max(120),
    baseUrl: z
      .string()
      .trim()
      .url()
      .nullish()
      .or(z.literal('').transform(() => null))
      .describe('The server’s URL: required for `openai-compatible`, optional for `local` (default http://localhost:11434/v1). The other providers have fixed URLs.'),
    /** undefined keeps the stored key, null or '' clears it. */
    apiKey: z.string().trim().max(400).nullish(),
  })
  .refine((p) => p.kind !== 'openai-compatible' || !!p.baseUrl, { message: 'Enter the server’s URL, ending in /v1', path: ['baseUrl'] })
export type AiProviderInput = z.input<typeof aiProviderInputSchema>

function syncHours(provider: BankProviderKind) {
  const allowed = SYNC_INTERVALS[provider]
  return z.number().int().refine((h) => allowed.includes(h), { message: `Choose ${allowed.slice(0, -1).join(', ')} or ${allowed.at(-1)} hours` })
}

export const settingsUpdateSchema = z.object({
  /** null means "use the system default". */
  timezone: z
    .string()
    .refine(isValidTimeZone, { message: 'Unknown time zone' })
    .nullable()
    .optional(),
  firstDayOfWeek: z.union([z.literal(0), z.literal(1)]).optional(),
  transactionColumns: z
    .array(z.enum(TRANSACTION_COLUMNS))
    .max(TRANSACTION_COLUMNS.length)
    .refine((cols) => new Set(cols).size === cols.length, { message: 'List each column once' })
    .nullable()
    .optional()
    .describe('The transactions table’s column order. Columns left out go at the end; null restores the default.'),
  transactionColumnWidths: z
    .partialRecord(z.enum(TRANSACTION_COLUMNS), z.number().int().min(COLUMN_WIDTH_RANGE.min).max(COLUMN_WIDTH_RANGE.max))
    .nullable()
    .optional()
    .describe('Widths (px) of the transactions table’s columns. Columns left out use their default width; null restores all of them.'),
  sidebarWidth: z
    .number()
    .int()
    .min(SIDEBAR_WIDTH.min)
    .max(SIDEBAR_WIDTH.max)
    .nullable()
    .optional()
    .describe('The main sidebar’s width (px); null restores the default.'),
  customColors: z
    .array(color)
    .max(CUSTOM_COLORS_MAX)
    .nullable()
    .optional()
    .describe('Colours you picked outside the palette, newest first, offered again in every colour picker. null clears them.'),
  ai: z
    .object({
      primary: aiProviderInputSchema.nullable().optional(),
      fallback: aiProviderInputSchema.nullable().optional(),
    })
    .optional(),
  plaid: z
    .object({
      clientId: z.string().trim().min(1, 'Enter your Plaid client ID').max(100),
      secret: z.string().trim().min(1).max(200).nullable().optional().describe('Leave out to keep the saved secret.'),
      environment: z.enum(PLAID_ENVIRONMENTS),
    })
    .nullable()
    .optional()
    .describe('Your Plaid API keys (dashboard.plaid.com → Developers → Keys), stored encrypted. null removes them.'),
  bankSyncHours: z
    .object({ simplefin: syncHours('simplefin'), plaid: syncHours('plaid'), wealthsimple: syncHours('wealthsimple') })
    .partial()
    .optional()
    .describe('How often bank sync runs, in hours, for each service. SimpleFIN: 2, 3, 4, 6, 12 or 24 (it allows about 24 requests a day). Plaid: 1, 2, 3, 4, 6, 12 or 24.'),
  recurringDetection: z
    .object({
      priceVariationPct: z.number().min(RECURRING_DETECTION.priceVariationPct.min).max(RECURRING_DETECTION.priceVariationPct.max),
      dateVariationDays: z.number().int().min(RECURRING_DETECTION.dateVariationDays.min).max(RECURRING_DETECTION.dateVariationDays.max),
    })
    .partial()
    .optional()
    .describe('Finding recurring payments: how much a payment’s amount (% of the latest, default 5) and date (± days around when it’s due, plus weekends; default 1) may vary.'),
})
export type SettingsUpdate = z.input<typeof settingsUpdateSchema>

export const aiTestSchema = z.object({ slot: z.enum(['primary', 'fallback']) })

export const chatgptFinishSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe('The address the browser ended on after you approved (http://127.0.0.1:…/auth/callback?code=…), when it couldn’t reach this server on its own.'),
})

// Import -----------------------------------------------------------------

export const columnMappingSchema = z.object({
  hasHeader: z.boolean(),
  date: z.number().int().min(0),
  dateFormat: z.enum(DATE_FORMATS),
  payee: z.number().int().min(0),
  amount: z.number().int().min(0).nullish(),
  debit: z.number().int().min(0).nullish(),
  credit: z.number().int().min(0).nullish(),
  notes: z.number().int().min(0).nullish(),
  category: z.number().int().min(0).nullish(),
  negate: z.boolean().optional(),
})

const importRow = z.object({
  line: z.number().int().describe('Row number in the file, for messages.'),
  date: isoDate,
  payee: name(200),
  amountMinor: minor,
  notes: optionalText,
  category: z
    .string()
    .trim()
    .max(120)
    .nullish()
    .describe('The category the bank or another app gave it: kept as its bank category, which AI goes by (like Plaid’s), not set as its category. One that says transfer or credit card payment marks the row as looking like a transfer (`transferHint`), unless you always set its payee to a category.'),
  externalId: externalId.nullish(),
})

export const importPreviewSchema = z.object({
  accountId: id,
  rows: z.array(importRow).min(1).max(20000),
})
export type ImportPreviewInput = z.input<typeof importPreviewSchema>

export const importCommitSchema = z.object({
  accountId: id,
  fileName: z.string().max(200).optional(),
  mapping: columnMappingSchema.optional(),
  rows: z
    .array(
      importRow.extend({
        categoryId: id
          .nullish()
          .describe('Its category. A transfer category isn’t set, as a row has no other side yet: the row is marked as looking like a transfer instead (`transferHint`), to review.'),
        tags: tagNames.optional(),
      }),
    )
    .min(1)
    .max(20000),
})
export type ImportCommitInput = z.input<typeof importCommitSchema>

// Ledgers ------------------------------------------------------------------

export const ledgerCreateSchema = z.object({
  name: name(40),
  color: color.optional(),
  icon: z.string().trim().max(40).nullish(),
  /** "empty" marks the ledger as set up; "demo" loads sample data. Omit to show the ledger's welcome screen. */
  start: z.enum(['empty', 'demo']).optional(),
})
export type LedgerCreate = z.input<typeof ledgerCreateSchema>

/** The answers to what's asked before a ledger is deleted, erased or archived: each question's id with the chosen option's value. */
export const ledgerAnswersSchema = z
  .record(z.string().max(100), z.string().max(200))
  .describe('The answers to GET /ledgers/{ledger}/questions for this action: each question’s `id` with the `value` of the option chosen. Answers to questions that aren’t asked are ignored.')
export type LedgerAnswers = z.infer<typeof ledgerAnswersSchema>

export const ledgerUpdateSchema = z.object({
  name: name(40).optional(),
  color: color.optional(),
  icon: z.string().trim().max(40).nullish(),
  sort: z.number().int().optional(),
  archived: z.boolean().optional(),
  /** Make this the ledger the app opens by default. */
  isDefault: z.literal(true).optional(),
  /** With `archived: true`: the answers to what's asked before the ledger is archived. */
  answers: ledgerAnswersSchema.optional(),
})
export type LedgerUpdate = z.input<typeof ledgerUpdateSchema>

/** What's done to a whole ledger that asks its questions first. */
export const ledgerActionSchema = z.enum(['delete', 'erase', 'archive'])
export type LedgerAction = z.infer<typeof ledgerActionSchema>

/** Deleting a ledger requires repeating its name. */
export const ledgerDeleteSchema = z.object({ confirm: z.string(), answers: ledgerAnswersSchema.optional() })

/** Erasing a ledger's data requires the word "erase". */
export const ledgerEraseSchema = z.object({ confirm: z.literal('erase'), answers: ledgerAnswersSchema.optional() })

/** A new order for a list: every id, first to last. */
export const reorderSchema = z.object({ ids: z.array(id).min(1).max(1000) })
export type Reorder = z.input<typeof reorderSchema>

// API keys -----------------------------------------------------------------

export const apiKeyCreateSchema = z.object({
  name: name(60),
  /** Lower scopes are included: write implies read, admin implies both. */
  scopes: z.array(z.enum(['read', 'write', 'admin'])).min(1),
  /** Ledger ids or slugs. Null or omitted means every ledger. */
  ledgers: z.array(z.string().min(1)).min(1).nullish(),
  expiresInDays: z.number().int().min(1).max(3650).nullish(),
})
export type ApiKeyCreate = z.input<typeof apiKeyCreateSchema>

// Activity -----------------------------------------------------------------

export const activityQuerySchema = z.object({
  actor: z.string().max(80).optional(),
  entity: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
})
export type ActivityQuery = z.input<typeof activityQuerySchema>

// Bank sync ------------------------------------------------------------------

export const bankConnectionCreateSchema = z.object({
  provider: z.literal('simplefin').default('simplefin'),
  /** The setup token from SimpleFIN Bridge (a long base64 string). It can only be used once. */
  setupToken: z.string().trim().min(16, 'Paste the whole setup token').max(4000),
  name: name(60).optional(),
})
export type BankConnectionCreate = z.input<typeof bankConnectionCreateSchema>

export const bankConnectionUpdateSchema = z.object({ name: name(60) })

export const plaidLinkTokenRequestSchema = z.object({
  connectionId: z.string().optional().describe('Reconnect this Plaid connection (when the bank wants you to sign in again) instead of adding a bank.'),
})
export type PlaidLinkTokenRequest = z.input<typeof plaidLinkTokenRequestSchema>

export const plaidConnectSchema = z.object({
  publicToken: z.string().trim().min(10).max(500).describe('From Plaid Link’s onSuccess.'),
  name: name(60).optional(),
})
export type PlaidConnect = z.input<typeof plaidConnectSchema>

export const wealthsimpleConnectSchema = z.object({
  email: z.string().trim().min(3).max(200),
  password: z.string().min(1).max(500).describe('Used once to sign in, never stored.'),
  otp: z
    .string()
    .trim()
    .max(20)
    .nullish()
    .describe('The 2FA code. Leave it out at first: if Wealthsimple wants one, the answer says so (`otpRequired`), and it sends the code (or your authenticator app has it).'),
  connectionId: z.string().optional().describe('Sign in again to this Wealthsimple connection (when its session ended) instead of adding one.'),
  name: name(60).optional(),
})
export type WealthsimpleConnect = z.input<typeof wealthsimpleConnectSchema>


