import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { BridgeError } from './wechat.mjs';
import { defaultTimeouts, timeoutError } from './timeouts.mjs';
import { classify, isTool } from './diagnostics.mjs';
import { sandboxMode } from './settings.mjs';

export function codexArgs({ threadId, workspace, model, modelProvider, reasoningEffort, sandbox, chatAccess, ephemeral }) {
  // Ephemeral runs use the same validated policy as interactive turns.
  const full = chatAccess === 'full' && sandbox === 'danger-full-access';
  const network = chatAccess === 'network' && sandbox === 'workspace-write';
  if ((chatAccess === 'full' && !full) || (chatAccess === 'network' && !network) ||
      (ephemeral && threadId)) throw new BridgeError('sandbox-not-supported');
  const policy = full ? 'danger-full-access' : sandboxMode(sandbox);
  return ['--no-daemon', '-a', 'never', '-s', policy, '-C', workspace,
    ...(policy === 'workspace-write' ? ['-c', 'sandbox_workspace_write.network_access=' + network] : []),
    '-c', 'plugins."codex-wechat@codex-wechat-local".enabled=false',
    ...(modelProvider ? ['-c', `model_provider=${JSON.stringify(modelProvider)}`] : []),
    ...(reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`] : []),
    'exec', '--skip-git-repo-check', '--json',
    ...(ephemeral ? ['--ephemeral'] : []),
    ...(model ? ['--model', model] : []),
    ...(threadId ? ['resume', threadId] : []), '-'];
}

export async function runCodex({ text, threadId, workspace, bin = 'codex', signal, ephemeral, codexHome, onThread = async () => {},
  model, modelProvider, reasoningEffort, sandbox, chatAccess, timeoutMs = defaultTimeouts.maxRunMinutes * 60000,
  idleTimeoutMs = defaultTimeouts.idleTimeoutMinutes * 60000, onProgress, onEvent = () => {}, spawnImpl = spawn }) {
  // Resolve before starting the turn. Never replay an already submitted prompt.
  const executable = typeof bin === 'function' ? await bin() : bin;
  signal?.throwIfAborted();
  const child = spawnImpl(executable, codexArgs({ threadId, workspace, model, modelProvider, reasoningEffort, sandbox, chatAccess, ephemeral }), {
    ...(codexHome ? { env:{ ...process.env, CODEX_HOME:codexHome } } : {}),
    cwd: workspace, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let killed = false, closed = false, processExited = false, exitCode, drainTimer;
  let finish, failure, failedExitTimer;
  const exited = new Promise((resolve, reject) => {
    finish = resolve;
    child.once('error', () => reject(new BridgeError('codex-start-failed')));
    child.once('close', code => { closed = true; resolve(code); });
    // A detached monitor can inherit either pipe. Wait briefly for buffered
    // JSON and diagnostics after the CLI exits, never for the monitor's exit.
    child.once('exit', code => {
      processExited = true;
      exitCode = code;
      if (!closed && !killed) drainTimer = setTimeout(resolve, 500, code);
    });
  });
  const stop = () => {
    if (killed) return;
    killed = true;
    // Settle even if the process never closes its streams or termination fails.
    finish(null);
    if (processExited || child.exitCode != null || child.signalCode != null || !child.pid) return;
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
      if (result.status !== 0) child.kill();
    } else child.kill('SIGKILL');
  };
  const expire = (code, duration) => {
    if (closed || killed) return;
    if (processExited) { finish(exitCode); return; }
    failure = timeoutError(code, duration);
    stop();
  };
  // The run deadline never moves. Only meaningful CLI progress renews the idle deadline.
  const timer = setTimeout(expire, timeoutMs, 'codex-run-timeout', timeoutMs);
  const scheduleIdle = () => setTimeout(expire, idleTimeoutMs, 'codex-idle-timeout', idleTimeoutMs);
  let idleTimer = scheduleIdle();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  let currentThread = threadId;
  let final = '';
  let completed = false;
  let turnFailed = false;
  let failureCode;
  let reportedError = false;
  let turnStarted = false;
  let writerConflict = false;
  const conflict = threadId && `thread ${threadId} already has an active writer`;
  const checkConflict = message => {
    if (conflict && !turnStarted && typeof message === 'string' && message.includes(conflict)) writerConflict = true;
  };
  let first = true;
  let lastWarning;
  const warn = code => {
    if (code && lastWarning !== code) onEvent('warning', { code });
    if (code) lastWarning = code;
  };
  let outputBytes = 0;
  let parseFailure = false;
  let saveFailure = false;
  let threadSave = Promise.resolve();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    outputBytes += Buffer.byteLength(line);
    if (killed) return;
    if (outputBytes > 8 * 1024 * 1024) { failure = new BridgeError('codex-output-limit'); stop(); return; }
    let event;
    try { event = JSON.parse(line); } catch { parseFailure = true; return; }
    if (typeof event?.type !== 'string') { parseFailure = true; return; }
    if (['thread.started', 'turn.started', 'item.started', 'item.updated', 'item.completed', 'turn.completed'].includes(event.type)) {
      clearTimeout(idleTimer);
      idleTimer = scheduleIdle();
      onProgress?.();
    }
    if (event.type === 'thread.started') onEvent('thread');
    if (event.type === 'turn.started') onEvent('turn');
    if (first && ['item.started','item.updated','item.completed'].includes(event.type)) {
      first = false;
      onEvent('first');
    }
    const tool = event.item?.type;
    if (isTool(tool)) {
      if (event.type === 'item.started') onEvent('toolStart', { tool });
      if (event.type === 'item.completed') {
        const exitCode = event.item.exit_code;
        onEvent(event.item.status === 'failed' || exitCode ? 'toolError' : 'toolEnd', { tool, exitCode });
      }
    }
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      if (threadId && event.thread_id !== threadId) {
        failure = new BridgeError('session-input-not-allowed');
        stop();
        return;
      }
      currentThread = event.thread_id;
      threadSave = threadSave.then(() => onThread(currentThread)).catch(() => { saveFailure = true; stop(); });
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message'
      && (!event.item.phase || event.item.phase === 'final_answer')) {
      final = event.item.text ?? '';
      onEvent('response');
    }
    if (event.type === 'turn.started' || event.type?.startsWith('item.')) turnStarted = true;
    if (event.type === 'turn.completed') completed = true;
    if (event.type === 'turn.failed' || event.type === 'error') {
      // CLI reconnect notices are also "error" events. A later turn.completed
      // with a final answer and a clean exit can resolve them, never turn.failed.
      reportedError = true;
      if (event.type === 'turn.failed' || completed) turnFailed = true;
      const message = event.error?.message ?? event.message;
      checkConflict(message);
      const category = classify(message);
      if (message && (event.type === 'turn.failed' || !turnFailed)) failureCode = category;
      warn(category || (writerConflict ? 'session-writer-conflict' : 'unknown'));
      // A terminal failure cannot recover. Let exec flush its diagnostics,
      // but do not hold the inbox until the idle limit if it hangs on exit.
      // A transient "error" (including reconnects) is not a terminal event.
      if (event.type === 'turn.failed' && !failedExitTimer) {
        failedExitTimer = setTimeout(() => {
          if (closed || killed || processExited) return;
          failure = new BridgeError('codex-turn-failed');
          failure.failureCode = failureCode;
          stop();
        }, 2000);
      }
    }
  });
  // Resume errors can arrive only on stderr. Match across chunks without logging diagnostics.
  let tail = '';
  child.stderr.on('data', chunk => {
    const diagnostic = tail + chunk.toString();
    checkConflict(diagnostic);
    warn(classify(diagnostic));
    tail = diagnostic.slice(-Math.max(conflict?.length || 0, 64));
  });
  child.stdin.on('error', () => {});
  child.stdin.end(text);
  try {
    const code = await exited;
    if (code != null) onEvent('exit', { exitCode:code });
    await threadSave;
    if (failure) throw failure;
    if (saveFailure) throw new BridgeError('codex-thread-save-failed');
    if (killed) throw new BridgeError('codex-timeout-or-stopped');
    if (writerConflict && !turnStarted && !turnFailed && !completed && !parseFailure && !saveFailure && !signal?.aborted
        && currentThread === threadId && (code !== 0 || reportedError)) throw new BridgeError('session-writer-conflict');
    if (parseFailure) throw new BridgeError('codex-invalid-output');
    if (turnFailed || code !== 0) {
      const error = new BridgeError('codex-turn-failed');
      // A reconnect warning alone is not a failure. Only expose the category
      // of a structured terminal error, or the known stream error on stderr.
      error.failureCode = failureCode ?? (lastWarning === 'stream-send' ? lastWarning : undefined);
      throw error;
    }
    if (!completed || !currentThread || !final.trim()) throw new BridgeError('codex-incomplete-output');
    return { threadId: currentThread, text: final };
  } finally {
    clearTimeout(timer);
    clearTimeout(idleTimer);
    clearTimeout(drainTimer);
    clearTimeout(failedExitTimer);
    signal?.removeEventListener('abort', stop);
    lines.close();
    if (!closed) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (killed && !processExited) child.unref?.();
    }
  }
}
