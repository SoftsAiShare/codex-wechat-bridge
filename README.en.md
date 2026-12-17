# Codex WeChat Bridge

English | [简体中文](README.md)

A minimal local bridge: WeChat iLink private text messages → Codex CLI → WeChat replies.
Only the account that confirms QR login may issue requests. This is a standalone
third-party application with a browser management UI; Codex Desktop is not required.

## Language and desktop controls

Select **English** or **简体中文** in the upper-right corner of the dashboard. The default is Simplified Chinese. Each computer stores its preference in `language.json` in the state directory. The dashboard, QR sign-in, tray menu and WeChat command responses use this setting. User content and model output stay in the original language. Schedules use Beijing time.

Windows, macOS and Ubuntu provide status, dashboard and schedule shortcuts, start, stop, restart and quit. On macOS click the menu bar icon to open the dashboard, or right-click or Control-click for controls. Ubuntu uses the system `python3-gi` package and a StatusNotifierItem host such as Ubuntu AppIndicators. Click actions and tooltips depend on the desktop. The dashboard works without a graphical session. Stop the old bridge and dashboard before upgrading.

Choose **Restart bridge** in the dashboard overview or tray menu after running tasks and queued messages finish. Restart keeps the pairing, selected conversation, schedules and permission expiry. For source installations, run `node src/manage.mjs restart`.

## CLI compatibility

Select **CLI** in the upper right to see the current executable, version and supported features. An amber exclamation mark pulses for new limitations. Opening the panel records them in `cli-notice.json` in the local state directory. Previously seen limitations stay visible without pulsing. Reduced-motion preferences are respected.

If an update removes the CLI, the bridge searches again on the next invocation or compatibility check. To search even when the old version still works, open **CLI → Rescan and check** in the top right of the dashboard. The bridge prefers more capable installations, then newer versions. The next call uses the selected path without a restart. Running tasks are never interrupted or replayed by a rescan. An explicit `CODEX_BIN` pins the executable and limits checks to that path.

Missing optional APIs do not block installation. If desktop takeover is unavailable, reply 1 to wait or 3 to fork. Unconfirmed submissions are never replayed. The panel links to the [official upgrade guide](https://developers.openai.com/codex/cli/).

## Automatic recovery

The desktop launcher and `npm run dashboard` start a supervised dashboard. A bridge started from the dashboard, tray or `node src/manage.mjs start` has its own independent watchdog. A dashboard restart restores the tray and leaves a healthy bridge running. Direct `npm start` stays in the foreground.

- Each service gets up to five restarts in ten minutes, after 2, 5, 10, 30 and 60 seconds. Stop bridge cancels a pending retry. Manual stops and Quit do not cause restarts.
- Incomplete pairing, expired credentials, invalid state and uncertain delivery require attention. Check Log center for the affected service, exit code, signal, process ID and retry history, or send `/errors` once connected. The bridge never automatically replays a started model turn after a crash.
- If the watchdog and service both exit or the computer reboots, reopen the dashboard and start the bridge. This feature leaves login startup settings and Codex Desktop unchanged.

## Standalone macOS and Ubuntu applications

Download and extract the matching archive from [Releases](https://github.com/SoftsAiShare/codex-wechat-bridge/releases/latest).
Both packages include Node.js. Install Codex CLI separately and sign in. Setup checks
`--no-daemon`, JSON output, resume and the local app server before copying any files.
Set `CODEX_BIN` to the absolute path of your CLI if needed. Run setup as a regular user.

- **macOS 13+ on Apple Silicon (including M4)**. Open `Install.command` from
  `CodexWeChatBridge-0.9.4-macos-arm64.zip`. Relaunch from `~/Applications`.
  The app has an ad hoc signature and no Apple notarization. If macOS warns about
  the publisher, verify the download source and SHA256SUMS.txt before reviewing
  the prompt under System Settings → Privacy & Security.
- **Ubuntu x86-64**. Run `./install.sh` inside the extracted
  `CodexWeChatBridge-0.9.4-ubuntu-x64.tar.gz` directory. Relaunch from the application
  menu or via `~/.local/bin/codex-wechat-bridge`. For a headless machine use
  `./install.sh --no-browser` and forward the local dashboard port over SSH.

Pair your WeChat account on the dashboard and start the bridge. The default workspace
is `~/CodexWeChatWorkspace`. Private state stays in `~/.local/state/codex-wechat-bridge`.
Stop the bridge and dashboard before upgrading.

## Standalone Windows application

Download `CodexWeChatBridge-0.9.4-windows-x64-setup.exe` and `SHA256SUMS.txt`
from [Releases](https://github.com/SoftsAiShare/codex-wechat-bridge/releases/latest).
The per-user Windows 10/11 x64 installer includes Node.js and runtime dependencies.
Configure your own Windows Codex CLI and sign in or configure your provider first.
Setup checks .NET Framework, Windows PowerShell, DPAPI, the Codex version, JSON output,
resume support and a real local app-server handshake before the wizard opens.
An explicit `CODEX_BIN` must point to a working executable. Otherwise setup tries the saved
path, PATH and desktop installations. Failed checks stop setup before any application files
are installed or replaced. Silent setup exits with a nonzero code. Use `/LOG="setup.log"`
for details. These checks do not run a model or verify credentials or connectivity.
Open **Codex WeChat Bridge** from
Start or the desktop shortcut and pair your own WeChat account on the local dashboard.
Exit from the tray before upgrading. Uninstalling from Windows Settings retains private state.

### Windows notification area (new builds)

Open the dashboard from the desktop shortcut to show the tray icon. Check the
hidden icons menu if necessary. Double-click the icon to open the dashboard.
Hover to check connectivity, current activity, message count and permissions.
Green means connected, amber means connecting or changing state, and gray means
stopped or unpaired. Right-click to view schedules, start, stop or restart the
bridge, or exit the program. Stop keeps the dashboard and tray available. Exit
also closes the dashboard service and tray. Pairing, sessions and schedules are
preserved. Stop, restart and exit are disabled while tasks or messages are pending.

## Install from source on Windows

After installing dependencies in the project directory, run:

```sh
npm run install:app
```

The installer copies runtime files and dependencies to
`%LOCALAPPDATA%\Programs\CodexWeChatBridge`, creates a **微信桥接管理** desktop shortcut,
and saves the current Node.js and Codex CLI executable paths. Keep Node.js and Codex CLI
installed; the installed app no longer depends on the source checkout.
No Codex plugin or OS autostart is installed.

Double-click the shortcut to start the local dashboard and open your browser.
Use the page to pair WeChat, start/stop the relay, select sessions and edit settings.
After reboot, open the shortcut and click Start. Existing pairing and settings persist;
re-pair only if credentials have expired. Codex Desktop can remain closed, but a complete,
authenticated Codex CLI is required to execute tasks.

The dashboard and relay are independent: the page works while the relay is stopped.
Opening http://127.0.0.1:8788 directly requires the dashboard service to be running;
a URL alone cannot launch it. Closing the browser does not stop message handling.
From source on any supported OS, `npm run open:dashboard` starts the service and opens
the browser; `npm run dashboard` starts it and prints the URL.

The old `plugin/` adapter remains as compatibility source and is not part of the standalone
installation. Remove an existing plugin with
`codex plugin remove codex-wechat@codex-wechat-local`; this preserves account state.

## Quick start

The bridge sends instructions first, then each suggested command in its own WeChat message. Task commands include the actual ID. Copy and send back only the action you want. Help menus, examples with placeholders, chat content and task text stay intact. The desktop queue notice appears once per continuous chat. Switching chats, changing consent or leaving the chat idle for 30 minutes resets the notice. You still receive every result.

Install Node.js >=22.19 and a complete, authenticated Codex CLI. Verify that
`codex --version` and `codex exec --help` work in your terminal.

From an extracted source ZIP or a Git checkout:

```sh
git clone https://github.com/SoftsAiShare/codex-wechat-bridge.git
cd codex-wechat-bridge
npm ci --ignore-scripts
npm run doctor
node src/cli.mjs login --start
```

Open http://127.0.0.1:8787 on the same computer, scan with your WeChat account and
confirm. Enter a pairing code on the local page if requested. The bridge starts
automatically after confirmation. For subsequent starts, use `npm start`. Stop with Ctrl+C.
QR login requires an account supported by the upstream iLink service.

While Codex processes a text message, the bridge requests WeChat's native typing indicator.
It refreshes every five seconds and clears on completion, failure or cancellation.
Client display may vary. A failed typing request does not prevent reply delivery.

Except for explicit replies to the busy prompt, only messages beginning with `/` are bridge commands. Other text goes directly to the current Codex chat without intent detection. Unknown commands return a help hint. Use `/chat /home/user` to send text beginning with a slash. Phrases such as `/list all chats`, `/next page` and `/switch to chat 2` also work.

### Lightweight semantic matching

Keep the leading ASCII `/` when dictating. Pauses and sentence endings are accepted in commands such as `/Please, list all my conversations!`, `/jobs?` and `/switch, 2.`. Questions about switching or stopping do not trigger those actions. Ordinary messages, literal `/chat` text, task prompts, paths and search terms retain their internal punctuation.

The trainer fine-tunes the base model on synthetic dictation examples in `scripts/command-voice.json`. Run `node scripts/eval-embeddings.mjs --voice` for the standalone model and `node --test test/command-encoder.test.mjs test/routing.test.mjs` for command parsing and routing.

Only short, unrecognized slash requests use the offline embedding model. Try `/what jobs are scheduled` or `/is that job still in progress`. Clear queries can run automatically. Similar candidates or requests to change state produce suggestions instead. Send the exact command to confirm. Explicit commands and aliases retain their behavior. Inferred quota checks do not actively probe a relay. Use `/usage` for an explicit refresh, which can incur costs.

The examples cover informal phrasing, omissions, homophones, repeated characters, transpositions and unrelated requests. A one-letter insertion, deletion, substitution or adjacent swap in an English slash command produces suggestions only. For example, `/stpo` suggests `/stop` without interrupting the turn.

The 32-dimensional int8 model in `src/command-embeddings.json` loads on demand without new runtime dependencies. It uses pooled subword embeddings trained on hand-written Chinese and English examples and cosine similarity to precomputed intent vectors. User input is never used for training. Exact commands remain available without the model. Run `node --expose-gc scripts/bench-embeddings.mjs` for local measurements. Only maintainers retraining the model from `scripts/command-samples.json` need Python and PyTorch. Run `python scripts/train-embeddings.py` and `npm test` after changing the examples. The trainer caps the vocabulary and checks that the export stays below 64 KiB.

Run `node scripts/eval-embeddings.mjs` for the embedding fallback alone. Add `--typos` for misspellings, `--audit` for a separate review set, or `--verbose` to inspect misses. Counts distinguish correct matches, wrong matches, abstentions and false triggers on non-queries. Evaluation phrases are kept out of training.

Send text to the bot to talk to Codex. Available commands:

- `/sessions [title search]`: list local GUI/CLI/exec sessions, eight per page.
- `/more`: next page; numbers refer to the latest list snapshot and expire in 30 minutes.
- `/switch 2` or `/switch UUID`: continue an existing conversation with its original ID and cwd.
- `/back`: restore the previous binding.
- `/history 3`: view the last 1–5 turns (default 3).
- `/new`: create a fresh conversation on the next message in the current workspace.
- `/workspace /absolute/path`: change workspace and detach the current conversation.
- `/status` shows the current chat and directory. Use `/h` for six shortcuts and `/help` for all commands and aliases.

Queries are handled during chats and scheduled runs. Lookups taking more than 0.8 seconds get an interim acknowledgement. Chat changes, settings, schedule edits and `/test` receive an immediate queue receipt and run in arrival order. Wait for the final reply to confirm a change.

### Scheduled WeChat tasks

Use the dashboard or send `/task daily 08:00 Summarize project activity`.

New interval schedules expire 12 hours after creation. Choose a longer lifetime than the interval in the dashboard or send `/task --for 24h every 30 minutes Check progress`. Pausing or restarting does not extend the deadline. A run in progress can finish. Expired tasks keep their history and cannot run again, even manually or after downtime. Existing tasks, calendar schedules and one-time reminders keep their original timing by default.

Other schedules include `weekdays 18:00`, `monday 09:30`, `every 30 minutes`,
`in 10 minutes`, `tomorrow 08:00` and `YYYY-MM-DD HH:mm`. Wait for the task ID to confirm creation.
Use `/tasks` to list tasks. Append an ID to `/pause`, `/resume`, `/delete`, `/run`
or `/result` to manage a task or retrieve its latest result.

The bridge uses Beijing time (UTC+8) and must be running on an awake computer.
It runs tasks serially and catches up at most once per missed schedule. Each run
uses a fresh ephemeral Codex CLI session in the original directory and may incur charges.
External tools follow the local CLI configuration.

The bridge checks current permissions at the start of each scheduled or manual run.
This includes existing tasks. A WeChat grant applies only while valid and only when
both the active workspace and the task directory match the authorized directory.
The task list shows current access. Run history and WeChat notifications show the
access used for that run.

The dashboard keeps the last ten results per
task (up to 6000 characters each). Protect the local state file, including the
latest WeChat context. Unconfirmed sends are never replayed. Changing the paired
WeChat account clears its predecessor's schedules.

### Connecting to an existing session

Bindings preserve the provider and use saved model and reasoning settings by default. Missing or incompatible
working directories are rejected. Sessions must belong to the same local user and
`CODEX_HOME`; WSL, SSH or cloud history is not automatically imported. This uses the
Codex app-server JSON-RPC protocol, tested with CLI 0.177.4. If the CLI reports that `thread/turns/list` is missing, the bridge tries `thread/read` for history.
The computer and bridge process must stay running. Autostart is not installed.

The MVP supports private text only. Images, files, groups, audio and approval UI
are not supported. New messages initially create a separate Codex thread; `/switch`
explicitly attaches to an existing GUI or CLI conversation. The GUI may need to reopen
the conversation to display CLI-added turns; live UI mirroring is not implemented.
### Continue the same conversation on both devices

Select the chat in the dashboard or use `/sessions` and `/switch NUMBER`. When a chat is locked, reply within 30 seconds. You do not need to resend your message.

- `1` waits for the original chat. The wait includes the choice window.
- `2` uses the desktop model and permissions, potentially full access, for this message only. It leaves dashboard settings unchanged.
- `3` forks from the last completed turn and runs the pending message with current WeChat permissions. The title ends in `_WXyyyyMMddHHmmss` (Beijing time). Send `/back` to return. With no completed turn, the message stays unsubmitted.

- Reply `always take over` to remember automatic takeover for this chat once the desktop acknowledges the message. Future conflicts skip the prompt. Use `/takeover off` or disable takeover in the dashboard to revoke it.

Without a reply the chat's dashboard setting applies. With takeover off, the bridge retries once after 30 seconds. If the chat is still locked, it reports that the message was not submitted and moves on. Messages already queued for that chat get an initial attempt without another wait if the lock persists. Resend any unsubmitted messages after release. Reply 1 to wait up to the inactivity timeout (15 minutes by default). It never forks automatically. An idle desktop can retain the write lock. Check the remaining wait in `/progress` or the dashboard. Send `/stop` to cancel, or enable takeover while waiting to forward the pending message without resending. Cancelled and expired messages are never replayed.

For a particular chat, select **Desktop takeover → Enable takeover** under the current conversation and confirm its ID. When another Codex client holds the chat and you leave the prompt unanswered, messages go into its native queue. **That client controls the model and permissions, potentially including full access. The bridge's read-only mode, grant expiry and reasoning settings cannot restrict it.** Free chats still use the bridge. Schedules are unchanged. Disable takeover in the same card. Changing connection profiles or pairing again clears these choices.

The experimental `thread/queue` API was tested with Codex CLI 0.178.0-alpha.5. The owning client must support the queue. Check `/status` and `/progress`. The bridge matches the reply to the submitted message ID. `/stop` attempts to remove pending input. Interrupt a started desktop turn on the desktop. After the maximum run time, tracking ends and the bridge tries to cancel pending input. Check the original chat if the outcome is uncertain. The bridge never resubmits an ambiguous request.

New WeChat chats keep the `_WXYYYYMMDDHHmmss` suffix (Asia/Shanghai). Existing chats keep their names. Old branches remain independent. Return to the previous binding with `/back` or select the original with `/switch`.

## Configuration

Optional environment variables:

| Variable | Purpose |
| --- | --- |
| `CODEX_BIN` | Full Codex executable path; on Windows use `.exe`, not `.cmd`. |
| `CODEX_WECHAT_WORKSPACE` | Workspace to read; defaults to `workspace/` under the project. |
| `CODEX_WECHAT_STATE_DIR` | Private state directory. |
| `CODEX_WECHAT_LOGIN_PORT` | Loopback login page port, default 8787. |
| `CODEX_WECHAT_DASHBOARD_PORT` | Loopback dashboard port, default 8788. |

State defaults to `%LOCALAPPDATA%\CodexWeChatBridge` on Windows and
`~/.local/state/codex-wechat-bridge` elsewhere. Windows credentials are encrypted
with current-user DPAPI; other platforms use mode 0600. State files contain private
message text, replies and thread IDs. Never commit them.

### Account & connection

The three desktop packages share the same checks. The bridge checks CLI credentials at startup and before running prompts. Desktop detection uses common installation paths and does not verify GUI sign-in. WeChat connectivity is independent of the model connection.

- Use **Recheck** to inspect CLI authentication. Choose **Sign in with ChatGPT** and follow the browser link, then recheck. Sign-in affects clients sharing that Codex directory. Select `openai` separately if changing providers.
- **Repair settings** checks the launch environment and the default user directory, then suggests a configuration for confirmation. **Directory & provider** accepts an absolute local `CODEX_HOME` path. Apply the directory first to list its providers. Use only trusted directories as they can include executable authentication helpers. This selection leaves global Codex settings intact.
- For relays the CLI handles environment variables and credential helpers. Desktop launches may not inherit shell-only variables. Restart both the dashboard and bridge after changing the launch environment. An auth helper is listed as configured until explicitly tested.
- Changing directories or applying a mismatched provider detaches the current chat without deleting it. External changes that conflict with an existing chat block sending until you restore its provider or send `/new`. Subsequent scheduled runs follow the selected configuration. Provider IDs cannot establish account identity.

Use `/account`, `/provider` and `/doctor` for local checks without a model call. `/test` and **Test connection** use a separate read-only ephemeral CLI run in a temporary directory. It inherits CLI configuration, excludes existing chat and task prompts and may incur charges. Quota availability depends on the provider.

### Log center

Open **Log center** to filter by date, level, event or error code. Select a trace ID to see a chronological timeline. Pause updates or export all matching events for that day as JSONL. Recording starts after upgrading.

The paired owner can send `/progress` for the latest stage and idle time, `/diagnose` for a summary, `/logs` for recent events and `/errors` for warnings and errors. These commands are handled locally during active runs. Use the dashboard if WeChat is disconnected.

Queue time starts at bridge receipt. First item measures time from CLI invocation to the first item event, which may be a tool call. Internal thinking time cannot be inferred. Delivery indicates acceptance by the WeChat API. CLI error categories are best-effort matches.

When a model request fails during desktop takeover, CLI execution or a scheduled run, WeChat shows a recognized error summary and trace ID. Use `/errors` to find the trace or `/history 2` to review failures in the last two chat turns. The bridge sends only known error phrases and descriptions. If the outcome is uncertain, check the original chat before resending.

The state directory's `diagnostics/` contains event codes, random trace IDs, task numbers, timings, exit codes and fixed error categories. Chat content, session IDs, tool input/output and raw stderr are excluded. Logs rotate daily at UTC+8 with about 4 MiB per day. Old files are pruned on the first write of a new day, retaining seven days. Keep exports private because activity times can be sensitive.

### Run timeouts

In **Settings**, set **Maximum duration** and **Inactivity timeout** to whole minutes from 1 to 1440. Save to apply the limits to subsequent CLI runs, including chats and schedules.

Each run stops after 120 minutes by default, or after 15 minutes with no CLI progress. Thread and turn starts, item starts, updates and completions reset the inactivity timer. WeChat polling and reconnect notices do not. Increase the inactivity limit for tools that can run silently for extended periods. The dashboard shows both countdowns. Timeouts report the reason and never replay the task.

### Background jobs

Send `/bg` or click **Run in background** in the overview. A one-time reminder appears after three minutes. Moving a chat to the background clears the current selection and keeps the workspace. Your next message starts a new chat. Use `/sessions` and `/switch 2` to select an existing chat. Earlier queued follow-ups won't be sent to the new chat. Results return to WeChat with the job number and source without switching chats.

Job numbers increase across restarts. Returning the same run to the background keeps its number, so an old `/stop ID` cannot target a new job. Schedules use temporary chats and leave your current selection unchanged.

- `/jobs` lists only jobs currently running in the background, with elapsed time and progress.
- `/fg 1` brings job 1 and its chat to the foreground. Follow-ups wait for it to finish.
- `/stop 1` stops job 1. A plain `/stop` targets only the foreground.

Up to three runs can execute at once, with one writer per chat. Separate chats can still change the same files. Runs retain their original settings and timeouts. Keep the bridge running. Selecting the same chat or clicking **Bring to foreground** also removes the job from the background list. Sending `/bg` again keeps the original number. Completed, failed, stopped and unconfirmed jobs disappear from the list. Recent numbers can still open the original chat without replaying any work. Stopping a desktop job cancels pending input or stops tracking. Interrupt a started desktop run on the desktop. Background schedules use temporary chats. Retrieve their results with `/result SCHEDULE_ID`.

### Interrupt a run

Send `/stop`, `/interrupt` or `/cancel` in WeChat or click **Interrupt run** in the dashboard overview. The bridge keeps receiving messages during execution. The paired owner's queries and interrupt commands bypass the queue. Interrupts do not start model turns.

An interrupt targets the current Codex CLI chat turn or single task occurrence. The binding, future schedules and other queued messages are preserved. The interrupted run is never replayed. Completed changes remain in effect and independent background services or remote jobs may continue. The dashboard button is available during CLI execution and only affects the displayed run.

### Check account usage

Send `/usage` or `/quota` in WeChat, or select **Refresh usage** on the dashboard. Times use Beijing time.

- Direct accounts use Codex CLI for usage windows, reset times, credits and available token statistics. The running bridge samples every 10 minutes. History requires an account ID.
- For a configured relay, WeChat queries and manual refreshes send a small, potentially billable request. The bridge reads quota response headers and reuses successful probes for one minute. Automatic page refreshes never send model requests. The bridge can reuse CodexQuotaWidget history for the same relay. Missing data and fallback snapshots are labeled.
- Forecasts fit a line to the current reset cycle using the first usable window of 6, 24, 72 or 168 hours. At least three readings must span two hours, with a sample within the last hour. Flat usage has no depletion estimate. Other users on a shared account can change the outcome.
- Local charts cover saved sessions in 24 hourly or seven daily buckets. They can omit ephemeral tasks and other machines. Forecasts use account quota measurements.

Configure relay probes privately in `usage-relay.json` in the bridge state directory. Set `provider`, `endpoint` (the configured provider's full Responses URL), `model`, and either `keyEnv` (the CLI provider's environment variable name) or `keyFile` (an absolute path in the CLI authentication arguments). Optional `historyFile` points to widget samples for this account. Never embed secrets. Prefer HTTPS. HTTP requires explicit `allowHttp` and transmits credentials in plaintext.

### Select a model and reasoning effort

In **Settings**, choose a model and reasoning effort from the dropdowns, then select **Save settings**. **Refresh models** reloads the local Codex CLI catalog. Switching to a model that lacks the current effort resets the effort to Auto.

| WeChat command | Action |
| --- | --- |
| `/model` | List models and available reasoning levels |
| `/model 2` | Choose the second model from the last list, or use its model ID |
| `/model 2 high` | Set both model and effort |
| `/effort` | List levels for the current model |
| `/effort high` | Change only reasoning effort |
| `/effort default` | Reset effort to Auto |
| `/model default` | Reset both settings to Auto |

WeChat and the dashboard share the same local bridge settings. Changes apply to subsequent new chats, resumed chats and scheduled runs. Auto follows the conversation or CLI configuration. Scheduled runs use independent sessions and follow CLI defaults in Auto mode. Switching models keeps the provider. Availability and pricing depend on the provider and account.

### Change permissions in WeChat

Only the paired owner can use these local commands. They do not call the model.

| Message | Action |
| --- | --- |
| `/permission` or “/show current permissions” | Show access, workspace and expiry in Beijing time |
| `/permission read` or “/switch to read-only” | Revoke write access and cancel pending requests |
| `/permission write 30m` or “/allow workspace write for 30 minutes” | Request 1 minute to 24 hours of write access, e.g. `2h` |
| `/permission write` or “/allow workspace write” | Request write access until revoked |
| `/permission network 30m` or “/enable network access for 30 minutes” | Workspace write plus network access, including SSH with your existing credentials |
| `/permission full 10m` or “/enable full access for 10 minutes” | Network access and commands with your OS account's permissions, including edits outside the workspace |
| `/permission cancel` | Cancel the pending request and keep current access |

For SSH progress checks, use `/permission network 30m`. Network access covers general connections to other hosts as well. Both network and full access default to 30 minutes and accept durations from 1 minute to 24 hours. Full access disables the filesystem sandbox for that turn. Commands run without individual approval. Use it only with trusted workspaces and conversations.

The bridge sends three messages in order. Check the access level, folder and duration in the first message. Send back the third message to cancel. To grant access, copy and send back the second message with the exact `/permission confirm` command and six-digit code within two minutes. The code works once. Changing chats, sending a regular prompt, saving settings or restarting cancels the request.

Confirmation replaces previous permissions. The grant covers chats and tasks in the authorized workspace while it is active, including when you return to it before expiry. Review existing schedules before confirming full access because tasks can then change files outside the workspace. Expiry always restores read-only, even after restart. Permission checks apply to new turns and leave active processes running. Pairing again clears chat grants.

The dashboard shows all four levels, the current grant duration, a live countdown and the expiry in Beijing time. Enter a duration in minutes to copy a network or full access command, then send and confirm it in your paired WeChat chat. The tray also shows current access. Send `/permission read` to restore read-only access for subsequent chats and tasks. Local `config.json` stores the most recent 50 permission changes with expiry times.

### Execution policy

Shell execution defaults to `read-only`. The local dashboard can explicitly select
`workspace-write` to allow project edits, tests and builds. Network and full access require a time-limited grant confirmed in WeChat.
Approval policy remains `never`; actions requiring additional approval fail.
Settings apply on the next task; changes are rejected while a task/message is pending.
Changing workspace detaches the current conversation but does not delete it.
The dashboard validates Host, Origin and CSRF tokens and binds only to loopback.
Codex may persist the policy in a resumed session. Expiry and revocation affect subsequent bridge turns. Check permissions separately when resuming a session in another client.
External MCP/service permissions still depend on your local Codex configuration.
Messages are processed by WeChat and your configured model provider.
Do not run DSH-IM and this bridge against the same bot simultaneously.

## Recovery

Inbox messages and the provider cursor are saved together. Interrupted model work
is not automatically repeated. Rejected or timed-out replies are isolated so the inbox stays available. Startup also recovers old in-flight deliveries without replaying them. Older versions may retain only the tail. Login expiry still requires pairing.

### Long replies and delivery recovery

Text messages start at least 1.1 seconds apart. Each page contains up to three body messages of at most 3,000 characters each. Paging notices and copyable commands are separate messages.

- `/next` continues a paged reply. Use the suggested `/next ID` when several tasks are running.
- `/last` reads the latest chat reply from the beginning.
- `/resend` resumes at the first unconfirmed part. Check your phone first because a timed-out message might have arrived.

These commands read the local cache without calling the model. Each accepts an optional 12-character trace ID. The state file keeps up to eight chat replies, long query results and scheduled reports, prioritizing incomplete deliveries. Pairing clears the cache. Temporary permission confirmation codes cannot be replayed. Delivery diagnostics include the part number and numeric provider errors when available.

## Tests and packaging

```sh
npm test
npm run pack:release
```

The `.tgz` artifact is created under `dist/`. Packaging checks an explicit file allowlist.
Source ZIPs include the lockfile; install extracted npm `.tgz` packages with
`npm install --ignore-scripts` because npm excludes `package-lock.json` from its packages.
CI is configured for Node 22 and 24 on Windows, macOS and Linux. Tests are offline and
do not need WeChat credentials. Live Codex sessions have been tested on Windows;
live WeChat on other operating systems requires further user testing.

MIT licensed; see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md) before sharing state
or contributing. This community project is not affiliated with OpenAI, Tencent or DeepSeek.
