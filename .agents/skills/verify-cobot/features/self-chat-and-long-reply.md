# Self-chat and long-reply attachments

Users chat with `co-bot` in the `self` room via `@bot <prompt>`, continue without re-typing `@bot` inside the follow-up window, receive concise previews paired with zero-JS sandboxed `.html` attachments whenever structured replies or tables exceed `resultChars`, and exit sticky mode cleanly with `bye`.

## Sub-features

- `self-chat-basic` sends `@bot hello quick check` and receives a reply bubble over `/events`.
- `long-reply-html` sends a structured >2200-char report and delivers a concise preview plus an `.html` attachment served with `script-src 'none'` sandbox CSP, TOC, and `<details class="raw-md">`.
- `table-html` sends a 22-row Markdown table exceeding `resultChars` and delivers a concise preview plus an `.html` attachment rendering the full table cleanly.
- `sticky-bye` sends `bye` and returns `bridge.stickyActive` to `false`.

## How to get to it (user POV)

- Open `<baseUrl>/sim` in a browser, select the `自聊` (`self`) room, type into the composer, and press Send.
- Or send `POST <baseUrl>/send` and listen on `GET <baseUrl>/events`, opening attachment links at `<baseUrl>/files/<id>`.

## Driving it with verify-cobot

Preconditions:

- Isolated instance launched via `verify-cobot.ts launch --out <outDir>` and verified healthy with `doctor`.

- **Run end-to-end journey.** Execute `node .agents/skills/verify-cobot/scripts/verify-cobot.ts drive --instance <outDir>/instance.json --feature self-chat-and-long-reply --out <outDir>`.
- **Observe preview and attachment.** Confirm `<outDir>/self-chat-and-long-reply.proof.json` shows `预览` text containing `完整回复见下一条附件`, attachment `file.mime === "text/html"`, `GET /files/<id>` status `200` with `Content-Security-Policy` including `script-src 'none'`, zero `<script>` tags, and `<details class="raw-md">`.
- **Observe table HTML and exit.** Confirm `table-html` delivered a `.html` attachment containing the full `<table>` rows, and `bye` yielded `stickyActive === false`.

## Gotchas

- Prompts sent in `self` without `@bot` when `stickyActive === false` are treated as self-notes and do not dispatch unless `stickyActive` is already active.
- HTML attachments enforce `sandbox` CSP (`script-src 'none'`); browser verification must test `#theme-toggle` via label activation (`Tab` + `Space` or clicking `<label for="theme-toggle">`) rather than page JavaScript execution.
