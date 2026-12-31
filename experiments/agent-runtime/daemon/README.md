# Shared daemon spike — #139

**Lifecycle and recovery pass with fake workers on Windows and in a Linux
container on WSL2; cross-user isolation and a daemon shared between Windows and
WSL are not established.** See [EVIDENCE.md](EVIDENCE.md) for the
capability matrix, observed permission failure and delivery gates.

This is an isolated experiment for [#139](https://github.com/fabioformosa/dev-rover/issues/139),
not a daemon implementation to install or expose. It uses no coding agent,
model, paid service, real repository or remote tracker. Nothing imports it from
production. Its runtime uses Node built-ins; the opt-in browser probe has a
separate pinned Playwright dependency and lockfile.

## Reproduce

Run from a full repository checkout; tests reuse `test/support/temp.ts` for
disposable fixture cleanup. Node 24 is the declared minimum; the exact measured
versions are in [EVIDENCE.md](EVIDENCE.md).

```powershell
cd experiments/agent-runtime/daemon
npm ci --ignore-scripts
npm test
```

`npm test` starts local processes, binds ephemeral loopback ports, and kills
only its fixture daemons to exercise crash recovery. It does not open a browser
or contact external services. On Windows, the measured run used:

```powershell
$env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp\opencode'
npm test
```

The browser probe is separately opt-in. The install step downloads a browser;
the probe itself talks only to its local fake daemon.

```powershell
npx playwright install chromium --only-shell --no-remove
npm run probe:browser
```

It races two CLI processes, keeps two terminal watchers attached alongside
Chromium, detaches all three, finishes a fake worker, reloads the page to destroy
in-memory state, replays its saved cursor, approves in the browser, and reconnects
without duplicating events. It emits sanitised version/count/timing JSON and
writes `test-results/.../daemon-probe.png`. Test artifacts are ignored by git.
No browser trace or request-header dump is collected.

## Manual two-terminal/browser exercise

Use only a fresh disposable directory, never a repository or a real user's
runtime state. **The probe does not enforce Windows directory ACLs** (access
control lists); the measured host inherited broad Everyone permissions. Use no
real credentials or content. POSIX ownership/mode checks are present and accept the
suite's private directories on Linux; refusal of an unsafe directory is untested.

In terminal A, choose a state directory and record its path for terminal B:

```powershell
$state = Join-Path $env:TEMP ("daemon-139-" + [guid]::NewGuid())
$state
node client.mjs $state submit '{"project":"alpha","task":"task","request":"request","head":"h1"}'
```

In terminal B, set `$state` to that same path and run the same `submit` command.
Both outputs identify the same run. Different projects can use the same task and
request names. Different live requests for the same project/task are rejected.

```powershell
node client.mjs $state watch '{"project":"alpha","cursor":0}'
```

Both terminals can watch. Ctrl+C disconnects that watcher. In another terminal,
obtain the browser link:

```powershell
node client.mjs $state ui '{"project":"alpha"}'
```

Open the returned URL within 30 seconds; its fragment is a one-use bootstrap
credential. Do not copy it into evidence or logs. The page removes the fragment,
exchanges it for a five-minute HttpOnly cookie and saves only the event cursor
in session storage. Browser sessions are scoped to one project.

After detaching both watchers and clicking **Detach** in the browser:

```powershell
$snapshot = node client.mjs $state snapshot '{"project":"alpha"}' | ConvertFrom-Json
$run = $snapshot.runs[0]
node client.mjs $state finish (@{project='alpha'; id=$run.id} | ConvertTo-Json -Compress)
```

Click **Reconnect**, or reload the page, then **Approve task**. An approval
requires the exact pending approval ID and head; changing the head invalidates
the old decision. To stop rather than approve an unfinished run:

```powershell
node client.mjs $state stop (@{project='alpha'; id=$run.id} | ConvertTo-Json -Compress)
node client.mjs $state shutdown
```

`shutdown` refuses while unfinished work or unresolved decisions remain. All CLI
commands discover or lazily start a daemon—including `status`; do not use
`status` to check that a daemon stayed shut down.

## Model and boundaries

| Component | Purpose |
| --- | --- |
| `client.mjs`, `local.mjs` | Trusted launcher, authenticated discovery, CLI commands and SSE |
| `server.mjs` | Loopback HTTP, session/bootstrap, lifetime ownership and streaming |
| `store.mjs` | Transactional state/events/approvals and external-effect reconciliation |
| `state.sqlite` | Schema ledger, logical runs, intents, receipts and last 64 facts |
| `tracker.sqlite` | Separately committed fake tracker writes and current heads |
| `owner.sqlite` | Open write transaction holds the OS-released ownership lock |

Candidates acquire ownership without waiting, before migration or recovery.
Losing candidates exit. A client whose candidate lost and still finds no owner
launches another, because the previous owner may have been departing. Before using
an owner, a client reaps its own candidate if that is a different process, so a
late candidate cannot resurrect a daemon after explicit shutdown. A client killed
between launch and reaping can still leave an idle daemon behind.
The winner atomically publishes a random instance identity, protocol and bearer
credential in `endpoint.json`. Clients validate the literal loopback URL and
authenticated identity. Only connection refusal is automatically considered
stale; a timeout, authentication failure, malformed record or mismatch fails
closed. A recorded PID alone never authorises takeover.

Fake workers are states, not child coding-agent processes. At most two run;
`finish` moves one to approval and frees a slot. Restart marks previously running
work `interrupted`, preserving task ownership until explicit stop. There is no
vendor-session resume or worktree mutation in this experiment.

State and event writes share one transaction. SSE facts have monotonic global
sequence numbers and project-filtered payloads. Snapshot returns the matching
high-water cursor. Project sequence gaps can be other projects' events. An
already-attached stream advances its internal high-water mark on every commit.
A slow stream pauses at its cursor and continues on drain, using the durable log
as its buffer; if retention overtakes it, it receives `resync` and closes.
An offline cursor older than the retained log, or a future cursor, returns
`409 resync` with a snapshot; the browser resyncs automatically, while the
terminal watcher requires explicit snapshot/reconnect.

Before a tracker effect the daemon persists an intent with an operation ID.
After a crash it asks the independent fake tracker for that operation's receipt:
present → record locally; authoritative absence and unchanged head → perform;
unknown or inconsistent → `reconcile`, with no blind retry. If the head changed
before the write, no command resolves that state: `stop`, `head` and `shutdown`
all refuse, and a real runtime needs an explicit human resolution. This is conditional
reconciliation, not an exactly-once claim about arbitrary real trackers.

## Fault injection

Only the foreground test launcher accepts failpoints; there is no HTTP crash
endpoint. For a fresh disposable root:

```powershell
node server.mjs $state after-effect
```

| Launcher argument | Actual interruption |
| --- | --- |
| `before-effect` | Intent committed; tracker not written |
| `after-effect` | Tracker committed; local receipt absent |
| `after-receipt` | Both committed; client never receives success |
| `migration-v2` | Index created inside uncommitted migration |
| `contender-ready` | Test-only barrier marker immediately before locking |
| `slow-candidate` | Candidate publishes its PID, then waits 9 s before locking |
| `report-loss` | Candidate leaves a marker when it loses the lock |

The first four terminate the real process with `SIGKILL`. Restart uses the
normal CLI. A test-only third argument (`none 500`) shortens session lifetime
to 500 ms to verify that an existing stream closes on expiry. Creating the
empty fixture file `tracker-unavailable` models an inconclusive external read.
The suite also edits the fake tracker's head while the daemon is dead.

## Isolation

Root package exports, dependencies, lockfile, build, CI and release behavior are
unchanged. Root Node tests select `test/**/*.test.ts`, web tests select
`web/src/**/*.test.{ts,tsx}`, and browser tests select `test/e2e/**/*.spec.ts`.
The experiment is outside all three. A root
`npm pack --dry-run --ignore-scripts --json` showed no `experiments/` files.
No production build or full production suite is needed to reproduce this spike.
