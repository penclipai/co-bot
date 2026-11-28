---
name: formal-verify-cobot
description: Formally verify co-bot bridge concurrency, steer deduplication, crash-restart delivery, outbound queue serialization, and reconnect reconciliation invariants. Use after modifying src/openmausbot/turn-tracker.ts, queue-and-sse.ts, bridge-lifecycle.ts, outbound-queue.ts, dispatch.ts, state-store.ts, or inbox.ts.
---

# Formal verify co-bot

Checks the highest-risk concurrent state machines of `co-bot`: turn/steer tracking, startup and crash-restart delivery, reconnect card/burst reconciliation, and outbound flush serialization. Pairs an exhaustive explicit-state BFS model checker (`model-check.ts`) with a direct real-code conformance suite (`conformance-check.ts`) so regressions in step ordering or locks fail deterministically before deployment.

## Tool choice rationale

This repo uses a custom zero-dependency explicit-state BFS model checker in Node.js v24 paired with a real-code TypeScript conformance suite (`model-check.ts` + `conformance-check.ts`) because neither TLA+ (`tlc`) nor SMT (`z3`) is installed locally and the repo enforces zero third-party runtime dependencies across all scripts. Every transition in `model-check.ts` corresponds 1-to-1 to an indivisible step in `src/openmausbot/*.ts`, and `conformance-check.ts` exercises those exact interleavings against the live `OpenMausBotBridge` classes.

## Properties and user harm

1. **SingleActiveTurnPerThread.** Only one active `TurnTracker` may exist per thread even when queued steers echo over SSE. *Harm prevented:* duplicate trackers trigger bogus failed-turn alerts alongside real replies.
2. **NoFalseEmptyTurnOnSteer / NoZombieTurnOnCompletingRace / NoSpinOnVersionlessNeedsInput.** Steers never trigger spurious empty-turn failures, job completion SSE arriving during async `complete()` settles cleanly without stranding active turns, and terminal `/job` responses without a `version` field still hold `awaitsTurnResume` without spinning `complete()`. *Harm prevented:* stuck zombie turns or user error spam after valid completions.
3. **AtMostOnceFinalDelivery / CleanStopIsolation.** Startup initializes threads and resumes persisted `inFlightTurns` before subscribing SSE, teardown writes disk state synchronously on terminal completion, and `stop()` leaves zero leaked active turns or post-stop sends even when racing `start()`. *Harm prevented:* duplicate replies after crash restarts and background work after shutdown.
4. **OutboundFifoAndNoSilentDrop.** `flushOutboundBuffer()` serializes against concurrent `say()` calls and re-buffers transient send failures in order. *Harm prevented:* out-of-order messages or silent message loss during reconnects.
5. **LiveCardSurvivalOnReconnect / NoZombieBurstAfterReconcile.** Unresolved `secret`/`connector`/`signIn`/`burst` cards survive idle `/job` reconnect reconciliation, and completed `/burst` watches clear even when their merged summary message was already in `deliveredOmbIds`. *Harm prevented:* vanishing approval cards on network blips or stuck active bursts.

## Coverage & Sync Record

- **Synced commit:** `a88be54` (`a88be540d4cfca0d253edd9f755b5bc3dcd8ab9b`)
- **Covered files & functions:**
  - `src/openmausbot/turn-tracker.ts` (`trackTurn`, `startWatcher`, `complete`, `awaitsTurnResume`)
  - `src/openmausbot/queue-and-sse.ts` (`handleActiveBurstMessage`, `reconcileActiveBursts`, `handleSseEvent`)
  - `src/openmausbot/bridge-lifecycle.ts` (`startBridgeLifecycle`, `stopBridgeLifecycle`)
  - `src/openmausbot/dispatch.ts` (`dispatchToBot`, `steerLatestQueue`)
  - `src/openmausbot/outbound-queue.ts` (`flushOutboundBuffer`, `sayWithRetry`)
  - `src/openmausbot/state-store.ts` (`saveState`, `resumeInFlightTurns`)
  - `src/openmausbot/inbox.ts` (`reconcilePendingCards`)

Check whether covered files changed since sync:

```powershell
git diff --name-only a88be54..HEAD -- src/openmausbot/
```

## Bounds and exclusions

- **Bounds:** Single-thread turn/steer horizon with 1 concurrent steer, 1 crash/restart cycle, 3-message outbound queue with 1 transient flush failure, and 1 reconnect reconcile pass.
- **Not covered:** Multi-instance C2C delegation over external transports, real LLM streaming latency or OpenMausBot desktop-managed 403 pairing flows, WebSocket/long-polling plugins in private intranets, and disk full `ENOSPC` errors during atomic JSON writes.

## Running checks

Run exhaustive BFS model check + mutation checks (confirms all 10 faulty protocol variants still fail):

```powershell
node .agents/skills/formal-verify-cobot/scripts/model-check.ts --verify-mutations
```

Run live TypeScript conformance suite against real `src/openmausbot/` modules:

```powershell
node .agents/skills/formal-verify-cobot/scripts/conformance-check.ts
```

## Interpreting failures & maintaining

- If `git diff --name-only a88be54..HEAD -- src/openmausbot/` is empty and a check fails, treat it as a real bug. Inspect the printed shortest counterexample trace `[action1 -> action2 -> ...]` in `model-check.ts` or the failing assertion in `conformance-check.ts`.
- If covered code changed after `a88be54`, run `/maintain-formal-verification-skill` to inspect whether model assumptions drifted, update the model/conformance checks to match intended state transitions, verify all mutations still trigger failures, and only then advance `Synced commit`.
