# Open-Skydive HUD — floating logo, Listening pill and mini dashboard

A compact Omarchy Shell plugin (`skydive.logo`) that puts the Skydive mark at the top center of the desktop and provides a frosted, warm-beige mini dashboard for the Mistral transcription API, the Voxtral model choice and live backend statistics. Everything runs inside the existing Omarchy Shell / Quickshell process: no Electron app, no normal client window, no animation.

## What you get

### Floating HUD

- **Fixed logo + live "Listening" pill** at the top center of **one** screen only — the primary/first screen (`eDP-1` here), never duplicated on the internal + external displays. Set `OPEN_SKYDIVE_HUD_SCREEN=DP-1` (output name) in the shell environment to choose another screen.
  - Logo in front, frosted warm-beige pill behind it.
  - Warm/neutral palette everywhere — no blue — including the pill and the dashboard.
  - **Live transcription:** while listening, the pill displays what you are saying in real time (partial Voxtral transcript from the backend SSE stream). Its container width follows the measured transcript width **live** (from 138 px up to a 340 px cap, measured with `TextMetrics` using the label font); with nothing spoken it shows `Listening`; after you stop speaking, the final phrase stays visible while Mistral Large 4 executes the command (no `Listening → transcript → En cours…` flicker), then the pill returns to `Listening`. When the transcript exceeds the cap, the label elides from the left so the end stays readable with a leading ellipsis (`… fin du texte`).
  - The pill listens to `GET /v1/events?types=voice,annotations` (`voice.state`, `voice.transcript.delta`, `voice.transcript.final`, `voice.result`, `voice.error`, `annotations.updated`) and reconnects automatically if the backend restarts.
  - Black 28 × 28 px stop button with a 10 × 10 px off-white square centered pixel-perfectly at `(9, 9)`.
  - Clicking stop pauses/resumes the **backend voice loop** (`POST /v1/voice/pause` / `/v1/voice/resume`) and toggles **Listening ↔ Paused** (black circular play icon when paused). Pausing really stops: the backend releases the mic + realtime WebSocket and interrupts the active voice run plus cancels queued utterances. Nothing moves or closes. A new spoken command automatically replaces the task in progress.
  - Only the pill's rounded rectangle takes pointer input; the logo and the rest of the strip are click-through.
  - Clicking the pill (outside the stop button) opens the dashboard.

### Screen annotations overlay (`skydive-annotations`)

- The plugin draws the backend's `GET /v1/annotations` (and `annotations.updated` SSE events) as **arrows and text** on top of every monitor while annotations exist: a full-screen transparent layer-shell surface per output, with an empty input mask (`mask: Region { width: 0; height: 0 }`) and no keyboard focus, so it is completely **click-through** and never steals input.
- Coordinates are the `computer_snapshot` logical desktop space (multi-monitor bounding box). The HUD converts them using `snapshotOriginX/Y` (min screen x/y across `Quickshell.screens`) minus each screen's logic origin, so arrows/text land on the right monitor even when outputs are stacked or have negative coordinates.
- Style: bold orange `#ff5a36` fill with a white outline for contrast on any wallpaper (color/size/width overridable by the tool); text supports multiple lines. Annotations persist until the agent calls `computer_annotate {action:"clear"}` / `DELETE /v1/annotations`, or a `ttl_ms` expires.
- Example: `curl -X POST http://127.0.0.1:4517/v1/annotations -H 'content-type: application/json' -d '{"shapes":[{"kind":"arrow","from_x":200,"from_y":260,"to_x":700,"to_y":460},{"kind":"text","x":740,"y":430,"text":"Clique ici"}]}'` then `curl -X DELETE http://127.0.0.1:4517/v1/annotations`.

### Mini dashboard (`Tableau de bord`)

Opened by clicking the pill. Styled with the exact pill palette (warm beige gradient `#f8ede8 → #f1e2dd → #e7d7d3`, plum text `#392d40`, translucent white surfaces) and an OpenAI-like minimal bento layout.

- **Header** — logo, “Skydive / Tableau de bord”, live backend status chip (`Backend en ligne` / `Backend hors ligne`), refresh icon, close **✕**.
- **API Mistral**
  - Masked API-key field (`echoMode: Password`); leaves empty to keep the current key.
  - Live connection state and key source: `Coffre Open-Skydive`, `Variable d'environnement`, or `Non configurée` (the legacy `OpenCode` label is kept only for older backends).
  - Saving happens through the single **Enregistrer** button: if a key is typed, it is stored via `PUT /v1/secrets/MISTRAL_API_KEY` in the encrypted backend vault (AES-256-GCM) before the model is saved and the window closes.
  - `Retirer la clé` appears only when a key is stored in the vault and calls `DELETE /v1/secrets/MISTRAL_API_KEY`.
  - Footer line shows protocol facts from the backend: `Streaming SSE · 100 Mo max · /v1/audio/transcriptions`.
- **Modèle de transcription**
  - Radio list built from the backend's `/v1/status` transcription catalog (fallback: the three Voxtral models below), with compact name + monospace id rows.
  - `voxtral-mini-transcribe-3` (default), `voxtral-small-transcribe-3`, `voxtral-mini-latest`.
  - Selection is a draft until **Enregistrer**; closing without saving restores the saved model.
- **Statistiques** (7 rolling days, refreshed on open, every 15 s while open, and via the refresh button)
  - Four KPI tiles: **Runs** (with failure count if any), **Tokens** (input + output), **Latence TTFT** (average or `—`), **Coût**.
  - **Activité**: 7-day bar chart of daily tokens (`inputTokens + outputTokens` from `/v1/usage?days=7`), weekday labels, per-bar values when non-zero, and a calm empty state when no activity exists.
  - **Système**: Agents, Threads, Routines, Actifs (`counts` from `/v1/status`); Appels vocaux (`POST /v1/audio/transcriptions` count), Latence (average ms), Mémoire (RSS from `/v1/metrics`).
- **Footer** — shortcut hint on the left and the single **Enregistrer** button on the right (no “Masquer” / “Masquer le widget” buttons).
  - **Enregistrer** saves the Mistral key (when typed), applies the transcription model to `~/.config/skydive/settings.json`, and hides the window.
  - **✕**, **Escape**, or clicking the dimmed backdrop hides the window and discards unsaved drafts.

### Shortcuts (optional Hyprland bindings)

- `Super + Shift + Alt + S` — show/hide the floating logo + pill widget.
- `Super + Shift + Alt + O` — open the dashboard.
- Both work while the widget is hidden, through the plugin's IPC handler. The dashboard footer shows the widget shortcut as a hint.

## Backend requirement

The dashboard reads the local Open-Skydive backend (default `http://127.0.0.1:4517`; override with `OPEN_SKYDIVE_URL` or `SKYDIVE_BACKEND_URL` in the shell environment). Start it from the repository root:

```bash
npm start
```

If the backend is unreachable, the header chip reads `Backend hors ligne`, KPI values show `—`, and saving a new Mistral key is blocked with an explicit message. The model draft can still be chosen and saved locally.

### Voice, Omarchy and computer use

The HUD is the voice surface of the backend. When you stop speaking, the final transcript is sent to **Mistral Large 4**, which can execute **Omarchy CLI commands** (volume, brightness, Wi-Fi, Bluetooth, theme, screenshots/OCR, notifications, windows, power, packages…), use **computer-use** (screen, mouse, keyboard, apps), or run shell commands — see [`docs/GUIDE.md`](../docs/GUIDE.md). The pill shows the live partial transcript (SSE `voice.transcript.delta`), keeps the final phrase visible while the agent acts, and returns to `Listening`.

| UI block | Backend endpoint |
|---|---|
| Status chip, counts, transcription catalog, key source | `GET /v1/status` |
| Live transcript + voice state + annotations (SSE) | `GET /v1/events?types=voice,annotations` (`voice.transcript.delta`, `voice.state`, `voice.transcript.final`, `voice.result`, `annotations.updated`) |
| Voice status / pause / resume / start | `GET /v1/voice/status`, `POST /v1/voice/pause`, `POST /v1/voice/resume`, `POST /v1/voice/start` |
| Screen annotations (load + live draw/erase) | `GET /v1/annotations` (+ SSE `annotations.updated`), `POST /v1/annotations`, `DELETE /v1/annotations`, `DELETE /v1/annotations/:id` |
| KPI tiles + 7-day activity chart | `GET /v1/usage?days=7` |
| Audio call count/latency, RSS memory | `GET /v1/metrics` |
| Vault key presence (`MISTRAL_API_KEY`) | `GET /v1/secrets` |
| Save a new key from **Enregistrer** | `PUT /v1/secrets/MISTRAL_API_KEY` (`{"value":"…"}`) |
| `Retirer la clé` | `DELETE /v1/secrets/MISTRAL_API_KEY` |

The key is never returned by any endpoint and is never rendered back into the field. HTTP calls are local `curl` subprocesses with short timeouts; no telemetry or external network access happens in the HUD.

## Files

| File | Purpose |
|---|---|
| `hud/Service.qml` | Quickshell/Omarchy service: single-screen HUD overlay, full-screen annotation overlay (Canvas), dashboard overlay, persistence, backend polling, IPC |
| `hud/manifest.json` | Plugin manifest (`kinds: ["service"]`, id `skydive.logo`) |
| `hud/logo.png` | Transparent 1024 × 1024 logo mark (installed as `skydive-logo.png`) |
| `hud/install.sh` | Copies the plugin to `~/.config/omarchy/plugins/skydive.logo/`, seeds settings, enables the plugin in `shell.json` |
| `hud/README.md` | This document |

Installed layout:

```
~/.config/omarchy/plugins/skydive.logo/
  Service.qml
  manifest.json
  skydive-logo.png
~/.config/skydive/settings.json
```

## Install / update

```bash
./hud/install.sh
omarchy restart shell
```

The installer only adds `{ "id": "skydive.logo" }` to `plugins` in `~/.config/omarchy/shell.json` if missing (after a timestamped backup). It never overwrites an existing `~/.config/skydive/settings.json`.

Optional Hyprland shortcuts in `~/.config/hypr/bindings.lua` (then `hyprctl reload`):

```lua
o.bind("SUPER + SHIFT + ALT + S", "Skydive : afficher/masquer le widget", "omarchy-shell skydive.logo toggleWidget")
o.bind("SUPER + SHIFT + ALT + O", "Skydive : ouvrir les modèles", "omarchy-shell skydive.logo openSettings")
```

These chords were unused before adding them in this setup.

## Settings file

`~/.config/skydive/settings.json`:

```json
{
  "aiModel": "opencode-go/deepseek-v4.1-flash",
  "transcriptionModel": "voxtral-mini-transcribe-3",
  "widgetHidden": false
}
```

- `transcriptionModel` — chosen Voxtral model; updated only by **Enregistrer** (or the IPC `saveSettings`).
- `aiModel` — kept for backward compatibility; the AI model picker was removed from the dashboard.
- `widgetHidden` — `true` hides the logo + pill; persist via `toggleWidget` / `hideWidget` / `showWidget`, restore with `Super + Shift + Alt + S`.

The file is watched live, so external edits update the UI as well.

## IPC API

The plugin registers a `ShellIpc` target named `skydive.logo`:

```bash
omarchy-shell skydive.logo status
omarchy-shell skydive.logo openSettings
omarchy-shell skydive.logo closeSettings
omarchy-shell skydive.logo toggleSettings
omarchy-shell skydive.logo toggleWidget
omarchy-shell skydive.logo hideWidget
omarchy-shell skydive.logo showWidget
omarchy-shell skydive.logo refreshBackend
omarchy-shell skydive.logo selectTranscriptionModel 'voxtral-mini-latest'
omarchy-shell skydive.logo saveSettings
omarchy-shell skydive.logo saveApiKey 'votre-cle-mistral'
omarchy-shell skydive.logo removeVaultKey
omarchy-shell skydive.logo toggleListening
omarchy-shell skydive.logo pauseVoice
omarchy-shell skydive.logo resumeVoice
```

- `selectTranscriptionModel` changes the draft only; call `saveSettings` to persist (same as **Enregistrer**) or `closeSettings` to discard.
- `saveApiKey` stores the Mistral key through the backend vault and then saves + closes the dashboard, exactly like typing a key and pressing **Enregistrer**.
- `status` returns JSON with `widgetHidden`, `settingsOpen`, `listening`, `voiceState`, `liveTranscript`, `transcriptionModel`, `savedTranscriptionModel`, `backendOnline`, `mistralConfigured`, `mistralSource`, `hudScreen`, `screens`, `screenLayout` (x/y/width/height logical per screen), `snapshotOrigin` (desktop bounding-box origin for annotations) and `annotationCount`.

## Model sources

- **Transcription models**: read from `GET /v1/status` → `transcription.models` (the Mistral Voxtral catalog in `src/audio.ts`); local fallback contains `voxtral-mini-transcribe-3`, `voxtral-small-transcribe-3`, `voxtral-mini-latest`. Keep both in sync if the backend adds models.
- **Stats**: all values come from the backend endpoints above. Nothing is fabricated: a fresh database displays `0`, `—`, `0,00 $` and the empty-activity message.

## Design notes

- Palette comes from the "Listening" pill: warm beige gradient, plum text `#392d40`, soft translucent white cards, neutral black primary button. No blue accents anywhere in the HUD or dashboard.
- Layout: 760 × 636 px card centered over a dimmed warm backdrop — header, API Mistral + model cards, four KPI tiles, activity chart + system panel, footer.
- Typography: Adwaita Sans for labels/values, JetBrainsMono Nerd Font for model ids and endpoint details; formatting uses French thousands separators and narrow no-break spaces.
- The HUD layer stays input-transparent except for the pill. `OverlayWindow` (from `qs.Ui`) gives the dashboard exclusive keyboard focus while open (search field, Escape) and unmaps completely when hidden. Annotation layers are unmapped when there are no annotations and use an empty input mask when visible, so they never block clicks.
- All strings from the backend or CLI are rendered as `Text.PlainText`.

## Remove

- Hide the floating widget: `Super + Shift + Alt + S` (or `omarchy-shell skydive.logo toggleWidget`).
- Hide the dashboard: **✕**, **Escape**, or click the backdrop (cancel); **Enregistrer** saves and hides.
- Remove permanently: delete `skydive.logo` from `plugins` in `~/.config/omarchy/shell.json` and run `omarchy restart shell`.
