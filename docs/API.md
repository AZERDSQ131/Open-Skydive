# Open-Skydive Backend API

Complete contract for the HTTP backend: REST endpoints, streaming (SSE + NDJSON), event types, the live voice loop, Omarchy/computer-use tools, and Mistral Voxtral transcription. The machine-readable schema is always available at `GET /openapi.json` (generated from the live route table).

> New to the project? Read the end-to-end guide first: [`GUIDE.md`](GUIDE.md) (voice → Mistral Large 4 → Omarchy commands + computer use).

- **Base URL (default):** `http://127.0.0.1:4517`
- **Auth:** none by default (loopback only). If `OPEN_SKYDIVE_API_KEY` is set, every `/v1/*` request needs `Authorization: Bearer <key>` or `X-API-Key: <key>`. `GET /health` and `GET /openapi.json` stay public.
- **CORS:** enabled (`OPEN_SKYDIVE_CORS_ORIGIN`, default `*`), including `OPTIONS` preflight.
- **Content types:** JSON (`application/json`) for most routes; NDJSON (`application/x-ndjson`) for `?stream=1`; SSE (`text/event-stream`) for `/events` and streaming transcription; raw audio or `multipart/form-data` for transcription.
- **Compression:** JSON responses > 1.5 KB are gzip-compressed when the client sends `Accept-Encoding: gzip`. Streams are never compressed.
- **IDs:** `agt_` agent, `thr_` thread, `msg_` message, `run_` run, `rtn_` routine, `fir_` routine firing. All timestamps are Unix epoch **milliseconds**.
- **Errors:** non-2xx responses use `{ "error": "human readable message", "code": "machine_code", "details"?: ... }`. Common codes: `bad_request` (400), `invalid_json` (400), `unauthorized` (401), `not_found` (404), `agent_not_found`, `thread_not_found`, `method_not_allowed` (405), `conflict` (409), `payload_too_large` (413), `internal_error` (500), `transcription_not_configured` (503), `mistral_error` / `mistral_unreachable` (502/429).

**Simple overview:** live voice captions stream on `/v1/events?types=voice`; the HUD pill width follows the caption text (138–340 px, leading `…` when longer). A new voice utterance preempts the active voice task and cancels waiting voice tasks. **Voice replies are text only:** there is no text-to-speech endpoint and no audio playback of assistant replies. Screen annotations use `/v1/annotations` and `annotations.updated`; the overlay is click-through on every monitor. The full reference follows.

---

## 1. Typical frontend flow

1. `POST /v1/agents` (or pick an existing one from `GET /v1/agents`). Default harness is `mistral` (Mistral Large 4 agent loop with computer-use + shell tools).
2. `POST /v1/threads` `{ agentId }` → thread. One run executes at a time per thread; new messages queue.
3. Talk to the agent in one of three ways:
   - **NDJSON stream (simplest):** `POST /v1/threads/:id/messages?stream=1` `{ text }` and read one JSON object per line until the terminal `run.completed` / `run.failed` event.
   - **SSE + POST:** open `GET /v1/threads/:id/events` (live), then `POST /v1/threads/:id/messages` `{ text }` (returns `202` immediately). Reload/reconnect with `GET /v1/threads/:id/events?since=<lastSeq>` (or `Last-Event-ID`).
   - **Blocking:** `POST /v1/threads/:id/messages?wait=1` `{ text }` returns the final assistant message.
4. **Live voice** is automatic: when the backend starts with a Mistral key it listens to the microphone, transcribes in real time with Voxtral Realtime and sends each finished utterance to the default `@skydive` agent (see §4). Control it with `/v1/voice/*` and follow transcripts/agent work on `GET /v1/events?types=voice,thread`.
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
- `agentId` is `null` on events not tied to an agent; `runId` is set on run-scoped events.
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

Workspace-wide bus for dashboards and the voice UI.

- Event shape: `{ "seq": <global>, "type": "...", "ts": ..., "data": {...} }`
- Thread events are forwarded as `type: "thread.<eventType>"` with `data = { threadId, agentId, runId, seq, ts, ...eventData }`.
- Other types: `voice.*` (§4), `agent.created`, `agent.updated`, `agent.deleted`, `thread.created`, `thread.updated`, `thread.deleted`, `feed` (`data.item`), `run.finished`, `routine.created`, `routine.updated`, `routine.fired`, `routine.run.finished`, `routine.deleted`.
- `?types=a,b` filters by exact type, prefix (`thread` matches every `thread.*`) or suffix (`text.delta` matches `thread.text.delta`). `?follow=0` closes after headers. Heartbeats via `?heartbeat=`.

Example: follow only what matters for a voice HUD:

```
GET /v1/events?types=voice,thread.text.delta,thread.tool.started,thread.tool.completed,thread.run.completed
```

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
| `reasoning.started` / `reasoning.delta` / `reasoning.ended` | same as text | Mistral Large 4 thinking blocks. |
| `tool.started` | `messageId`, `partId`, `partIndex`, `toolCallId`, `name`, `input?` | Tool call begins (`computer_*`, `shell`, `read_file`, `write_file`). |
| `tool.delta` | `messageId`, `toolCallId`, `delta` | Partial raw tool input fragment. |
| `tool.input` | `messageId`, `partId`, `toolCallId`, `name`, `input`, `inputRaw` | Tool input completed/parsed. |
| `tool.completed` | `messageId`, `partId`, `toolCallId`, `part` | Tool finished (`part.status`: `completed`/`error`, `part.output` truncated & sanitized, `part.error?`, `part.durationMs?`). |
| `permission.requested` | `requestId`, `runId`, `threadId`, `agentId`, `messageId`, `action`, `resources[]`, `message`, `metadata` | Gated action needs approval (`confirmShell` / `confirmSystem` / `confirmComputer`). Auto-approved immediately unless `agent.settings.autoApprove === false`. |
| `permission.resolved` | `requestId`, `runId`, `decision`, `auto`, `ok` | Decision delivered to the harness. |
| `usage` | `runId`, `usage` (`input`, `output`, `reasoning?`, `cacheRead`, `cacheWrite`, `cost?`), `model` | Token usage updated (cumulative across tool steps for the run; `cacheRead` = Mistral cached prompt tokens). |
| `run.completed` | `runId`, `status` (`succeeded` \| `interrupted`), `message` (final), `run`, `usage`, `model`, `durationMs`, `ttftMs`, `dispatchMs`, `startedAt`, `endedAt`, `error?` | Terminal event. `message.status` is `complete` or `interrupted`. |
| `run.failed` | `runId`, `error`, `message` (final, `status: "failed"`), `run`, `durationMs`, `ttftMs`, `dispatchMs` | Terminal event for failures (API error, missing key, max steps exceeded…). |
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
- `POST /v1/threads/:id/interrupt` interrupts the active run: it aborts the in-flight Mistral request and cancels running `shell`/`omarchy`/`computer_wait` calls promptly. The run finishes with `run.completed` and `status: "interrupted"`; queued runs then continue.
- **Voice preemption:** a new voice utterance (or `/v1/voice/say`) does not queue behind the current voice task — the backend interrupts the active run and cancels queued voice runs on the voice thread before submitting the new command. Typed chat messages keep the normal queue behavior.
- On boot, runs left in `running` state are marked `interrupted` (`"Backend restarted while the run was in progress"`), and queued runs are resumed.
- Runs record latency: `dispatchMs` (accept → first Mistral response byte), `ttftMs` (accept → first reasoning/text/tool token), `durationMs`.
- The Mistral harness runs at most `OPEN_SKYDIVE_AGENT_MAX_STEPS` (default 32) model↔tool iterations per turn; exceeding it fails the run with `mistral_max_steps`.

### Permissions

`permission.requested` carries a backend `requestId`. Reply with:

```
POST /v1/threads/:id/permissions/:requestId
{ "decision": "allow" | "deny" | "always" }
```

Response `{ ok, requestId, decision }`. Unknown/pending-less request → `404 permission_not_found`. With `agent.settings.autoApprove: true` (default) the backend answers `allow` itself (`permission.resolved` has `auto: true`). Set `settings.autoApprove: false` on the agent (`PATCH /v1/agents/:id`) to drive approvals from the UI, and enable the gates you want:

- `settings.confirmShell: true` — every `shell` tool call asks permission first (`action: "shell"`, `resources: ["<command>"]`).
- `settings.confirmSystem: true` — every `omarchy` CLI call asks permission first (`action: "omarchy"`, `resources: ["<args>"]`). `confirmShell` also gates `omarchy`.
- `settings.confirmComputer: true` — every `computer_*` action asks permission first.

A denied action returns `DENIED: the user refused this action…` to the model as the tool result, so it can adapt instead of retrying blindly.

### Tools exposed to Mistral Large 4 (`GET /v1/tools`)

| Tool | Purpose |
|---|---|
| `computer_snapshot` | Screenshot (image attachment) + active window + open windows with bounds/pids/ids. Screen size & coordinate space stated in the result. |
| `computer_click` | Click at logical screen `(x, y)`; `button`, `count` (1–3), `modifiers`. |
| `computer_type` | Type text into the focused field (newlines supported). |
| `computer_key` | Press a key or combo (`enter`, `tab`, `escape`, arrows, `ctrl+c`, …). |
| `computer_scroll` | Scroll `up/down/left/right` × `amount` at optional `(x, y)`. |
| `computer_drag` | Drag from `(from_x, from_y)` to `(to_x, to_y)`. |
| `computer_list_windows` | Text-only window list (cheap). |
| `computer_focus_window` | Focus by `title` substring, `pid`, or `window_id`. |
| `computer_launch_app` | Launch an app/command (`name`, optional `args[]`); spawned detached. |
| `computer_wait` | Sleep 100–10000 ms (let the UI update); cancelled promptly when the run is interrupted. |
| `computer_list_apps` | List installed desktop apps and running apps with id, launch command and running state. |
| `computer_clipboard` | `{ action: "read" }` returns clipboard plain text; `{ action: "write", text }` puts text on the clipboard. |
| `computer_annotate` | Draw arrows/text on the screen overlay or erase them. `{ action: "draw", shapes: [{ kind: "arrow", from_x, from_y, to_x, to_y, color?, width?, ttl_ms? } \| { kind: "text", x, y, text, color?, size?, ttl_ms? }] }` (1–20 shapes per call) or `{ action: "clear", id? }`. Coordinates are global logical pixels in the latest `computer_snapshot` space (multi-monitor bounding box). Default color `#ff5a36`, arrow width 6, text size 30. |
| `omarchy` | Run an **Omarchy CLI** command (`args`, `timeout_ms?`) — volume, brightness, Wi-Fi, Bluetooth, theme/wallpaper/fonts, screenshots/OCR/recording, windows/monitors, notifications, reminders, power/session, packages, launchers, bar/dock/menu. E.g. `audio output volume raise`, `brightness display 70%`, `network wifi toggle`, `capture screenshot region copy`. Run `omarchy commands` for the full catalog. |
| `shell` | Run a bash command (`command`, `cwd?`, `timeout_ms?`), returns exit code/stdout/stderr. |
| `read_file` | Read a UTF-8 file inside the agent workspace. |
| `write_file` | Create/overwrite/append a file inside the agent workspace (use for `.memory/`, `soul.md`, `skills/`). |

### Screen annotations (`/v1/annotations`)

Transient arrows and text labels drawn on top of every monitor by the HUD's transparent click-through overlay (`skydive-annotations` in the Omarchy Shell plugin). State is in memory in the backend; every change emits a global `annotations.updated` SSE event `{ annotations: [...] }` (filter with `?types=annotations`). Coordinates use the `computer_snapshot` space (snapshot origin = top-left of the desktop bounding box across all monitors), so drawings work with side-by-side, stacked or negative multi-monitor layouts. The agent uses the `computer_annotate` tool; frontends can use the REST endpoints directly.

| Method | Path | Description |
|---|---|---|
| GET | `/v1/annotations` | `{ data: Annotation[], count }` — current annotations in creation order. |
| POST | `/v1/annotations` | `{ shapes: [shape...] }` or a single shape `{ kind: "arrow"\|"text", ... }` → `201 { data: created[], annotations }`. Arrow: `from_x, from_y, to_x, to_y`; text: `x, y, text`. Optional `color` (`#rrggbb`), `width` (1–30), `size` (8–200), `ttl_ms` (auto-erase). |
| DELETE | `/v1/annotations` | Erase all annotations → `{ cleared, annotations: [] }`. |
| DELETE | `/v1/annotations/:id` | Erase one annotation by id → `{ cleared, annotations }`. |

`annotations.updated` is also emitted when a `ttl_ms` timer expires or the agent calls `computer_annotate { action: "clear" }`.

---

## 4. Live voice loop (microphone → Voxtral Realtime → Mistral Large 4)

The backend owns the full voice pipeline. On boot, unless `OPEN_SKYDIVE_VOICE_AUTOSTART=0`, it starts listening (if a Mistral key is configured):

1. Ensures the default agent **`@skydive`** exists (harness `mistral`, model `mistral-large-4`, persona for a voice computer-use copilot) and a persistent thread with `kind: "voice"` (reused across commands and restarts).
2. Connects to Mistral Realtime (`wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=voxtral-mini-transcribe-realtime-3`) with `session.update`: `audio_format: pcm_s16le @ 16 kHz`, `target_streaming_delay_ms: 480`, optional `language` / `context_bias`, **`turn_detection: {}`**.
3. Captures the microphone with `parec` (PulseAudio/PipeWire) or `arecord` (ALSA) — or `OPEN_SKYDIVE_MIC_CMD` — and streams 100 ms PCM frames (`input_audio.append`).
4. Live partial captions come from `transcription.text.delta`. When you stop speaking (`turn.end`), the backend waits `OPEN_SKYDIVE_VOICE_TURN_FLUSH_MS` (800 ms) for trailing words (or until the next `turn.start`), then emits `voice.transcript.final` and submits the text to the voice thread.
5. The final transcript is sent to **Mistral Large 4**, which can act with the **Omarchy CLI** (`omarchy` tool: system commands), the **computer-use** tools (`computer_*`, including `computer_annotate`, `computer_list_apps`, `computer_clipboard`) and `shell`/workspace files. Its reply streams as normal `thread.*` events and `voice.result` — **text only; Skydive does not speak replies and there is no TTS**. The voice loop is latest-command-wins: a new utterance spoken meanwhile interrupts the active voice run and cancels queued voice runs before submitting the new one (running shell/omarchy/wait tools are aborted promptly). Typed messages on the thread still queue normally.

### Voice state

`idle` → `connecting` → `listening` ↔ `thinking` (agent running) ; `paused` ; `error` (missing key, mic failure, socket drop — retried with backoff while `enabled`).

### Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/v1/voice/status` | `{ state, enabled, paused, listening, partial, lastFinal, threadId, agentId, mic: {active, source, device}, transcription: {provider, model, connected, language, keyConfigured, keySource}, activeRunId, pendingRuns, error, config: {autostart, delayMs, turnFlushMs, sampleRate} }`. The `partial` field is the full current turn transcript (same text streamed by `voice.transcript.delta`). |
| POST | `/v1/voice/start` | `{ language?, agentId?, threadId?, device? }` — start listening (connects WS + mic). `device` overrides the capture source for this session (e.g. a PulseAudio/PipeWire source name or ALSA device). Returns status. |
| POST | `/v1/voice/stop` | Stop listening, release mic/WS and interrupt active/queued voice runs → `idle`. |
| POST | `/v1/voice/pause` | Pause listening: releases mic/WS, interrupts the active voice run and cancels queued runs, remembers `enabled` → `paused`. |
| POST | `/v1/voice/resume` | Reconnect mic/WS after pause → `listening`. |
| POST | `/v1/voice/say` | `{ text* }` — inject a final transcript/typed command into the voice pipeline without a microphone (updates `lastFinal`, emits `voice.transcript.final`, preempts any active/queued voice run, dispatches to the agent). |

### Voice events (global SSE `/v1/events`, filter `types=voice`)

| Event | `data` |
|---|---|
| `voice.state` | `{ state, threadId, agentId, partial, error, runId?, model? }` |
| `voice.transcript.delta` | `{ delta, text (full current turn), threadId, ts }` — append `delta` for live captions. |
| `voice.transcript.final` | `{ text, threadId, agentId, ts, manual? }` — utterance finalized and about to be dispatched. |
| `voice.command` | `{ text, threadId, agentId, runId, queued, ts }` — run submitted to the agent. |
| `voice.result` | `{ runId, threadId, status, text, error, ts }` — agent finished replying. |
| `voice.error` | `{ error }` — key missing, mic failure, WS error (state may become `error`). |

The agent's actions/replies also emit `thread.text.delta`, `thread.reasoning.delta`, `thread.tool.started`, `thread.tool.completed`, `thread.run.completed`, etc. on the same global stream, and screen annotations emit `annotations.updated` (`{ annotations }`, filter with `types=annotations`). `voice.transcript.final` is followed immediately by `voice.state: "thinking"` (before the run is submitted) and `voice.result` is followed by `voice.state: "listening"` once the queue drains, so clients can keep the final transcript visible without a `listening` flash.

---

## 5. Voice transcription — Mistral Voxtral (uploaded audio)

`POST /v1/audio/transcriptions` proxies Mistral's `/v1/audio/transcriptions` endpoint. The Mistral API key is resolved in this order (never returned by any endpoint):

1. `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` environment variable (including `<home>/.env` / `./.env`).
2. Open-Skydive encrypted vault: agent secret `MISTRAL_API_KEY` (if `agentId` is passed), then global secret `MISTRAL_API_KEY` (`PUT /v1/secrets/MISTRAL_API_KEY` or `node scripts/secret.ts set MISTRAL_API_KEY <key>`).

If no key is found → `503 transcription_not_configured`.

### Accepted request bodies

| Content-Type | Body |
|---|---|
| `multipart/form-data` | `file` (or `audio`) file field, plus optional text fields `model`, `language`, `diarize`, `temperature`, `context_bias` (repeatable or comma-separated), `timestamp_granularities` (`segment`/`word`), `stream`, `agentId`. |
| `audio/*` (raw) | The audio bytes directly. Query params the same as fields below. Convenient with `MediaRecorder`: `fetch('/v1/audio/transcriptions', { method:'POST', headers:{'content-type': blob.type}, body: blob })`. |
| `application/json` | `{ "audio": "<base64 or data:audio/webm;base64,...>", "filename"?, "mimeType"?, "model"?, "language"?, "stream"?, ... }` |

Query parameters are always accepted: `model`, `language`, `diarize`, `temperature`, `context_bias` (comma list), `timestamp_granularities`, `stream=1`, `agentId`.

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
  "source": "vault",
  "defaultModel": "voxtral-mini-transcribe-3",
  "realtimeModel": "voxtral-mini-transcribe-realtime-3",
  "models": [
    { "id": "voxtral-mini-transcribe-3", "name": "Voxtral Mini Transcribe 3", "hint": "Fast, accurate file transcription (default)" },
    { "id": "voxtral-small-transcribe-3", "name": "Voxtral Small Transcribe 3", "hint": "Higher quality for recorded files" },
    { "id": "voxtral-mini-latest", "name": "Voxtral Mini (latest)", "hint": "Legacy alias" }
  ],
  "realtimeModels": [
    { "id": "voxtral-mini-transcribe-realtime-3", "name": "Voxtral Mini Transcribe Realtime 3", "hint": "Live microphone transcription with turn detection (default)" },
    { "id": "voxtral-mini-transcribe-realtime-2602", "name": "Voxtral Mini Transcribe Realtime 2", "hint": "Previous realtime generation" }
  ],
  "streaming": true,
  "realtime": true,
  "endpoint": "/v1/audio/transcriptions",
  "liveEndpoint": "/v1/voice",
  "maxAudioBytes": 104857600,
  "formats": ["mp3", "wav", "m4a", "flac", "ogg", "webm", "mp4"]
}
```

`source` is one of `env`, `vault`, `none`.

---

## 6. Endpoint reference

### System

| Method | Path | Description |
|---|---|---|
| GET | `/` | Service info (name, version, docs pointer). |
| GET | `/health` | `{ ok: true, ts }`. |
| GET | `/openapi.json` | OpenAPI 3.1 document generated from the route table. |
| GET | `/v1/status` | Runtime snapshot: version, uptime, counts, active runs, harnesses (Mistral API, mock), transcription status, **voice status**, storage paths. `?refresh=1` re-probes harnesses. |
| GET | `/v1/harnesses` | Probe results for `mistral` and `mock` (installed/ready/detail/version/hint/capabilities). `?refresh=1`. |
| GET | `/v1/models` | Mistral chat models with tool calling (Mistral Large 4 first), cached 60 s (`?refresh=1`). `{ harness: "mistral", defaultModel: "mistral-large-4", data: [{ id, name, provider, contextWindow, capabilities }] }`. |
| GET | `/v1/tools` | Tool definitions exposed to Mistral Large 4 (`name`, `description`, `parameters`). |
| GET | `/v1/computer/status` | Computer-use driver status: `{ cua: {installed, running, ready}, wayland, hyprland, windows, lastError, hint }`. |
| GET | `/v1/metrics` | HTTP latency stats per route, run TTFT/dispatch/duration histograms, tokens/s, SSE subscriber counts, DB size, RSS. |
| GET | `/v1/events` | Workspace SSE bus (threads, feed, voice, agents, routines). |

### Voice (`/v1/voice/*`)

See §4: `GET /v1/voice/status`, `POST /v1/voice/start|stop|pause|resume|say`.

### Agents

| Method | Path | Body / notes |
|---|---|---|
| GET | `/v1/agents` | `{ data: Agent[] }` with derived `status` (`idle`/`busy`), `activeRuns`, `threads`, `lastActivityAt`. |
| POST | `/v1/agents` | `{ name*, purpose?, handle?, avatar?, bio?, harness?="mistral", model?, soul?, harnessConfig?, permissions?, settings? }` → `201` Agent detail. Provisions + commits the git workspace. |
| GET | `/v1/agents/:id` | Agent detail + `soul`, `mcp`, `skills`, `memoryFiles`, `repoTree`, `versions` (10), `activeRuns`, `threads`, `repoDir`. `:id` accepts id or handle. |
| PATCH | `/v1/agents/:id` | Any of `name, handle, avatar, bio, purpose, harness, model, soul, harnessConfig, permissions, settings, mcp`. Regenerates `AGENTS.md` and commits. |
| DELETE | `/v1/agents/:id` | Deletes agent, threads, messages, runs, events, routines, secrets, repo unless `?keepRepo=1`. |
| GET / PUT | `/v1/agents/:id/soul` | `GET` → `{ text, updatedAt }`; `PUT { text }` replaces `soul.md`. |
| GET / PUT | `/v1/agents/:id/mcp` | Read/replace `mcp.config.json` (`{ servers: {...} }`). Stored in the repo; not yet wired into the Mistral harness tools. |

**Agent object**

```json
{
  "id": "agt_...", "name": "Support Triage", "handle": "support-triage", "avatar": "🛰️",
  "bio": "", "purpose": "Watch the support inbox…", "harness": "mistral",
  "model": "",
  "harnessConfig": {}, "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],
  "settings": { "autoApprove": true, "dailyDreaming": false, "timezone": "" },
  "archived": false, "createdAt": 1797..., "updatedAt": 1797...
}
```

Detail adds `soul`, `mcp`, `repoDir`, `workspace`, `skills[]`, `memoryFiles` (count), `repoTree[]`, `versions[]`, `activeRuns`, `threads`.

- `harness`: `mistral` (default) or `mock`. Legacy agents stored with `harness: "opencode"` are transparently remapped to `mistral`. `mock` options via `harnessConfig`: `reply`, `chunkDelayMs`, `chunkSize`, `reasoning`, `tool`, `toolName`, `fail`, `permission`, `ackDelayMs`.
- `model`: Mistral model id (default `mistral-large-4`, or `OPEN_SKYDIVE_MISTRAL_MODEL`); legacy `provider/model` strings are normalised to the bare model id. Empty = default model.
- `harnessConfig.maxSteps`: override `OPEN_SKYDIVE_AGENT_MAX_STEPS` for this agent.
- `settings.autoApprove` (default `true`): auto-allow permission requests. Set `false` to answer them from the UI.
- `settings.confirmShell` (default `false`): ask permission before each `shell` command. `settings.confirmSystem` (default `false`): ask before each `omarchy` command (`confirmShell` also gates it). `settings.confirmComputer` (default `false`): ask before each `computer_*` action.

### Workspace files & versions

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/repo/tree` | Flat list `{ path, type: "dir"|"file", size? }`. |
| GET | `/v1/agents/:id/repo/file?path=` | Read any workspace text file (≤ 2 MB). |
| PUT | `/v1/agents/:id/repo/file` | `{ path, content, message? }` — allowed for root files (`soul.md`, `dreaming.md`, `mcp.config.json`, `AGENTS.md`, `index.ts`, `tools/README.md`), `.memory/`, `skills/`, `tools/`. Regenerates derived files and commits. |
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

Skills live in the repo at `skills/<name>/SKILL.md` and are listed in `AGENTS.md` (part of the Mistral system prompt; the agent reads them with `read_file`/`shell`).

### Memory

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/memory` | `{ data: [{ path, size, updatedAt, preview }] }` (excludes generated `index.md`). |
| GET | `/v1/agents/:id/memory/file?path=` | `{ path, content, updatedAt }`. |
| PUT | `/v1/agents/:id/memory/file` | `{ path, content }` (`path` relative to `.memory/`, `.md/.markdown/.txt`). Indexes in FTS5, regenerates `index.md` + `AGENTS.md`, commits. |
| DELETE | `/v1/agents/:id/memory/file?path=` | Deletes file, removes from FTS, regenerates index. |
| GET | `/v1/agents/:id/memory/search?q=&limit=12` | FTS5 BM25 search → `{ query, data: [{ path, snippet, score }] }`. |
| POST | `/v1/agents/:id/memory/dream` | Starts a reflection run (new `kind: "dream"` thread) using `dreaming.md` (or `{ instructions }`). Returns `{ thread, runId, queued }`. |

The agent maintains its own memory with `write_file` / `shell` during a run: the repository is re-indexed (FTS5) and auto-committed after each run.

### Secrets

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/:id/secrets` | Names + timestamps only. |
| PUT | `/v1/agents/:id/secrets/:name` | `{ value }` (name must match `[A-Za-z_][A-Za-z0-9_]*`). Encrypted at rest (AES-256-GCM). |
| DELETE | `/v1/agents/:id/secrets/:name` | `{ deleted, name }`. |
| GET / PUT / DELETE | `/v1/secrets/:name` | Global secrets (e.g. `MISTRAL_API_KEY`). |

Agent env = global secrets overridden by agent secrets; available to the `shell` tool and to transcription. Setting `MISTRAL_API_KEY` globally switches the Mistral harness, live voice and transcription to the vault key immediately.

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

`kind`: `chat`, `voice`, `routine`, `dream`, `subagent`, `webhook`. `channel`: `web`, `voice`, `webhook`, `email`, … (free-form label).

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
  "parentRunId": null, "harness": "mistral", "status": "succeeded", "error": null,
  "usage": { "input": 7621, "output": 118, "reasoning": 51, "cacheRead": 5120, "cacheWrite": 0, "cost": 0 },
  "model": "mistral-large-4",
  "queuedAt": 1797..., "startedAt": 1797..., "ackAt": 1797..., "firstTokenAt": 1797..., "endedAt": 1797...,
  "durationMs": 4550, "ttftMs": 1151, "dispatchMs": 1123, "finishReason": "stop", "meta": { "finishReason": "stop", "promptChars": 112 }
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

## 7. Frontend recipes

### Voice HUD: live captions + agent activity

```js
const es = new EventSource('http://127.0.0.1:4517/v1/events?types=voice,thread.text.delta,thread.reasoning.delta,thread.tool.started,thread.tool.completed,thread.run.completed');
es.onmessage = (m) => {
  const ev = JSON.parse(m.data);
  switch (ev.type) {
    case 'voice.state':            setListeningState(ev.data.state); break;             // listening / thinking / paused / error
    case 'voice.transcript.delta': setLiveCaption(ev.data.text); break;                 // full current partial transcript
    case 'voice.transcript.final': clearLiveCaption(ev.data.text); break;               // utterance sent to the agent
    case 'thread.text.delta':      appendReply(ev.data.runId, ev.data.delta); break;    // agent's streamed answer
    case 'thread.tool.started':    showAction(ev.data.name, ev.data.input); break;      // e.g. computer_click, computer_type
    case 'voice.result':           finishTurn(ev.data.text, ev.data.status); break;
  }
};
```

### Control listening

```js
await fetch('http://127.0.0.1:4517/v1/voice/pause', { method: 'POST' });   // stop mic + WS, state "paused"
await fetch('http://127.0.0.1:4517/v1/voice/resume', { method: 'POST' });  // reconnect → "listening"
await fetch('http://127.0.0.1:4517/v1/voice/stop', { method: 'POST' });    // "idle"
// typed command or test without microphone:
await fetch('http://127.0.0.1:4517/v1/voice/say', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Ouvre le terminal' }) });
```

### Uploaded audio → transcription (alternative input)

```js
// Raw blob (MediaRecorder audio/webm) → JSON text
const res = await fetch('http://127.0.0.1:4517/v1/audio/transcriptions?language=fr', {
  method: 'POST',
  headers: { 'content-type': blob.type },
  body: blob,
});
const { text } = await res.json();
await fetch(`http://127.0.0.1:4517/v1/threads/${threadId}/messages?stream=1`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
});

// Streaming transcription SSE (same file):
const fd = new FormData();
fd.append('file', blob, 'voice.webm');
fd.append('stream', 'true');
fd.append('language', 'fr');
const sres = await fetch('http://127.0.0.1:4517/v1/audio/transcriptions', { method: 'POST', body: fd });
// parse frames "data: {...}\n\n": transcription.text.delta → append json.text; transcription.done → final json.text
```

### SSE reconnect pattern (thread view)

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
// On page load: GET /v1/threads/:id/messages for history, then connect with since=<oldest needed seq> or since=<thread head>.
```

### Rendering streamed parts

- On `message.started`, render an empty assistant bubble for `data.message.id`.
- `text.started` opens a text block (`data.partId`); append `text.delta.data.delta`; `text.ended` finalizes it.
- `reasoning.*` renders a collapsible "thinking" block.
- `tool.started` renders a tool card (`name`, `input`); `tool.delta`/`tool.input` update arguments; `tool.completed` shows `part.output`/`part.error`, `part.status`, `part.durationMs`.
- `permission.requested` shows an approval card → POST decision.
- `usage` updates token counters; `run.completed` / `run.failed` finalize with `data.message` (authoritative full message), `durationMs`, `ttftMs`.

---

## 8. Configuration

Canonical environment variables (`src/config.ts`); legacy `SKYDIVE_*` names still work as fallbacks. `<home>/.env` and `./.env` are loaded automatically without overriding real environment variables.

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_SKYDIVE_HOST` | `127.0.0.1` | Bind host |
| `OPEN_SKYDIVE_PORT` (or `PORT`) | `4517` | Bind port |
| `OPEN_SKYDIVE_HOME` | `~/.open-skydive` | Data dir (`open-skydive.db`, `agents/`, `master.key`, `tmp/`, optional `.env`) |
| `OPEN_SKYDIVE_API_KEY` | _(empty)_ | Require `Authorization: Bearer <key>` on `/v1/*` |
| `OPEN_SKYDIVE_CORS_ORIGIN` | `*` | CORS origin |
| `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral API key (agent + audio + voice); otherwise `MISTRAL_API_KEY` vault secret |
| `OPEN_SKYDIVE_MISTRAL_BASE_URL` | `https://api.mistral.ai` | Mistral API base URL (REST + WebSocket) |
| `OPEN_SKYDIVE_MISTRAL_MODEL` | `mistral-large-4` | Agent model |
| `OPEN_SKYDIVE_REASONING_EFFORT` | `low` | Mistral Large 4 reasoning effort (`low`/`medium`/`high`; empty to omit) |
| `OPEN_SKYDIVE_AGENT_MAX_STEPS` | `32` | Max model↔tool iterations per run |
| `OPEN_SKYDIVE_AGENT_MAX_HISTORY` | `16` | Max previous thread messages replayed as history |
| `OPEN_SKYDIVE_AGENT_TIMEOUT_MS` | `180000` | Per-request Mistral API timeout |
| `OPEN_SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | File transcription model |
| `OPEN_SKYDIVE_REALTIME_MODEL` | `voxtral-mini-transcribe-realtime-3` | Realtime transcription model |
| `OPEN_SKYDIVE_MAX_AUDIO_MB` | `100` | Max upload size for transcription |
| `OPEN_SKYDIVE_TRANSCRIPTION_TIMEOUT_MS` | `180000` | Upstream transcription timeout |
| `OPEN_SKYDIVE_VOICE_AUTOSTART` | `1` | Start live listening when the backend boots |
| `OPEN_SKYDIVE_VOICE_LANGUAGE` | _(auto)_ | Language hint for realtime transcription |
| `OPEN_SKYDIVE_VOICE_CONTEXT_BIAS` | _(empty)_ | Comma-separated vocabulary hints |
| `OPEN_SKYDIVE_VOICE_DELAY_MS` | `480` | `target_streaming_delay_ms` for Mistral Realtime |
| `OPEN_SKYDIVE_VOICE_TURN_FLUSH_MS` | `800` | Wait after `turn.end` for trailing words before dispatching |
| `OPEN_SKYDIVE_VOICE_SAMPLE_RATE` | `16000` | PCM sample rate (mic + realtime session) |
| `OPEN_SKYDIVE_VOICE_AGENT` | `skydive` | Agent handle/id receiving voice commands |
| `OPEN_SKYDIVE_VOICE_THREAD` | _(empty)_ | Force a specific thread id for voice commands |
| `OPEN_SKYDIVE_MIC_CMD` | _(auto: parec → arecord)_ | Custom mic capture command (raw s16le mono PCM on stdout) |
| `OPEN_SKYDIVE_MIC_DEVICE` | _(default source)_ | Capture device/source for parec (`--device`) or arecord (`-D`); overridable per `POST /v1/voice/start` (`device`) |
| `OPEN_SKYDIVE_CUA_DRIVER_BIN` | `cua-driver` | cua-driver binary name/path |
| `OPEN_SKYDIVE_CUA_WAYLAND` | `1` | Run/use cua-driver with `CUA_DRIVER_RS_ENABLE_WAYLAND=1` |
| `OPEN_SKYDIVE_DEBUG` | _(unset)_ | Log unhandled API errors and run-hook errors |

### Mistral & computer-use setup

1. **Mistral key** — `MISTRAL_API_KEY` env var, `<home>/.env`, or the vault (`PUT /v1/secrets/MISTRAL_API_KEY` / `node scripts/secret.ts set MISTRAL_API_KEY --stdin < key.txt`). Resolution order: environment → agent vault secret → global vault secret. No OpenCode is needed.
2. **Models** — `mistral-large-4` (agent, default), `voxtral-mini-transcribe-3` (files), `voxtral-mini-transcribe-realtime-3` (live voice). `GET /v1/models` lists tool-capable chat models.
3. **Computer use** — the backend starts `cua-driver serve` on demand with `CUA_DRIVER_RS_ENABLE_WAYLAND=1` (Hyprland discovery + native capture + global input via `delivery_mode: "foreground"`). If an existing daemon was started without that flag it is restarted once. Without cua-driver, `hyprctl` (windows/focus), `grim` (screenshots) and `wtype` (keyboard) still work; mouse clicks require cua-driver. `GET /v1/computer/status` reports readiness.
4. **Microphone** — `parec` (PulseAudio/PipeWire) is preferred, `arecord` (ALSA) is the fallback, or set `OPEN_SKYDIVE_MIC_CMD` to any command that writes 16 kHz mono signed-16-bit little-endian PCM to stdout. The live voice loop is started 150 ms after boot when a Mistral key is present.
5. **HUD screen & annotations** — the Omarchy Shell plugin renders its single pill/logo on the primary/first screen (`OPEN_SKYDIVE_HUD_SCREEN` overrides the output name) and subscribes to `/v1/events?types=voice,annotations`; `annotationCount` and `screenLayout` are exposed by `omarchy-shell skydive.logo status`. Without the HUD, the backend still stores and serves annotations over REST/SSE.

---

## 9. Performance notes

Measured with `npm run bench` (Node 26, Linux arm64, isolated server) and `node bench/bench.mjs --mistral`:

- REST reads: `GET /v1/agents` 0.07 ms p50, `GET /v1/threads` 0.09 ms p50, `GET .../messages` (120 messages) 0.87 ms p50; 24 concurrent clients reach ~18.6k req/s on thread listing.
- Memory FTS5 search: 0.18 ms p50, 0.27 ms p95 (200-file corpus).
- Mock harness end-to-end NDJSON turn: 3.0 ms p50 round trip, ~470 runs/s across 16 concurrent threads, 25 events per run.
- SSE server→client lag ~0 ms locally; full thread replay 1.65 ms p50.
- Live Mistral Large 4 (`reasoning_effort=low`): first turn dispatch ≈ 0.6 s / duration ≈ 1.8 s; follow-up turns ≈ 0.8–1.1 s; a `shell` tool turn ≈ 1.8 s wall time.
- Live computer-use (focus window → type → Enter → shell verify): ≈ 8.8 s end-to-end (4 model calls + 1 screenshot).
- Live voice: realtime WS handshake ~0.3 s; live delta latency follows the 480 ms streaming delay; finalized turn dispatched 800 ms after `turn.end`; voice command → Mistral reply ≈ 0.9 s for a one-word answer.
- Mistral Voxtral transcription: 12 s webm/opus clip ≈ 0.6–1.0 s.

Optimizations in place:

- Zero runtime dependencies, native TypeScript strip (no build step), ~150 ms cold start; one persistent SQLite WAL database (`synchronous=NORMAL`, 256 MB mmap, cached prepared statements, single-transaction event writes, write-behind 200 ms message flushes with live in-memory merge).
- Per-connection SSE writer coalescing frames produced in the same tick into one socket write; slow consumers dropped at 4 MB buffered.
- Mistral prompt caching: stable `AGENTS.md` system prefix, stable tool schemas; `usage.cacheRead` surfaces cached prompt tokens (the agent loop replays only compact text history, not previous tool payloads).
- `reasoning_effort=low` by default for snappy tool loops; `parallel_tool_calls: false` to keep tool execution deterministic.
- FTS5 indexes for memory, messages and skills; git log cached by HEAD; model catalog cached 5 min; harness probes cached 4 s; single next-timer scheduler; repo sync/auto-commit off the run-completion hot path.
- Voice: one persistent WebSocket, 100 ms PCM frames, single flush timer per turn, immediate dispatch on `turn.start`; computer-use screenshots stay in the logical 1280×832 space (≈1.4k image tokens).
