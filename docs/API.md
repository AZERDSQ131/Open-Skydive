# Open-Skydive HTTP API

Open-Skydive exposes a REST API with NDJSON streaming, Server-Sent Events (SSE), and a generated OpenAPI 3.1 document. The server binds to `127.0.0.1:4517` by default (`OPEN_SKYDIVE_HOST` / `OPEN_SKYDIVE_PORT`) and stores all state locally under `~/.open-skydive/`.

- **OpenAPI schema**: `GET /openapi.json` (always reflects the running server)
- **Health check**: `GET /health` → `{ "ok": true, "ts": ... }`
- **Service info**: `GET /` → name, version, links

## Authentication

Authentication is optional: when `OPEN_SKYDIVE_API_KEY` is set, every `/v1/*` route requires the key, sent either as `Authorization: Bearer <key>` or `x-api-key: <key>`. Public routes (`/`, `/health`, `/openapi.json`, and inbound webhooks) stay open.

```bash
curl -H "Authorization: Bearer $OPEN_SKYDIVE_API_KEY" http://127.0.0.1:4517/v1/agents
```

## Conventions

- Request and response bodies are JSON (`content-type: application/json`) unless noted (audio uploads, SSE, NDJSON).
- Errors use a stable shape: `{ "error": "message", "code": "error_code", "details": ... }` with the matching HTTP status (`400`, `401`, `403`, `404`, `405`, `409`, `413`, `422`, `429`, `500`, `502`, `503`).
- IDs are prefixed: agents `agt_...`, threads `thr_...`, messages `msg_...`, runs `run_...`, routines `rtn_...`, firings `fir_...`.
- List endpoints return `{ "data": [...] }` (some include pagination fields such as `total`, `limit`, `offset`, `hasMore`).
- CORS is permissive by default (`OPEN_SKYDIVE_CORS_ORIGIN=*`). `OPTIONS` preflight is answered automatically.

## Endpoints

### General

| Method | Path | Description |
|---|---|---|
| GET | `/` | Service info |
| GET | `/health` | Health check |
| GET | `/openapi.json` | OpenAPI 3.1 document (generated from routes) |

### System

| Method | Path | Description |
|---|---|---|
| GET | `/v1/status` | Service status: harness, transcription, counts, active runs |
| GET | `/v1/harnesses` | Harness connectivity status (OpenCode, mock) |
| GET | `/v1/models` | Models available in OpenCode (provider/model ids) |
| GET | `/v1/metrics` | Latency + throughput metrics |

### Agents

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents` | List agents |
| POST | `/v1/agents` | Create an agent (provisions its git-backed workspace) |
| GET | `/v1/agents/{id}` | Get an agent (persona, repo, skills, versions) |
| PATCH | `/v1/agents/{id}` | Update an agent (identity, persona, harness, model, settings, mcp) |
| DELETE | `/v1/agents/{id}` | Delete an agent and its data |
| GET | `/v1/agents/{id}/soul` | Read persona (soul.md) |
| PUT | `/v1/agents/{id}/soul` | Replace persona (soul.md) and commit it |
| GET | `/v1/agents/{id}/mcp` | Read MCP server configuration |
| PUT | `/v1/agents/{id}/mcp` | Replace MCP servers (synced into opencode.json) |

### Agent workspace (repo)

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents/{id}/repo/tree` | Agent workspace file tree |
| GET | `/v1/agents/{id}/repo/file` | Read a workspace file (?path=) |
| PUT | `/v1/agents/{id}/repo/file` | Write a workspace file (.memory, skills, tools, soul.md…) and commit |
| GET | `/v1/agents/{id}/repo/blob` | Read a workspace file at a given git version (?sha=&path=) |

### Skills

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents/{id}/skills` | List skills |
| GET | `/v1/agents/{id}/skills/{name}` | Get a skill (SKILL.md + files) |
| PUT | `/v1/agents/{id}/skills/{name}` | Create or update a skill (SKILL.md); auto-commits |
| DELETE | `/v1/agents/{id}/skills/{name}` | Delete a skill |

### Memory

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents/{id}/memory` | List memory files |
| GET | `/v1/agents/{id}/memory/search` | Full-text search in memory (SQLite FTS5) |
| GET | `/v1/agents/{id}/memory/file` | Read a memory file (?path=) |
| PUT | `/v1/agents/{id}/memory/file` | Write a memory file (indexed in FTS5 + committed) |
| DELETE | `/v1/agents/{id}/memory/file` | Delete a memory file |
| POST | `/v1/agents/{id}/memory/dream` | Start a memory reflection (dreaming) run |

### Secrets (write-only)

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents/{id}/secrets` | List agent secret names (values never returned) |
| PUT | `/v1/agents/{id}/secrets/{name}` | Set an agent secret (write-only, encrypted) |
| DELETE | `/v1/agents/{id}/secrets/{name}` | Delete an agent secret |
| GET | `/v1/secrets` | List global secret names |
| PUT | `/v1/secrets/{name}` | Set a global secret (e.g. MISTRAL_API_KEY) |
| DELETE | `/v1/secrets/{name}` | Delete a global secret |

### Workspace versions (git)

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents/{id}/versions` | Agent workspace version history (git log) |
| GET | `/v1/agents/{id}/versions/{sha}` | Diff of a version |
| POST | `/v1/agents/{id}/versions/{sha}/restore` | Restore the workspace to a past version |

### Threads, messages & runs

| Method | Path | Description |
|---|---|---|
| GET | `/v1/threads` | List threads (newest activity first) |
| POST | `/v1/threads` | Create a thread |
| GET | `/v1/threads/{id}` | Get a thread |
| PATCH | `/v1/threads/{id}` | Update thread (title, pinned, archived) |
| DELETE | `/v1/threads/{id}` | Delete a thread |
| GET | `/v1/threads/{id}/messages` | List messages (?limit=&before=&after=) |
| POST | `/v1/threads/{id}/messages` | Send a message. ?stream=1 → NDJSON event stream, ?wait=1 → wait for final result, default → 202 accepted |
| GET | `/v1/threads/{id}/messages/{mid}` | Get one message |
| POST | `/v1/threads/{id}/interrupt` | Interrupt the active run of a thread |
| POST | `/v1/threads/{id}/permissions/{requestId}` | Answer a permission request (allow / deny / always) |
| GET | `/v1/threads/{id}/runs` | List runs of a thread (latency, usage) |
| POST | `/v1/threads/{id}/delegate` | Delegate a task to another agent (subagent child thread, result posted back) |
| GET | `/v1/runs/{id}` | Get a run |

### Real-time events

| Method | Path | Description |
|---|---|---|
| GET | `/v1/events` | Workspace-wide SSE event stream |
| GET | `/v1/threads/{id}/events` | SSE stream for one thread (?since=<seq>, Last-Event-ID, ?follow=0, ?heartbeat=ms) |

### Routines

| Method | Path | Description |
|---|---|---|
| GET | `/v1/routines` | List routines |
| POST | `/v1/routines` | Create a routine (cron / every / at) |
| GET | `/v1/routines/{id}` | Get a routine |
| PATCH | `/v1/routines/{id}` | Update a routine |
| DELETE | `/v1/routines/{id}` | Delete a routine |
| POST | `/v1/routines/{id}/run` | Fire a routine right now |
| POST | `/v1/routines/{id}/pause` | Pause a routine |
| POST | `/v1/routines/{id}/resume` | Resume a routine |
| GET | `/v1/routines/{id}/runs` | Routine firing history |

### Activity feed

| Method | Path | Description |
|---|---|---|
| GET | `/v1/feed` | Workspace activity feed |

### Search

| Method | Path | Description |
|---|---|---|
| GET | `/v1/search` | Search messages, memory and skills (FTS5) |

### Inbound channels

| Method | Path | Description |
|---|---|---|
| POST | `/v1/channels/webhook/{agentRef}` | Inbound webhook channel: posts a message to an agent (/by id or @handle) |

### Audio transcription

| Method | Path | Description |
|---|---|---|
| GET | `/v1/audio/transcriptions/status` | Transcription status (Mistral configuration, models) |
| GET | `/v1/transcription/status` | Alias of /v1/audio/transcriptions/status |
| POST | `/v1/audio/transcriptions` | Transcribe audio with Mistral Voxtral. Body: multipart (file), raw audio/*, or JSON {audio: base64\|dataURL}. stream=true → SSE (transcription.text.delta / transcription.done) |

### Usage

| Method | Path | Description |
|---|---|---|
| GET | `/v1/agents/{id}/usage` | Agent usage (runs, tokens, cost, latency) |
| GET | `/v1/usage` | Workspace usage over the last N days |

## Sending messages: three modes

`POST /v1/threads/{id}/messages` accepts `{ "text": "...", "files": [{ "name", "url", "mime" }], "model", "metadata" }` and behaves according to query flags:

| Mode | Query | Response |
|---|---|---|
| **Accepted** (default) | — | `202` with `{ threadId, runId, userMessage, assistantMessageId, queued, ... }`; follow progress over SSE or polling. |
| **Wait** | `?wait=1` | `200` once the run finishes: `{ status, message, run, error, ... }`. |
| **NDJSON stream** | `?stream=1` | `200` `application/x-ndjson`: first line `{ "type": "accepted", ... }`, then one JSON line per thread event (`run.started`, `message.started`, `message.delta`, `message.completed`, `tool.started`, `tool.delta`, `tool.input`, `tool.completed`, `permission.requested`, `permission.resolved`, `usage`, ...), ending with `run.completed`, `run.failed`, or `run.interrupted`. |

If a run is already active on the thread, the new run is queued (`run.queued`) and starts automatically when the current one ends. Every mutation is published as a persisted thread event with a monotonically increasing `seq`.

Example — wait for a complete answer:

```bash
curl -s -X POST "http://127.0.0.1:4517/v1/threads/$THREAD_ID/messages?wait=1" \
  -H 'content-type: application/json' \
  -d '{"text":"Summarize the open tasks"}'
```

Example — follow a streamed run:

```bash
curl -N -X POST "http://127.0.0.1:4517/v1/threads/$THREAD_ID/messages?stream=1" \
  -H 'content-type: application/json' \
  -d '{"text":"Draft a reply"}'
```

## Real-time events (SSE)

### Thread stream — `GET /v1/threads/{id}/events`

- `?since=<seq>` replays persisted events after `seq` before switching to live events; `Last-Event-ID` is honored when `since` is absent.
- Without `since` the stream starts live (from the current head).
- `?follow=0` returns the replayed events and closes the response.
- `?heartbeat=<ms>` overrides the heartbeat interval (default `15000` ms); heartbeat comments (`: hb`) keep idle connections alive.
- Slow consumers with more than 4 MB buffered are disconnected; clients reconnect with `Last-Event-ID` and replay from SQLite.
- Frames use standard SSE format: `id: <seq>` + `data: <ThreadEvent JSON>`.

Thread event types include: `thread.created`, `thread.updated`, `thread.deleted`, `message.created`, `message.started`, `message.delta`, `message.completed`, `run.queued`, `run.started`, `run.completed`, `run.failed`, `run.interrupted`, `tool.started`, `tool.delta`, `tool.input`, `tool.completed`, `permission.requested`, `permission.resolved`, `usage`, `subagent.completed`.

### Workspace stream — `GET /v1/events`

A multiplexed stream of workspace-wide events. Filter with `?types=feed,agent,run,thread,routine` (prefix and suffix matching on event names; comma-separated). Global event types include `agent.created`, `agent.updated`, `agent.deleted`, `thread.created`, `thread.updated`, `thread.deleted`, `run.finished`, `routine.created`, `routine.updated`, `routine.deleted`, `routine.fired`, `routine.run.finished`, `subagent.completed`, and `feed`.

## Permissions and interruption

- `POST /v1/threads/{id}/permissions/{requestId}` with `{ "decision": "allow" | "deny" | "always" }` resolves a pending harness permission request (`404` if unknown). When the agent's `settings.autoApprove` is true (default), requests are approved automatically and resolved events carry `"auto": true`.
- `POST /v1/threads/{id}/interrupt` aborts the active run; the run finalizes as `interrupted` and queued messages continue.
- `POST /v1/threads/{id}/delegate` with `{ "agentId", "text", "title", "wait", "wake" }` runs another agent in a child `subagent` thread and posts its result back to the parent thread (optionally waking the parent with `wake: true`).

## Agents, workspaces, memory and skills

- Creating an agent provisions a git repository at `~/.open-skydive/agents/<id>/repo` containing `soul.md`, `dreaming.md`, `.memory/`, `skills/`, `tools/`, `mcp.config.json`, and generated `AGENTS.md` / `opencode.json`. Every update is committed automatically (`Skydive <agent@skydive.local>`).
- Workspace files: `GET /v1/agents/{id}/repo/tree`, `GET|PUT /v1/agents/{id}/repo/file?path=...`, `GET /v1/agents/{id}/repo/blob?sha=...&path=...`. Editable paths are limited to `soul.md`, `dreaming.md`, `mcp.config.json`, `index.ts`, `tools/README.md`, and files under `.memory/`, `skills/`, `tools/`.
- Memory files under `.memory/` are indexed in SQLite FTS5 (`GET /v1/agents/{id}/memory/search?q=...`). `POST /v1/agents/{id}/memory/dream` starts a reflection run using `dreaming.md`.
- Skills live in `skills/<name>/SKILL.md` with YAML frontmatter (`name`, `description`) and are mirrored into `AGENTS.md`.
- Versions: `GET /v1/agents/{id}/versions`, `GET /v1/agents/{id}/versions/{sha}` (diff + stat), `POST /v1/agents/{id}/versions/{sha}/restore`.
- Secrets are write-only: `PUT /v1/secrets/{name}` and `PUT /v1/agents/{id}/secrets/{name}` accept `{ "value": "..." }`; listings only return names and timestamps. Values are encrypted at rest with AES-256-GCM and injected as environment variables into runs.

## Routines

`POST /v1/routines` accepts `{ "agentId", "name", "prompt", "schedule", "timezone", "model", "enabled" }`:

- `schedule` can be a 5-field cron expression (`minute hour day-of-month month day-of-week`, names such as `mon`/`jan`, ranges, steps, lists), an interval (`15m`, `2h`, `1d`), or a one-shot ISO timestamp.
- A single timer targets the earliest `next_run_at` (no polling). Each firing creates a `routine` thread, submits the prompt as a run, and is recorded in `routine_firings`.
- On boot, overdue one-shot routines fire once; missed recurring slots are recorded as `missed` and skipped to the next occurrence.
- `POST /v1/routines/{id}/run` fires immediately; `pause` / `resume` toggle scheduling.

## Audio transcription

- `GET /v1/audio/transcriptions/status` reports whether Mistral (Voxtral) is configured, the key source (`env`, `vault`, `opencode`, or `none`), available models, limits, and formats.
- `POST /v1/audio/transcriptions` accepts:
  - `multipart/form-data` with a `file` field (plus optional `model`, `language`, `diarize`, `temperature`, `context_bias`, `timestamp_granularities`, `stream`),
  - raw `audio/*` body, or
  - JSON `{ "audio": "<base64 or data URL>", ... }`.
- Default model: `voxtral-mini-transcribe-3` (`voxtral-small-transcribe-3`, `voxtral-mini-latest` also available). Max upload size defaults to 100 MB (`OPEN_SKYDIVE_MAX_AUDIO_MB`).
- With `stream=true` the response is SSE with `transcription.text.delta` and `transcription.done` frames.
- The Mistral key is resolved from the environment (`OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY`), the encrypted vault (agent scope, then global), or the active Mistral credential connected in OpenCode.

## Configuration reference

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_SKYDIVE_HOST` | `127.0.0.1` | Bind host |
| `OPEN_SKYDIVE_PORT` / `PORT` | `4517` | Bind port |
| `OPEN_SKYDIVE_HOME` | `~/.open-skydive` | Data directory |
| `OPEN_SKYDIVE_API_KEY` | _(empty)_ | Bearer key for `/v1/*` |
| `OPEN_SKYDIVE_CORS_ORIGIN` | `*` | CORS origin |
| `OPEN_SKYDIVE_OPENCODE_URL` / `OPENCODE_SERVER_URL` | _(empty)_ | Explicit OpenCode server URL |
| `OPEN_SKYDIVE_OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` | _(empty)_ | Explicit OpenCode password |
| `OPEN_SKYDIVE_OPENCODE_SPAWN` | `1` | `0` disables managed OpenCode spawn |
| `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral key for transcription |
| `OPEN_SKYDIVE_MISTRAL_BASE_URL` | `https://api.mistral.ai` | Mistral API base URL |
| `OPEN_SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | Default transcription model |
| `OPEN_SKYDIVE_MAX_AUDIO_MB` | `100` | Max transcription upload size |
| `OPEN_SKYDIVE_TRANSCRIPTION_TIMEOUT_MS` | `180000` | Transcription timeout |
| `OPEN_SKYDIVE_DEBUG` | _(unset)_ | Log unhandled API errors |

Legacy `SKYDIVE_*` environment variable names are still accepted as fallbacks.
