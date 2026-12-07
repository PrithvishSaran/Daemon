-- Files sent with a message: what the adapter saved under <os>/received, as JSON
-- [{ name, bytes, mediaType?, path?, note? }]; NULL when the message had none.
ALTER TABLE envelopes ADD COLUMN files TEXT;
