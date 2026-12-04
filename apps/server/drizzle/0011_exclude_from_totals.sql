-- Exclude from totals is a switch on every category and every record. `categories.off_totals` is the
-- category's switch, and null means its kind's default: on for a transfer category
-- (`exclude_from_totals`, which stays the stored kind) and off for the others. `transactions.included`
-- is a record set to count by hand, beside `not_counted`, a record set not to. No row is changed:
-- both columns mean on every row there is what that row meant before.
ALTER TABLE `categories` ADD `off_totals` integer;--> statement-breakpoint
ALTER TABLE `transactions` ADD `included` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Everything below is written by hand.
-- The categories each ledger uses, as the baseline made the view, with the switch as it applies.
DROP VIEW `ledger_categories`;
--> statement-breakpoint
CREATE VIEW `ledger_categories` AS
SELECT c.`ledger_id`, c.`id`, c.`group_id`, c.`name`, c.`is_income`, c.`exclude_from_totals`, c.`archived_at`,
  c.`sort`, c.`created_at`, c.`updated_at`, 0 AS `shared`, coalesce(c.`off_totals`, c.`exclude_from_totals`) AS `off_totals`
FROM `categories` c WHERE c.`ledger_id` IS NOT NULL
UNION ALL
SELECT l.`id`, c.`id`, c.`group_id`, c.`name`, c.`is_income`, c.`exclude_from_totals`, o.`archived_at`,
  c.`sort`, c.`created_at`, c.`updated_at`, 1, coalesce(c.`off_totals`, c.`exclude_from_totals`)
FROM `categories` c JOIN `ledgers` l ON l.`category_list` = 'shared'
LEFT JOIN `ledger_category_off` o ON o.`ledger_id` = l.`id` AND o.`category_id` = c.`id`
WHERE c.`ledger_id` IS NULL;
--> statement-breakpoint
-- What reports add up, as 0010 made it, with three more columns the counting rule reads: the account
-- a record names as a transfer's other one, whether it is a share of a split payment, and whether it
-- is set to count by hand. A link's line follows its bill, so it has the bill's `included`.
DROP VIEW `transaction_lines`;
--> statement-breakpoint
CREATE VIEW `transaction_lines` AS
SELECT t.`ledger_id`, t.`id`, t.`account_id`, t.`date`,
  CASE WHEN p.`transaction_id` IS NULL THEN t.`amount_minor` - t.`linked_minor`
    ELSE p.`amount_minor` - (CAST(round(t.`linked_minor` * 1.0 * (SELECT sum(o.`amount_minor`) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` <= p.`sort`) / t.`amount_minor`) AS INTEGER)
      - CAST(round(t.`linked_minor` * 1.0 * (SELECT coalesce(sum(o.`amount_minor`), 0) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` < p.`sort`) / t.`amount_minor`) AS INTEGER)) END AS `amount_minor`,
  CASE WHEN p.`transaction_id` IS NULL THEN t.`category_id` ELSE p.`category_id` END AS `category_id`,
  t.`payee_key`, t.`deleted_at`, t.`transfer_pair_id`, t.`id` AS `owner_id`, NULL AS `link_kind`,
  t.`not_counted` AS `not_counted`, t.`transfer_hint` AS `transfer_hint`,
  t.`transfer_account_id` AS `transfer_account_id`, t.`included` AS `included`, t.`split_of` AS `split_of`
FROM `transactions` t LEFT JOIN `transaction_parts` p ON p.`transaction_id` = t.`id`
WHERE t.`linked_minor` = 0 OR t.`amount_minor` != t.`linked_minor`
UNION ALL
SELECT b.`ledger_id`, t.`id`, t.`account_id`, CASE l.`kind` WHEN 'payback' THEN b.`date` ELSE t.`date` END,
  CASE WHEN p.`transaction_id` IS NULL THEN l.`amount_minor`
    ELSE (CAST(round(l.`amount_minor` * 1.0 * (SELECT sum(o.`amount_minor`) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` <= p.`sort`) / b.`amount_minor`) AS INTEGER)
      - CAST(round(l.`amount_minor` * 1.0 * (SELECT coalesce(sum(o.`amount_minor`), 0) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` < p.`sort`) / b.`amount_minor`) AS INTEGER)) END,
  CASE WHEN p.`transaction_id` IS NULL THEN b.`category_id` ELSE p.`category_id` END,
  t.`payee_key`, t.`deleted_at`, t.`transfer_pair_id`, l.`money_out_id`, l.`kind`,
  max(t.`not_counted`, b.`not_counted`), max(t.`transfer_hint`, b.`transfer_hint`),
  t.`transfer_account_id`, b.`included`, t.`split_of`
FROM `transaction_links` l JOIN `transactions` t ON t.`id` = l.`money_in_id` JOIN `transactions` b ON b.`id` = l.`money_out_id`
  LEFT JOIN `transaction_parts` p ON p.`transaction_id` = b.`id`
WHERE b.`deleted_at` IS NULL;
