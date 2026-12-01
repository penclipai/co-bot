# co-bot verification map

This directory is the maintained source for verifying the user-facing behavior of `co-bot`. Read this index before driving the app, then open the matching feature file as the recipe.

## Baseline preconditions

- Launch an isolated instance via `node .agents/skills/verify-cobot/scripts/verify-cobot.ts launch --out <outDir>`.
- Never drive a user's live `127.0.0.1:8787` daemon with destructive/mutating verification journeys when an isolated instance can run on port `0` with a disposable `cobot-verify-data-*` directory.
- Run `node .agents/skills/verify-cobot/scripts/verify-cobot.ts doctor --instance <outDir>/instance.json` and require `healthy: true`, `headStatus: 200`, `sseClientsBefore === sseClientsAfter`, and `stateSaveErrors: 0`.

## Driving conventions

- Treat every feature ID and command literally.
- Prefer real `/send`, `/events`, `/files/:id`, `/api/status`, and `/api/debug/events` paths or accessible UI handles on `/sim` and `/debug` rather than internal bridge setters.
- Verify observable side effects after each mutation (`chatPolicy.muted`, `pendingCards`, `activeTurns`, `stickyActive`, `/files/:id` headers).
- Run `cleanup --instance <outDir>/instance.json` after every run, including failed runs, and verify proof files remain inside `<outDir>`.

## Proof and skip reporting

- Record `verdict: "VERIFIED"`, the feature ID, exact captured action payloads, HTTP responses, and `finalStatus` in `<outDir>/<featureId>.proof.json`.
- If a path cannot be exercised in the isolated mock (for example desktop-managed token pairing or real enterprise IM delivery), report that precondition explicitly instead of claiming mock coverage proves production transport behavior.

## Feature entry contract

Each feature file begins with an H1 title and a one-paragraph overview, followed by four H2 headings in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify-cobot`, and `Gotchas`.

## Features

- [Self-chat & long-reply attachments](./self-chat-and-long-reply.md) covers sticky conversation follow-ups, direct `.html` attachments above `resultChars` (including multi-row Markdown tables), and `@bot bye`.
- [Cross-chat governance](./cross-chat-governance.md) covers external group capture, `@bot chats`, `@bot mute`, and `@bot unmute`.
- [Cards & inbox](./cards-and-inbox.md) covers question/approval cards, shortcut answers, and clearing pending cards.
- [Concurrency, steer & cancel](./concurrency-steer-cancel.md) covers queueing behind a slow turn, `@bot cancel`, `@bot stop`, and zero zombie turns.
- [Debug dashboard & HTTP health](./debug-and-health.md) covers `/sim`, `/debug`, `HEAD /events`, `/api/debug/events`, `/api/debug/bundle`, and malformed request handling.
