# Open-Skydive HUD — floating logo, pill and Models window

A compact Omarchy Shell plugin (`skydive.logo`) that puts the Open-Skydive mark at the top center of the desktop and provides a minimal, OpenAI-style model picker. Everything runs inside the existing Omarchy Shell / Quickshell process: no Electron app, no normal client window, no animation.

## What you get

- **Fixed logo + "Listening" pill** at the top center of the screen.
  - The logo stays in front; the frosted warm-beige pill sits behind it.
  - The pill and the stop button share the same warm/neutral palette — no blue.
  - The stop button is a 28 × 28 px black circle with a 10 × 10 px off-white square centered pixel-perfectly at `(9, 9)`.
  - Clicking stop toggles **Listening ↔ Paused** (black circular play icon when paused); nothing else closes or moves.
  - Only the pill's rounded rectangle takes pointer input. The logo and the rest of the strip are click-through.
- **Models window** (`Modèles`), opened by clicking the pill (outside the stop button).
  - Same frosted warm-beige palette as the pill, flat and minimal, neutral black/white controls.
  - **Modèle d'IA**: searchable list of every model reported by `opencode models`, with provider filters (`Tous`, `opencode-go`, `mistral`, `opencode`, `deepseek`, …). On this machine that is 60 models.
  - **Transcription en direct**: the three Mistral Voxtral models exposed by the Open-Skydive backend (`src/audio.ts`): `voxtral-mini-transcribe-3` (default), `voxtral-small-transcribe-3`, `voxtral-mini-latest`.
  - Choosing models updates a local draft; the single **Enregistrer** button applies both selections to `~/.config/skydive/settings.json` and hides the window.
  - Closing without saving (top-right **✕**, **Escape**, or a click on the dimmed backdrop) hides the window and discards the draft. The footer has no "Masquer" / "Masquer le widget" buttons.
- **Hide / restore shortcuts** (optional Hyprland bindings, installed separately):
  - `Super + Shift + Alt + S` — show/hide the floating logo + pill widget (also available over IPC: `hideWidget`, `showWidget`, `toggleWidget`).
  - `Super + Shift + Alt + O` — open the Models window.
  - Both still work when the widget is hidden, through the plugin's IPC handler. The footer of the Models window shows the widget shortcut as a hint.

## Files

| File | Purpose |
|---|---|
| `hud/Service.qml` | Quickshell/Omarchy service: HUD overlay, Models overlay, persistence, IPC |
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

### Optional Hyprland shortcuts

Add to `~/.config/hypr/bindings.lua`, then reload Hyprland (`hyprctl reload`):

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
  "transcriptionModel": "voxtral-mini-latest",
  "widgetHidden": false
}
```

- `aiModel` — full `provider/model` id from `opencode models`.
- `transcriptionModel` — one of `voxtral-mini-transcribe-3`, `voxtral-small-transcribe-3`, `voxtral-mini-latest`.
- `widgetHidden` — `true` hides the logo + pill; restore with the shortcut or IPC.

The file is watched live, so external edits update the UI as well. UI model selections stay in memory until **Enregistrer** is pressed; `widgetHidden` is persisted by `toggleWidget` / `hideWidget` / `showWidget`.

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
omarchy-shell skydive.logo selectAiModel 'opencode-go/gpt-5.6-luna'
omarchy-shell skydive.logo selectTranscriptionModel 'voxtral-mini-transcribe-3'
omarchy-shell skydive.logo saveSettings
```

`selectAiModel` / `selectTranscriptionModel` change the draft only; call `saveSettings` to persist both selections (same as the **Enregistrer** button) or `closeSettings` to discard. `status` returns JSON with `widgetHidden`, `settingsOpen`, `listening`, `aiModel`, `transcriptionModel`, `savedAiModel`, `savedTranscriptionModel`.

## Model sources

- **AI models**: `opencode models` is executed by a `Quickshell.Io.Process` when the plugin starts and when the Models window opens. Output is parsed as `provider/model`, deduplicated, sorted by provider order (`opencode-go`, `mistral`, `opencode`, `deepseek`, then others) and shown in a `ListView`. If the CLI is unavailable, a small built-in fallback list is used and a note is shown.
- **Live transcription models**: mirror `TRANSCRIPTION_MODELS` in `src/audio.ts` (Mistral Voxtral transcription, sync + SSE streaming). Keep these lists in sync if the backend adds models.

## Design notes

- Palette comes from the "Listening" pill: beige gradient `#f8ede8 → #f1e2dd → #e7d7d3`, dark plum text `#392d40`, soft translucent white surfaces, no blue accent anywhere in the HUD or the Models window.
- The stop button on the pill is neutral black (`#242424 → #0d0d0d`) with an off-white glyph.
- Geometry of the fixed widget: `widgetWidth: 168`, `widgetHeight: 172`, `logoSize: 94`, `logoY: 36`, pill `138 × 44` at `y: 112`. No timers or animations move it.
- `OverlayWindow` (from `qs.Ui`) is used for the Models window so it gets exclusive keyboard focus while open (for search and Escape) and unmaps completely when hidden. The HUD layer stays input-transparent except for the pill.
- The Models window footer contains only the **Enregistrer** action (plus the subtle shortcut hint); there are no separate "Masquer" or "Masquer le widget" buttons. Clicking **✕**, pressing **Escape**, or clicking the backdrop hides the window and cancels unsaved changes.
- All displayed model strings from the local CLI are rendered as `Text.PlainText`.

## Remove

- Hide the floating widget: `Super + Shift + Alt + S` (or `omarchy-shell skydive.logo toggleWidget`).
- Hide the Models window without saving: **✕**, **Escape**, or click the backdrop; save and hide with **Enregistrer**.
- Remove permanently: delete `skydive.logo` from `plugins` in `~/.config/omarchy/shell.json` and run `omarchy restart shell`.
