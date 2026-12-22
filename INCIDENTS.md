# Incidents

Six problems were reported against Lead Desk 1.4.0. Each section below says how I found the cause, what the cause was, how I fixed it and which test proves it.

For every problem the history has two commits: first a test that fails on the old code, then the fix that makes it pass. You can check out the first commit of each pair and run `npm test` to see the failure.

Before starting: `npm test` did not run any tests on Node 22. The script was `node --test test/`, and Node 22 treats a folder argument as a module path (`Cannot find module 'D:\lead-desk\test'`). I changed it to `node --test test/*.test.js` (commit `87191c7`) so that the four existing tests ran and passed before I changed anything else.

| # | Problem | Cause | Fix | Test |
|---|---|---|---|---|
| 1 | Late-night leads missing from the morning summary | Summary window started at midnight in the server's time zone, which is UTC on Lambda | Give the start time an explicit `+05:30` | `test/digest.test.js` |
| 2 | "Leads today" drops to zero on the live site | Counter kept in memory in each Lambda copy | Count today's leads from the database | `leads today counts leads saved by any copy of the API` |
| 3 | Leads list takes seconds to load | Two extra queries per lead (N+1), each a 10 ms network round trip | One query with a join and a subquery | `the leads list uses a fixed number of queries…` |
| 4 | Sales manager sees Accounts leads | `leadScope` gave managers the admin rule | Managers limited to their team; lead detail and notes use the same scope | `managers and members only see leads they are allowed to see` |
| 5 | Notes empty after the migration | Migration 003 copied `WHERE content IS NOT NULL` instead of `IS NULL` | New migration 005 backfills `content`; seed writes `content` | `test/migrations.test.js` (notes) |
| 6 | Thank-you sent twice, lead listed twice | No uniqueness on `submission_id`, and the email was sent before saving | Unique index, insert that skips a repeat, email only for a new lead | `sending the enquiry form twice…` and the duplicates migration test |

All tests pass with `npm test` (11 tests).

---

## 1. Leads that come in late at night are missing from the next morning's summary

**How I found it.** The summary is built by `digestWindow()` in `server/lib/digest.js`. The end of the window has an explicit offset (`…T23:59:59.999+05:30`) but the start does not (`new Date(\`${ymd}T00:00:00\`)`). A date-time string with no offset is read in the server's local time zone. The comment above it says the server is in IST because it runs in the Mumbai region, and the README says the same.

That is not how Lambda works. Lambda sets `TZ=UTC` in every region; the region decides where the code runs, not its clock. So in production the start was midnight UTC, which is 5:30 AM IST.

This also explains "works on my laptop": on a laptop set to IST the same line gives IST midnight, so the bug never shows locally.

**Cause.** On Lambda the 9 AM summary for 22 December covered 22 Dec 5:30 AM to 11:59 PM IST. Leads from 12:00 to 5:30 AM IST were in no summary at all: the previous day's window had ended at midnight IST.

**Fix.** One line: `new Date(\`${ymd}T00:00:00+05:30\`)`. The start no longer depends on the server's time zone. I also corrected the misleading comment.

**Test.** `test/digest.test.js` sets `process.env.TZ = 'UTC'` to run like Lambda. It adds leads at 12:15 AM and 11:45 PM IST on 22 Dec, plus one on each side of the day, then runs the summary at 9 AM IST on 23 Dec. Before the fix the 12:15 AM lead was missing (`actual: ['Late']`). After the fix both leads are in, and the two outside leads are still left out.

## 2. The "Leads today" counter sometimes drops back to zero on the live site

**How I found it.** `GET /api/stats` returned a `leadsToday` variable kept inside `createApp()`. The README's production notes say Lambda runs several copies of the API, sends each request to any of them, and shuts idle copies down. Each copy had its own counter:

- a copy that never received a POST reports 0;
- a newly started copy starts at 0;
- the dashboard polls every 10 seconds and gets a different copy each time, so the number jumps around and drops to zero.

On a laptop there is one long-running process, so it looks fine.

There was a second, smaller bug: the day reset used `toDateString()`, which is the server's local date. On Lambda (UTC) that resets at 5:30 AM IST, not at midnight.

**Fix.** The counter state is removed. `/api/stats` now counts leads in the database created since midnight IST: `SELECT COUNT(*) … WHERE created_at >= ?`. I added `istDayStart()` to `digest.js`, next to the other IST date logic, so the midnight rule lives in one place. Every copy reads the same database, so every copy gives the same answer, and nothing needs resetting.

**Test.** The test starts two copies of the API on one database (the test helper can now take a `db`). It saves two leads through copy A and asks copy B for the count. Before the fix copy B said `0`; now both copies say `2`. A lead from 11:45 PM the previous day is in the database to show it is not counted.

## 3. The leads list takes several seconds to load with a few hundred leads

**How I found it.** `GET /api/leads` ran one query for the list, then for each lead one query for the owner's name and one for the note count. With the 400 seeded leads (267 of them have an owner) that is 1 + 1 + 267 + 400 = 669 queries. Locally SQLite is a file and each query takes microseconds, so it looks fast. The README says production is a hosted SQLite service where each query is a round trip of about 10 ms: 669 × 10 ms ≈ 6.7 seconds. The time grows with every lead.

**Fix.** One query returns everything: a `LEFT JOIN users` for the owner's name and a subquery for the note count. The response has the same fields as before (`owner_name`, `notes_count`), so the web app needs no change. Migration `004_notes_lead_id_index.sql` adds an index on `notes.lead_id`, so each count is an index lookup instead of a scan of all notes.

**Test.** The test passes the API a database wrapper that counts queries. It adds 50 leads, some with an owner and some with notes, and lists them. Before the fix this ran 77 queries; now it runs 2 (one for the signed-in user, one for the list). The test also checks that owner names and note counts are still correct. In the running app the list of 400 leads now loads in about 30 ms locally, and makes 2 round trips instead of 669 in production.

## 4. A sales manager can see leads that belong to the Accounts team

**How I found it.** The rules at the top of `server/lib/access.js` say a manager sees every lead in their team. The code gave managers the admin rule: `if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1' … }`. So Ravi (sales manager) saw all 400 leads, Accounts included.

While reading the routes I found a second leak with the same effect: `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not check the scope at all. Any signed-in user, including a member, could open any lead or add a note to it by changing the id in the URL.

**Fix.**

- `leadScope()` now returns `leads.team = ?` for managers.
- A small `findVisibleLead()` in `app.js` looks a lead up by id within the user's scope. The detail and notes routes both use it.
- A lead the user may not see returns 404, the same as a missing lead, so the response does not reveal that the id exists.

**Test.** The test has an admin, a sales manager and two sales members, with an unassigned sales lead, a sales lead owned by the other member, and an Accounts lead. It checks each user's list: the manager now sees only the two sales leads (before the fix the list included `Accounts`). It also checks that the manager gets 404 opening the Accounts lead or adding a note to it, and that a member gets 404 opening another member's lead. Leads each user may see still open normally.

In the running app Ravi now sees 266 sales leads and Meera (accounts manager) sees 134 Accounts leads.

## 5. After the latest database migration, the notes on every lead show up empty

**How I found it.** Notes are read as `notes.content AS text`. Migration `003_notes_content.sql` adds `content` and then runs:

```sql
UPDATE notes SET content = body WHERE content IS NOT NULL;
```

Just after the `ALTER TABLE`, `content` is NULL on every row, so this matches no rows and copies nothing. The condition should have been `IS NULL`. Every note written before 003 kept its text in `body` and had an empty `content`. New notes were fine because the app writes both columns.

The seed script had the same gap: it ran all migrations first and then inserted notes into `body` only, so every seeded note showed empty too.

**Fix.** The README says a migration that has run in production must not be edited, and 003 has run, so changing it would do nothing there. I added `005_backfill_notes_content.sql`:

```sql
UPDATE notes SET content = body WHERE content IS NULL;
```

It only fills empty `content`, so it is safe to run on a database where some notes were already written correctly. `seed.js` now writes `content` as well as `body`.

**Test.** `test/migrations.test.js` builds the database the way production got it. It applies 001 and 002, writes a note into `body`, runs the remaining migrations, and reads the lead through the API. Before the fix the note's text was `null`; now it is the original text.

## 6. Some people get the thank-you message twice, and their lead shows up twice

**How I found it.** The README says mobile users on slow connections often tap Send more than once. The form already sends a `submission_id` (a UUID, renewed only after a successful send), so a double tap sends the same id twice. The server did nothing with it:

- the `submission_id` column has no unique constraint, and the handler never checks it, so both requests insert a row;
- the handler sends the thank-you email first, waits for it (about 25 ms, longer in production), and only then inserts the lead. Both requests send an email, and the wait makes it easy for two requests to overlap.

Checking for an existing row before inserting would not be enough. Two requests can both check before either inserts, especially on different Lambda copies. The database has to enforce it.

**Fix.**

- Migration `006_unique_submission_id.sql` adds a unique index on `leads.submission_id`, only for rows that have one; old forms that send no id still work. Production already has duplicates, which would make the index fail to build, so the migration first merges them. For each `submission_id` it keeps the first lead, moves notes from the copies onto it, and deletes the copies.
- The insert uses `ON CONFLICT (submission_id) … DO NOTHING`. If it inserted nothing, this is a repeat: the API returns the first lead's id with status 200 and sends no email.
- The thank-you email is now sent after the lead is saved, and only for a new lead.
- The Send button is disabled while a submission is in flight, which stops most double taps before they reach the server.

**Tests.**

- The API test sends the same form twice at the same moment. Before the fix there were 2 leads and 2 emails; now there is 1 of each, and both responses carry the same lead id. It also checks that different submissions, and a form with no `submission_id`, still create separate leads.
- The migration test puts two leads with the same `submission_id` (with a note on the copy) and two leads without an id into the database, then migrates. The copy is gone, its note now belongs to the first lead, and the leads without an id are untouched.

In the running app two simultaneous POSTs returned `201` and `200` with the same id, and the outbox had one email.

---

## Not changed, but worth knowing

- **Sign-in is only a header.** The API trusts the `x-user-id` header, so anyone who can reach the API can act as any user. The README says there is no login screen by design, so I left it. Before real use, the API needs real authentication (a session or a signed token).
- **`/api/stats` and `/api/internal/digest` have no auth.** Anyone can read the count, and anyone can trigger a summary email. The digest route should check a secret that only the scheduler has.
- **Email after save.** If the email provider fails after a lead is saved, the request returns 500 but the lead is kept. A retry with the same `submission_id` returns the lead without emailing. That is better than the old order (an email for a lead that may never be saved), but a retry queue for failed emails would close the gap.
- **`notes.body`** is still written alongside `content`, as the 003 comment plans, until the column is dropped in a later release.
