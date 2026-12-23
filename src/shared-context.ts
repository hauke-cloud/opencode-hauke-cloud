// Context windows that several llama-server slots share.
//
// "llama-server --parallel N --kv-unified" runs N slots over one context
// window: each request may use all of it, but the requests being decoded at the
// same time have to fit into it together. opencode knows one static window per
// model and compacts every session against it on its own, so two sessions
// running side by side fill the pool long before either reaches that limit.
//
// This module follows the sessions that are working on a model at the same time
// and, once the largest of them together come within the buffer of the window,
// asks opencode to compact the largest one. A session counts from the first
// request of a turn until the turn ends, tool calls in between included: its
// slot is idle while a tool runs, but the next request brings the whole context
// back. A session that finished its turn does not count, even while its
// subagents are still running: llama-server saves an idle slot to its RAM cache
// and clears it when another request needs the room. A session alone in the
// window is left to opencode's own compaction.

import { hostname } from "node:os"
import type { Plugin } from "@opencode/plugin"
import { matchOverrides, type ModelOverride, type SharedContextOptions } from "./models.js"
import { createTrackerClient, type TrackerOptions } from "./tracker.js"

// After a failed compaction the session is left alone this long, so one that
// cannot be compacted (nothing older to replace) isn't asked again every step.
const RETRY_AFTER_MS = 5 * 60_000
// A requested compaction that never reported back stops holding off new ones.
const REQUEST_EXPIRY_MS = 10 * 60_000

/** The shared-window settings of a model: the most specific override that sets them. */
export function sharedContextOf(
  overrides: Record<string, ModelOverride>,
  modelID: string,
): SharedContextOptions | undefined {
  const shared = matchOverrides(overrides, modelID).findLast((override) => override.sharedContext)?.sharedContext
  return shared && Number.isInteger(shared.slots) && shared.slots > 1 ? shared : undefined
}

/** Tokens the sessions working at the same time may hold together before one of them is compacted. */
export function compactionThreshold(window: number, buffer?: number | string): number {
  let room: number | undefined
  if (typeof buffer === "number") room = buffer
  else if (typeof buffer === "string") {
    const share = /^(\d+(?:\.\d+)?)%$/.exec(buffer.trim())
    if (share) room = Math.round((window * Number(share[1])) / 100)
  }
  // As opencode does, a buffer that leaves nothing of the window is ignored.
  if (room === undefined || !(room >= 0) || room >= window) {
    room = Math.min(Math.max(Math.round(window * 0.15), 16_000), Math.floor(window / 2))
  }
  return window - room
}

interface Tokens {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

// The context a step leaves behind: its whole prompt, cached or not, plus what it generated.
function contextSize(tokens: Tokens): number {
  return (
    (tokens.input ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0) +
    (tokens.cache?.read ?? 0) +
    (tokens.cache?.write ?? 0)
  )
}

interface ModelRef {
  providerID: string
  id: string
}

interface Tracked {
  id: string
  model: ModelRef
  /** Context size after the session's last step; its next request is at least this large. */
  tokens: number
  /** The session is in a turn: a request is in flight, or its tools run and another follows. */
  running: boolean
  /** When a compaction was requested that hasn't finished yet. */
  requested?: number
  /** No new compaction request before this time. */
  retryAfter?: number
}

export interface SharedContextDeps {
  /** The model's shared-window settings, if it has any. */
  settings(model: ModelRef): SharedContextOptions | undefined
  /** The model's context window in tokens. */
  window(model: ModelRef): Promise<number | undefined>
  /** Asks opencode to compact a session at its next step boundary. */
  compact(sessionID: string): Promise<void>
  now?: () => number
  log?: (message: string) => void
}

export interface SessionEvent {
  type: string
  data?: unknown
}

/** Follows opencode's session events and requests compactions; handle() expects them one at a time, in order. */
export function createSharedContextTracker(deps: SharedContextDeps) {
  const sessions = new Map<string, Tracked>()
  const now = deps.now ?? Date.now

  async function evaluate(model: ModelRef) {
    const settings = deps.settings(model)
    if (!settings) return
    // More requests than slots queue in llama-server without holding cells, so
    // the worst case is the largest `slots` sessions being decoded together.
    const running = [...sessions.values()]
      .filter((s) => s.running && s.model.providerID === model.providerID && s.model.id === model.id)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, settings.slots)
    if (running.length < 2) return

    const window = await deps.window(model)
    if (!window) return
    const used = running.reduce((sum, s) => sum + s.tokens, 0)
    if (used < compactionThreshold(window, settings.buffer)) return

    const time = now()
    // One compaction at a time: the pending one is about to free its room.
    if (running.some((s) => s.requested !== undefined && time - s.requested < REQUEST_EXPIRY_MS)) return
    const victim = running.find((s) => s.tokens > 0 && time >= (s.retryAfter ?? 0))
    if (!victim) return

    victim.requested = time
    deps.log?.(
      `${running.length} concurrent sessions hold ${used} of ${model.id}'s ${window} shared context tokens; ` +
        `compacting the largest, ${victim.id} (${victim.tokens} tokens).`,
    )
    try {
      await deps.compact(victim.id)
    } catch (error) {
      victim.requested = undefined
      victim.retryAfter = now() + RETRY_AFTER_MS
      throw error
    }
  }

  return {
    async handle(event: SessionEvent) {
      const data = (event.data ?? {}) as { sessionID?: unknown; model?: ModelRef; tokens?: Tokens; finish?: string }
      const sessionID = data.sessionID
      if (typeof sessionID !== "string") return
      const tracked = sessions.get(sessionID)

      if (event.type === "session.step.started") {
        const model = data.model
        if (!model || !deps.settings(model)) {
          sessions.delete(sessionID)
          return
        }
        const session = tracked ?? { id: sessionID, model, tokens: 0, running: true }
        session.model = model
        session.running = true
        sessions.set(sessionID, session)
        await evaluate(model)
        return
      }
      if (!tracked) return

      switch (event.type) {
        case "session.step.ended":
          if (data.tokens) tracked.tokens = contextSize(data.tokens)
          // Calling tools means another request follows, and this is the step
          // boundary a compaction would run at.
          if (data.finish === "tool-calls") await evaluate(tracked.model)
          else tracked.running = false
          break
        case "session.step.failed":
          // Retried or given up on: the end of the turn tells.
          if (data.tokens) tracked.tokens = contextSize(data.tokens)
          break
        case "session.compaction.ended":
          tracked.requested = undefined
          // What is left isn't reported; the next step tells.
          tracked.tokens = 0
          break
        case "session.compaction.failed":
          tracked.requested = undefined
          tracked.retryAfter = now() + RETRY_AFTER_MS
          break
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
        case "session.idle":
          // The turn is over, whatever became of its last step.
          tracked.running = false
          break
        case "session.deleted":
        case "session.archived":
          sessions.delete(sessionID)
          break
      }
    },
  }
}

const EVENT_TYPES = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.deleted",
  "session.archived",
  "model.updated",
  "provider.updated",
]

type Context = Parameters<Plugin.Plugin["setup"]>[0]

// How often the tracker client is given the time: often enough for the
// heartbeat the tracker asks for, which is a multiple of it.
const TICK_MS = 5_000

/**
 * Watches the provider's sessions and compacts them against the context
 * windows they share: as the session tracker asks, where there is one that
 * follows the model, and otherwise for models whose overrides set
 * "sharedContext", against what this opencode server sees of the window.
 * Ends with `signal`. The event stream covers every session of the opencode
 * server, so sessions in other directories count too.
 */
export function setupSharedContext(
  ctx: Context,
  providerID: string,
  overrides: Record<string, ModelOverride>,
  signal: AbortSignal,
  logPrefix: string,
  trackerOptions?: TrackerOptions | false,
) {
  // Plugins can request compactions since opencode 2.x; the types this package
  // builds against may predate it.
  const session = ctx.session as unknown as { compact?: (input: { sessionID: string }) => Promise<unknown> } | undefined
  if (typeof session?.compact !== "function") {
    // Worth a line where it was asked for; the tracker is on by default and
    // stays quiet.
    if (Object.values(overrides).some((override) => override.sharedContext)) {
      console.warn(`${logPrefix}: this opencode version has no session.compact for plugins; "sharedContext" is ignored.`)
    }
    return
  }
  const compact = async (sessionID: string) => {
    await session.compact!({ sessionID })
  }
  const log = (message: string) => console.warn(`${logPrefix}: ${message}`)

  const remote = trackerOptions
    ? createTrackerClient({
        baseURL: trackerOptions.baseURL,
        providerID,
        // resolve() refreshes the token through the plugin's own refresh()
        // when it is about to expire, as for every other use of it.
        token: async () => {
          const connection = await ctx.integration.connection.active(providerID)
          const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
          return credential?.type === "oauth" ? credential.access : undefined
        },
        compact,
        client: hostname(),
        log,
      })
    : undefined
  if (remote) {
    void remote.start()
    const timer = setInterval(() => remote.tick(), TICK_MS)
    // Reporting sessions is no reason to keep a process alive.
    timer.unref?.()
    signal.addEventListener("abort", () => clearInterval(timer), { once: true })
  }

  // Windows come from opencode rather than from the overrides, so a limit set
  // under the provider's "models" in opencode.json counts as well.
  let windows: Promise<Map<string, number>> | undefined
  async function loadWindows() {
    const result = new Map<string, number>()
    try {
      const listed = await ctx.model.list()
      for (const model of listed.data as { id: string; providerID: string; limit?: { context?: number; input?: number } }[]) {
        if (model.providerID !== providerID) continue
        // As opencode sees it: the input limit, capped at the context limit.
        const window = Math.min(model.limit?.input ?? Infinity, model.limit?.context ?? Infinity)
        if (Number.isFinite(window) && window > 0) result.set(model.id, window)
      }
    } catch (error) {
      windows = undefined
      console.warn(`${logPrefix}: could not read the model limits for "sharedContext":`, error)
    }
    return result
  }

  // What this server sees of a window on its own. A model the tracker follows
  // is left to the tracker, which sees the sessions of every instance; while
  // it cannot be reached, this is what remains.
  const tracker = createSharedContextTracker({
    settings: (model) =>
      model.providerID === providerID && !remote?.inCharge(model.id) ? sharedContextOf(overrides, model.id) : undefined,
    window: async (model) => (await (windows ??= loadWindows())).get(model.id),
    compact,
    log,
  })

  // `types` keeps the text deltas of every session from being sent here;
  // opencode versions without the filter ignore it.
  const events = ctx.event as unknown as {
    subscribe(options: { signal: AbortSignal; types: string[] }): AsyncIterable<SessionEvent>
  }
  void (async () => {
    try {
      for await (const event of events.subscribe({ signal, types: EVENT_TYPES })) {
        if (event.type === "model.updated" || event.type === "provider.updated") {
          windows = undefined
          continue
        }
        try {
          // Queues its requests and returns: a slow tracker holds nothing up.
          remote?.handle(event)
          await tracker.handle(event)
        } catch (error) {
          console.warn(`${logPrefix}: shared context handling of ${event.type} failed:`, error)
        }
      }
    } catch (error) {
      if (!signal.aborted) console.warn(`${logPrefix}: lost the event stream for "sharedContext":`, error)
    }
  })()
}
