// THROWAWAY: offline evidence for ACP lifecycle only. Not an authorization gateway.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const home = '/tmp/issue83';
const profile = home + '/profiles/acp';
const cwd = home + '/synthetic-project';
mkdirSync(profile, { recursive: true });
mkdirSync(cwd);
writeFileSync(profile + '/package.json', JSON.stringify({ private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } }
}));
const checks = [];
let id = 0;
function start() {
  const child = spawn('dsh', ['--profile', 'acp'], {
    env: { PATH: process.env.PATH, HOME: home, DSH_HOME: home }, stdio: ['pipe', 'pipe', 'inherit']
  });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  const pending = new Map();
  child.stdin.on('error', () => {});
  const fail = error => { for (const p of pending.values()) p.reject(error); };
  child.on('error', fail);
  child.on('exit', (code, signal) => fail(new Error('ACP process exited: ' + (signal ?? code))));
  createInterface({ input: child.stdout }).on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return fail(new Error('Non-JSON on ACP stdout')); }
    const p = pending.get(msg.id);
    if (!p || msg.method) return;
    if (msg.error) p.reject(new Error(p.method + ': ' + JSON.stringify(msg.error)));
    else p.resolve(msg.result);
  });
  return {
    call(method, params) {
      const key = ++id;
      let timer;
      return new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(method + ': request timed out')), 8000);
        pending.set(key, { method, resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n');
      }).finally(() => { clearTimeout(timer); pending.delete(key); });
    },
    async stop() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try {
        const [code, signal] = await exited;
        assert.equal(code, 0, 'ACP teardown failed: ' + (signal ?? code));
      } finally { clearTimeout(timer); }
    }
  };
}
const init = c => c.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
const params = { cwd, mcpServers: [] };
let error;
try {
  const first = start();
  let a, b;
  try {
    const capabilities = await init(first);
    assert.equal(capabilities.protocolVersion, 1);
    checks.push('ACP v1 handshake');
    a = (await first.call('session/new', params)).sessionId;
    b = (await first.call('session/new', params)).sessionId;
    assert.ok(a && b && a !== b);
    checks.push('one engine, same cwd, two distinct session IDs');
    await first.call('session/close', { sessionId: a });
    await first.call('session/close', { sessionId: b });
  } finally { await first.stop(); }
  checks.push('first engine exited cleanly');
  const second = start();
  try {
    await init(second);
    const page = await second.call('session/list', { cwd });
    assert.deepEqual(new Set(page.sessions.map(s => s.sessionId)), new Set([a, b]));
    checks.push('fresh engine lists both persisted sessions');
    await second.call('session/resume', { ...params, sessionId: a });
    await second.call('session/resume', { ...params, sessionId: b });
    checks.push('fresh engine resumes both original session IDs');
  } finally { await second.stop(); }
} catch (e) { error = String(e); process.exitCode = 1; }
const cgroup = Object.fromEntries(['memory.peak', 'memory.max', 'memory.events', 'memory.swap.max', 'memory.swap.current', 'memory.swap.peak', 'memory.swap.events'].flatMap(key => {
  try { return [[key, readFileSync('/sys/fs/cgroup/' + key, 'utf8').trim()]]; } catch { return []; }
}));
const guest = readFileSync('/proc/meminfo', 'utf8').match(/^(MemAvailable|SwapTotal|SwapFree):.*$/gm);
console.log(JSON.stringify({ checks, error, cgroup, guest, evidence: 'lifecycle only; no prompts, accounts, plugins or business traffic' }, null, 2));
