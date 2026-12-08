# Dan's brain models: cheap, free and local

Dan's brain is a setting (orb Settings > Brain, or "switch to DeepSeek Flash"). Besides
Claude, the server can offer cheaper and free models. DSH 0.2.2-rc.5 already carries the
adapters; nothing extra is installed.

## How a choice is routed

A choice in the list is either a bare model id (`claude-sonnet-5-5`), which goes to the
default route (`anthropic`), or `provider/model`, which goes to that DSH route:

| Choice | Route | Key (server environment) | Where the route comes from |
|---|---|---|---|
| `deepseek-official/deepseek-flash`, `deepseek-official/deepseek-v4-pro` | DSH's own DeepSeek adapter | `DEEPSEEK_API_KEY` | dsh-base (always mounted) |
| `google/gemini-3.8-flash`, `google/gemini-3.8-flash-lite` | pi-ai | `GEMINI_API_KEY` | added by `profile/model-routes.mjs` when the key is set |
| `openrouter/<model>` (e.g. `openrouter/google/gemma-4-31b-it:free`) | pi-ai | `OPENROUTER_API_KEY` | same |
| `groq/<model>` (e.g. `groq/openai/gpt-oss-120b`) | pi-ai | `GROQ_API_KEY` | same |
| `ollama/<model>` | Ollama on the VPS (`http://ollama:11434/v1`) | none (`OLLAMA_API_KEY=ollama` is baked in) | rebuilt from `JARVIS_OLLAMA_MODELS` on every start |

- `JARVIS_MODEL_CHOICES` empty means the list in `relay/src/brain.ts` (`DEFAULT_CHOICES`).
  A choice whose key is empty is hidden, so Settings never offers a brain that cannot answer.
- `JARVIS_OLLAMA_MODELS` (e.g. `qwen3.5:4b,gemma4:e4b`) adds `ollama/...` choices, and the
  entrypoint asks Ollama to download any model it does not have yet (log lines start
  with `brains:`). `JARVIS_OLLAMA_CONTEXT` (default 32768) is the context the route declares.
- Helpers and Jeeves follow the brain: on a non-Claude brain they use the typed-request
  model instead of asking for Haiku/Sonnet/Opus. `JARVIS_HELPER_MODEL_*` and
  `JARVIS_JEEVES_*_MODEL` still win when set (use the `provider/model` form).
- Alfred is separate: he still goes through alfred-gate to Anthropic.

Why not just change the model in the admin screen? The relay picks the model on every
turn from Dan's Settings, so a default changed only in the admin screen is overridden on
the next request.

The live server's `cordis.patch.yml` is only copied on the first start (the admin screen
writes to it afterwards), which is why the extra routes are merged in by
`profile/model-routes.mjs` on each start (a backup is kept as `cordis.patch.yml.before-brains`).

## Adding a key

Keys go in the jarvis-brain project's environment, never in this repo: redeploy with the
current environment (`vps_docker_get`) plus the new line, as for any other key. Only
`DEEPSEEK_API_KEY`, `GEMINI_API_KEY` and `JARVIS_OLLAMA_MODELS` are in compose.yaml; the
OpenRouter and Groq keys would need a line each there too (left out to keep the file under
hPanel's size limit, and their free tiers are small).

## Local models (Ollama)

The VPS is a KVM 4: 4 vCPU, 16 GB RAM, no GPU, shared with the old Jarvis stack, Ascent,
pubmedgemini, web-assistant and the brain itself. The Ollama project `ollama-s9os`
already runs there (it serves an embedding model to another app). compose.yaml joins
its network (`ollama-s9os_default`), so if that project is removed, jarvis-brain will not
start until the `ollama` network lines are taken out.

Ollama's own settings live in that project, not here. For Dan it needs, on `ollama-s9os`:
`OLLAMA_CONTEXT_LENGTH=32768` (Dan's instructions and tool list do not fit the default
context, and a cut prompt loses tools) and `OLLAMA_KEEP_ALIVE=24h` (keeps the model in
memory between requests).

On a CPU the slow part is reading Dan's long prompt (persona, house rules and every tool),
not writing the reply: expect the first reply after a restart or a prompt change to take
minutes, and later ones far less because Ollama reuses what it already read.
