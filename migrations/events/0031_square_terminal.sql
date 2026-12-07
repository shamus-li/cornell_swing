-- The Square Terminal at the door. deviceId and locationId are set once it's paired with a device code, and pairingCodeId
-- holds a code an officer is still entering. reader is where card charges go first, 'terminal' or 'phone'.
-- terminalCheckedAt lets one request at a time look at the Terminal.
ALTER TABLE square_connection ADD COLUMN deviceId TEXT;
ALTER TABLE square_connection ADD COLUMN locationId TEXT;
ALTER TABLE square_connection ADD COLUMN pairingCodeId TEXT;
ALTER TABLE square_connection ADD COLUMN reader TEXT NOT NULL DEFAULT 'phone';
ALTER TABLE square_connection ADD COLUMN terminalCheckedAt TEXT NOT NULL DEFAULT '';
-- Where a card charge is paid, 'terminal' or 'phone'. A charge on the Terminal has checkoutKey from when it was sent until
-- its checkout ends, checkoutId once Square accepts it, and cancelAsked ('laptop' or 'fallback') once the site asks to cancel it.
ALTER TABLE door_charges ADD COLUMN reader TEXT NOT NULL DEFAULT 'phone';
ALTER TABLE door_charges ADD COLUMN checkoutKey TEXT;
ALTER TABLE door_charges ADD COLUMN checkoutId TEXT;
ALTER TABLE door_charges ADD COLUMN sentAt TEXT;
ALTER TABLE door_charges ADD COLUMN cancelAsked TEXT;
