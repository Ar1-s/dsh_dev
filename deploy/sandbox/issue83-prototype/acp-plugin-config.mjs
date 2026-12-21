// Throwaway. Test the effective ACP composition without a model or user data.
import { mkdirSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const home = '/tmp/issue83-config';
const p = home + '/profiles/acp';
mkdirSync(p + '/node_modules/@local', { recursive: true });
symlinkSync('/opt/plugins/dsh-laser-report', p + '/node_modules/@local/dsh-laser-report', 'dir');
const m = JSON.parse(readFileSync('/opt/plugins/dsh-laser-report/package.json', 'utf8'));
writeFileSync(p + '/package.json', JSON.stringify({private:true, dsh:{profile:{bundles:[
  '@deepseek-ai/dsh-base','@deepseek-ai/dsh-acp-app',m.name
]}}}));
const r = spawnSync('dsh', ['--profile','acp','--dump-config'], {
  encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DSH_HOME: home }, timeout: 20000
});
if (r.stderr) process.stderr.write(r.stderr);
if (r.error) throw r.error;
const rows = (r.stdout ?? '').split('\n').filter(line => /laser-report|office-kit|sandbox-host|tool-bash|tool-fs|run-code|dsh-acp/.test(line));
console.log(JSON.stringify({ version:m.version, status:r.status, rows }, null, 2));
if (r.status !== 0 || /skipping profile bundle/i.test(r.stderr ?? '') || !rows.some(line => line.includes(m.name))) process.exitCode = 1;
