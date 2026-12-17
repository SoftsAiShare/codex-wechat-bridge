# Changelog

## 0.9.4

- Move a turn to the background with `/bg`, switch chats and use `/jobs`, `/fg 1` or `/stop 1` to manage running jobs. Completed and resumed jobs leave the background list.
- Page long WeChat replies. Use `/next`, `/last` and `/resend` to read cached results without running Codex again. Recover after an unconfirmed delivery without blocking the queue or automatically resending messages.
- Recover from stalled CLI runs and distinguish unconfirmed desktop results from interrupted turns in history.
- Rediscover Codex CLI after updates or run a fresh search from the dashboard. An explicit `CODEX_BIN` still selects a fixed executable.
- Recognize punctuation in dictated slash commands and send actionable confirmation and cancellation commands separately for copying.

## 0.9.3

- Recognize more Chinese and English slash queries and common typos. Send each suggested command in a separate WeChat message for easy copying.
- End new interval schedules after 12 hours by default. Set the lifetime in the dashboard or with `/task --for 24h every 30 minutes Check progress`. Expired schedules keep their history and skip all future runs, including offline catch-up.
- Show the desktop takeover receipt once per continuous chat. Repeat it after 30 minutes of inactivity, a chat switch or a new authorization. Results and errors still arrive for each turn.

## 0.9.2

- Report model request failures in WeChat for desktop takeover, local CLI runs and scheduled tasks. Match the trace ID with `/errors` and review failed turns with `/history`.
- Distinguish failed desktop requests from confirmed interruptions and uncertain results. Keep credentials, private URLs and raw provider responses out of error notifications.
- Include the diagnostics module in the Windows installer's dependency check.

## 0.9.1

- When a chat is busy, reply 1 to wait, 2 to use desktop permissions for one message, or 3 to continue on a timestamped WeChat fork. After 30 seconds the existing per-chat setting applies. Reply “always take over” to skip future prompts for this chat. Use `/takeover off` to revoke it.
- Ship a compact Windows tray menu with light, dark and high-contrast support. Align action order on macOS and Ubuntu, with native icons and a shorter menu when disconnected.
- Restart the bridge from the dashboard, tray or management CLI. Wait for the old process to exit and refuse to interrupt active work or queued messages.
- Accept short Chinese conversation switches, return-to-previous-chat commands, reversed status queries and explicit reasoning effort changes.

## 0.9.0

- Use a local 32-dimensional int8 model for short, unrecognized slash queries in Chinese and English. The desktop packages include the model and exclude training and evaluation data.
- Recognize informal task and chat queries, handle common typos and suggest corrections for misspelled commands. Only explicit slash commands can change settings or interrupt a turn. Plain messages go to the current chat.
- Wait for an occupied chat or opt into desktop takeover for that chat. The desktop then supplies its own permissions and model.
- Show CLI compatibility warnings and recover managed services after unexpected exits on Windows, macOS and Ubuntu.

## 0.8.1

- Add a six-command /h menu and group all commands and aliases in /help in Chinese and English.
- Answer queries during active chats and scheduled runs. Acknowledge slow lookups after 800 ms and keep /stop responsive.
- Acknowledge queued changes and /test immediately, then process them in order. Show running tasks correctly in /tasks and /result.

## 0.8.0

- Add bilingual account diagnostics, official browser sign-in, selection of a trusted Codex directory and provider, and repair suggestions for Windows, Ubuntu and macOS.
- Check CLI authentication at startup and before executing user prompts. Block provider mismatches on existing conversations and forks. Keep connection settings local to the bridge.
- Support /account, /provider, /doctor and an explicit, potentially billable /test. Separate relay usage from unrelated official accounts.

## 0.7.0

- Add a bilingual log center with live timelines, per-stage timings, daily retention and filtered JSONL export. Classify CLI and delivery errors without storing message or tool content in diagnostic logs.
- Query progress, diagnostic summaries and recent events with /progress, /diagnose, /logs and /errors while Codex is busy.

- Replace the fixed ten-minute cutoff with configurable maximum and idle timeouts. Show both countdowns on the dashboard and identify the timeout in chat and scheduled results.
- Interrupt an active Codex run from WeChat or the dashboard while preserving the chat, queued messages and future schedules.
- Finish a completed CLI turn even when a background process keeps an output pipe open. Bound the drain time and release pending calls on timeout or cancellation.
- Query account usage through Codex CLI or configured relay headers. Show cycle-aware forecasts in WeChat and plot quota and local token history on the dashboard.
- Choose a model and reasoning effort in WeChat or from linked dashboard dropdowns populated by Codex CLI. Apply both settings to chats, forks and scheduled runs.
- Check current permissions at the start of every scheduled and manual task, including existing schedules. WeChat grants apply only to tasks in the active authorized workspace.
- Show current task permissions on the dashboard and record the access used in run history and WeChat notifications.

## 0.6.0

- Match the Windows desktop, macOS app and Ubuntu launcher icons to the green terminal bubble in the system tray.
- Show four permission levels and a live expiry countdown. Confirm temporary network or full access in the paired WeChat chat.
- Apply the WX timestamp to new bridge conversations and verify the saved name without replaying messages.

## 0.5.0

- Add Windows and Ubuntu tray controls and a macOS menu bar icon with a shared status and busy protection.
- Switch between Simplified Chinese and English on the dashboard, including sign-in, tray controls and WeChat command replies.
- Schedule independent CLI tasks from WeChat or the dashboard and review results and delivery history.
- Name automatic forks with a Beijing timestamp and keep valid replies after transient CLI reconnects.

## 0.4.4

- Show the native WeChat typing indicator during Codex turns, refresh it every five seconds and clear it before replying or on interruption.
- Add Apple Silicon macOS and Ubuntu x64 packages with bundled Node.js, a local browser dashboard and Codex CLI checks before installation.

## 0.4.3

- Check Windows prerequisites and the Codex CLI before opening the installation wizard.
- Stop with an actionable error if the CLI is missing, incomplete or unable to start its local session service.
- Use the same CLI discovery and validation logic for setup, source installation and the Windows launcher.

## 0.4.2

- Windows x64 installer with a native launcher, bundled Node.js and production dependencies.
- Detect an installed Windows Codex CLI at launch and show a setup hint when missing.

- Fork a busy or writer-locked conversation at its last completed turn before handling the WeChat message.
- Persist the branch, show its parent on the dashboard and in `/status`, and retain the prior binding for `/back`.
- Never retry a turn that already started or timed out.

## 0.4.1 (local development)

- Standalone Windows application installation with a desktop launcher and browser management UI.
- Application files installed separately from source, without installing a Codex plugin.
- Launcher starts the dashboard after reboot; WeChat relay is started explicitly from the page.
- Existing pairing, session bindings and execution settings preserved; no OS autostart installed.

## 0.4.0 (local development)

- Local responsive dashboard for connection/task status, pairing, start/stop, sessions and settings.
- Plugin website entry and `wechat_dashboard` tool start/open the local page.
- Explicit read-only / workspace-write selection and optional model override, applied on the next task.
- Idle-only configuration changes preserve existing bindings unless the workspace changes.
- Host/Origin/CSRF validation and bounded JSON requests; private credentials never enter dashboard state.

## 0.3.0 (local development)

- Native Codex plugin manifest, local marketplace and dependency-free MCP adapter.
- Plugin tools for status, QR pairing, background start/stop and session metadata listing.
- Authenticated loopback lifecycle endpoint for safe process management.
- Local installer preserves engine location and account state outside the repository.
- Bridge-created model calls disable the management plugin to avoid self-management loops.

## 0.2.0

- Local GUI/CLI/exec session discovery using Codex app-server JSON-RPC.
- `/sessions [search]`, `/more`, `/switch UUID-or-number`, `/back`, `/history [1-5]`, `/workspace path`.
- Stable, expiring list snapshots and original working directory/model/provider preservation.
- Conservative active-turn checks before resuming; cross-process concurrency remains limited.
- Existing credential, cursor and conversation state stays compatible with 0.1.0.

## 0.1.0

- WeChat iLink QR login with a loopback-only pairing page.
- Single-owner text chat, persistent Codex thread, `/new`, `/status`, `/help`.
- Read-only Codex CLI shell sandbox; no interactive approval forwarding.
- Persistent inbox/cursor, deduplication and conservative interrupted-delivery recovery.
- Windows DPAPI credential protection and permission-restricted POSIX state files.
- Offline tests, portable setup documentation, release file checks and CI configuration.
