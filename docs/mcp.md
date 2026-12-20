# MCP server

Chipmunk is also an [MCP](https://modelcontextprotocol.io) server, so an AI agent (Claude and others) can work with your books directly: "what did I spend on dining out last month?", "work through my review queue", "add these receipts". It works through the [REST API](api.md) with the agent's own API key. The key's access applies to everything the agent does, and everything it changes shows up in **Activity** under the key's name.

## Connect an agent

1. Create a key in **App settings → API keys**: *Read only* for questions, *Read and write* to change things. Limit it to one ledger if you like.
2. Connect the agent, over HTTP or stdio.

### Over HTTP

The simplest way, with nothing to install. The endpoint is `/mcp` on the app's server, and it always needs a key.

Claude Code:

```bash
claude mcp add --transport http chipmunk http://localhost:8787/mcp --header "Authorization: Bearer cm_…"
```

Claude Agent SDK:

```ts
mcpServers: {
  chipmunk: { type: 'http', url: 'http://localhost:8787/mcp', headers: { Authorization: `Bearer ${process.env.CHIPMUNK_API_KEY}` } },
}
```

### Over stdio

For agents that start their tools as processes. Build it once with `pnpm build` (or `pnpm --filter @chipmunk/mcp build`), then point the agent at the bundled file. It needs a key too, and the address of the app's server (`CHIPMUNK_API_URL`, `http://localhost:8787` when left out):

```json
{
  "mcpServers": {
    "chipmunk": {
      "command": "node",
      "args": ["/path/to/chipmunk-money/apps/mcp/dist/stdio.js"],
      "env": { "CHIPMUNK_API_URL": "http://localhost:8787", "CHIPMUNK_API_KEY": "cm_…" }
    }
  }
}
```

## What agents get

- **Tools**, listed below. An agent only sees the ones its key's access allows: a *Read only* key gets the read tools, *Read and write* adds the write tools, and *Full access* adds the rest. A key limited to some ledgers still sees tools for app-wide things, like `create_ledger` or changing the shared category list, and the API refuses them.
- **Resources:** `ledger://{ledger}/categories` (a ledger's categories, by group) and `ledger://{ledger}/accounts` (its accounts with balances), for agents that load context up front.
- **Prompts:** *Monthly review* (a month's spending, compared with the months before, with anything unusual) and, for keys that can write, *Work through the review queue*.
- **Instructions** the server gives every agent on how the tools fit together.

How the tools work:

- Most tools take an optional `ledger` (its slug or name). Without it, they use the ledger the app opens, or the key's first ledger when it can't use that one. `list_ledgers` lists them.
- Accounts and categories can be given by name or id.
- Amounts are in dollars, negative for money out (`-12.99`). Results give both cents and a formatted amount. Dates are `YYYY-MM-DD` in the app's time zone.
- Each result has a readable summary and structured data.
- Bulk tools accept `dryRun: true` to preview. `import_transactions` previews until you pass `confirm: true`.
- Give each transaction for `add_transactions` an `externalId` (a bank's id, a receipt number), and retrying never adds it twice.
- A transfer is between two accounts of the ledger (`transferAccount`), and `transferAccount: null` in `update_transaction` means it isn't a transfer any more. It can also link a record with one another ledger holds already: find that record with `list_transactions` in its ledger and give its id as `transferPair`. The record's `transferLedger` then names that ledger. The tools never add a record to another ledger, and nothing links across ledgers by itself. Money to or from an account the user doesn't keep in Chipmunk is a transfer with an account not in Chipmunk: `transferOutside: true` in `add_transactions` or `update_transaction`. It has a transfer category, no other side and no fee or discount, and follows its category's Exclude from totals switch. `transferOutside: false` makes it an expense or income again. Money to or from anyone else is an expense or an income. Categories have a `kind` (`expense`, `income`, `transfer`), and a transfer category is refused on any other transaction with no other account.
- Every category has an Exclude from totals switch (`excludeFromTotals`), on by default for a transfer category and off for the others, and `create_category` and `update_category` set it apart from `kind`. A transaction follows it unless `counting` is set by hand to `exclude` or `include`, and `counted` says whether it counts. The older `notCounted` still works both ways. Spending and income leave out transfers inside the ledger, what's excluded, and what looks like a transfer (`transferHint`: the app's mark on a bank's record that is probably half of a transfer, with no category until it's linked, given a category, or said not to be one with `transferHint: false`).
- A side of a transfer can be a recurring item's payment, like money put in savings every month: `add_recurring_payment` takes one, and the app links one that fits by itself. It stays a transfer with its transfer category. `list_recurring` and `upcoming_payments` mark such an item with `transfer`, and `upcoming_payments` leaves it out of its total. A side of a transfer with another ledger counts in spending or income when its category's switch is off or it is set to `include`, money out as spending and money in as income.
- `record_balance` on an account that isn't shared adds a balance adjustment record for the difference (`adjustment` true), and its line says "balance adjustment" where a category would be. It has no category and never counts. `update_transaction` changes only its date, amount, name, payee, notes and tags, and `delete_transactions` takes it back. On a shared account `record_balance` records the account's total.
- A ledger's review rules (`list_review_rules`, `add_review_rule`, `delete_review_rule`) are texts, like "e-transfer", that keep a bank's or a file's new record uncategorized for the user.
- A credit card can be shared between ledgers (see [Shared accounts](features.md#shared-accounts)). `list_accounts` gives a shared account's balance in the ledger, the whole account's total (for a key limited to some ledgers, the total of those it can use), its home and the ledgers that have it. `list_account_transactions` lists its transactions in every ledger, with each one's tags and a transfer's other account and ledger, `move_transactions` moves some to another ledger that has it, and `split_transaction` splits a card payment between them. `share_account` (*Full access*) sets which ledgers have it and which is its home, and what happens to a ledger's transactions when it's taken out. It also moves an account of any type to another ledger: that ledger alone in `ledgers`, and `rows` "home" for the one it leaves. A move keeps transfers and refund and payback links, across ledgers when the other record stays, and those of the account's deleted transactions, which go along still deleted. A recurring item that a move leaves in two ledgers is active in the one that holds its newest payment and ended in the other. An archived account stays archived. A transaction's `links` then name the other record's `ledger`. `import_transactions` says "already in another ledger" for a row another ledger has.
- A key limited to some ledgers needs every ledger one of these calls touches: both for a move, and the ledger holding the other side of a moved record's transfer or link, every ledger with a share for a split, two or more of the ledgers that have the account for the list (which then has their transactions and balances only), both to link a transfer, a refund or a payback across ledgers or to change, unlink or delete a record linked that way, and both to delete either record of a refund or payback link across ledgers or to change the amount, date or `notCounted` of its money in. `delete_transactions` deletes all of them or none. It sees a link with a record in a ledger it can't use as its kind and amount only. [Security](security.md) has the rules.
- `archive_ledger` on a ledger that is a shared account's home archives nothing at first. It answers with `questions` (which ledger becomes the home), and you call it again with `answers`. When it answers `blockers`, it can't be archived.
- When the API refuses something, the tool returns its message as an error, starting "Not allowed:" for a key without the access. `add_transactions` lists the rows it couldn't add in `failed`, and is an error only when none were added.

Erasing or restoring data, deleting a ledger and managing API keys are left out on purpose: those stay in the app.

## Tools

<!-- reference:start (made by `pnpm docs:update` from the code: edit the code, not this) -->

### Read (a *Read only* key)

#### `list_ledgers`

**List ledgers.** The ledgers (separate sets of books, e.g. "Personal" and "Family") you can use. Every other tool takes an optional `ledger`.

No arguments.

#### `get_month_summary`

**Get a month summary.** Spending, income, savings rate and spending by category for one month (default: this month), compared with the previous month and the 3-month average.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `month` | string | optional | YYYY-MM. Default: this month. |

#### `get_net_worth`

**Get net worth.** Assets, liabilities and net worth today, each account’s balance, and month-end net worth for the past months. Liabilities are what’s owed on credit cards and loans.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `months` | number | optional | Default: `12`. |

#### `search_transactions`

**Search transactions.** Pending ones first, then newest first. Filter by text (payee, name, notes or an amount like 12.99), date range, account, category ("uncategorized" for none), category label, tag, or needsReview, and by a custom report or Only count and Filter out conditions (or what they filter out). Pass `cursor` from the previous result for more.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `query` | string | optional |  |
| `from` | string | optional |  |
| `to` | string | optional |  |
| `account` | string or number | optional |  |
| `category` | string or number | optional | Category name or id, or "uncategorized". |
| `tag` | string | optional |  |
| `needsReview` | boolean | optional |  |
| `label` | string | optional | A category label (such as "Need"): transactions in categories with it. "none" for spending in categories without a label. |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |
| `filteredOut` | boolean | optional | With a report or conditions: the transactions they filter out, not the ones they count. |
| `limit` | number | optional | Default: `50`. |
| `cursor` | string | optional |  |

#### `get_transaction`

**Get a transaction.** One transaction by id.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required |  |

#### `list_review_queue`

**List the review queue.** Transactions waiting for a decision: those with a suggested category to accept or change, those that look like a transfer (`transferHint`: no category, left out of totals until decided), and uncategorized ones. Also lists the expense and income categories you can choose from. Work through it with set_categories and accept_suggestions. One that looks like a transfer is decided with update_transaction: `transferAccount` links it to the other account, `category` makes it an expense or income, and `transferHint: false` says it isn’t a transfer.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `limit` | number | optional | Default: `50`. |

#### `list_review_rules`

**List review rules.** The ledger’s review rules. A new record from a bank or a file whose payee, as it was sent, has a rule’s text in it (whatever its case) is left for the user: no category, no suggestion, no “looks like a transfer” mark, AI isn’t asked, and it is never linked as a transfer or a refund by itself.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |

#### `list_accounts`

**List accounts.** Accounts with current balances. Credit cards and loans are liabilities (their balance is negative when you owe). An account shared with other ledgers shows its home, the ledgers that have it, this ledger’s part as its balance, and the account’s total. For a key limited to some ledgers, the total counts only the ledgers it can use.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `includeArchived` | boolean | optional | Default: `false`. |

#### `list_account_transactions`

**List a shared account’s transactions in every ledger.** A shared account’s transactions in whichever ledger holds them, pending ones first, then newest first, each with the account’s total balance after it, like the bank’s statement. A split payment is listed once, with its shares. Each has its tags and, for a side of a transfer, the other account and the ledger that holds the other side. Only for a shared account. A key limited to some ledgers gets only the transactions of the ledgers it can use, and each balance counts only those ledgers. It must be able to use at least two of the ledgers that have the account. For one ledger’s own, use search_transactions with `account`. Pass `cursor` from the previous result for more.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `account` | string or number | required |  |
| `from` | string | optional |  |
| `to` | string | optional |  |
| `limit` | number | optional | Default: `100`. |
| `cursor` | string | optional |  |

#### `list_categories`

**List categories.** Categories by group, with your labels on them (such as Need or Want), each with its `kind`: `expense`, `income` or `transfer`. A transfer category is for a transfer: between two of your accounts, or with an account not in Chipmunk (`transferOutside`), and is refused on any other transaction with no other account. Each category has an Exclude from totals switch (`excludeFromTotals`), on by default for a transfer category and off for the others: its records are left out of spending and income unless one is set to count.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `includeArchived` | boolean | optional | Default: `false`. |

#### `list_tags`

**List tags.** Tags with how many transactions use each.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |

#### `list_recurring`

**List recurring payments.** Bills, subscriptions, instalment plans, regular income and regular transfers between two accounts (`transfer`). `suggested` ones were detected from history and wait to be confirmed or dismissed. `ended` ones include paid-off plans. Alerts flag missing payments and price changes.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `status` | "suggested" \\| "active" \\| "dismissed" \\| "ended" | optional |  |

#### `upcoming_payments`

**List upcoming payments.** Expected payments from confirmed recurring items in the next days, including overdue ones. A transfer between two accounts (`transfer`) is listed but not in the total.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `days` | number | optional | Default: `30`. |

#### `recurring_payment_candidates`

**Find payments to add to a recurring payment.** Transactions you could add to a recurring item with add_recurring_payment, like an instalment plan’s down payment or its last payment (the remainder), which the app doesn’t link because their amount differs. Not linked to an item (a side of a transfer can be one), the same way as the item (money out or in), from its account if it has one, at any amount. Without `search`: from around its dates. Its payees’ and ones like them come first (`likely`).

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required | The recurring item’s id, from list_recurring. |
| `search` | string | optional | Words to find (payee, name, notes or amount), at any date. |

#### `spending_by_category`

**Spending by category.** Totals by category for a date range (default: this month so far). Use kind "income" for income. With `report` or conditions, only what they count.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `from` | string | optional |  |
| `to` | string | optional |  |
| `kind` | "expense" \\| "income" | optional | Default: `"expense"`. |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |

#### `spending_trend`

**Spending trend.** Monthly spending and income for the past months, with the biggest categories (or groups) each month. With `report` or conditions, only what they count.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `months` | number | optional | Default: `6`. |
| `end` | string | optional | Last month to include (YYYY-MM). Default: this month. |
| `groupBy` | "category" \\| "group" | optional | Default: `"category"`. |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |

#### `top_payees`

**Top payees.** Where the money went: payees by total spending for a date range (default: this month so far), each purchase less its refunds and paybacks. With `report` or conditions, only what they count.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `from` | string | optional |  |
| `to` | string | optional |  |
| `limit` | number | optional | Default: `15`. |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |

#### `income_vs_spending`

**Income vs spending.** Income, spending, net and savings rate per month for the past months. With `report` or conditions, only what they count.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `months` | number | optional | Default: `12`. |
| `end` | string | optional |  |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |

#### `list_custom_reports`

**List custom reports.** Reports you saved in the app: each one’s filter in words, its range and comparison, and anything it refers to that’s gone. Pass a name to get_report to run one.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |

#### `get_report`

**Get a report.** Spending and income for a range, filtered: a custom report by name (list_custom_reports), and/or your own Only count and Filter out conditions, added to its filter. Spending and income are filtered apart. Refunds and paybacks go with the purchase they’re linked to, and amounts are your share after them. Gives spending, the average of complete months, income, saved, the change against a comparison period by category group, and the biggest purchases filtered out. For example, regular spending: filterOut [{ tags: ["one-off"] }, { atLeast: 1000, recurring: "none" }].

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |
| `range` | string | optional | 3m, 6m, 12m or 24m (ending this month), ytd, last-year, or months like 2025-11..2026-10. Default: the report’s, or 12m. |
| `compare` | "previous" \\| "last-year" \\| "none" | optional | previous: the months just before. last-year: the same months a year before. Default: the report’s, or previous. |

### Write (a *Read and write* key)

#### `add_transactions`

**Add transactions.** Adds up to 100 transactions. Give each an `externalId` (for example the bank’s id) to make retries safe: one that the account already has is not added again. Leave out `category` and the app suggests one from your history (or AI), flagged for review. A transfer is between two accounts of the ledger (`transferAccount`), or with a record another ledger holds already (`transferPair`). Money to or from an account the app doesn’t keep is a transfer with an account not in Chipmunk (`transferOutside`). Money to or from anyone else is an expense or an income, and a transfer category on one is refused.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `transactions` | object[] | required |  |

#### `update_transaction`

**Update a transaction.** Changes only the fields you give. Setting `category` also teaches the app this payee, and undoes a split by category (split_by_category). `tags` replaces all tags. A transfer category is only for a transfer: on a transaction with no other account it is refused, unless `transferOutside` is true or it is a transfer with an account not in Chipmunk already. In a transfer, a side from a bank or a file keeps its amount (change the other side’s, or set a fee or a discount), and a change that leaves the two sides unbalanced is refused. A transfer linked with a record in another ledger: changing its amount, fee or category, or ending the link, needs a key that can use both ledgers, and never changes that record’s amount, date or payee. So does changing the amount, date or whether it is excluded (`counting` or `notCounted`) of money in linked as a refund or payback with a purchase or bill in another ledger, which counts it.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required |  |
| `date` | string | optional |  |
| `time` | string or null | optional | Its time of day (HH:MM, local; null: none). Moving the date keeps it. |
| `amount` | number | optional | In dollars, e.g. -12.99. Negative is money out (spending); positive is money in. |
| `payee` | string | optional |  |
| `name` | string or null | optional | What it is, like “Suitcase”; null clears it. For a recurring item’s payment it renames the item, which all its payments share. |
| `account` | string or number | optional |  |
| `category` | string or number or null | optional | Category name (e.g. "Groceries") or id. null or "none" leaves it uncategorized. |
| `notes` | string or null | optional |  |
| `tags` | string[] | optional |  |
| `pending` | boolean | optional |  |
| `notCounted` | boolean | optional | The older way to set `counting`: true is `exclude`, false takes an `exclude` off (it then follows its category, and an `include` stays). Left aside when `counting` is given, and on any transfer. |
| `counting` | "category" \\| "exclude" \\| "include" | optional | `exclude`: left out of spending and income, whatever its category says. `include`: counted, whatever its category says. `category`: it follows its category’s Exclude from totals switch again. Changing its category never changes this. Wins over `notCounted`. Left aside on a transfer inside the ledger, which never counts. On a transfer with a record in another ledger it is this ledger’s side only, money out then counting as spending and money in as income. Becoming a transfer, or no longer being one, sets it back to `category` unless this is given. `include` on a share of a split payment is refused. |
| `transferHint` | false | optional | false: “It’s not a transfer”, for one the app marked as looking like a transfer (`transferHint`). The mark goes for good, it counts again, and a category is suggested from your history. |
| `transferAccount` | string or number or null | optional | Makes it a transfer with that account (name or id), or changes the account, as add_transactions does. null: not a transfer any more. It is an expense or income again, with no category, and so is its other side. The other side is deleted only when the app added it for this transfer, and a record that was there on its own stays, as one in another ledger always does. An expense or income `category` on a transfer ends it the same way, in that category. A payment of a recurring item stays its payment either way, and takes the item’s category when it stops being a transfer. A `category` given then is the item’s, and goes on all its other payments too. |
| `transferFee` | number | optional | In dollars: this side’s fee. Money out is the transfer’s amount plus the fee less the discount, money in the amount less the fee plus the discount. Only for a transfer. Reports have no line for it: a side that counts counts it in its amount. The two sides must balance: what leaves, less its fee, plus its discount, is what arrives, plus its fee, less its discount. |
| `transferDiscount` | number | optional | In dollars: this side’s discount. See `transferFee`. |
| `pairFee` | number | optional | In dollars: the other side’s fee, when `transferAccount` or `transferPair` names it. Also for a record another ledger holds. |
| `pairDiscount` | number | optional | In dollars: the other side’s discount. |
| `transferPair` | number | optional | The id of the record in the other account that is this transfer’s other side, when the app would pick the wrong one. It must fit (the other direction, the same amount, within 31 days, in any category). It may be a record another ledger holds, in a ledger this key can use too (find it with list_transactions there): the two are linked as they are, each stays in its ledger and takes that ledger’s transfer category. `transferAccount` can be left out. |
| `transferNew` | boolean | optional | true: none of the records in `transferAccount` is its other side. It waits for the bank’s record when that account is synced, and otherwise the record is added there. Never in another ledger: link a record that ledger holds with `transferPair`. |
| `transferOutside` | boolean | optional | true: a transfer with an account not in Chipmunk, money to or from an account the app doesn’t keep. It has no other side and no fee or discount. Its `category` must be a transfer category, and left out it keeps the transfer category it has or takes the ledger’s. Not with `transferAccount`, `transferPair` or `transferNew`. A transfer with another account loses its other side, as with `transferAccount: null`. false, on one that is a transfer with an account not in Chipmunk: it is an expense or income, in the `category` given or none. |

#### `link_transactions`

**Link refunds and paybacks.** Sets what money in pays back (or, given a bill, what paid it back), replacing its links: a `refund` from the merchant, or a `payback` from someone sharing a bill you paid. One payback can cover several bills, each with its amount, and a bill can be paid back by several. Linked in full to one bill, money in takes its category; reports count each link in its bill’s category, a payback in the bill’s month. The other record may be one another ledger holds, in a ledger this key can use too (find it with list_transactions there): the link counts in the ledger of the purchase or bill, and the money in keeps its own category. An empty list unlinks it.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required | The money in (or the bill). |
| `links` | object[] | required |  |

#### `set_categories`

**Set categories.** Sets the category of many transactions at once, each to its own category. This is how to work through the review queue: it also teaches the app, so the same payee is categorized automatically next time. A transfer keeps its category when the new one is an expense or income category: use update_transaction to make it an expense or income again. A transfer category goes on both sides of a transfer, and the whole request is refused when any of the transactions has no other account and isn’t a transfer with an account not in Chipmunk already (`transferOutside`) or in that category already. Try `dryRun: true` first for big changes.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `assignments` | object[] | required |  |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `accept_suggestions`

**Accept suggested categories.** Accepts the suggested category on the given transactions (or on every one with `all: true`). Accepting teaches the app your habits. One that looks like a transfer (`transferHint`) has no suggestion and is left waiting.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `ids` | number[] | optional |  |
| `all` | boolean | optional |  |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `set_payee_choice`

**Choose what happens to a payee.** For a payee (as it appears on its transactions): `always` sets one category on its transactions waiting for review or uncategorized, and on new ones without review. `review` never sets one on its own: for payees that can be several things, like e-transfers and transfers. `ask` (the default) suggests one to review each time. With a transfer category, `always` files nothing: the payee’s new records from a bank or a file are marked as looking like a transfer instead. To keep every record whose payee has some text in it for yourself, use add_review_rule.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `payee` | string | required | The payee, e.g. "A&W RESTAURANTS #123"; store numbers and card noise don’t matter. |
| `mode` | "always" \\| "ask" \\| "review" | required |  |
| `category` | string or number | optional | For `always`: the category, by name or id. |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `add_review_rule`

**Add a review rule.** Adds a text, like "e-transfer": new records from a bank or a file with it in their payee stay uncategorized for the user to file or link (see list_review_rules). Records already there keep the category or the mark they have.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `pattern` | string | required | The text to look for in the payee as sent, whatever its case. |

#### `delete_review_rule`

**Delete a review rule.** Deletes a review rule by its id (list_review_rules). The records it held are categorized and linked like any other from the next sync or import on.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required |  |

#### `delete_transactions`

**Delete transactions.** Deletes transactions. They can be restored in the app for 30 days. A transfer entered in the app is one thing: both sides go. Of a transfer matched from records that were there, only the side you name goes, and the other is an expense or income again with no category. The same goes for one linked with a record in another ledger, which stays there and needs a key that can use both ledgers. So does deleting either record of a refund or payback link across two ledgers. All of them are deleted, or none: when one is refused, nothing is deleted. Use `dryRun: true` to check first.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `ids` | number[] | required |  |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `move_transactions`

**Move transactions to another ledger.** Moves transactions on a shared account to another ledger that has it, where they count from then on. All of them move, or none. Each keeps its category when the other ledger has one of the same name, and its tags. Their transfers and their refund and payback links are kept, also when the other record stays: the two then name each other across the two ledgers, a transfer with each side in its own ledger’s transfer category, a link counted in the ledger of the purchase or bill. A transfer still waiting for its other side on an account the other ledger doesn’t have no longer waits. A recurring item goes with its payments: moving one payment of a recurring item moves all its payments that can move, and the item (`recurringItems`), so `moved` can be more than you asked for. When some of its payments stay, both ledgers have the item: it is active in the one that holds its newest payment and ended in the other (`staysActive`). Tell the user before you move one. When the other ledger has an active recurring item for the payee that these payments don’t fit, nothing moves, and the error says to end or change one of the two items first. A split payment and its shares can’t be moved. Needs a key that can use both ledgers, and every ledger that holds the other side of a transfer or link of theirs. Use `dryRun: true` to see what would go along first.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `ids` | number[] | required | Transactions this ledger holds, on accounts shared with `to`. |
| `to` | string | required | The ledger they go to (slug or name): another ledger that has their account. |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `split_transaction`

**Split a card payment between ledgers.** Splits a card payment on a shared account between the ledgers that have it: give one amount for each ledger other than the account’s home, and the home keeps the rest. Each ledger counts its share as a card payment, not as spending or income. Sending the shares again changes the split, and an empty `shares` undoes it. Needs a key that can use the ledger that holds the payment and every ledger with a share.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required | The payment: money in on a shared account that is a transfer, looks like one (`transferHint`), or is in a transfer category, held by this ledger. |
| `shares` | object[] | required | One `{ ledger, amount }` for each ledger other than the home that gets part of it: the ledger by slug or name, the amount in dollars, above zero. Together they can’t be more than the payment. When the ledger that holds the payment isn’t the home, its own amount is what it keeps. Empty: the split is undone. |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `split_by_category`

**Split a transaction into categories.** Gives one transaction two or more parts, each with a category, an amount and a note, for a purchase that belongs in more than one category (groceries and pharmacy on one receipt). The parts add up to its amount. It stays one transaction, and reports count each part in its own category. Sending the parts again changes the split, and an empty `parts` undoes it. Setting one category with update_transaction undoes it too. Not for a transfer or a card payment. This is not split_transaction, which shares a card payment between ledgers.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required |  |
| `parts` | object[] | required | Two or more parts that add up to the transaction’s amount. Parts in the same category become one. Empty: the split is undone, and it keeps its largest part’s category. |

#### `create_account`

**Create an account.** Its balance adds up its transactions, from the opening balance or the latest recorded balance. record_balance sets it on a day by adding a balance adjustment record for the difference. Investments, loans and property mostly move that way, since their value changes on its own.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `name` | string | required |  |
| `type` | "chequing" \\| "savings" \\| "credit" \\| "cash" \\| "investment" \\| "loan" \\| "property" \\| "other" | required |  |
| `openingBalance` | number | optional | In dollars. For a credit card or loan you owe on, use a negative number. Default: `0`. |
| `openingDate` | string | optional |  |
| `institution` | string | required | Where it’s held, e.g. “TD” or “Wallet”: an institution you already have (by name), or a new one. |
| `notes` | string | optional |  |

#### `update_account`

**Update an account.** Rename, change details, or archive (hide from lists while keeping its history).

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `account` | string or number | required |  |
| `name` | string | optional |  |
| `institution` | string | optional | Move it to this institution (by name; a new name adds one). |
| `notes` | string or null | optional |  |
| `archived` | boolean | optional |  |

#### `rename_institution`

**Rename an institution.** Renames the bank or other place accounts are held. Its accounts move with it, and a synced one keeps its match to the bank.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `institution` | string or number | required |  |
| `newName` | string | required |  |

#### `record_balance`

**Record an account balance.** Sets the balance at the end of a day (default today). Mostly for investments, loans and property. On an account that isn’t shared it adds a balance adjustment record for the difference, which has no category and is never counted in any report. No difference adds nothing, and a day before the account’s opening date is refused. On a shared account it records the account’s total: recording again on the same day replaces it. Not for a synced account, whose balance is the bank’s.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `account` | string or number | required |  |
| `balance` | number | required | In dollars; negative for money owed. |
| `date` | string | optional |  |

#### `create_category`

**Create a category.** Adds a category, in a group (created if it doesn’t exist yet). If the ledger uses the shared category list, it’s added there, so every ledger that shares gets it.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `name` | string | required |  |
| `group` | string | optional |  |
| `kind` | "expense" \\| "income" \\| "transfer" | optional | `expense` (the default), `income`, or `transfer` (for transfers between two of your accounts). |
| `isIncome` | boolean | optional | The older way to say `kind: "income"`. Left aside when `kind` is given. Default: `false`. |
| `excludeFromTotals` | boolean | optional | The Exclude from totals switch: its records are left out of spending and income, unless one is set to count. Left out: on for a transfer category, off for the others. It doesn’t set the kind. |
| `labels` | string[] | optional | Labels to put on it (created if new), such as "Need". |

#### `update_category`

**Update a category.** Rename, move to another group (its colour comes from the group), set its labels, or archive it (hide it from pickers). If the ledger uses the shared category list, renames, groups and labels change it for every ledger that shares, and archiving turns it off in this ledger only; turning off one its transactions use needs `moveTo` (another category for them, or null to leave them uncategorized). With its own list, its transactions keep an archived category.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `category` | string or number | required |  |
| `name` | string | optional |  |
| `group` | string or null | optional | Group name; null to remove it from its group. |
| `kind` | "expense" \\| "income" \\| "transfer" | optional | `expense`, `income` or `transfer`. |
| `isIncome` | boolean | optional | The older way to change `kind`. Left aside when `kind` is given. |
| `excludeFromTotals` | boolean | optional | The Exclude from totals switch. It doesn’t change the kind. A switch never set differently from its kind’s default follows a new `kind`. Turning it off on a category that shares of a split payment use is refused. In the shared list it applies in every ledger that shares. |
| `labels` | string[] | optional | Its labels, replacing the ones it has (new ones are created). [] removes them all. |
| `archived` | boolean | optional |  |
| `moveTo` | string or number or null | optional | Shared list, turning a category off: where its transactions go (null: uncategorized). |

#### `merge_category`

**Merge a category into another.** Moves every transaction, recurring payment and learned payee from one category to another, then deletes the first. The other category keeps its name, group and labels. If the ledger uses the shared category list, this happens in every ledger that shares. Ask the user before doing this.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `category` | string or number | required | The category that goes away. |
| `into` | string or number | required | The category that takes over. |

#### `label_categories`

**Label categories.** Puts a label (such as "Need" or "Want") on several categories at once, or takes it off. The label is created if it doesn’t exist yet. Other labels on those categories stay.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `label` | string | required |  |
| `add` | string or number[] | optional | Categories to put the label on. Default: `[]`. |
| `remove` | string or number[] | optional | Categories to take it off. Default: `[]`. |

#### `rename_tag`

**Rename a tag.** Renames a tag on every transaction that has it.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `tag` | string | required |  |
| `newName` | string | required |  |

#### `confirm_recurring`

**Confirm a recurring payment.** Turns a suggested recurring payment into an active one, so it shows in upcoming payments and gets alerts.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required |  |

#### `dismiss_recurring`

**Dismiss a recurring payment.** Dismisses a suggestion (or stops tracking an item). It won’t be suggested again.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required |  |

#### `add_recurring_payment`

**Add a payment to a recurring payment.** Adds a transaction to a recurring item at its own amount: an instalment plan’s down payment, a first payment that covers part of a period, its last one (the remainder), or one the app didn’t link. It’s counted and takes the item’s category, but the item’s usual amount stays (it’s no price change). A side of a transfer can be added too: it stays a transfer, keeps its transfer category and counts only as a transfer does (`counted`). Find one with recurring_payment_candidates. The item must be active or ended, the payment from its account, and a plan takes no more payments than it has. Ask the user before adding one they didn’t name.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `id` | number | required | The recurring item’s id. |
| `transactionId` | number | required |  |

#### `create_recurring`

**Create a recurring payment.** Adds a bill, subscription, instalment plan or regular income by hand. Matching transactions are linked to it as they arrive, and an instalment plan (`payments`) ends after its last one. For a regular transfer, give the payee its transfers have (“Transfer” for one entered with no payee of its own): it counts as a bill until its first payment is a transfer, and the item never makes a record a transfer itself.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `payee` | string | required | The payee as it appears on statements, like "Klarna"; payments are matched by it. |
| `name` | string | optional | What it is, like "Dyson vacuum", shown in place of the payee. |
| `amount` | number | required | Expected amount in dollars; negative for bills. |
| `cadence` | "weekly" \\| "biweekly" \\| "semimonthly" \\| "monthly" \\| "quarterly" \\| "yearly" | required |  |
| `nextDate` | string | required | The next (or a recent) date it happens; later dates follow the cadence. |
| `category` | string or number or null | optional | Category name (e.g. "Groceries") or id. null or "none" leaves it uncategorized. |
| `account` | string or number | optional |  |
| `secondDay` | number | optional | Semi-monthly: the other day of the month (31 for the last day); nextDate gives the first. |
| `payments` | number | optional | An instalment plan: how many payments it has in all, like 4 for Pay in 4. |
| `paidSoFar` | number | optional | An instalment plan: how many are paid already, including ones from before the ledger’s history. |
| `fullPrice` | number | optional | An instalment plan: the total of all its payments in dollars, as the lender shows it, interest included. Its last payment is what’s left of it. Negative like its amount. |

#### `save_custom_report`

**Save a custom report.** Saves a filter as a custom report the app shows under Reports (and get_report runs). A new name makes a new report, from another report’s filter (`report`) with the conditions given added. An existing name needs `replace: true`: the conditions given then take the place of that side’s Only count and Filter out (picked and put back transactions stay), and range, compare and groupBy change when given.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `name` | string | required |  |
| `report` | string or number | optional | A custom report’s name or id (list_custom_reports): use its filter. |
| `spending` | object | optional | Conditions for spending, added to the report’s. |
| `income` | object | optional | Conditions for income, added to the report’s. |
| `replace` | boolean | optional | Change the report with this name. Default: `false`. |
| `range` | string | optional | 3m, 6m, 12m or 24m (moving with today), ytd, last-year, or fixed months like 2025-11..2026-10. Default: none, so it opens with any range. |
| `compare` | "previous" \\| "last-year" \\| "none" | optional |  |
| `groupBy` | "category" \\| "group" | optional |  |

#### `delete_custom_report`

**Delete a custom report.** Deletes a saved report. Transactions don’t change.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `report` | string or number | required | Its name or id. |

#### `import_transactions`

**Import transactions.** Imports rows from a bank statement into one account. First call it without `confirm` to see which rows are new, which look like duplicates, and the category each would get. Then call again with `confirm: true` to import the new ones as one batch. To take an import back, delete its transactions. Into a shared account, a new row that is a payment of a recurring item in one other ledger that has the account goes to that ledger (`routed`), when this key can use it.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `account` | string or number | required |  |
| `rows` | object[] | required |  |
| `fileName` | string | optional |  |
| `confirm` | boolean | optional | Default: `false`. |

#### `sync_banks`

**Sync bank accounts.** Fetches new transactions and balances from the connected banks (through SimpleFIN, Plaid or Wealthsimple) now, instead of waiting for the next automatic sync (as often as App settings → Bank sync says for each service: by default every 6 hours for SimpleFIN, every hour for Plaid, every 2 hours for Wealthsimple). SimpleFIN allows only about 24 updates a day, so don’t call this repeatedly.

No arguments.

### Full access (a *Full access* key)

#### `create_ledger`

**Create a ledger.** A new, separate set of books with default categories. `start: "demo"` fills it with sample data.

| Argument | Type | | What it is |
|---|---|---|---|
| `name` | string | required |  |
| `color` | string | optional |  |
| `start` | "empty" \\| "demo" | optional | Default: `"empty"`. |

#### `share_account`

**Share an account with other ledgers.** Sets which ledgers have an account, and which is its home: the ledger new transactions from sync and CSV go to, and where its settings are changed. Only credit cards can be shared. Any account, of any type and synced or not, can be moved to another ledger: give that one ledger alone in `ledgers`, and `rows` "home" for the ledger it leaves. Everything of it goes there: its transactions, recurring items, opening balance and recorded balances, and its bank link, so its next sync lands there. Its transfers and refund and payback links are kept, across the two ledgers when the other record stays, and so are those of its deleted transactions, which go along still deleted. A recurring item goes with its payments on the account: one with payments on other accounts also stays, active in the ledger that holds its newest payment and ended in the other (a notice says which). An archived account stays archived. `ledgers` is every ledger that will have it, the home included. Adding a ledger moves nothing and changes no balance: it can then enter transactions on the account, and take ones moved to it (move_transactions). Taking a ledger out that holds transactions on the account needs `rows` for it. Only the home in `ledgers` stops the sharing. Call it in the account’s home, with a key that can use the home and every ledger added (every ledger that has the account, when one is taken out). Use `dryRun: true` first: it gives each ledger’s balance before and after. A ledger the key can’t use is given by name only, with no count or balance.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | optional | Ledger slug or name, e.g. "personal". Leave out to use your default ledger. |
| `account` | string or number | required |  |
| `ledgers` | string[] | required | Every ledger that will have the account (slugs or names), its home included. |
| `home` | string | optional | The ledger that will be its home (slug or name): one of `ledgers`. The current home when left out. |
| `rows` | object | optional | For each ledger taken out that holds transactions on the account, by slug or name: "home" moves them to the home, "keep" keeps them in that ledger on a new manual account of its own (its pending ones from the bank still go home). |
| `dryRun` | boolean | optional | Report what would change without changing anything. Default: `false`. |

#### `archive_ledger`

**Archive a ledger.** Hides a ledger from the app’s switcher while keeping all its data. It can be restored in App settings → Ledgers. A ledger that is a shared account’s home is asked which ledger becomes the home first: the tool then answers with `questions` and archives nothing. Call it again with `answers`, each question’s `id` with the `value` of the option chosen. When `blockers` isn’t empty it can’t be archived, whatever the answers.

| Argument | Type | | What it is |
|---|---|---|---|
| `ledger` | string | required | Ledger slug or name. |
| `answers` | object | optional | The answers to the questions it asked: each question’s `id` with the chosen option’s `value`. |

<!-- reference:end -->
