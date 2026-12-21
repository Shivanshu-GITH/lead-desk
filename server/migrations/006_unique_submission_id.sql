-- A double-tapped enquiry form saved the same submission more than once.
-- Keep the first lead of each submission, move notes from its copies onto it,
-- delete the copies, then make the database refuse a second lead with the same
-- submission_id. Leads without a submission_id are left alone.
UPDATE notes SET lead_id = (
  SELECT MIN(k.id) FROM leads k JOIN leads d ON d.submission_id = k.submission_id WHERE d.id = notes.lead_id
)
WHERE lead_id IN (
  SELECT d.id FROM leads d JOIN leads k ON k.submission_id = d.submission_id AND k.id < d.id
);

DELETE FROM leads WHERE id IN (
  SELECT d.id FROM leads d JOIN leads k ON k.submission_id = d.submission_id AND k.id < d.id
);

CREATE UNIQUE INDEX leads_submission_id ON leads(submission_id) WHERE submission_id IS NOT NULL;
