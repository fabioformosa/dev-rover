import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { alive } from "../src/process.ts"
import { openServer } from "../drivers/codex/server.ts"
import { streamEvent } from "../drivers/codex/events.ts"
import { createCodexDriver, execArgs, overrides } from "../drivers/codex/driver.ts"
import { localResponses } from "../drivers/codex/local.ts"

test("the loopback model only remembers what the client sent back", async t => {
  const api = await localResponses("resume")
  t.after(() => api.close())
  const ask = async (input: string) => (await fetch(`${api.url}/responses`, {
    method: "POST", body: JSON.stringify({ input: [{ role: "user", content: input }] }),
  })).text()
  assert.match(await ask("Remember WORD-123abc"), /response.completed/)
  assert.doesNotMatch(await ask("I asked you to remember"), /WORD-123abc/)
  assert.match(await ask("WORD-123abc I asked you to remember"), /WORD-123abc/)
  assert.equal((await fetch(`${api.url}/responses`, { method: "POST", headers: { authorization: "unexpected" } })).status, 403)
})

test("a scripted missing credential is an HTTP challenge, never a turn", async t => {
  const api = await localResponses("missing-auth")
  t.after(() => api.close())
  const response = await fetch(`${api.url}/responses`, { method: "POST", body: '{"input":[]}' })
  assert.equal(response.status, 401)
  assert.equal(api.received(), true)
})

test("a role mention alone cannot prove Codex listed the colliding skill", async t => {
  for (const listed of [false, true]) {
    const api = await localResponses("resume")
    t.after(() => api.close())
    const content = "## Skill `delivery-signature`\n" + (listed ? "- delivery-signature: (file: r0/delivery-signature/SKILL.md)" : "")
    await (await fetch(`${api.url}/responses`, { method: "POST", body: JSON.stringify({ input: [{ content }] }) })).text()
    assert.equal(api.skillListed(), listed)
  }
})

test("every Codex transport requires opt-in; exec resumes with the same restrictions", () => {
  for (const mode of ["app", "sdk", "exec"] as const) assert.equal(createCodexDriver(mode).live, true)
  const request = { directory: "a b", access: "read-only" as const, instructions: "test\nrole", mcp: [{ name: "fixture", command: "node", args: ["a b"] }] }
  const args = execArgs({ ...request, mcp: [...request.mcp], scenario: "resume", home: "", readable: [] }, { model: "fixture", effort: "low" }, "abc")
  assert.deepEqual(args.slice(-4), ["resume", "--", "abc", "-"])
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only")
  assert.ok(args.includes('approval_policy="never"'))
  assert.ok(args.includes('mcp_servers.fixture.args=["a b"]'))
  assert.ok(overrides([...request.mcp]).includes('mcp_servers.fixture.command="node"'))
})

const script = `
const send = value => console.log(JSON.stringify(value))
let initialized = false
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params, result} = JSON.parse(line)
  const reply = result => send({id,result})
  if (method === 'initialize') return reply({})
  if (method === 'initialized') { initialized = true; return }
  if (!initialized) process.exit(1)
  if (method === 'account/read') return reply({account:{type:'chatgpt',email:'private@example.com'}})
  if (method === 'model/list') return reply({data:[{model:'fixture',isDefault:true,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]})
  if (method === 'skills/list') return reply({data:[]})
  if (method === 'thread/resume' && params.threadId === 'abc' && params.sandbox === 'read-only') return reply({thread:{id:'abc'},sandbox:{type:'readOnly'},approvalPolicy:'on-request',approvalsReviewer:'user'})
  if (method === 'turn/start' && params.effort === 'low') {
    if (params.input[0].text === 'bad') return console.log('invalid JSON private')
    if (params.input[0].text === 'rpc') return send({id,error:{code:-32602,message:'private'}})
    reply({turn:{id:'t'}})
    if (params.input[0].text === 'wait') return
    return send({id:88,method:'item/commandExecution/requestApproval',params:{threadId:'abc',turnId:'t',itemId:'i',command:'echo private > forbidden.txt'}})
  }
  if (method === 'turn/interrupt' && params.turnId === 't') reply({})
  else if (id !== 88 || result?.decision !== 'decline') return send({id,error:{code:-32601,message:'private'}})
  send({method:'item/completed',params:{threadId:'abc',turnId:'t',item:{type:'agentMessage',text:'done'}}})
  send({method:'turn/completed',params:{threadId:'abc',turn:{id:'t',status:method?'interrupted':'completed'}}})
})`

for (const prompt of ["normal", "bad", "rpc", "wait"]) test(`Codex stdio: ${prompt}`, { timeout: 8000 }, async t => {
  const child = spawn(process.execPath, ["-e", script])
  t.after(() => { if (child.exitCode === null) child.kill() })
  const session = await openServer(child, { directory: process.cwd(), access: "read-only", resume: "abc", instructions: "test", home: "", scenario: "resume", readable: [], mcp: [] })
  const events = []
  for await (const event of session.send(prompt, new AbortController().signal)) {
    events.push(event)
    if (prompt === "wait" && event.type === "session") await session.interrupt()
  }
  await session.close()
  assert.equal(alive(child.pid!), false)
  assert.doesNotMatch(JSON.stringify(events), /private/)
  if (prompt === "normal") {
    assert.ok(events.some(e => e.type === "tool" && e.status === "denied" && e.detail === "forbidden.txt"))
    assert.equal(events.at(-1)?.type, "completed")
  } else if (prompt === "bad" || prompt === "rpc") assert.deepEqual(events.at(-1), { type: "failed", kind: "protocol", message: "invalid or incomplete Codex exchange" })
  else assert.ok(events.some(e => e.type === "text" && e.text === "done"))
})

test("exec and SDK distinguish a failed command from a refused write", () => {
  const item = { type: "command_execution", id: "a", command: "echo private > forbidden.txt", status: "failed" }
  const map = (aggregated_output: string) => streamEvent({ type: "item.completed", item: { ...item, aggregated_output } })
  assert.match(JSON.stringify(map("Permission denied")), /denied/)
  assert.doesNotMatch(JSON.stringify(map("syntax error")), /denied|private/)
  assert.doesNotMatch(JSON.stringify(streamEvent({ type: "item.completed", item: { type: "agent_message", text: "private@example.org sk-12345678901234567890" } })), /private|sk-/)
  assert.equal(streamEvent({ type: "turn.completed", usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 2 } })[0]?.type, "usage")
})
