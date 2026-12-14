# Skydive

Skydive is a local-first AI agent backend with pluggable harnesses, a git-versioned workspace per agent, durable memory, scheduled routines, real-time event streaming, and voice transcription. It is written in TypeScript for Node.js 24+, runs directly from source (native type stripping), has **zero runtime dependencies**, and stores everything in a single SQLite database (`node:sqlite`) under `~/.skydive/`.

The repository also ships the Skydive visual identity (vector logo + transparent PNG) and documentation for the project's research tracks.

## Repository layout

```
src/
  agents.ts          Agent CRUD, settings, serialization
  audio.ts           Mistral Voxtral transcription (sync + streaming)
  config.ts          Environment-driven configuration and paths
  db.ts              SQLite schema, prepared statements, transactions
  events.ts          Per-thread event log, pub/sub, SSE replay streams
  feed.ts            Global activity feed
  metrics.ts         HTTP and run metrics (TTFT, duration, tokens/s)
  repo.ts            Per-agent git workspace, memory, skills, AGENTS.md
  routines.ts        Cron/interval/one-shot scheduler with timezones
  rows.ts            Typed row getters with 404 errors
  secrets.ts         AES-256-GCM encrypted secret vault (global/agent)
  serialize.ts       Row -> API JSON serializers (live message support)
  threads.ts         Threads, messages, runs, search, subagent delegation
  turns.ts           Run execution loop, streaming, permissions, recovery
  types.ts           Shared row/event/part types
  util.ts            IDs, errors, slugs, FTS queries, path safety, buffers
  harness/
    index.ts         Harness registry, probing, lifecycle
    types.ts         HarnessAdapter / RunContext contracts
    opencode.ts      OpenCode server adapter (HTTP + SSE)
    mock.ts          Deterministic in-process harness for tests/UI dev
docs/
  computer-use-python.md   Research: computer-use ecosystem in Python and a universal architecture
skydive-logo.svg     600 x 600 vector logo source
skydive-logo.png     1024 x 1024 transparent export
```

## Backend architecture

### Agents and git-versioned workspaces

Each agent (`agt_...`) owns a git repository under `~/.skydive/agents/<id>/repo` that acts as its persistent "self":

- `soul.md` — persona and standing instructions (editable, versioned).
- `dreaming.md` — prompt for the periodic memory-reflection pass.
- `.memory/` — durable markdown memory (`users/`, `projects/`, `reference/`, `feedback/`), indexed into SQLite FTS5 with a generated `index.md`.
- `skills/<name>/SKILL.md` — reusable workflows with YAML frontmatter.
- `mcp.config.json` — MCP servers connected to the agent; translated to `opencode.json`.
- `AGENTS.md` and `opencode.json` — generated files kept in sync with the agent's profile.
- `tools/` — custom tool definitions committed alongside the workspace.

Every mutation is committed to the agent repository (`Skydive <agent@skydive.local>`), and the history can be inspected or restored (`gitLog`, `gitShow`, `gitRestore`).

### Harnesses

Harnesses implement the `HarnessAdapter` contract (`src/harness/types.ts`): `probe()`, `send(ctx, prompt)`, `interrupt`, `replyPermission`, optional model listing and lifecycle hooks. During a run the adapter streams text, reasoning, tool calls, permissions, usage, acknowledgements, and session IDs through the `RunContext`.

- **`opencode`** (default) — discovers a live OpenCode server in this order: explicit `SKYDIVE_OPENCODE_URL`, shared background service (`opencode service status` + `~/.config/opencode/service.json`), then spawns a managed `opencode serve` child on a free localhost port. It multiplexes a single SSE connection for events, tracks tool calls and permissions, reconciles active runs after reconnects, supports session reuse, and can read the active Mistral credential from OpenCode.
- **`mock`** — deterministic in-process harness with configurable replies, chunk delays, reasoning, tool calls, permission prompts, failures, and asymmetric ack delays. Useful for tests, benchmarks, and UI development without spending tokens.

### Conversations, runs, and streaming

- Threads (`thr_...`) group messages and carry kind/channel/parent/routine metadata.
- Submitting a user message creates a run (`run_...`), an assistant message, and a `RunContext`; events are persisted per thread with a monotonic sequence number and fanned out to live subscribers.
- Active runs stream deltas in memory (`setLiveMessageProvider`) and flush completed messages to SQLite. Runs track ack time, first-token time, duration, token usage, cost, and finish reason.
- SSE endpoints (`attachThreadSse`, `attachGlobalSse`) support replay from `?since=` or `Last-Event-ID`, heartbeats, slow-consumer eviction, and global type filters.
- Runs can be interrupted, permission requests answered (`respondPermission`), recovered on boot (`recoverRunsOnBoot`), and delegated to other agents in child threads (`delegateToAgent`) with optional wake-up of the parent thread.
- Full-text search covers messages FTS5 (`searchMessages`) and memory (`searchMemory`).

### Routines

Routines schedule a prompt against an agent using:

- 5-field cron expressions (names, ranges, steps, lists; timezone-aware through `Intl.DateTimeFormat`);
- fixed intervals (`parseDurationMs`, e.g. `15m`, `2h`);
- one-shot ISO timestamps.

A single timer targets the earliest `next_run_at` (no polling). Each firing creates a `routine` thread and a normal run, tracked in `routine_firings`. On boot, overdue one-shot routines fire late, while missed recurring slots are recorded as `missed` and skipped to the next occurrence.

### Secrets vault

Secrets are stored per scope (`global`/`default` and `agent`/`<agentId>`) with names validated as environment variable identifiers, encrypted with AES-256-GCM. The 32-byte master key lives in `~/.skydive/master.key` (mode `0600`), generated on first use. `getAgentEnv()` merges global secrets with agent-specific overrides and injects them into the run environment. Secret values are never returned by listing APIs.

### Audio transcription

`src/audio.ts` proxies transcription requests to Mistral's Voxtral API (`/v1/audio/transcriptions`) with non-streaming and SSE streaming modes, optional language, diarization, context bias, timestamp granularities, temperature, and size limits (`SKYDIVE_MAX_AUDIO_MB`, default 100 MB). The Mistral key is resolved from, in order: environment, the encrypted vault (agent scope then global), or the active Mistral credential already connected in OpenCode.

### Observability

- **Feed** (`src/feed.ts`) — workspace activity log (agents, routines, runs, subagents) with retention trimming and live publication.
- **Metrics** (`src/metrics.ts`) — HTTP route latency/error stats and run metrics: TTFT, duration, dispatch, throughput, token totals, DB size, memory, and subscriber counts.
- **SSE** — thread-scoped and global event streams backed by SQLite replay.

## Configuration

All settings are optional environment variables read in `src/config.ts`:

| Variable | Default | Purpose |
|---|---|---|
| `SKYDIVE_HOST` | `127.0.0.1` | Bind host |
| `SKYDIVE_PORT` / `PORT` | `4517` | Bind port |
| `SKYDIVE_HOME` | `~/.skydive` | Data directory (DB, agent repos, master key, tmp) |
| `SKYDIVE_API_KEY` | _(empty)_ | Optional backend API key |
| `SKYDIVE_CORS_ORIGIN` | `*` | CORS origin |
| `SKYDIVE_OPENCODE_URL` / `OPENCODE_SERVER_URL` | _(empty)_ | Explicit OpenCode server URL |
| `SKYDIVE_OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` | _(empty)_ | Explicit OpenCode password |
| `SKYDIVE_OPENCODE_SPAWN` | `1` | Set `0` to disable spawning a managed OpenCode server |
| `SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral key for transcription |
| `SKYDIVE_MISTRAL_BASE_URL` | `https://api.mistral.ai` | Mistral API base URL |
| `SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | Default transcription model |
| `SKYDIVE_MAX_AUDIO_MB` | `100` | Max upload size for transcription |
| `SKYDIVE_TRANSCRIPTION_TIMEOUT_MS` | `180000` | Transcription request timeout |

Data directory layout (`~/.skydive/`): `skydive.db` (SQLite with WAL), `master.key`, `agents/<agentId>/repo/`, and `tmp/`.

## Requirements and status

- Node.js **24 or newer** (uses `node:sqlite`, native TypeScript type stripping, `AbortSignal.any`).
- No npm dependencies; no build step for `src/`.
- `package.json` declares the `skydive-server` bin and scripts (`start`, `dev`, `test`, `bench`, `doctor`). In this snapshot the backend core modules under `src/` and the assets/docs are present; the HTTP server entrypoint (`src/server.ts`), tests, benchmarks, and `scripts/doctor.ts` referenced by those scripts are not included yet. All modules in `src/` parse cleanly with Node 26.

## Logo assets and floating widget

`skydive-logo.svg` is the 600 × 600 vector source (icy-blue cloud with 6 lobes plus a dark play triangle); `skydive-logo.png` is its 1024 × 1024 transparent export.

The logo was originally displayed on the desktop as a fixed, compact, frameless Wayland overlay via the Omarchy Shell plugin `skydive.logo`:

- `~/.config/omarchy/plugins/skydive.logo/Service.qml`
- `~/.config/omarchy/plugins/skydive.logo/manifest.json`
- `~/.config/omarchy/plugins/skydive.logo/skydive-logo.png`

It is enabled in `~/.config/omarchy/shell.json` with `plugins: [{ "id": "skydive.logo" }]`.

It is a transparent `wlr-layer-shell` surface (layer `overlay`), not a window:

- no frame, no decoration, not listed in `hyprctl clients`;
- fixed, centered at the top of the screen, no animation;
- 94 px logo (~75 px visible);
- logo in front, a 138 × 44 px "Listening" pill behind it;
- 28 × 28 px stop button with a pixel-centered 10 × 10 px square; clicking toggles to "Paused" / a play button;
- only the pill (explicit rounded shape) receives clicks; the logo and the rest of the surface pass clicks through without ever closing the window behind them.

Settings in `Service.qml`: `logoSize` (default 94), `pillWidth` / `pillHeight` (pill dimensions), `listening` (initial state: `true` = "Listening", `false` = "Paused").

To remove the widget, drop the `skydive.logo` entry from `plugins` in `~/.config/omarchy/shell.json` and restart the shell (`omarchy restart shell`).

## Documentation

- [`docs/computer-use-python.md`](docs/computer-use-python.md) — research on computer use in Python and a universal architecture (Linux / macOS / Windows / browser): ecosystem state, model APIs, security, and integration paths for Skydive.

## Security

- This repository contains **no API keys, tokens, or credentials**.
- Secrets are read from environment variables or stored encrypted at rest in `~/.skydive/skydive.db` using a locally generated master key; neither the database nor the master key belongs in version control (`.skydive/`, logs, and `node_modules/` are gitignored).
- Agent workspaces are local git repositories intended to stay on the machine; review their contents before sharing them anywhere.
