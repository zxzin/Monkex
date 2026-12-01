// Click-led Frequent and unbounded Recent opens use the real shell functions.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(process.env.MONKEX_APP_JS||path.join(__dirname,'../shell/app.js'),'utf8');
const now=Date.parse('2026-11-02T12:00:00Z')/1000,day=86400;
const state={threads:[],filter:'frequent',connected:true,provider:{id:'codex'}};
const ctx={state,Date:{now:()=>now*1000,parse:Date.parse}};vm.createContext(ctx);
vm.runInContext(source.slice(source.indexOf('function activityTime('),source.indexOf('function renderList(')),ctx);
const navigation=(count,last=now-10,order=1)=>({source:'monkex_open',window_days:7,available:true,complete:true,
  open_count:count,weighted_score:count*3,last_opened_at:last,order,observed_at:now,tracking_since:now-day});
const usage=(count,last=now-20)=>({source:'codex_run',window_days:7,available:true,complete:true,
  run_count:count,weighted_score:count*3,active_days:1,last_run_at:last,observed_at:now});
const task=(id,extra={})=>({id,name:id,status:'result_ready',unread:false,updated_at:now-100,
  usage_frequency:usage(2),...extra});
const ids=()=>Array.from(ctx.filtered(),t=>t.id);
state.threads=[task('read-often',{navigation:navigation(8,now-80,1)}),
  task('running-less',{status:'running',navigation:navigation(2,now-10,4),usage_frequency:usage(900)}),
  task('pending',{input_request:{pending:true},navigation:navigation(1,now-20,3)}),
  task('unread-new',{unread:true,navigation:navigation(0,null,0)})];
assert.deepEqual(ids(),['read-often','running-less','pending','unread-new'],
  'successful local opens rank Frequent independently of task state and model-run counts');
const before=ids();
for(const card of state.threads){card.unread=!card.unread;card.status=card.status==='running'?'result_ready':'running';card.input_request=null;}
assert.deepEqual(ids(),before,'reading, completion, resuming and new unread flags preserve click order');
state.filter='recent';
state.threads='abcdef'.split('').map((id,index)=>task(id,{navigation:navigation(1,now-10,index+1)}));
assert.deepEqual(ids(),['f','e','d','c','b','a'],'the fifth and sixth conversations remain in complete, flat recent-open order');
state.threads[0].navigation=navigation(2,now,7);
assert.deepEqual(ids(),['a','f','e','d','c','b'],'reopening updates one existing row rather than duplicating it');
state.threads.push(task('not-opened',{navigation:navigation(0,null,0)}));
assert.ok(!ids().includes('not-opened'),'a recent model activity cannot impersonate an open');
state.threads.push(task('opened-last-week',{navigation:navigation(0,now-8*day,8)}));
assert.ok(ids().includes('opened-last-week'),'recent-open history persists after the seven-day count expires');
state.filter='frequent';
state.threads=[task('opened-now',{usage_frequency:usage(2,now-4*day),navigation:navigation(1)}),
  task('retired',{usage_frequency:usage(50,now-4*day),navigation:navigation(1,now-4*day)}),
  task('cold-new',{usage_frequency:usage(1,now-1)}),task('cold-old',{usage_frequency:usage(100,now-100)})];
assert.deepEqual(ids(),['opened-now','cold-new','cold-old'],'opens renew membership; cold-start rows use actual run recency, not invented click counts');
const sets=ctx.boardSets();
assert.ok(Array.from(sets.board,t=>t.id).every(id=>Array.from(sets.frequent,t=>t.id).includes(id)));
console.log('PASS: state-independent click ranking, fifth/sixth opens, unique MRU history, cold start and retirement renewal.');
