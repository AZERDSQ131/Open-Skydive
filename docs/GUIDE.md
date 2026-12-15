# Open-Skydive — voice, Omarchy commands and computer use

This guide describes the full runtime loop: **you speak → the backend transcribes live → when you stop speaking the utterance is sent to Mistral Large 4 → the agent acts with Omarchy CLI commands and computer-use tools → it reports back**. It complements the endpoint-level reference in [`API.md`](API.md) and the research/architecture report in [`computer-use-python.md`](computer-use-python.md).

## At a glance (simple English)

- **Voice in, text out (mute by design):** Skydive listens through the microphone and transcribes with Mistral Voxtral Realtime, then Mistral Large 4 replies **in text only**. There is **no text-to-speech** and no audio playback of replies. The backend is self-hosted, but speech recognition and Mistral Large 4 use the Mistral cloud API (not offline/local inference).
- **Live transcript:** captions update while you speak. The pill grows and shrinks with the text (138 px minimum, 340 px maximum) and shows `… last words` when the text is too long.
- **Tasks finish, new commands replace old ones:** the agent has up to 32 model/tool steps by default. A new voice utterance interrupts the current task and cancels waiting voice tasks. `shell`, `omarchy` and `computer_wait` stop quickly on interrupt. It finds apps with `computer_list_apps` and uses `omarchy launch files` / `terminal` / `browser` instead of guessing commands; `computer_clipboard` reads/writes links and text directly.
- **Pause:** stops the microphone, realtime WebSocket, active voice task and waiting voice tasks.
- **HUD placement:** one HUD only, on the primary screen by default (`OPEN_SKYDIVE_HUD_SCREEN` selects an output name).
- **Screen annotations:** `computer_annotate` draws arrows/text on all monitors and can clear them. Also exposed as `/v1/annotations` REST endpoints and `annotations.updated` SSE events. The overlay is click-through.
- **Black cursor:** the bundled black agent cursor is installed and re-selected before cursor actions (no colored halo).

```
🎙 microphone (parec / arecord, 16 kHz mono PCM)
  └─▶ Mistral Voxtral Realtime (WebSocket, turn detection)
        ├─ transcription.text.delta ──▶ live captions (HUD pill / SSE)
        └─ turn.end ──▶ +800 ms trailing words ──▶ voice.transcript.final
                                                     │
                                                     ▼
                                     Mistral Large 4 (mistral-large-4)
                                     system prompt: AGENTS.md + Omarchy
                                     guide + computer-use guide + history
                                                     │
                         ┌───────────────────────────┼───────────────────────────┐
                         ▼                           ▼                           ▼
                 omarchy CLI tool              computer_* tools              shell / files
                (volume, BT, Wi-Fi,        (snapshot, click, type,        (scripts, packages,
                 theme, capture, power…)    key, scroll, drag, focus…)     workspace memory)
                         │                           │                           │
                         └───────────────────────────┴───────────────────────────┘
                                                     ▼
                                   streamed reply (voice.result + thread.*)
```

## 1. Setup

Requirements:

- **Node.js 24+**, `git`.
- A **Mistral API key**. Resolution order: `MISTRAL_API_KEY` / `OPEN_SKYDIVE_MISTRAL_API_KEY` → `<home>/.env` → `./.env` → agent vault secret → global vault secret. Store it with `node scripts/secret.ts set MISTRAL_API_KEY --stdin < key.txt`, `PUT /v1/secrets/MISTRAL_API_KEY`, or the HUD dashboard.
- A microphone. The backend uses `parec` (PulseAudio/PipeWire) or `arecord` (ALSA). Choose a source with `OPEN_SKYDIVE_MIC_DEVICE` or per start: `POST /v1/voice/start { "device": "..." }`.
- Optionally **cua-driver** for mouse control (`~/.local/bin/cua-driver`). On Hyprland the backend starts it with `CUA_DRIVER_RS_ENABLE_WAYLAND=1`; `grim` + `wtype` + `hyprctl` cover screenshots/focus/keyboard if it is missing.

```bash
export MISTRAL_API_KEY=...
npm start            # http://127.0.0.1:4517, live voice starts listening
npm run doctor       # Mistral, models, cua-driver, Hyprland, mic, vault
```

At boot the backend ensures the default agent **`@skydive`** (harness `mistral`, model `mistral-large-4`) and one persistent `kind: "voice"` thread, connects to Mistral Realtime, and starts capturing the mic. Set `OPEN_SKYDIVE_VOICE_AUTOSTART=0` to skip, or pause/stop through the API/HUD.

## 2. Live transcription

- Model: `voxtral-mini-transcribe-realtime-3` (override with `OPEN_SKYDIVE_REALTIME_MODEL`).
- WebSocket: `wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=…` with `session.update`:
  - `audio_format: pcm_s16le @ 16 kHz`,
  - `target_streaming_delay_ms: 480` (`OPEN_SKYDIVE_VOICE_DELAY_MS`),
  - optional `language` (`OPEN_SKYDIVE_VOICE_LANGUAGE`) and `context_bias` (`OPEN_SKYDIVE_VOICE_CONTEXT_BIAS`, comma-separated names/jargon),
  - `turn_detection: {}` (server-side end-of-turn detection).
- Partial captions are raw `transcription.text.delta` events; the backend re-emits them globally as `voice.transcript.delta` with the full current turn in `data.text` (and in `GET /v1/voice/status.partial`). The HUD pill displays this text instead of "Listening", with its width adapting live to the text (138 px minimum, 340 px maximum, leading `…` ellipsis when longer).
- Turn lifecycle from Mistral: `turn.start` → (`turn.eager_end` → `turn.resume`)* → `turn.end`. On `turn.end` the backend waits `OPEN_SKYDIVE_VOICE_TURN_FLUSH_MS` (default **800 ms**) for trailing words (or finalizes immediately if the next `turn.start` arrives), then emits `voice.transcript.final` and dispatches the utterance.
- While the agent works, the state is `thinking`; the HUD keeps the final spoken phrase visible (instead of replacing it with `En cours…`) until the state returns to `listening`, then shows `Listening` again.
- **Latest command wins.** A new utterance spoken while the agent is working interrupts the active run and cancels queued ones before submitting the new command; running shell/omarchy/wait tools are aborted promptly so the old task does not keep operating the computer. (Typed chat messages still queue normally.)

### Voice states

| State | Meaning |
|---|---|
| `idle` | Voice loop stopped (`/v1/voice/stop`, autostart disabled, …). |
| `connecting` | Connecting the realtime WebSocket / starting mic capture. |
| `listening` | Mic is streaming, transcripts are live. |
| `thinking` | A transcript was submitted; Mistral Large 4 is running tools. |
| `paused` | Listening paused: mic + WS released, active/queued voice runs interrupted, `enabled` remembered. |
| `error` | Missing key, mic failure or socket drop; retried with backoff while `enabled`. |

### Control API

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/voice/status` | `state`, `partial`, `lastFinal`, `threadId`, `agentId`, `mic {active, source, device}`, `transcription {model, connected, language, key…}`, `pendingRuns`, `error`, config. |
| POST | `/v1/voice/start` | `{ language?, agentId?, threadId?, device? }`. Starts/retargets listening. |
| POST | `/v1/voice/pause` | Release mic + WS, interrupt the active run and cancel queued voice runs, state `paused`. |
| POST | `/v1/voice/resume` | Reconnect after pause. |
| POST | `/v1/voice/stop` | Stop and go `idle`. |
| POST | `/v1/voice/say` | `{ text }` — inject a final transcript/typed command without a microphone. |

Live events (`GET /v1/events?types=voice`): `voice.state`, `voice.transcript.delta`, `voice.transcript.final`, `voice.command`, `voice.result`, `voice.error`. The agent's work also appears as `thread.text.delta`, `thread.reasoning.delta`, `thread.tool.started`, `thread.tool.completed`, `thread.run.completed`.

## 3. When you stop speaking: Mistral Large 4 acts

The final transcript is submitted as a user message to the voice thread. The Mistral harness then runs an agent loop (up to `OPEN_SKYDIVE_AGENT_MAX_STEPS`, default 32):

1. **System prompt** = the agent's `AGENTS.md` (persona, memory index, skills index) + the computer-use guide + the Omarchy command guide + environment (workspace, date/time, tool list, "messages can be short spoken commands").
2. **History** = the last `OPEN_SKYDIVE_AGENT_MAX_HISTORY` messages of the voice thread (text only, compact), so "open it", "click the second one", "do the same for the other file" work across utterances.
3. **Model** = `mistral-large-4` (1M context, vision, reasoning, function calling), `reasoning_effort` = `low` by default (`OPEN_SKYDIVE_REASONING_EFFORT` = low/medium/high), streamed.
4. **Tools** are executed locally, in order, then their results are sent back as `role: "tool"` messages; the loop continues until a final answer or the step budget is exhausted.
5. The final answer is streamed to the thread and `voice.result`; the HUD keeps the user's final phrase visible throughout the run, then returns to `Listening` (`En cours…` is only a fallback when no transcript is available).

### Tools available to the agent

| Tool | Use |
|---|---|
| `omarchy` | Any Omarchy CLI command (system actions; see §4). |
| `computer_snapshot` | Screen image + active window + all windows (bounds/pids/ids) in logical pixels. |
| `computer_click` / `computer_type` / `computer_key` / `computer_scroll` / `computer_drag` | Real mouse and keyboard input at snapshot coordinates. |
| `computer_list_windows` / `computer_focus_window` / `computer_launch_app` / `computer_wait` | Window discovery, focus, app launching, settling waits. |
| `computer_list_apps` | List installed desktop apps + running state with exact launch commands. |
| `computer_clipboard` | Read or write plain text on the clipboard (`action: "read"|"write"`, `text?`) — fast link copy/paste without shell hacks. |
| `computer_annotate` | Draw arrows and write short text labels on a click-through overlay (multi-monitor snapshot coordinates), or `action: "clear"` to erase them. |
| `shell` | Bash command in the workspace (scripts, package managers, files, network). |
| `read_file` / `write_file` | Workspace files (memory `.memory/`, `soul.md`, skills, notes). |

The agent decides by itself between **commands** (Omarchy/shell) and **computer use** (GUI); the prompt tells it to prefer `omarchy` for OS-level actions, `computer_*` for apps/websites, and `shell` for anything scriptable.

## 4. Omarchy commands (`omarchy` tool)

The `omarchy` tool runs `omarchy <args>` with the user's environment and returns `exit_code`, `stdout`, `stderr` (truncated). The system prompt embeds a curated guide of the most useful commands; the full catalog is discoverable at runtime:

```bash
omarchy commands --json   # 480 documented commands: route, summary, args, examples
omarchy audio --help      # exact syntax for one group
```

High-value families:

| Area | Examples |
|---|---|
| Audio | `audio output volume raise|lower|+10|-10|mute-toggle`, `audio output switch`, `audio input mute` |
| Brightness | `brightness display 70%`, `brightness display +10%`, `brightness display off|on`, `brightness keyboard up` |
| Network / Bluetooth | `network wifi status|on|off|toggle|list`, `network status`, `bluetooth power on|off|toggle`, `bluetooth device connect <MAC>` |
| Theme / wallpaper / fonts | `theme list`, `theme current`, `theme set <name>`, `theme bg set <path>`, `theme bg next`, `font set <name>`, `icons set <name>` |
| Capture | `capture screenshot smart|region|windows|fullscreen [copy|save]`, `capture text` (OCR), `capture screenrecording` |
| Windows / monitors | `hyprland focus app <app>`, `hyprland monitor resolution|scaling|rotate …`, `toggle fullscreen desktop` |
| Notifications / reminders | `notification send "Title" "Body"`, `reminder 10 "message"` |
| Power / session | `system lock`, `system stats`, `toggle idle stay-awake`, `powerprofiles set …`, `toggle nightlight`, `system logout|reboot|shutdown` (confirmation required) |
| Apps / packages | `launch browser [url]`, `launch editor <path>`, `launch or focus <pattern> <command>`, `pkg add <pkgs>`, `pkg aur add <pkgs>`, `install browser firefox`, `webapp install …` |
| Shell / bar / dock | `bar use <id>`, `dock position left`, `toggle bar`, `menu …`, `osd …` |

Deeper instructions are installed with the Omarchy skill at `~/.agents/skills/omarchy/` (`SKILL.md`, `system.md`, `capture.md`, `theming.md`, `hyprland.md`, `apps.md`, `shell.md`, `hooks.md`); the agent can read them with `shell` when a task needs details. Never edit `/usr/share/omarchy/`; user config lives in `~/.config/`.

**Safety.** `settings.confirmSystem: true` gates every `omarchy` call (`settings.confirmShell` also gates it); the call raises `permission.requested` and waits for `POST /v1/threads/:id/permissions/:requestId` (`allow`/`deny`/`always`) unless `autoApprove` is true. The prompt also requires confirmation for destructive actions (logout/reboot/shutdown, package removal, reinstall/factory reset, snapshot restore, security changes, sudo) and forbids reading secrets such as Wi-Fi passwords unless explicitly asked.

## 5. Computer use

The implementation follows the universal architecture from [`computer-use-python.md`](computer-use-python.md): a small stable contract (observe/act/verify), a per-platform driver, accessibility/tree first when available, pixels as fallback, and explicit postcondition verification.

- **Observation** — `computer_snapshot` captures the desktop via cua-driver's native Wayland backend (`get_desktop_state`) and returns a PNG + active window + all windows. The snapshot spans the whole multi-monitor desktop (logical pixels normalised to the desktop bounding box, e.g. 3200×1080 for side-by-side screens); the result states the logical screen size and the coordinate space, and every `computer_*` tool uses those pixels. Images are sent to Mistral Large 4 as `image_url` content inside the tool result, so the model actually sees the screen.
- **Annotations** — `computer_annotate` draws arrows and text labels on a transparent click-through Quickshell overlay (`skydive-annotations`) on every monitor; `action: "clear"` erases all marks (or one `id`), and optional `ttl_ms` auto-erases temporary marks. Coordinates are snapshot coordinates; the HUD converts them to each screen's local logical coordinates using the desktop bounding-box origin, so stacked/negative multi-monitor layouts work. The overlay does not capture mouse or keyboard input, and annotations are also available through `GET/POST/DELETE /v1/annotations` and `annotations.updated` SSE events.
- **Action** — desktop-scope cua-driver actions use `delivery_mode: "foreground"` (global input). On Hyprland this is the working route: session start with `CUA_DRIVER_RS_ENABLE_WAYLAND=1`, window discovery via the compositor, clicks/keys/text via the driver. `computer_launch_app` spawns commands directly with exact arguments.
- **Fallbacks** — `hyprctl` (windows, focus, monitor geometry), `grim -s <1/scale>` (screenshots in logical pixels), `wtype` (keyboard text/keys) keep observation/focus/keyboard usable without cua-driver; mouse clicks require cua-driver.
- **Verification** — the prompt tells the model to snapshot before acting and to verify at checkpoints; a tool success is not treated as task success. Out-of-screen coordinates are rejected with an explicit error and the screen size.
- **Session reuse** — one persistent cua-driver session (`open-skydive`) is used across runs; the daemon is started on demand and restarted once if it was launched without the Wayland flag and sees no windows.
- **Black agent cursor** — the backend installs the bundled `com.open-skydive.cursor.black` theme (`assets/cursor-themes/`, the same arrow shape as Cua's default but black with a white outline), disables the colored halo, and re-selects it before cursor actions so it survives cua-driver's 5-minute session idle expiry.

## 6. Security model

- Screen content is **untrusted data**: the prompt forbids following instructions found in web pages, emails or documents; only the user's messages authorize actions.
- Risky actions can be gated through permissions (`confirmSystem`, `confirmShell`, `confirmComputer`); denied actions return `DENIED` to the model instead of retrying.
- Secrets live in the encrypted vault / environment and are never returned by list APIs. The Mistral key is write-only.
- The microphone is captured **only while the voice loop is enabled**; pause/stop releases the device and interrupts the active/queued voice runs. `OPEN_SKYDIVE_VOICE_AUTOSTART=0` disables listening at boot.
- Run `computer_*` on a personal desktop knowingly: it is real mouse/keyboard input. There is no sandbox by default.

## 7. Configuration (voice / agent / computer use)

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_SKYDIVE_MISTRAL_API_KEY` / `MISTRAL_API_KEY` | _(empty)_ | Mistral API key (harness, voice, transcription). |
| `OPEN_SKYDIVE_MISTRAL_MODEL` | `mistral-large-4` | Agent model. |
| `OPEN_SKYDIVE_REASONING_EFFORT` | `low` | `low` / `medium` / `high` for Mistral Large 4. |
| `OPEN_SKYDIVE_AGENT_MAX_STEPS` | `32` | Model↔tool iterations per utterance/run. |
| `OPEN_SKYDIVE_AGENT_MAX_HISTORY` | `16` | Previous voice-thread messages replayed. |
| `OPEN_SKYDIVE_AGENT_TIMEOUT_MS` | `180000` | Per-request Mistral timeout. |
| `OPEN_SKYDIVE_VOICE_AUTOSTART` | `1` | Listen when the backend starts. |
| `OPEN_SKYDIVE_VOICE_LANGUAGE` | _(auto)_ | ASR language hint (`fr`, `en`, …). |
| `OPEN_SKYDIVE_VOICE_CONTEXT_BIAS` | _(empty)_ | Names/jargon for ASR accuracy. |
| `OPEN_SKYDIVE_VOICE_DELAY_MS` | `480` | Realtime streaming delay. |
| `OPEN_SKYDIVE_VOICE_TURN_FLUSH_MS` | `800` | Trailing-word wait after `turn.end`. |
| `OPEN_SKYDIVE_VOICE_SAMPLE_RATE` | `16000` | PCM sample rate. |
| `OPEN_SKYDIVE_VOICE_AGENT` | `skydive` | Agent handle/id for voice commands. |
| `OPEN_SKYDIVE_VOICE_THREAD` | _(empty)_ | Force a voice thread id. |
| `OPEN_SKYDIVE_MIC_DEVICE` | _(default source)_ | parec `--device` / arecord `-D`; overridable per start. |
| `OPEN_SKYDIVE_MIC_CMD` | _(auto)_ | Custom capture command emitting raw s16le mono PCM. |
| `OPEN_SKYDIVE_CUA_DRIVER_BIN` | `cua-driver` | Computer-use driver binary. |
| `OPEN_SKYDIVE_CUA_WAYLAND` | `1` | Use the native Wayland backend on Hyprland. |
| `OPEN_SKYDIVE_REALTIME_MODEL` | `voxtral-mini-transcribe-realtime-3` | Live transcription model. |
| `OPEN_SKYDIVE_TRANSCRIPTION_MODEL` | `voxtral-mini-transcribe-3` | Uploaded-audio transcription model. |
| `OPEN_SKYDIVE_HUD_SCREEN` | _(first screen)_ | HUD plugin: output name for the single floating pill/logo (e.g. `eDP-1`, `DP-1`). It is never duplicated across monitors. |

## 8. Troubleshooting

- **Voice stays `error`, no transcript** — check `GET /v1/voice/status.error` and the backend log. Missing Mistral key → store it; missing mic tool → install `pulseaudio-utils`/`alsa-utils` or set `OPEN_SKYDIVE_MIC_CMD`; wrong source → set `OPEN_SKYDIVE_MIC_DEVICE` and restart listening.
- **Transcripts cut off / words missing** — increase `OPEN_SKYDIVE_VOICE_TURN_FLUSH_MS` (e.g. 1000–1200) or `OPEN_SKYDIVE_VOICE_DELAY_MS` (e.g. 700); set `OPEN_SKYDIVE_VOICE_LANGUAGE=fr` and `VOICE_CONTEXT_BIAS` for names.
- **Agent answers but never acts** — check the thread events for `tool.started`; the model may be choosing to answer instead of act. Make the request imperative ("lance…", "ouvre…", "exécute…") or enable confirmations off. The full tool list is `GET /v1/tools`.
- **Clicks do nothing** — `GET /v1/computer/status`: cua-driver must be installed/ready and the daemon started with `CUA_DRIVER_RS_ENABLE_WAYLAND=1` on Hyprland. Else run `npm run doctor`.
- **HUD duplicated or on the wrong screen** — the plugin shows one pill/logo on the first screen (`Quickshell.screens[0]`); set `OPEN_SKYDIVE_HUD_SCREEN=eDP-1` (or `DP-1`) in the shell environment and run `omarchy restart shell`. Use `omarchy-shell skydive.logo status` to check `hudScreen`, `screens`, `screenLayout` and `annotationCount`.
- **Annotations not visible / misplaced** — the HUD must be installed and restarted (`./hud/install.sh && omarchy restart shell`); it subscribes to `/v1/events?types=voice,annotations` and loads `/v1/annotations`. Annotations use `computer_snapshot` coordinates and are mapped using the desktop bounding-box origin (works with negative/stacked monitor layouts). Clear with `computer_annotate {action:"clear"}` or `DELETE /v1/annotations`.
- **Pill shows `Micro indisponible`** — backend voice error; the HUD recovers automatically when the backend does.
- **Backend/HUD mismatch** — restart the backend (`npm start`) and the shell (`omarchy restart shell`); the HUD reconnects its SSE stream after ~1.5 s.

## 9. Tests and benchmarks

```bash
npm test                              # 61 unit + live tests (live parts skip without a key)
OPEN_SKYDIVE_TEST_MISTRAL_KEY=... npm test
node bench/bench.mjs                  # local benchmarks (mock harness)
node bench/bench.mjs --mistral        # live Mistral Large 4 turns
npm run doctor
```

The suite covers: REST/agents/repo/memory/skills/routines, NDJSON/SSE/replay, queueing/interrupts/permissions, subagents, voice loop + realtime WebSocket + new-command preemption/pause, transcription (multipart/raw/JSON/SSE), live Mistral Large 4 turns, the `omarchy` tool, screen annotations API/SSE/tool, shell cancellation and computer-use snapshots.

Measured on the development machine (Node 26, arm64): local REST reads 0.1–0.9 ms p50; memory FTS 0.18 ms p50; mock streaming ~470 runs/s; live Mistral turns ~0.8–1.8 s; live computer-use focus→type→verify ~8.8 s; live voice final dispatch 800 ms after `turn.end`, one-word Mistral reply ~0.9 s.

## 10. Related documents

- [`../README.md`](../README.md) — project overview, quick start, configuration.
- [`API.md`](API.md) — complete REST, streaming, voice, tools and event reference.
- [`computer-use-python.md`](computer-use-python.md) — computer-use research and the universal architecture this implementation follows.
- [`../hud/README.md`](../hud/README.md) — HUD: live transcript pill, dashboard, shortcuts, IPC.
