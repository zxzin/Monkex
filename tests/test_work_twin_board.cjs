// Unread-board invariants stay independent of click-led conversation views.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const source=fs.readFileSync(process.env.MONKEX_APP_JS||path.join(__dirname,'../shell/app.js'),'utf8');
const now=Date.parse('2026-09-06T16:01:00Z')/1000,day=86400;
const state={threads:[],filter:'board',connected:true};
const ctx={state,Date:{now:()=>now*1000,parse:Date.parse}};
vm.createContext(ctx);
vm.runInContext(source.slice(source.indexOf('function weeklyQuotaState('),source.indexOf('function activityTime(')),ctx);
vm.runInContext(source.slice(source.indexOf('function activityTime('),source.indexOf('function renderList(')),ctx);
const card=(id,age,extra={})=>({id,name:id,updated_at:now-age,status:'result_ready',unread:true,...extra});
const ids=rows=>Array.from(rows,t=>t.id);
const quota={available:true,remaining_percent:38,observed_at:now,resets_at:now+100};
assert.equal(ctx.weeklyQuotaState(quota).label,'38%');
assert.equal(ctx.weeklyQuotaState({...quota,remaining_percent:0}).label,'0%');
assert.equal(ctx.weeklyQuotaState({...quota,observed_at:now-91}).label,'—');
assert.equal(ctx.weeklyQuotaState({...quota,resets_at:now-1}).label,'—');
assert.equal(ctx.weeklyQuotaState(null).label,'—');
state.connected=false;assert.equal(ctx.weeklyQuotaState(quota).label,'38%');state.connected=true;
state.threads=[card('old-unread',8*day),card('today-read',3600,{unread:false}),
  card('today-unread',7200),card('day-edge',day),card('history',day+1),
  card('long-running',9*day,{status:'running',unread:false}),
  card('waiting',4000,{status:'waiting_user',unread:false}),
  card('bad-time',0,{updated_at:null}),card('fresh-event',8*day,{runtime_observed_at:now-10})];
assert.deepEqual(ids(ctx.filtered()),['fresh-event','today-unread','day-edge','long-running']);
assert.equal(ctx.boardSets().recent.length,0,'recent-open history starts empty rather than inventing prior opens');
assert.ok(!('history' in ctx.boardSets()));
assert.ok(!ids(ctx.boardSets().board).includes('old-unread'));
state.connected=false;
assert.ok(ids(ctx.filtered()).includes('long-running'));
const running=state.threads.find(t=>t.id==='long-running');
Object.assign(running,{status:'unknown',last_observed_status:'running',sync_pending:true});
assert.ok(ids(ctx.filtered()).includes('long-running'),'pending sync retains the observed lifecycle');
Object.assign(running,{status:'result_ready',sync_pending:false});
assert.ok(!ids(ctx.filtered()).includes('long-running'),'authoritative completion restores the board date rule');
state.connected=true;
assert.equal(ctx.activityTime({updated_at:'2026-09-06T15:00:00Z'}),Date.parse('2026-09-06T15:00:00Z')/1000);
assert.ok(!ids(ctx.boardSets(now+1).board).includes('day-edge'));
state.threads=Array.from({length:30},(_,i)=>card('run-'+i,i,{status:'running'}));
assert.equal(ctx.filtered().length,30,'the Unread board has no top-N limit');
state.threads=[card('running-with-old-result',5,{status:'running'}),card('older-result',200),
  card('waiting-for-user',100,{input_request:{pending:true}}),card('just-finished',20),
  card('running',10,{status:'running',unread:false})];
assert.deepEqual(ids(ctx.filtered()),['just-finished','waiting-for-user','older-result','running-with-old-result','running']);
const transitioning=state.threads.find(t=>t.id==='running');
Object.assign(transitioning,{status:'result_ready',unread:true,updated_at:now});
assert.equal(ctx.filtered()[0].id,'running','new unread completion leads the Unread board');
transitioning.status='running';
assert.deepEqual(ids(ctx.filtered()),['just-finished','waiting-for-user','older-result','running','running-with-old-result']);
state.threads=[card('alpha-new',10,{cwd:'/projects/alpha'}),card('beta',20,{cwd:'/projects/beta'}),
  card('alpha-run',30,{cwd:'/projects/alpha',status:'running',unread:false})];
assert.deepEqual(ids(ctx.filtered()),['alpha-new','alpha-run','beta'],'Unread preserves project grouping');
const frequency=(count,last=now-10,extra={})=>({source:'codex_run',window_days:7,run_count:count,weighted_score:count*3,
  active_days:count?1:0,last_run_at:count?last:null,observed_at:now,complete:true,available:true,...extra});
assert.equal(ctx.usageFrequency({usage_frequency:frequency(0)}).count,0);
for(const patch of [{source:'monkex_open'},{source:'local_user_events'},{available:false},{run_count:true},
  {weighted_score:Infinity},{weighted_score:1},{active_days:8},{last_run_at:now-7*day}]){
  assert.equal(ctx.usageFrequency({usage_frequency:frequency(2,now,patch)}),null);
}
state.filter='frequent';
state.threads=[card('single',1,{unread:false,usage_frequency:frequency(1)}),
  card('old-many',1,{unread:false,usage_frequency:frequency(100,now-4*day)}),
  card('busy',9*day,{status:'running',unread:false})];
assert.deepEqual(ids(ctx.filtered()),['single','busy'],'one recent run qualifies; expired viewed work retires; active work remains');
const html=fs.readFileSync(path.join(__dirname,'../shell/index.html'),'utf8');
assert.deepEqual([...html.matchAll(/data-filter="([^"]+)"/g)].map(m=>m[1]),['board','frequent','recent']);
assert.match(html,/未查看 <span id="boardCount"/);
assert.match(html,/常用对话 <span id="frequentCount"/);
assert.match(html,/最近打开 <span id="recentCount"/);
console.log('PASS: preserved Unread priority/grouping, quota boundaries, honest run evidence and new conversation tabs.');
