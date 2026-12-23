import type { Model } from "@opencode/plugin"

export interface RemoteModel {
  id: string
  name?: string
  /** What the listing says the model can do; only the parts it reports. */
  capabilities?: { tools?: boolean; input?: string[]; output?: string[] }
  /** The context window one request can use, when the listing reports it. */
  context?: number
}

// Reads an OpenAI-compatible "GET <baseURL>/models" listing. Plain OpenAI-style
// servers only send "id". llama-swap adds a display "name" and, from the
// model's "capabilities" in its config or from what it discovered once the
// model had been loaded, the modalities, tool calling and the context window;
// llama-server reports the modalities and the window in the same fields.
export async function fetchModels(baseURL: string, accessToken: string): Promise<RemoteModel[]> {
  const endpoint = `${baseURL.replace(/\/+$/, "")}/models`
  const res = await fetch(endpoint, {
    headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    throw new Error(`opencode-hauke-cloud: model listing ${endpoint} failed (${res.status} ${res.statusText}): ${detail}`)
  }

  const body = (await res.json()) as { data?: unknown }
  if (!Array.isArray(body?.data)) {
    throw new Error(`opencode-hauke-cloud: model listing ${endpoint} returned no "data" array.`)
  }

  const models = new Map<string, RemoteModel>()
  for (const entry of body.data as ListedModel[]) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue
    const name = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : undefined
    const capabilities = listedCapabilities(entry)
    const context = positiveInt(entry.context_length) ?? positiveInt(entry.meta?.n_ctx)
    models.set(entry.id, {
      id: entry.id,
      ...(name ? { name } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(context ? { context } : {}),
    })
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id))
}

// The fields of a listing entry that are read, all of them optional.
interface ListedModel {
  id?: unknown
  name?: unknown
  architecture?: { input_modalities?: unknown; output_modalities?: unknown } | null
  capabilities?: { function_calling?: unknown } | null
  /** llama-swap, and llama-server in router mode. */
  context_length?: unknown
  /** A single llama-server: the context of one slot. */
  meta?: { n_ctx?: unknown } | null
}

function listedCapabilities(entry: ListedModel): RemoteModel["capabilities"] {
  const input = modalities(entry.architecture?.input_modalities)
  const output = modalities(entry.architecture?.output_modalities)
  // llama-swap only ever sends `true` here: a model without the flag may just
  // not have been loaded yet, so its absence says nothing.
  const tools = entry.capabilities?.function_calling === true
  if (!input && !output && !tools) return undefined
  return { ...(tools ? { tools } : {}), ...(input ? { input } : {}), ...(output ? { output } : {}) }
}

function modalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const names = value.filter((name): name is string => typeof name === "string" && name.length > 0)
  return names.length > 0 ? [...new Set(names)] : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

// What the plugin's "models" option can set on a discovered model, keyed by
// model id or by a pattern where "*" matches any run of characters.
export interface ModelOverride {
  name?: string
  capabilities?: { tools?: boolean; input?: string[]; output?: string[] }
  limit?: { context?: number; output?: number }
  /** Set when the server runs several slots over one context window (see shared-context.ts). */
  sharedContext?: SharedContextOptions
}

export interface SharedContextOptions {
  /** Slots that share the model's context window (llama-server --parallel with --kv-unified). */
  slots: number
  /**
   * Room kept free in the window, like opencode's compaction.buffer: a token
   * count or a share such as "15%". Default: "15%", at least 16000 tokens.
   */
  buffer?: number | string
}

// The overrides that apply to a model id: patterns in the order they're
// written, then the exact entry, so the most specific one wins.
export function matchOverrides(overrides: Record<string, ModelOverride>, id: string): ModelOverride[] {
  const patterns = Object.entries(overrides)
    .filter(([key]) => key !== id && key.includes("*") && globToRegExp(key).test(id))
    .map(([, override]) => override)
  return overrides[id] ? [...patterns, overrides[id]] : patterns
}

function globToRegExp(glob: string): RegExp {
  const source = glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  return new RegExp(`^${source}$`)
}

// opencode's defaults for a model it knows nothing else about.
const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 32_000

// A model definition as opencode's catalog stores it. It starts from the same
// defaults opencode gives a model it knows nothing else about, which are
// conservative: text only, tool calling on. What the listing reports replaces
// them, the plugin's "models" option adjusts the result, and a same-named
// entry under the provider's "models" in opencode.json is applied on top of
// that by opencode.
export function toModelInfo(providerID: string, remote: RemoteModel, overrides: ModelOverride[] = []): Model.Info {
  // The ids are branded in opencode's schema; brands are compile-time only.
  const id = remote.id as Model.ID
  let name = remote.name ?? remote.id
  let capabilities = { tools: true, input: ["text"], output: ["text"], ...remote.capabilities }
  // The listing has no output limit. The default would take most of a small
  // window, or all of it, so there it is a quarter of the window instead.
  let limit = {
    context: remote.context ?? DEFAULT_CONTEXT,
    output: remote.context ? Math.min(DEFAULT_OUTPUT, Math.floor(remote.context / 4)) : DEFAULT_OUTPUT,
  }
  for (const override of overrides) {
    name = override.name ?? name
    capabilities = { ...capabilities, ...override.capabilities }
    limit = { ...limit, ...override.limit }
  }
  return {
    id,
    modelID: id,
    providerID: providerID as Model.Info["providerID"],
    name,
    capabilities,
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit,
  }
}
