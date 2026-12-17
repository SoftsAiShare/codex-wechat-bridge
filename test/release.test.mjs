import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEntries, hasApiKey } from '../scripts/check-release.mjs';

test('release allowlist rejects credentials, nested runtime data and path traversal', () => {
  for (const path of ['credentials.json', 'workspace/private.txt', 'src/state.json',
    'src/state/private.json', 'test/.env.local', 'src/debug.log', 'src/diagnostics/2026-01-01.jsonl', 'src/export.jsonl', '../secret.txt',
    '/src/secret.txt', 'src/credentials.backup.json', 'src/node_modules/key.json']) {
    assert.throws(() => validateEntries([path]));
  }
  assert.doesNotThrow(() => validateEntries(['src/bridge.mjs', 'README.md', 'package-lock.json', '.github/workflows/ci.yml']));
});

test('API key scanning detects tokens but not words ending in task', () => {
  assert.equal(hasApiKey('bridge-task-running-wait-before-stop'), false);
  assert.equal(hasApiKey('token="' + 'sk-' + 'A'.repeat(32) + '"'), true);
  assert.equal(hasApiKey('token="' + 'mw_' + 'B'.repeat(24) + '"'), true);
});
