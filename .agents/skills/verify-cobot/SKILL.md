---
name: verify-cobot
description: Drive and verify co-bot end to end across its web simulator (/sim), diagnostics (/debug), SSE/HTTP endpoints, multi-chat routing, cards, and long-reply HTML/MD attachments from an isolated disposable instance. Use when proving a change works in co-bot as a user would.
---

# Verify co-bot

Scripted end-to-end verification harness for `co-bot` (`d:\Projects\happy-bot`). Launches an isolated disposable `co-bot` instance backed by the real `WebServer`, `WebSimTransport`, `OpenMausBotBridge`, `InspectorPlugin`, and an in-process realistic OpenMausBot mock server, drives mapped user journeys over HTTP/SSE, captures structured proof artifacts, and cleans up only what it launched.

Read [`features/README.md`](features/README.md) before driving a feature.

## Surface

- **Primary user surfaces:** Web chat simulator (`/sim`), diagnostic dashboard (`/debug`), Markdown viewer (`/view?f=<id>`), file serving (`/files/<id>`), and HTTP/SSE control API (`/send`, `/events`, `/api/status`, `/api/debug/events`, `/api/debug/bundle`).
- **Two-instance safety:** Always prefer `launch` into a fresh temp evidence dir (`--out`) so verification runs on port `0` with a disposable temp `dataDir` and never mutates the live `127.0.0.1:8787` / `127.0.0.1:8799` user session. Refuse to run mutation journeys directly against a live session unless inspecting read-only state or testing with an explicit real OpenMausBot setup step.

## Launch

Start an isolated disposable instance from an empty temp data directory:

```powershell
node .agents/skills/verify-cobot/scripts/verify-cobot.ts launch --out C:\tmp\cobot-proof
```

Ready criteria enforced by `launch`:

- Writes `C:\tmp\cobot-proof\instance.json` containing `{ pid, baseUrl, mockOmbUrl, dataDir, revision, isolated: true }`.
- Polls `GET <baseUrl>/api/status` until `ok === true` and `bridge.connected === true`.

**Live real-OpenMausBot daemon mode (when testing real LLM/OpenMausBot behavior instead of mock):**

- Run `npm run daemon` (never `npm run stop -- --all`) and wait for `http://127.0.0.1:8787/api/status` to report `ok: true` and `bridge.connected: true`.
- *Stand-in disclosure:* The isolated `verify-cobot.ts launch` harness swaps in `startMockOmb` for OpenMausBot (`127.0.0.1:8799`), so real OpenMausBot token pairing (`npm run pair`), desktop-managed `403` desktop-pairing headers, real LLM model streaming delays, and real intranet `im-plugin` delivery are NOT covered by the isolated mock alone.

## Doctor

Read-only check answering whether an instance is worth driving:

```powershell
node .agents/skills/verify-cobot/scripts/verify-cobot.ts doctor --instance C:\tmp\cobot-proof\instance.json
```

Verifies:

- `GET /api/status` reports `ok: true`, `openmausbot.ok: true`, `bridge.connected: true`, `stateSaveErrors: 0`.
- `HEAD /events` returns `200` within `1500ms` without incrementing `im.clients`.
- `GET /api/debug/events?limit=5` returns `ok: true`.
- Current `git rev-parse --short HEAD` matches expectation.

## Drive

Run any mapped feature in [`features/README.md`](features/README.md):

```powershell
node .agents/skills/verify-cobot/scripts/verify-cobot.ts drive --instance C:\tmp\cobot-proof\instance.json --feature self-chat-and-long-reply --out C:\tmp\cobot-proof
```

Mapped feature IDs:

- `self-chat-and-long-reply` ([features/self-chat-and-long-reply.md](features/self-chat-and-long-reply.md))
- `cross-chat-governance` ([features/cross-chat-governance.md](features/cross-chat-governance.md))
- `cards-and-inbox` ([features/cards-and-inbox.md](features/cards-and-inbox.md))
- `concurrency-steer-cancel` ([features/concurrency-steer-cancel.md](features/concurrency-steer-cancel.md))
- `debug-and-health` ([features/debug-and-health.md](features/debug-and-health.md))

For visual/CSS layout proof (dark/light `#theme-toggle`, table `.tbl` horizontal scroll, mobile `390x844` overflow), open `<baseUrl>/sim` and any `/files/<id>` attachment via Chrome DevTools MCP (`new_page`, `resize_page`, `take_screenshot`, `list_console_messages`, `list_network_requests`) while keeping `chrome_devtools/evaluate_script` unnecessary.

## Evidence

- Every `drive` run writes `<outDir>/<featureId>.proof.json` capturing every sent action, SSE reply text/file metadata, HTTP headers/CSP, and post-action `/api/status` side effects.
- Always assert observable side effects (attachment `/files/<id>` HTTP `200` + sandbox CSP + zero `<script>`, `chatPolicy.muted`, `pendingCards === 0`, `activeTurns === 0`, `stickyActive === false`), not only text echoes.

## Cleanup

Terminate ONLY the exact isolated PID recorded in `instance.json` and remove ONLY its disposable `cobot-verify-data-*` directory:

```powershell
node .agents/skills/verify-cobot/scripts/verify-cobot.ts cleanup --instance C:\tmp\cobot-proof\instance.json
```

Cleanup never kills processes by name and never deletes `<outDir>` proof JSON files (`*.proof.json`) or screenshots.

## Helpers

- Executable harness CLI: [`scripts/verify-cobot.ts`](scripts/verify-cobot.ts) (zero third-party dependencies, linted by `eslint .`).
- Subcommands: `launch`, `doctor`, `drive`, `cleanup`.

## Maintenance

Run `/maintain-verification-skill` whenever user-facing routes in `/sim` or `/debug`, `@bot` commands, card flows, or long-reply attachment formats change.
