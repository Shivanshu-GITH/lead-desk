-- The leads list counts notes per lead; without an index each count scans every note.
CREATE INDEX notes_lead_id ON notes(lead_id);
