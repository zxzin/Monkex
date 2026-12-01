// Execute the production detail renderer with a minimal DOM and synthetic account data.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.join(__dirname,'..'),source=fs.readFileSync(path.join(root,'shell/app.js'),'utf8');
class Element{
  constructor(tag='div'){this.tagName=tag;this.children=[];this.dataset={};this.attributes={};this._text='';this.hidden=false;}
  set textContent(text){this._text=String(text);this.children=[];}
  get textContent(){return this._text+this.children.map(child=>child.textContent).join('');}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this._text='';this.children=[...nodes];}
  setAttribute(name,value){this.attributes[name]=String(value);}
  getAttribute(name){return this.attributes[name]??null;}
  removeAttribute(name){delete this.attributes[name];}
}
const elements=new Map(),$=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
const now=1792555200;
const initial=()=>({observed_at:now,refresh_pending:false,credit_balance:{available:true,balance:'12345.6789000000',unlimited:false},reset_cards:{available:true,available_count:3,expirations:[{count:1,expires_at:now+86400},{count:1,expires_at:null}],unlisted_count:1},windows:[{window_minutes:10080,remaining_percent:65,resets_at:now+3*86400},{window_minutes:300,remaining_percent:42,resets_at:now+3600}]});
const state={usageDetails:initial(),connected:true};let resizes=0;const resizeArgs=[];
const boardTab=new Element();boardTab.firstChild=new Element('#text');
const context={state,$,Date,Number,document:{documentElement:new Element('html'),getElementById:$,
  querySelector:()=>boardTab,querySelectorAll:()=>[],createElement:tag=>new Element(tag),createTextNode:text=>{const e=new Element('#text');e.textContent=text;return e;}},
  syncBoardSize:(...args)=>{resizes++;resizeArgs.push(args);}};
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('function node('),source.indexOf('function applyProvider(')),context);
vm.runInContext(source.slice(source.indexOf('function weeklyQuotaState('),source.indexOf('function renderQuotaFlow(')),context);
const render=()=>context.renderQuotaDetails(now);
context.setQuotaResetExpanded(false);
render();assert.equal($('creditBalanceValue').textContent,'12,345.68');assert.equal($('resetCardCount').textContent,'3');
assert.equal($('quotaResetWindows').hidden,true,'reset times begin collapsed');
assert.equal($('quotaResetToggle').getAttribute('aria-expanded'),'false');assert.match($('quotaResetToggle').title,/展开.*重置/);
const beforeExpand=resizes;context.setQuotaResetExpanded(true);
assert.equal($('quotaResetWindows').hidden,false);assert.equal($('quotaResetToggle').getAttribute('aria-expanded'),'true');
assert.match($('quotaResetToggle').title,/收起.*重置/);assert.ok(resizes>beforeExpand,'expanded reset times recalculate the native board height');
assert.deepEqual(resizeArgs.at(-1),[false,false],'disclosure resizing preserves native focus');
render();assert.equal($('quotaResetWindows').hidden,false,'quota refresh preserves disclosure state');
context.setQuotaResetExpanded(false);render();assert.equal($('quotaResetWindows').hidden,true,'rendering preserves the collapsed state');
assert.equal($('quotaDetails').dataset.state,'current');assert.equal($('quotaDetailsStatus').hidden,true);
assert.equal($('quotaResetWindows').children.length,2);assert.match($('quotaResetWindows').textContent,/周额度重置/);assert.match($('quotaResetWindows').textContent,/5 小时额度重置/);
assert.equal($('quotaResetWindows').children[0].children[1].children[0].getAttribute('datetime'),new Date((now+3*86400)*1000).toISOString());
assert.equal($('resetCardExpirations').children.length,3);assert.match($('resetCardExpirations').textContent,/无到期时间/);assert.match($('resetCardExpirations').textContent,/有效期待同步/);
assert.equal($('resetCardNextExpiry').textContent,'到期 '+context.quotaLocalTime(now+86400),'inline expiry uses a compact prefix and date');
assert.equal($('resetCardNextExpiry').title,'最近到期 '+context.quotaLocalTime(now+86400,true),'full expiry timestamp remains available in the tooltip');
state.usageDetails.credit_balance.balance='0';state.usageDetails.reset_cards={available:true,available_count:0,expirations:[],unlisted_count:0};render();
assert.equal($('creditBalanceValue').textContent,'0');assert.equal($('resetCardCount').textContent,'0');assert.match($('resetCardNextExpiry').textContent,/暂无可用/);
state.usageDetails.credit_balance={available:true,balance:null,unlimited:true};render();assert.equal($('creditBalanceValue').textContent,'不限额');
state.usageDetails=initial();state.usageDetails.credit_balance.available=false;state.usageDetails.reset_cards.available=false;render();
assert.equal($('creditBalanceValue').textContent,'—');assert.equal($('resetCardCount').textContent,'—');
assert.equal($('resetCardNextExpiry').textContent,'待同步','unknown card counts retain an explicit sync hint');
for(const value of [null,undefined,'',true,12,-1,'-1','Infinity','NaN','1e3','<script>1</script>'])assert.equal(context.formatQuotaBalance(value),null,`reject invalid balance ${value}`);
assert.equal(context.formatQuotaBalance('0.005'),'0.01');assert.equal(context.formatQuotaBalance('1000000'),'1,000,000');
for(const observed of [now-91,now+31,NaN,Infinity,'1792555200',null]){
  state.usageDetails={...initial(),observed_at:observed};render();
  assert.equal($('creditBalanceValue').textContent,'—');assert.equal($('resetCardCount').textContent,'—');assert.equal($('quotaDetails').dataset.state,'unknown');
  assert.equal($('quotaResetWindows').children.length,1);assert.match($('quotaResetWindows').textContent,/待同步/);
}
for(const observed of [now-90,now+30])assert.equal(context.quotaDetailsState({...initial(),observed_at:observed},now).fresh,true);
state.usageDetails=initial();state.usageDetails.refresh_pending=true;render();
assert.equal($('creditBalanceValue').textContent,'12,345.68');assert.equal($('quotaDetailsStatus').hidden,false);assert.equal($('quotaDetails').dataset.state,'pending');assert.match($('quotaDetailsStatus').textContent,/正在重试同步/);
state.usageDetails=initial();state.usageDetails.windows.push({window_minutes:60,resets_at:now+3600});render();assert.equal($('quotaResetWindows').children.length,2,'only known core windows shown');
state.usageDetails.reset_cards={available:true,available_count:5,expirations:[{count:2,expires_at:now+86400}],unlisted_count:3};render();
assert.equal($('resetCardCount').textContent,'5');assert.equal($('resetCardExpirations').children.length,2);assert.match($('resetCardExpirations').children[1].textContent,/×3有效期待同步/,'capped detail list does not replace total card count');
state.usageDetails.reset_cards={available:true,available_count:1,expirations:[{count:1,expires_at:null}],unlisted_count:0};render();assert.equal($('resetCardNextExpiry').textContent,'无到期时间');
state.usageDetails=null;render();assert.equal($('creditBalanceValue').textContent,'—');assert.equal($('resetCardCount').textContent,'—');
assert.equal(context.quotaCountdown(now,now),'等待重置同步');assert.equal(context.quotaCountdown(now+1,now),'1 分钟后');assert.equal(context.quotaCountdown(now+3600,now),'1 小时后');assert.equal(context.quotaCountdown(now+86400,now),'1 天 0 小时后');
assert.ok(resizes>0,'detail rendering recalculates board height');
const html=fs.readFileSync(path.join(root,'shell/index.html'),'utf8');
assert.match(html,/<details id="resetCardDetails"/);assert.match(html,/<summary(?:\s[^>]*)?>/);assert.match(html,/id="resetCardExpirations"/);
const weeklyHtml=html.slice(html.indexOf('id="weeklyQuota"'),html.indexOf('id="pinButton"'));
const toggleHtml=weeklyHtml.match(/<button\b[^>]*id="quotaResetToggle"[^>]*>[\s\S]*?<\/button>/)?.[0];
assert.ok(toggleHtml,'weekly remaining amount has its own native disclosure button');
assert.match(toggleHtml,/aria-expanded="false"/);assert.match(toggleHtml,/aria-controls="quotaResetWindows"/);assert.match(toggleHtml,/id="weeklyRemaining"/);
assert.ok(!toggleHtml.includes('quotaCoinButton'),'coin refresh is a sibling button, preserving independent action targets');
assert.match(weeklyHtml.slice(weeklyHtml.indexOf(toggleHtml)+toggleHtml.length),/id="quotaCoinButton"/);
assert.match(html,/<div\b[^>]*id="quotaResetWindows"[^>]*\bhidden(?:\s|>)/,'reset time rows stay hidden before JavaScript starts');
assert.ok(html.indexOf('id="quotaResetWindows"')<html.indexOf('id="resetCardDetails"'),'reset rows belong above the balance and card disclosure');
const detailsStart=html.indexOf('<details id="resetCardDetails"');
const detailsHtml=html.slice(detailsStart,html.indexOf('</details>',detailsStart));
const expiryPosition=detailsHtml.indexOf('id="resetCardNextExpiry"'),overviewPosition=detailsHtml.indexOf('class="reset-card-overview"'),headingPosition=detailsHtml.indexOf('class="reset-card-heading"');
assert.ok(overviewPosition<expiryPosition&&expiryPosition<headingPosition&&headingPosition<detailsHtml.indexOf('</summary>'),'nearest expiry precedes the reset count in the compact summary');
assert.equal((detailsHtml.match(/id="resetCardNextExpiry"/g)||[]).length,1,'summary owns one expiry hint without duplicate expanded content');
const toggleBinding=source.split('\n').find(line=>line.includes('$("quotaResetToggle").onclick'));
assert.ok(toggleBinding&&toggleBinding.includes('setQuotaResetExpanded'),'disclosure button uses the canonical state setter');
assert.ok(!toggleBinding.includes('refresh'),'opening reset times performs no refresh request');
vm.runInContext(toggleBinding,context);
context.setQuotaResetExpanded(false);$('quotaResetToggle').onclick();assert.equal($('quotaResetWindows').hidden,false,'first click expands reset times');
$('quotaResetToggle').onclick();assert.equal($('quotaResetWindows').hidden,true,'second click collapses reset times');

const iso=timestamp=>new Date(timestamp*1000).toISOString();
const agSlots=[
  ['gemini','5h','agGemini5h','agGeminiReset'],
  ['gemini','weekly','agGeminiWeekly','agGeminiWeeklyReset'],
  ['claude-gpt','5h','agClaudeGpt5h','agClaudeGptReset'],
  ['claude-gpt','weekly','agClaudeGptWeekly','agClaudeGptWeeklyReset']
];
const resetIds=['codexWeeklyReset',...agSlots.map(([, , ,reset])=>reset)];
for(const id of resetIds){
  assert.match(html,new RegExp(`id="${id}"[^>]*>—</span>`),'the summary includes an honest reset placeholder before the first poll');
  $(id).tagName='span';
  $(id).textContent='—';
  $(id).setAttribute('aria-label','重置待同步');
  $(id).replaceWith=function applyReset(next){next.replaceWith=applyReset;elements.set(id,next);};
}
for(const [, ,amount] of agSlots)assert.match(html,new RegExp(`id="${amount}"[^>]*>—</strong>`),'each AG summary amount starts unknown');
const amountKeys=['codexQuotaValue',...agSlots.map(([, ,id])=>id)];
for(const key of amountKeys){
  assert.equal((html.match(new RegExp('id="'+key+'"','g'))||[]).length,1,key+' has a single canonical data target across views');
  assert.match(html,new RegExp('<progress[^>]*id="'+key+'Meter"[^>]*>'),'the dual view includes its dedicated '+key+' meter');
}
assert.doesNotMatch(html,/id="(?:codexResetToggle|agResetDetails|agResetRows)"/,'source details have one disclosure');
const weekly={available:true,observed_at:now,remaining_percent:0,window_minutes:10080,resets_at:now+10000};
const ag={state:'fresh',observed_at:iso(now),groups:[
  {label:'Claude and GPT',windows:[{label:'5h',remaining_percent:39,resets_at:iso(now+5400)},{label:'weekly',remaining_percent:71.25,resets_at:iso(now+4*86400)}]},
  {label:'Gemini models',windows:[{label:'weekly',remaining_percent:62,resets_at:iso(now+3*86400)},{label:'5h',remaining_percent:0,resets_at:iso(now+7200)}]}
]};
Object.assign(state,{connected:true,antigravity:{quota:ag,state:'available'},weeklyUsage:weekly,usageDetails:initial(),sourceScope:'all',sourceExpanded:null});
const show=()=>context.renderSourcePanel(now);
const readResets=()=>resetIds.map(id=>$(id).getAttribute('datetime'));
const readAmounts=()=>agSlots.map(([, ,id])=>[$(id).textContent,$(id).dataset.state]);
const agCell=(group,period)=>$('agQuotaRows').children.find(row=>row.dataset.group===group).children.find(cell=>cell.dataset.window===period);
const assertAgDetailsMatchSummary=()=>{
  for(const [group,period,amountId,resetId] of agSlots){
    const [amount,reset]=agCell(group,period).children;
    assert.deepEqual([amount.className,reset.className],['ag-model-value','ag-model-reset']);
    assert.equal(amount.textContent,$(amountId).textContent,`${group} ${period} amount matches its detail`);
    assert.equal(amount.dataset.state,$(amountId).dataset.state,`${group} ${period} state matches its detail`);
    assert.equal(reset.textContent,$(resetId).textContent,`${group} ${period} uses the same local clock in both surfaces`);
    assert.equal(reset.getAttribute('datetime'),$(resetId).getAttribute('datetime'));
    assert.equal(reset.getAttribute('aria-label'),$(resetId).getAttribute('aria-label'));
  }
};
show();
const freshResets=[iso(now+10000),iso(now+7200),iso(now+3*86400),iso(now+5400),iso(now+4*86400)];
assert.deepEqual(readResets(),freshResets,'closed sources expose each matching model and period reset');
assert.equal($('codexWeeklyReset').getAttribute('aria-label'),'重置 '+context.quotaLocalTime(now+10000,true));
const amounts=['0%','62%','39%','71.25%'];
assert.deepEqual(readAmounts(),amounts.map(amount=>[amount,'fresh']),'each group and period reports its own amount, including measured zero');
assert.deepEqual(amountKeys.map(id=>$(id+'Meter').getAttribute('value')),['0','0','62','39','71.25'],'meters preserve the actual zero and fractional data values');
const agSummaryLabel=()=>$('agSummary').getAttribute('aria-label');
const spokenReset=id=>$(id).getAttribute('aria-label');
assert.equal(agSummaryLabel(),`Antigravity · Gemini: 5 小时 0%, ${spokenReset('agGeminiReset')}; 本周 62%, ${spokenReset('agGeminiWeeklyReset')} · Claude/GPT: 5 小时 39%, ${spokenReset('agClaudeGptReset')}; 本周 71.25%, ${spokenReset('agClaudeGptWeeklyReset')} · 展开详情`);
assert.ok($('quotaDetails').hidden&&$('agDetails').hidden,'summary readings and reset clocks require no detail interaction');
state.sourceScope='codex';render();show();
assert.ok($('codexSummary').hidden&&$('agSummary').hidden&&!$('quotaDetails').hidden,'standalone keeps the account row visible without either source card');
context.setQuotaResetExpanded(true);
assert.equal($('quotaResetWindows').hidden,false);
state.usageDetails={...initial(),windows:[]};render();show();
assert.equal($('quotaResetWindows').children.length,1,'an independently confirmed weekly clock does not invent a 5h window');
assert.equal($('quotaResetWindows').children[0].children[1].children[0]?.getAttribute('datetime'),iso(now+10000),'standalone can read the weekly reset directly from the valid weekly quota');
state.usageDetails=initial();context.setQuotaResetExpanded(false);
state.sourceScope='antigravity';show();assert.ok($('codexSummary').hidden&&!$('agSummary').hidden);assert.deepEqual(readResets(),freshResets);
state.sourceScope='all';state.sourceExpanded='codex';show();
assert.ok(!$('quotaDetails').hidden&&!$('quotaResetWindows').hidden,'Codex details open onto both reset rows');
const codexTimes=()=>$('quotaResetWindows').children.map(row=>row.children[1].children[0].getAttribute('datetime'));
assert.deepEqual(codexTimes(),[iso(now+10000),iso(now+3600)]);
state.sourceExpanded='antigravity';show();
assert.ok(!$('agDetails').hidden&&$('quotaDetails').hidden,'the AG details directly replace the Codex details');
assertAgDetailsMatchSummary();

state.antigravity.quota={...ag,state:'stale'};show();
const unknown=['—','unknown'],pendingResets=[iso(now+10000),null,null,null,null];
assert.deepEqual(readResets(),pendingResets,'stale observations preserve amounts and clear current reset clocks');
assert.deepEqual(readAmounts(),amounts.map(amount=>[amount,'stale']));
assert.equal($('agQuotaFreshness').hidden,false);assert.match(agSummaryLabel(),/上次同步额度/);
assertAgDetailsMatchSummary();
const weeklyOnly={...ag,groups:[{label:'Claude/GPT',windows:[{label:'weekly',remaining_percent:0,resets_at:iso(now+2*86400)}]}]};
state.antigravity.quota=weeklyOnly;show();
assert.deepEqual(readResets(),[iso(now+10000),null,null,null,iso(now+2*86400)]);
assert.deepEqual(readAmounts(),[unknown,unknown,unknown,['0%','fresh']],'weekly-only data stays in its model and period');
assert.match(agSummaryLabel(),/Claude\/GPT: 5 小时 额度待同步, 重置待同步; 本周 0%, 重置 /);
assertAgDetailsMatchSummary();
state.antigravity.quota={...weeklyOnly,state:'stale'};show();
assert.equal($('agQuotaFreshness').hidden,false,'a weekly-only stale zero still displays the stale indicator');
assert.deepEqual(readAmounts(),[unknown,unknown,unknown,['0%','stale']]);
assert.deepEqual(readResets(),pendingResets);
assertAgDetailsMatchSummary();
state.antigravity.quota={...ag,groups:[{label:'Gemini',windows:[{label:'5h',remaining_percent:null,resets_at:iso(now+7200)},{label:'weekly',resets_at:iso(now+86400)}]},{label:'Claude/GPT',windows:[{label:'5h',remaining_percent:32}]}]};show();
assert.deepEqual(readAmounts(),[unknown,unknown,['32%','fresh'],unknown]);
assert.deepEqual(readResets(),[iso(now+10000),iso(now+7200),iso(now+86400),null,null],'a confirmed clock renders independently of its amount; an absent week stays unknown');
assertAgDetailsMatchSummary();
const withAgResets=getReset=>({...ag,groups:ag.groups.map(group=>({...group,windows:group.windows.map(window=>({...window,resets_at:getReset(group,window)}))}))});
const geminiWeekAtReset=withAgResets((group,window)=>group.label==='Gemini models'&&window.label==='weekly'?iso(now):window.resets_at);
state.antigravity.quota=geminiWeekAtReset;show();
assert.deepEqual(readResets(),[freshResets[0],freshResets[1],null,freshResets[3],freshResets[4]]);
assert.deepEqual(readAmounts(),[['0%','fresh'],unknown,['39%','fresh'],['71.25%','fresh']],'the reset boundary invalidates only its own window in a fresh snapshot');
assertAgDetailsMatchSummary();
state.antigravity.quota={...geminiWeekAtReset,state:'stale'};show();
assert.deepEqual(readAmounts(),[['0%','stale'],unknown,['39%','stale'],['71.25%','stale']],'stale snapshots still discard elapsed windows');
assert.deepEqual(readResets(),pendingResets);
assertAgDetailsMatchSummary();
const allWindowsElapsed=withAgResets((group,window)=>window.label==='weekly'?iso(now-1):now);
state.antigravity.quota=allWindowsElapsed;show();
assert.deepEqual(readAmounts(),[unknown,unknown,unknown,unknown],'a fresh snapshot with only elapsed windows has no remaining readings');
assert.deepEqual(readResets(),pendingResets);
assert.equal(context.agQuotaModel(allWindowsElapsed,now).state,'unavailable');
assert.equal(context.agQuotaModel(allWindowsElapsed,now).tightest,null);
assertAgDetailsMatchSummary();
state.antigravity.quota=withAgResets((group,window)=>window.label==='weekly'?'9999':undefined);show();
assert.deepEqual(readAmounts(),amounts.map(amount=>[amount,'fresh']),'a fresh amount stays visible with an unspecified source and absent or invalid reset clocks');
assert.deepEqual(readResets(),pendingResets);
assertAgDetailsMatchSummary();
state.antigravity.quota={...ag,state:'unavailable',groups:[]};show();
assert.deepEqual(readAmounts(),[unknown,unknown,unknown,unknown]);
assert.deepEqual(readResets(),pendingResets);
assert.equal($('agQuotaFreshness').hidden,true);assert.doesNotMatch(agSummaryLabel(),/上次同步额度/);
assertAgDetailsMatchSummary();

state.sourceExpanded='codex';state.weeklyUsage={...weekly,resets_at:null};show();
assert.equal($('codexWeeklyReset').getAttribute('datetime'),iso(now+3*86400),'details may supply the matching current 10080-minute window');
assert.deepEqual(codexTimes(),[iso(now+3*86400),iso(now+3600)]);
assert.equal($('quotaResetWindows').children[0].children[1].children[0].textContent,$('codexWeeklyReset').textContent,'Codex uses the same local clock in both surfaces');
state.weeklyUsage={...weekly,remaining_percent:null};show();
assert.equal($('codexQuotaValue').textContent,'—');assert.equal($('codexWeeklyReset').getAttribute('datetime'),iso(now+10000),'a confirmed Codex clock renders even when the percentage is unavailable');
state.weeklyUsage={...weekly,resets_at:null};
state.usageDetails={...initial(),windows:[...initial().windows,{window_minutes:10080,remaining_percent:65,resets_at:now+123}]};show();
assert.equal($('codexWeeklyReset').textContent,'—','conflicting weekly windows do not supply a fallback');
for(const details of [{...initial(),observed_at:now-91},{...initial(),refresh_pending:true},{...initial(),windows:initial().windows.filter(w=>w.window_minutes===300)}]){
  state.usageDetails=details;show();assert.equal($('codexWeeklyReset').textContent,'—','stale and mismatched details do not supply a weekly reset');
}
state.usageDetails=initial();state.weeklyUsage={...weekly,resets_at:now};show();
assert.equal($('codexWeeklyReset').textContent,'—','an elapsed confirmed weekly reset remains unknown until a new observation');
state.weeklyUsage={...weekly,refresh_pending:true};show();assert.equal($('codexWeeklyReset').textContent,'—');
state.weeklyUsage=weekly;state.connected=false;show();assert.deepEqual(codexTimes(),[null,null]);
const localNoon=new Date(2026,10,27,12).getTime()/1000;
assert.equal(context.localQuotaClock(localNoon+3600,localNoon),'13:00');
assert.equal(context.localQuotaClock(localNoon+86400,localNoon),'11/28 12:00');
assert.ok(!/consume_usage_reset|redeem|purchase/.test(source),'display-only additions cannot spend reset cards or purchase credits');
console.log('PASS: model/period quota previews, matching detail clocks, valid reset windows, legacy disclosure, card expiry, and focus-safe balance rendering.');
