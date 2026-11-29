-- Transfers mean two accounts, and what counts moves to the record. A person's "Not counted" switch
-- on an expense or income (not_counted), the app's "looks like a transfer" mark on a bank or file
-- row with no other side (transfer_hint), and whether a transfer's two sides were linked from rows
-- that existed already (transfer_linked, 0 when the app added the other side). And a ledger's
-- review rules: texts that keep a new bank or file row uncategorized for review (review_rules).
-- No row is changed: every new column is 0 on the rows there are, and categories keep their flags.
-- The table, index and columns are drizzle-kit's (src/db/schema.ts).
CREATE TABLE `review_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ledger_id` text NOT NULL,
	`pattern` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`ledger_id`) REFERENCES `ledgers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_rules_pattern` ON `review_rules` (`ledger_id`,lower("pattern"));--> statement-breakpoint
ALTER TABLE `transactions` ADD `not_counted` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `transactions` ADD `transfer_hint` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `transactions` ADD `transfer_linked` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Everything below is written by hand: drizzle-kit doesn't make views or triggers.

-- A review rule stays in its ledger, as every ledger table's rows do.
CREATE TRIGGER `keep_ledger_review_rules` BEFORE UPDATE OF `ledger_id` ON `review_rules`
WHEN NEW.`ledger_id` IS NOT OLD.`ledger_id`
BEGIN
  SELECT RAISE(ABORT, 'rows stay in their ledger');
END;
--> statement-breakpoint
-- The "looks like a transfer" mark is for a row with no category and no other side. It goes when
-- the row gets either, whoever gives it: a person, a payee's choice, a recurring item, a link.
CREATE TRIGGER `transfer_hint_goes` AFTER UPDATE OF `category_id`, `transfer_pair_id`, `transfer_account_id` ON `transactions`
WHEN NEW.`transfer_hint` = 1 AND (NEW.`category_id` IS NOT NULL OR NEW.`transfer_pair_id` IS NOT NULL OR NEW.`transfer_account_id` IS NOT NULL)
BEGIN
  UPDATE `transactions` SET `transfer_hint` = 0 WHERE `id` = NEW.`id`;
END;
--> statement-breakpoint
-- What reports add up, as 0006 made it, with two columns more at the end: `not_counted` and
-- `transfer_hint`, so a report leaves out a line by them as it does by `transfer_pair_id`. A line
-- for a link has them from either end: money in linked to a bill that isn't counted isn't counted
-- in the bill's category either.
DROP VIEW `transaction_lines`;
--> statement-breakpoint
CREATE VIEW `transaction_lines` AS
SELECT t.`ledger_id`, t.`id`, t.`account_id`, t.`date`,
  CASE WHEN p.`transaction_id` IS NULL THEN t.`amount_minor` - t.`linked_minor`
    ELSE p.`amount_minor` - (CAST(round(t.`linked_minor` * 1.0 * (SELECT sum(o.`amount_minor`) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` <= p.`sort`) / t.`amount_minor`) AS INTEGER)
      - CAST(round(t.`linked_minor` * 1.0 * (SELECT coalesce(sum(o.`amount_minor`), 0) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` < p.`sort`) / t.`amount_minor`) AS INTEGER)) END AS `amount_minor`,
  CASE WHEN p.`transaction_id` IS NULL THEN t.`category_id` ELSE p.`category_id` END AS `category_id`,
  t.`payee_key`, t.`deleted_at`, t.`transfer_pair_id`, t.`id` AS `owner_id`, NULL AS `link_kind`,
  t.`not_counted` AS `not_counted`, t.`transfer_hint` AS `transfer_hint`
FROM `transactions` t LEFT JOIN `transaction_parts` p ON p.`transaction_id` = t.`id`
WHERE t.`linked_minor` = 0 OR t.`amount_minor` != t.`linked_minor`
UNION ALL
SELECT t.`ledger_id`, t.`id`, t.`account_id`, CASE l.`kind` WHEN 'payback' THEN b.`date` ELSE t.`date` END,
  CASE WHEN p.`transaction_id` IS NULL THEN l.`amount_minor`
    ELSE (CAST(round(l.`amount_minor` * 1.0 * (SELECT sum(o.`amount_minor`) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` <= p.`sort`) / b.`amount_minor`) AS INTEGER)
      - CAST(round(l.`amount_minor` * 1.0 * (SELECT coalesce(sum(o.`amount_minor`), 0) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` < p.`sort`) / b.`amount_minor`) AS INTEGER)) END,
  CASE WHEN p.`transaction_id` IS NULL THEN b.`category_id` ELSE p.`category_id` END,
  t.`payee_key`, t.`deleted_at`, t.`transfer_pair_id`, l.`money_out_id`, l.`kind`,
  max(t.`not_counted`, b.`not_counted`), max(t.`transfer_hint`, b.`transfer_hint`)
FROM `transaction_links` l JOIN `transactions` t ON t.`id` = l.`money_in_id` JOIN `transactions` b ON b.`id` = l.`money_out_id`
  LEFT JOIN `transaction_parts` p ON p.`transaction_id` = b.`id`
WHERE b.`deleted_at` IS NULL;
