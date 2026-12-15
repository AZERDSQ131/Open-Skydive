# Open-Skydive documentation

Start here depending on what you are doing:

| Document | Audience | Contents |
|---|---|---|
| [`../README.md`](../README.md) | Everyone | Project overview, quick start, configuration, architecture summary, performance, security. |
| [`GUIDE.md`](GUIDE.md) | Users & integrators | The full voice loop (mic → Voxtral Realtime → Mistral Large 4), Omarchy CLI commands, computer-use tools, setup, security, troubleshooting, tests. |
| [`API.md`](API.md) | Frontend / API clients | Every REST endpoint, NDJSON/SSE streaming, thread events, voice events, tools, transcription, routines, errors. |
| [`computer-use-python.md`](computer-use-python.md) | Contributors / researchers | Computer-use ecosystem survey and universal architecture (perception, actions, verification, cua-driver, security); basis for `src/computer.ts`. |
| [`../hud/README.md`](../hud/README.md) | UI / HUD developers | Floating logo, live "Listening" pill with realtime transcript, dashboard, backend wiring, shortcuts and IPC. |

## Quick links

- Live voice status: `GET /v1/voice/status`
- Live voice + agent events: `GET /v1/events?types=voice,thread`
- Agent tools: `GET /v1/tools`
- Computer-use driver status: `GET /v1/computer/status`
- OpenAPI: `GET /openapi.json`
- Diagnostics: `npm run doctor`

## The 30-second version

```bash
export MISTRAL_API_KEY=...
npm start
```

The backend listens to the microphone, transcribes live with Mistral Voxtral Realtime, and when you stop speaking sends the final transcript to **Mistral Large 4**, which can control the PC with **Omarchy CLI commands** (`omarchy` tool), **computer use** (`computer_*` tools), and the shell/files — then answers in one or two short **text** sentences.

**Honest scope:** the backend, tools, SQLite data and HUD run locally, but transcription and Mistral Large 4 use the **Mistral cloud API** (not offline/local inference). **Skydive is voice-controlled but mute by design:** it listens, transcribes and shows text replies; there is no text-to-speech or audio playback of replies.
