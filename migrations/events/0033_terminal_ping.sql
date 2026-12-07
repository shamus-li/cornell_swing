-- Whether the Square Terminal is on and online. The site pings it at most once a minute: pingId is the ping still
-- waiting for an answer and pingSentAt when it went out. seenAt is the Terminal's last answer or checkout progress,
-- with the battery percentage and whether it was charging (1 or 0) from its last answer.
ALTER TABLE square_connection ADD COLUMN pingId TEXT;
ALTER TABLE square_connection ADD COLUMN pingSentAt TEXT;
ALTER TABLE square_connection ADD COLUMN seenAt TEXT;
ALTER TABLE square_connection ADD COLUMN battery INTEGER;
ALTER TABLE square_connection ADD COLUMN charging INTEGER;
