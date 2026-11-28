# Cross-chat governance

Users can inspect external group/DM activity from `self`, review known chats with `@bot chats`, and mute or unmute external trigger handling with `@bot mute` and `@bot unmute` while mutating persisted policy state accurately.

## Sub-features

- `known-chats-list` learns an external group message and surfaces `grp_dev` in `@bot chats`.
- `chat-mute` runs `@bot mute grp_dev` and adds `grp_dev` to `chatPolicy.muted`.
- `chat-unmute` runs `@bot unmute grp_dev` and removes the mute override.

## How to get to it (user POV)

- Switch to an external room (e.g. `grp_dev`) in `/sim` to generate group messages, then return to `self` and run `@bot chats`, `@bot mute grp_dev`, and `@bot unmute grp_dev`.

## Driving it with verify-cobot

Preconditions:

- Isolated instance launched via `verify-cobot.ts launch --out <outDir>` and verified healthy with `doctor`.

- **Run governance flow.** Execute `node .agents/skills/verify-cobot/scripts/verify-cobot.ts drive --instance <outDir>/instance.json --feature cross-chat-governance --out <outDir>`.
- **Observe policy mutations.** Confirm `<outDir>/cross-chat-governance.proof.json` shows `verdict: "VERIFIED"` after observing `grp_dev` in `@bot chats`, verifying `/api/status` includes `grp_dev` in `chatPolicy.muted` after `@bot mute`, and verifying `@bot unmute` restores normal status.

## Gotchas

- Self-chat itself cannot be muted; `@bot mute self` intentionally responds with a warning.
- Governance replies from external chats fail closed if `selfChat` is still empty.
