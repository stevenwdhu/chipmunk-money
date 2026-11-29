# Features

Everything Chipmunk does, in more detail than the README.

- **Ledgers:** separate sets of books with their own accounts, categories and reports. Switch from the top of the sidebar (or the phone header). Each ledger has its own address (`/l/family/transactions`), so tabs and devices can sit in different ledgers.
- **Transactions:** quick add from a bottom sheet on your phone (or press <kbd>N</kbd> on desktop), transfers between accounts, tags, notes, search and filters, bulk edit, undo. Pending transactions are listed on top with a Pending tag, newest first, and under one Pending heading on a phone.
- **On a phone:** the Transactions tab is a calendar, a month with a dot under each day that has transactions and the picked day's transactions under it. Swipe it to change month, fold it to one week with its handle, or tap the date in the top bar for a date picker. Search is a screen of its own from the top bar: all dates, recent searches, a filter with a date range, the number of entries and their total, and **Select** for bulk changes. A transaction opens as an overview first, with Edit, Delete, Mark as refund and Paid back by others.
- **Synced accounts keep the bank's amounts:** an existing transaction's amount in an account that syncs with a bank can't be typed over until you choose **Overwrite**, and saving a new amount asks first.
- **Transfers:** money between two accounts has two sides, Transfer out and Transfer in, one row in each account. The amount is the same on both, and each side can have its own fee and discount: money out is the amount plus the fee less the discount, money in is the amount less the fee plus the discount. Each row shows its own side's total, with "including fee $1.00" or "including discount $5.00" by it. Transfers are left out of reports, and their fees and discounts with them. Pick Transfer in the transaction form, also when editing one. The form shows the two sides as From and To, with a button between them that swaps the two. A transfer can have a name, kept the same on both sides. One with an account is called by its other account until you name it: “Transfer to Savings” on the side that pays, “Transfer from Chequing” on the one that receives. The other end is your choice of two: with an account of the ledger, or with a payee (someone outside the app, with no other side). Fees and discounts need both accounts in the same currency.
  - **The other side is found by itself.** A row already in the other account that fits (the other direction, the same amount once its own fee and discount are counted, within 5 days) becomes the other side. With none, and that account synced with a bank, the transfer waits ("Waiting for the other side from Savings") and is bonded when the bank's row arrives. With none, and the account not synced, the app adds the record there. After each sync and import, two rows from a bank or a file in two accounts of the ledger, both in a category left out of totals (like Transfer), the same amount the other way within 5 days, are bonded too. "Not a transfer" keeps two rows from being bonded again, until you name that account as the other end yourself.
  - **Choosing the other side.** When the app would pick the wrong record, like an expense of the same amount, the form lists the records in the other account that could be the other side (the other direction, the same amount, within 31 days, in any category), with the one the app would pick already chosen. Pick another, or the last line, "A new record" ("Wait for the bank's record" when that account syncs), to say none of them is. Records passed over that way are never bonded to it later. This works when editing a transfer too, and a record once marked "Not a transfer" can be chosen again.
  - **Keeping the sides in step.** A side entered in the app follows its other side's amount, date and status, keeping its own fee and discount, also when a bank sync changes that side. A side from a bank or a file is never changed by its other side, and neither is one entered in the app that a bank sync has since taken as its own.
  - **Undoing it.** Making a transfer an Expense or Income again, or naming another account or outside, takes its other side off. One entered in the app is deleted (it can be restored), and one from a bank or a file stays as it is, no longer a transfer of this one. Setting a category on many transactions at once leaves a transfer with another account as it is when the category counts in totals. The row that's no longer a transfer loses its fee and discount. Deleting a side does the same to its other side, and restoring it brings back what was deleted with it.
- **Smart categories:** the app suggests categories from the ones you've picked before, for money in and money out separately. When you set one, choose what happens to that payee: always that category (its other transactions waiting for review are done too, and new ones need no review), ask each time, or always review it yourself (for e-transfers and transfers that can be several things). Ledger settings → Payees lists your choices. New payees can go to an LLM of your choice (a primary provider and a fallback, both optional), and its suggestions wait for your review.
- **Accounts and net worth:** chequing, credit cards, cash, investments, loans and property, each under its institution (your bank, or e.g. "Wallet" for cash), which is how the sidebar groups them. Some accounts follow your transactions. Others you update by hand. Net worth history is included.
- **Shared accounts:** one credit card used by two sets of books can be in both ledgers. Each keeps its own transactions on it and its own part of the balance, transactions move between them, and a card payment can be split. See [Shared accounts](#shared-accounts) below.
- **Recurring items:** subscriptions and bills are detected from your history for you to confirm: three payments in a row on schedule, or four of the last seven due dates (one that came early doesn't break it, nor a name the bank changed), each within 5% and a day (plus weekends) of what's expected, both adjustable. One payee can have several, like iCloud and Apple Music. Instalment plans are recurring items with a number of payments: progress, what's left and when it ends, and they end on their own after the last payment. A payment at an amount of its own, like a down payment or a last payment that's the remainder, can be added to a plan by hand: it counts, and the plan's usual amount stays. Give a plan its full price (what Klarna or Affirm shows as the total of its payments) and its last payment is what's left of it: shown in what's left and what's coming up, expected when it comes, and kept apart from another plan's payment from the same payee. When the payments don't add up to the full price, the app offers the one that makes them add up exactly, like a down payment from before the others, and asks before taking a payment that came long after its due date. Pay in 4 plans (Klarna, Afterpay and others) are found after two payments, named after the store when the bank's description says, and plans you've already paid off are found too, with their full price, so your history is easy to organize. Any item can have a name of its own besides its payee, shared by all its payments. Other transactions can have their own name too, like "Suitcase". Names show in the transactions table's Name column, and search finds them. The app warns when a payment is missing or the price changed, and shows the next 30 days. A pending transaction isn't taken as a payment on its own: it's matched when it posts, and one you add to an item yourself stays. When the bank starts sending a slightly different payee name, it asks whether that payment is the item's, and if it is, payments under the new name match from then on.
- **Reports:** spending by month and category, income vs spending, savings rate, top payees, tag totals and CSV export. Filter what counts (by category, tag, payee, words, amount, account or recurring, or one purchase at a time), for spending and income apart, to see your regular spending without the big one-offs, and compare it with the months before or a year before. Save a filter as a custom report: it opens the same on every device, and through MCP (`get_report`).
- **CSV import:** column mapping that remembers each bank, duplicate detection, categories from history, refunds and card payments recognized, and a list of recent imports. To take an import back, select its transactions and delete them.
- **Bank sync:** connect your banks through [SimpleFIN Bridge](https://www.simplefin.org/), [Plaid](https://plaid.com) or Wealthsimple (unofficial), side by side. Their transactions and balances arrive on a schedule you choose (from every hour to once a day), categorized from your history, with pending charges replaced when they post.
- **Settings:** *Ledger settings* (name and colour, which categories it uses, tags, CSV import and export, the full backup and how to restore it, erase) and *App settings* (time zone, appearance, managing all ledgers with a full backup, the shared categories, bank connections, AI providers with a connection test and a list of what AI was asked to do, with retry of what failed (see [What AI was asked](#what-ai-was-asked) below), API keys).
- **Categories:** one shared list of groups, categories and Needs/Wants labels in App settings, reordered by dragging their handles (a category can be dragged into another group). Each ledger turns off the ones it doesn't need (choosing where their transactions go), or keeps its own list instead. Switching back matches its categories to the shared list, asking about each one the list doesn't have.
- **Split into categories:** one charge that's several things, like groceries and a prescription on one receipt, stays one transaction with a part in each category. **Split into categories…** under the category in the transaction form gives a line per part, each with a category, an amount and an optional note, and the last line gets the rest of the amount. It saves once the parts add up, two or more of them. **Undo split** puts it back to one category. In lists the transaction shows **Split by category** and its parts under it (a shared account's All ledgers list has the mark without the parts), filtering by a category or a label finds it by any part (the totals count that part), and reports, the CSV export (one row per part) and the API (`PUT /transactions/{id}/parts`, MCP `split_by_category`) count each part in its own category. Setting one category on it, in the list's bulk bar or the API, undoes the split. A transfer, a card payment, a refund or payback that has the category of what it pays back, and a payment split between ledgers can't be split into categories. Nothing is learned for the payee from a split. A refund or payback linked to a split purchase comes off every part by its share, to the cent, in reports and in the CSV export. The list keeps such a refund whole, under the category of the purchase's largest part, and under a report's filter on categories the list's totals count a split transaction whole and say so.
- **API:** everything the app does goes through a documented [REST API](api.md) (`/api/v1`, interactive docs at `/api/docs`), so scripts and AI agents can do anything you can. Each agent gets its own API key with limited access, and **Activity** shows what each one changed.
- **[MCP server](mcp.md):** AI agents (Claude and others) connect at `/mcp` or over stdio to search transactions, work the review queue, add transactions, and answer questions about your spending.

## Shared accounts

One credit card is often used by two sets of books: your own spending and the family's, on the same Visa. Sharing the card puts it in both ledgers. Each transaction on it is in one ledger only. A ledger's balance on the card is what its own transactions add up to, and the ledgers' balances together are the account's total, which is what the bank says you owe.

Only credit cards can be shared for now.

### The home ledger

One of the ledgers that have the card is its **home**, the ledger the card was in when you shared it unless you choose another. Two things happen there:

- **New transactions land there.** What a bank sync or a CSV import brings goes to the home, except a payment of another ledger's recurring item, which goes to that ledger (see [New payments follow their recurring item](#new-payments-follow-their-recurring-item)). From the home you move what belongs to another ledger.
- **The account is looked after there.** Its name, type, starting balance and notes, its bank link, **Update balance**, **Import CSV**, **Share with…** and **Delete account** are in the home only.

### Sharing a card

Open the card in the ledger it's in and choose **Share with…** in its menu. The menu has it for a credit card, once there's more than one ledger. Tick the ledgers that should have the card, pick which one is its **Home**, and save.

Nothing already recorded moves and no balance changes. The other ledger gets the card under an institution of the same name, with no transactions on it yet. An archived ledger can't be given a card.

### What each ledger sees

- **Accounts** shows the card with a **Shared** mark and this ledger's balance on it, with the whole account's under it ("of $300.00"). In a ledger that isn't the home it says **Managed in Personal** where the sync status would be.
- **The account's page** shows "Owed in Family", and under it the whole account: "$300.00 owed on the whole account · Home: Personal". In the home that line ends "Shared with Family".
- **Its transactions** have a **This ledger / All ledgers** switch. *This ledger* is what this ledger holds. *All ledgers* is every ledger's, in the same table as every other list, with a Ledger column and the whole account's balance after each one, so it reads like the bank's statement. Its columns move and resize like the rest, the Ledger column too, and keep the order and widths you set. Another ledger's transaction is read-only there ("In Family. Move it here to edit it."), and opening it shows its details with **Move to…**.
- Everything else (Transactions, the review queue, reports, recurring items, net worth) counts only what this ledger holds.

### Moving transactions between ledgers

**Move to…** sends a shared account's transactions to another ledger that has it, in any direction: from the bulk bar on a computer, from a transaction's own form, or from the All ledgers list (for rows that are all in one ledger). There's no undo. Moving one back is another move.

A moved transaction belongs to the other ledger from then on, and that ledger treats it as a new one:

- **Category:** kept when the other ledger has that category, or one of the same name. Otherwise it gets what that ledger's history suggests (to review), or goes to AI like any new transaction. A card payment or a transfer takes the other ledger's card payment or transfer category, so it never counts as income there.
- **Notes and tags** go along. A tag the other ledger doesn't have is added to it.
- **Refund and payback links** are kept when both sides move together. A link to something that stays behind is let go.
- **A transfer** is no longer paired, and its other side stays where it is. It loses the account it names, and its fee and discount unless its category there is one left out of totals. The other ledger's own matching may pair the moved side again, with a withdrawal there.
- **A recurring item goes with its payments.** Moving one payment of a recurring item moves all its payments, and the item: its name, schedule, amount, price variation, number of payments, next due date, and the due dates you gave its payments. Its category is the other ledger's category of the same name. When the other ledger already has an active recurring item for that payee (or for another payee the item takes payments from), the payments become that item's, and no second item is made. That happens only when its item can take every one of them and keeps all its own payments. When it can't (it has its own payment for the same due date, or an older payment is outside its price variation), or when either item is an instalment plan, nothing moves, and the app says why before it asks you anything: "Family already has a recurring item for Netflix that these payments don't fit. End or change one of the two items, then move them." So a ledger never gets a second active item for a payee from a move, unless you move two items of one payee together, which arrive as the two they were. When the other ledger has no active item for that payee but has one that's ended, that one takes the payments the same way and is active again, so moving payments back gives you the one item you had. An instalment plan doesn't join an ended item: a plan that left a payment behind comes back as a second item beside the ended one. If the ended one can't take them, the item is made there beside it. This also brings back an item you ended yourself when a whole active item for the same payee moves in. The item is then gone from the ledger it left. A payment that can't move (on an account the other ledger doesn't have, or part of a split) stays where it is, and the item stays there too, with those payments. It's ended there, so its next payments go to the other ledger's item. An instalment plan made in the other ledger counts the payments that stayed as paid, so what's left to pay is the same as before. When a payment only counted as the item's because of one that stays (the price rose in steps, and the step between stays behind), nothing moves, and the app says to widen the item's price variation first. Later payments of that payee on the account that stayed aren't attached to anything until the item is made active again, and making it active again keeps new charges on the shared account in this ledger. At most 1,000 transactions move at a time, an item's other payments included, and the app says so when an item makes it more.

When a move would take a recurring item along, or let go of a link or a transfer's pair, the app lists that and asks before it moves anything: "Netflix is a recurring item, so its 14 payments and the item go too." A payment that's split between ledgers can't move until its split is undone, and a deleted transaction has to be restored first.

### New payments follow their recurring item

Once a recurring item is in another ledger, its next payments go there on their own. A transaction that a bank sync, **Fetch all history** or a CSV import adds goes from the home to another ledger when all of this is true:

- it's no payment of an active recurring item in the home,
- it's a payment of an active recurring item in exactly one other ledger that has the card, and that ledger isn't archived,
- it isn't a card payment, a transfer, part of a split, or linked to another transaction (a purchase that came with its refund stays in the home, with the refund).

"A payment of" means what it means everywhere else: the item's payee, an amount within its price variation, and a date in its due window. A suggested item you never accepted doesn't count. In the other ledger the transaction is that item's payment, in its category.

Otherwise it stays in the home: when the home has a matching item of its own, and when two other ledgers both do. A transaction you enter by hand stays where you enter it. A pending one stays in the home until it posts, and goes then.

The sync's or import's message says what went where ("Netflix went to Family, where it's a payment of Netflix."), and so does **Activity** in both ledgers. The other ledger's entry says the transaction is new on the card, and not which ledger it came through. A CSV import made with an API key limited to some ledgers sends a transaction only to a ledger the key can use. Otherwise it stays in the home.

### Splitting a card payment

A payment onto the card arrives as one transaction, in the home. Left there, the home's balance drops by the whole payment and the other ledger's debt never goes down. **Split between ledgers…** in the payment's form gives each ledger its part: type an amount for each other ledger, and the home keeps the rest.

An example. Visa's home is Personal, and it's shared with Family:

| | Personal owes | Family owes | Visa in total |
|---|---|---|---|
| Before the payment | $200.00 | $200.00 | $400.00 |
| A $100.00 payment arrives in Personal | $100.00 | $200.00 | $300.00 |
| Split, with $80.00 for Family | $180.00 | $120.00 | $300.00 |

Personal keeps $20.00 of the payment. The total stays what the bank says, because the bank's own transaction isn't changed: Family gets a transaction of +$80.00 ("Share of a Personal payment"), and Personal gets one of −$80.00 for what it gave, shown under the payment as "Shares for Family". The payment has a **Split between ledgers** mark, and the All ledgers list shows it once, with its shares.

- Each ledger counts its share as a card payment, not as spending or income. So every ledger in the split needs a category for card payments.
- Only a card payment can be split: money onto the card that's a transfer, or in a category left out of totals, with no refund or payback link.
- **Change the split…** opens it again, and **Undo split** gives the whole payment back to the ledger that holds it.
- While it's split, the payment's date, status, account and payee can't be changed by hand, its amount can't go below its shares, and it can't be deleted or moved. The share rows are changed through the split, not on their own. Notes, tags and names can still change.
- A payment held by a ledger that isn't the home (it was moved there) splits the same way: that ledger types what it keeps and what the others get, and the home gets the rest.
- When the bank changes the payment's date or pending status, the shares follow. When it changes the amount, the shares stay as typed and the ledger that holds the payment takes the difference. If the shares are then more than the payment, it says so. When the bank removes the payment, the split is undone first.

### A ledger that isn't the home

A ledger the card is shared with can do everything with the transactions it holds: add them by hand, edit, delete and restore them, move them to another ledger, and split a payment it holds. In **Edit account** it chooses the institution the card sits under, and it can reorder and archive the card for itself.

It can't change the card's name, type, starting balance or notes, update its balance, import a CSV into it, link or sync it, share it or delete it. Those are done in the home, and the app says which ledger that is.

One thing to know. The bank's balance (or the last one you recorded with **Update balance**) is the whole account's, and one ledger carries the card's starting balance: the home, or after a home change the ledger that had it before. That ledger takes up any difference between the transactions and the bank. So when another ledger deletes a synced transaction, changes its amount, or adds one by hand that the bank never has, the total stays the bank's and the difference shows in that ledger's balance. The app says so where it can happen: "Visa is a shared account, so Personal’s balance on it may change."

**Update balance** on a shared account that isn't synced records the whole account's balance, and shows what it gives each ledger before you save.

### Changing the home

In **Share with…**, pick another ledger as the **Home**. Nothing already recorded moves and no balance changes, on any date. From then on new transactions from sync and CSV land in the new home, and the bank link, the recorded balances, the CSV column mapping and the account's settings are there.

The starting balance stays with the ledger that had it, which keeps taking up differences with the bank. The dialog says so before you save: "Family is the home from now on. Personal keeps Visa’s opening balance, and differences with the bank still land in Personal."

### Stop sharing

Untick a ledger in **Share with…**. The home can't be unticked: make another ledger the home first. A ledger with no transactions on the card just loses it. One that holds some asks what happens to them, and each choice shows the balances it gives before you save:

- **Move them to the home** ("Move Family’s 12 transactions to Personal"). They become the home's transactions. Family's recurring items stay Family's and let go of those payments: only a move you make yourself takes a recurring item along. The home's balance on the card grows by what Family owed, and the total doesn't change. Family's share of a payment the home holds goes back to the home.
- **Keep them** ("Keep them in Family, in a new manual account"). Family gets a new credit card account of its own, with the same name, holding those transactions. Its balance is what Family owed. It isn't synced, and the bank never adds those transactions to the shared account again. Family's recurring items, custom reports and report filters that named the card name the new account.

  With "keep", the card's total doesn't go down. It's still what the bank says, and Family no longer has a part of it. So what Family owed is counted twice: on Family's new account, and inside the balance of the ledger that carries the card's starting balance. It stays that way until you record how it was settled, by hand, for example with a payment on Family's new account once Family has paid its part. The dialog names the ledger and the amount.

  Pending transactions from the bank go to the home even with "keep", because the bank will post them again under the card. Splits that Family was part of end, and each share becomes an ordinary transaction where it is, with no balance changing.

When the ledger that carries the card's starting balance is taken out, the starting balance and recorded balances go to the home, and the dialog says by how much the home's balance changes.

With only the home left ticked, the card isn't shared any more. A shared account can't be deleted: stop sharing it first.

### Deleting, erasing or archiving a ledger

A ledger that has a shared account asks first, in the same dialog:

- **"Visa’s home is Personal. Which ledger becomes its home?"** when the ledger is the card's home. This is asked before archiving too: an archived ledger is never a home.
- **"Personal has 42 transactions on Visa. Delete them or move them?"** before deleting or erasing, with **Delete them** and **Move to Family**. Moving them takes the transactions only: the ledger's recurring items go with the ledger. Under the choices it says what each does to the other ledgers' balances, now and at the next sync.
- When the ledger carries the card's starting balance, a note says it goes to the home, and by how much the home's balance changes.

Once everything is answered, **Once it’s done** lists what else will have changed, and the toast repeats it afterwards. When the ledger is the home and every other ledger that has the card is archived, it can't be done: restore one of them, or stop sharing the card, first.

Deleted transactions that came from the bank aren't forgotten: the card remembers them, so a sync doesn't add them again in the home.

An archived ledger keeps its transactions and its balance on the card, and syncs still update them. It can't become the home, be given another card, or take moved transactions until it's restored.

### Left out for now

- Other account types. Only credit cards can be shared, and a shared account can't change type.
- Suggestions to move a transaction. You decide what belongs where.
- A backup of one ledger. The full backup holds every ledger, shared accounts included.

## What AI was asked

App settings → AI → **Usage** lists what AI was asked to do, one line per thing asked, however many providers were called for it: "Categorize METRO #412", "Name 14 payees", "Connection test". Each line has the ledger, the model that answered, what it answered and how long it took. When the primary provider fails and the fallback answers, that is one answered line that says the fallback answered.

**Retry** on a failed line, or **Retry all failed**, asks again about things as they are now: the payee's transactions that are still uncategorized, or the payees still without a name. The same line turns answered and reads "Answered on try 2". The same happens when the next sync or **Categorize uncategorized now** gets the answer, with nobody pressing Retry.

- **A failure you've since fixed by hand reads No longer needed** and can't be retried: the payee has no uncategorized transaction left, or the payees all have names. A suggestion that failed while you typed a new transaction reads the same when nothing of that payee is uncategorized.
- **A failed request stays with its payee when the payee is named afterwards,** by AI tidying, by a name of your own, or by joining another payee. It stays failed while its transactions wait for a category, and Retry finds them under the new name. Two payees that both failed and become one keep one line.
- **Ask AI again** (in the bar for selected transactions) on transactions that already have a category: when it fails, the line reads "Ask again about BEAN BAR" and remembers which transactions you selected (only which ones, the category each had and whether it was waiting for your review). **Retry** asks about those again and does what Ask AI again would have done for them, and for no other transaction of that payee. A transaction you've dealt with since is left exactly as it is: one you gave another category, one whose suggestion you confirmed, one you deleted, and one Ask AI again leaves alone anyway (a transfer, a refund linked to its purchase, a payment a recurring item categorizes, a split, or a payee you always set to one category). The line reads No longer needed once none of the transactions it remembers is left to ask about. A new transaction of that payee, a note, a pending charge posting or the payee getting a name changes nothing. When you ask again about some of them yourself and AI answers, the line stays failed for the rest. When the transactions you selected had no category, the failure is an ordinary one, also when you selected them together with categorized ones of the same payee. A failed Ask AI again from before the app remembered the transactions reads No longer needed.
- **Archived ledgers are left alone.** Their failed requests stay in the list and in the count of failed ones, but not in "can be retried", and Retry all skips them. Restore the ledger to ask again.
- **Names are asked for payees of every ledger at once,** so an API key limited to some ledgers gets nothing of those requests: they aren't in its list, its counts or its token totals.
- Requests from before the app kept what each one was for show as they did, one line per call to a provider, with no Retry. Connection tests have none either.
