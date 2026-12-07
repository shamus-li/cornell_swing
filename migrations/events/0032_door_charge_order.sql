-- The Square order a card charge was paid on: the one the site makes for the Terminal, or the one Square's iPhone app
-- reports when it returns. The payment sync matches payments to charges by it.
ALTER TABLE door_charges ADD COLUMN orderId TEXT;
CREATE INDEX door_charges_order ON door_charges (orderId);
