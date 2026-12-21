// Throwaway: genuine plugin render helper and Office provider, no model or business data.
import { mkdirSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
const home='/tmp/issue83-office', p=home+'/profiles/acp';
const plugins=p+'/node_modules/@local';
mkdirSync(plugins+'/issue83-check',{recursive:true});
symlinkSync('/opt/plugins/dsh-laser-report',plugins+'/dsh-laser-report','dir');
writeFileSync(p+'/package.json',JSON.stringify({private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-acp-app','@local/dsh-laser-report']}}}));
writeFileSync(p+'/cordis.patch.yml', '- insert:\n    - id: office-kit\n      name: "@deepseek-ai/dsh-office-kit"\n      config:\n        fontDirectories: ["/issue83-fonts"]\n    - id: issue83-check\n      name: "@local/issue83-check"\n');
writeFileSync(plugins+'/issue83-check/package.json',JSON.stringify({name:'@local/issue83-check',type:'module',main:'index.js'}));
writeFileSync(plugins+'/issue83-check/index.js',`
import { renderPowerTables } from '/opt/plugins/dsh-laser-report/lib/power.js';
import { readFile } from 'node:fs/promises';
export const inject = ['officeKit'];
export function apply(ctx) {
  console.error('ISSUE83_CHECK_ACTIVATED');
  void (async () => {
    try {
      const one={outputPath:'/tmp/issue83-office/book.xlsx',sheet:'Sample',range:'A1:B2',rows:2};
      const out=await renderPowerTables(ctx,{tables:{full:one,process:one},outDir:'/tmp/issue83-office'});
      for (const key of ['fullPower','processPower']) {
        if (!out[key] || (await readFile(out[key])).subarray(0,8).toString('hex')!=='89504e470d0a1a0a') throw Error(JSON.stringify(out.notes));
      }
      console.error('ISSUE83_RESULT '+JSON.stringify({ok:true,notes:out.notes}));
    } catch(e) { console.error('ISSUE83_RESULT '+JSON.stringify({ok:false,error:String(e)})); }
  })();
}
`);
execFileSync('python3',['-c',"from openpyxl import Workbook; w=Workbook(); s=w.active; s.title='Sample'; s.append(['synthetic', 'reading']); s.append(['A', 120]); w.save('/tmp/issue83-office/book.xlsx')"]);
const child=spawn('dsh',['--profile','acp'],{env:{PATH:process.env.PATH,HOME:home,DSH_HOME:home},stdio:['pipe','ignore','pipe']});
let data='', result;
const timer=setTimeout(()=>child.kill('SIGKILL'),42000);
child.stderr.setEncoding('utf8').on('data',chunk=>{
  process.stderr.write(chunk);
  data+=chunk;
  const found=data.match(/^ISSUE83_RESULT (.+)$/m);
  if(found && data.includes(found[0]+'\n') && result===undefined) { result=JSON.parse(found[1]); child.stdin.end(); }
});
child.stdin.on('error',()=>{});
child.on('error',e=>{ console.error(e); process.exitCode=1; });
child.on('close',(code,signal)=>{
  clearTimeout(timer);
  const stats=Object.fromEntries(['memory.peak','memory.events','memory.swap.peak'].map(k=>[k,readFileSync('/sys/fs/cgroup/'+k,'utf8').trim()]));
  console.log(JSON.stringify({result,code,signal,stats},null,2));
  if(!result?.ok || code!==0) process.exitCode=1;
});
