// Render the production shell and its ordinary poll updates with synthetic task data.
const {chromium}=require('playwright');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),shell=path.resolve(process.env.MONKEX_WEB_ROOT||path.join(root,'shell'));
const out=path.resolve(process.env.MONKEX_QA_OUT||path.join(root,'build/qa-monkex-subagent-badge'));
const origin='http://monkex.test',chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const wrapper='.task-subagents',group='.task-subagent-count';
const state=(running,stopped,stopped_recent,unknown=0)=>({running,stopped,stopped_recent,unknown});
async function selectScope(page,name){await page.locator('#sourcePickerToggle').click();await page.locator(`#sourceSwitch [data-scope=${name}]`).click();}
function colorChannels(value){
  const match=value.match(/^rgba?\((\d+), (\d+), (\d+)/);
  assert.ok(match,`expected RGB color, received ${value}`);
  return match.slice(1,4).map(Number);
}
async function visibleGroup(row,name){
  const mark=row.locator(`${group}[data-state="${name}"]`);
  await mark.waitFor();
  return mark;
}
async function checkCount(row,name,count){
  const mark=await visibleGroup(row,name);
  assert.equal((await mark.innerText()).trim(),String(count),`${name} has an independently visible number`);
  const [r,g,b]=colorChannels(await mark.evaluate(e=>getComputedStyle(e).color));
  if(name==='running')assert.ok(g-r>=20&&g-b>=12,'running uses a green ink');
  if(name==='stopped')assert.ok(Math.max(r,g,b)-Math.min(r,g,b)<=19,'stopped uses a gray ink');
  return mark;
}
async function geometry(row){
  return row.evaluate((e,{wrapper,group})=>{
    const measure=element=>{
      if(!element)return null;
      const r=element.getBoundingClientRect(), s=getComputedStyle(element);
      return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom,
        scrollWidth:element.scrollWidth,clientWidth:element.clientWidth,display:s.display,
        textOverflow:s.textOverflow,text:element.innerText};
    };
    return {row:measure(e),heading:measure(e.querySelector('.task-title-line')),
      name:measure(e.querySelector('.task-title-line > strong')),badges:measure(e.querySelector(wrapper)),
      status:measure(e.querySelector('.row-status,.input-bubble')),meta:measure(e.querySelector('.task-meta')),
      individuals:Array.from(e.querySelectorAll(group),measure)};
  },{wrapper,group});
}
function verifyFit(g,long=false){
  assert.ok(g.name.w>=(long?54:24),`task title remains usable: ${JSON.stringify(g)}`);
  assert.ok(g.badges.x>=g.name.right-.5&&g.badges.x-g.name.right<=9,'small monkey immediately follows the title');
  assert.ok(g.badges.right<=g.status.x+.5&&g.status.right<=g.row.right+.5,'badge fits before right-side status');
  assert.ok(g.badges.y>=g.heading.y-.5&&g.badges.bottom<=g.heading.bottom+.5,'badges fit on the title baseline');
  assert.ok(g.meta.y>=g.heading.bottom,'second line remains independent of the badge');
  if(long){
    assert.equal(g.name.textOverflow,'ellipsis');
    assert.ok(g.name.scrollWidth>g.name.clientWidth,'the long title actually exercises ellipsis');
  }else assert.ok(g.name.scrollWidth<=g.name.clientWidth,'short title is fully visible');
}
function unchanged(a,b,label){
  for(const key of ['row','status','meta']){
    for(const prop of ['x','y','w','h'])assert.ok(Math.abs(a[key][prop]-b[key][prop])<=.5,`${label}: ${key}.${prop} stays fixed`);
    if(key!=='row')assert.equal(a[key].text,b[key].text,`${label}: ${key} text unchanged`);
  }
}

(async()=>{
  fs.mkdirSync(out,{recursive:true});
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:fs.existsSync(chrome)?{executablePath:chrome}:{})});
  const results=[];
  try{
    for(const lang of ['zh','en'])for(const width of [300,344])for(const dpr of [1,2]){
      const ctx=await browser.newContext({viewport:{width,height:600},deviceScaleFactor:dpr,
        timezoneId:'Asia/Shanghai',locale:lang==='zh'?'zh-CN':'en-US',reducedMotion:'reduce',serviceWorkers:'block'});
      const page=await ctx.newPage(),errors=[],posts=[];
      page.on('pageerror',error=>errors.push(error.message));
      const stamp='2026-11-30T05:54:00Z',now=Date.parse(stamp)/1000,pick=(zh,en)=>lang==='zh'?zh:en;
      await page.clock.install({time:new Date(stamp)});
      const label=pick('示例项目','Sample project');
      const task=(id,name,status,offset,extra={})=>({id,name,status,provider:'codex',unread:status==='result_ready',
        updated_at:now-offset,summary:pick('示例进展 · 查看任务详情','Sample progress · Open the task for details'),
        project_label:label,project_key:'fixture',cwd:'/synthetic/monkex',
        navigation:{source:'monkex_open',observed_at:now,window_days:7,available:true,complete:true,open_count:1,
          weighted_score:3,last_opened_at:now-offset-1,order:10-offset},...extra});
      const feed={observed_at:now,health:{app_server:'online',usage:{weekly:{available:true,
        observed_at:now,remaining_percent:72,resets_at:now+86400}}},antigravity:{state:'available',
        quota:{state:'fresh',source:'agy_cli',observed_at:stamp,groups:[]}},threads:[
        task('mix',pick('检查首页布局和导航在小尺寸屏幕上是否完整保留','Check the homepage layout and verify navigation stays visible on small screens'),'result_ready',0),
        task('stop',pick('设计同步','Design sync'),'result_ready',1),
        task('run',pick('检查动效','Motion check'),'running',2),
        task('ag',pick('反重力任务','Antigravity task'),'running',3,{provider:'antigravity',can_open:true}),
        task('none',pick('没有子任务','No children'),'running',4),
        task('unknown',pick('状态稍后同步','Status pending'),'running',5),
        task('invalid',pick('数据不完整','Bad sample'),'running',6),
        task('old',pick('昨天的记录','Previous results'),'result_ready',7),
        task('missing-window',pick('结束时间待同步','Stop time pending'),'running',8),
        task('read',pick('读过的清单','Opened checklist'),'result_ready',9,{unread:false}),
      ]};
      const data=id=>feed.threads.find(t=>t.id===id);
      await page.route('**/*',route=>{
        const url=new URL(route.request().url()),p=url.pathname;
        if(url.origin!==origin)return route.abort();
        if(p.startsWith('/api/')){
          if(route.request().method()==='POST')posts.push(p);
          if(p==='/api/events')return route.fulfill({contentType:'text/event-stream',body:'event: ready\ndata: {}\n\n'});
          if(p.includes('/diagnostics'))return route.fulfill({json:{observed_at:now,data_state:'current',
            score:{value:94,grade:'good'},activity:{state:'active'}}});
          return route.fulfill({json:feed});
        }
        const file=path.resolve(shell,p.replace(/^\/shell\//,''));
        if(!p.startsWith('/shell/')||!file.startsWith(shell+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())
          return route.fulfill({status:404,body:'Missing fixture'});
        return route.fulfill({path:file});
      });
      try{
        await page.goto(`${origin}/shell/${lang==='en'?'en/':''}index.html?pet=1&expanded=1&lang=${lang}`);
        const row=id=>page.locator(`[data-thread-id="${id}"]`);
        await row('ag').waitFor();
        const baseline=Object.fromEntries(await Promise.all(['mix','stop','run','ag','none','unknown','invalid','old','missing-window']
          .map(async id=>[id,await geometry(row(id))])));
        assert.deepEqual(await page.locator(wrapper).count(),0,'older backend without agent data still works');
        for(const [id,badges] of Object.entries({mix:state(2,42,3),stop:state(0,12,2),run:state(1,6,0),ag:state(4,20,2),
            none:state(0,0,0),unknown:state(0,0,0,2),invalid:{running:-1,stopped:'6',stopped_recent:1,unknown:null},
            old:state(0,30,0),'missing-window':{running:0,stopped:5,unknown:0},read:state(0,8,1)}))data(id).subagents=badges;
        await page.evaluate(()=>refresh());
        const green=await checkCount(row('mix'),'running',2);
        const gray=await checkCount(row('mix'),'stopped',3);
        for(const mark of [green,gray]){
          const {svg,size,ink,fg}=await mark.evaluate(e=>{
            const icon=getComputedStyle(e,'::before');
            return {svg:icon.maskImage,size:[parseFloat(icon.width),parseFloat(icon.height)],
              ink:icon.backgroundColor,fg:getComputedStyle(e).color};
          });
          assert.match(svg,/image\/svg\+xml.*stroke/s,'the monkey is vector linework');
          assert.ok(size.every(n=>n>=10&&n<=16),'the icon fits within a compact title');
          assert.equal(ink,fg,'the outline and its count use the same status color');
        }
        const copy=(await row('mix').getAttribute('title'))+' '+(await row('mix').locator(wrapper).getAttribute('aria-label'));
        assert.match(copy,lang==='zh'?/运行|工作|在跑/:/running|working/i,'accessible description identifies the green state');
        assert.match(copy,lang==='zh'?/停止|结束|停工/:/stopped|finished/i,'accessible description identifies the gray state');
        assert.ok((await row('mix').getAttribute('title')).includes(pick('子 Agent 历史总数：44','Total subagents recorded: 44')),
          'title tooltip exposes the rolling and lifetime totals separately');
        assert.ok((await row('mix').getAttribute('title')).includes(pick('近 24 小时停止：3','Stopped in the past 24 hours: 3')));
        await checkCount(row('run'),'running',1);await checkCount(row('stop'),'stopped',2);
        for(const id of ['ag','none','invalid'])assert.equal(await row(id).locator(wrapper).count(),0,`${id} has no misleading badge`);
        assert.equal(await row('old').locator(wrapper).count(),0,'old-only history leaves the title clean');
        await row('old').hover();
        const oldTooltip=await row('old').getAttribute('title');
        assert.ok(oldTooltip.includes(pick('子 Agent 历史总数：30','Total subagents recorded: 30')),
          'old-only history remains available through the card tooltip');
        assert.ok(oldTooltip.includes(pick('近 24 小时停止：0','Stopped in the past 24 hours: 0')));
        assert.equal(await row('missing-window').locator(`${group}[data-state=stopped]`).count(),0,
          'a missing window never promotes lifetime stops to the gray badge');
        assert.ok((await row('missing-window').getAttribute('title')).includes(
          pick('近 24 小时停止数待同步','Recent stopped count pending sync')));
        for(const key of ['running','stopped'])assert.equal(await row('unknown').locator(`${group}[data-state="${key}"]`).count(),0,'unknown is separate from both confirmed groups');
        assert.equal(await (await visibleGroup(row('unknown'),'unknown')).innerText(),'?2');
        assert.equal(await row('mix').locator(wrapper).locator('a,button,input,[tabindex]').count(),0,'badge preserves the single task navigation target');
        const mix=await geometry(row('mix')),short=await geometry(row('stop'));
        verifyFit(mix,true);verifyFit(short);
        assert.ok(short.badges.right<=short.status.x-20,'short title keeps the badge near the name rather than the right status');
        for(const [id,box] of Object.entries(baseline))unchanged(box,await geometry(row(id)),id);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'window has no horizontal overflow');
        const screenshot=`${lang}-${width}-tasks${dpr===1?'-1x':''}.png`;
        await page.mouse.move(0,0);
        await page.locator('#taskList').screenshot({path:path.join(out,screenshot),animations:'disabled'});
        const before=await geometry(row('run'));
        data('run').subagents=state(0,7,1);
        await page.evaluate(()=>refresh());
        await checkCount(row('run'),'stopped',1);
        assert.equal(await row('run').locator(`${group}[data-state=running]`).count(),0,'ordinary feed refresh removes green when the child stops');
        unchanged(before,await geometry(row('run')),'running→stopped');
        data('mix').subagents=state(2,42,0);
        data('stop').subagents=state(0,12,0);
        await page.evaluate(()=>refresh());
        await checkCount(row('mix'),'running',2);
        assert.equal(await row('mix').locator(`${group}[data-state=stopped]`).count(),0,'gray expires independently of green');
        assert.equal(await row('stop').locator(wrapper).count(),0,'an expired gray-only badge leaves the title clean');
        assert.ok((await row('stop').getAttribute('title')).includes(pick('子 Agent 历史总数：12','Total subagents recorded: 12')),
          'cutoff only changes presentation; the historical total remains in the tooltip');
        unchanged(baseline.stop,await geometry(row('stop')),'24h cutoff');
        feed.stale=true;
        await page.evaluate(()=>refresh());
        assert.equal(await row('mix').locator(`${group}[data-state=running],${group}[data-state=stopped]`).count(),0,'a stale feed reports no confirmed running/stopped counts');
        assert.equal(await (await visibleGroup(row('mix'),'unknown')).innerText(),'?2','stale history does not turn into dozens of unanswered live agents');
        assert.equal(await row('old').locator(wrapper).count(),0,'stale historical-only cards still do not show an inline badge');
        assert.equal((await row('mix').getAttribute('title')).includes(
          pick('近 24 小时停止：0','Stopped in the past 24 hours: 0')),false,'stale feed makes no current window claim');
        delete feed.stale;
        await page.evaluate(()=>refresh());
        await checkCount(row('mix'),'running',2);
        await selectScope(page,'antigravity');
        assert.equal(await page.locator(wrapper).count(),0,'Antigravity-only view still ignores collaboration counts');
        await selectScope(page,'codex');
        await checkCount(row('mix'),'running',2);
        await page.locator('[data-filter=recent]').click();
        await checkCount(row('read'),'stopped',1);
        assert.deepEqual(posts,[],'badge refresh and scope changes make no write requests');
        assert.deepEqual(errors,[]);
        results.push({lang,width,dpr,mixed:{running:2,stoppedRecent:3,stoppedLifetime:42},rightStatusPreserved:true,
          liveStop:true,rollover:true,historyTooltip:true,staleUnknown:true,
          noBadgeFor:['antigravity','unknown-as-stopped','zero','invalid','historic-only','missing-window'],longTitleWidth:mix.name.w,
          screenshot});
      }finally{await ctx.close();}
    }
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({status:'pass',results},null,2)+'\n');
    console.log('PASS: 8 bilingual subagent badge viewports; gray 24h rollover, retained history tooltip, unchanged live green, honest stale state and provider isolation.');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
