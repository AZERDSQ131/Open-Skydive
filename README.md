# Open-Skydive

**An open-source, local-first take on [OpenAI's Skydive](https://openai.com/index/meet-skydive/).**

Skydive turns words into actions: you speak or type what you want, and an agent operates your computer in real time — clicking, typing, navigating apps — while you watch, steer, and interrupt at any moment. Open-Skydive brings that idea to an open, self-hosted stack: a zero-dependency agent backend with pluggable harnesses, git-versioned agent workspaces, durable memory, voice transcription, scheduled routines, real-time event streaming, and research + assets for universal computer use.

> Open-Skydive is an independent, community project. It is not affiliated with, sponsored by, or endorsed by OpenAI. "Skydive" in this repository refers to this open-source implementation and its design goals, not to OpenAI's product.

## What is in this repository

| Area | What it does |
|---|---|
| **Backend core (`src/`)** | Agents, threads, runs, streaming events, memory, skills, routines, secrets vault, audio transcription, metrics, and a full REST + SSE + OpenAPI HTTP API. |
| **Harness adapters (`src/harness/`)** | `opencode` (real agent harness over HTTP + SSE with a managed server fallback) and `mock` (deterministic in-process harness for tests, benchmarks, and UI development). |
| **HTTP API (`src/api.ts`, `src/server.ts`)** | Node HTTP server (`npm start`) exposing `/v1/*`, NDJSON streaming, SSE event streams, `/health`, `/openapi.json`. |
| **Tests (`test/`)** | End-to-end tests that spawn the real server and exercise the API, streaming, agents, repo/memory/skills, and routines. |
| **Computer-use research (`docs/computer-use-python.md`)** | Survey of the 2026 computer-use ecosystem in Python (Linux/macOS/Windows/browser), model APIs, security, and how a universal computer-use layer plugs into Open-Skydive. |
| **Visual identity** | `open-skydive-logo.svg` / `open-skydive-logo.png` and the "Listening" pill overlay widget for Omarchy Shell (see below). |

## Why Open-Skydive

OpenAI's Skydive is built around a fast, always-on computer-use loop with voice, live screen understanding, a lightweight overlay, and instant interruption. Open-Skydive targets the same experience with open building blocks:

- **Talk or type** — voice input via Mistral Voxtral transcription (`/v1/audio/transcriptions`, sync and streaming) and plain text messages, switchable within a session.
- **Watch it work** — every run streams text, reasoning, tool calls, permission prompts, and usage over NDJSON and SSE (`/v1/threads/:id/events` with replay/`Last-Event-ID`).
- **Stay in control** — stop/interrupt a run at any time (`/v1/threads/:id/interrupt`), answer permission requests yourself or auto-approve, and keep secrets in an encrypted local vault.
- **Agents with a persistent self** — each agent owns a git-versioned workspace (`soul.md`, `.memory/`, `skills/`, `tools/`, `mcp.config.json`, generated `AGENTS.md`/`opencode.json`) with full history and restore.
- **Runs unattended** — cron, interval, and one-shot routines with timezone support, boot recovery, and per-firing tracking.
- **Works with real harnesses** — OpenCode sessions, MCP servers, subagent delegation between agents, model catalog, and a mock harness for deterministic tests.
- **Local-first and private** — single SQLite database (`node:sqlite`), data under `~/.open-skydive/`, zero runtime dependencies, no telemetry.
- **Computer-use roadmap** — `docs/computer-use-python.md` lays out the universal computer-use architecture (AT-SPI2/UIA/AX/CDP perception, cua-driver, canonical actions, safety policy) to plug into the harness contract.

## Repository layout

```
src/
  server.ts          HTTP server entrypoint (npm start) + graceful shutdown
  api.ts             Router, REST endpoints, NDJSON/SSE handlers, OpenAPI generation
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
    opencode.ts      OpenCode adapter (HTTP + multiplexed SSE)
    mock.ts          Deterministic in-process harness
test/
  helpers.ts         Spawns an isolated server, API/SSE helpers
  api.test.ts        REST API tests (agents, repo, memory, skills, auth...)
  turns.test.ts      Streaming, SSE, queueing, interrupts, permissions, subagents...
  routines.test.ts   Cron/timezone/DST parsing and scheduler API tests
  live.test.ts       Live harness / transcription integration tests
bench/
  bench.mjs          Zero-dependency benchmark harness (spawns an isolated server)
scripts/
  doctor.ts          Local runtime / harness / transcription / data-dir diagnostics
hud/
  Service.qml        Omarchy Shell plugin: floating logo, Listening pill, Models window
  manifest.json      Plugin manifest (skydive.logo)
  install.sh         Installs/updates the plugin and enables it in shell.json
  logo.png           HUD copy of the logo mark
  README.md          HUD controls, settings schema, IPC commands, shortcuts
docs/
  API.md             REST API, streaming and event reference
  computer-use-python.md   Computer-use research and universal architecture
open-skydive-logo.svg      600 x 600 vector logo source
open-skydive-logo.png      1024 x 1024 transparent export
```

## Quick start

Requirements: **Node.js 24+** (uses `node:sqlite`, native TypeScript type stripping, `AbortSignal.any`), `git`, and optionally the `opencode` CLI for the default harness. No npm dependencies.

```bash
# start the backend on http://127.0.0.1:4517
npm start

# or with auto-reload during development
npm run dev

# run the test suite
npm test

# benchmark the backend (in-process mock harness by default)
npm run bench

# check the local runtime, OpenCode harness, Mistral transcription and data dir
npm run doctor
```

Health and discovery:

```bash
curl http://127.0.0.1:4517/health
curl http://127.0.0.1:4517/v1/status
curl http://127.0.0.1:4517/openapi.json
```

Create an agent and talk to it with the deterministic mock harness:

```bash
AGENT=$(curl -s -X POST http://127.0.0.1:4517/v1/agents \
  -H 'content-type: application/json' \
  -d '{"name":"Navigator","harness":"mock","harnessConfig":{"reply":"On it."}}')

THREAD=$(curl -s -X POST http://127.0.0.1:4517/v1/threads \
  -H 'content-type: application/json' \
  -d "{\"agentId\":\"$(echo "$AGENT" | jq -r .id)\"}")

curl -s -X POST "http://127.0.0.1:4517/v1/threads/$(echo "$THREAD" | jq -r .id)/messages?wait=1" \
  -H 'content-type: application/json' \
  -d '{"text":"Hello Open-Skydive"}'
```

See `docs/API.md` for the full REST and event contract, and `/openapi.json` for the generated schema.

## Configuration

Environment variables are read in `src/config.ts`. The canonical prefix is `OPEN_SKYDIVE_*`; legacy `SKYDIVE_*` names are still accepted as fallbacks.

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_SKYDIVE_HOST` | `127.0.0.1` | Bind host |
| `OPEN_SKYDIVE_PORT` / `PORT` | `4517` | Bind port |
| `OPEN_SKYDIVE_HOME` | `~/.open-skydive` | Data directory (database, agent repos, master key, tmp) |
| `OPEN_SKYDIVE_API_KEY` | _(empty)_ | Require `Authorization: Bearer <key>` on `/v1/*` |
| `OPEN_SKYDIVE_CORS_ORIGIN` | `*` | CORS origin |
| `OPEN_SKYDIVE_OPENCODE_URL` / `OPENCODE_SERVER_URL` | _(empty)_ | Explicit OpenCode server URL |
| `OPEN_SKYDIVE_OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` | _(empty)_ | Explicit OpenCode password |
| `OPEN_SKYDIVE_OPENCODE_SPAWN` | `1` | Set `0` to disable spawning a managed OpenCode server |
| `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral key for transcription |
| `OPEN_SKYDIVE_MISTRAL_BASE_URL` | `https://api.mistral.ai` | Mistral API base URL |
| `OPEN_SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | Default transcription model |
| `OPEN_SKYDIVE_MAX_AUDIO_MB` | `100` | Max upload size for transcription |
| `OPEN_SKYDIVE_TRANSCRIPTION_TIMEOUT_MS` | `180000` | Transcription request timeout |
| `OPEN_SKYDIVE_DEBUG` | _(unset)_ | Log unhandled API errors |

Data directory layout (`~/.open-skydive/`): `open-skydive.db` (SQLite with WAL), `master.key`, `agents/<agentId>/repo/`, and `tmp/`.

## Backend architecture

### Agents and git-versioned workspaces

Each agent (`agt_...`) owns a git repository under `~/.open-skydive/agents/<id>/repo` that acts as its persistent "self":

- `soul.md` — persona and standing instructions (editable, versioned).
- `dreaming.md` — prompt for the periodic memory-reflection pass.
- `.memory/` — durable markdown memory (`users/`, `projects/`, `reference/`, `feedback/`), indexed into SQLite FTS5 with a generated `index.md`.
- `skills/<name>/SKILL.md` — reusable workflows with YAML frontmatter.
- `mcp.config.json` — MCP servers connected to the agent; translated to `opencode.json`.
- `AGENTS.md` and `opencode.json` — generated files kept in sync with the agent's profile.
- `tools/` — custom tool definitions committed alongside the workspace.

Every mutation is committed to the agent repository (`Open-Skydive <agent@open-skydive.local>`), and the history can be inspected or restored through the API.

### Harnesses

Harnesses implement the `HarnessAdapter` contract (`src/harness/types.ts`): `probe()`, `send(ctx, prompt)`, `interrupt`, `replyPermission`, optional model listing and lifecycle hooks. During a run the adapter streams text, reasoning, tool calls, permissions, usage, acknowledgements, and session IDs through the `RunContext`.

- **`opencode`** (default) — discovers a live OpenCode server in this order: explicit `OPEN_SKYDIVE_OPENCODE_URL`, shared background service (`opencode service status` + `~/.config/opencode/service.json`), then spawns a managed `opencode serve` child on a free localhost port. It multiplexes a single SSE connection for events, tracks tool calls and permissions, reconciles active runs after reconnects, supports session reuse, and can read the active Mistral credential from OpenCode.
- **`mock`** — deterministic in-process harness with configurable replies, chunk delays, reasoning, tool calls, permission prompts, failures, and asymmetric ack delays. Useful for tests, benchmarks, and UI development without spending tokens.

### Conversations, runs, and streaming

- Threads (`thr_...`) group messages and carry kind/channel/parent/routine metadata.
- Submitting a user message creates a run (`run_...`), an assistant message, and a `RunContext`; events are persisted per thread with a monotonic sequence number and fanned out to live subscribers.
- Active runs stream deltas in memory and flush completed messages to SQLite. Runs track ack time, first-token time, duration, token usage, cost, and finish reason.
- SSE endpoints support replay from `?since=` or `Last-Event-ID`, heartbeats, slow-consumer eviction, and global type filters.
- Runs can be interrupted, permission requests answered, recovered on boot, and delegated to other agents in child threads with optional wake-up of the parent thread.
- Full-text search covers messages (FTS5) and memory.

### Routines

Routines schedule a prompt against an agent using 5-field cron expressions (names, ranges, steps, lists; timezone-aware), fixed intervals (`15m`, `2h`), or one-shot ISO timestamps. A single timer targets the earliest `next_run_at` (no polling). Each firing creates a `routine` thread and a normal run, tracked in `routine_firings`. On boot, overdue one-shot routines fire late, while missed recurring slots are recorded as `missed` and skipped to the next occurrence.

### Secrets vault

Secrets are stored per scope (`global`/`default` and `agent`/`<agentId>`), names validated as environment variable identifiers, encrypted with AES-256-GCM. The 32-byte master key lives in `~/.open-skydive/master.key` (mode `0600`), generated on first use. `getAgentEnv()` merges global secrets with agent-specific overrides into the run environment. Secret values are write-only through the API.

### Audio transcription

`src/audio.ts` proxies transcription requests to Mistral's Voxtral API (`/v1/audio/transcriptions`) with non-streaming and SSE streaming modes, optional language, diarization, context bias, timestamp granularities, temperature, and size limits. The Mistral key is resolved from: environment, the encrypted vault (agent then global), or the active Mistral credential already connected in OpenCode.

### Observability

- **Feed** — workspace activity log (agents, routines, runs, subagents) with retention trimming and live publication.
- **Metrics** — HTTP route latency/error stats and run metrics: TTFT, duration, dispatch, throughput, token totals, DB size, memory, subscriber counts.
- **SSE** — thread-scoped and global event streams backed by SQLite replay.

## Logo assets and floating widget

`open-skydive-logo.svg` is the 600 × 600 vector source (icy-blue cloud with 6 lobes plus a dark play triangle); `open-skydive-logo.png` is its 1024 × 1024 transparent export.

The HUD is an Omarchy Shell plugin (`skydive.logo`), also available in [`hud/`](hud/README.md) with an installer, `Service.qml`, manifest and docs.

- `~/.config/omarchy/plugins/skydive.logo/Service.qml`
- `~/.config/omarchy/plugins/skydive.logo/manifest.json`
- `~/.config/omarchy/plugins/skydive.logo/skydive-logo.png`

Install/update from the repository with `./hud/install.sh`, then run `omarchy restart shell`. The plugin is enabled in `~/.config/omarchy/shell.json` with `plugins: [{ "id": "skydive.logo" }]` (the installer adds it if missing).

It is a transparent `wlr-layer-shell` surface (layer `overlay`), not a client window:

- no frame, no decoration, not listed in `hyprctl clients`; fixed, centered at the top of the screen, no animation;
- 94 px logo (~75 px visible) in front of a 138 × 44 px "Listening" frosted warm-beige pill behind it;
- 28 × 28 px black stop button with a pixel-centered 10 × 10 px off-white square; clicking toggles "Listening" ↔ "Paused" and nothing else;
- only the pill's rounded rectangle receives clicks; the logo and the rest of the surface pass clicks through.

Clicking the pill (outside the stop button) opens a compact, OpenAI-like **Tableau de bord** styled with the pill's warm-beige palette (no blue). It requires the local backend (`npm start`, default `http://127.0.0.1:4517`; override with `OPEN_SKYDIVE_URL`):

- **API Mistral** — masked key field, live connection state and key source (`OpenCode`, encrypted vault, environment, or none); **Enregistrer** stores a typed key through `PUT /v1/secrets/MISTRAL_API_KEY` (AES-256-GCM vault), and `Retirer la clé` deletes it from the vault;
- **Modèle de transcription** — the Mistral Voxtral catalog from `/v1/status` (`voxtral-mini-transcribe-3`, `voxtral-small-transcribe-3`, `voxtral-mini-latest`);
- **Statistiques** — seven-day Runs, Tokens, TTFT latency and Cost tiles, a seven-day token activity bar chart, plus workspace counts (agents, threads, routines, active runs) and audio API calls, latency and memory;
- data refreshes on open, every 15 s, with the refresh icon, and after key changes; when the backend is offline the chip reads `Backend hors ligne` and KPI values show `—`;
- the footer has a single **Enregistrer** button (no “Masquer” buttons): it saves the Mistral key if typed, applies the chosen Voxtral model to `~/.config/skydive/settings.json`, and hides the window; **✕**, **Escape**, or clicking the dimmed backdrop hides it and discards drafts;
- the floating widget is shown/hidden with `Super + Shift + Alt + S` (or `omarchy-shell skydive.logo toggleWidget`), and the dashboard opens with `Super + Shift + Alt + O` (or `omarchy-shell skydive.logo openSettings`).

See [`hud/README.md`](hud/README.md) for backend endpoints, controls, settings schema, IPC commands, shortcuts and design notes. To remove the plugin, drop `skydive.logo` from `plugins` in `~/.config/omarchy/shell.json` and run `omarchy restart shell`.

## Documentation

- [`hud/README.md`](hud/README.md) — floating HUD, Listening pill, Mistral/model/stats dashboard, backend wiring, shortcuts and IPC.
- [`docs/API.md`](docs/API.md) — REST API, streaming, and event reference.
- [`docs/computer-use-python.md`](docs/computer-use-python.md) — research on computer use in Python and a universal architecture (Linux / macOS / Windows / browser): ecosystem state, model APIs, security, and integration paths for Open-Skydive.

## Security

- This repository contains **no API keys, tokens, or credentials**.
- Secrets are read from environment variables or stored encrypted at rest in `~/.open-skydive/open-skydive.db` using a locally generated master key; neither the database nor the master key belongs in version control (`.skydive/`, `.open-skydive/`, `.env`, keys, logs, and `node_modules/` are gitignored).
- Agent workspaces are local git repositories intended to stay on the machine; review their contents before sharing them anywhere.
