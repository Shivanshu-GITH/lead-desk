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

test('the leads list uses a fixed number of queries however many leads there are', async () => {
  // In production every query is a network round trip of about 10 ms.
  const db = freshDb();
  let queries = 0;
  const countingDb = {
    prepare(sql) {
      queries += 1;
      return db.prepare(sql);
    },
  };
  const t = await startTestServer({ db: countingDb });
  try {
    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    addUser(db, { id: 2, role: 'member', team: 'sales' });
    for (let i = 0; i < 50; i++) {
      const { lastInsertRowid } = db
        .prepare('INSERT INTO leads (name, email, message, owner_id) VALUES (?, ?, ?, ?)')
        .run(`Lead ${i}`, `lead${i}@mail.example`, 'Hi', i % 2 ? 2 : null);
      for (let n = 0; n < i % 3; n++) {
        db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, ?, ?)').run(lastInsertRowid, 'x', 'x');
      }
    }

    queries = 0;
    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 50);
    assert.ok(queries <= 2, `listing 50 leads ran ${queries} queries`);

    const lead7 = res.body.find((l) => l.name === 'Lead 7');
    assert.equal(lead7.owner_name, 'User 2');
    assert.equal(lead7.notes_count, 1);
    const lead8 = res.body.find((l) => l.name === 'Lead 8');
    assert.equal(lead8.owner_name, null);
    assert.equal(lead8.notes_count, 2);
  } finally {
    await t.close();
  }
});

test('managers and members only see leads they are allowed to see', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 6, role: 'member', team: 'sales' });
    const insert = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)');
    const unassigned = Number(insert.run('Sales open', 's@mail.example', 'Hi', 'sales', null).lastInsertRowid);
    const theirs = Number(insert.run('Sales other', 'o@mail.example', 'Hi', 'sales', 6).lastInsertRowid);
    const accounts = Number(insert.run('Accounts', 'a@mail.example', 'Hi', 'accounts', null).lastInsertRowid);

    const names = async (userId) => (await t.request('/api/leads', { userId })).body.map((l) => l.name).sort();
    assert.deepEqual(await names(1), ['Accounts', 'Sales open', 'Sales other']);
    assert.deepEqual(await names(2), ['Sales open', 'Sales other']);
    assert.deepEqual(await names(4), ['Sales open']);

    // Opening a lead or adding a note by id must follow the same rules.
    assert.equal((await t.request(`/api/leads/${accounts}`, { userId: 2 })).status, 404);
    assert.equal((await t.request(`/api/leads/${theirs}`, { userId: 4 })).status, 404);
    const note = await t.request(`/api/leads/${accounts}/notes`, { method: 'POST', userId: 2, body: { text: 'x' } });
    assert.equal(note.status, 404);
    assert.equal((await t.request(`/api/leads/${unassigned}`, { userId: 4 })).status, 200);
    assert.equal((await t.request(`/api/leads/${accounts}`, { userId: 1 })).status, 200);
  } finally {
    await t.close();
  }
});

test('sending the enquiry form twice creates one lead and one thank-you email', async () => {
  const t = await startTestServer();
  try {
    // A double tap on a slow connection: the same submission arrives twice at once.
    const body = { name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'tap-1' };
    const [first, second] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body }),
      t.request('/api/leads', { method: 'POST', body }),
    ]);
    assert.ok(first.status < 300 && second.status < 300);
    assert.equal(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

    // Separate enquiries are still kept apart.
    await t.request('/api/leads', { method: 'POST', body: { ...body, submission_id: 'tap-2' } });
    await t.request('/api/leads', { method: 'POST', body: { ...body, submission_id: undefined } });
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 3);
  } finally {
    await t.close();
  }
});
