import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';

// Applies only the named migrations, the way production got them over time.
function applyOnly(db, files) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of files) {
    db.exec(readFileSync(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }
}

test('notes written before the content column keep their text after migrating', async () => {
  // Production: 001 and 002 ran, notes were written to `body`, then 003 and later ran.
  const db = openDb(':memory:');
  applyOnly(db, ['001_init.sql', '002_notes.sql']);
  db.prepare("INSERT INTO users (id, name, email, role, team) VALUES (1, 'Asha', 'asha@x.example', 'admin', 'sales')").run();
  db.prepare("INSERT INTO leads (id, name, email, message) VALUES (1, 'Lead', 'l@mail.example', 'Hi')").run();
  db.prepare("INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'Called, will reply Monday')").run();

  migrate(db);

  const app = createApp({ db, mailer: { send: async () => {} } });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/1`, { headers: { 'x-user-id': '1' } });
    const lead = await res.json();
    assert.deepEqual(
      lead.notes.map((n) => n.text),
      ['Called, will reply Monday'],
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('duplicate leads already in the database are merged into the first one', () => {
  const db = openDb(':memory:');
  applyOnly(db, ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_notes_lead_id_index.sql', '005_backfill_notes_content.sql']);
  db.prepare("INSERT INTO users (id, name, email, role, team) VALUES (1, 'Asha', 'asha@x.example', 'admin', 'sales')").run();
  const insert = db.prepare("INSERT INTO leads (id, name, email, message, submission_id) VALUES (?, 'A', 'a@mail.example', 'Hi', ?)");
  insert.run(1, 'tap-1');
  insert.run(2, 'tap-1');
  insert.run(3, null);
  insert.run(4, null);
  db.prepare("INSERT INTO notes (lead_id, author_id, body, content) VALUES (2, 1, 'On the copy', 'On the copy')").run();

  migrate(db);

  assert.deepEqual(
    db.prepare('SELECT id FROM leads ORDER BY id').all().map((r) => r.id),
    [1, 3, 4],
  );
  assert.equal(db.prepare('SELECT lead_id FROM notes').get().lead_id, 1);
});
