-- A digest of the leg's work folder when it ended (HEAD and uncommitted changes), from the relay.
-- Campaign legs that end on the same digest as the leg before them changed nothing (tickets.idleLegs).
ALTER TABLE legs ADD COLUMN work_mark TEXT;
