// Client of opencode-session-tracker, the service where the opencode instances
// that use a model with a shared context window meet.
//
// shared-context.ts compacts the sessions of one opencode server against a
// window they share. Sessions of another machine, or of another user, it
// cannot see. The tracker can: every instance reports its sessions there, and
// the tracker answers a report with whether that session has to compact.
//
// This module does the reporting. It follows the same session events as
// shared-context.ts, sends the whole state of a session whenever it changes
// and again every heartbeat while the session is in a turn, and compacts a
// session when the tracker asks for it. Which models are tracked is the
// tracker's knowledge (it reads the server's model list), so nothing has to be
// configured here.
//
// The tracker is advice. While it cannot be reached nothing is reported, and
// inCharge() says so, which lets shared-context.ts take over with what it
// knows about this instance alone.

import type { SessionEvent } from "./shared-context.js"

// A tracker that failed is left alone this long before it is tried again,
// and twice as long after every further failure: one that is restarting is
// back within the first, and a server that has none is not asked for ever.
const RETRY_MS = 30_000
const MAX_RETRY_MS = 10 * 60_000
// How old the list of tracked models may get.
const MODELS_MAX_AGE_MS = 5 * 60_000
// Until the tracker says otherwise.
const DEFAULT_HEARTBEAT_MS = 20_000
// A session that has been idle this long is forgotten here, as the tracker
// forgets it; its next turn reports it anew.
const IDLE_MAX_AGE_MS = 30 * 60_000
const REQUEST_TIMEOUT_MS = 5_000

export interface TrackerOptions {
  /** Base URL of opencode-session-tracker's API, i.e. what its "/sessions" and "/models" hang off. */
  baseURL: string
}

export interface TrackerDeps {
  baseURL: string
  /** The provider whose sessions are reported. */
  providerID: string
  /** A current access token of the provider's signed-in account, if there is one. */
  token(): Promise<string | undefined>
  /** Asks opencode to compact a session at its next step boundary. */
  compact(sessionID: string): Promise<void>
  /** Names this instance in its reports. */
  client?: string
  fetch?: typeof fetch
  now?: () => number
  log?: (message: string) => void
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

interface Session {
  id: string
  model: string
  tokens: number
  running: boolean
  /** The tracker knows the session. */
  reported: boolean
  reportedAt: number
  changedAt: number
  /** The compaction request that has been acted on, by the time it was made. */
  handled?: string
  /** Requests for this session, one after the other. */
  queue: Promise<void>
  /** A report is queued and will send whatever the state is by then. */
  reportQueued: boolean
}

interface ReportAnswer {
  tracked?: boolean
  compaction?: { requested?: boolean; requestedAt?: string }
  heartbeatSeconds?: number
}

class TrackerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

// Nobody is signed in: there is nothing to report and nothing to warn about.
class SignedOut extends Error {}

/** Reports the provider's sessions to the tracker; handle() expects opencode's session events in order. */
export function createTrackerClient(deps: TrackerDeps) {
  const baseURL = deps.baseURL.replace(/\/+$/, "")
  const now = deps.now ?? Date.now
  const sessions = new Map<string, Session>()

  // Ids and aliases of the models the tracker follows.
  let tracked = new Set<string>()
  let modelsAt: number | undefined
  let refreshing: Promise<void> | undefined
  // Unreachable, or refusing us. Nothing is sent before `retryAt`.
  let down = false
  let failures = 0
  let retryAt = 0
  // The outage was logged, so its end is worth a line as well.
  let announced = false
  // Everything that is being sent or waiting to be.
  const inflight = new Set<Promise<void>>()
  let heartbeatMs = DEFAULT_HEARTBEAT_MS

  async function request<T>(method: string, route: string, body?: unknown): Promise<T | undefined> {
    const token = await deps.token()
    if (!token) throw new SignedOut()
    let response: Response
    try {
      response = await (deps.fetch ?? fetch)(`${baseURL}${route}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw new TrackerError(`${method} ${route}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200)
      throw new TrackerError(`${method} ${route}: ${response.status} ${detail}`.trim(), response.status)
    }
    if (response.status === 204) return undefined
    return (await response.json()) as T
  }

  function failed(error: unknown) {
    failures++
    retryAt = now() + Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS)
    if (down) return
    down = true
    if (error instanceof SignedOut) return
    announced = true
    deps.log?.(
      `the session tracker at ${baseURL} cannot be used (${error instanceof Error ? error.message : String(error)}); ` +
        `sessions of other opencode instances are not taken into account until it can.`,
    )
  }

  function succeeded() {
    failures = 0
    if (!down) return
    down = false
    if (announced) deps.log?.(`the session tracker at ${baseURL} is back.`)
    announced = false
  }

  // Reads which models the tracker follows. This is also how a tracker that
  // was down is tried again: it costs one request, whatever the answer.
  function refreshModels(): Promise<void> {
    refreshing ??= (async () => {
      try {
        const listed = await request<{ models?: { id?: unknown; aliases?: unknown }[] }>("GET", "/models")
        const names = new Set<string>()
        for (const model of listed?.models ?? []) {
          if (typeof model.id === "string") names.add(model.id)
          if (Array.isArray(model.aliases)) {
            for (const alias of model.aliases) if (typeof alias === "string") names.add(alias)
          }
        }
        tracked = names
        modelsAt = now()
        succeeded()
        // A session that started while this was unknown, and every session
        // the tracker lost sight of while it was away.
        for (const session of sessions.values()) sync(session)
      } catch (error) {
        failed(error)
      } finally {
        refreshing = undefined
      }
    })()
    return refreshing
  }

  function enqueue(session: Session, task: () => Promise<void>) {
    const queued = session.queue.then(task).catch((error) => {
      // A result for a session the tracker has forgotten is no failure of
      // the tracker; its next report introduces it again.
      if (error instanceof TrackerError && error.status === 404 && session.reported) {
        session.reported = false
        return
      }
      failed(error)
    })
    session.queue = queued
    inflight.add(queued)
    void queued.then(() => inflight.delete(queued))
  }

  // Brings the tracker's view of a session in line with ours.
  function sync(session: Session) {
    if (down) return
    if (!tracked.has(session.model)) {
      // It moved to a model that shares nothing.
      if (session.reported) forget(session)
      return
    }
    // A session the tracker never heard of and that is idle says nothing.
    if (!session.running && !session.reported) return
    if (session.reportQueued) return
    session.reportQueued = true
    enqueue(session, async () => {
      session.reportQueued = false
      if (down || !tracked.has(session.model)) return
      const sent = { model: session.model, tokens: session.tokens, running: session.running }
      const answer = await request<ReportAnswer>("PUT", `/sessions/${encodeURIComponent(session.id)}`, {
        ...sent,
        ...(deps.client ? { client: deps.client } : {}),
      })
      succeeded()
      if (!answer?.tracked) {
        // The model left the tracker's list since we read it.
        tracked.delete(sent.model)
        session.reported = false
        return
      }
      session.reported = true
      session.reportedAt = now()
      if (typeof answer.heartbeatSeconds === "number" && answer.heartbeatSeconds > 0) {
        heartbeatMs = Math.min(Math.max(answer.heartbeatSeconds * 1000, 5_000), 5 * 60_000)
      }
      await obey(session, answer)
    })
  }

  // Compacts a session the tracker asked to. The request is repeated in every
  // answer until its outcome is reported, so it is acted on once.
  async function obey(session: Session, answer: ReportAnswer) {
    if (!answer.compaction?.requested) {
      session.handled = undefined
      return
    }
    const request_ = answer.compaction.requestedAt ?? "requested"
    // An idle session is compacted when its next turn starts, if the request
    // still stands then: nothing is being decoded for it now.
    if (!session.running || session.handled === request_) return
    session.handled = request_
    deps.log?.(
      `the session tracker asks ${session.id} (${session.tokens} tokens) to compact: ` +
        `the sessions running on ${session.model} fill its shared context window.`,
    )
    try {
      await deps.compact(session.id)
    } catch (error) {
      deps.log?.(`compacting ${session.id} failed: ${error instanceof Error ? error.message : String(error)}`)
      await result(session, "failed")
    }
  }

  async function result(session: Session, outcome: "completed" | "failed") {
    await request("POST", `/sessions/${encodeURIComponent(session.id)}/compaction`, { result: outcome })
  }

  function forget(session: Session) {
    session.reported = false
    enqueue(session, async () => {
      if (down) return
      await request("DELETE", `/sessions/${encodeURIComponent(session.id)}`)
    })
  }

  return {
    /**
     * The tracker follows this model and can be reached, so compactions of
     * its sessions are the tracker's to ask for.
     */
    inCharge(modelID: string): boolean {
      return !down && tracked.has(modelID)
    },

    /** Reads the tracked models. Call once at start; handle() and tick() keep them current. */
    start(): Promise<void> {
      return refreshModels()
    },

    handle(event: SessionEvent) {
      const data = (event.data ?? {}) as {
        sessionID?: unknown
        model?: { providerID: string; id: string }
        tokens?: Tokens
        finish?: string
      }
      const sessionID = data.sessionID
      if (typeof sessionID !== "string") return
      let session = sessions.get(sessionID)

      if (event.type === "session.step.started") {
        const model = data.model
        if (!model || model.providerID !== deps.providerID) {
          // On another provider now, where nothing of ours is held.
          if (session?.reported) forget(session)
          sessions.delete(sessionID)
          return
        }
        if (!session) {
          session = {
            id: sessionID,
            model: model.id,
            tokens: 0,
            running: true,
            reported: false,
            reportedAt: 0,
            changedAt: now(),
            queue: Promise.resolve(),
            reportQueued: false,
          }
          sessions.set(sessionID, session)
        }
        // What was asked of it concerned the window it has left.
        if (session.model !== model.id) session.handled = undefined
        session.model = model.id
        session.running = true
        session.changedAt = now()
        sync(session)
        return
      }
      if (!session) return

      session.changedAt = now()
      switch (event.type) {
        case "session.step.ended":
          if (data.tokens) session.tokens = contextSize(data.tokens)
          // Calling tools means another request follows.
          if (data.finish !== "tool-calls") session.running = false
          sync(session)
          break
        case "session.step.failed":
          // Retried or given up on: the end of the turn tells.
          if (data.tokens) session.tokens = contextSize(data.tokens)
          sync(session)
          break
        case "session.compaction.ended": {
          // What is left isn't reported; the next step tells.
          session.tokens = 0
          const target = session
          if (target.reported && !down) enqueue(target, () => result(target, "completed"))
          break
        }
        case "session.compaction.failed": {
          const target = session
          if (target.reported && !down) enqueue(target, () => result(target, "failed"))
          break
        }
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
        case "session.idle":
          // The turn is over, whatever became of its last step.
          if (session.running) {
            session.running = false
            sync(session)
          }
          break
        case "session.deleted":
        case "session.archived":
          if (session.reported) forget(session)
          sessions.delete(sessionID)
          break
      }
    },

    /**
     * The clockwork: repeats the report of every session in a turn, so the
     * tracker does not take a long tool call for a client that went away,
     * and looks for a tracker that was down. Call every few seconds.
     */
    tick() {
      const time = now()
      if (down) {
        if (time >= retryAt) void refreshModels()
        return
      }
      if (modelsAt === undefined || time - modelsAt >= MODELS_MAX_AGE_MS) void refreshModels()
      for (const session of sessions.values()) {
        if (session.running) {
          if (time - session.reportedAt >= heartbeatMs) sync(session)
        } else if (time - session.changedAt >= IDLE_MAX_AGE_MS) {
          sessions.delete(session.id)
        }
      }
    },

    /** Resolves once everything queued so far has been sent. For tests. */
    async settled() {
      while (refreshing || inflight.size > 0) await Promise.all([refreshing, ...inflight])
    },
  }
}

export type TrackerClient = ReturnType<typeof createTrackerClient>
