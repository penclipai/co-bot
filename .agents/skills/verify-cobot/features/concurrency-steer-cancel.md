# Concurrency, steer, and cancel

When a second prompt arrives while a task is actively running on a thread, `co-bot` notifies the user that it is queued, allows cancelling the queued turn via `@bot cancel`, stops the active turn cleanly via `@bot stop`, and leaves zero zombie turns or queued items behind.

## Sub-features

- `busy-queue-ack` accepts a prompt while a turn is running and emits `已排队`.
- `cancel-queued` removes only the targeted thread queue item on `@bot cancel`.
- `stop-active-turn` interrupts the active turn on `@bot stop` and settles `bridge.activeTurns` to `0`.

## How to get to it (user POV)

- While a long-running task is executing in `/sim`, send another `@bot ...` request, observe the queue notice, then send `@bot cancel` or `@bot stop`.

## Driving it with verify-cobot

Preconditions:

- Isolated instance launched via `verify-cobot.ts launch --out <outDir>` and verified healthy with `doctor`.

- **Run concurrency cancellation flow.** Execute `node .agents/skills/verify-cobot/scripts/verify-cobot.ts drive --instance <outDir>/instance.json --feature concurrency-steer-cancel --out <outDir>`.
- **Observe clean teardown.** Confirm `<outDir>/concurrency-steer-cancel.proof.json` records `已排队` acknowledgement, `@bot cancel` confirmation, `@bot stop` confirmation, and `finalStatus.bridge.activeTurns === 0` plus `queuedCount === 0`.

## Gotchas

- `@bot stop` in an idle `self` chat falls back to interrupting the latest active external turn if one exists; in this isolated journey only `self` is active.
- Wait briefly after `@bot stop` for the watcher/complete handler to tear down before asserting `activeTurns === 0`.
