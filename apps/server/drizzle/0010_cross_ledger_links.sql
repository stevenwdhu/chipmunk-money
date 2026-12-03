-- A refund or payback link belongs to its two records, which two ledgers may hold once one of them
-- has moved: the two guards that kept a link's records in one ledger go (it was their only rule).
-- Everything below is written by hand.
DROP TRIGGER `guard_transaction_links_insert`;
--> statement-breakpoint
DROP TRIGGER `guard_transaction_links_update`;
--> statement-breakpoint
-- What reports add up, as 0008 made it, but for one column: a link's line is in its BILL's ledger,
-- where the bill's category spending goes down. Inside one ledger that is the money in's ledger too,
-- so every line of a link made before this is as it was.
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
SELECT b.`ledger_id`, t.`id`, t.`account_id`, CASE l.`kind` WHEN 'payback' THEN b.`date` ELSE t.`date` END,
  CASE WHEN p.`transaction_id` IS NULL THEN l.`amount_minor`
    ELSE (CAST(round(l.`amount_minor` * 1.0 * (SELECT sum(o.`amount_minor`) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` <= p.`sort`) / b.`amount_minor`) AS INTEGER)
      - CAST(round(l.`amount_minor` * 1.0 * (SELECT coalesce(sum(o.`amount_minor`), 0) FROM `transaction_parts` o WHERE o.`transaction_id` = p.`transaction_id` AND o.`sort` < p.`sort`) / b.`amount_minor`) AS INTEGER)) END,
  CASE WHEN p.`transaction_id` IS NULL THEN b.`category_id` ELSE p.`category_id` END,
  t.`payee_key`, t.`deleted_at`, t.`transfer_pair_id`, l.`money_out_id`, l.`kind`,
  max(t.`not_counted`, b.`not_counted`), max(t.`transfer_hint`, b.`transfer_hint`)
FROM `transaction_links` l JOIN `transactions` t ON t.`id` = l.`money_in_id` JOIN `transactions` b ON b.`id` = l.`money_out_id`
  LEFT JOIN `transaction_parts` p ON p.`transaction_id` = b.`id`
WHERE b.`deleted_at` IS NULL;
--> statement-breakpoint
-- The content triggers that write a link's money in when its bill changes, as the baseline made
-- them, each kept to money in held by the bill's own ledger. A trigger can't write another ledger's
-- record (the write guards refuse it, and the bill's change with it), and that record never takes
-- another ledger's category or name: the app sums a link across ledgers again itself when its bill
-- is deleted or restored (services/links.ts).
DROP TRIGGER `links_follow_bill`;
--> statement-breakpoint
CREATE TRIGGER `links_follow_bill` AFTER UPDATE OF `category_id` ON `transactions`
WHEN NEW.`category_id` IS NOT OLD.`category_id`
BEGIN
  UPDATE `transactions` SET `category_id` = NEW.`category_id`, `category_confidence` = NULL,
    `updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE `category_source` = 'linked'
    AND `ledger_id` = NEW.`ledger_id`
    AND `id` IN (SELECT `money_in_id` FROM `transaction_links` WHERE `money_out_id` = NEW.`id`)
    AND (SELECT count(*) FROM `transaction_links` l WHERE l.`money_in_id` = `transactions`.`id`) = 1
    AND `category_id` IS NOT NEW.`category_id`;
END;
--> statement-breakpoint
DROP TRIGGER `links_sum_bill`;
--> statement-breakpoint
CREATE TRIGGER `links_sum_bill` AFTER UPDATE OF `deleted_at` ON `transactions`
WHEN NEW.`deleted_at` IS NOT OLD.`deleted_at`
BEGIN
  UPDATE `transactions` SET `linked_minor` = (
    SELECT coalesce(sum(l.`amount_minor`), 0) FROM `transaction_links` l JOIN `transactions` b ON b.`id` = l.`money_out_id`
    WHERE l.`money_in_id` = `transactions`.`id` AND b.`deleted_at` IS NULL
  ) WHERE `ledger_id` = NEW.`ledger_id` AND `id` IN (SELECT `money_in_id` FROM `transaction_links` WHERE `money_out_id` = NEW.`id`);
END;
--> statement-breakpoint
DROP TRIGGER `refunds_follow_name`;
--> statement-breakpoint
CREATE TRIGGER `refunds_follow_name` AFTER UPDATE OF `name` ON `transactions`
WHEN NEW.`name` IS NOT OLD.`name`
BEGIN
  UPDATE `transactions` SET `name` = NEW.`name`, `updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE `ledger_id` = NEW.`ledger_id`
    AND `id` IN (SELECT `money_in_id` FROM `transaction_links` WHERE `money_out_id` = NEW.`id` AND `kind` = 'refund')
    AND (SELECT count(*) FROM `transaction_links` l WHERE l.`money_in_id` = `transactions`.`id`) = 1
    AND `name` IS NOT NEW.`name`;
END;
--> statement-breakpoint
DROP TRIGGER `refunds_take_name`;
--> statement-breakpoint
CREATE TRIGGER `refunds_take_name` AFTER INSERT ON `transaction_links`
WHEN NEW.`kind` = 'refund'
BEGIN
  UPDATE `transactions` SET `name` = (SELECT p.`name` FROM `transactions` p WHERE p.`id` = NEW.`money_out_id`),
    `updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE `id` = NEW.`money_in_id`
    AND `ledger_id` = (SELECT p.`ledger_id` FROM `transactions` p WHERE p.`id` = NEW.`money_out_id`)
    AND (SELECT count(*) FROM `transaction_links` l WHERE l.`money_in_id` = NEW.`money_in_id`) = 1
    AND `name` IS NOT (SELECT p.`name` FROM `transactions` p WHERE p.`id` = NEW.`money_out_id`);
END;
--> statement-breakpoint
DROP TRIGGER `refunds_keep_name`;
--> statement-breakpoint
CREATE TRIGGER `refunds_keep_name` AFTER DELETE ON `transaction_links`
BEGIN
  UPDATE `transactions` SET `name` = (
    SELECT p.`name` FROM `transaction_links` l JOIN `transactions` p ON p.`id` = l.`money_out_id` WHERE l.`money_in_id` = OLD.`money_in_id`
  ), `updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE `id` = OLD.`money_in_id`
    AND `ledger_id` = (
      SELECT p.`ledger_id` FROM `transaction_links` l JOIN `transactions` p ON p.`id` = l.`money_out_id` WHERE l.`money_in_id` = OLD.`money_in_id`
    )
    AND (SELECT count(*) FROM `transaction_links` l WHERE l.`money_in_id` = OLD.`money_in_id`) = 1
    AND (SELECT l.`kind` FROM `transaction_links` l WHERE l.`money_in_id` = OLD.`money_in_id`) = 'refund'
    AND `name` IS NOT (
      SELECT p.`name` FROM `transaction_links` l JOIN `transactions` p ON p.`id` = l.`money_out_id` WHERE l.`money_in_id` = OLD.`money_in_id`
    );
END;
