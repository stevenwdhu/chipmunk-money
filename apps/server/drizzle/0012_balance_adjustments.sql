-- A balance adjustment: the record Update balance adds on an account with no bank link, for the
-- difference. No row is changed: no record there is one.
ALTER TABLE `transactions` ADD `adjustment` integer DEFAULT false NOT NULL;
