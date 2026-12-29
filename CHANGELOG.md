# Changelog

What changed in each release of Chipmunk, called Spending Tracker before the rename. Versions follow [Semantic Versioning](https://semver.org), and [docs/releasing.md](docs/releasing.md) says how a release is made. Docker images are on `ghcr.io/stevenwdhu/chipmunk-money` under each version (`ghcr.io/stevenwdhu/spending-tracker` up to v0.2.3).

## v0.6.6 (2026-12-29)

Check with the bank is new here, though the number goes up by a patch only. Nothing changes in the database.

### Added

- **Check with the bank, on a pending transaction.** Open a pending transaction that came from a bank sync and choose **Check with the bank** to ask about it now. If the bank has posted it, the same transaction is cleared, and if the bank no longer lists it, it goes to the trash. The account's other pending transactions are settled too. With Plaid only pending transactions change, so nothing is added and nothing you deleted comes back. With SimpleFIN and Wealthsimple it runs a sync of the connection, which with SimpleFIN uses one of the day's updates. In the API it's `POST /transactions/{id}/check-pending`.

### Fixed

- **A pending charge Plaid never reports as removed or posted is settled.** Plaid tells the app only what changed, and sometimes never says that a pending charge fell off or posted, so it stayed in the list as pending for good. Once a pending charge is 7 days old or older, each Plaid sync now asks for the account's transactions since then and settles its pending ones. Ones already stuck are settled on the next sync, unless the bank still lists them as pending. One you corrected by hand is cleared when it posts, with your amount and date, but is never removed.
- **A charge that posts after the bank removed its pending one comes back.** With Plaid, when a pending charge was removed in one sync and its posted charge arrived in a later one, the posted charge stayed in the trash and was counted nowhere. It is restored now, as cleared.

## v0.6.5 (2026-12-28)

### Fixed

- **A pending charge the bank drops after more than a few days is removed.** A SimpleFIN or Wealthsimple sync looked back only 5 days before the last one, so a charge that stayed pending for longer and then fell off stayed in the list as pending for good. A sync now reaches back to the oldest pending charge, up to about 87 days with SimpleFIN, and asks the bank about it. One the bank no longer lists goes to the trash, and one that posts after that long updates the same transaction. Ones already stuck go on the next sync. Nothing else that old is added or changed.

## v0.6.4 (2026-12-27)

Balance adjustments are new here, though the number goes up by a patch only. The database gets migration 0012, which adds one column and changes no data. Update balance on an account with no bank link now adds a record where it used to record a balance, in the app, the API and MCP.

### Added

- **Balance adjustments.** **Update balance** on an account with no bank link adds a Balance adjustment record for the difference, in place of a recorded balance that left nothing in the list. It has no category, is never counted in spending, income or any report, and is part of the account's balance like any record. Its date, amount, name, notes and tags can be changed, and deleting it takes it back. Balances recorded before stay, and a shared account's Update balance records the whole account's balance as before. The database gets migration 0012, which adds one column and changes no data. In the API, a transaction has `adjustment`, and `POST /accounts/{id}/balance` adds one on an account that isn't shared. `record_balance` in MCP follows.

### Changed

- **A refund or payback can be linked by hand to a record in another ledger.** Mark as refund and Paid back by others offer the other ledgers' records after this ledger's, each named with its ledger, where only a move used to link across ledgers. The link counts in the ledger of the purchase or bill, the money in keeps its own category, and each ledger's activity says so. A key limited to some ledgers needs both. In the API, `GET /transactions/{id}/link-candidates` gives each candidate's `ledger` (null in this ledger), and `PUT /transactions/{id}/links` takes a record another ledger holds. `PUT /transactions/links` still links records of one ledger only. `link_transactions` in MCP follows.

## v0.6.3 (2026-12-11)

Exclude from totals and transfers with an account not in Chipmunk are new here, though the number goes up by a patch only. The database gets migration 0011, which adds two columns and changes nothing for existing data: every total stays as it was until you flip a switch. One input of the API changes (the entry marked Breaking).

### Added

- **Exclude from totals, on every category and every transaction.** Every category has an **Exclude from totals** switch, on by default for transfer categories and off for expense and income ones. Turned on for an expense or income category, its records are left out of spending and income. A record follows its category unless you set it by hand, to exclude it or to count it, and changing its category keeps what you set. It replaces Not counted, which was a switch on one expense or income only. In the shared list the switch applies in every ledger that uses it. Turning it off on a category that shares of a split payment use is refused.
- **A transfer with another ledger can count.** Turn its transfer category's switch off, or set that one record to count, and money out counts as spending and money in as income, in that ledger only, fee and discount included. Each ledger decides for its own side. A transfer inside one ledger never counts, as its two sides cancel, and neither does a transfer waiting for its other side or a share of a split payment. Linking or ending a transfer sets its record back to follow its category. Turning a transfer category's switch off also counts its transfers with an account not in Chipmunk, money out as spending and money in as income.
- The lists and the overview tag a record "Excluded", and a side of a transfer that counts "Counted". The **Excluded** button beside Needs review lists what is excluded by hand or by its expense or income category. The period summary's "Transfers and what's excluded" gives a new reason, an excluded category.
- In the API, a transaction has `counting` (`category`, `exclude` or `include`) and `counted`, whether it counts in this ledger, the same for every key. `POST /transactions`, `PATCH /transactions/{id}` and `POST /transactions/bulk` take `counting`, which wins over `notCounted`, is left aside on a transfer inside the ledger, and is refused (409) as `include` on a share of a split payment. `notCounted` keeps working both ways: on output it is true when `counting` is `exclude`, and on input `true` excludes and `false` takes an exclude off. A period summary's left-out reason can be `category`. `GET /transactions?notCounted=1` and the CSV's `notCounted` column also take in records an excluded expense or income category leaves out.
- **Transfers with an account not in Chipmunk.** Money to or from an account you don't keep in Chipmunk can be a transfer with no other side: pick Transfer and then "An account not in Chipmunk" in the form. It keeps a transfer category, has no fee or discount, and shows as Transfer out or Transfer in with "Not in Chipmunk" where the other account would be. It follows its transfer category's Exclude from totals switch. The records filed under a transfer category with no other side before v0.5.1 are already this, and nothing about them changes but one list: the transactions of a label on their transfer category no longer show them while they are left out of the label's total. The app never makes one by itself. In the API, a transaction has `transferOutside`, which `POST /transactions` and `PATCH /transactions/{id}` take, and so do the MCP tools `add_transactions` and `update_transaction`. A transfer category on any other record with no other side is still refused (400), with a new message.
- The MCP tools `add_transactions` and `update_transaction` take `counting` and show `counting` and `counted`, and `create_category` and `update_category` take `excludeFromTotals`. A transaction's line says "excluded from totals" in place of "not counted", and "counts in totals" on a transfer that counts.

### Changed

- **Breaking (API): `excludeFromTotals` on a category is the Exclude from totals switch.** Sent without `kind` when a category is created or changed, in a ledger's own list or in the shared one, it used to make a transfer category, or make one an expense or income again. Sent with `kind` it used to be left aside, and now it sets the switch too. It now only sets the switch, and `kind` says what the category is for. Left out on create, the switch is the kind's default. On output it is the switch, the same as before until one is flipped.

## v0.6.2 (2026-12-04)

Editing every row of a shared account's All ledgers list is new here, though the number goes up by a patch only. The database isn't changed.

### Changed

- **A shared account's All ledgers list shows and changes every row like any other list.** Each transaction looks and works there as in its own ledger's list: the category picker, tags, links, review marks and a transfer's other side, and a change keeps the row in its place. It's changed in the ledger that holds it, with that ledger's categories, tags and accounts, in place or in the editor, which says "In Family" over another ledger's transaction. "Move it here to edit it" is gone. A transaction an archived ledger holds can only be looked at.
- **The bulk bar in the All ledgers list works across ledgers.** A category every selected row's ledger has, a tag, accepting suggestions, asking AI again and deleting go to each ledger for its own rows. If one ledger's part fails, the message names it and what was done in the others. Marking a payback, filtering out of a report and moving need rows of one ledger, and a transfer can't be selected there.
- In the API, `AccountTransaction` (`GET /accounts/{id}/transactions`) has `categoryColor`, `tags`, `transfer` (the other account and the ledger that holds the other side, both null for a key that can't use that ledger) and `transaction`, the whole record as the ledger that holds it gives it, for every row. The MCP tool `list_account_transactions` shows each one's `tags`, and `isTransfer`, `transferAccount` and `transferLedger`.
- **An API key limited to some of a shared account's ledgers gets the All ledgers list of those ledgers.** `GET /accounts/{id}/transactions` and the MCP tool `list_account_transactions` answered 403 to a key that couldn't use every ledger that has the account. A key that can use two or more of them now gets 200 with the transactions of those ledgers only, and each balance after one counts those ledgers only. With fewer than two it still gets 403. Such a key's `sharing.totalBalanceMinor` in `GET /accounts`, `GET /accounts/{id}` and the answer of `PUT /accounts/{id}/sharing`, `totalBalanceMinor` in `GET /accounts/{id}/sharing`, and the MCP tool `list_accounts` now count the ledgers it can use only, where they were the whole account's.
- **A table's head stays in view while you scroll.** The column names of the transactions table (the Transactions page, an account's page and its All ledgers list) stay under the page header, and under the bulk bar while rows are selected. The tables of the CSV import do the same.
- **A transaction split by category shows its parts when you point at Split by category or tap it**, as a transfer's fee shows on its amount, instead of in a line under it. A transaction opened to look at still lists them.

## v0.6.1 (2026-12-03)

Recurring transfers are new here, though the number goes up by a patch only. The database isn't changed, and nothing in the API breaks.

### Added

- **Recurring transfers.** A side of a transfer can now be a recurring item's payment, like money put in savings every month. The item takes the side that fits it, and the other side is nothing to the item. An item whose newest payment is a transfer is a recurring transfer: the Recurring page lists these under their own heading, Transfers, with their own monthly figure, and leaves them out of bills, income and the total for the next 30 days. The upcoming list still shows a transfer's due date, marked as a transfer. Transfers in your history are suggested like bills, once for each transfer (from the side the money leaves, or from the side in this ledger when its other side isn't), with no category, and called by their other account ("Transfer to Savings") when they have no payee of their own. Not there yet: the item doesn't know a transfer's other account, it never makes a record a transfer by itself, and an item you make by hand counts as a bill until its first payment is a transfer. [docs/features.md](docs/features.md) has all of it.
- In the API, `RecurringItem` and `UpcomingPayment` have `transfer`, true when the item's newest payment is a side of a transfer. The MCP tools `list_recurring` and `upcoming_payments` show it, and `upcoming_payments` leaves a transfer out of its total.

### Changed

- **A transfer and a recurring item's payment no longer shut each other out.** A transfer can be added to an item by hand (`POST /recurring/{id}/add-payment`, `link-payment`, `recurringItemId` on `PATCH /transactions/{id}`), and an item's payment can be made a transfer, where both used to be refused ("That’s a transfer, not a payment", "It’s a payment of a recurring item, so it can’t be a transfer"). A new item takes a transfer that fits it as any payment, and `GET /recurring/{id}/payment-candidates` lists transfers too. The payment stays a transfer, keeps its transfer category and counts in no total: the item's category goes on its payments that aren't transfers, and a payment that stops being a transfer takes it.
- **The app pairs a recurring item's payment as a transfer only when the item has a transfer among its other payments.** `GET /transactions/transfer-candidates` now lists an item's payments to choose by hand, with `auto` only for such an item's. A bill's or an income's payment is never paired by itself, not even as the withdrawal that paid a card, which could happen before.
- Renaming an item's payment that is a transfer entered in the app no longer renames its other side.
- A record you said isn't an item's payment is no longer taken by that item when the app matches new payments, as it already wasn't when the item works its payments out again.

## v0.6.0 (2026-12-03)

The database is upgraded by itself and no record is changed. One answer of the API changes (the entry marked Breaking).

### Added

- **Transfers across ledgers.** Money from an account of one ledger to an account of another is two records, one in each ledger, and you can now link them as one transfer. The form's other side offers your other ledgers' accounts, under each ledger's name, and lists the records there that could be the other side. Each record stays in its ledger and takes that ledger's transfer category, and neither ledger counts it. The row names the other account and its ledger ("Transfer to Joint · Family"). Ending the link, or deleting one record, leaves the other in its ledger, with no category, counted again, and both ledgers' Activity says so. Moving one record keeps the link (see Changed). Not there yet: the app doesn't add the other side in another ledger (enter it there, then link the two), and it doesn't link records across ledgers by itself. [docs/features.md](docs/features.md) has all of it.
- In the API, `transferPairId` on `POST /transactions` and `PATCH /transactions/{id}` may name a record another ledger holds, and `GET /transactions/transfer-candidates` takes an account of another ledger and lists the records there with their `ledger`. A transaction has `transferLedger` (`{ slug, name }`, null when the other side is in this ledger), and `transferAccountId` is then that ledger's account. Linking, changing, unlinking or deleting such a record needs a key that can use both ledgers (403 otherwise), and a key limited to one of them reads its own record with `transferLedger` and `transferAccountId` null, in `GET /activity` too. The MCP tools link one with `transferPair` and show `transferLedger`.
- **Move an account to another ledger.** Any account, of any type, synced or not, can move to another ledger with **Move to another ledger…** in its menu. Its transactions, recurring items, opening balance, recorded balances and bank link go there, and its next sync lands there. Deleted transactions go along still deleted, with their category, transfer and links, so restoring one in the new ledger brings them back. An archived account stays archived. The dialog says what the move does before it happens: what moves, what stays linked, how many transactions get another category and the ones they had, and what the new ledger's matching links. In the API it's `PUT /accounts/{id}/sharing` with the other ledger alone in `ledgers`, as its home, and `rows` `home` for the ledger it leaves: that is no longer limited to credit cards, though sharing an account between two or more ledgers still is. The MCP tool `share_account` does it too. `SharingChange.removed[]` has `recurringItemsMoved`, `transfers`, `links`, `recategorized`, `recategorizedFrom`, `matched` and `waiting`.
- **The record overview on the phone has Move to…** for a record on a shared account.

### Changed

- **A move keeps transfers and refund and payback links.** Moving records, with **Move to…**, a whole account, stop sharing or a ledger's delete, used to end each transfer and let go of each link with a record that stayed. Now both are kept. A transfer whose other side stays becomes a transfer across the two ledgers, each side in its own ledger's transfer category, with its fees and discounts. A refund or payback link can join records in two ledgers: it counts in the ledger of the purchase or bill, and the money in keeps its own category and name. A transfer waiting on an account the other ledger doesn't have no longer waits. A key that can't use the ledger holding the other record gets 403 from the move. With a link across ledgers, so does a key limited to one of them that deletes or restores either record, or changes the amount, date or Not counted of the money in. Restoring a transfer deleted as one thing brings both sides back, also when a move has put them in two ledgers.
- **A recurring item that a move leaves in two ledgers stays active where its newest payment is.** When some of an item's payments move and some stay, both ledgers have the item. It used to be ended in the ledger it left, always. Now it is active in the ledger that holds its newest payment and ended in the other, and the app says which before you move. The API says it with `staysActive` on each moved recurring item, and `POST /transactions/move` also answers `recategorizedFrom`, the categories the recategorized records had.
- **Bulk changes are all or nothing.** `POST /transactions/bulk` changes every record or none: when one is refused, the ones before it are no longer changed. `delete_transactions` in MCP follows.
- A side of a transfer can't be set to zero (400), across ledgers or inside one.
- **Breaking (API):** `POST /transactions/move` answers `transfers` and `links` (everything kept) in place of `unpaired`, `unlinked`, `dropped.pairs`, `dropped.links` and `dropped.partlyLinked`, and `dropped.waiting` lists the transfers that no longer wait. A transaction's `links` have `ledger` (the other record's, null in this ledger), and `transactionId` is null for a record in a ledger the key can't use. A new refund or payback link by hand across ledgers is refused. `move_transactions` in MCP follows, with `transfers`, `links` and `waiting`.

## v0.5.1 (2026-12-02)

The API and what it accepts for transfers change here (the entries marked Breaking), though the number goes up by a patch only. The database is upgraded by itself and no record is changed: categories keep their flags, and records already filed under a transfer category with no other side stay as they are, out of totals, until you link them or pick another category.

### Changed

- **Breaking (API): a transfer is always between two accounts of the ledger.** `transferAccountId: null` on `PATCH /transactions/{id}` used to mean "a transfer to or from outside the app". It now means the same as `transferPairId: null`: no other account any more, so the record is an expense or income again. Money to or from anyone else is an expense or an income. The MCP tool `update_transaction` follows (`transferAccount: null`).
- **Breaking (API): transfer categories are for transfers.** `categoryId` of a transfer category on a transaction with no other account is refused (400) on `POST /transactions`, `PATCH /transactions/{id}` and `POST /transactions/bulk` (the whole request), unless it is the category the transaction has already. On a transfer it sets both sides, which always share one. A part of a split into categories can't be in one either. `POST /import/commit` doesn't set one: the row is marked as looking like a transfer instead. A recurring item can't be given one (400), and an item that has one from before no longer files its payments under it.
- **Breaking (API): what ends a transfer, and what it deletes.** Ending a matched transfer (two records that were each there) deletes neither record: each is an expense or income again with no category, and the two are never linked again by themselves. Only a record the app added for the transfer is deleted with it. Deleting one side of a matched transfer deletes that record only, and a bank removing one side in a sync ends the transfer the same way. An entered transfer (`transferEntered`) is still one thing: either side changes both, and deleting one deletes both.
- **Breaking (API): amounts in a transfer.** A side from a bank or a file keeps its amount while it is a transfer's side, in the request that makes it one too, and while it waits for its other side (400 on a change, naming the side). A side entered by hand can change, and either side can have a fee and a discount. A request that changes an amount, a fee, a discount or the link is refused (400) when the two sides don't balance after it, with by how much. Fees and discounts are only for a transfer.
- **Breaking (API): the app never files a record with no other side under a transfer category.** Money onto a credit card with no withdrawal that paid it used to go in Credit card payment by rule, and history or AI could suggest a transfer category. Such a record now has no category and `transferHint: true` ("looks like a transfer"), waits for review and isn't counted until decided. `POST /transactions/match` counts them in `payments`. `POST /categorize/suggest` never answers a transfer category.
- Two bank or file records are bonded as a transfer by themselves when each looks like a transfer (the mark, or an older record in a transfer category), where both had to be in a category left out of totals. Both take one transfer category.
- Transfers between accounts in different currencies are matched and balanced at face value, as the app has no currency conversion yet. They can have a fee and a discount like any other.
- The period report's `excluded` list says why each line is left out (`reason`: `transfer`, `notCounted` or `transferHint`), and the CSV export has a `notCounted` column.
- AI is offered expense and income categories only, with one more answer for money that moves between your own accounts, which sets the mark.
- **The transaction form: a transfer is with an account.** "With an account / With a payee" is gone. A transfer has a Category field with the transfer categories, and an expense or income is offered the others. An entered transfer has the one Amount field. A matched one shows each side's Total, typed for a side entered by hand and fixed for a bank's or a file's, with a line that says how far apart the sides are when they don't balance, and Save is off while a change leaves them apart.
- **An entered transfer is one row on a computer too**, wherever both its sides are listed: "Chequing → Savings" and the amount that moved, once. On an account's own page it is that side's row, and a matched transfer stays two rows.
- **"Not a transfer" is for a matched transfer only**, and says what happens first: both records stay and go back to uncategorized, and a record is deleted only when the app added it. An entered transfer is edited or deleted, and Delete says what goes ("Delete both records" or "Delete this record").
- A record in a transfer category with no other account shows as an expense or income with its category, and the form says how to settle it.
- The period summary's "Left out of totals" is "Transfers and what's not counted", and says which lines are marked Not counted or look like a transfer.

### Added

- **A category has a kind:** `expense`, `income` or `transfer`, on the category model and on create and update (`kind`). `isIncome` and `excludeFromTotals` are still there, worked out from the kind, and still accepted when `kind` isn't sent. The MCP tools `list_categories`, `create_category` and `update_category` have `kind` too.
- **Not counted, on a transaction.** `notCounted` keeps one expense or income out of spending and income, whatever its category: on the transaction model, on create, update and `POST /transactions/bulk`, as a filter on `GET /transactions`, and in the MCP tools `add_transactions` and `update_transaction`. A transfer never counts and has it off.
- **Looks like a transfer.** `transferHint` on a transaction is the app's mark on a bank or file record that is probably one half of a transfer and has no other side yet. It goes when the other side arrives and the two are linked, when you link it or give it a category, and with `transferHint: false` on `PATCH /transactions/{id}` ("It's not a transfer"), after which it is never marked again and gets an ordinary suggestion. `update_transaction` takes `transferHint: false` too.
- **Review rules.** A ledger's list of texts, like "e-transfer": a new record from a bank or a file with one of them in its payee is left for you, with no category, no suggestion, no mark, no AI, and no linking by itself. `GET`, `POST` and `DELETE` on `/ledgers/{ledger}/review-rules`, and the MCP tools `list_review_rules`, `add_review_rule` and `delete_review_rule`.
- **In the app:** a category's kind (Expense, Income, Transfer) in the category dialog, a **Not counted** switch in the form with a tag on the record's row and in the overview and a filter button beside Needs review, "Looks like a transfer" where a marked record's category would be with **Link to an account** and **It's not a transfer** in the form and the phone's overview, and the review rules in Ledger settings → Payees.
- `transferEntered` on a transaction says a transfer was entered as one thing. `transferMatched` is every other bonded transfer. `transferPairAdded` says its other side is a record the app added for it, which goes when the transfer ends.
- **Choose which record is a transfer's other side.** With an account picked, the form lists the records there that could be the other side, within 31 days and in any category, with the one the app would pick already chosen. Pick the right one, or "A new record" (or "Wait for the bank's record") when none of them is, so a transfer no longer takes an expense of the same amount by mistake. The amount doesn't have to be the same: records with another amount are listed under the others, and choosing one fills the difference in as a fee or a discount on the side that pays. The API reads them at `GET /transactions/transfer-candidates` (`near` adds the ones with another amount, and `exact` tells them apart) and takes `transferPairId` or `transferNew` on `POST /transactions` and `PATCH /transactions/{id}`, and so do the MCP tools `add_transactions` and `update_transaction` (`transferPair`, `transferNew`).

## v0.5.0 (2026-11-28)

### Added

- **Transfers have two sides, each with a fee and a discount.** The form shows them as From and To, with a button between them that swaps the two. What leaves is the amount plus the fee less the discount, and what arrives is the amount less the fee plus the discount. Point at a transfer's amount in the table, or tap it on a phone, for the sum. Fees and discounts are part of the transfer, so reports leave them out. The API (`transferFeeMinor`, `transferDiscountMinor`, `pairFeeMinor`, `pairDiscountMinor`) and the MCP tools `add_transactions` and `update_transaction` (`transferFee`, `transferDiscount`, `pairFee`, `pairDiscount`) take them. [docs/features.md](docs/features.md) has all of it.
- Transfer can be picked when editing a transaction too. Its other side is a choice of two: with an account of the ledger, or with a payee outside the app. The API takes `transferAccountId` on `PATCH /transactions/{id}` (null: with a payee), and so does `update_transaction` (`transferAccount`).
- A transfer finds its other side by itself: a row already in the other account that fits, else the bank's row when that account is synced (the transfer waits for it, `transferWaiting` in the API), else the app adds the record. After each sync and import, two bank rows both in a category left out of totals, the same amount the other way in two accounts within 5 days, are bonded as one transfer.
- A transfer can have a name, kept the same on both sides. One with an account and no name is called by its other account: "Transfer to Savings" on the side that pays and "Transfer from Chequing" on the one that receives (the API's `payeeName`).
- **On a phone, the Transactions tab is a calendar.** A month with a dot under each day that has transactions, and the picked day's transactions under it in a box that scrolls on its own. Swipe the calendar to change month (it follows your finger), pull its handle up to fold it to one week, or tap the date in the top bar for a date picker with months and years, twelve years a page. Later months and years are there too. `GET /transactions/days` gives the days of a range with their counts and totals.
- **On a phone, search is its own screen**, opened from the top bar. It looks through all dates unless its filter gives a range (Any time, Last week, Last month, Last 3 months, or two dates), remembers recent searches on the device, and says how many entries match and their total. With no text it lists everything the filter lets through. **Select** there turns on the bulk category change and delete the computer's table has.
- **On a phone, a transaction opens as an overview first:** what it is, with Edit, Delete, Mark as refund, Paid back by others, and the check that accepts a suggested category. Closing the editor with unsaved changes now asks whether to save them, as a computer does.
- **In a synced account an amount is locked.** An existing transaction's amount there can't be typed over until you choose **Overwrite**, and saving a new amount asks first, since it may make the account's balance differ from what the bank reports. The same goes for the other side of a transfer when that side is in a synced account.
- A loading screen with the app's name shows while the app starts, where the page was blank.
- For development, `VITE_ALLOWED_HOSTS=*` lets the Vite dev server answer to any host name.

### Changed

- **A new icon:** a chipmunk holding a gold coin on a softly lit pale grey surface, from Microsoft's Fluent Emoji (MIT License) with its acorn changed to a coin. An icon already on a phone's home screen keeps the old picture until the app is added again, and its name there is now Chipmunk.
- On a phone, a row shows its account as a small label under the amount, and a transfer between two accounts on the same day is one row ("Chequing → Savings"). The Add button is in the top bar, opening a transaction or a new one no longer brings the keyboard up, the page margins are smaller, and the Overview's categories no longer open the Transactions tab.
- A transfer with another account can't be selected for bulk changes: it's changed one at a time.
- A new transfer to another account is bonded to a fitting row already there, where the app always added a record before. The record the app adds is cleared and has no notes, and a transfer to another account takes the ledger's transfer category unless the one chosen is already left out of totals.
- Making a transfer an Expense or Income again, in the form or the API, takes its other side off: one entered in the app is deleted (it can be restored), and one from a bank or a file stays. `POST /transactions/bulk` and `set_categories` leave a transfer with another account as it is when the new category counts in totals. "Not a transfer" on a split card payment now deletes the chequing side entered in the app, where it used to stay.
- A side of a transfer entered in the app follows its other side's status too, besides its amount, date and payee, and follows it when a bank sync changes that side.

## v0.4.1 (2026-11-20)

### Changed

- The Pending tag on a transaction is a pill, like Refunded and the split marks beside it.

## v0.4.0 (2026-11-19)

### Added

- A transaction can be split into categories: **Split into categories…** in the transaction form gives each part its own category, amount and note, and the transaction stays one row with its parts under it. Reports, the totals under a category filter, the CSV export (one row per part), the API (`PUT /transactions/{id}/parts`, and `parts` on a transaction) and the MCP tool `split_by_category` count each part in its own category. Setting one category undoes the split.
- On a shared account, a new payment follows its recurring item. A transaction from a bank sync, Fetch all history or a CSV import goes from the home to another ledger when it's a payment of an active recurring item there, of none in the home, and of none in any other ledger that has the account. The sync's or import's message and Activity in both ledgers say what went where. A transaction linked to another (a purchase with its refund) stays in the home. A CSV import made with an API key limited to some ledgers sends a transaction only to a ledger the key can use. The API's sync and import results list them (`routed`), and so do the MCP tools.

### Changed

- Moving a payment of a recurring item to another ledger now moves all the item's payments, and the item itself, where it used to take the one payment off the item. The app says what goes along and asks first. When the other ledger already has an active item for the payee that can take them all and keep its own payments, the payments become that item's. When its item can't, or either one is an instalment plan, nothing moves and the app says to end or change one of the two items first. A payment that can't move stays, and the item stays with it, ended. `POST /transactions/move` and the MCP tool `move_transactions` report it in `recurringItems`, and `moved` counts every payment that went.
- Pending transactions are listed on top in every list, newest first, with a small Pending tag, and under one Pending heading on a phone. A recurring item doesn't take a pending one on its own: it's matched when it posts, and on a shared account it goes to another ledger's item then.

### Fixed

- `PATCH /transactions/{id}` with a `recurringItemId` adds the transaction to that item as a payment added by hand is, whatever its amount, in the item's category, and one the item refuses changes nothing.

## v0.3.2 (2026-11-15)

### Changed

- Notes is an ordinary field in the transaction form, always there, in place of the "Add a note" link.
- The All ledgers list on a shared account's page is the same table as every other list, so its columns can be moved and resized like the rest. The Ledger column is one of them, and shows only there.

### Fixed

- The icon on an iPhone or iPad home screen shows the whole C and acorn once, in place of the top half twice. To see it, remove Chipmunk from the home screen and add it again: iOS keeps the icon it saved.

## v0.3.1 (2026-11-14)

### Added

- **Make primary** on the fallback AI provider in App settings → AI: the fallback becomes the primary provider and the primary the fallback, each with its saved API key. It's off while there's no fallback, or while the form has changes not saved yet.

### Fixed

- On a credit card, a day's spending now comes before the refunds and payments made the same day, so a refund shows after the charge it pays back and the running balance reads in that order. A bank account keeps money in first, so the pay comes before the bills.
- The time to the next bank sync no longer reads "1 h 60 min": it rounds to the next hour.

## v0.3.0 (2026-11-13)

### Breaking

- **Every ledger is now in one database, `chipmunk.db`,** in place of `meta.db` and a file per ledger in `ledgers/`. A data folder from v0.2.3 or earlier isn't read by this version, and this version has no tool to convert one. Keep the old folder, and start this version with a new one. Transactions can be brought over as CSV: export them from v0.2.3 (Ledger settings → Data) and import them here, account by account. Keep `secret.key` next to `chipmunk.db`.
- **One-ledger backup and restore are removed.** The only backup is the full backup, a zip of `chipmunk.db` with every ledger, in App settings → Ledgers and Ledger settings → Data. Restoring it is done by hand, and the Restore button shows the steps (also in [docs/self-hosting.md](docs/self-hosting.md#backups)).
- One-ledger backup files from v0.2.3 or earlier can't be restored by this version. Restore one with v0.2.3 first, then update. The same goes for the `deleted-…` and `pre-restore-…` files in `backups/`, and any other copy there made before updating: each holds one ledger, so it can't be put in place of `chipmunk.db`. The `pre-migrate-…`, `pre-delete-…`, `pre-erase-…` and `pre-seed-demo-…` copies made by this version or later are whole databases.
- **Undo of a CSV import is removed,** in the app and the API (`DELETE /import/batches/{id}`). To take an import back, select its transactions and delete them. Recent imports stays as a list of what was imported and when, without the count of rows still there (`remaining`).

### Added

- **Shared accounts.** A credit card used by two sets of books can be in both ledgers: **Share with…** in the account's menu. Each transaction on it is in one ledger, each ledger's balance on the card is what it holds, and together they're what the bank says you owe. One ledger is the card's home, where new transactions from sync and CSV land and its settings are changed, and the home can be changed. Credit cards only for now. [docs/features.md](docs/features.md#shared-accounts) has all of it.
- **Move to…** sends a shared account's transactions to another ledger that has it, from a transaction, the bulk bar or the account's list. That ledger treats them as new: it keeps the category when it has one of the same name, and matches refunds, transfers and recurring payments of its own. The app says first what doesn't go along (a link, a transfer's other side, a recurring item).
- **This ledger / All ledgers** on a shared account's page: this ledger's transactions, or every ledger's with the whole account's balance after each, like the bank's statement. Accounts shows this ledger's balance with the account's total under it.
- **Split between ledgers…** on a card payment gives each ledger its part of it, so each one's balance on the card goes down by what it paid. Each ledger counts its share as a card payment, not spending or income.
- **Stop sharing** asks what happens to that ledger's transactions: they move to the home, or stay in that ledger on a new manual account. Each choice shows the balances it gives before you save.
- Deleting, erasing or archiving a ledger that has a shared account asks first which ledger becomes the card's home and whether its transactions are deleted or moved, and lists what else will change.
- Bank sync, Fetch all history, switching the bank account and CSV import know a shared account's transactions in every ledger. One held by another ledger is updated where it is, never added twice, and the import marks it **Already in another ledger**. The review before switching names the ledger of each transaction.
- **Update balance** on a shared account shows what the new balance gives each ledger before it's saved.
- **Usage in App settings → AI shows what AI was asked to do,** in place of each call to a provider: "Categorize METRO #412", "Name 14 payees", "Connection test", with the ledger, the model that answered, what it answered and how long it took. The fallback answering after the primary failed is one line that says so. **Retry** on a failed request, or **Retry all failed**, asks again about things as they are now, and the same line turns answered and says on which try. A failure you've since fixed by hand reads **No longer needed**. A failed request stays with its payee when the payee is named afterwards. A failed **Ask AI again** on transactions that had a category remembers which ones, so Retry asks about exactly those and leaves alone any you've categorized, confirmed or deleted since, and archived ledgers are left alone until restored ([docs/features.md](docs/features.md#what-ai-was-asked)).
- In the API: `GET` and `PUT /accounts/{id}/sharing`, `POST /transactions/move`, `PUT /transactions/{id}/split`, `GET /accounts/{id}/transactions`, `GET /ledgers/{ledger}/questions`, and `answers` when deleting, erasing or archiving a ledger. In MCP: `share_account`, `move_transactions`, `split_transaction`, `list_account_transactions`, and `answers` for `archive_ledger`. A key limited to some ledgers needs every ledger a call touches ([docs/security.md](docs/security.md)).

### Changed

- **Spending Tracker is now Chipmunk**, and the project is Chipmunk Money: the repo is `stevenwdhu/chipmunk-money` and the image `ghcr.io/stevenwdhu/chipmunk-money`. Set the new image in your compose file to get this release.
- A new icon: a C of a chipmunk's stripes around an acorn.
- The shared category list is stored once for every ledger, not copied into each one.
- New API keys start with `cm_`. Keys made before keep working.
- The stdio MCP server reads `CHIPMUNK_API_URL` and `CHIPMUNK_API_KEY`, in place of `ST_API_URL` and `ST_API_KEY`.
- Deleting a ledger, erasing it or `pnpm seed:demo --force` first saves a copy of the whole database in `backups/`, every ledger and the sealed bank sign-ins included, in place of a copy of that ledger alone. These copies are never deleted for you, so clear out old ones now and then.
- In App settings → AI, a failed request in the usage list shows **Error**, with the reason on hover, keyboard focus or tap, in place of a message cut off at the edge.
- In App settings → AI, **Test connection** tests what's in the form: with changes not saved yet it reads **Save and test** and saves them first. Before, it tested the saved provider whatever the form said.
- In the API, `GET /ai/usage` answers what AI was asked to do, one record per thing asked (a payee to categorize, payees to name, a connection test), with `requests`, `failed` and `retryable` in place of `calls` and `failures`. The primary provider failing and the fallback answering is one record. `POST /ledgers/{ledger}/ai/usage/{id}/retry` and `POST /ai/usage/retry` ask again about what failed, and the same record is corrected. A record's `noRetry` says why a failed one can't be asked again. A key limited to some ledgers gets nothing of a request to name payees.

### Fixed

- A bank connection whose saved sign-in was made with another `secret.key` now says so, and what to do, in place of "bad decrypt".
- Counts of one read right: "1 transaction", "1 row found", "1 payment".

## v0.2.3 (2026-11-10)

### Fixed

- The Overview's transactions fill their card on a wide screen, as many as fit beside the cards on the right, not just the latest 8.

### Changed

- Release images build faster: the app is built once for both amd64 and arm64, and the checks run side by side.

## v0.2.2 (2026-11-10)

### Changed

- Versions are written with a v, like v0.2.2: in App settings, here, and in the release titles.
- A release's checks run once, on its tag. Pushes that change only docs run nothing.

## v0.2.1 (2026-11-10)

### Added

- The app's version in App settings, under About, with a link to what's new in it.

### Fixed

- Review on the Overview opens every transaction to review, not just this month's, as many as the banner counts.

## v0.2.0 (2026-11-10)

### Added

- **Add a payment** to a recurring item by hand, at its own amount: an instalment plan's down payment, a first payment that covers part of a period, or a last payment that's the remainder. It counts and takes the item's category, and the usual amount stays.
- **A plan's full price** (optional). It predicts the last payment, for what's left and what's coming up. It keeps two plans from one payee apart, giving each its own payment. It finds a missing down payment when that makes the payments add up to the full price exactly.
- A plan's last payment at a smaller amount is asked about as its last payment, not a new price.
- The demo has two instalment plans, one with a full price, and its regular bills are confirmed.

### Changed

- A plan doesn't take a payment much later than its due date without asking: it may be another plan's.
- Docker images are published for releases only, not for every commit: `:latest` is the newest release.
- The README is a shorter introduction with screenshots. The details moved to pages in `docs/`, with every API endpoint and MCP tool listed from the code.

### Fixed

- A plan whose last payment was a little smaller lost its earlier payments the next time it was edited, or when the Scan found it paid off and you confirmed it.
- The Scan no longer suggests a coffee you buy at one price most weekdays as a weekly, biweekly or semi-monthly payment.
- Creating a recurring item with an account or category that doesn't exist is a clear error, not a server error.

## v0.1.0 (2026-11-09)

The first release: the first Docker image. Everything the [README](README.md) described then, including:

- Ledgers, each its own SQLite file, with accounts, categories, tags and reports of their own.
- Bank sync through SimpleFIN Bridge, Plaid and Wealthsimple, side by side, on a schedule you choose.
- Categories suggested from your history, a choice per payee (always, ask, or review), and AI for new payees: hosted providers, ChatGPT sign-in, or a local model with Ollama at a URL of your own, including models without structured output or that think first.
- Recurring payments found in your history, with alerts for missing payments and price changes, and instalment plans with their progress.
- Reports with filters, comparisons and saved custom reports, CSV import and export, backups and restore.
- A REST API with interactive docs, and an MCP server for AI agents, each with its own API key.
- A Docker image for amd64 and arm64.
