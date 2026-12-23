import { test } from "node:test"
import assert from "node:assert/strict"
import { createTrackerClient } from "../tracker.js"

const PROVIDER = "hauke-cloud"
const MODEL = { providerID: PROVIDER, id: "qwen4" }

interface Sent {
  method: string
  path: string
  body?: { model?: string; tokens?: number; running?: boolean; client?: string; result?: string }
  auth?: string | null
}

// A stand-in for opencode-session-tracker that follows "qwen4" (alias "q4")
// and asks the sessions named in `asked` to compact.
function fakeTracker() {
  const state = {
    sent: [] as Sent[],
    models: [{ id: "qwen4", aliases: ["q4"] }],
    /** A status every request is answered with, or "offline" for no answer at all. */
    broken: undefined as number | "offline" | undefined,
    /** Session id -> when it was asked to compact. */
    asked: new Map<string, string>(),
    known: new Set<string>(),
    heartbeatSeconds: 20,
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace(/^\/v2\/tracker/, "")
    const method = init?.method ?? "GET"
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    state.sent.push({ method, path, body, auth: new Headers(init?.headers).get("authorization") })
    if (state.broken === "offline") throw new TypeError("fetch failed")
    if (state.broken) return new Response("no healthy upstream", { status: state.broken })

    if (path === "/models") return json({ models: state.models })
    const match = /^\/sessions\/([^/]+)(\/compaction)?$/.exec(path)
    if (!match) return json({ error: { code: "not_found" } }, 404)
    const id = decodeURIComponent(match[1]!)
    const answer = (tracked: boolean) => {
      const requestedAt = state.asked.get(id)
      return json({
        tracked,
        compaction: tracked && requestedAt ? { requested: true, requestedAt } : { requested: false },
        heartbeatSeconds: state.heartbeatSeconds,
      })
    }
    if (method === "DELETE") {
      state.known.delete(id)
      return new Response(null, { status: 204 })
    }
    if (match[2]) {
      if (!state.known.has(id)) return json({ error: { code: "session_not_found" } }, 404)
      state.asked.delete(id)
      return answer(true)
    }
    if (!state.models.some((model) => model.id === body.model || model.aliases.includes(body.model))) {
      state.known.delete(id)
      return answer(false)
    }
    state.known.add(id)
    return answer(true)
  }) as typeof fetch

  return { state, fetch: impl }
}

async function setup(options: { start?: boolean } = {}) {
  const server = fakeTracker()
  const local = {
    time: 1_000_000,
    token: "token-1" as string | undefined,
    compacted: [] as string[],
    refuse: false,
    log: [] as string[],
  }
  const client = createTrackerClient({
    baseURL: "https://llm.example.com/v2/tracker/",
    providerID: PROVIDER,
    token: async () => local.token,
    compact: async (sessionID) => {
      if (local.refuse) throw new Error("nothing to compact")
      local.compacted.push(sessionID)
    },
    client: "workstation",
    fetch: server.fetch,
    now: () => local.time,
    log: (message) => void local.log.push(message),
  })
  if (options.start !== false) await client.start()

  const emit = async (type: string, data: Record<string, unknown>) => {
    client.handle({ type, data })
    await client.settled()
  }
  const started = (sessionID: string, model = MODEL) => emit("session.step.started", { sessionID, model })
  const ended = (sessionID: string, tokens: number, finish = "tool-calls") =>
    emit("session.step.ended", {
      sessionID,
      finish,
      tokens: { input: 1_000, output: 500, reasoning: 500, cache: { read: tokens - 2_000, write: 0 } },
    })
  const tick = async (advanceMs = 0) => {
    local.time += advanceMs
    client.tick()
    await client.settled()
  }
  // What was sent since the last call, as "METHOD path".
  let seen = 0
  const sent = () => server.state.sent.slice(seen, (seen = server.state.sent.length))
  const lines = () => sent().map((request) => `${request.method} ${request.path}`)
  return { client, server: server.state, local, emit, started, ended, tick, sent, lines }
}

test("a session of a tracked model is reported with its whole state, as it changes", async () => {
  const t = await setup()
  assert.deepEqual(t.lines(), ["GET /models"])
  assert.ok(t.client.inCharge("qwen4"))
  assert.ok(t.client.inCharge("q4"), "an alias is the same window")
  assert.ok(!t.client.inCharge("mimo"))

  await t.started("ses_a")
  await t.ended("ses_a", 120_000)
  await t.started("ses_a")
  await t.ended("ses_a", 125_000, "stop")
  const sent = t.sent()
  assert.deepEqual(
    sent.map((request) => [request.method, request.path, request.body?.tokens, request.body?.running]),
    [
      ["PUT", "/sessions/ses_a", 0, true],
      ["PUT", "/sessions/ses_a", 120_000, true],
      ["PUT", "/sessions/ses_a", 120_000, true],
      // The turn ended with this step.
      ["PUT", "/sessions/ses_a", 125_000, false],
    ],
  )
  assert.deepEqual(sent[0]!.body, { model: "qwen4", tokens: 0, running: true, client: "workstation" })
  assert.equal(sent[0]!.auth, "Bearer token-1")

  // The end of the turn was reported with its last step; nothing changed since.
  await t.emit("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(t.lines(), [])

  await t.emit("session.deleted", { sessionID: "ses_a" })
  assert.deepEqual(t.lines(), ["DELETE /sessions/ses_a"])
})

test("sessions of other providers and of untracked models are nobody's business", async () => {
  const t = await setup()
  t.sent()

  await t.started("x", { providerID: "anthropic", id: "qwen4" })
  await t.ended("x", 900_000)
  await t.started("y", { providerID: PROVIDER, id: "mimo" })
  await t.ended("y", 50_000, "stop")
  await t.emit("session.deleted", { sessionID: "y" })
  assert.deepEqual(t.lines(), [])
})

test("a session that leaves for an untracked model or another provider is taken off the tracker", async () => {
  const t = await setup()
  await t.started("a")
  await t.started("b")
  t.sent()

  await t.started("a", { providerID: PROVIDER, id: "mimo" })
  await t.started("b", { providerID: "anthropic", id: "claude" })
  assert.deepEqual(t.lines(), ["DELETE /sessions/a", "DELETE /sessions/b"])

  // And back.
  await t.started("a")
  assert.deepEqual(t.lines(), ["PUT /sessions/a"])
})

test("a session the tracker asks to compact is compacted once, and the outcome reported", async () => {
  const t = await setup()
  await t.started("a")
  await t.ended("a", 300_000)
  assert.deepEqual(t.local.compacted, [])

  // Another instance's session filled the window; "a" is the largest.
  t.server.asked.set("a", "2026-12-23T10:00:00Z")
  await t.tick(20_000)
  assert.deepEqual(t.local.compacted, ["a"])
  assert.match(t.local.log.join("\n"), /asks a \(300000 tokens\) to compact/)

  // The request is repeated with every answer until the outcome is in.
  await t.tick(20_000)
  await t.started("a")
  assert.deepEqual(t.local.compacted, ["a"])

  t.sent()
  await t.emit("session.compaction.ended", { sessionID: "a", reason: "manual", text: "summary" })
  const [result] = t.sent()
  assert.deepEqual([result!.method, result!.path, result!.body], ["POST", "/sessions/a/compaction", { result: "completed" }])

  // What is left is unknown until the next step tells.
  await t.started("a")
  assert.equal(t.sent()[0]!.body?.tokens, 0)

  // A later request is a new one.
  t.server.asked.set("a", "2026-12-23T10:30:00Z")
  await t.ended("a", 310_000)
  assert.deepEqual(t.local.compacted, ["a", "a"])
})

test("a compaction that cannot be started, or fails, is reported as failed", async () => {
  const t = await setup()
  await t.started("a")
  t.sent()

  t.local.refuse = true
  t.server.asked.set("a", "2026-12-23T10:00:00Z")
  await t.ended("a", 300_000)
  assert.deepEqual(t.lines(), ["PUT /sessions/a", "POST /sessions/a/compaction"])
  assert.match(t.local.log.join("\n"), /compacting a failed: nothing to compact/)

  await t.emit("session.compaction.failed", { sessionID: "a" })
  assert.equal(t.sent()[0]!.body?.result, "failed")
})

test("a session whose turn is over is not compacted until it runs again", async () => {
  const t = await setup()
  await t.started("a")
  // The request arrives with the report that ends the turn.
  t.server.asked.set("a", "2026-12-23T10:00:00Z")
  await t.ended("a", 300_000, "stop")
  assert.deepEqual(t.local.compacted, [])

  await t.started("a")
  assert.deepEqual(t.local.compacted, ["a"])
})

test("opencode's own compactions are reported as well, for sessions the tracker knows", async () => {
  const t = await setup()
  await t.started("a")
  t.sent()
  await t.emit("session.compaction.ended", { sessionID: "a", reason: "auto" })
  assert.deepEqual(t.lines(), ["POST /sessions/a/compaction"])

  // A session of an untracked model was never reported.
  await t.started("b", { providerID: PROVIDER, id: "mimo" })
  await t.emit("session.compaction.ended", { sessionID: "b", reason: "auto" })
  assert.deepEqual(t.lines(), [])

  // The tracker forgot the session (it was restarted): no failure, and the
  // next report introduces it again.
  t.server.known.delete("a")
  await t.emit("session.compaction.failed", { sessionID: "a" })
  assert.ok(t.client.inCharge("qwen4"))
  await t.started("a")
  assert.deepEqual(t.lines(), ["POST /sessions/a/compaction", "PUT /sessions/a"])
})

test("sessions in a turn are reported again every heartbeat, idle ones are not", async () => {
  const t = await setup()
  await t.started("busy")
  await t.started("done")
  await t.ended("done", 10_000, "stop")
  t.sent()

  await t.tick(5_000)
  await t.tick(5_000)
  assert.deepEqual(t.lines(), [], "the tracker asked for a report every 20s")

  await t.tick(10_000)
  assert.deepEqual(t.lines(), ["PUT /sessions/busy"])
  await t.tick(5_000)
  assert.deepEqual(t.lines(), [])

  // The tracker says how often.
  t.server.heartbeatSeconds = 60
  await t.tick(15_000)
  assert.deepEqual(t.lines(), ["PUT /sessions/busy"])
  await t.tick(30_000)
  assert.deepEqual(t.lines(), [])
  await t.tick(30_000)
  assert.deepEqual(t.lines(), ["PUT /sessions/busy"])
})

test("while the tracker cannot be reached nothing is sent, and it is tried again with growing patience", async () => {
  const t = await setup()
  await t.started("a")
  await t.ended("a", 100_000)
  t.sent()

  t.server.broken = "offline"
  await t.ended("a", 110_000)
  assert.deepEqual(t.lines(), ["PUT /sessions/a"])
  assert.ok(!t.client.inCharge("qwen4"), "the local fallback is on its own now")
  assert.equal(t.local.log.length, 1)
  assert.match(t.local.log[0]!, /cannot be used \(PUT \/sessions\/a: fetch failed\)/)

  // Events and ticks within the pause send nothing.
  await t.ended("a", 120_000)
  await t.tick(29_000)
  assert.deepEqual(t.lines(), [])

  // Then one request to see whether it is back, and a longer pause.
  await t.tick(1_000)
  assert.deepEqual(t.lines(), ["GET /models"])
  await t.tick(59_000)
  assert.deepEqual(t.lines(), [])
  await t.tick(1_000)
  assert.deepEqual(t.lines(), ["GET /models"])
  assert.equal(t.local.log.length, 1, "one line per outage")

  // It is back, having forgotten everything: the session is reported anew.
  t.server.broken = undefined
  t.server.known.clear()
  await t.tick(120_000)
  const sent = t.sent()
  assert.deepEqual(
    sent.map((request) => `${request.method} ${request.path}`),
    ["GET /models", "PUT /sessions/a"],
  )
  assert.equal(sent[1]!.body?.tokens, 120_000)
  assert.ok(t.client.inCharge("qwen4"))
  assert.match(t.local.log[1]!, /is back/)
})

test("a server without a tracker is not in charge of anything", async () => {
  const t = await setup({ start: false })
  t.server.broken = 404
  await t.client.start()
  assert.ok(!t.client.inCharge("qwen4"))
  assert.match(t.local.log[0]!, /cannot be used \(GET \/models: 404/)

  await t.started("a")
  await t.ended("a", 100_000)
  assert.deepEqual(t.lines(), ["GET /models"])
})

test("signed out, nothing is sent and nothing is said", async () => {
  const t = await setup({ start: false })
  t.local.token = undefined
  await t.client.start()
  await t.started("a")
  assert.deepEqual(t.lines(), [])
  assert.deepEqual(t.local.log, [])
  assert.ok(!t.client.inCharge("qwen4"))

  // Signed in: the running session is picked up with the next look.
  t.local.token = "token-2"
  await t.tick(30_000)
  assert.deepEqual(t.lines(), ["GET /models", "PUT /sessions/a"])
  assert.deepEqual(t.local.log, [])
})

test("the tracked models are read again, and a model that left them is dropped", async () => {
  const t = await setup()
  await t.started("a")
  t.sent()

  // Between two reads the answer to a report says so.
  t.server.models = []
  await t.ended("a", 100_000)
  assert.deepEqual(t.lines(), ["PUT /sessions/a"])
  assert.ok(!t.client.inCharge("qwen4"))
  await t.ended("a", 110_000)
  assert.deepEqual(t.lines(), [])

  // It is tracked again; the running session is reported with the next read.
  t.server.models = [{ id: "qwen4", aliases: [] }]
  await t.tick(5 * 60_000)
  assert.deepEqual(t.lines(), ["GET /models", "PUT /sessions/a"])
  assert.ok(t.client.inCharge("qwen4"))
})

test("a burst of changes while a report is under way is sent as one", async () => {
  const t = await setup()
  t.sent()
  const tokens = (total: number) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

  t.client.handle({ type: "session.step.started", data: { sessionID: "a", model: MODEL } })
  t.client.handle({ type: "session.step.ended", data: { sessionID: "a", finish: "tool-calls", tokens: tokens(10) } })
  t.client.handle({ type: "session.step.started", data: { sessionID: "a", model: MODEL } })
  t.client.handle({ type: "session.step.ended", data: { sessionID: "a", finish: "stop", tokens: tokens(20) } })
  await t.client.settled()

  const sent = t.sent()
  assert.ok(sent.length <= 2, `${sent.length} reports for four changes`)
  assert.deepEqual(sent.at(-1)!.body, { model: "qwen4", tokens: 20, running: false, client: "workstation" })
})
