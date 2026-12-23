import { test } from "node:test"
import assert from "node:assert/strict"
import {
  compactionThreshold,
  createSharedContextTracker,
  setupSharedContext,
  sharedContextOf,
} from "../shared-context.js"

const WINDOW = 393_216
const MODEL = { providerID: "llama-swap", id: "qwen4" }

// A tracker over a two-slot qwen4 whose window compacts at 85%, i.e. 334,234 tokens.
function tracker(slots = 2) {
  const state = { compacted: [] as string[], time: 0, fail: false }
  const instance = createSharedContextTracker({
    settings: (model) => (model.providerID === MODEL.providerID && model.id === MODEL.id ? { slots } : undefined),
    window: async () => WINDOW,
    compact: async (sessionID) => {
      if (state.fail) throw new Error("compaction refused")
      state.compacted.push(sessionID)
    },
    now: () => state.time,
  })
  const started = (sessionID: string, model = MODEL) =>
    instance.handle({ type: "session.step.started", data: { sessionID, model } })
  // A step whose prompt and output add up to `tokens`, most of the prompt cached.
  const ended = (sessionID: string, tokens: number, finish = "tool-calls") =>
    instance.handle({
      type: "session.step.ended",
      data: { sessionID, finish, tokens: { input: 1_000, output: 500, reasoning: 500, cache: { read: tokens - 2_000, write: 0 } } },
    })
  const step = async (sessionID: string, tokens: number, finish?: string) => {
    await started(sessionID)
    await ended(sessionID, tokens, finish)
  }
  // The turn is over: the session answered, or went idle waiting for its subagents.
  const idle = (sessionID: string) => instance.handle({ type: "session.execution.succeeded", data: { sessionID } })
  return { state, handle: instance.handle, started, ended, step, idle }
}

test("two sessions working side by side are compacted once they fill the window together", async () => {
  const { state, handle, step } = tracker()

  await step("a", 180_000)
  await step("b", 100_000)
  assert.deepEqual(state.compacted, [], "280k of 393k leaves more than the buffer free")

  await step("b", 160_000)
  assert.deepEqual(state.compacted, ["a"], "340k is past the threshold, and the larger session frees more")

  // While that compaction is pending, nothing else is asked for.
  await step("a", 185_000)
  await step("b", 170_000)
  assert.deepEqual(state.compacted, ["a"])

  await handle({ type: "session.compaction.started", data: { sessionID: "a", reason: "manual" } })
  await handle({ type: "session.compaction.ended", data: { sessionID: "a", reason: "manual", text: "summary" } })
  await step("a", 40_000)
  assert.deepEqual(state.compacted, ["a"], "40k + 170k fit again")

  await step("b", 300_000)
  assert.deepEqual(state.compacted, ["a", "b"])
})

test("a session counts while its turn lasts, a parent only while it works next to its subagent", async () => {
  const { state, step, idle } = tracker()

  // The parent starts a subagent and ends its turn to wait for it.
  await step("parent", 300_000)
  await idle("parent")
  await step("child", 60_000)
  await step("child", 200_000, "stop")
  await idle("child")
  await step("parent", 310_000)
  assert.deepEqual(state.compacted, [])

  // A session alone in the window, however full, is opencode's own business.
  await step("parent", 390_000)
  assert.deepEqual(state.compacted, [])

  // The parent keeps working while the subagent runs: they share the window.
  await step("child", 210_000)
  assert.deepEqual(state.compacted, ["parent"])
})

test("only as many sessions as there are slots count, the largest first", async () => {
  const { state, step } = tracker(2)
  for (const id of ["a", "b", "c", "d"]) await step(id, 120_000)
  assert.deepEqual(state.compacted, [], "four agents at 120k queue for two slots: 240k at a time")

  await step("c", 220_000)
  assert.deepEqual(state.compacted, ["c"], "220k + 120k")
})

test("a session whose compaction failed is skipped for a while in favour of the next largest", async () => {
  const { state, handle, started, step } = tracker()
  await step("a", 200_000)
  await step("b", 150_000)
  assert.deepEqual(state.compacted, ["a"])

  await handle({ type: "session.compaction.failed", data: { sessionID: "a", reason: "manual", error: {} } })
  await started("b")
  assert.deepEqual(state.compacted, ["a", "b"])
  await handle({ type: "session.compaction.ended", data: { sessionID: "b", reason: "manual", text: "summary" } })

  await step("b", 100_000)
  assert.deepEqual(state.compacted, ["a", "b"], "300k fit")

  state.time += 5 * 60_000
  await step("b", 150_000)
  assert.deepEqual(state.compacted, ["a", "b", "a"], "a is the largest again and may be asked again")
})

test("a compaction request opencode rejects is reported and the session held back like a failed one", async () => {
  const { state, started, ended, step } = tracker()
  await step("a", 200_000)
  await started("b")
  state.fail = true
  await assert.rejects(() => ended("b", 150_000), /compaction refused/)

  state.fail = false
  await started("b")
  assert.deepEqual(state.compacted, ["b"], "a was just refused, so the other one goes")
})

test("finished and interrupted turns, deleted sessions and other models stop counting", async () => {
  const { state, handle, started, step } = tracker()
  await step("a", 200_000)
  await step("b", 190_000, "stop")
  assert.deepEqual(state.compacted, [], "b's last step ends its turn; nothing follows that would need the room")

  await handle({ type: "session.execution.interrupted", data: { sessionID: "a" } })
  await started("b")
  assert.deepEqual(state.compacted, [])
  await handle({ type: "session.idle", data: { sessionID: "b" } })

  await started("a")
  await handle({ type: "session.deleted", data: { sessionID: "a" } })
  await started("b")
  assert.deepEqual(state.compacted, [])
  await handle({ type: "session.idle", data: { sessionID: "b" } })

  // Switched to a model without a shared window.
  await step("a", 200_000)
  await started("a", { providerID: "llama-swap", id: "other" })
  await started("b")
  assert.deepEqual(state.compacted, [])

  // And back: the two meet again.
  await step("a", 210_000)
  assert.deepEqual(state.compacted, ["a"])
})

test("compactionThreshold keeps opencode's default buffer unless one is set", () => {
  assert.equal(compactionThreshold(393_216), 334_234)
  assert.equal(compactionThreshold(65_536), 49_536, "at least 16k stay free")
  assert.equal(compactionThreshold(393_216, "25%"), 294_912)
  assert.equal(compactionThreshold(393_216, " 12.5% "), 344_064)
  assert.equal(compactionThreshold(393_216, 50_000), 343_216)
  assert.equal(compactionThreshold(393_216, 400_000), 334_234, "a buffer as large as the window is ignored")
  assert.equal(compactionThreshold(393_216, "lots"), 334_234)
  assert.equal(compactionThreshold(8_192), 4_096)
})

test("sharedContextOf takes the most specific override and needs more than one slot", () => {
  const overrides = {
    "qwen*": { sharedContext: { slots: 4 } },
    "qwen4": { limit: { context: 393_216 } },
    "qwen4-35b": { sharedContext: { slots: 2, buffer: "20%" } },
    "single": { sharedContext: { slots: 1 } },
  }
  assert.deepEqual(sharedContextOf(overrides, "qwen4"), { slots: 4 })
  assert.deepEqual(sharedContextOf(overrides, "qwen4-35b"), { slots: 2, buffer: "20%" })
  assert.equal(sharedContextOf(overrides, "single"), undefined)
  assert.equal(sharedContextOf(overrides, "gpt-oss"), undefined)
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

// The slice of opencode's plugin context the wiring uses: the model list, the
// event stream and session.compact.
function fakeContext({ compact = true } = {}) {
  const state = {
    compacted: [] as string[],
    listed: 0,
    context: WINDOW,
    subscribed: undefined as { types?: string[] } | undefined,
    events: [] as ((event: unknown) => void)[],
  }
  const ctx = {
    model: {
      list: async () => {
        state.listed++
        return {
          data: [
            // The window is the input limit where there is one.
            { id: "qwen4", providerID: "llama-swap", limit: { context: state.context, input: state.context - 32_768, output: 32_768 } },
            { id: "qwen4", providerID: "elsewhere", limit: { context: 1_000_000, output: 32_768 } },
          ],
        }
      },
    },
    integration: {
      connection: {
        active: async () => ({ id: "connection" }),
        resolve: async () => ({ type: "oauth", access: "token-1" }),
      },
    },
    session: compact
      ? {
          compact: async ({ sessionID }: { sessionID: string }) => {
            state.compacted.push(sessionID)
          },
        }
      : {},
    event: {
      subscribe: (options: { signal: AbortSignal; types?: string[] }) => {
        state.subscribed = options
        return {
          async *[Symbol.asyncIterator]() {
            while (!options.signal.aborted) {
              yield await new Promise((resolve) => state.events.push(resolve))
            }
          },
        }
      },
    },
  }
  const emit = async (event: unknown) => {
    state.events.splice(0).forEach((resolve) => resolve(event))
    await settle()
  }
  return { ctx, state, emit }
}

test("setupSharedContext follows the event stream and compacts through opencode", async () => {
  const { ctx, state, emit } = fakeContext()
  const controller = new AbortController()
  const warn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "))

  try {
    setupSharedContext(ctx as never, "llama-swap", { "qwen*": { sharedContext: { slots: 2 } } }, controller.signal, "test")
    await settle()
    assert.ok(state.subscribed?.types?.includes("session.step.ended"))
    assert.ok(!state.subscribed?.types?.includes("session.text.delta"))

    const tokens = (total: number) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
    const run = async (sessionID: string, total: number) => {
      await emit({ type: "session.step.started", data: { sessionID, model: MODEL } })
      await emit({ type: "session.step.ended", data: { sessionID, finish: "tool-calls", tokens: tokens(total) } })
    }

    // The same model id under another provider is none of this plugin's business.
    await emit({ type: "session.step.started", data: { sessionID: "x", model: { providerID: "elsewhere", id: "qwen4" } } })
    await emit({ type: "session.step.ended", data: { sessionID: "x", finish: "tool-calls", tokens: tokens(900_000) } })
    await emit({ type: "session.step.started", data: { sessionID: "x", model: { providerID: "elsewhere", id: "qwen4" } } })

    // 360,448 tokens of window compact at 306,381.
    await run("a", 160_000)
    await emit({ type: "session.step.started", data: { sessionID: "a", model: MODEL } })
    await run("b", 140_000)
    assert.deepEqual(state.compacted, [])
    assert.equal(state.listed, 1, "the limits are read once")

    await run("b", 150_000)
    assert.deepEqual(state.compacted, ["a"])
    assert.match(warnings.join("\n"), /test: 2 concurrent sessions hold 310000 of qwen4's 360448 shared context tokens/)

    // A changed limit is picked up.
    await emit({ type: "session.compaction.ended", data: { sessionID: "a", reason: "manual", text: "summary" } })
    state.context = 1_000_000
    await emit({ type: "model.updated", data: {} })
    await emit({ type: "session.step.started", data: { sessionID: "a", model: MODEL } })
    await emit({ type: "session.step.ended", data: { sessionID: "a", finish: "tool-calls", tokens: tokens(200_000) } })
    await emit({ type: "session.step.started", data: { sessionID: "a", model: MODEL } })
    await run("b", 200_000)
    assert.deepEqual(state.compacted, ["a"])
    assert.equal(state.listed, 2)
  } finally {
    console.warn = warn
    controller.abort()
    await emit({ type: "shutdown" })
  }
})

test("setupSharedContext stays out of the way when opencode offers plugins no session.compact", async () => {
  const { ctx, state } = fakeContext({ compact: false })
  const warn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "))
  try {
    setupSharedContext(ctx as never, "llama-swap", { qwen4: { sharedContext: { slots: 2 } } }, new AbortController().signal, "test")
    await settle()
  } finally {
    console.warn = warn
  }
  assert.equal(state.subscribed, undefined)
  assert.match(warnings.join("\n"), /"sharedContext" is ignored/)
})

test("a model the session tracker follows is left to the tracker, and comes back when the tracker is gone", async () => {
  const { ctx, state, emit } = fakeContext()
  const controller = new AbortController()
  const warn = console.warn
  console.warn = () => {}
  const original = globalThis.fetch

  // The tracker follows qwen4 and asks nobody to compact: for all this
  // instance knows, it sees a smaller session elsewhere that is not worth it.
  const tracker = { down: false, reports: 0 }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (tracker.down) throw new TypeError("fetch failed")
    const url = String(input)
    assert.ok(url.startsWith("https://llm.example.com/v2/tracker/"), url)
    if (url.endsWith("/models")) return Response.json({ models: [{ id: "qwen4", aliases: [] }] })
    if (init?.method === "PUT") tracker.reports++
    return Response.json({ tracked: true, compaction: { requested: false }, heartbeatSeconds: 20 })
  }) as typeof fetch

  try {
    setupSharedContext(
      ctx as never,
      "llama-swap",
      { qwen4: { sharedContext: { slots: 2 } } },
      controller.signal,
      "test",
      { baseURL: "https://llm.example.com/v2/tracker" },
    )
    await settle()

    const tokens = (total: number) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
    const run = async (sessionID: string, total: number) => {
      await emit({ type: "session.step.started", data: { sessionID, model: MODEL } })
      await emit({ type: "session.step.ended", data: { sessionID, finish: "tool-calls", tokens: tokens(total) } })
    }

    // Past the threshold of 306,381 together, which on its own this
    // instance would compact at.
    await run("a", 160_000)
    await run("b", 150_000)
    await run("b", 155_000)
    assert.ok(tracker.reports >= 4, `${tracker.reports} reports`)
    assert.deepEqual(state.compacted, [], "the tracker is in charge and did not ask")

    // The tracker goes away: the first report that fails hands the model
    // back, and the next steps are judged here.
    tracker.down = true
    await run("b", 156_000)
    await run("a", 160_000)
    await run("b", 157_000)
    assert.deepEqual(state.compacted, ["a"])
  } finally {
    globalThis.fetch = original
    console.warn = warn
    controller.abort()
    await emit({ type: "shutdown" })
  }
})
