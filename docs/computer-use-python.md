# Computer use in Python — toward a universal system

> Desk research conducted on **14 December 2026**.
> Goal: understand the Python “computer use” ecosystem and define a universal architecture (Linux / macOS / Windows / browser) usable in an agent backend such as Open-Skydive.
> Versions, scores and APIs evolve quickly: sources are listed at the end of the document.

---

## 1. Executive summary

- **Computer use** = an agent operating a graphical interface in a closed loop: it **observes** the screen (capture + accessibility tree), **decides** on an action (vision/language model or rules), **acts** (mouse, keyboard, semantic APIs), then **verifies** the resulting state.
- **There is no single, reliable, maintained Python library that does everything, everywhere.** PyAutoGUI, the classic, has not published a release since May 2023 and still does not support Wayland (issue #111 open since 2016). Serious projects in 2026 separate the **automation driver** (per OS/session) from the **agent loop** (model + planning).
- **The “universal system” is built in layers**:
  1. a minimal, stable **backend contract** (`screenshot`, `snapshot`, `click`, `type_text`, `press_key`, `scroll`, `drag`, `list_windows`, `verify`);
  2. **per-platform backends**: AT-SPI2 + portal/libei/wlr-protocols/X11 on Linux, UI Automation + SendInput on Windows, AX + CGEvent on macOS, **CDP/Playwright for the web** (the web should not go through pixels when the DOM is available);
  3. **unified perception**: accessibility tree first, pixels/OCR/visual grounding as fallback (OmniParser, Set-of-Marks);
  4. an **agent loop** with systematic postcondition verification, element-based actions rather than coordinates when possible;
  5. a **security layer**: human approval of irreversible actions, VM/container sandbox, explicit refusals never bypassed.
- **Pragmatic 2026 choice**:
  - **Ready-to-use universal driver**: `cua-driver` (trycua/cua project, Rust core, MCP + CLI + `cua-driver` Python SDK), already installed on this machine in **0.73.0** (Linux aarch64). It covers macOS, Windows and Linux (X11/XWayland/Wayland), exposes the accessibility tree, captures, actions via `element_token`, scripts, verification and recording.
  - **Native Python libraries to consider as needed**: `xa11y` (CSS-like selectors on the accessibility tree, Rust + Python binding), `touchpoint-py` (AT-SPI2/UIA/AX + CDP + MCP server), `pyguitest` (GPL, very broad Wayland/X11/Windows/macOS coverage, `gui.supports(...)`), `locum` (alpha, selectors and pixel fallback), `computeruseprotocol` (CUP protocol, tree + actions + MCP).
  - **Agent framework**: `Agent-S` (`pip install gui-agents`), trycua's `cua-agent`, or a homegrown loop on top of the Anthropic / OpenAI / Gemini SDKs.
  - **Models**: Anthropic `computer_toolset_20260801` / `computer_20251124`, OpenAI `ComputerToolset`, Gemini `ComputerUse` (normalized 0–999 coordinates), or open-source (UI-TARS-1.5-7B as a grounding model, OmniParser as a screen parser).
- **No magic**: the “universal” aspect comes down to abstraction and **capability detection** (`supports()` / `doctor`). A backend must state what it can do and cleanly refuse the rest, rather than silently falling back to a method that does not reach the target.

---

## 2. What “computer use” covers

A complete computer use system has five responsibilities:

| Layer | Role | Concrete examples |
|---|---|---|
| **Perception** | See the state of the interface | screenshot, accessibility tree, DOM/CDP, OCR, element detection (OmniParser) |
| **Grounding** | Turn “the Save button” or an intent into an executable target | semantic locator (`button[name='Save']`), element labeled `[e17]`, bounding box, coordinates |
| **Action** | Execute mouse/keyboard/API | `click`, `type`, `key`, `scroll`, `drag`, `set_value`, `invoke` |
| **Verification** | Prove that the action produced the expected effect | re-read state, diff changes, `verify_state`, business postcondition |
| **Policy / security** | Frame what is allowed | human approval, sandbox, allowlist, logging, consent refusal |

The term **Computer-Use 2.0** (used by Cua) adds the idea that the agent must be able to **switch from one tool to another within the same task**: code/API/CLI when that is more reliable, graphical interface when the application does not expose an API.

---

## 3. Under the hood: the layers to abstract

### 3.1 Perception

#### Screenshot

| Platform | Mechanisms | Notes |
|---|---|---|
| **Linux X11 / XWayland** | `XGetImage`, `mss`, `python-xlib`; `mss` remains simple and fast | XWayland only sees X clients, not native Wayland surfaces |
| **Linux Wayland** | `xdg-desktop-portal` **ScreenCast** portal (+ PipeWire) or **Screenshot**; `grim` (wlroots: Hyprland, Sway, niri); `hyprctl` (Hyprland); GNOME Shell extension; KWin capture (supported by cua-driver on KDE) | The portal may ask for consent; Hyprland does not implement the RemoteDesktop portal for input (see 3.2); `surface_identity_unproven` = unattested capture, do not invent coordinates |
| **Windows** | GDI `BitBlt`, `PrintWindow` (non-occluded window), Windows Graphics Capture | `pywinauto`/`mss`/`cua-driver` |
| **macOS** | ScreenCaptureKit, `screencapture -l` (window), **Screen Recording** permissions | `screencapture` is provided by the OS |
| **Browser** | Playwright `screenshot`, CDP `Page.captureScreenshot` | Prefer the DOM for action, the capture for visual inspection |

Universal points of attention:

- **HiDPI / scaling**: logical points (macOS, Wayland) are not image pixels. Always keep the image `width x height`, the actual screen size and the **scale factor**; convert before acting.
- **Resized captures**: never infer coordinates from an unattested preview. cua-driver caps captures by default at ~1.15 Mpx (long side ≤ 1568 px) and exposes `frame_scale` / `screenshot_original_width` to remap clicks; `zoom` lets you read small controls.
- **Multi-monitor / targeted window**: distinguish “entire desktop” and “exact window”. A window capture contains neither transient dialogs nor menus; cua-driver exposes `dialogs` and `popups` separately.

#### Accessibility tree (the semantic path)

| Platform | API | Python access |
|---|---|---|
| Linux | **AT-SPI2** (D-Bus) | `pyatspi` / PyGObject, or native (zbus) in cua-driver; `atspi` via pyguitest/xa11y/touchpoint/CUP |
| Windows | **UI Automation (UIA)** | `pywinauto`, `comtypes`, bindings from the above libraries |
| macOS | **AXUIElement** (Accessibility) | `pyobjc` (`ApplicationServices`), or wrappers |
| Web / Electron / Chromium | **CDP** / Playwright | Playwright Python, cua-driver `browser_*` |

Advantages: a control is found by **role + name** (`button "Save"`), its **states** (checked, disabled, selected), its **bounds** and its **actions** (`press`, `set_value`, `toggle`, `expand`…) can be read. The action can be **invoked** on the native API side without touching the pointer — therefore robust to window movement, DPI, theme, and usable in the background.

Limitations: canvas/game/legacy applications publish nothing; Electron/Chromium require CDP or accessibility enabled; some trees are noisy or truncated. cua-driver addresses this with bounded reads (`query`, `max_elements`, `max_depth`), diffs (`since: "latest"`) and an explicit pixel fallback.

#### Visual parsing when the tree is missing

- **OmniParser** (Microsoft): converts a capture into interactive elements labeled with bounding boxes (YOLOv9-E detector + captioning model of the Florence type). It is not an agent: it is the **perception layer** to plug under a VLM. Since July 2026, the detector (`icon_detect_v3`) and the captioning models are under the MIT license.
- **Set-of-Marks (SoM)**: draw numbers on the capture and ask the model to choose `#17` rather than invent coordinates. This is what the `OMNI` loop of `cua-agent` does.
- **OCR**: Tesseract, RapidOCR/PaddleOCR for interfaces without a tree or detector.
- **Always normalize** the result into the same element schema (`id`, `role`, `name`, `bounds`, `states`, `actions`, `source`) so that the agent loop does not depend on the backend.

### 3.2 Action (keyboard/mouse input)

| Platform | Path | Details / limitations |
|---|---|---|
| **Linux X11 / XWayland** | XTEST (`xdotool`, `python-xlib`, `pynput`) | Does not reach native Wayland windows; `xdotool` absent on this machine but installable |
| **Linux Wayland — GNOME / KDE** | **libei** via the `org.freedesktop.portal.RemoteDesktop` portal (`ConnectToEIS`) | User consent on first use, then `restore_token`; GNOME 46+ / Plasma 6; no bypassing refusal |
| **Linux Wayland — wlroots (Hyprland, Sway, niri, river…)** | `zwp_virtual_keyboard_v1`, `zwlr_virtual_pointer_v1`, `zwlr_foreign_toplevel_management_v1` protocols | Preferred path on Hyprland; tools: `wtype`, `wayland-automation`, `wdotool`, `python-libei` bindings (partial), `pyguitest`, `cua-driver` with native Wayland backend (`CUA_DRIVER_RS_ENABLE_WAYLAND=1`) |
| **Linux Wayland — generic** | `/dev/uinput` (`ydotool`, `uinput`) | Bypasses the compositor's consent model, requires permissions/udev, no focus awareness; to be reserved as a fallback |
| **Windows** | `SendInput` (`pywinauto`, `pynput`), UIA (`InvokePattern`, `ValuePattern`, `TogglePattern`…) | UIA first; `PrintWindow` to capture an occluded window |
| **macOS** | `CGEventPost` (Quartz/pyobjc), AX API (`AXUIElementPerformAction`, `AXUIElementSetAttributeValue`) | **Accessibility** + **Screen Recording** permissions; restart the terminal after granting |
| **Web** | Playwright / CDP (DOM, refs, keyboard/mouse) | Do not drive a browser by pixels if the DOM is accessible |

**The Hyprland case (current machine)**: `xdg-desktop-portal-hyprland` 1.3.11 still does not expose `RemoteDesktop`; a PR (#402, opened in May 2026, updated in November 2026) adds `ConnectToEIS`, not yet merged. So on Hyprland: **no libei via portal** in practice → use the wlr protocols (via `wtype`, `wayland-automation`, cua-driver), or `/dev/uinput` as a fallback. `hyprctl` gives window geometry and focus, which allows precise window targeting despite the absence of a portable Wayland protocol for surface geometry.

**Golden rule**: act by **element** (`element_token`, selector) first; coordinates only serve surfaces absent from the tree, and require a fresh capture of the **same target**.

### 3.3 Focus, windows and verification

- **Explicitly target** each read and each action (pid + window_id, or desktop + display_id). A session is lifecycle metadata, not an authorization nor a capture scope.
- **Background vs foreground**: cua-driver attempts the action in the background without stealing focus; `delivery_mode: "foreground"` is a visible takeover by the user, to be used only if authorized and after proving that the background path is unavailable.
- **A single controller** for a shared desktop: separate sessions and cursors isolate neither keyboard focus nor application state.
- **Verify at checkpoints**: re-read the state after a significant change; an exit code of 0 or `unverifiable` does not prove success. In case of an interleaved dialog/consent, handle it then re-verify that the initial action did happen.
- **Batching**: group known actions (`run_steps` with delta observation) or script a loop (`run_script`) to avoid a model round-trip per click; but stop at the first failure and never blindly replay a partial action.

---

## 4. Python ecosystem (state as of December 2026)

### 4.1 Drivers and automation libraries

| Project / package | Role | Approach | Platforms | Strengths | Limitations / license |
|---|---|---|---|---|---|
| **cua-driver** (`trycua/cua`, binary + `cua-driver` Python SDK) | Universal driver, MCP + CLI + SDK | Rust core; native accessibility tree (AT-SPI D-Bus, UIA, AX), captures, `element_token`, `run_steps`, `run_script`, `verify_state`, CDP browser, cursor overlay, recording | macOS 14+, Windows, Linux (X11/XWayland/Wayland) | Very complete, active (0.73.x), stdio MCP, permissions and explicit refusals, sessions | Binary + separate Python SDK (`pip install cua-driver`), concepts to learn (snapshot tokens, exact targets); MIT |
| **xa11y** (`pip install xa11y`) | Accessibility-driven library, Playwright-style | Rust core + Python 3.9+ wheels; CSS-like locators (`button[name='OK']`, `window button`, `:nth(2)`), actions `press`, `set_value`, `toggle`, `expand`, `type_text`…, annotated capture | macOS (AX), Linux (AT-SPI2), Windows (UIA) | Very readable API, suited to E2E tests and agents, precompiled wheels | No low-level pixel input exposed in the docs; macOS permissions; license to verify |
| **Touchpoint** (`pip install touchpoint-py`) | Accessibility library + MCP | AT-SPI2 / UIA / AX + CDP for Chromium/Electron; `tp.find("Send", role=tp.Role.BUTTON, app="Slack")`, `tp.click(el)` | Linux, macOS, Windows | No vision model required, MCP server included, Python 3.10+ | Linux depends on `xdotool` + `wmctrl` (+ `python3-gi`, `gir1.2-atspi-2.0`) |
| **pyguitest** (`pip install pyguitest`) | Complete desktop automation/testing | Single API for mouse/keyboard/windows/capture/AT-SPI, capability detection `gui.supports(...)`, `pyguitest doctor` | GNOME, KDE, Xfce, COSMIC, sway, Hyprland, niri, Windows, macOS, BSD | Remarkable Wayland coverage (CLI, uinput, libei, portals, compositor sockets), real CI across OSes | Beta; **GPL-2.0-or-later** (beware if distributing proprietary software); not for browser/mobile |
| **locum** | Desktop automation with selectors | Win32 SendInput+UIA, Quartz+AX, XTEST+AT-SPI, Wayland opt-in via portal + AT-SPI, template matching/OCR as fallback, RPA robots, RDP/Citrix bridges | Windows, macOS, Linux X11/XWayland, Wayland (GNOME/KDE verified) | UiPath-style XML selectors, real per-OS tests, rich API | Alpha (0.x), no Wayland input on Hyprland/Sway without a RemoteDesktop portal |
| **computeruseprotocol / CUP** (`pip install computeruseprotocol`) | Protocol + SDK, “accessibility tree for agents” | `cup.snapshot()` returns a compact tree for LLMs (roles, coordinates, states `{sel}`, `{dis}`, `[clk]`), actions, semantic search, MCP | Windows (UIA/comtypes), macOS (AX/pyobjc), Linux (AT-SPI2/PyGObject), Web (CDP) | Token-efficient text format, multiple adapters, extras `[web]`, `[screenshot]`, `[mcp]` | Very young (0.1.0), Android/iOS announced but not done |
| **PyAutoGUI** + classic ecosystem (`pynput`, `mss`, `Pillow`, `pywinauto`, `pyobjc`) | Historical foundation | XTEST / SendInput / Quartz, capture, image matching | X11, Windows, macOS (no Wayland) | Simple, countless tutorials, useful building blocks (`mss` for capture, `pywinauto` for UIA) | **No release since May 2023**, Wayland unsupported (#111 open), fragile for the long term; forks `pyautogui2`/`wayland-automation` to evaluate |
| **wayland-automation**, **wdotool**, **python-libei** | Wayland building blocks | Hyprland/Sway IPC, wlr protocols, libei/portal, `wtype` | Hyprland, Sway, wlroots, GNOME/KDE depending on the tool | Fill the gap left by X11 | Young, limited scope/compositors |
| **OmniParser** | Visual perception | YOLOv9-E + captioning → labeled elements / SoM | OS-independent | Improves grounding for any VLM, detector/caption weights MIT (July 2026) | Not an agent; requires substantial GPU/CPU; main repo under CC-BY-4.0 |

### 4.2 Agent frameworks

| Project | What it is | Key points |
|---|---|---|
| **Agent-S** (`simular-ai/Agent-S`, `pip install gui-agents`) | “Computer” agent framework | Apache-2.0; Linux/Windows/macOS; planner + grounding + memory + PyAutoGUI/similar actions; OpenAI, Anthropic, Gemini, OpenRouter, vLLM providers; S3 claims 72.6% OSWorld (best-of-N) and 66% in 100 steps; S4 (Oct. 2026) evolves the agent's interfaces/tools (21.3% binary OSWorld 2.0 with Qwen3.8-27B, figures published by Simular, the framework's publisher) |
| **cua-agent / cua** (`trycua/cua`) | Multi-loop framework + sandboxes | `AgentLoop.OPENAI` (computer_use_preview), `ANTHROPIC`, `OMNI` (OmniParser + local or API VLM); macOS/Linux/Windows sandboxes (Lume VM), `cua` SDK, daemon; MIT |
| **UI-TARS / UI-TARS Desktop** (ByteDance) | Grounding model + desktop app | UI-TARS-1.5-7B open (Apache-2.0); `ui-tars` package: action parser + conversion to PyAutoGUI code; repos marked archived (last activity at the end of 2025), weights still usable as a grounding model |
| **Bytebot** | Self-hosted desktop agent | Full Linux container (browser, files, editor), trackpad/keyboard/screen control, Apache-2.0 |
| **OpenAdapt**, **self-operating-computer** | Deterministic replay / minimal educational loop | Useful for understanding the loop or industrializing replays |
| **awesome-computer-use** (12britz) | Catalog | Ecosystem watch |

### 4.3 The `cua-driver` case in detail (local recommendation)

- Binary **0.73.0** already present here (`~/.local/bin/cua-driver`), aarch64-linux; `cua-driver doctor` confirms **Wayland + XWayland**, **AT-SPI bus reachable**, but reports that the X11 connection returns no top-level windows (normal on Hyprland if no mapped XWayland window) and that no daemon is currently running.
- Interfaces:
  - **MCP stdio**: `cua-driver mcp` (the agent/harness connects as an MCP client);
  - **CLI**: `cua-driver call <tool> '<json>'` (e.g. `cua-driver call list_apps`, `cua-driver call get_desktop_state '{"session":"run-1"}' --screenshot-out-file etat.png`);
  - **Python SDK**: `pip install cua-driver` then `from cua_driver import CuaDriver` (`CuaDriver.create()` loads the Rust runtime in-process via UniFFI bindings; types `StartSessionInput`, `GetDesktopStateInput`, etc.). **Not installed on this machine today** (`import cua_driver` → ModuleNotFoundError).
- Loop recommended by the local skill: targeted read `get_window_state({pid, window_id, query})` → action by `element_token` (never an invented index) via `run_steps` + `observe` → verification (`verify_state` or targeted re-read) → `end_session`.
- Security: `confirm` / approval for sensitive actions, `delivery_mode: "foreground"` only if authorized, never approve an OS permission prompt on the user's behalf (documented exception: cua-driver's own prompts on an explicitly authorized host).
- Cost/attention: full tree ~42 KB of text, targeted read ~2 KB; hence the importance of `query` and diffs.

---

## 5. “Computer use” models and APIs (end of 2026)

| Provider | API entry (Python) | Action format | Key points |
|---|---|---|---|
| **Anthropic** | `{"type": "computer_toolset_20260801"}` (17 member tools: `screenshot`, `zoom`, `left_click`, `type`, `key`, `hold_key`, `scroll`, `left_click_drag`, `mouse_move`, `wait`…); older: `computer_20251124` (beta `computer-use-2025-11-24`, adds `zoom`), `computer_20250124` (beta `computer-use-2025-01-24`). Python SDK ≥ 1.12.0: subclass `BetaAbstractComputerToolset20260801` (`screenshot`, `left_click`, `type`, `key`, `zoom`…) and use `client.beta.messages.tool_runner(tools=[desktop])`. | `tool_use` named by member, with `toolset_name: "computer"`; results `BetaScreenshotResult`, `ToolError` | The SDK **does not provide a desktop driver**: it is up to the application to implement the methods. Coordinates in **full screenshot pixels** (not the zoomed image); the driver rescales. `confirm=` mandatory as soon as `type`/`key`/`hold_key` are enabled; refuse cleanly (`ToolError`) rather than clamp. |
| **OpenAI** | Responses API `computer` tool; Python SDK: `ComputerToolset` / `AsyncComputerToolset` + driver `ComputerDriver` / `AsyncComputerDriver` (`click`, `double_click`, `drag`, `keypress`, `move`, `scroll`, `type`, `wait`, `screenshot`). Hosted option via the Agents API (`computer_use`, `openai_hosted`). | `computer_call` with batched `actions[]`; screenshot returned as `computer_screenshot` (`image_url` or `file_id`) | The helper executes actions in order then captures the final screen; it does not retry; it raises an error if an action cannot be executed. `before_action` / `approve_safety_checks` for guardrails. |
| **Gemini** | `google-genai`: `types.Tool(computer_use=types.ComputerUse(environment=types.Environment.ENVIRONMENT_DESKTOP))` (also `ENVIRONMENT_BROWSER`, `ENVIRONMENT_MOBILE`) | `function_call`: `click`, `double_click`, `type`, `press_key`, `hotkey`, `drag_and_drop`, `scroll`, `wait`, `take_screenshot`… with `intent` (Gemini 3.5 Flash+) | Coordinates **normalized 0–999** (not pixels); `safety_decision` may require user confirmation before execution; parallel function calls; GA since October 2026 |
| **Open-source** | UI-TARS-1.5-7B + `ui-tars` (action parser → PyAutoGUI code); OmniParser (perception); Agent-S / cua-agent (orchestration) | Depends on the framework | Enables local/on-prem; OSWorld scores lower than the most recent closed models but cost per task very low (S4 ~$1.10/task with Qwen3.8-27B) |

**Architectural consequence**: providers do not speak the same dialect (pixels vs 0–999, action names, batches, screenshots). The universal system must therefore have:

1. an internal **canonical action format** (`Move`, `Click`, `Type`, `Key`, `Scroll`, `Drag`, `Wait`, `Screenshot`, `Zoom`);
2. **provider adapters** (Anthropic / OpenAI / Gemini) that translate to this format and **normalize coordinates** (always specify the space: screen pixels, screenshot pixels, 0–999);
3. a **driver** that executes via the platform backend and returns a fresh observation + a verifiable status.

---

## 6. Recommended architecture for a universal system in Python

### 6.1 Overview

```
┌─────────────────────────────────────────────────────────────┐
│  Task / planning agent (LLM, rules, workflow)               │
├─────────────────────────────────────────────────────────────┤
│  CUA loop: observe → decide → act → verify                  │
│  (memory, recovery, batching, logging, step budget)         │
├──────────────────┬──────────────────┬───────────────────────┤
│  Perception      │  Grounding       │  Policy / security    │
│  tree + image    │  locators, SoM,  │  confirm, sandbox,    │
│  + OCR/OmniParser│  VLM             │  audit, refusal       │
├──────────────────┴──────────────────┴───────────────────────┤
│  Backend Protocol (universal contract, capabilities())      │
│  snapshot · screenshot · click · type · key · scroll · drag │
│  list_windows · focus · verify                              │
├────────────┬────────────┬────────────┬─────────────────────┤
│ Linux      │ Windows    │ macOS      │ Web                 │
│ AT-SPI2 +  │ UIA +      │ AX +       │ Playwright / CDP    │
│ wlr/X11/   │ SendInput  │ CGEvent +  │ (DOM first,         │
│ portal     │            │ Quartz     │  pixels fallback)   │
└────────────┴────────────┴────────────┴─────────────────────┘
        Option: cua-driver (MCP/CLI/SDK) as universal driver
        behind the same Backend Protocol
```

### 6.2 Backend contract (Python sketch)

```python
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol


class UnsupportedAction(RuntimeError):
    """The backend cannot perform this action in this session."""


class PermissionDenied(RuntimeError):
    """The user or the OS refused (never bypass)."""


@dataclass(frozen=True)
class Bounds:
    x: int
    y: int
    w: int
    h: int


@dataclass
class Element:
    id: str                          # e.g. "s0000002a:11" or "dom:ref=42"
    role: str                        # button, text_field, link, window…
    name: str
    bounds: Bounds
    states: dict[str, Any] = field(default_factory=dict)   # disabled, selected, focused…
    actions: list[str] = field(default_factory=list)        # press, set_value, toggle…
    source: Literal["ax", "uia", "atspi", "dom", "vision"] = "ax"


@dataclass
class Snapshot:
    display_id: str
    width: int                       # reference size in screen pixels
    height: int
    scale: float                     # image / screen factor
    screenshot_png: bytes | None
    elements: list[Element]
    active_window: str | None = None
    degraded_reason: str | None = None


class Backend(Protocol):
    name: str

    def capabilities(self) -> set[str]:
        """e.g. {"screenshot", "a11y_tree", "background_input", "window_capture"}"""

    def list_windows(self) -> list[dict[str, Any]]: ...
    def snapshot(self, target: str, *, query: str | None = None,
                 max_elements: int | None = None) -> Snapshot: ...
    def screenshot(self, target: str) -> bytes: ...

    def click(self, target: str, *, element: str | None = None,
              point: tuple[int, int] | None = None,
              button: Literal["left", "right", "middle"] = "left",
              count: int = 1, modifiers: tuple[str, ...] = ()) -> None: ...
    def type_text(self, target: str, text: str) -> None: ...
    def press_key(self, target: str, combo: str) -> None: ...
    def scroll(self, target: str, *, direction: str, amount: int,
               point: tuple[int, int] | None = None) -> None: ...
    def drag(self, target: str, start: tuple[int, int],
             end: tuple[int, int]) -> None: ...
    def verify(self, target: str, expect: dict[str, Any]) -> bool: ...
```

Contract principles:

- **A single target unit** (`target` = exact window or desktop) and a **snapshot** that always carries scale and provenance (`degraded_reason` if the image or tree is missing).
- **Typed errors** (`UnsupportedAction`, `PermissionDenied`): no silent fallback to another backend, no optimistic “success”.
- **`capabilities()`** lets the loop plan (e.g. “this backend cannot capture a window in the background → use the whole desktop after authorization”). This is the model of pyguitest's `gui.supports(...)` or `probe_capabilities()` in other tools.
- **Separation of semantic action / pixel**: `click(element=...)` first, `point=` only if no element matches.

### 6.3 Platform detection and routing

```python
import os, platform, shutil

def pick_backend(task_kind: str = "desktop"):
    if task_kind == "web":
        return "playwright-cdp"                   # DOM/CDP first

    if shutil.which("cua-driver"):
        # universal driver; check `cua-driver doctor` before use
        return "cua-driver"

    system = platform.system()
    if system == "Linux":
        wayland = bool(os.environ.get("WAYLAND_DISPLAY"))
        if wayland:
            if os.environ.get("HYPRLAND_INSTANCE_SIGNATURE") or os.environ.get("SWAYSOCK"):
                return "linux-wlr"                 # wtype / wayland-automation / cua-driver wayland
            return "linux-portal-libei"            # GNOME/KDE: RemoteDesktop portal
        return "linux-x11"                         # XTEST / xdotool
    if system == "Windows":
        return "windows-uia-sendinput"             # pywinauto / cua-driver
    if system == "Darwin":
        return "macos-ax-quartz"                   # pyobjc / cua-driver
    raise RuntimeError(f"unsupported platform: {system}")
```

In practice, on Linux, a probe must additionally check:

- the presence of the AT-SPI2 bus (`org.a11y.Bus`);
- the compositor and its protocols (Hyprland: `hyprctl`; wlroots: `grim` + wlr protocols; GNOME/KDE: `RemoteDesktop` portal available or not — Hyprland does not have it);
- permissions (macOS: Accessibility + Screen Recording; Wayland: portal consent);
- available tools (`wtype`, `wl-copy`, `xdotool`, `grim`, `ydotool`…).

Example probe output on this machine (read-only, `cua-driver doctor`):

```
[ok  ] binary: cua-driver 0.73.0 (aarch64-linux)
[ok  ] display server: Wayland+XWayland (WAYLAND_DISPLAY=wayland-1, DISPLAY=:0)
[warn] X11 connection: no top-level windows returned
[ok  ] AT-SPI: org.a11y.Bus reachable via session bus
```

### 6.4 Integrating cua-driver behind the contract

Two equivalent paths:

1. **MCP (recommended for an agent)**: the harness launches/connects `cua-driver mcp` and exposes its tools (`get_window_state`, `click`, `type_text`, `run_steps`, `verify_state`…).
2. **CLI/SDK from Python**: `cua-driver call <tool> '<json>'` in a subprocess, or the `cua_driver.CuaDriver.create()` SDK for in-process use.

Minimal sketch of a CLI adapter (snapshot tokens must be re-read on each turn):

```python
import json, subprocess

def cua(tool: str, args: dict, session: str = "open-skydive") -> dict:
    args = {**args, "session": session}
    out = subprocess.run(
        ["cua-driver", "call", tool, json.dumps(args)],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)

# 1) read a window in a targeted way
state = cua("get_window_state", {"pid": pid, "window_id": wid, "query": "Save"})
# 2) act via the returned token (never an index recreated by hand)
cua("run_steps", {"steps": [
    {"tool": "click", "args": {"pid": pid, "window_id": wid,
                                "element_token": state["element_token"]}},
], "observe": {"pid": pid, "window_id": wid}})
# 3) verify the postcondition, then end_session
```

> The exact field names (`element_token`, structure of `run_steps`, `observe`) are those of the local 0.73.0 skill; always check with `cua-driver describe <tool>` before hardcoding.

### 6.5 Perception and agent loop

Typical loop (provider-independent):

```
for each step (max budget):
  1. targeted snapshot (tree + capture if useful) → elements + scale
  2. if web task and DOM available → DOM snapshot (no screenshot)
  3. model: chooses one or more canonical actions
  4. policy: sensitive action? → human confirmation (refusal = stop)
  5. execute via Backend (element first, point as fallback)
  6. re-read state (delta); if error/ambiguity → correct or escalate
  7. verify the business postcondition; success only if proven
```

Best practices from the documentation:

- **Bounded context**: read only what is useful (`query`, `max_depth`), use diffs (`since: "latest"`), avoid returning the full tree on every turn.
- **Batch known actions**: fill three fields + click + observe in a single call; but stop at the first failure.
- **Coordinates**: normalize explicitly (Anthropic = screenshot pixels, Gemini = 0–999, OpenAI = pixels) and keep the capture size fixed during a session.
- **Models**: a planning model (text/vision) + a grounding model (UI-TARS, OmniParser+VLM) + optionally a small local model to reduce costs; `cua-agent` supports these combinations (`AgentLoop.OPENAI/ANTHROPIC/OMNI`).
- **Traceability**: keep captures, actions, results and refusals per run (cua-driver `start_recording`/`stop_recording`).

### 6.6 Security and sandbox

- **Human approval**: Anthropic `confirm=`, OpenAI `before_action`/`approve_safety_checks`, Gemini `safety_decision`; with cua-driver, permission profiles (`standard`, `bounded` with capability manifest, `unrestricted`), `approve_capability_manifest`.
- **Risky actions**: payment, deletion, sending a message/email, typing into a terminal or application launcher (all text there becomes a command), modifying security settings, authentication. Anthropic's `confirm` advises also showing the text of clicks/scrolls/drags (modifiers can trigger any key).
- **Prompt injection**: screen content (web page, email, document) is **untrusted** and cannot authorize an action; policy and approval live out of band. Gemini offers optional prompt injection detection in captures.
- **Sandbox**: dedicated VM or container per task (Lume/cua sandboxes, Docker, Bytebot) with limited network/credentials; do not run an arbitrary agent on the personal desktop without isolation.
- **OS consent**: Wayland requires portal consent (do not bypass it via `/dev/uinput` without an explicit decision); macOS TCC; never automate permission dialogs on the user's behalf.
- **Least privilege**: do not use `unrestricted` by default, limit the tools exposed to the model, log and be able to revoke.

---

## 7. Useful snippets by library

### 7.1 xa11y (semantic selectors)

```python
import xa11y

safari = xa11y.App.by_name("Safari")
for button in safari.locator("button").elements():
    print(button.name)

safari.locator("button[name='Submit']").press()
safari.locator("text_field[name^='Search']").set_value("hello world")
```

### 7.2 Touchpoint

```python
import touchpoint as tp

elements = tp.find("Send", role=tp.Role.BUTTON, app="Slack")
tp.click(elements[0])
```

### 7.3 pyguitest (explicit capabilities)

```python
import pyguitest

gui = pyguitest.connect()
print(gui.supports(pyguitest.Capability.WINDOW_CAPTURE))
gui.screenshot("desktop.png")
gui.screenshot("editor.png", window=window)
```

### 7.4 CUP (compact text snapshot for LLMs)

```python
import cup

screen = cup.snapshot()          # foreground window, compact format
print(screen)
# [e0] win "Spotify" ...
#   [e2] btn "Back" ... [clk]
#   [e3] btn "Forward" ... {dis} [clk]
```

### 7.5 Anthropic — computer toolset driver

```python
from anthropic import Anthropic
from anthropic.tools.computer import BetaAbstractComputerToolset20260801

class MyDesktop(BetaAbstractComputerToolset20260801):
    def __init__(self, backend, **options):
        super().__init__(**options)
        self.backend = backend

    def screenshot(self, context, input):
        from anthropic.tools.computer import BetaScreenshotResult
        return BetaScreenshotResult(data=self.backend.png_base64())

    def left_click(self, context, input):
        self.backend.click(input.coordinate, input.text)   # coordinates in screenshot px

    def type(self, context, input):
        self.backend.type(input.text)

    # ... key, scroll, zoom, etc.; tools not overridden are disabled

with MyDesktop(backend, confirm=confirm) as desktop:
    runner = Anthropic().beta.messages.tool_runner(
        model="claude-sonnet-5-5",
        max_tokens=1024,
        tools=[desktop],
        messages=[{"role": "user", "content": "Open the calculator and compute 17 * 23."}],
    )
    for message in runner:
        print(message)
```

### 7.6 Gemini — desktop computer use configuration

```python
from google import genai
from google.genai import types

client = genai.Client()
config = types.GenerateContentConfig(
    tools=[types.Tool(computer_use=types.ComputerUse(
        environment=types.Environment.ENVIRONMENT_DESKTOP,
    ))],
)
# Responses contain function_call entries (x, y in 0–999, intent, safety_decision)
# that the application executes in its own environment before sending back a capture.
```

---

## 8. Local context (development machine)

Recorded on 14 December 2026 (read-only commands, no GUI action executed):

| Item | State |
|---|---|
| OS / session | Linux **aarch64**, **Wayland + XWayland** (`WAYLAND_DISPLAY=wayland-1`, `DISPLAY=:0`), **Hyprland** compositor (Omarchy project) |
| Python | **3.14.10** (`/usr/bin/python3`), **uv** available |
| cua-driver | **0.73.0** installed (`~/.local/bin/cua-driver`), daemon not started; AT-SPI reachable; X11 warning “no top-level windows returned”; Python SDK `cua_driver` **not installed** (`pip install cua-driver` via uv if needed) |
| Tools present | `wtype`, `wl-copy`, `hyprctl`; **absent**: `xdotool`, `pyautogui` |
| Wayland portal | `xdg-desktop-portal-hyprland` does not expose `RemoteDesktop` (PR #402 not merged to date) → **no libei/portal** for input on Hyprland |
| Local skill | `~/.agents/skills/cua-driver` (SKILL/WORKFLOW/RUNTIME/LINUX… version 0.73.0) |

Recommendation for this machine:

1. **Short term**: use `cua-driver` (MCP or CLI) with `cua-driver doctor` as preflight; enable the native Wayland backend if necessary (`CUA_DRIVER_RS_ENABLE_WAYLAND=1` according to the skill manifest); target by window and `element_token` as soon as possible.
2. **Pure Python**: `pyguitest` (beta, GPL) or `wayland-automation`/`wtype`+`hyprctl`+`grim` on Hyprland; `xa11y`/`touchpoint-py` if accessibility selectors are wanted (AT-SPI2).
3. **Browser**: Playwright/CDP first.
4. Always provide a **capability probe** at startup and explicit errors rather than a silent fallback.

---

## 9. Integration in Open-Skydive (backend with pluggable harnesses)

Open-Skydive already exposes **harnesses** (`src/harness/types.ts`: `HarnessAdapter` with `probe()`, `send(ctx, prompt)`, `interrupt`, `replyPermission`) and a registry `src/harness/index.ts` (Mistral Large 4 + mock). A universal computer use system plugs into it naturally in two ways:

- **Option A — `computer-use` harness**: a Node-side adapter that drives the Python/cua-driver system (via MCP or CLI) and emits the existing `toolStart`/`toolEnd`/`permission` events. `probe()` can run `cua-driver doctor` (+ check the Python module or backend capabilities) and publish `capabilities` (`screenshot`, `a11y_tree`, `wayland`, `foreground_only`…).
- **Option B — MCP server**: the computer-use system (cua-driver `mcp`, or a homegrown MCP server around the Python libraries) is consumed as a tool by an existing harness; approval requests bubble up via Open-Skydive's `replyPermission`.
- **Open-Skydive-side security**: reuse the `permission(requestId, {action, resources, message, metadata})` channel for irreversible actions (clicking on payment, sending, terminal), trace snapshots/actions in run events, and deny by default in non-interactive contexts.

---

## 10. Pitfalls and limitations to keep in mind

1. **Wayland is not X11**: client isolation, no portable global control, portal consent; Hyprland does not have `RemoteDesktop`. Do not assume `xdotool`/PyAutoGUI work.
2. **An accessibility tree is never guaranteed**: canvas, games, Electron/Chromium apps, exotic toolkits; provide an **explicit** visual fallback and check the capture target (`surface_identity_unproven` ≠ empty tree).
3. **Coordinates**: three spaces (logical screen, capture pixels, 0–999); a capture resized without remapping causes clicks to land beside the target. Always store and convert the scale.
4. **Multi-monitor and DPI**: test across several configurations; the kill-switch corner of some libraries does not work on Wayland (no pointer position reading).
5. **Security**: an agent action can pay, delete, send, execute a command; prompt injection via screen content; never bypass a permission refusal or automate OS prompts.
6. **Reliability**: a command success is not a task success; verify the postcondition at checkpoints; never blindly replay a partial/cancelled/unknown action.
7. **Maintenance**: PyAutoGUI stagnant; favor active projects (cua, xa11y, Agent-S, pyguitest, OmniParser) and pin versions; providers' “computer use” APIs change (Anthropic introduced `computer_toolset_20260801` in 2026 in addition to dated beta versions).
8. **Costs/latency**: each step with a capture = image tokens + model round-trip; favor compact text trees, diffs and batches; local (UI-TARS/OmniParser) reduces cost but requires hardware.

---

## 11. Sources (consulted on 14 December 2026)

**Drivers and libraries**

- Touchpoint — https://github.com/Touchpoint-Labs/Touchpoint
- locum — https://github.com/israerusan/locum
- xa11y — https://github.com/xa11y/xa11y and https://xa11y.dev/api/python/
- pyguitest — https://pypi.org/project/pyguitest/
- computeruseprotocol (CUP) — https://pypi.org/project/computeruseprotocol/
- trycua/cua — https://github.com/trycua/cua ; Python SDK cua-driver — https://pypi.org/project/cua-driver/ ; cua SDK — https://pypi.org/project/cua/
- PyAutoGUI Wayland (#111) — https://github.com/asweigart/pyautogui/issues/111 ; PR #936 — https://github.com/asweigart/pyautogui/pull/936 ; pyautogui2 — https://github.com/D4m13n-contrib/pyautogui2
- Wayland automation — https://github.com/OTAKUWeBer/Wayland-automation/ ; wdotool — https://github.com/cushycush/wdotool ; python-libei — https://github.com/ctrondlp/python-libei
- xdg-desktop-portal-hyprland RemoteDesktop (PR #402) — https://github.com/hyprwm/xdg-desktop-portal-hyprland/pull/402 ; EIS (#64) — https://github.com/hyprwm/xdg-desktop-portal-hyprland/issues/64
- pixelactions comparison / PyAutoGUI status 2026 — https://pixelactions.dev/how-to/automate-desktop-clicks
- Local cua-driver 0.73.0 skill — `~/.agents/skills/cua-driver/{SKILL,WORKFLOW,RUNTIME,LINUX}.md` ; `cua-driver --help`, `cua-driver doctor`, `cua-driver list-tools`, `cua-driver describe get_desktop_state`

**Frameworks and models**

- Agent-S / Simular comparison (22 Oct. 2026) — https://platform.simular.ai/compare/open-source-computer-use-agents
- UI-TARS — https://github.com/bytedance/UI-TARS ; UI-TARS Desktop — https://github.com/bytedance/UI-TARS-desktop
- OmniParser — https://github.com/microsoft/OmniParser/
- Bytebot — https://www.bytebot.ai/
- Open-source computer-use agents (9 Jul. 2026) — https://dreaming.press/posts/open-source-computer-use-agents.html
- awesome-computer-use — https://github.com/12britz/awesome-computer-use

**Provider APIs**

- Anthropic computer use tool — https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool
- Anthropic Python SDK, computer toolset — https://github.com/anthropics/anthropic-sdk-python/blob/main/computer-toolset.md
- Anthropic quickstart computer-use-demo — https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo/README.md
- OpenAI computer use — https://developers.openai.com/api/docs/guides/tools-computer-use ; drivers — https://developers.openai.com/api/docs/guides/tools-computer-use-sdk-drivers
- Gemini computer use — https://docs.cloud.google.com/gemini/platform/models/tools/computer-use ; https://aistudio.google.com/docs/computer-use
- Gemini GA (30 Oct. 2026) — https://www.freeanswers.io/gemini-computer-use/ ; comparison — https://9io.ai/blog/computer-use-apis-compared
