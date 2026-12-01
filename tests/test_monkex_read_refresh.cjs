// Exercise the real navigation and polling code with delayed, isolated responses.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const TaskNavigation=require('../shell/task-navigation.js');
const source=fs.readFileSync(process.env.MONKEX_APP_JS||path.join(__dirname,'../shell/app.js'),'utf8');
async function run(){
  let resolvePoll;
  const oldPoll=new Promise(resolve=>{resolvePoll=resolve;});
  const state={threads:[{id:'a',status:'result_ready',unread:true,pending_result_version:'v1'}],
    connected:true,refreshing:false,viewRevision:0};
  const labels=new Map();
  const ctx={state,Date,console,$:id=>{if(!labels.has(id))labels.set(id,{});return labels.get(id);},
    renderList(){},updateCounts(){},banner(){},relativeTime(){},applyProvider(){},
    api:async url=>url==='/api/threads'?oldPoll:{ok:true}};
  vm.createContext(ctx);
  vm.runInContext(source.slice(source.indexOf('async function refresh('),source.indexOf('function boardHeight(')),ctx);
  const onRead=vm.runInContext(source.match(/onRead:(\(\)=>\{[^\n]+\})/)[1],ctx);
  const nav=new TaskNavigation({getCard:id=>state.threads.find(card=>card.id===id),
    isConnected:()=>state.connected,api:ctx.api,onRead});
  const polling=ctx.refresh();
  await nav.navigate('a');
  assert.equal(state.threads[0].unread,false);
  resolvePoll({threads:[{id:'a',status:'result_ready',unread:true,pending_result_version:'v1'}],
    health:{app_server:'online'},observed_at:1});
  await polling;
  assert.equal(state.threads[0].unread,false,'a pre-click response preserves the newer saved view');
  assert.equal(state.refreshing,false);
  ctx.api=async()=>({threads:[{id:'a',status:'result_ready',unread:true,pending_result_version:'v2'}],
    health:{app_server:'online'},observed_at:2});
  await ctx.refresh();
  assert.equal(state.threads[0].unread,true,'a later valid snapshot can report new unread results');
  assert.equal(state.threads[0].pending_result_version,'v2');
  // A successful open of an already-read conversation also supersedes old polls.
  state.threads[0].unread=false;
  let resolveOldOpenPoll;
  const oldOpenPoll=new Promise(resolve=>{resolveOldOpenPoll=resolve;});
  const now=Date.now()/1000;
  const navigation={source:'monkex_open',available:true,window_days:7,open_count:1,weighted_score:3,
    last_opened_at:now,order:1,complete:true,observed_at:now};
  ctx.api=async url=>url==='/api/threads'?oldOpenPoll:{ok:true,navigation};
  vm.runInContext(source.slice(source.indexOf('function navigationUsage('),source.indexOf('function frequencyPriority(')),ctx);
  vm.runInContext(source.slice(source.indexOf('function recordOpened('),source.indexOf('async function selectThread(')),ctx);
  const openNav=new TaskNavigation({getCard:id=>state.threads.find(card=>card.id===id),
    isConnected:()=>state.connected,api:ctx.api,onOpened:ctx.recordOpened});
  const oldRefresh=ctx.refresh();await openNav.navigate('a');
  resolveOldOpenPoll({threads:[{id:'a',unread:false,navigation:{...navigation,open_count:0,last_opened_at:null,order:0}}],
    health:{app_server:'online'}});
  await oldRefresh;
  assert.equal(state.threads[0].navigation.open_count,1,'a delayed poll preserves the latest successful open metadata');
  // A native Codex view arrives through the ordinary feed, without a Monkex click.
  vm.runInContext(source.slice(source.indexOf('function activityTime('),source.indexOf('function filtered(')),ctx);
  vm.runInContext(source.slice(source.indexOf('function inputRequestState('),source.indexOf('function formatRate(')),ctx);
  const nativeFrame=async(unread,version)=>{
    ctx.api=async url=>{
      assert.equal(url,'/api/threads');
      return {threads:[{id:'a',status:'result_ready',updated_at:now,unread,navigation,
        result_version:version,pending_result_version:unread?version:null}],health:{app_server:'online'}};
    };
    await ctx.refresh();
    assert.equal(state.connected,true);
    return ctx.boardSets(now);
  };
  assert.equal((await nativeFrame(true,'v2')).board.length,1);
  const afterNativeView=await nativeFrame(false,'v2');
  assert.equal(afterNativeView.board.length,0,'native view removes the finished result from Unread');
  assert.equal(ctx.displayStatus(state.threads[0]),'read');
  assert.equal(afterNativeView.frequent[0].id,'a');
  assert.equal(afterNativeView.recent[0].navigation.open_count,1,'native view keeps Monkex open history unchanged');
  assert.equal((await nativeFrame(true,'v3')).board.length,1,'a later native result returns to Unread');
  console.log('PASS: native reads refresh the board and preserve open history; new results and saved views remain live');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
