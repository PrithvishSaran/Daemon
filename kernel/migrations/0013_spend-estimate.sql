-- The broker's own input guess for each metered request (bytes of the body / 4), kept beside the real
-- usage so admission can scale the next guess by how far off the last one was.
ALTER TABLE spend ADD COLUMN estimated_input INTEGER CHECK (estimated_input IS NULL OR estimated_input > 0);
