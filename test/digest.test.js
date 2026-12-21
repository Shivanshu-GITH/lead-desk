// Lambda runs Node with TZ=UTC in every region, so the tests here use UTC too.
process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { runDigest } from '../server/lib/digest.js';

function addLead(db, name, createdAt) {
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    name,
    `${name.toLowerCase()}@mail.example`,
    'Hi',
    createdAt,
  );
}

test('the 9 AM summary includes leads that came in after midnight IST', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addLead(db, 'Early', '2026-12-21T18:45:00.000Z'); // 22 Dec, 12:15 AM IST
  addLead(db, 'Late', '2026-12-22T18:15:00.000Z'); // 22 Dec, 11:45 PM IST
  addLead(db, 'Before', '2026-12-21T18:15:00.000Z'); // 21 Dec, 11:45 PM IST: not in this summary
  addLead(db, 'After', '2026-12-22T18:45:00.000Z'); // 23 Dec, 12:15 AM IST: not in this summary

  const mailer = { send: async () => {} };
  const result = await runDigest(db, mailer, new Date('2026-12-23T03:30:00.000Z')); // 23 Dec, 9:00 AM IST

  assert.equal(result.date, '2026-12-22');
  assert.deepEqual(
    result.leads.map((l) => l.name),
    ['Early', 'Late'],
  );
});
