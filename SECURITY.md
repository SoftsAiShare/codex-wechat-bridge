# Security and private data

The scanner-confirmed WeChat account is the only allowed sender. Credentials are
kept outside the source tree by default. Do not share the state directory, login
QR codes, `credentials.json`, `state.json`, logs or message transcripts.

Windows uses current-user DPAPI to protect credentials. The same OS user can decrypt
them; this does not protect against malware running as that user. On POSIX systems,
credentials rely on file mode 0600 and a mode 0700 state directory. Filesystem backups
may contain private messages even if credentials are encrypted.

The default shell sandbox is read-only. An explicit setting on the loopback dashboard
can grant workspace-write for future tasks. The paired owner can also grant write access
to chats and tasks in one workspace with a short-lived confirmation code in WeChat.
The second message guards against mistakes. Anyone controlling the paired account
can complete both steps. Check the directory, duration and existing schedules before confirming.
Each automatic or manual run uses the permissions in effect when it starts, even for
tasks created while read-only. A WeChat grant requires the active workspace and task
directory to match the authorized directory. Expiry and revocation apply to future
runs. A running process can finish after expiry.
The network option allows outbound connections, including SSH, with workspace writes.
Full access runs commands outside the filesystem sandbox with the OS user's privileges.
Full access lets qualifying chats and tasks reach files outside the workspace and
connect to other hosts. Both modes expire after 30 minutes by default and at most 24 hours.
The bridge checks each turn independently. Other clients may retain an earlier
session policy, so verify their settings before continuing the conversation.
MCP tools and remote services may have their
own write permissions inherited from the local Codex configuration. Use a dedicated
workspace and an appropriately scoped Codex configuration for remote chat.

The local login server binds to 127.0.0.1 only and must not be exposed using a reverse
proxy or public tunnel. QR sessions expire after five minutes. A stolen session token
must be revoked/replaced through the upstream account tools.

The lifecycle server also binds to loopback and requires a random local bearer token.
`control.json` is private runtime state and must never be shared. Plugin management
tools do not return this token or WeChat credentials. Start/stop/pairing require explicit
user intent; account message handling never automatically invokes management tools.

For a suspected vulnerability, use GitHub's private vulnerability reporting feature
if enabled on the repository. Otherwise contact the repository maintainer privately.
Never include live credentials in public issues; replace sensitive values with
synthetic examples. The project does not provide an externally audited security guarantee.

Keep relay probe configurations and usage history private. The dashboard exposes aggregate
usage data to local clients with its CSRF token. Explicit relay probes can incur provider
charges. Use HTTPS and pin the provider endpoint in the local state directory. Only
connect a widget history file for the matching account. Reset timestamps distinguish
cycles but cannot identify account owners.
