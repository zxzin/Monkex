// Shared-shell adapter contracts, without accessing any real application.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),source=fs.readFileSync(path.join(root,'shell/app.js'),'utf8'),now=Date.now()/1000;
const state={threads:[],provider:{id:'workbuddy',label:'WorkBuddy'},filter:'frequent',connected:true};
const context={state,Date,document:{}};vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('function shortStatus('),source.indexOf('function formatRate(')),context);
vm.runInContext(source.slice(source.indexOf('function activityTime('),source.indexOf('function renderList(')),context);
const frequency=(n,kind='workbuddy_run')=>({source:kind,window_days:7,run_count:n,weighted_score:3*n,active_days:1,last_run_at:now-10,observed_at:now,complete:true,available:true});
const task=(id,status,extra={})=>({id,provider:'workbuddy',name:id,status,updated_at:now-8*86400,cwd:'/demo',unread:false,usage_frequency:frequency(8),...extra});
state.threads=[task('running','running'),task('waiting','waiting_user'),task('result','result_ready',{unread:true}),task('read','result_ready'),task('failed','failed'),task('unknown','unknown')];
assert.equal(context.shortStatus(state.threads[4]),'失败');
assert.equal(context.displayStatus(state.threads[1]),'waiting');
assert.equal(context.displayStatus(state.threads[5]),'pending');
assert.equal(context.boardSets().recent.length,6,'All includes old read tasks');
assert.deepEqual(Array.from(context.boardSets().board,t=>t.id),['running','waiting','result','unknown'],'unknown WorkBuddy status stays visible pending sync');
assert.deepEqual(Array.from(context.filtered(),t=>t.id).slice(0,2),['result','waiting'],'unread results then pending replies lead the global list');
assert.equal(context.usageFrequency({usage_frequency:frequency(20,'codex_run')}),null,'Codex counters cannot enter WorkBuddy');
state.provider={id:'codex',label:'Codex'};
assert.equal(context.usageFrequency({usage_frequency:frequency(20)}),null,'WorkBuddy counters cannot enter Codex');
assert.ok(!context.boardSets().recent.some(t=>t.id==='read'),'Codex keeps its existing 24-hour contract');
const config=JSON.parse(fs.readFileSync(path.join(root,'desktop_shell/src-tauri/tauri.workbuddy.conf.json')));
const original=JSON.parse(fs.readFileSync(path.join(root,'desktop_shell/src-tauri/tauri.conf.json')));
assert.notEqual(config.identifier,original.identifier);
assert.equal(new URL(config.app.windows[0].url).port,'8767');
assert.equal(new URL(original.app.windows[0].url).port,'8766');
for(const id of config.app.security.capabilities){
  const capability=JSON.parse(fs.readFileSync(path.join(root,'desktop_shell/src-tauri/capabilities',id+'.json')));
  assert.deepEqual(capability.remote.urls,['http://127.0.0.1:8767/*']);
}
assert.match(source,/if\(state\.provider\?\.id==="workbuddy"\)return;\n  if\(state\.diagnosticsBusy/,'WorkBuddy skips Codex probes');
console.log('PASS: WorkBuddy list/state/frequency scope, failure and unknown labels, unchanged Codex date contract, isolated bundle and ACL origins.');
