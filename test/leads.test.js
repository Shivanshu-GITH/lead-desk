import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser, freshDb } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('leads today counts leads saved by any copy of the API', async () => {
  // Lambda runs several copies of the API on one database; each request can go to any of them.
  const db = freshDb();
  const clock = () => new Date('2026-12-22T06:30:00.000Z'); // 22 Dec, 12:00 PM IST
  const copyA = await startTestServer({ db, clock });
  const copyB = await startTestServer({ db, clock });
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Yesterday',
    'y@mail.example',
    'Hi',
    '2026-12-21T18:15:00.000Z', // 21 Dec, 11:45 PM IST
  );

  try {
    await copyA.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
    await copyA.request('/api/leads', { method: 'POST', body: { name: 'B', email: 'b@mail.example', message: 'Hi' } });

    assert.deepEqual((await copyB.request('/api/stats')).body, { leadsToday: 2 });
    assert.deepEqual((await copyA.request('/api/stats')).body, { leadsToday: 2 });
  } finally {
    await copyA.close();
    await copyB.close();
  }
});
