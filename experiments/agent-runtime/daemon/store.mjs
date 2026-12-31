import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export class ProbeError extends Error {
  constructor(message, status = 409) {
    super(message)
    this.status = status
  }
}

// Separate connections/files deliberately prevent a local transaction from
// pretending to make an external tracker effect atomic.
export class Store {
  constructor(root, fault = () => {}) {
    this.root = root
    this.fault = fault
    this.db = new DatabaseSync(path.join(root, "state.sqlite"))
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL")
    this.migrate()
    this.tracker = new DatabaseSync(path.join(root, "tracker.sqlite"), { timeout: 1000 })
    this.tracker.exec(`
      CREATE TABLE IF NOT EXISTS writes (operation TEXT PRIMARY KEY, head TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS heads (
        project TEXT, task TEXT, head TEXT NOT NULL, PRIMARY KEY(project, task)
      );
    `)
  }

  migrate() {
    const version = this.db.prepare("PRAGMA user_version").get().user_version
    if (version > 2) throw new ProbeError("newer-schema")
    if (version < 1) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE migrations (version INTEGER PRIMARY KEY);
        CREATE TABLE runs (
          id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL,
          request TEXT NOT NULL, initial_head TEXT NOT NULL, head TEXT NOT NULL,
          state TEXT NOT NULL, approval TEXT, operation TEXT, receipt TEXT,
          UNIQUE(project, request)
        );
        CREATE TABLE events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
          type TEXT NOT NULL, payload TEXT NOT NULL
        );
        INSERT INTO migrations VALUES (1);
        PRAGMA user_version=1;
        COMMIT;
      `)
    }
    if (version < 2) {
      this.db.exec("BEGIN IMMEDIATE; CREATE INDEX events_project ON events(project, sequence)")
      this.fault("migration-v2")
      this.db.exec("INSERT INTO migrations VALUES (2); PRAGMA user_version=2; COMMIT")
    }
  }

  tx(action) {
    this.db.exec("BEGIN IMMEDIATE")
    let result
    try {
      result = action()
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
    this.onEvents?.()
    return result
  }

  get(project, id) {
    const run = this.db.prepare("SELECT * FROM runs WHERE project=? AND id=?").get(project, id)
    if (!run) throw new ProbeError("not-found", 404)
    return { ...run }
  }

  event(run, type) {
    this.db.prepare("INSERT INTO events(project,type,payload) VALUES(?,?,?)")
      .run(run.project, type, JSON.stringify(run))
    this.db.exec("DELETE FROM events WHERE sequence <= (SELECT max(sequence)-64 FROM events)")
  }

  update(run, state, approval = run.approval) {
    this.db.prepare("UPDATE runs SET state=?,approval=? WHERE id=?").run(state, approval, run.id)
    const current = this.get(run.project, run.id)
    this.event(current, state)
    return current
  }

  schedule() {
    const active = this.db.prepare("SELECT count(*) AS n FROM runs WHERE state='running'").get().n
    const queued = this.db.prepare("SELECT * FROM runs WHERE state='queued' ORDER BY rowid LIMIT ?")
      .all(2 - active)
    for (const run of queued) this.update(run, "running")
  }

  submit(project, task, request, head) {
    return this.tx(() => {
      const previous = this.db.prepare("SELECT * FROM runs WHERE project=? AND request=?").get(project, request)
      if (previous) {
        if (previous.task !== task || previous.initial_head !== head) throw new ProbeError("request-conflict")
        return { ...previous }
      }
      const owned = this.db.prepare(
        "SELECT id FROM runs WHERE project=? AND task=? AND state NOT IN ('done','stopped')",
      ).get(project, task)
      if (owned) throw new ProbeError("task-owned")
      const id = randomUUID()
      this.tracker.prepare("INSERT OR REPLACE INTO heads VALUES(?,?,?)").run(project, task, head)
      this.db.prepare(`INSERT INTO runs
        (id,project,task,request,initial_head,head,state) VALUES(?,?,?,?,?,?,'queued')`)
        .run(id, project, task, request, head, head)
      this.event(this.get(project, id), "queued")
      this.schedule()
      return this.get(project, id)
    })
  }

  finish(project, id) {
    return this.tx(() => {
      const run = this.get(project, id)
      if (run.state !== "running") throw new ProbeError("not-running")
      const result = this.update(run, "approval", randomUUID())
      this.schedule()
      return result
    })
  }

  head(project, id, head) {
    return this.tx(() => {
      const run = this.get(project, id)
      if (!["running", "queued", "approval"].includes(run.state)) throw new ProbeError("not-editable")
      this.tracker.prepare("UPDATE heads SET head=? WHERE project=? AND task=?").run(head, project, run.task)
      this.db.prepare("UPDATE runs SET head=? WHERE id=?").run(head, id)
      return this.update(run, run.state, run.state === "approval" ? randomUUID() : null)
    })
  }

  stop(project, id) {
    return this.tx(() => {
      const run = this.get(project, id)
      if (["writing", "reconcile", "done"].includes(run.state)) throw new ProbeError("cannot-stop")
      const result = this.update(run, "stopped", null)
      this.schedule()
      return result
    })
  }

  approve(project, id, approval, head) {
    this.tx(() => {
      const run = this.get(project, id)
      const observed = this.tracker.prepare("SELECT head FROM heads WHERE project=? AND task=?")
        .get(project, run.task)
      if (run.state !== "approval" || run.approval !== approval || run.head !== head || observed?.head !== head) {
        throw new ProbeError("stale-approval")
      }
      this.db.prepare("UPDATE runs SET operation=? WHERE id=?").run(randomUUID(), id)
      this.update(run, "writing", null)
    })
    this.fault("before-effect")
    return this.reconcile(this.get(project, id))
  }

  reconcile(run) {
    // Unknown is not absent: never retry a side effect after an ambiguous read.
    if (existsSync(path.join(this.root, "tracker-unavailable"))) {
      return this.tx(() => this.update(run, "reconcile"))
    }
    const receipt = this.tracker.prepare("SELECT head FROM writes WHERE operation=?").get(run.operation)
    const head = this.tracker.prepare("SELECT head FROM heads WHERE project=? AND task=?")
      .get(run.project, run.task)?.head
    if ((receipt && receipt.head !== run.head) || (!receipt && head !== run.head)) {
      return this.tx(() => this.update(run, "reconcile"))
    }
    if (!receipt) {
      this.tracker.prepare("INSERT INTO writes VALUES(?,?)").run(run.operation, run.head)
      this.fault("after-effect")
    }
    const result = this.tx(() => {
      this.db.prepare("UPDATE runs SET receipt=? WHERE id=?").run(run.operation, run.id)
      return this.update(run, "done")
    })
    this.fault("after-receipt")
    return result
  }

  recover() {
    for (const run of this.db.prepare("SELECT * FROM runs WHERE state IN ('writing','reconcile')").all()) {
      this.reconcile(run)
    }
    this.tx(() => {
      for (const run of this.db.prepare("SELECT * FROM runs WHERE state='running'").all()) {
        this.update(run, "interrupted")
      }
      for (const run of this.db.prepare("SELECT * FROM runs WHERE state='approval'").all()) {
        const head = this.tracker.prepare("SELECT head FROM heads WHERE project=? AND task=?")
          .get(run.project, run.task)?.head
        if (head !== run.head) this.update(run, "stale", null)
        else this.event(run, "approval-restored")
      }
      this.schedule()
    })
  }

  cursor() {
    return this.db.prepare("SELECT coalesce(max(sequence),0) AS n FROM events").get().n
  }

  snapshot(project) {
    // No await: a single owner reads state and high-water cursor together.
    return {
      cursor: this.cursor(),
      runs: this.db.prepare("SELECT * FROM runs WHERE project=? ORDER BY rowid").all(project),
    }
  }

  replay(project, cursor) {
    const bounds = this.db.prepare("SELECT coalesce(min(sequence),1) AS lo,coalesce(max(sequence),0) AS hi FROM events").get()
    if (!Number.isSafeInteger(cursor) || cursor < bounds.lo - 1 || cursor > bounds.hi) {
      throw new ProbeError("resync")
    }
    return this.db.prepare("SELECT * FROM events WHERE project=? AND sequence>? ORDER BY sequence").all(project, cursor)
      .map((event) => ({ sequence: event.sequence, type: event.type, run: JSON.parse(event.payload) }))
  }

  busy() {
    return this.db.prepare("SELECT count(*) AS n FROM runs WHERE state NOT IN ('done','stopped')").get().n > 0
  }

  close() {
    this.tracker.close()
    this.db.close()
  }
}
