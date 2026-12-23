# opencode-hauke-cloud

hauke.cloud for [opencode](https://opencode.ai), in one plugin:

- **Sign-in**: an OAuth 2.0 Authorization Code + PKCE browser login against the hauke.cloud
  Keycloak (`id.hauke.cloud`). The access token is refreshed in the background and sent as
  `Authorization: Bearer <token>` on every model request.
- **Models**: the plugin defines the `hauke-cloud` provider (the llama-swap endpoint at
  `llama.llm.hauke.cloud`) and lists its models from the server, for the signed-in account.
- **Shared context windows**: a model whose context window several sessions share is
  compacted against what they hold together, across every opencode instance that uses it,
  through the session tracker next to the models.
- **Memory**: long-term memory through the self-hosted mem0 service, authenticated with the
  same login. Tools to search, add, list and delete memories, plus automatic recall into the
  system prompt and capture of durable facts from what you write.

Everything defaults to hauke.cloud, so this is a complete `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-hauke-cloud"]
}
```

Then run `opencode auth login hauke-cloud` and finish the login in the browser tab that opens.
`opencode auth list` shows the signed-in account. The provider and its models show up once
you're signed in.

## Installation

opencode resolves package names in the plugin list of `opencode.json` by installing them
from the public npm registry itself at startup — there's no `npm install` step for the end
user. (An absolute path to a built checkout's `dist` directory also works, which is handy
for testing a build before publishing: `["/path/to/checkout/dist", { ... }]`.) Pin a version
(`"opencode-hauke-cloud@2.0.0"`) if you don't want opencode picking up a new release
automatically.

This plugin targets the opencode **v2** plugin API (`@opencode/plugin`, opencode 2.x).
opencode v2 refuses to load two plugins with the same id, so list it **once**.

## Releases

Releases are cut by `.github/workflows/release.yml` on every push to `main`, versioned by
[svu](https://github.com/caarlos0/svu) from the [conventional commits](https://www.conventionalcommits.org/)
since the last version tag: `fix:` bumps the patch, `feat:` the minor, `feat!:` or a
`BREAKING CHANGE:` footer the major. When a bump is due, the workflow pushes the tag, stamps
the version into `package.json` for the tarball (the committed version is a placeholder),
stages it on npm and creates a GitHub release. Pushes with only `docs:`, `chore:`, etc.
publish nothing.

The workflow authenticates with npm trusted publishing, so no token is stored in the repo,
and it only ever runs `npm stage publish`: a release sits on the registry unpublished until
a maintainer approves it with 2FA. The run's summary shows the commands:

```sh
npm stage list opencode-hauke-cloud
npm stage approve <stage-id>
```

The trusted publisher is set up on npmjs.com under the package's *Settings → Trusted
publishing* (GitHub Actions, repository `hauke-cloud/opencode-oidc-plugin`, workflow
`release.yml`) with only stage publishing allowed — equivalently
`npm trust github opencode-hauke-cloud --repo hauke-cloud/opencode-oidc-plugin --file release.yml --allow-stage-publish`.

## How it fits together

- On load, the plugin defines the integration and provider named by `provider`
  (`hauke-cloud`), registers an OAuth sign-in method on the integration, and points the
  provider at `baseURL` through `@ai-sdk/openai-compatible`.
- The provider's activation stays automatic: it only shows up as available once you've
  signed in. A `provider.hauke-cloud` block in `opencode.json` is still applied on top of
  what the plugin defines, e.g. for request timeouts:

  ```jsonc
  "provider": {
    "hauke-cloud": { "options": { "timeout": false, "chunkTimeout": 300000 } }
  }
  ```

- Signing in (`opencode auth login hauke-cloud`) drives the browser flow; opencode stores the
  resulting credential itself.
- Whenever opencode resolves a model from that provider, it checks the stored token and asks
  this plugin to refresh it if it expires within the next five minutes, then passes the
  access token to the provider's SDK as its API key. Concurrent refreshes share a single
  `refresh_token` grant, so IdPs that rotate refresh tokens (Keycloak does) don't kill the
  session.

## Models

The plugin lists the provider's models from `<baseURL>/models` using the signed-in account's
token and adds every model the config doesn't already define. Set `"discoverModels": false`
to only use models from the config.

- Names come from the listing's `name` field (llama-swap sends one), falling back to the id.
- Modalities, tool calling and the context window come from the listing where it reports
  them: `architecture.input_modalities` and `output_modalities`, `capabilities.function_calling`
  and `context_length` (`meta.n_ctx` on a single llama-server). llama-swap sends these from a
  model's `capabilities` in its config, or from what it discovered once the model had been
  loaded; without a `store.path` it forgets the discovered values on a restart, so set them
  in its config for models that should be listed correctly from the start.
- Whatever the listing leaves out keeps opencode's defaults: 200K context, 32K output, text in
  and out, tool calling on. A listing never turns tool calling off: llama-swap only reports
  that a model has it. The output limit is never listed: it is 32K, or a quarter of a listed
  window smaller than 128K.
- The plugin's `models` option corrects the result, keyed by model id or by a pattern where
  `*` matches anything. Patterns apply in the order they're written, then the exact id, so
  the most specific entry wins:

  ```jsonc
  ["opencode-hauke-cloud", {
    "models": {
      "*-vl-*": { "capabilities": { "input": ["text", "image"] } },
      "qwen3.8-27b-q4": { "limit": { "context": 196608, "output": 32768 } }
    }
  }]
  ```

  Each entry can set `name`, `capabilities` (`tools`, `input`, `output`) and `limit`
  (`context`, `output`); anything left out stays as listed or defaulted. `sharedContext` is described
  [below](#shared-context-windows).
- A same-named entry under the provider's `models` in `opencode.json` is still applied on top
  by opencode.
- A config entry without a `name` (e.g. one that only sets `limit`) still gets the listed name.
- Models the config defines stay listed even if the server doesn't report them.
- Discovery runs at startup and when you sign in, sign out or switch accounts — not on token
  refreshes. Discovered models belong to the account that listed them, so another account's
  sign-in never shows the previous account's models.
- If a listing fails (server down, 5xx), the last good list is kept and a warning goes to
  stderr of opencode's server process.

### Shared context windows

`llama-server --parallel N --kv-unified` runs N slots over one context window: each request
may use all of it, but the requests being decoded at the same time have to fit into it
together. opencode knows one window per model and compacts every session against it on its
own, so two sessions running side by side fill the pool long before either gets there.

The plugin compacts against the pool instead, in one of two ways.

#### With the session tracker

[opencode-session-tracker](https://git.hauke.cloud/hauke-cloud-internal/opencode-session-tracker)
is where the opencode instances that use such a model meet: on other machines, and of other
users. The plugin reports every session of a tracked model there (its model, its size and
whether it is in a turn), and the tracker answers with whether that session has to compact:
once the largest sessions running together come within the buffer of the window, the largest
one is asked. The plugin then asks opencode to compact it, which happens at the session's
next step, and reports how that went.

- Nothing needs configuring. The tracker is expected at `<baseURL>/tracker`, with the same
  sign-in as the models; `"tracker": { "baseURL": "..." }` points elsewhere and
  `"tracker": false` turns it off.
- Which models are tracked is the tracker's knowledge: it reads the server's model list and
  follows the models that declare shared slots there (`metadata.context_tracking.slots` in
  llama-swap's configuration). Sessions of other models and of other providers are never
  reported.
- A session in a turn is reported again every 20 seconds, so that a long tool call isn't taken
  for an opencode that went away. A session that goes idle says so once and is then quiet.
- What is sent: the session id, the model id, a token count, whether the session is in a turn
  and the host name of the machine. No message content. The tracker files a session under the
  account of the access token, and nobody else can see it.
- The tracker is advice, not a gate. While it can't be reached (not deployed, down, signed
  out) nothing is reported and nothing waits for it: one warning goes to stderr of opencode's
  server process, it is tried again after 30 seconds and then at growing intervals up to ten
  minutes, and `sharedContext` below applies in the meantime.

#### Without it: `sharedContext`

For a server without a tracker, or as what remains while the tracker can't be reached,
`sharedContext` makes the plugin compact against what this opencode server sees of the pool.
For a model the tracker follows, it is used only while the tracker can't be reached.

```jsonc
["opencode-hauke-cloud", {
  "models": {
    "qwen4-35b-a3b": { "sharedContext": { "slots": 2 } }
  }
}]
```

- `slots` is the server's `--parallel`. The window is the model's `limit.context` as opencode
  resolves it (the server's `-c`), whether set here or under the provider's `models` in
  `opencode.json`; the setting works for any model of the provider, discovered or configured.
  `buffer` is the room kept free, a token count or a share like opencode's
  `compaction.buffer`; the default is the same `"15%"`, at least 16000 tokens.
- The plugin follows the sessions working on the model at the same time. Once the largest
  `slots` of them together come within the buffer of the window, it asks opencode to compact
  the largest session, which happens at that session's next step. Only one compaction is
  pending per model at a time, and a session whose compaction failed is left alone for five
  minutes.
- A session counts from the first request of a turn until the turn ends, tool calls in between
  included. Subagents are sessions of their own: a parent that keeps working next to its
  subagents shares the window with them, one that ended its turn to wait for them does not,
  because llama-server saves idle slots to its RAM cache and clears them (`--cache-ram`,
  `--cache-idle-slots`). A session alone in the window is left to opencode's own compaction.
- It triggers compaction, it doesn't hold requests back. Sizes are known when a step ends, so a
  large idle session that resumes next to a running one sends that one request as it is. What
  the server does with a request that doesn't fit is its own business: with
  `--kv-unified-preempt` it pauses and recomputes it, without it fails both with "Context size
  has been exceeded".
- Turn off opencode's background compaction for these models' sessions
  (`"compaction": { "background": false }` in `opencode.json`): it summarizes a session while
  that session keeps going, which is a second copy of it in the pool.
- Only sessions of this opencode server are seen. Other clients of the same llama-server take
  room the plugin doesn't know about; the buffer has to cover them, or the session tracker
  above.
- Each requested compaction is logged to stderr of opencode's server process.

## Memory

Memory uses the mem0 service at `memory.baseURL` with the same login's access token; the
server decides whose memories they are from the token, so there's no second login and no API
key. The Keycloak client needs an audience mapper for the mem0 audience (see below).

- **Tools**: `memory_search`, `memory_add` (scope `project` or `global`), `memory_list` and
  `memory_delete` are always available to the model.
- **Recall**: before each model request, the memories most relevant to your latest message
  are added to the system prompt — once per message, so the prompt stays stable across the
  agent's tool rounds.
- **Capture**: each message you write (from `captureMinChars` on, not slash commands) is sent
  to mem0 in the background; mem0's extraction model keeps only durable facts and merges them
  with what it already knows.
- **Projects**: memories are tagged with the repository's `owner/repo` from its `origin`
  remote (or the directory name), so the same repo checked out elsewhere shares them.
- **Local models**: recall and capture call mem0's models, which run in llama-swap in an
  exclusive group. With a local model loaded that isn't in that group, touching them would
  evict it, so both are skipped while the session uses a model from `localProviders` that
  isn't in `sharedModels`. The tools always work — calling one is an explicit choice.
- Not signed in, recall and capture stay silent; the tools answer with a sign-in hint.

`"memory": false` turns all of it off; an object overrides single settings:

```jsonc
"plugin": [
  ["opencode-hauke-cloud", { "memory": { "autoCapture": false, "recallLimit": 3 } }]
]
```

## Identity provider setup

The Keycloak client (`clientId`) needs:

- **Client type**: public (no client secret — the browser-based PKCE flow never holds one).
- **Flow**: standard/authorization code, with **PKCE required, method S256**.
- **Valid redirect URI**: `http://127.0.0.1:51121/callback` (or whatever `callbackPort`/`callbackPath` you configure). This has to match exactly; loopback wildcard ports aren't assumed.
- **Scopes**: `openid profile email offline_access`. `offline_access` is what gets you a `refresh_token` at all — without it the session dies the moment the short-lived access token expires, which for a CLI used a few times a day is every session.
- **Audiences**: the APIs check the token's `aud` claim (e.g. an Envoy Gateway `SecurityPolicy` JWT rule), so add client scopes with **audience mappers** for both llama-swap and mem0 — the authorization request doesn't pass an `audience` parameter, since that's an Auth0-ism, not the Keycloak way of doing it.

## Plugin options

All optional; the tuple form `["opencode-hauke-cloud", { ... }]` passes them.

| Option | Default | Notes |
| --- | --- | --- |
| `provider` | `"hauke-cloud"` | Id of the provider and integration the plugin defines. |
| `name` | `"hauke.cloud"` | Display name of the provider and integration. |
| `baseURL` | `"https://llama.llm.hauke.cloud/v2"` | OpenAI-compatible endpoint of the models. |
| `issuer` | `"https://id.hauke.cloud/realms/cloud"` | OIDC issuer; `<issuer>/.well-known/openid-configuration` must resolve. |
| `clientId` | `"prod-llama-swap-opencode"` | Public client id registered above. |
| `scope` | `"openid profile email offline_access"` | Space-separated. |
| `callbackPort` | `51121` | Loopback port of the browser redirect. Must match the client's registered redirect URI. |
| `callbackPath` | `"/callback"` | Loopback path, same constraint. |
| `loginTimeoutSeconds` | `300` | How long the browser login may take before the attempt is abandoned. |
| `discoverModels` | `true` | List the models `<baseURL>/models` reports for the signed-in account. |
| `models` | `{}` | Capabilities and limits of discovered models, and `sharedContext` of any model, by id or `*` pattern (see [Models](#models)). |
| `tracker` | `{ "baseURL": "<baseURL>/tracker" }` | The session tracker for [shared context windows](#shared-context-windows); `false` turns it off. |
| `memory` | `{}` | `false` turns memory off; otherwise the settings below. |

`memory` settings:

| Option | Default | Notes |
| --- | --- | --- |
| `baseURL` | `"https://mem0.llm.lab.hauke.cloud"` | mem0-server base URL. |
| `agentID` | `"opencode"` | `agent_id` memories from opencode are filed under. |
| `autoRecall` | `true` | Add relevant memories to the system prompt. |
| `autoCapture` | `true` | Send your messages to mem0 for fact extraction. |
| `recallLimit` | `6` | Memories recalled per message. |
| `recallThreshold` | mem0's default | Minimum similarity of a recalled memory. |
| `recallTimeoutMs` | `15000` | Recall is skipped rather than holding up the request longer. |
| `localProviders` | `["ollama", <provider>]` | Providers whose models share llama-swap with mem0's models. |
| `sharedModels` | `["qwen3.8-27b-q4"]` | Local models that run beside mem0's models without being evicted. |
| `captureMinChars` | `20` | Shorter messages aren't captured. |

## Development

```sh
npm install
npm run build       # tsc -> dist/
npm run typecheck   # tsc --noEmit
npm test            # build, then node's built-in test runner
```

No runtime dependencies — `@opencode/plugin` is only used for its TypeScript types and is a
`devDependency`; everything else is Node built-ins (`node:http`, `node:crypto`,
`node:child_process`) and the global `fetch`.

## License

MIT
