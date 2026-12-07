-- How a Ticket works on its attached folder: in the folder itself, or on a copy. NULL until
-- the owner chooses; the Ticket waits for that answer.
ALTER TABLE tickets ADD COLUMN attach_mode TEXT CHECK (attach_mode IN ('direct', 'copy'));
