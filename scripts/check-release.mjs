import { spawnSync } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Public source allowlist. Runtime state and workspaces must never enter a release.
export const sourceEntries = [
  'src', 'web', 'plugin', '.agents', 'test', 'scripts', '.github', '.gitignore', '.npmrc',
  'package.json', 'package-lock.json', 'README.md', 'README.en.md',
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'SECURITY.md',
  'CONTRIBUTING.md', 'start.ps1', 'login.ps1',
];

export function validateEntries(entries) {
  const bad = entries.filter(p => {
    const path = p.replaceAll('\\', '/');
    if (path.startsWith('/') || path.split('/').includes('..')) return true;
    const first = path.split('/')[0];
    if (!sourceEntries.includes(first)) return true;
    return /(^|\/)(node_modules|workspace|state|diagnostics|\.git|dist)(\/|$)/i.test(path)
      || /(^|\/)(credentials[^/]*\.json|state\.json|login-qr\.png|bridge\.lock|\.env(?:\..*)?)$/i.test(path)
      || /\.(jsonl|log|tmp|tgz|zip)$/i.test(path);
  });
  if (bad.length) throw new Error(`Unexpected release entries: ${bad.join(', ')}`);
}

export function hasApiKey(text) {
  return /\b(?:mw_[A-Za-z0-9]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})/.test(text);
}

export async function checkRelease() {
  // npm's CLI JS entry point avoids spawning a .cmd through a shell on Windows.
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Run this check with npm run check:release');
  const result = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    encoding: 'utf8', shell: false, windowsHide: true,
  });
  if (result.status !== 0) throw new Error('npm pack dry run failed');
  const [pack] = JSON.parse(result.stdout);
  validateEntries(pack.files.map(x => x.path));
  for (const { path } of pack.files) {
    const text = await readFile(path, 'utf8');
    if (hasApiKey(text)) {
      throw new Error(`Possible API key in ${path}`);
    }
    if (/C:[\\/]Users[\\/](?!Public\b|<)/i.test(text)
      || /https:\/\/api\.chuckfang\.com\/[a-z0-9_-]+\//i.test(text)) {
      throw new Error(`Possible personal path or push endpoint in ${path}`);
    }
  }
  await mkdir('dist', { recursive: true });
  console.log(`Release allowlist verified (${pack.files.length} files; runtime data excluded).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkRelease().catch(error => { console.error(error.message); process.exitCode = 1; });
}
