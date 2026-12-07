-- Tickets on an owner folder: the attached folder, and where its result last went.
ALTER TABLE tickets ADD COLUMN attach_path TEXT;
ALTER TABLE tickets ADD COLUMN delivered TEXT;
