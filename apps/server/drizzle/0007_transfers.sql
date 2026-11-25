-- A transfer has two sides, and each side has a fee and a discount of its own: money out is the
-- transfer's amount plus the fee less the discount, money in is the amount less the fee plus the
-- discount. amount_minor stays what hits the account (the side's total). And a transfer can name
-- its other account (transfer_account_id) before its other side is there: it waits for the row to
-- arrive from the bank. Fees and discounts are not counted in reports, which leave transfers out.
-- The columns and index are drizzle-kit's (src/db/schema.ts), with the foreign key's ON DELETE
-- added by hand. The triggers after them are written by hand.
ALTER TABLE `transactions` ADD `transfer_fee_minor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `transactions` ADD `transfer_discount_minor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `transactions` ADD `transfer_account_id` integer REFERENCES accounts(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `tx_transfer_account` ON `transactions` (`transfer_account_id`) WHERE "transactions"."transfer_account_id" IS NOT NULL;
--> statement-breakpoint
-- Everything below is written by hand: drizzle-kit doesn't make views or triggers.

-- The account a transfer names is one of its ledger's, as its own account is
-- (guard_transactions_insert): the home, or a ledger the account is shared with. Triggers of their
-- own, so the ones before keep the order they fire in.
CREATE TRIGGER `guard_transactions_insert_transfer` BEFORE INSERT ON `transactions`
WHEN EXISTS (SELECT 1 FROM `accounts` a WHERE a.`id` = NEW.`transfer_account_id` AND a.`ledger_id` <> NEW.`ledger_id`
  AND NOT EXISTS (SELECT 1 FROM `account_ledgers` m WHERE m.`account_id` = a.`id` AND m.`ledger_id` = NEW.`ledger_id`))
BEGIN
  SELECT RAISE(ABORT, 'cross-ledger reference');
END;
--> statement-breakpoint
CREATE TRIGGER `guard_transactions_update_transfer` BEFORE UPDATE OF `ledger_id`, `transfer_account_id` ON `transactions`
WHEN EXISTS (SELECT 1 FROM `accounts` a WHERE a.`id` = NEW.`transfer_account_id` AND a.`ledger_id` <> NEW.`ledger_id`
  AND NOT EXISTS (SELECT 1 FROM `account_ledgers` m WHERE m.`account_id` = a.`id` AND m.`ledger_id` = NEW.`ledger_id`))
BEGIN
  SELECT RAISE(ABORT, 'cross-ledger reference');
END;
--> statement-breakpoint
-- The same from the other side, for an account inserted after rows that name it
-- (guard_accounts_referred): a transfer that names it is in its home, or in a ledger it is shared with.
CREATE TRIGGER `guard_accounts_referred_transfer` BEFORE INSERT ON `accounts`
WHEN EXISTS (SELECT 1 FROM `transactions` t WHERE t.`transfer_account_id` = NEW.`id` AND t.`ledger_id` <> NEW.`ledger_id`
  AND NOT EXISTS (SELECT 1 FROM `account_ledgers` m WHERE m.`account_id` = NEW.`id` AND m.`ledger_id` = t.`ledger_id`))
BEGIN
  SELECT RAISE(ABORT, 'cross-ledger reference');
END;
--> statement-breakpoint
-- A member row goes only when its ledger no longer uses the account (guard_account_ledgers_delete):
-- also not while one of the ledger's transfers names it.
CREATE TRIGGER `guard_account_ledgers_delete_transfer` BEFORE DELETE ON `account_ledgers`
WHEN OLD.`ledger_id` <> (SELECT a.`ledger_id` FROM `accounts` a WHERE a.`id` = OLD.`account_id`)
  AND EXISTS (SELECT 1 FROM `transactions` t WHERE t.`transfer_account_id` = OLD.`account_id` AND t.`ledger_id` = OLD.`ledger_id`)
BEGIN
  SELECT RAISE(ABORT, 'the ledger still uses the account');
END;
