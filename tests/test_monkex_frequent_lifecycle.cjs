// Real membership/sort code, synthetic runs and a moving clock; no Codex writes.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(process.env.MONKEX_APP_JS||path.join(__dirname,'../shell/app.js'),'utf8');
let now=Date.parse('2026-10-31T12:00:00Z')/1000;
const hour=3600,state={threads:[],filter:'frequent',connected:true,provider:{id:'codex'}};
const context={state,Date:{now:()=>now*1000,parse:Date.parse}};
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('function activityTime('),source.indexOf('function renderList(')),context);
const frequency=(last,count=1)=>({source:'codex_run',window_days:7,available:true,complete:true,
  run_count:count,weighted_score:count*2,active_days:1,last_run_at:last,observed_at:now});
const task=(id,last,extra={})=>({id,name:id,status:'result_ready',unread:false,updated_at:now,
  usage_frequency:frequency(last),...extra});
const ids=rows=>Array.from(rows,row=>row.id);
const frequent=()=>ids(context.filtered());

state.threads=[task('one-run',now-71*hour),task('high-count-old',now-73*hour,{usage_frequency:frequency(now-73*hour,40)}),
  task('just-inside',now-72*hour+1),task('at-expiry',now-72*hour),
  task('unknown',now,{usage_frequency:{available:false}}),
  task('wrong-source',now,{usage_frequency:{...frequency(now),source:'monkex_open'}})];
assert.deepEqual(new Set(frequent()),new Set(['one-run','just-inside']),
  'one observed run within 72 hours qualifies; old viewed conversations retire regardless of historic count');
const before=JSON.stringify(state.threads);context.filtered();
assert.equal(JSON.stringify(state.threads),before,'retirement only filters the view and preserves source/history');
now+=1;
assert.deepEqual(frequent(),['one-run'],'the 72-hour boundary advances without a new backend record');

state.threads=[task('old-running',now-100*hour,{status:'running',usage_frequency:null}),
  task('sync-running',now-100*hour,{status:'unknown',last_observed_status:'running',sync_pending:true,usage_frequency:null}),
  task('pending-reply',now-100*hour,{input_request:{pending:true},usage_frequency:null}),
  task('unread-old',now-100*hour,{unread:true,updated_at:now-100*hour,usage_frequency:null}),
  task('read-recent',now-2*hour,{usage_frequency:frequency(now-2*hour,20)})];
assert.deepEqual(frequent(),['read-recent','old-running','pending-reply','sync-running','unread-old'],
  'protected states retain membership while cold-start rows use run recency and stable identity');
const sets=context.boardSets();
assert.ok(ids(sets.board).every(id=>ids(sets.frequent).includes(id)),
  'every task in Unread also belongs to Frequent');
state.connected=false;
assert.deepEqual(frequent(),['read-recent','old-running','pending-reply','sync-running','unread-old'],
  'temporary disconnection preserves protected tasks');
state.connected=true;
state.threads.find(row=>row.id==='unread-old').unread=false;
state.threads.find(row=>row.id==='pending-reply').input_request.pending=false;
Object.assign(state.threads.find(row=>row.id==='old-running'),{status:'result_ready'});
Object.assign(state.threads.find(row=>row.id==='sync-running'),{status:'result_ready',sync_pending:false});
assert.deepEqual(frequent(),['read-recent'],'resolved and viewed expired tasks retire at the next render');
const revived=state.threads.find(row=>row.id==='old-running');
revived.usage_frequency=frequency(now);
assert.ok(frequent().includes(revived.id),'a new Codex run re-enters a retired conversation');
now+=72*hour;
assert.deepEqual(frequent(),[],'viewed ended conversations expire after 72 hours without another run');
console.log('PASS: 72-hour admission/retirement, protected Unread coverage, missing evidence, priority and re-entry.');
