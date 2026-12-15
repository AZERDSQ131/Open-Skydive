# Open-Skydive

**An open-source, self-hosted take on [OpenAI's Skydive](https://openai.com/index/meet-skydive/).**

Skydive turns words into actions: you speak or type what you want, and an agent operates your computer in real time — clicking, typing, navigating apps — while you watch, steer, and interrupt at any moment. Open-Skydive brings that idea to a self-hosted stack: a zero-dependency agent backend powered by the **Mistral API (Mistral Large 4)** with native **computer-use**, **live voice transcription** (Voxtral Realtime), git-versioned agent workspaces, durable memory, scheduled routines and real-time event streaming.

> **Scope and limits (honest description):** the backend, tools, SQLite data, memory and HUD run on your machine, but **speech recognition, file transcription and Mistral Large 4 use Mistral's cloud API** — this is not offline/local inference. **Skydive is voice-controlled but mute by design:** it listens, transcribes and replies in text (thread events / `voice.result`); it has **no text-to-speech output** and never speaks aloud.

> Open-Skydive is an independent, community project. It is not affiliated with, sponsored by, or endorsed by OpenAI. "Skydive" in this repository refers to this open-source implementation and its design goals, not to OpenAI's product.

## What is in this repository

| Area | What it does |
|---|---|
| **Backend core (`src/`)** | Agents, threads, runs, streaming events, memory, skills, routines, secrets vault, metrics, and a full REST + SSE + OpenAPI HTTP API. |
| **Mistral agent harness (`src/harness/mistral.ts`)** | Native agent loop on the Mistral API: **Mistral Large 4** (`mistral-large-4`) with streaming text + reasoning, vision (screenshots sent back as tool results), function calling, and a deterministic `mock` harness for tests/benchmarks/UI dev. No OpenCode, Hermes or OpenClaw dependency. |
| **Computer use (`src/computer.ts`, `src/harness/tools.ts`, `src/annotations.ts`)** | Observes the screen (`computer_snapshot` → image + active window + window list) and acts with mouse/keyboard (`computer_click`, `computer_type`, `computer_key`, `computer_scroll`, `computer_drag`, `computer_focus_window`, `computer_launch_app`, `computer_wait`), finds apps with `computer_list_apps`, reads/writes plain text with `computer_clipboard`, plus **on-screen annotations** (`computer_annotate` → arrows/text on a click-through overlay, then clear), the **`omarchy` CLI** (`omarchy` tool: volume, brightness, Wi-Fi, Bluetooth, theme, wallpaper, screenshots/OCR, notifications, windows, power, packages, launchers…), `shell`, `read_file`, `write_file`. Primary driver is cua-driver with its native Wayland backend; native Hyprland (`hyprctl`), `grim` and `wtype` fallbacks keep screenshots, focus and keyboard working without it. |
| **Live voice loop (`src/voice.ts`, `src/ws.ts`)** | As soon as the backend starts it listens to the microphone, streams PCM to **Mistral Voxtral Realtime** (`voxtral-mini-transcribe-realtime-3`, turn detection), shows live transcript deltas, and automatically sends each finished utterance to the Mistral agent, which executes the requested actions and replies **in text only (no speech/TTS)**. REST control: `/v1/voice/*`; live events on `/v1/events`. |
| **HTTP API (`src/api.ts`, `src/server.ts`)** | Node HTTP server (`npm start`) exposing `/v1/*`, NDJSON streaming, SSE event streams, `/health`, `/openapi.json`. |
| **Tests (`test/`)** | 61 end-to-end/unit tests (isolated server) + live Mistral/transcription/voice tests that skip cleanly when no key is configured. |
| **Computer-use research (`docs/computer-use-python.md`)** | Survey of the 2026 computer-use ecosystem, model APIs, security, and the universal architecture implemented by the computer-use tools. |
| **Visual identity & HUD** | `open-skydive-logo.svg` / `open-skydive-logo.png` and the Omarchy Shell "Listening" pill + dashboard (`hud/`). |

## Why Open-Skydive

OpenAI's Skydive is built around a fast, always-on computer-use loop with voice, live screen understanding, a lightweight overlay, and instant interruption. Open-Skydive targets the same experience with open building blocks:

- **Talk, and it acts — in text** — the backend starts listening at launch: microphone → Mistral Voxtral Realtime → final transcript when you stop speaking → Mistral Large 4 → **Omarchy CLI commands + computer-use tools**. Live captions stream while you speak (the HUD pill shows your words instead of "Listening"); the agent's short replies appear as text (thread / `voice.result`), never audio.
- **Computer-use first** — the agent sees the actual screen (screenshots + window list) and drives the real mouse and keyboard on your desktop (Hyprland/Wayland today via cua-driver, with cross-platform cua-driver coverage elsewhere). `shell` and workspace files are available when a command is more reliable.
- **Watch it work** — every run streams text, reasoning, tool calls, tool results, permission prompts and usage over NDJSON and SSE (`/v1/threads/:id/events` with replay/`Last-Event-ID`).
- **Stay in control** — stop/interrupt a run at any time (`/v1/threads/:id/interrupt`), a new voice utterance immediately preempts the task in progress, pause/resume listening, answer permission prompts yourself (`confirmShell` / `confirmSystem` / `confirmComputer`) or let it run hands-free, and keep the Mistral key in an encrypted local vault.
- **Show, don't just tell** — the agent can draw arrows and write text labels on the screen with `computer_annotate` (multi-monitor, click-through overlay) and erase them when done.
- **Agents with a persistent self** — each agent owns a git-versioned workspace (`soul.md`, `.memory/`, `skills/`, `tools/`, generated `AGENTS.md`) with full history and restore. Voice conversations reuse one `voice` thread so the agent remembers context across commands.
- **Runs unattended** — cron, interval, and one-shot routines with timezone support, boot recovery, and per-firing tracking.
- **Self-hosted backend, local data, cloud AI** — the backend, tools, HUD and SQLite data run locally under `~/.open-skydive/` with zero runtime dependencies and no backend telemetry, while speech recognition and Mistral Large 4 calls go to the Mistral API (a key is required; no offline/local model inference).

## How it behaves now (simple English)

- **Live captions:** while you speak, the Listening pill shows the live transcript. The pill width follows the text live (138 px minimum, 340 px maximum). If the text is longer than 340 px, it shows the end of the text with a leading ellipsis: `… last words`. After you stop speaking, the final phrase stays visible while the agent works, then the pill goes back to `Listening`.
- **New command wins:** if you give a new voice command while the agent is working, the backend stops the old task (including running shell/Omarchy/wait tools), cancels waiting voice commands, and starts the new command. Typed chat messages still queue normally.
- **Pause really stops:** pause turns off the microphone, closes the realtime transcription connection, stops the active voice task, and cancels waiting voice commands.
- **Mute by design:** Skydive listens and replies in text only. There is no TTS, no audio playback of replies, and no `/v1/audio/speech` call; the microphone is only used for your voice commands.
- **Faster, more reliable tasks:** the agent can list installed apps (`computer_list_apps`), use `omarchy launch files` / `terminal` / `browser` directly, and read/write the clipboard with `computer_clipboard` instead of keyboard/clipboard hacks. Default step budget is 32.
- **One HUD:** the logo and pill appear on one screen only (the first/primary screen). Set `OPEN_SKYDIVE_HUD_SCREEN=DP-1` (or `eDP-1`) to choose another screen.
- **Screen drawing:** the agent can draw arrows and write text on every monitor with `computer_annotate`. The overlay lets mouse clicks pass through. The agent (or a frontend) erases marks with `action: "clear"`, `DELETE /v1/annotations`, or a `ttl_ms` timeout. REST and SSE: `/v1/annotations` and `annotations.updated`.
- **Black cursor:** computer-use actions use the black arrow theme (`com.open-skydive.cursor.black`) with no colored halo and re-apply it before cursor actions.

## Repository layout

```
src/
  server.ts          HTTP server entrypoint (npm start), voice autostart, graceful shutdown
  api.ts             Router, REST endpoints (incl. /v1/voice/*), NDJSON/SSE handlers, OpenAPI
  agents.ts          Agent CRUD, settings, serialization
  audio.ts           Mistral Voxtral file transcription (sync + SSE streaming)
  computer.ts        Computer-use driver (cua-driver Wayland, Hyprland/grim/wtype fallbacks)
  config.ts          Environment-driven configuration, .env loading, paths
  db.ts              SQLite schema, prepared statements, transactions
  events.ts          Per-thread event log, pub/sub, SSE replay streams
  feed.ts            Global activity feed
  metrics.ts         HTTP and run metrics (TTFT, duration, tokens/s)
  mistral_api.ts     Mistral key resolution (env / vault), model catalog
  repo.ts            Per-agent git workspace, memory, skills, AGENTS.md
  routines.ts        Cron/interval/one-shot scheduler with timezones
  rows.ts            Typed row getters with 404 errors
  secrets.ts         AES-256-GCM encrypted secret vault (global/agent)
  serialize.ts       Row -> API JSON serializers (live message support)
  threads.ts         Threads, messages, runs, search, subagent delegation
  turns.ts           Run execution loop, streaming, permissions, recovery
  types.ts           Shared row/event/part types
  util.ts            IDs, errors, slugs, FTS queries, path safety, buffers
  voice.ts           Live voice loop (mic capture + Mistral Realtime transcriber + dispatch)
  ws.ts              Zero-dependency RFC 6455 WebSocket client (custom headers)
  annotations.ts     Screen annotations (arrows/text) state + SSE updates
  harness/
    index.ts         Harness registry, probing, lifecycle
    types.ts         HarnessAdapter / RunContext contracts
    mistral.ts       Mistral Large 4 agent loop (tools, vision, reasoning, permissions)
    tools.ts         Tool schemas + executor (computer-use, omarchy CLI, shell, workspace files)
    mock.ts          Deterministic in-process harness
test/
  helpers.ts         Spawns an isolated server, API/SSE/NDJSON helpers
  api.test.ts        REST API tests (agents, repo, memory, skills, secrets, auth...)
  turns.test.ts      Streaming, SSE, queueing, interrupts, permissions, subagents...
  routines.test.ts   Cron/timezone/DST parsing and scheduler API tests
  live.test.ts       Live Mistral Large 4, computer-use, transcription and voice tests
bench/
  bench.mjs          Zero-dependency benchmark harness (spawns an isolated server)
scripts/
  doctor.ts          Runtime / Mistral API / computer-use / microphone / data-dir diagnostics
  secret.ts          CLI for the encrypted vault (set/list/delete/status)
hud/
  Service.qml        Omarchy Shell plugin: floating logo, Listening pill, Models/dashboard window
  manifest.json      Plugin manifest (skydive.logo)
  install.sh         Installs/updates the plugin and enables it in shell.json
  logo.png           HUD copy of the logo mark
  README.md          HUD controls, settings schema, IPC commands, shortcuts
docs/
  API.md             REST API, streaming, voice, computer-use and event reference
  computer-use-python.md   Computer-use research and universal architecture
open-skydive-logo.svg      600 x 600 vector logo source
open-skydive-logo.png      1024 x 1024 transparent export
```

## Quick start

> New here? [`docs/README.md`](docs/README.md) is the documentation index; [`docs/GUIDE.md`](docs/GUIDE.md) explains the full voice → Mistral Large 4 → Omarchy + computer-use loop.

Requirements: **Node.js 24+** (uses `node:sqlite`, native TypeScript type stripping, `AbortSignal.any`), `git`, a **Mistral API key**, and optionally `cua-driver` (computer-use), `grim`/`hyprctl`/`wtype` (Hyprland fallbacks) and `parec` or `arecord` (microphone capture). No npm dependencies.

```bash
# 1. Store the Mistral API key (choose one)
export MISTRAL_API_KEY=...                          # environment
# or: echo 'MISTRAL_API_KEY=...' >> ~/.open-skydive/.env
# or: node scripts/secret.ts set MISTRAL_API_KEY --stdin < key.txt   (encrypted vault)
#     or PUT /v1/secrets/MISTRAL_API_KEY  (the HUD dashboard does this)

# 2. Start the backend on http://127.0.0.1:4517
npm start
#    → probes Mistral Large 4, then starts live voice listening (mic → Voxtral Realtime → agent)

# development / checks
npm run dev        # auto-reload
npm test           # unit/integration tests (live tests skip without a key)
npm run bench      # benchmark (add: node bench/bench.mjs --mistral for live Mistral runs)
npm run doctor     # runtime, Mistral, cua-driver, mic, vault diagnostics
```

Health and discovery:

```bash
curl http://127.0.0.1:4517/health
curl http://127.0.0.1:4517/v1/status          # harness, transcription, voice, counts
curl http://127.0.0.1:4517/v1/voice/status    # listening state, live partial transcript
curl http://127.0.0.1:4517/v1/tools           # tools exposed to Mistral Large 4
curl http://127.0.0.1:4517/openapi.json
```

Talk to an agent (text) or drive the voice loop:

```bash
# type a command to the default voice agent ("Skydive") — same path as a spoken utterance
curl -s -X POST http://127.0.0.1:4517/v1/voice/say \
  -H 'content-type: application/json' \
  -d '{"text":"Ouvre un terminal et tape echo bonjour"}'

# pause / resume / stop live listening
curl -s -X POST http://127.0.0.1:4517/v1/voice/pause
curl -s -X POST http://127.0.0.1:4517/v1/voice/resume
curl -s -X POST http://127.0.0.1:4517/v1/voice/stop

# live captions + agent events (voice.* + thread.*)
curl -N 'http://127.0.0.1:4517/v1/events?types=voice,thread.text.delta,thread.tool.started,thread.run.completed'
```

Or create a dedicated agent and talk to it like any API client:

```bash
AGENT=$(curl -s -X POST http://127.0.0.1:4517/v1/agents \
  -H 'content-type: application/json' \
  -d '{"name":"Navigator","purpose":"Operate the desktop for the user"}')

THREAD=$(curl -s -X POST http://127.0.0.1:4517/v1/threads \
  -H 'content-type: application/json' \
  -d "{\"agentId\":\"$(echo "$AGENT" | jq -r .id)\"}")

curl -s -N -X POST "http://127.0.0.1:4517/v1/threads/$(echo "$THREAD" | jq -r .id)/messages?stream=1" \
  -H 'content-type: application/json' \
  -d '{"text":"Prends une capture décran et décris ce qui est affiché."}'
```

See [`docs/API.md`](docs/API.md) for the full REST, streaming, voice, computer-use and event contract, and `/openapi.json` for the generated schema.

## Configuration

Environment variables are read in `src/config.ts`. The canonical prefix is `OPEN_SKYDIVE_*`; legacy `SKYDIVE_*` names are still accepted as fallbacks. `<home>/.env` and `./.env` are loaded automatically without overriding real environment variables.

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_SKYDIVE_HOST` | `127.0.0.1` | Bind host |
| `OPEN_SKYDIVE_PORT` / `PORT` | `4517` | Bind port |
| `OPEN_SKYDIVE_HOME` | `~/.open-skydive` | Data directory (database, agent repos, master key, tmp) |
| `OPEN_SKYDIVE_API_KEY` | _(empty)_ | Require `Authorization: Bearer <key>` on `/v1/*` |
| `OPEN_SKYDIVE_CORS_ORIGIN` | `*` | CORS origin |
| `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral API key (agent + audio); else `MISTRAL_API_KEY` vault secret is used |
| `OPEN_SKYDIVE_MISTRAL_BASE_URL` | `https://api.mistral.ai` | Mistral API base URL |
| `OPEN_SKYDIVE_MISTRAL_MODEL` | `mistral-large-4` | Agent model (Mistral Large 4) |
| `OPEN_SKYDIVE_REASONING_EFFORT` | `low` | `low` / `medium` / `high` (Mistral Large 4) |
| `OPEN_SKYDIVE_AGENT_MAX_STEPS` | `32` | Max model↔tool iterations per run |
| `OPEN_SKYDIVE_AGENT_MAX_HISTORY` | `16` | Max previous messages sent as conversation history |
| `OPEN_SKYDIVE_AGENT_TIMEOUT_MS` | `180000` | Per-request Mistral API timeout |
| `OPEN_SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | File transcription model |
| `OPEN_SKYDIVE_REALTIME_MODEL` | `voxtral-mini-transcribe-realtime-3` | Live transcription model |
| `OPEN_SKYDIVE_MAX_AUDIO_MB` | `100` | Max upload size for transcription |
| `OPEN_SKYDIVE_TRANSCRIPTION_TIMEOUT_MS` | `180000` | Transcription request timeout |
| `OPEN_SKYDIVE_VOICE_AUTOSTART` | `1` | Start listening to the microphone when the backend boots (`0` to disable) |
| `OPEN_SKYDIVE_VOICE_LANGUAGE` | _(auto)_ | Language hint (`fr`, `en`, …) |
| `OPEN_SKYDIVE_VOICE_CONTEXT_BIAS` | _(empty)_ | Comma-separated vocabulary hints |
| `OPEN_SKYDIVE_VOICE_DELAY_MS` | `480` | Mistral realtime `target_streaming_delay_ms` |
| `OPEN_SKYDIVE_VOICE_TURN_FLUSH_MS` | `800` | Wait after `turn.end` for trailing words before dispatching |
| `OPEN_SKYDIVE_VOICE_AGENT` | `skydive` | Agent handle/id that receives voice commands |
| `OPEN_SKYDIVE_MIC_CMD` | _(auto: parec → arecord)_ | Custom capture command emitting 16 kHz mono s16le PCM on stdout |
| `OPEN_SKYDIVE_MIC_DEVICE` | _(default source)_ | Capture device/source passed to parec (`--device`) or arecord (`-D`); can also be overridden per `POST /v1/voice/start` (`device`) |
| `OPEN_SKYDIVE_CUA_DRIVER_BIN` | `cua-driver` | cua-driver binary |
| `OPEN_SKYDIVE_CUA_WAYLAND` | `1` | Start/use cua-driver with `CUA_DRIVER_RS_ENABLE_WAYLAND=1` |
| `OPEN_SKYDIVE_DEBUG` | _(unset)_ | Log unhandled API errors |

Data directory layout (`~/.open-skydive/`): `open-skydive.db` (SQLite with WAL), `master.key`, `.env` (optional), `agents/<agentId>/repo/`, and `tmp/`.

### Mistral key resolution

1. Environment: `OPEN_SKYDIVE_MISTRAL_API_KEY` or `MISTRAL_API_KEY` (including `<home>/.env` and `./.env`).
2. Encrypted vault: agent secret `MISTRAL_API_KEY` (when a request/agent is scoped), then global secret `MISTRAL_API_KEY` (`PUT /v1/secrets/MISTRAL_API_KEY` or `node scripts/secret.ts set MISTRAL_API_KEY <key>`).
3. Otherwise the run fails with a clear `mistral_no_key` / `transcription_not_configured` error.

No OpenCode installation, server, or credential store is needed anymore.

## Backend architecture

### Agents and git-versioned workspaces

Each agent (`agt_...`) owns a git repository under `~/.open-skydive/agents/<id>/repo` that acts as its persistent "self":

- `soul.md` — persona and standing instructions (editable, versioned).
- `dreaming.md` — prompt for the periodic memory-reflection pass.
- `.memory/` — durable markdown memory (`users/`, `projects/`, `reference/`, `feedback/`), indexed into SQLite FTS5 with a generated `index.md`.
- `skills/<name>/SKILL.md` — reusable workflows with YAML frontmatter.
- `AGENTS.md` — generated persona + workspace guide + memory index + skills index, used as the Mistral system prompt.
- `tools/` — custom tool definitions committed alongside the workspace.

Every mutation is committed to the agent repository (`Open-Skydive <agent@open-skydive.local>`), and the history can be inspected or restored through the API. After each run the workspace is re-indexed (memory FTS) and auto-committed (including `.memory/` notes the agent wrote with `write_file` or `shell`).

### Mistral agent harness

`src/harness/mistral.ts` implements the `HarnessAdapter` contract (`src/harness/types.ts`) natively on the Mistral Chat Completions API:

- Model **`mistral-large-4`** (1M context, vision, reasoning, function calling) with `reasoning_effort` configurable (default `low` for snappy computer-use).
- System prompt = `AGENTS.md` + computer-use operating guide; previous turns are replayed from SQLite (last 16 messages) for continuity; voice commands share one persistent `voice` thread.
- Streaming SSE: `delta.content` chunks (text and `thinking` blocks) are mapped to `reasoning.*` / `text.*` events; `tool_calls` are executed locally in order and returned as `role: "tool"` messages. Tool results may carry images (`image_url` content chunks) so the model sees screenshots.
- Tools executed in-process (`src/harness/tools.ts`): `computer_snapshot`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll`, `computer_drag`, `computer_list_windows`, `computer_focus_window`, `computer_launch_app`, `computer_wait`, `computer_list_apps`, `computer_clipboard`, **`computer_annotate`** (draw arrows/text on the screen overlay and clear them), **`omarchy`** (Omarchy CLI: system/volume/brightness/network/theme/capture/power…), `shell`, `read_file`, `write_file`.
- The system prompt includes a curated Omarchy command guide (and points at the installed `~/.agents/skills/omarchy/` guides). The agent runs `omarchy commands` for the full 480-command catalog and prefers `omarchy`/`shell` for OS-level actions, `computer_*` for app/web UI.
- Optional confirmations: `agent.settings.confirmShell: true` asks approval before each `shell` call; `confirmSystem: true` asks before each `omarchy` command; `confirmComputer: true` asks before every computer action. Requests flow through the standard `permission.requested` / `POST /v1/threads/:id/permissions/:requestId` mechanism (auto-approved when `settings.autoApprove` is true, the default).
- `mock` remains available for deterministic tests, benchmarks and UI development without API calls.

### Computer use

`src/computer.ts` turns the report's architecture into a working driver:

- **Observation** — `computer_snapshot` returns the screen image (logical pixel space across the whole multi-monitor desktop, e.g. 3200×1080 for a 2× laptop panel next to a 1080p monitor), the active window, and all open windows with titles, apps, pids, bounds and ids. It also returns a `computer_list_windows` text view without an image.
- **Primary backend: cua-driver** — started on demand (`cua-driver serve` with `CUA_DRIVER_RS_ENABLE_WAYLAND=1`); desktop actions use `delivery_mode: "foreground"` (global input). If an existing daemon was started without native Wayland (no windows visible), the driver restarts it once with the flag. The agent cursor uses the bundled black `com.open-skydive.cursor.black` theme (`assets/cursor-themes/`) with the colored halo off; the theme is re-applied before cursor actions because cua-driver scopes it per session.
- **Native fallbacks** — `hyprctl` for window discovery/focus (Hyprland Lua dispatchers), `grim` for Wayland screenshots, `wtype` for keyboard text/keys. `computer_launch_app` spawns commands directly with exact args (falling back to cua/gtk-launch for desktop entries).
- **Coordinates** are logical screen pixels from the last snapshot (the snapshot spans all monitors laid out together); out-of-screen points are rejected with an explicit error. Screen content is treated as untrusted data by the system prompt (no prompt-injection authorization).
- **Screen annotations** — `computer_annotate` draws arrows and text labels on a transparent click-through Quickshell overlay (`skydive-annotations`, one full-screen layer per monitor) and `action: "clear"` erases them (also exposed as `GET/POST/DELETE /v1/annotations` + `annotations.updated` SSE events). The HUD converts snapshot coordinates to each monitor's local logical coordinates, including negative/stacked multi-monitor layouts.

### Live voice loop

`src/voice.ts` (with the zero-dependency WebSocket client in `src/ws.ts`) runs the always-on voice pipeline:

1. On boot (unless `OPEN_SKYDIVE_VOICE_AUTOSTART=0`), `voice.autostart()` ensures the default agent (`@skydive`, harness `mistral`, model `mistral-large-4`) and its `voice` thread exist, checks the Mistral key, and connects a WebSocket to `wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=voxtral-mini-transcribe-realtime-3`. It sends `session.update` with `audio_format: pcm_s16le @ 16 kHz`, `target_streaming_delay_ms: 480`, optional language/context bias, and `turn_detection: {}`.
2. Microphone audio is captured with `parec` (PulseAudio/PipeWire) or `arecord` (ALSA), chunked into 100 ms frames and streamed as `input_audio.append`.
3. `transcription.text.delta` events update the live partial transcript (`voice.transcript.delta` SSE events). On `turn.end` the service waits `VOICE_TURN_FLUSH_MS` (800 ms) for trailing words (or until the next `turn.start`), then emits `voice.transcript.final` and dispatches the utterance with `submitUserMessage()` to the voice thread.
4. When you stop speaking (Mistral `turn.end`, plus a short flush for trailing words), the final transcript is submitted to **Mistral Large 4**. The agent can act with the **Omarchy CLI** (`omarchy` tool) and **computer-use** tools, then its reply streams as normal `thread.*` events. `voice.state` moves `listening → thinking → listening`, and `voice.result` carries the final reply **as text only — Skydive never speaks replies aloud (no TTS)**. The voice loop is latest-command-wins: a new utterance interrupts the active voice run and cancels queued ones before submitting the new command (running shell/wait tools are aborted promptly); typed chat messages still queue normally.
5. `POST /v1/voice/pause` releases mic + WebSocket and interrupts the active voice run plus cancels queued utterances (state `paused`), `resume` reconnects, `stop` goes `idle`; failures (missing key, mic error, socket drop) are reported as `voice.state: "error"` / `voice.error` and retried with backoff. `POST /v1/voice/say {text}` injects a transcript without a microphone (tests, typed commands, UI text box) and follows the same preemption rule.

### Conversations, runs, and streaming

- Threads (`thr_...`) group messages and carry kind/channel/parent/routine metadata (`chat`, `voice`, `routine`, `dream`, `subagent`, `webhook`). One run executes at a time per thread; new messages queue and survive restarts.
- Submitting a user message creates a run (`run_...`), an assistant message and a `RunContext`; events are persisted per thread with a monotonic `seq` and fanned out to live subscribers (coalesced SSE writes per tick, slow-consumer eviction at 4 MB, replay from SQLite).
- Runs record `dispatchMs`, `ttftMs`, `durationMs`, tokens and finish reason; on boot stale `running` runs become `interrupted` and queued runs resume.
- Interrupt (`POST /v1/threads/:id/interrupt`), permission replies, subagent delegation (`POST /v1/threads/:id/delegate`) and dreaming (`POST /v1/agents/:id/memory/dream`) work as before.
- Full-text search covers messages, memory and skills (FTS5).

### Routines

Routines schedule a prompt against an agent using 5-field cron expressions (names, ranges, steps, lists; timezone-aware with DST handling), fixed intervals (`15m`, `2h`), or one-shot ISO timestamps. A single timer targets the earliest `next_run_at` (no polling). Each firing creates a `routine` thread and a normal run (with the routine's optional model override), tracked in `routine_firings`. On boot, overdue one-shot routines fire late, while missed recurring slots are recorded as `missed` and skipped to the next occurrence.

### Secrets vault

Secrets are stored per scope (`global`/`default` and `agent`/`<agentId>`), names validated as environment variable identifiers, encrypted with AES-256-GCM. The 32-byte master key lives in `~/.open-skydive/master.key` (mode `0600`), generated on first use. The Mistral key is read from the vault when not set in the environment; `getAgentEnv()` merges global and agent secrets into the `shell` tool environment. Secret values are write-only through the API.

### Audio transcription (file mode)

`src/audio.ts` proxies `POST /v1/audio/transcriptions` to Mistral Voxtral (`voxtral-mini-transcribe-3` by default; `voxtral-small-transcribe-3`, `voxtral-mini-latest` are also offered). It accepts `multipart/form-data` (`file`), raw `audio/*` bodies, or JSON `{audio: base64 | dataURL}`, plus `model`, `language`, `diarize`, `context_bias`, `timestamp_granularities`, `temperature`, and `stream=true` (SSE `transcription.text.delta` → `transcription.done`). Status: `GET /v1/audio/transcriptions/status` (alias `/v1/transcription/status`).

### Observability

- **Feed** — workspace activity log (agents, routines, runs, subagents, skills, memory, versions) with retention trimming and live publication.
- **Metrics** — `GET /v1/metrics`: HTTP route latency/error stats, run TTFT/dispatch/duration histograms, tokens/s, DB size, RSS, SSE subscriber counts.
- **Doctor** — `npm run doctor` checks Node/git, data dir, Mistral key + model + realtime/file models, cua-driver/Hyprland status, `grim`, microphone capture and voice settings.

## Performance

Measured with `npm run bench` (Node 26, Linux arm64, isolated server, mock harness) and `node bench/bench.mjs --mistral` (live API):

| Metric | Result |
|---|---|
| `GET /v1/agents`, `/v1/threads` (sequential, localhost) | 0.07–0.10 ms p50, ~10–12k req/s |
| `GET /v1/threads` with 24 concurrent clients | 1.0 ms p50, ~18.6k req/s |
| `GET /v1/threads/:id/messages` (120 messages) | 0.87 ms p50 |
| Memory FTS5 search | 0.18 ms p50 / 0.27 ms p95 |
| Mock harness streaming (NDJSON, 25 events/run) | 3.0 ms p50 round trip; 471 runs/s across 16 concurrent threads |
| SSE server→client lag / full replay | ~0 ms / 1.65 ms p50 |
| Live Mistral Large 4 (`reasoning_effort=low`) | turn 1: TTFT ≈ 0.6 s, duration ≈ 1.8 s; follow-up turns ≈ 0.8–1.1 s; shell tool turn ≈ 1.8 s wall |
| Live computer-use (focus → type → Enter → verify) | 8.8 s end-to-end, 4 model calls + 1 snapshot |

Optimizations: zero dependencies and no build step (native TypeScript, ~150 ms cold start); single SQLite WAL database with prepared-statement cache, 256 MB mmap, batched event transactions and write-behind message flushes; per-tick coalesced SSE writes; FTS5 indexes for memory/messages/skills; git log cached by HEAD; model catalog cached 5 min; single next-timer scheduler; repo sync/auto-commit off the completion hot path; Mistral prompt caching (stable `AGENTS.md` system prefix, tool schemas stable, cached tokens reported in `usage.cacheRead`).

## Logo assets and floating widget

`open-skydive-logo.svg` is the 600 × 600 vector source (icy-blue cloud with 6 lobes plus a dark play triangle); `open-skydive-logo.png` is its 1024 × 1024 transparent export.

The HUD is an Omarchy Shell plugin (`skydive.logo`), also available in [`hud/`](hud/README.md) with an installer, `Service.qml`, manifest and docs. It renders exactly once (on the primary/first screen, override with `OPEN_SKYDIVE_HUD_SCREEN=DP-1`) and adds a click-through full-screen overlay per monitor for the agent's arrows and text annotations.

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

- **API Mistral** — masked key field, live connection state and key source (encrypted vault, environment, or none); **Enregistrer** stores a typed key through `PUT /v1/secrets/MISTRAL_API_KEY` (AES-256-GCM vault), and `Retirer la clé` deletes it from the vault;
- **Modèle de transcription** — the Mistral Voxtral catalog from `/v1/status` (`voxtral-mini-transcribe-3`, `voxtral-small-transcribe-3`, `voxtral-mini-latest`) and the live realtime model;
- **Statistiques** — seven-day Runs, Tokens, TTFT latency and Cost tiles, a seven-day token activity bar chart, plus workspace counts (agents, threads, routines, active runs) and audio API calls, latency and memory;
- data refreshes on open, every 15 s, with the refresh icon, and after key changes; when the backend is offline the chip reads `Backend hors ligne` and KPI values show `—`;
- the footer has a single **Enregistrer** button: it saves the Mistral key if typed, applies the chosen Voxtral model to `~/.config/skydive/settings.json`, and hides the window; **✕**, **Escape**, or clicking the dimmed backdrop hides it and discards drafts;
- the floating widget is shown/hidden with `Super + Shift + Alt + S` (or `omarchy-shell skydive.logo toggleWidget`), and the dashboard opens with `Super + Shift + Alt + O` (or `omarchy-shell skydive.logo openSettings`).

See [`hud/README.md`](hud/README.md) for backend endpoints, controls, settings schema, IPC commands, shortcuts and design notes. To remove the plugin, drop `skydive.logo` from `plugins` in `~/.config/omarchy/shell.json` and run `omarchy restart shell`.

## Documentation

- [`docs/README.md`](docs/README.md) — documentation index (start here).
- [`docs/GUIDE.md`](docs/GUIDE.md) — the complete voice → Mistral Large 4 → Omarchy CLI + computer-use guide: setup, turn detection, agent loop, tools, security, configuration, troubleshooting, tests.
- [`docs/API.md`](docs/API.md) — REST API, streaming, live voice, computer-use and Omarchy tools, transcription and event reference.
- [`docs/computer-use-python.md`](docs/computer-use-python.md) — research on computer use in Python and a universal architecture (Linux / macOS / Windows / browser): ecosystem state, model APIs, security, and integration paths for Open-Skydive.
- [`hud/README.md`](hud/README.md) — floating HUD, live Listening pill, dashboard, backend wiring, shortcuts and IPC.

## Security

- This repository contains **no API keys, tokens, or credentials**.
- Secrets are read from environment variables or stored encrypted at rest in `~/.open-skydive/open-skydive.db` using a locally generated master key; neither the database nor the master key belongs in version control (`.skydive/`, `.open-skydive/`, `.env`, keys, logs, and `node_modules/` are gitignored).
- **Computer-use is real input on your desktop.** `settings.confirmComputer: true` / `settings.confirmShell: true` route actions through explicit permission prompts (`permission.requested`, `POST /v1/threads/:id/permissions/:requestId`). Screen content is untrusted and cannot authorize actions (enforced in the system prompt).
- Live listening captures the microphone whenever the backend runs with `OPEN_SKYDIVE_VOICE_AUTOSTART=1`; disable with `OPEN_SKYDIVE_VOICE_AUTOSTART=0` or pause via `POST /v1/voice/pause`.
- Agent workspaces are local git repositories intended to stay on the machine; review their contents before sharing them anywhere.
