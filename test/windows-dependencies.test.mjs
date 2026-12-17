import test from 'node:test';
import assert from 'node:assert/strict';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { candidates, findCodex, createCliResolver } from '../src/windows-dependencies.mjs';
import { runCodex } from '../src/codex.mjs';
import { AppServerClient } from '../src/sessions.mjs';

async function installation(t) {
  const root = await mkdtemp(join(tmpdir(),'bridge-update-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const env = {LOCALAPPDATA:root,PATH:''};
  const versions = new Map(), probes = [];
  async function install(version,code=0) {
    const dir=join(root,'OpenAI','Codex','bin',version);
    await mkdir(dir,{recursive:true});
    const bin=join(dir,'codex.exe');
    await writeFile(bin,'');
    versions.set(bin,{bin,version,code,features:{desktop:true}});
    return bin;
  }
  const check = async (bin,refresh=false)=>{
    probes.push({bin,refresh});
    return existsSync(bin) ? versions.get(bin) : {bin,code:10};
  };
  return {options:{env,platform:'win32',check},install,probes};
}

test('a running bridge recovers from a removed Desktop version without replaying a turn',async t=>{
  const {options,install}=await installation(t);
  const old=await install('1.0.0');
  options.env.CODEX_WECHAT_AUTO_BIN=old;
  const resolver=createCliResolver(old,options);
  assert.equal(await resolver.bin(),old);
  await rm(old);
  assert.equal((await resolver.report()).code,10);
  await assert.rejects(resolver.bin(),{code:'codex-start-failed'});
  const next=await install('2.0.0');
  const calls=[];
  const spawnImpl=bin=>{calls.push(bin); throw new Error('fake spawn');};
  const args={bin:resolver.bin,spawnImpl};
  await assert.rejects(runCodex({...args,text:'test',workspace:'.'}),/fake spawn/);
  await assert.rejects(new AppServerClient(args).connect(),/fake spawn/);
  assert.deepEqual(calls,[next,next]);
  assert.equal(resolver.current,next);
  const third=await install('3.0.0');
  await rm(next);
  assert.equal(await resolver.bin(),third);
});

test('manual discovery coalesces concurrent refreshes and skips broken newer builds',async t=>{
  const {options,install,probes}=await installation(t);
  const old=await install('1.0.0');
  const resolver=createCliResolver(old,options);
  assert.equal(await resolver.bin(),old);
  const next=await install('1.1.0');
  await install('2.0.0',12);
  const [before,manual,duplicate]=await Promise.all([resolver.bin(),resolver.report(true),resolver.report(true)]);
  assert.equal(before,old);
  assert.equal(manual.bin,next);
  assert.equal(duplicate,manual);
  assert.equal(probes.filter(p=>p.refresh).length,3);
  assert.equal(await resolver.bin(),next);
});

test('CODEX_BIN cannot be silently replaced by a newer CLI even during a manual search',async t=>{
  const {options,install,probes}=await installation(t);
  const pinned=options.env.CODEX_BIN=await install('1.0.0');
  const resolver=createCliResolver(await install('2.0.0'),options);
  assert.equal(await resolver.bin(),pinned);
  await rm(pinned);
  assert.deepEqual(await resolver.report(true),{bin:pinned,code:10,pinned:true});
  await assert.rejects(resolver.bin(),{code:'codex-start-failed'});
  assert.ok(probes.every(p=>p.bin===pinned));
});

test('a CLI installed on a POSIX PATH after launch is discovered on the next check',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-path-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bin=join(root,'codex');
  const resolver=createCliResolver(null,{env:{PATH:root},platform:'linux',
    check:async path=>({code:0,bin:path,version:'1.0.0'})});
  assert.equal((await resolver.report()).code,10);
  await writeFile(bin,'');
  assert.equal(await resolver.bin(),bin);
});

test('CLI lookup honors an explicit override and ignores relative PATH entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-cli-lookup-'));
  try {
    const desktop = join(root, 'OpenAI', 'Codex', 'bin', 'version');
    await mkdir(desktop, { recursive: true });
    const saved = join(root, 'saved.exe');
    const dir = join(root, 'with spaces');
    const env = { LOCALAPPDATA: root, PATH: ['.', '', 'relative', '"' + dir + '"', dir].join(delimiter) };
    assert.deepEqual(await candidates(env, saved), [
      saved, join(dir, 'codex.exe'), join(desktop, 'codex.exe'), join(root, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
    ]);
    const explicit = join(root, 'missing.exe');
    assert.deepEqual(await candidates({ ...env, CODEX_BIN: explicit }, saved), [explicit]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a missing or unrelated CLI override fails even with another executable available',
  { skip: process.platform !== 'win32' }, async t => {
    const previous = process.env.CODEX_BIN;
    t.after(() => {
      if (previous === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = previous;
    });
    process.env.CODEX_BIN = join(process.execPath, 'absent.exe');
    assert.equal((await findCodex(process.execPath)).code, 10);
    process.env.CODEX_BIN = process.execPath;
    assert.equal((await findCodex()).code, 11);
  });
