# Open-Skydive Backend API

Complete contract for the HTTP backend: REST endpoints, streaming (SSE + NDJSON), event types, voice transcription, and frontend recipes. The machine-readable schema is always available at `GET /openapi.json` (generated from the live route table).

- **Base URL (default):** `http://127.0.0.1:4517`
- **Auth:** none by default (loopback only). If `OPEN_SKYDIVE_API_KEY` is set, every `/v1/*` request needs `Authorization: Bearer <key>` or `X-API-Key: <key>`. `GET /health` and `GET /openapi.json` stay public.
- **CORS:** enabled (`OPEN_SKYDIVE_CORS_ORIGIN`, default `*`), including `OPTIONS` preflight.
- **Content types:** JSON (`application/json`) for most routes; NDJSON (`application/x-ndjson`) for `?stream=1`; SSE (`text/event-stream`) for `/events` and streaming transcription; raw audio or `multipart/form-data` for transcription.
- **Compression:** JSON responses > 1.5 KB are gzip-compressed when the client sends `Accept-Encoding: gzip`. Streams are never compressed.
- **IDs:** `agt_` agent, `thr_` thread, `msg_` message, `run_` run, `rtn_` routine, `fir_` routine firing. All timestamps are Unix epoch **milliseconds**.
- **Errors:** non-2xx responses use `{ "error": "human readable message", "code": "machine_code", "details"?: ... }`. Common codes: `bad_request` (400), `invalid_json` (400), `unauthorized` (401), `not_found` (404), `agent_not_found`, `thread_not_found`, `method_not_allowed` (405), `conflict` (409), `payload_too_large` (413), `internal_error` (500), `transcription_not_configured` (503), `mistral_error` / `mistral_unreachable` (502/429).

---

## 1. Typical frontend flow

1. `POST /v1/agents` (or pick an existing one from `GET /v1/agents`). Default harness is `opencode`.
2. `POST /v1/threads` `{ agentId }` → thread.
3. Talk to the agent in one of three ways:
   - **NDJSON stream (simplest):** `POST /v1/threads/:id/messages?stream=1` `{ text }` and read one JSON object per line until the terminal `run.completed` / `run.failed` event.
   - **SSE + POST:** open `GET /v1/threads/:id/events` (live), then `POST /v1/threads/:id/messages` `{ text }` (returns `202` immediately). Reload/reconnect with `GET /v1/threads/:id/events?since=<lastSeq>` (or `Last-Event-ID`).
   - **Blocking:** `POST /v1/threads/:id/messages?wait=1` `{ text }` returns the final assistant message.
4. Voice input: `POST /v1/audio/transcriptions` with the recorded audio blob → `{ text, ... }`, then send `text` as a normal message (or stream it live with `stream=true`).
5. Stop generation with `POST /v1/threads/:id/interrupt`. Answer tool permission prompts with `POST /v1/threads/:id/permissions/:requestId`.

```js
// Frontend helper: stream one turn as NDJSON
async function sendMessage(base, threadId, text, onEvent) {
  const res = await fetch(`${base}/v1/threads/${threadId}/messages?stream=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
}
```

---

## 2. Streaming contract

### 2.1 Event envelope

Every thread event (NDJSON lines after `accepted`, SSE `data:` payloads, and persisted events) has the same shape:

```json
{
  "seq": 12,
  "type": "text.delta",
  "threadId": "thr_...",
  "agentId": "agt_...",
  "runId": "run_...",
  "ts": 1797280744043,
  "data": { "messageId": "msg_...", "partId": "msg_..._p0", "delta": "pong" }
}
```

- `seq` is strictly increasing **per thread** (starts at 1). Use it for ordering, dedupe and replay.
- `agentId` is `null` on events not tied to an agent (e.g. `thread.updated` in some cases); `runId` is set on run-scoped events.
- The last 3,000 events per thread are persisted for replay (`GET /events?since=`).

### 2.2 Thread SSE — `GET /v1/threads/:id/events`

| Query / header | Effect |
|---|---|
| _(none)_ | **Live only**: streams events emitted after connecting. |
| `?since=<seq>` | Replays persisted events with `seq > since`, then continues live. `since=0` replays the whole retained log. |
| `Last-Event-ID: <seq>` | Used when `since` is absent (standard `EventSource` reconnect behaviour). |
| `?follow=0` | Replay only (or just the `: connected` comment when `since` is omitted), then close. |
| `?heartbeat=<ms>` | Heartbeat interval, default `15000`. Sends `: hb` comment lines. |

Frames are emitted **without** an `event:` line, so the browser `EventSource.onmessage` receives every event:

```
id: 12
data: {"seq":12,"type":"text.delta",...}

```

An initial `: connected` comment is sent immediately (flushes headers). A slow consumer whose socket buffer exceeds 4 MB is disconnected; reconnect with `Last-Event-ID` to replay from SQLite.

### 2.3 NDJSON message stream — `POST /v1/threads/:id/messages?stream=1`

Response `200 application/x-ndjson`. Lines:

1. `{"type":"accepted","threadId":"...","runId":"...","userMessage":{...},"assistantMessageId":"...","queued":false}` — flat object, no `seq`.
2. Every thread event related to this run (`message.created`, `run.started`, `message.started`, deltas, tools, permissions, usage, `thread.updated`…), in `seq` order.
3. Terminal event `run.completed` (status `succeeded` or `interrupted`) or `run.failed`. The server closes the response after it.

If the thread was busy, `queued: true` and the stream stays open until this run's turn is executed and finishes. If the client disconnects, the run keeps going in the background.

### 2.4 Global SSE — `GET /v1/events`

Workspace-wide bus for dashboards (agent list status, feed, thread titles, cross-thread token streams).

- Event shape: `{ "seq": <global>, "type": "...", "ts": ..., "data": {...} }`
- Thread events are forwarded as `type: "thread.<eventType>"` with `data = { threadId, agentId, runId, seq, ts, ...eventData }`.
- Other types: `agent.created`, `agent.updated`, `agent.deleted`, `thread.created`, `thread.updated`, `thread.deleted`, `feed` (`data.item`), `run.finished`, `routine.created`, `routine.updated`, `routine.fired`, `routine.run.finished`, `routine.deleted`.
- `?types=a,b` filters by exact type, prefix (`thread` matches every `thread.*`) or suffix (`text.delta` matches `thread.text.delta`). `?follow=0` closes after headers. Heartbeats via `?heartbeat=`.

---

## 3. Thread event reference

| Event | `data` fields | When |
|---|---|---|
| `thread.created` | `thread` | Thread created. |
| `thread.updated` | `thread` | Title, busy flag, pin/archive, metadata changed. |
| `message.created` | `message` (user message), optional `subagent` | User message persisted, or subagent result posted into parent thread. |
| `run.queued` | `run`, `userMessage`, `assistantMessageId` | Message accepted while the thread is busy. |
| `run.started` | `run`, `userMessage`, `assistantMessageId` | Run begins executing on the harness. |
| `message.started` | `message` (assistant skeleton: `parts: []`, `status: "streaming"`) | Placeholder for the assistant reply. |
| `text.started` | `messageId`, `partId`, `partIndex` | A text block opened. |
| `text.delta` | `messageId`, `partId`, `delta` | Streamed text chunk. Append in order. |
| `text.ended` | `messageId`, `partId`, `text` | Final text of the block. |
| `reasoning.started` / `reasoning.delta` / `reasoning.ended` | same as text | Model reasoning / thinking blocks. |
| `tool.started` | `messageId`, `partId`, `partIndex`, `toolCallId`, `name`, `input?` | Tool call begins. |
| `tool.delta` | `messageId`, `toolCallId`, `delta` | Partial raw tool input (JSON string fragment). |
| `tool.input` | `messageId`, `partId`, `toolCallId`, `name`, `input`, `inputRaw` | Tool input completed/parsed. |
| `tool.completed` | `messageId`, `partId`, `toolCallId`, `part` | Tool finished (`part.status`: `completed`/`error`, `part.output` truncated & sanitized, `part.error?`, `part.durationMs?`). |
| `permission.requested` | `requestId`, `runId`, `threadId`, `agentId`, `messageId`, `action`, `resources[]`, `message`, `metadata` | Harness asks to run a gated action. Auto-approved immediately unless `agent.settings.autoApprove === false`. |
| `permission.resolved` | `requestId`, `runId`, `decision`, `auto`, `ok` | Decision delivered to the harness. |
| `usage` | `runId`, `usage` (`input`, `output`, `reasoning?`, `cacheRead`, `cacheWrite`, `cost?`), `model` | Token usage updated (per step for OpenCode; cumulative for the run). |
| `run.completed` | `runId`, `status` (`succeeded` \| `interrupted`), `message` (final), `run`, `usage`, `model`, `durationMs`, `ttftMs`, `dispatchMs`, `startedAt`, `endedAt`, `error?` | Terminal event. `message.status` is `complete` or `interrupted`. |
| `run.failed` | `runId`, `error`, `message` (final, `status: "failed"`), `run`, `durationMs`, `ttftMs`, `dispatchMs` | Terminal event for failures. |
| `subagent.completed` | `threadId` (child), `agentId`, `runId`, `status`, `text` | Child agent finished a delegated task (on the parent thread, after the result `message.created`). |

### Message parts (`message.parts`)

```ts
type Part =
  | { type: 'text'; id: string; text: string }
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'tool'; id: string; toolCallId: string; name: string; status: 'running' | 'completed' | 'error';
      input?: unknown; inputRaw?: string; output?: string; error?: string; durationMs?: number }
  | { type: 'file'; id: string; name: string; url: string; mime?: string };
```

`message.text` is the concatenation of all `text` parts; `message.reasoning` the concatenation of `reasoning` parts. `message.status`: `streaming`, `complete`, `failed`, `interrupted` (or `pending` while queued). During an active run, `GET .../messages` merges the in-memory live parts, so polling is always fresh.

### Run lifecycle & queueing

- A thread executes **one run at a time**. A message sent while a run is active is accepted, persisted, queued (`queued: true`, `run.queued`), and starts automatically when the previous run finishes. Queued work survives a backend restart.
- `POST /v1/threads/:id/interrupt` interrupts the active run (OpenCode `/interrupt`; in-process abort for the mock harness). The run finishes with `run.completed` and `status: "interrupted"`; queued runs then continue.
- On boot, runs left in `running` state are marked `interrupted` (`"Backend restarted while the run was in progress"`), and queued runs are resumed.
- Runs record latency: `dispatchMs` (accept → harness ack), `ttftMs` (accept → first text/reasoning/tool token), `durationMs`.

### Permissions

`permission.requested` carries a backend `requestId`. Reply with:

```
POST /v1/threads/:id/permissions/:requestId
{ "decision": "allow" | "deny" | "always" }
```

Response `{ ok, requestId, decision }`. Unknown/pending-less request → `404 permission_not_found`. With `agent.settings.autoApprove: true` (default) the backend answers `allow` itself (`permission.resolved` has `auto: true`). Set `settings.autoApprove: false` on the agent (`PATCH /v1/agents/:id`) to drive approvals from the UI. `always` maps to OpenCode's `always`, `allow` to `once`, `deny` to `reject`.

---

## 4. Voice transcription — Mistral Voxtral

`POST /v1/audio/transcriptions` proxies Mistral's `/v1/audio/transcriptions` endpoint. The Mistral API key is resolved in this order (never returned by any endpoint):

1. `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` environment variable.
2. Skydive encrypted vault: agent secret `MISTRAL_API_KEY` (if `agentId` is passed), then global secret `MISTRAL_API_KEY`.
3. The active Mistral credential already connected in OpenCode (`integrationID: "mistral"`, type `key`) — so transcription works out of the box when Mistral is connected in OpenCode.

If no key is found → `503 transcription_not_configured`.

### Accepted request bodies (choose whichever is convenient)

| Content-Type | Body |
|---|---|
| `multipart/form-data` | `file` (or `audio`) file field, plus optional text fields `model`, `language`, `diarize`, `temperature`, `context_bias` (repeatable or comma-separated), `timestamp_granularities` (`segment`/`word`), `stream`, `agentId`. |
| `audio/*` (raw) | The audio bytes directly. Query params the same as fields below. Convenient with `MediaRecorder`: `fetch('/v1/audio/transcriptions', { method:'POST', headers:{'content-type': blob.type}, body: blob })`. |
| `application/json` | `{ "audio": "<base64 or data:audio/webm;base64,...>", "filename"?, "mimeType"?, "model"?, "language"?, "stream"?, ... }` |

Query parameters are always accepted and override/complete body fields: `model`, `language`, `diarize`, `temperature`, `context_bias` (comma list), `timestamp_granularities`, `stream=1`, `agentId`.

Common parameters:

| Param | Values / notes |
|---|---|
| `model` | `voxtral-mini-transcribe-3` (default), `voxtral-small-transcribe-3`, `voxtral-mini-latest`. |
| `language` | ISO code (`fr`, `en`, …) — optional hint that boosts accuracy. |
| `diarize` | `true` to add speaker labels to segments. |
| `context_bias` | Vocabulary hints (names, jargon). |
| `timestamp_granularities` | `segment` and/or `word`. |
| `stream` | `true` / `1` → SSE response (see below). |
| `agentId` | Optional: resolve `MISTRAL_API_KEY` from that agent's vault first. |

Audio formats: mp3, wav, m4a, flac, ogg, webm/opus, mp4. Max upload: `OPEN_SKYDIVE_MAX_AUDIO_MB` (default 100 MB).

### Non-streaming response (`200 application/json`)

```json
{
  "provider": "mistral",
  "model": "voxtral-mini-transcribe-3",
  "text": "This week, I traveled to Chicago…",
  "language": null,
  "segments": [],
  "usage": { "prompt_audio_seconds": 12, "prompt_tokens": 3, "total_tokens": 414, "completion_tokens": 36 },
  "finishReason": null,
  "durationMs": 1021
}
```

### Streaming response (`stream=true`, `200 text/event-stream`)

Frames use the default SSE message (no `event:` line), one JSON per `data:` line:

```
: connected

data: {"type":"transcription.text.delta","text":"This"}

data: {"type":"transcription.text.delta","text":" week"}

data: {"type":"transcription.done","model":"voxtral-mini-transcribe-3","text":"This week…","language":null,"segments":[],"usage":{...},"provider":"mistral","durationMs":1310}
```

Concatenate `transcription.text.delta.text` in order for the live transcript; `transcription.done` contains the final text, usage and `durationMs`. Errors mid-stream are sent as `{"type":"error","error":"…","provider":"mistral"}`.

### Status

`GET /v1/audio/transcriptions/status?agentId=` (alias `GET /v1/transcription/status`):

```json
{
  "provider": "mistral",
  "configured": true,
  "source": "opencode",
  "defaultModel": "voxtral-mini-transcribe-3",
  "models": [
    { "id": "voxtral-mini-transcribe-3", "name": "Voxtral Mini Transcribe 3", "hint": "Fast, accurate file transcription (default)" },
    { "id": "voxtral-small-transcribe-3", "name": "Voxtral Small Transcribe 3", "hint": "Higher quality for recorded files" },
    { "id": "voxtral-mini-latest", "name": "Voxtral Mini (latest)", "hint": "Legacy alias" }
  ],
  "streaming": true,
  "endpoint": "/v1/audio/transcriptions",
  "maxAudioBytes": 104857600,
  "formats": ["mp3", "wav", "m4a", "flac", "ogg", "webm", "mp4"]
}
```

`source` is one of `env`, `vault`, `opencode`, `none`.

---

## 5. Endpoint reference

### System

| Method | Path | Description |
|---|---|---|
| GET | `/` | Service info (name, version, docs pointer). |
| GET | `/health` | `{ ok: true, ts }`. |
| GET | `/openapi.json` | OpenAPI 3.1 document generated from the route table. |
| GET | `/v1/status` | Runtime snapshot: version, uptime, counts, active runs, harnesses, transcription status, storage paths. `?refresh=1` re-probes harnesses. |
| GET | `/v1/harnesses` | Probe results for `opencode` and `mock` (installed/ready/detail/version/capabilities/hint). `?refresh=1`. |
| GET | `/v1/models` | Models reported by OpenCode, cached 60 s (`?refresh=1`). Items: `{ id: "provider/model", name, provider, contextWindow, cost }`. |
| GET | `/v1/metrics` | HTTP latency stats per route, run TTFT/dispatch/duration histograms, SSE subscriber counts, DB size, RSS. |
| GET | `/v1/events` | Workspace SSE bus (see §2.4). |

### Agents

| Method | Path | Body / notes |
|---|---|---|
| GET | `/v1/agents` | `{ data: Agent[] }` with derived `status` (`idle`/`busy`), `activeRuns`, `threads`, `lastActivityAt`. |
| POST | `/v1/agents` | `{ name*, purpose?, handle?, avatar?, bio?, harness?="opencode", model?, soul?, harnessConfig?, permissions?, settings? }` → `201` Agent detail. Provisions + commits the git workspace. |
| GET | `/v1/agents/:id` | Agent detail + `soul`, `mcp`, `skills`, `memoryFiles`, `repoTree`, `versions` (10), `activeRuns`, `threads`, `repoDir`. `:id` accepts id or handle. |
| PATCH | `/v1/agents/:id` | Any of `name, handle, avatar, bio, purpose, harness, model, soul, harnessConfig, permissions, settings, mcp`. Regenerates `AGENTS.md`/`opencode.json` and commits. |
| DELETE | `/v1/agents/:id` | Deletes agent, threads, messages, runs, events, routines, secrets, repo unless `?keepRepo=1`. |
| GET / PUT | `/v1/agents/:id/soul` | `GET` → `{ text, updatedAt }`; `PUT { text }` replaces `soul.md`. |
| GET / PUT | `/v1/agents/:id/mcp` | Read/replace `{ servers: {...} }` (`mcp.config.json`). Stdio servers `{ transport:"stdio", command, args?, env?, cwd? }` become OpenCode `local`; `{ transport:"http"|"sse", url, headers? }` become `remote`. |

**Agent object**

```json
{
  "id": "agt_...", "name": "Support Triage", "handle": "support-triage", "avatar": "🛰️",
  "bio": "", "purpose": "Watch the support inbox…", "harness": "opencode",
  "model": "opencode-go/deepseek-v4.1-flash",
  "harnessConfig": {}, "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],
  "settings": { "autoApprove": true, "dailyDreaming": false, "timezone": "" },
  "archived": false, "createdAt": 1797..., "updatedAt": 1797...
}
```

Detail adds `soul`, `mcp`, `repoDir`, `workspace`, `skills[]`, `memoryFiles` (count), `repoTree[]`, `versions[]`, `activeRuns`, `threads`.

- `harness`: `opencode` (default) or `mock`. `mock` options via `harnessConfig`: `reply`, `chunkDelayMs`, `chunkSize`, `reasoning`, `tool`, `toolName`, `fail`, `permission`, `ackDelayMs`.
- `settings.autoApprove` (default `true`): auto-allow OpenCode permission requests. Set `false` to answer them from the UI.
- `model`: `provider/model` or `provider/model#variant` (OpenCode model id from `GET /v1/models`); empty = OpenCode default.

### Workspace files & versions

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/repo/tree` | Flat list `{ path, type: "dir"|"file", size? }`. |
| GET | `/v1/agents/:id/repo/file?path=` | Read any workspace text file (≤ 2 MB). |
| PUT | `/v1/agents/:id/repo/file` | `{ path, content, message? }` — allowed for root files (`soul.md`, `dreaming.md`, `mcp.config.json`, `AGENTS.md`, `opencode.json`, `index.ts`, `tools/README.md`), `.memory/`, `skills/`, `tools/`. Regenerates derived files and commits. |
| GET | `/v1/agents/:id/repo/blob?sha=&path=` | File content at a git version. |
| GET | `/v1/agents/:id/versions?limit=30` | `{ data: [{ sha, message, author, timestamp }] }` (cached by HEAD). |
| GET | `/v1/agents/:id/versions/:sha` | `{ sha, message, timestamp, diff }` (git show patch). |
| POST | `/v1/agents/:id/versions/:sha/restore` | Restores tracked files from `sha`, re-indexes memory FTS, commits a restore commit. |

### Skills

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/skills` | `{ data: [{ name, description, path, updatedAt, size }] }`. |
| GET | `/v1/agents/:id/skills/:name` | `{ name, description, path, content, files[], updatedAt }`. |
| PUT | `/v1/agents/:id/skills/:name` | `{ content, description?, name? }`. If `content` has no YAML frontmatter, one is generated from `name`/`description`. Auto-commits. |
| DELETE | `/v1/agents/:id/skills/:name` | Deletes `skills/<name>/`. |

Skills live in the repo at `skills/<name>/SKILL.md` and are advertised to OpenCode through `opencode.json` → `"skills": { "paths": ["skills"] }` and listed in `AGENTS.md`.

### Memory

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/memory` | `{ data: [{ path, size, updatedAt, preview }] }` (excludes generated `index.md`). |
| GET | `/v1/agents/:id/memory/file?path=` | `{ path, content, updatedAt }`. |
| PUT | `/v1/agents/:id/memory/file` | `{ path, content }` (`path` relative to `.memory/`, `.md/.markdown/.txt`). Indexes in FTS5, regenerates `index.md` + `AGENTS.md`, commits. |
| DELETE | `/v1/agents/:id/memory/file?path=` | Deletes file, removes from FTS, regenerates index. |
| GET | `/v1/agents/:id/memory/search?q=&limit=12` | FTS5 BM25 search → `{ query, data: [{ path, snippet, score }] }`. |
| POST | `/v1/agents/:id/memory/dream` | Starts a reflection run (new `kind: "dream"` thread) using `dreaming.md` (or `{ instructions }`). Returns `{ thread, runId, queued }`. |

Memory files are plain markdown under the agent repo's `.memory/` (`users/`, `projects/`, `reference/`, `feedback/`, `MEMORY.md`). The generated `.memory/index.md` is injected into `AGENTS.md`; the agent can read/write these files itself during a run and everything is committed after the run.

### Secrets

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/secrets` | Names + timestamps only. |
| PUT | `/v1/agents/:id/secrets/:name` | `{ value }` (name must match `[A-Za-z_][A-Za-z0-9_]*`). Encrypted at rest (AES-256-GCM). |
| DELETE | `/v1/agents/:id/secrets/:name` | `{ deleted, name }`. |
| GET / PUT / DELETE | `/v1/secrets/:name` | Global secrets (e.g. `MISTRAL_API_KEY`). |

Agent env = global secrets overridden by agent secrets; injected into harness child processes (OpenCode sessions run under the OpenCode server, so secrets are mainly for mock/CLI harnesses and transcription).

### Threads, messages, runs

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/threads` | Query `agentId, q, kind, archived=1, limit=40, offset=0`. Returns `{ data, total, limit, offset, hasMore }`, pinned first then newest activity. Each item includes `lastMessage {id, role, text (≤180 chars), status, createdAt, agentId}`, `agentName/Handle/Avatar`, `activeRunId`. |
| POST | `/v1/threads` | `{ agentId*, title?, kind?="chat", metadata? }` → `201` thread. |
| GET | `/v1/threads/:id` | Thread + `agent {id,name,handle,avatar,harness,model}`, `activeRunId`, `activeMessageId`, `lastMessage` (full). |
| PATCH | `/v1/threads/:id` | `{ title?, pinned?, archived?, metadata? }`. |
| DELETE | `/v1/threads/:id` | Deletes thread, messages, runs, events. |
| GET | `/v1/threads/:id/messages?limit=60&before=<seq>&after=<seq>` | Newest page returned in ascending order: `{ data: Message[], hasMore, oldestSeq }`. `before` pages backwards; `after` returns everything newer (ascending). |
| GET | `/v1/threads/:id/messages/:mid` | One message. |
| POST | `/v1/threads/:id/messages` | `{ text, files?, metadata?, model? }`. Default → `202 { threadId, runId, userMessage, assistantMessageId, queued }`. `?stream=1` → NDJSON (§2.3). `?wait=1` → `200 { …, status, message, error }`. `files: [{ name, url, mime? }]` stored as parts and appended to the prompt as `[Attached files: name <url>]`. |
| GET | `/v1/threads/:id/events` | Thread SSE (§2.2). |
| POST | `/v1/threads/:id/interrupt` | `{ interrupted, runId? }`. |
| POST | `/v1/threads/:id/permissions/:requestId` | `{ decision: "allow" \| "deny" \| "always" }`. |
| GET | `/v1/threads/:id/runs?limit=30` | Run history newest first. |
| POST | `/v1/threads/:id/delegate` | `{ agentId*, text*, title?, wait?, wake? }` → child thread (`kind: "subagent"`, `parentThreadId`) runs the task; on completion its final message is posted into the parent thread as an assistant message authored by the child agent (`metadata.subagent = { threadId, agentId, runId, status }`) and a `subagent.completed` event fires. `wait: true` returns `{ status, result, error, thread, runId }`; `wake: true` also submits the result as a new user turn to the parent agent. |
| GET | `/v1/runs/:id` | Run detail. |

**Thread object**

```json
{
  "id": "thr_...", "agentId": "agt_...", "title": "Ping test", "kind": "chat", "channel": "web",
  "parentThreadId": null, "routineId": null, "metadata": {}, "pinned": false, "archived": false,
  "busy": false, "createdAt": 1797..., "updatedAt": 1797..., "lastMessageAt": 1797...
}
```

`kind`: `chat`, `routine`, `dream`, `subagent`, `webhook`. `channel`: `web`, `webhook`, `email`, … (free-form label).

**Message object**

```json
{
  "id": "msg_...", "threadId": "thr_...", "agentId": null, "runId": "run_...",
  "role": "assistant", "text": "pong", "reasoning": "", "parts": [{ "type": "text", "id": "msg_..._p0", "text": "pong" }],
  "status": "complete", "error": null, "usage": null, "metadata": {}, "seq": 2,
  "createdAt": 1797..., "updatedAt": 1797..., "completedAt": 1797...
}
```

`role`: `user` or `assistant` (subagent results are `assistant` messages with `agentId` = child agent). `usage` (assistant): `{ input, output, reasoning?, cacheRead, cacheWrite, cost? }`.

**Run object**

```json
{
  "id": "run_...", "threadId": "thr_...", "agentId": "agt_...", "messageId": "msg_...", "userMessageId": "msg_...",
  "parentRunId": null, "harness": "opencode", "status": "succeeded", "error": null,
  "usage": { "input": 5459, "output": 10, "reasoning": 7, "cacheRead": 4724, "cacheWrite": 0, "cost": 0 },
  "model": "opencode-go/muse-ember-1.1-free",
  "queuedAt": 1797..., "startedAt": 1797..., "ackAt": 1797..., "firstTokenAt": 1797..., "endedAt": 1797...,
  "durationMs": 5035, "ttftMs": 4998, "dispatchMs": 969, "finishReason": "stop", "meta": { "finishReason": "stop", "promptChars": 38 }
}
```

`status`: `queued`, `running`, `succeeded`, `failed`, `interrupted`.

### Routines

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/routines?agentId=` | `{ data: Routine[] }`. |
| POST | `/v1/routines` | `{ agentId*, prompt*, schedule*, name?, timezone?, model?, enabled? }` → `201` Routine. |
| GET | `/v1/routines/:id` | Routine detail. |
| PATCH | `/v1/routines/:id` | Any of `name, prompt, schedule, timezone, model, enabled`. Recomputes `nextRunAt`. |
| DELETE | `/v1/routines/:id` | Deletes the routine (past firings/threads remain). |
| POST | `/v1/routines/:id/run` | Fires immediately without moving the schedule → `{ routineId, firingId, threadId, runId, scheduledFor }`. |
| POST | `/v1/routines/:id/pause` | `enabled: false`, `nextRunAt: null`. |
| POST | `/v1/routines/:id/resume` | Recomputes `nextRunAt` (400 if a one-shot date is in the past). |
| GET | `/v1/routines/:id/runs?limit=20` | Firing history: `{ id, threadId, threadTitle, runId, scheduledFor, status, error, createdAt, endedAt }`. `status`: `running`, `succeeded`, `failed`, `interrupted`, `missed`. |

**Schedule formats** (`schedule` field):

- Cron string: `"0 9 * * 1-5"` (5 fields: minute hour day-of-month month day-of-week; supports `*`, lists, ranges, steps `*/5`, names `mon-fri`, `jan-dec`, `7` = Sunday; dom/dow use standard OR semantics when both restricted; timezone-aware with DST handling).
- Object: `{ "kind": "cron", "expr": "0 9 * * 1-5", "timezone": "Europe/Paris" }`, `{ "kind": "every", "every": "15m" }` (or seconds number), `{ "kind": "at", "at": "2026-12-15T09:00:00+01:00" }`.
- Prefixed string: `"cron:…"`, `"every:30m"` (units `ms/s/m/h/d`, min 1 s), `"at:<ISO>"`.
- Bare ISO date (`2026-12-15T09:00`) → `at`; bare duration (`15m`) → `every`; 5 fields → `cron`.
- `timezone` defaults to the server's local timezone.

Each firing creates a `kind: "routine"` thread (title `"<name> — YYYY-MM-DD HH:MM UTC"`), submits `prompt` (optionally with the routine's `model`), and records a firing. On boot, overdue one-shot routines fire late; missed recurring slots are recorded as `missed` and skipped to the next occurrence. A single timer targets the earliest `next_run_at` (no polling).

### Feed, search, usage, webhooks

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/feed?limit=50&beforeId=&agentId=&type=` | `{ data: [{ id, agentId, threadId, runId, type, title, body, data, ts }] }`, newest first. Types: `agent.created`, `agent.updated`, `run.completed`, `run.failed`, `run.interrupted`, `routine.created`, `routine.fired`, `subagent.completed`, `skill.updated`, `skill.deleted`, `memory.updated`, `memory.deleted`, `memory.dream`, `version.restored`. |
| GET | `/v1/search?q=&agentId=&threadId=&limit=15` | FTS5 across messages, memory files and skill names/descriptions: `{ query, messages: [{ messageId, threadId, snippet, score }], memory: [{ agentId, path, snippet, score }], skills: [...] }`. |
| GET | `/v1/usage?days=14&agentId=` | `{ days, since, totals: { runs, failed, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost, durationMs, ttftMsAvg, ttftCount }, daily: [...], byAgent: [...] }`. |
| GET | `/v1/agents/:id/usage?days=30` | Same shape scoped to one agent. |
| POST | `/v1/channels/webhook/:agentRef` | Agent id or `@handle` in the path. Body `{ text*, userId?, threadId?, channel? }`. Creates a `kind: "webhook"` thread (or reuses `threadId`), submits the message, returns `202 { threadId, runId, messageId, queued, agentId }`. |

---

## 6. Frontend recipes

### Voice → agent (recorded blob, non-streaming)

```js
const rec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
// on stop:
const blob = new Blob(chunks, { type: 'audio/webm' });
const res = await fetch('http://127.0.0.1:4517/v1/audio/transcriptions?language=fr', {
  method: 'POST',
  headers: { 'content-type': blob.type },
  body: blob,
});
const { text } = await res.json();
await fetch(`http://127.0.0.1:4517/v1/threads/${threadId}/messages?stream=1`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
});
```

### Voice → live captions (streaming)

```js
const fd = new FormData();
fd.append('file', blob, 'voice.webm');
fd.append('stream', 'true');
fd.append('language', 'fr');
const res = await fetch('http://127.0.0.1:4517/v1/audio/transcriptions', { method: 'POST', body: fd });
const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
// parse SSE frames "data: {...}\n\n":
//   transcription.text.delta → append json.text to the live transcript
//   transcription.done       → final json.text (+ usage, durationMs)
```

### SSE reconnect pattern

```js
let lastSeq = 0;
function connect() {
  const es = new EventSource(`http://127.0.0.1:4517/v1/threads/${threadId}/events?since=${lastSeq}`);
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    lastSeq = ev.seq; // persisted server-side; EventSource also sends Last-Event-ID on auto-reconnect
    handle(ev);
  };
}
// On page load: GET /v1/threads/:id/messages for history, then connect with since=<oldest needed seq> or since=<thread event head>.
```

### Rendering streamed parts

- On `message.started`, render an empty assistant bubble for `data.message.id`.
- `text.started` opens a text block (`data.partId`); append `text.delta.data.delta`; `text.ended` finalizes it.
- `reasoning.*` renders a collapsible "thinking" block.
- `tool.started` renders a tool card (`name`, `input`); `tool.delta`/`tool.input` update arguments; `tool.completed` shows `part.output`/`part.error`, `part.status`.
- `permission.requested` shows an approval card → POST decision.
- `usage` updates token counters; `run.completed` / `run.failed` finalize with `data.message` (authoritative full message), `durationMs`, `ttftMs`.

### Audio streaming caveat

Send recordings as complete blobs (or chunks) to `/v1/audio/transcriptions` with `stream=true` to get token deltas while Mistral transcribes the uploaded file. Realtime microphone streaming via websocket is not exposed by this backend.

---

## 7. Configuration

Canonical environment variables (`src/config.ts`); legacy `SKYDIVE_*` names still work as fallbacks.

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_SKYDIVE_HOST` | `127.0.0.1` | Bind host |
| `OPEN_SKYDIVE_PORT` (or `PORT`) | `4517` | Bind port |
| `OPEN_SKYDIVE_HOME` | `~/.open-skydive` | Data dir (`open-skydive.db`, `agents/`, `master.key`, `tmp/`) |
| `OPEN_SKYDIVE_API_KEY` | _(empty)_ | Require `Authorization: Bearer <key>` on `/v1/*` |
| `OPEN_SKYDIVE_CORS_ORIGIN` | `*` | CORS origin |
| `OPEN_SKYDIVE_OPENCODE_URL` / `OPENCODE_SERVER_URL` | _(empty)_ | Explicit OpenCode server URL |
| `OPEN_SKYDIVE_OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` | _(empty)_ | Explicit OpenCode password |
| `OPEN_SKYDIVE_OPENCODE_SPAWN` | `1` | Allow spawning a managed `opencode serve` when no server is reachable |
| `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral key for transcription |
| `OPEN_SKYDIVE_MISTRAL_BASE_URL` | `https://api.mistral.ai` | Mistral API base URL |
| `OPEN_SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | Default transcription model |
| `OPEN_SKYDIVE_MAX_AUDIO_MB` | `100` | Max upload size for transcription |
| `OPEN_SKYDIVE_TRANSCRIPTION_TIMEOUT_MS` | `180000` | Upstream transcription timeout |
| `OPEN_SKYDIVE_DEBUG` | _(unset)_ | Log unhandled API errors and run-hook errors |

### OpenCode connection

1. Explicit URL/password (`OPEN_SKYDIVE_OPENCODE_URL`, `OPEN_SKYDIVE_OPENCODE_PASSWORD`).
2. Shared background service: `opencode service status` → URL, `~/.config/opencode/service.json` → password (HTTP Basic `opencode:<password>`).
3. Managed child: `opencode serve --hostname 127.0.0.1 --port <free>` (password parsed from stdout).

One multiplexed SSE connection (`/api/event`) serves every session/agent; events are demuxed by `sessionID`. Each thread reuses its OpenCode session (`threads.harness_session`), so provider prompt caches stay warm and dispatch is ~10–20 ms on follow-up turns.

---

## 8. Performance notes

Measured on the development machine (Node 26, Linux arm64) with `npm run bench`:

- REST reads: ~0.3–0.8 ms p50 locally; 10k+ req/s with 24 concurrent clients on list endpoints.
- Memory FTS5 search: ~0.2 ms p50, ~0.6 ms p95 (200-file corpus).
- Mock harness end-to-end NDJSON turn: ~3 ms p50 round trip, ~440 runs/s across 16 concurrent threads.
- SSE server→client event lag: ~1 ms; full replay of a thread log: ~1.7 ms.
- OpenCode live turn (free model): first turn ≈ 5 s (provider latency, dispatch ≈ 1 s including session creation); follow-up turns on the same thread: dispatch ≈ 10–20 ms, TTFT ≈ provider TTFT (~1.1 s).
- Mistral Voxtral transcription: 12 s webm/opus clip in ≈ 0.6–1.0 s.

Optimizations in place:

- Zero runtime dependencies, native TypeScript strip (no build step), ~100 ms cold start.
- Single persistent OpenCode SSE connection + persistent per-thread sessions.
- SQLite WAL with `synchronous=NORMAL`, 256 MB mmap, cached prepared statements, single-transaction event writes; message rows flushed with a 200 ms write-behind timer and merged live from memory for reads.
- Per-connection SSE writer coalescing all frames produced in the same tick into one socket write; slow consumers dropped at 4 MB buffered.
- FTS5 indexes for memory, messages and skills; git log cached by HEAD; model catalog cached 60 s; harness probes cached 5 s.
- Single next-timer scheduler (no polling); repo sync + auto-commit happens off the run-completion path.
