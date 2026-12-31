# #139 — shared daemon experiment

Source: [#139](https://github.com/fabioformosa/dev-rover/issues/139),
[parent experiment rules](https://github.com/fabioformosa/dev-rover/issues/127),
[architecture](https://github.com/fabioformosa/dev-rover/wiki/Standalone-Daemon).

Everything lives in this private package on an isolated branch. The runtime has
no dependencies; the optional browser probe pins its own Playwright dev dependency.
No production imports, package changes, CI gates, release changes or vendor calls.
The existing root `tasks/` belongs to another initiative.

## Ordered slices

1. Durable state: test project/request deduplication, task ownership, two worker
   slots, head-bound approval compare-and-set, transactional ordered events.
   Verify with `npm run test:store`.
2. Processes: two independent CLI cold starts, OS-released SQLite ownership lock,
   atomic authenticated discovery, refused stale endpoints, protocol mismatch,
   snapshot/SSE replay, explicit stop versus disconnect.
   Verify with `npm run test:lifecycle`.
3. Recovery: terminate real processes before/after an external fake tracker write
   and receipt; restart with pending approvals; interrupt a schema transaction.
   Test ambiguous external observations without repeating the effect.
   Verify with `npm test`.
4. Browser and evidence: one-use bootstrap, cookie session, saved event cursor;
   exercise a real browser alongside both CLIs, record platform versions and
   limitations, inspect packaging/test isolation, independent review.

## Experiment boundaries

- One OS user **and environment** per explicitly supplied disposable state root.
  Never read a repository-supplied executable. Spawn only this package with the
  running Node executable. Lock ownership is an open SQLite transaction, not a PID.
- Only loopback HTTP; dynamic port; bearer authentication for CLIs; one-use,
  short-lived browser bootstrap and HttpOnly cookie; Host/Origin checks and CSP.
  No real secrets, repositories, tracker writes, worker tools or transcripts.
- Fake workers deliberately wait for an explicit completion command: concurrency
  and detach assertions do not depend on a lucky timer.
- A second SQLite database represents a separately committed tracker. It has
  queryable operation receipts. This tests reconciliation, not universal
  exactly-once delivery to trackers without an authoritative receipt.
- Native Windows permission modes do not prove private ACLs. Inspect the chosen
  directory ACL and record this limitation. Do not equate WSL with native Linux
  or a Windows-launched executable with a Linux runtime.
- Retain 64 events. Old/future cursors require an atomic snapshot and resync;
  project streams use global sequence numbers (gaps between projects are normal).

## Completion

- [x] Focused tests pass, including actual process termination.
- [x] Browser, two CLIs and detached lifetime have recorded observations.
- [x] Unsupported/unverified cases and delivery dependencies are explicit.
- [ ] Independent review and packaging/test-discovery isolation checked.
