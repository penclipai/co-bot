# Debug dashboard and HTTP health

Operators inspect runtime health, SSE client counts, redacted telemetry logs, and diagnostic bundles through `/sim`, `/debug`, `/api/status`, `/api/debug/events`, and `/api/debug/bundle` without exposing crashes on malformed URLs or leaking SSE file descriptors on `HEAD` probes.

## Sub-features

- `pages-serve` serves `/sim` and `/debug` with HTTP `200`.
- `head-events-safe` responds to `HEAD /events` immediately (`200`) with zero leaked SSE clients.
- `debug-endpoints` returns redacted JSON from `/api/debug/events?limit=20` and `/api/debug/bundle`.
- `malformed-url-400` rejects invalid raw HTTP request lines (`GET http://[bad`) with HTTP `400` instead of `500`.

## How to get to it (user POV)

- Open `<baseUrl>/debug` in a browser to inspect live status cards, policy controls, and filtered telemetry events.
- Or query `GET <baseUrl>/api/status`, `GET <baseUrl>/api/debug/events?limit=20`, and `GET <baseUrl>/api/debug/bundle`.

## Driving it with verify-cobot

Preconditions:

- Isolated instance launched via `verify-cobot.ts launch --out <outDir>` and verified healthy with `doctor`.

- **Run HTTP and diagnostic suite.** Execute `node .agents/skills/verify-cobot/scripts/verify-cobot.ts drive --instance <outDir>/instance.json --feature debug-and-health --out <outDir>`.
- **Observe protocol responses.** Confirm `<outDir>/debug-and-health.proof.json` records `simStatus: 200`, `debugStatus: 200`, `headEventsStatus: 200`, `debugEventsCount`, and `malformedUrlStatusLine: "HTTP/1.1 400 Bad Request"` (starting with `HTTP/1.1 400`).

## Gotchas

- `HEAD /events` via `curl -I` or health-checkers will hang forever if a server attaches SSE listeners before checking `req.method === 'HEAD'`; `doctor` explicitly checks `sseClientsBefore === sseClientsAfter`.
- Write requests on `WebServer` require `Content-Type: application/json` and reject cross-origin `Origin` headers with `403`.
