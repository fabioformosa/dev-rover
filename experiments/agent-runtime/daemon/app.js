const project = new URLSearchParams(location.search).get("project")
const savedCursor = `daemon-spike:${project}:cursor`
const status = document.querySelector("#status")
const runs = document.querySelector("#runs")
const events = document.querySelector("#events")
let cursor = sessionStorage.getItem(savedCursor)
let stream
let renderedCursor = -1
let generation = 0

function report(error) { status.textContent = `Disconnected: ${error.message}. Use a fresh CLI ui link if the session expired.` }
function save(value) { cursor = value; sessionStorage.setItem(savedCursor, String(value)) }

async function api(route, body) {
  const response = await fetch(route, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error)
  return value
}

async function snapshot() {
  const value = await api(`/snapshot?project=${encodeURIComponent(project)}`)
  if (value.cursor < renderedCursor) return value
  renderedCursor = value.cursor
  runs.replaceChildren()
  for (const run of value.runs) {
    const row = document.createElement("li")
    row.textContent = `${run.task} · ${run.state} · head ${run.head}`
    if (run.state === "approval") {
      const approve = document.createElement("button")
      approve.textContent = `Approve ${run.task}`
      approve.onclick = async () => {
        approve.disabled = true
        try {
          await api("/approve", { project, id: run.id, head: run.head, approval: run.approval })
          await snapshot()
        } catch (error) { report(error); approve.disabled = false }
      }
      row.append(approve)
    }
    runs.append(row)
  }
  if (!value.runs.length) {
    const empty = document.createElement("li")
    empty.textContent = "No runs in this project."
    runs.append(empty)
  }
  return value
}

async function connect(reset = false) {
  const attempt = ++generation
  stream?.close()
  const value = await snapshot()
  if (attempt !== generation) return
  if (reset || cursor === null) save(value.cursor)
  const connected = new EventSource(`/events?project=${encodeURIComponent(project)}&cursor=${cursor}`)
  stream = connected
  connected.onopen = () => { status.textContent = `Connected · ${project} · cursor ${cursor}` }
  connected.addEventListener("fact", (message) => {
    if (attempt !== generation) return
    const event = JSON.parse(message.data)
    if (event.sequence <= Number(cursor)) return
    save(event.sequence)
    const row = document.createElement("li")
    row.textContent = `${event.sequence}: ${event.type} · ${event.run.task}`
    events.append(row)
    if (events.childElementCount > 64) events.firstElementChild.remove()
    snapshot().catch(report)
  })
  connected.addEventListener("resync", () => { if (attempt === generation) connect(true).catch(report) })
  connected.onerror = async () => {
    const refused = connected.readyState === EventSource.CLOSED
    connected.close()
    if (attempt !== generation) return
    // A refused request is a retained-history gap (HTTP 409): a fresh snapshot is
    // authoritative. A dropped stream resumes from the saved cursor instead.
    // Authentication failures fail snapshot() and require a new CLI link.
    try { await connect(refused) } catch (error) { report(error) }
  }
}

document.querySelector("#detach").onclick = () => {
  generation++
  stream?.close()
  status.textContent = `Detached · ${project} · cursor ${cursor}`
}
document.querySelector("#reconnect").onclick = () => { connect().catch(report) }

async function bootstrap() {
  const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket")
  history.replaceState(null, "", location.pathname + location.search)
  if (ticket) await api("/exchange", { ticket })
  await connect()
}
bootstrap().catch(report)
