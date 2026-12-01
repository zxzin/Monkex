// Run the real list renderer against a tiny DOM fixture; no Codex connection.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(process.env.MONKEX_APP_JS||require('node:path').join(__dirname,'../shell/app.js'),'utf8');
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.scrollTop=12;this.style={setProperty(){}};}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  get firstElementChild(){return this.children[0];}
  querySelectorAll(){return this.children.filter(c=>c.dataset.threadId);}
  setAttribute(key,value){(this.attributes||={})[key]=value;}
  addEventListener(){}
}
const list=new Element('div');
const state={threads:[{id:'a',name:'A',status:'running'},{id:'b',name:'B',status:'running'}],filter:'running',connected:true,listBusy:false};
const ctx={state,Set,document:{createElementNS:(ns,tag)=>new Element(tag)},$:()=>list,node:(tag,cls,text)=>Object.assign(new Element(tag),{className:cls,textContent:text}),relativeTime:()=>'',selectThread:()=>{},filtered:()=>state.threads.filter(t=>state.filter!=='running'||t.status==='running')};
const taskRows=()=>list.children.filter(row=>row.dataset.threadId);
ctx.syncBoardSize=()=>{};
vm.createContext(ctx);
vm.runInContext(source.slice(source.indexOf('function activityTime('),source.indexOf('function boardSets(')),ctx);
vm.runInContext(source.slice(source.indexOf('function shortStatus('),source.indexOf('async function api(')),ctx);
vm.runInContext(source.slice(source.indexOf('function projectIdentity('),source.indexOf('function renderList(')),ctx);
vm.runInContext(source.slice(source.indexOf('function renderList('),source.indexOf('async function refresh(')),ctx);
ctx.renderList();
assert.equal(taskRows().length,2);
assert.equal(list.children.filter(row=>row.className==='project-heading').length,1);
state.listBusy=true;
state.threads.reverse();
ctx.renderList();
assert.equal(taskRows()[0].dataset.threadId,'a','hover preserves ordering');
state.threads.find(t=>t.id==='a').status='completed';
ctx.renderList();
assert.equal(taskRows().length,1,'completed task leaves running filter while hovered');
assert.equal(taskRows()[0].dataset.threadId,'b');
state.filter='all';
ctx.renderList(true);
state.threads.find(t=>t.id==='b').status='interrupted';
ctx.renderList();
assert.equal(list.children.find(t=>t.dataset.threadId==='b').dataset.status,'read','non-running badge follows its read receipt');
for(const status of ['waiting_user','result_ready','completed','failed','interrupted','unknown']){
  assert.equal(ctx.shortStatus({status,unread:true}),'已完成');
  assert.equal(ctx.shortStatus({status,unread:false}),'已读');
}
assert.equal(ctx.shortStatus({status:'running',unread:false}),'进行中','reading an active task retains its running state');
assert.equal(ctx.shortStatus({status:'running',unread:true}),'进行中','current runtime takes precedence over an older unread result');
state.connected=false;
assert.equal(ctx.shortStatus({status:'running',unread:true}),'待同步','a lost connection preserves the last running lifecycle');
state.connected=true;
state.threads[0].activity_excerpt='PRIVATE_BODY_SHOULD_ONLY_APPEAR_EXPANDED';
ctx.renderList(true);
assert.ok(!JSON.stringify(list).includes('PRIVATE_BODY_SHOULD_ONLY_APPEAR_EXPANDED'),'compact rows omit body entirely');
state.threads[0].summary='修订住房报告中的五类角色诉求';
const originalName=state.threads[0].name;
ctx.renderList(true);
const summaryRow=taskRows().find(t=>t.dataset.threadId===state.threads[0].id);
assert.equal(summaryRow.children[1].children[0].children[0].textContent,originalName,'original Codex title remains visible and unchanged');
assert.equal(summaryRow.children[1].children[1].children[0].textContent,state.threads[0].summary,'second line displays existing Codex progress');
assert.equal(summaryRow.children[1].children.length,2,'progress keeps the compact two-line row');
assert.equal(summaryRow.children[1].children[1].children[0].title,'最近进展 · '+state.threads[0].summary);
assert.equal(ctx.rateText({ready:true,tokens_per_min:12000}),'12k /min');
state.connected=false;
assert.equal(ctx.rateText({ready:true,tokens_per_min:12000}),'—','offline rate is never shown as current');
assert.equal(ctx.fanPeriod(0),0);
assert.equal(ctx.fanPeriod(NaN),0);
assert.ok(ctx.fanPeriod(1000000)<ctx.fanPeriod(10000),'greater use spins faster');
assert.ok(ctx.fanPeriod(1e10)>=.55,'fan speed is visually bounded');
const fan=new Element('span'),sample={ready:true,tokens_per_min:12000};
ctx.renderTokenFan(fan,sample,true);
assert.equal(fan.dataset.spinning,'false','offline fan stops');
state.connected=true;ctx.renderTokenFan(fan,sample,true);
assert.equal(fan.dataset.spinning,'true');
ctx.renderTokenFan(fan,sample,false);
assert.equal(fan.dataset.spinning,'false','finished tasks stop even with recent usage');
ctx.renderTokenFan(fan,{ready:true,tokens_per_min:0},true);
assert.equal(fan.dataset.spinning,'false','zero usage stops without changing runtime');
ctx.renderTokenFan(fan,{ready:false,tokens_per_min:12000},true);
assert.equal(fan.dataset.spinning,'false','unknown usage stays still');
assert.equal(fan.children.length,1,'refresh reuses fan artwork');
assert.equal(fan.firstElementChild.tag,'svg','use a centered vector fan');
const [rim,rotor,hub]=fan.firstElementChild.children;
assert.equal(rim.tag,'circle');assert.equal(hub.tag,'circle');
assert.equal(rotor.attributes.class,'fan-rotor','only the blades rotate');
assert.deepEqual(rotor.children.map(b=>b.attributes.transform),['rotate(0 12 12)','rotate(120 12 12)','rotate(240 12 12)'],'three identical balanced blades');
assert.ok(!source.includes('🍌')&&!source.includes('renderBananaFan'),'superseded emoji implementation is removed');
const html=fs.readFileSync(require('node:path').join(__dirname,'../shell/index.html'),'utf8');
assert.ok(!html.includes('tokenChart')&&!source.includes('drawTokenBars'),'bar-chart presentation is removed');
assert.ok(!html.includes('suggestionSection')&&!source.includes('suggestion'),'recommendation markup, rendering and send path are removed');
assert.ok(!html.includes('id="messageInput"')&&!html.includes('id="detailView"'),'reading and replies live in Codex');
assert.ok(summaryRow.title.includes('点击在 Codex 中打开'),'rows announce their direct navigation');
assert.ok(!html.includes('编辑上面的建议'),'composer copy refers only to user input');
// Exercise sorting and rendering together: hover/focus must not freeze a
// completed unread result behind running rows when the membership is unchanged.
vm.runInContext(source.slice(source.indexOf('function boardSets('),source.indexOf('function renderList(')),ctx);
state.filter='board';state.listBusy=false;state.connected=true;
const now=Date.now()/1000;
state.threads=['a','b','c'].map((id,i)=>({id,name:id,status:'running',unread:false,updated_at:now-i}));
ctx.renderList(true);
state.listBusy=true;
Object.assign(state.threads[2],{status:'result_ready',unread:true,updated_at:now+1});
ctx.renderList();
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['c','a','b'],
  'new unread completion rises immediately even while hovered or focused');
assert.equal(state.queuedRender,false,'priority transitions are applied immediately');
state.filter='board';ctx.renderList(true);
Object.assign(state.threads[1],{status:'result_ready',unread:true,updated_at:now+2});
ctx.renderList();
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['b','c','a']);
state.threads[1].unread=false;ctx.renderList();
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['c','a'],
  'viewed results leave the Unread board while focused');
state.threads[2].status='running';ctx.renderList();
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['c','a'],
  'resuming preserves running membership on the Unread board');
state.listBusy=false;state.filter='board';
state.threads=[
  {id:'p1-new',name:'P1 new',status:'result_ready',unread:true,updated_at:now+4,cwd:'/work/project-one',project_label:'Project One'},
  {id:'p2',name:'P2',status:'result_ready',unread:true,updated_at:now+3,cwd:'/work/project-two',project_label:'Project Two'},
  {id:'p1-old',name:'P1 old',status:'running',unread:false,updated_at:now+2,cwd:'/work/project-one',project_label:'Project One'},
];
ctx.renderList(true);
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['p1-new','p1-old','p2'],'same-project conversations stay contiguous');
const projectOneRows=taskRows().filter(row=>row.dataset.threadId.startsWith('p1-'));
assert.equal(projectOneRows[0].dataset.projectTone,projectOneRows[1].dataset.projectTone,'same project receives one stable color');
assert.notEqual(projectOneRows[0].dataset.projectTone,taskRows().find(row=>row.dataset.threadId==='p2').dataset.projectTone,'sample projects receive distinct palette tones');
const headings=list.children.filter(row=>row.className==='project-heading');
assert.deepEqual(headings.map(row=>row.children[1].textContent),['Project One','Project Two']);
assert.equal(headings[0].dataset.projectTone,projectOneRows[0].dataset.projectTone,'project heading and its conversations share color');
assert.ok(!JSON.stringify(list).includes('/work/project-one'),'full local project path is not exposed in the DOM');
console.log('PASS: project grouping/colors, hover stability, live priority transitions, badges and navigation');

state.filter='board';state.connected=false;state.listBusy=false;
state.threads=[{id:'pending',name:'Pending',status:'unknown',last_observed_status:'running',sync_pending:true,unread:false,updated_at:now}];
ctx.renderList(true);
assert.equal(taskRows().length,1,'temporarily unconfirmed running card remains on the board');
assert.equal(taskRows()[0].dataset.status,'pending');
assert.equal(ctx.shortStatus(state.threads[0]),'待同步');
state.connected=true;Object.assign(state.threads[0],{status:'running',sync_pending:false});
ctx.renderList();assert.equal(taskRows()[0].dataset.status,'running','recovery updates the same visible card');
assert.equal(ctx.taskRunState({status:'running',runtime:{phase:'tool',pending_tools:1,observation_available:true},tokens:{ready:true,tokens_per_min:0}}).label,'工具执行');
assert.equal(ctx.taskRunState({status:'running',runtime:{phase:'starting',observation_available:true},tokens:{ready:true,tokens_per_min:0}}).label,'等待响应');
assert.equal(ctx.taskRunState({status:'running',tokens:{ready:true,tokens_per_min:0}}).label,'等待上报');
assert.equal(ctx.taskRunState({status:'running',runtime:{observation_available:false},tokens:{ready:true,tokens_per_min:0}}).label,'待同步');
console.log('PASS: pending cards persist and zero reported usage has a runtime explanation.');

state.connected=true;state.filter='frequent';state.listBusy=false;
const nav=count=>({source:'monkex_open',window_days:7,available:true,complete:true,open_count:count,
  weighted_score:count*3,last_opened_at:count?now:null,order:count?count:0,observed_at:now});
state.threads=[{id:'repeat',name:'Repeat task',status:'result_ready',unread:false,updated_at:now,summary:'Existing progress',
  navigation:nav(8),
  usage_frequency:{source:'codex_run',window_days:7,run_count:8,weighted_score:24,active_days:1,last_run_at:now,complete:true,observed_at:now,available:true}}];
ctx.renderList(true);
let frequencyRow=taskRows()[0];
assert.equal(frequencyRow.children[1].children.length,2,'frequency keeps two compact lines');
assert.equal(frequencyRow.children[1].children[1].children[0].textContent,'8次打开');
assert.ok(frequencyRow.title.includes('近7天从 Monkex 打开 8 次 · 加权分 24'));
state.threads[0].navigation.complete=false;ctx.renderList();
assert.equal(taskRows()[0].children[1].children[1].children[0].textContent,'至少8次打开');
assert.equal(list.children.filter(row=>row.className==='project-heading').length,0,'frequent has no project headings');
state.connected=false;ctx.renderList(true);
assert.equal(taskRows()[0].children[1].children[1].children[0].textContent,'至少8次打开','local open evidence survives network loss');
state.filter='recent';ctx.renderList(true);
assert.equal(taskRows()[0].children[1].children[1].children[0].textContent,'Existing progress','other tabs preserve the existing progress layout');
state.filter='frequent';state.threads=[{id:'unknown',name:'Unknown'}];ctx.renderList(true);
assert.equal(list.children[0].textContent,'近72小时打开或运行过的对话会显示在这里');
state.connected=true;state.threads=[{id:'once',name:'Once',usage_frequency:{source:'codex_run',window_days:7,run_count:1,weighted_score:3,active_days:1,last_run_at:now,complete:true,observed_at:now,available:true}}];ctx.renderList(true);
assert.equal(taskRows().length,1,'a single recent run is admitted');
state.listBusy=true;
state.threads[0].usage_frequency.last_run_at=now-72*3600;ctx.renderList();
assert.equal(list.children[0].textContent,'近72小时打开或运行过的对话会显示在这里');
state.threads=[{id:'protected',name:'Protected',status:'running',unread:false}];ctx.renderList();
assert.equal(taskRows()[0].children[1].children[1].children[0].textContent,'尚未打开','retained tasks have no invented click counts');
console.log('PASS: compact run labels, flat frequent list, offline evidence and honest empty states.');

// Runtime and receipt transitions preserve the click-led Frequent order.
const usage=count=>({source:'codex_run',window_days:7,run_count:count,weighted_score:count*3,
  active_days:1,last_run_at:now,complete:true,observed_at:now,available:true});
state.filter='frequent';state.connected=true;state.listBusy=false;
state.threads=[{id:'read-often',name:'Read often',status:'result_ready',unread:false,updated_at:now,usage_frequency:usage(30),navigation:nav(30)},
  {id:'run-less',name:'Run less',status:'running',unread:false,updated_at:now,usage_frequency:usage(2),navigation:nav(2)}];
ctx.renderList(true);
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['read-often','run-less'],
  'frequently opened read conversations retain their place above less-used running conversations');
state.listBusy=true;
state.threads[1].status='result_ready';ctx.renderList();
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['read-often','run-less'],
  'ending a viewed run preserves click order while focused');
state.threads[1].status='running';ctx.renderList();
assert.deepEqual(taskRows().map(row=>row.dataset.threadId),['read-often','run-less'],
  'resuming preserves click order while focused');
state.filter='recent';ctx.renderList(true);
assert.equal(list.children.filter(row=>row.className==='project-heading').length,0,'recent opens is flat');
assert.equal(taskRows()[0].children[1].children[1].children.at(-1).textContent,' 打开','recent ended rows use open time rather than runtime time');
console.log('PASS: click order survives start/end/read transitions; Recent opens is a flat history.');
