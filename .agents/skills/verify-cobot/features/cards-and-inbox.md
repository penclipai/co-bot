# Cards and inbox

When `co-bot` hits a question, permission, secret, sign-in, or burst preview gate, it delivers a structured prompt card to the control chat, tracks it in `pendingCards` and the `#N` inbox, accepts numeric/text responses, and clears pending card state once resolved.

## Sub-features

- `card-emit` delivers a formatted question card to `self` and increments `bridge.pendingCards`.
- `card-answer-shortcut` accepts numeric input `1` in `self`, forwards it to OpenMausBot `/respond`, delivers the post-approval completion message, and decrements `bridge.pendingCards` back to `0`.

## How to get to it (user POV)

- Send a task in `/sim` that triggers an OpenMausBot `needs-input` card, click an action button or reply `1` / `ok` / `#<N> 1`, and wait for completion.

## Driving it with verify-cobot

Preconditions:

- Isolated instance launched via `verify-cobot.ts launch --out <outDir>` and verified healthy with `doctor`.

- **Run card roundtrip.** Execute `node .agents/skills/verify-cobot/scripts/verify-cobot.ts drive --instance <outDir>/instance.json --feature cards-and-inbox --out <outDir>`.
- **Observe state transition.** Confirm `<outDir>/cards-and-inbox.proof.json` shows `pendingBefore >= 1` while awaiting input, `已采用方案：10% 灰度` delivered after replying `1`, and `pendingAfter === 0`.

## Gotchas

- Replying in sticky mode while a card is waiting requires ensuring the card prompt did not get skipped; the mock `[CARD_TEST]` flow verifies numeric choice `1` against a fresh `question` card.
- Do not double-send the same card response before the first HTTP `/respond` finishes unless testing lock serialization.
