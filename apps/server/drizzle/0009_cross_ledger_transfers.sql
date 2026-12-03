-- A transfer's two sides may be held by two ledgers: the pair is no longer kept to the row's own
-- ledger. The other rules are as before.
DROP TRIGGER `guard_transactions_insert`;
--> statement-breakpoint
CREATE TRIGGER `guard_transactions_insert` BEFORE INSERT ON `transactions`
WHEN EXISTS (SELECT 1 FROM `accounts` a WHERE a.`id` = NEW.`account_id` AND a.`ledger_id` <> NEW.`ledger_id`
    AND NOT EXISTS (SELECT 1 FROM `account_ledgers` m WHERE m.`account_id` = a.`id` AND m.`ledger_id` = NEW.`ledger_id`))
  OR EXISTS (SELECT 1 FROM `categories` c WHERE c.`id` = NEW.`category_id` AND c.`ledger_id` IS NOT NEW.`ledger_id`
    AND NOT (c.`ledger_id` IS NULL AND (SELECT k.`category_list` FROM `ledgers` k WHERE k.`id` = NEW.`ledger_id`) = 'shared'))
  OR EXISTS (SELECT 1 FROM `recurring_items` r WHERE r.`id` = NEW.`recurring_item_id` AND r.`ledger_id` <> NEW.`ledger_id`)
  OR EXISTS (SELECT 1 FROM `import_batches` b WHERE b.`id` = NEW.`import_batch_id` AND b.`ledger_id` <> NEW.`ledger_id`)
BEGIN
  SELECT RAISE(ABORT, 'cross-ledger reference');
END;
--> statement-breakpoint
DROP TRIGGER `guard_transactions_update`;
--> statement-breakpoint
CREATE TRIGGER `guard_transactions_update` BEFORE UPDATE OF `ledger_id`, `account_id`, `category_id`, `recurring_item_id`, `import_batch_id`, `transfer_pair_id` ON `transactions`
WHEN EXISTS (SELECT 1 FROM `accounts` a WHERE a.`id` = NEW.`account_id` AND a.`ledger_id` <> NEW.`ledger_id`
    AND NOT EXISTS (SELECT 1 FROM `account_ledgers` m WHERE m.`account_id` = a.`id` AND m.`ledger_id` = NEW.`ledger_id`))
  OR EXISTS (SELECT 1 FROM `categories` c WHERE c.`id` = NEW.`category_id` AND c.`ledger_id` IS NOT NEW.`ledger_id`
    AND NOT (c.`ledger_id` IS NULL AND (SELECT k.`category_list` FROM `ledgers` k WHERE k.`id` = NEW.`ledger_id`) = 'shared'))
  OR EXISTS (SELECT 1 FROM `recurring_items` r WHERE r.`id` = NEW.`recurring_item_id` AND r.`ledger_id` <> NEW.`ledger_id`)
  OR EXISTS (SELECT 1 FROM `import_batches` b WHERE b.`id` = NEW.`import_batch_id` AND b.`ledger_id` <> NEW.`ledger_id`)
BEGIN
  SELECT RAISE(ABORT, 'cross-ledger reference');
END;
