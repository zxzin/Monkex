// Exercise the shipped browser shell without opening real conversations or consuming quota.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {localWeekStart}=require('../shell/read-play.js');
const root=path.resolve(__dirname,'..'),out=path.resolve(process.env.MONKEX_QA_OUT||path.join(root,'build/qa-monkex-dual'));
const sourceColors={codex:'rgb(145, 91, 195)',antigravity:'rgb(66, 131, 193)'};
const visible=b=>b.width>0&&b.height>0;
const overlaps=(a,b)=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>.5&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>.5;
const contained=(a,b)=>b.left>=a.left-.5&&b.right<=a.right+.5&&b.top>=a.top-.5&&b.bottom<=a.bottom+.5;
const midY=b=>(b.top+b.bottom)/2;
const toolbarButtons={health:'#runtimeHealthToggle',coin:'#quotaCoinButton',pin:'#pinButton',collapse:'#collapseButton'};
const sourceToggle=page=>page.locator('#sourcePickerToggle');
const scopeOption=(page,scope)=>page.locator(`#sourceSwitch [data-scope="${scope}"]`);
const scopeIsSelected=async(page,scope)=>await scopeOption(page,scope).getAttribute('aria-checked')==='true';
async function selectScope(page,scope){await sourceToggle(page).click();await scopeOption(page,scope).click();}
async function measure(locator,selectors){
  return locator.evaluate((root,selectors)=>{
    function box(element){
      const {x,y,left,right,top,bottom,width,height}=element.getBoundingClientRect();
      const range=document.createRange();range.selectNodeContents(element);
      const text=range.getBoundingClientRect();
      // A glyph's font metrics can exceed a tight line box vertically. Check
      // horizontal text fit here and test line placement with layout boxes.
      const clipped=text.width>0&&(text.left<left-.5||text.right>right+.5);
      return {x,y,left,right,top,bottom,width,height,clipped,textWidth:text.width,textLeft:text.left,textRight:text.right,text:element.textContent.trim()};
    }
    return Object.fromEntries([['root',box(root)],...Object.entries(selectors).map(([key,selector])=>[key,box(root.querySelector(selector))])]);
  },selectors);
}
async function assertHitArea(locator,label){
  const misses=await locator.evaluate(e=>{
    const {left,right,top,bottom,width,height}=e.getBoundingClientRect(),x=left+width/2,y=top+height/2;
    return [[x,y],[left+3,y],[right-3,y],[x,top+3],[x,bottom-3]].flatMap(([x,y])=>{
      const hit=document.elementFromPoint(x,y);return e.contains(hit)?[]:[{x,y,hit:hit?.outerHTML.slice(0,160)}];
    });
  });
  assert.deepEqual(misses,[],`${label}: center and edge padding are clickable`);
}
async function assertSourceSelection(page,expected){
  const states=await page.locator('#sourceSwitch [role=menuitemradio]').evaluateAll(options=>options.map(option=>{
    const style=getComputedStyle(option),pixel=getComputedStyle(option.querySelector('.source-mark'));
    return {id:option.dataset.scope,checked:option.getAttribute('aria-checked')==='true',paint:[style.backgroundColor,style.color].join('|'),rim:style.boxShadow,marker:[pixel.backgroundColor,pixel.boxShadow].join('|'),marked:pixel.display!=='none'&&parseFloat(pixel.opacity)>0&&pixel.visibility==='visible'&&parseFloat(pixel.width)>0&&parseFloat(pixel.height)>0};
  }));
  const [selected]=states.filter(state=>state.checked);
  assert.deepEqual(states.filter(state=>state.checked).map(state=>state.id),[expected]);
  assert.ok(states.every(state=>state.marked)&&new Set(states.map(state=>state.marker)).size===3,`source options use distinct provider pixel markers: ${JSON.stringify(states)}`);
  assert.ok(selected.rim.includes('inset')&&states.filter(state=>!state.checked).every(state=>state.rim==='none'&&state.paint!==selected.paint),`only the selected ${expected} option displays the selected tint and rim: ${JSON.stringify(states)}`);
  assert.equal(await sourceToggle(page).getAttribute('data-scope'),expected);
  assert.equal(await page.locator('#currentTaskSource').textContent(),await scopeOption(page,expected).locator('.source-option-label').textContent());
}
async function assertTopbar(page){
  const nav=page.locator('#sourceSwitch[role=menu]');
  assert.equal(await nav.count(),1);assert.ok(await nav.isHidden());
  assert.deepEqual(await nav.locator('[role=menuitemradio]').evaluateAll(options=>options.map(option=>option.dataset.scope)),['all','codex','antigravity']);
  assert.equal(await nav.locator('[aria-checked=true]').count(),1);
  assert.equal(await sourceToggle(page).getAttribute('aria-expanded'),'false');
  const {root,...parts}=await measure(page.locator('#appShell'),{
    chrome:'.topbar',quotas:'.source-quotas',filters:'.filters',weekly:'#quotaResetToggle',account:'#quotaDetails',
    mascot:'#greetMonkey',art:'#greetMonkey .monkey-art',harvest:'#greetMonkey .harvest-pocket',
    title:'#viewHeading',dot:'#connectionDot',picker:'#sourcePickerToggle',
    ...toolbarButtons,
  });
  assert.ok([parts.mascot,parts.title,parts.dot,parts.picker,parts.coin,parts.pin,parts.collapse].every(visible),'brand and main controls are visible');
  assert.ok(!parts.title.clipped&&!parts.picker.clipped,`Monkex title and source copy are readable: ${JSON.stringify({title:parts.title,picker:parts.picker})}`);
  const brandRight=Math.max(parts.harvest.right,parts.art.right);
  assert.ok(parts.picker.left-brandRight>=6.5&&parts.title.left-brandRight>=6.5,'the wordmark and picker clear the painted harvest counter by at least 7px');
  const tools=[...Object.keys(toolbarButtons),'weekly'].filter(key=>visible(parts[key]));
  const toolbar=tools.map(key=>parts[key]);
  assert.ok(toolbar.every(b=>contained(parts.chrome,b)&&Math.abs(midY(b)-midY(parts.mascot))<=3),`mascot and tools share a centered row: ${JSON.stringify(parts)}`);
  assert.ok(contained(parts.chrome,parts.picker)&&parts.picker.top-parts.title.bottom>=2.5&&Math.abs(parts.picker.left-parts.title.left)<=1,`source sits below the wordmark with 3px breathing room: ${JSON.stringify(parts)}`);
  assert.ok(parts.picker.height>=24&&parts.picker.width>=24,'source chip meets the compact desktop target');
  const standalone=await scopeIsSelected(page,'codex');
  const scope=await sourceToggle(page).getAttribute('data-scope');
  assert.equal(parts.chrome.height,{all:55,codex:59,antigravity:61}[scope],'the dual header is tighter and both single-source headers retain their height');
  assert.equal(parts.filters.height,scope==='all'?24:28,'only the dual tabs use the compact height');
  if(standalone){
    assert.ok(visible(parts.weekly)&&parts.health.right<=parts.weekly.left+.5&&parts.weekly.right<=parts.coin.left+.5,'weekly number sits between the health monkey and refresh coin');
    assert.ok(!parts.weekly.clipped&&parts.account.top>=parts.chrome.bottom-.5&&parts.account.bottom<=parts.filters.top+.5,'account row sits below the original toolbar');
  }
  assert.ok(Math.abs((standalone?parts.account:parts.quotas).top-parts.chrome.bottom)<=1,`quota follows the header with no standalone source row: ${JSON.stringify(parts)}`);
  assert.ok(toolbar.every(button=>!overlaps(parts.picker,button)),`source and toolbar controls retain separate targets: ${JSON.stringify(parts)}`);
  for(const key of tools){
    const legacyNarrow=standalone&&root.width<=320&&['coin','collapse'].includes(key);
    assert.ok(parts[key].width>=(legacyNarrow?22:24)&&parts[key].height>=24,`${key}: toolbar button retains the original narrow hit area`);
    await assertHitArea(page.locator(key==='weekly'?'#quotaResetToggle':toolbarButtons[key]),key);
  }
  await assertHitArea(sourceToggle(page),'source picker');
  const interactive=[parts.mascot,parts.title,parts.dot,parts.picker,...toolbar];
  const collisions=interactive.flatMap((a,i)=>interactive.slice(i+1).filter(b=>overlaps(a,b)).map(b=>[a,b]));
  assert.deepEqual(collisions,[],'title, selector and controls keep independent hit areas');
  return {brandGap:parts.picker.left-brandRight,titleGap:parts.picker.top-parts.title.bottom,
    headerHeight:parts.chrome.height,pickerWidth:parts.picker.width,pickerHeight:parts.picker.height,
    toolbarClearance:Math.min(...toolbar.map(button=>button.left))-parts.picker.right};
}
async function assertSourceMenu(page){
  const {root,anchor,menu,...options}=await measure(page.locator('#appShell'),{
    anchor:'#sourcePickerToggle',menu:'#sourceSwitch',all:'#sourceSwitch [data-scope=all]',codex:'#sourceSwitch [data-scope=codex]',ag:'#sourceSwitch [data-scope=antigravity]',
  });
  assert.ok(contained(root,menu)&&Math.abs(anchor.left-menu.left)<=1&&menu.top-anchor.bottom>=3&&menu.top-anchor.bottom<=6,`source menu fits the shell and anchors to its trigger: ${JSON.stringify({root,anchor,menu})}`);
  for(const [key,option] of Object.entries(options))assert.ok(contained(menu,option)&&option.height>=24&&!option.clipped,`${key} has a readable, full-size menu row`);
  for(const scope of ['all','codex','antigravity'])await assertHitArea(scopeOption(page,scope),scope);
}
async function frame(locator){
  return locator.evaluate(e=>{
    const s=getComputedStyle(e),before=getComputedStyle(e,'::before'),after=getComputedStyle(e,'::after');
    const row=e.getBoundingClientRect(),copy=e.querySelector('.task-copy').getBoundingClientRect();
    return {edges:['Top','Right','Bottom','Left'].map(side=>({color:s['border'+side+'Color'],width:parseFloat(s['border'+side+'Width']),style:s['border'+side+'Style']})),bg:s.backgroundColor,
      glow:{content:before.content,position:before.position,top:parseFloat(before.top),height:parseFloat(before.height),pointerEvents:before.pointerEvents,animation:before.animationName,paint:before.backgroundImage},
      copyTop:copy.top-row.top,trail:after.animationName,outline:s.outlineStyle,shadow:s.boxShadow};
  });
}
function assertSourceFrame(card,origin,label,dpr){
  for(const edge of card.edges){
    assert.equal(edge.style,'solid',label+' continuous frame');
    assert.ok(edge.width===1||(dpr>1&&edge.width===.5),`${label}: expected a hairline layout rim, got ${edge.width}px at ${dpr}×`);
  }
  assert.ok(card.edges.every(edge=>edge.width===card.edges[0].width&&edge.color===card.edges[0].color),label+' uniform four edges');
  if(dpr>1&&card.edges[0].color==='rgba(0, 0, 0, 0)')assert.ok(card.shadow.includes(`${sourceColors[origin]} 0px 0px 0px 0.5px inset`),label+' half CSS pixel source stroke');
  else assert.equal(card.edges[0].color,sourceColors[origin],label+' source color');
  const g=card.glow;
  assert.notEqual(g.content,'none',label+' has a top rim highlight');
  assert.notEqual(g.paint,'none',label+' has a visible top highlight gradient');
  assert.equal(g.position,'absolute');assert.equal(g.pointerEvents,'none');assert.equal(g.animation,'none',label+' static glow');
  assert.ok(g.top>=0&&g.top<=2&&g.height>0&&g.top+g.height+card.edges[0].width<=card.copyTop,`${label}: glow stays above the copy: ${JSON.stringify(card)}`);
}
const taskStrokeTargets={'[data-thread-id="codex-b"]':'codex','[data-thread-id="ag:b"]':'antigravity'};
async function assertDrawnSources(page,screenshot,targets=taskStrokeTargets){
  const list=page.locator('#taskList'),original=await list.evaluate(e=>e.scrollTop),result={};
  try{
    for(const [selector,origin] of Object.entries(targets)){
      const fullyVisible=await page.locator(selector).evaluate(e=>{
        const row=e.getBoundingClientRect(),view=document.querySelector('#taskList').getBoundingClientRect();
        return row.top>=view.top&&row.bottom<=view.bottom;
      });
      let raster=screenshot;
      if(!fullyVisible){
        await page.locator(selector).evaluate(e=>e.scrollIntoView({block:'nearest'}));
        raster=await page.locator('#appShell').screenshot();
      }
      Object.assign(result,await measureDrawnSources(page,raster,{[selector]:origin}));
      await list.evaluate((e,y)=>{e.scrollTop=y;},original);
    }
    return result;
  }finally{await list.evaluate((e,y)=>{e.scrollTop=y;},original);}
}
async function measureDrawnSources(page,screenshot,targets){
  // Sample straight segments from a real browser raster; avoid corners, text, highlighter and running trail.
  const thickness=await page.evaluate(async({data,colors,targets})=>{
    const image=new Image();image.src='data:image/png;base64,'+data;await image.decode();
    const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(image,0,0);
    const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
    const app=document.querySelector('#appShell').getBoundingClientRect(),dpr=devicePixelRatio;
    const px=x=>Math.round(x*dpr);
    return Object.fromEntries(Object.entries(targets).map(([selector,origin])=>{
      const target=document.querySelector(selector),r=target.getBoundingClientRect();
      if(!r.width||!r.height)return [selector,null];
      const left=px(r.left-app.left),top=px(r.top-app.top),right=px(r.right-app.left)-1,bottom=px(r.bottom-app.top)-1;
      const x=Math.round(left+.8*(right-left)),y=Math.round((top+bottom)/2);
      const color=colors[origin];
      const rgb=color.match(/\d+/g).slice(0,3).map(Number);
      const count=(x,y,dx,dy)=>Array.from({length:px(4)},(_,i)=>{
        const offset=((y+dy*i)*canvas.width+(x+dx*i))*4;
        return rgb.every((channel,c)=>Math.abs(pixels[offset+c]-channel)<=1);
      }).filter(Boolean).length;
      return [selector,[count(x,top,0,1),count(right,y,-1,0),count(x,bottom,0,-1),count(left,y,1,0)]];
    }));
  },{data:screenshot.toString('base64'),colors:sourceColors,targets});
  for(const [id,edges] of Object.entries(thickness)){
    if(edges===null)continue;
    const expected=1;
    assert.deepEqual(edges,Array(4).fill(expected),`${id}: a continuous ${expected}-device-pixel stroke on all four straight edges`);
  }
  return thickness;
}
// Sample the provider bands in the browser raster, away from text and rounded corners.
async function assertQuotaPaint(page,screenshot){
  const surface=await page.evaluate(async data=>{
    const img=new Image();img.src='data:image/png;base64,'+data;await img.decode();
    const canvas=Object.assign(document.createElement('canvas'),{width:img.width,height:img.height});
    const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);
    const origin=document.querySelector('#appShell').getBoundingClientRect();
    const scope=document.documentElement.dataset.sourceScope;
    const rgb=(x,y)=>Array.from(ctx.getImageData(Math.floor((x-origin.x)*devicePixelRatio),Math.floor((y-origin.y)*devicePixelRatio),1,1).data).slice(0,3);
    const cards=[...document.querySelectorAll('.source-quotas button')].filter(n=>n.getBoundingClientRect().width>0);
    const samples=cards.map(c=>{const r=c.getBoundingClientRect();return rgb(r.right-3,r.top+r.height/2)});
    const bands=scope==='all'?['codex','gemini','claude'].map(model=>{
      const row=document.querySelector(`.q-cell[data-period=short][data-model=${model}]`).getBoundingClientRect();
      return rgb(row.right-3,row.top+row.height/2);
    }):[];
    return {scope,samples,bands};
  },screenshot.toString('base64'));
  if(surface.scope==='all'){
    const [c,g,p]=surface.bands;
    assert.ok(c[2]>c[1]&&g[2]>g[0]&&p[2]>p[0]&&c[0]>g[0]&&c[0]>p[0],`purple Codex and blue Antigravity bands distinguish providers: ${JSON.stringify(surface.bands)}`);
  }else assert.equal(surface.samples.length,surface.scope==='codex'?0:1,'only Antigravity has a standalone source card');
  return surface;
}
async function assertUsableBoard(page){
  const layout=await page.evaluate(()=>{
    const app=document.querySelector('#appShell').getBoundingClientRect();
    const list=document.querySelector('#taskList'),card=list.querySelector('.task-button');
    return {width:innerWidth,height:innerHeight,scroll:document.documentElement.scrollWidth,right:app.right,bottom:app.bottom,board:app.height,list:list.clientHeight,card:card?.getBoundingClientRect().height??0};
  });
  assert.ok(layout.scroll<=layout.width&&layout.right<=layout.width+1&&layout.bottom<=layout.height+1,`board fits inside the desktop viewport: ${JSON.stringify(layout)}`);
  assert.ok(layout.board<=layout.height&&layout.list>=layout.card,`the board fits the viewport and leaves room for at least one full task: ${JSON.stringify(layout)}`);
}
const agCells=[
  {key:'geminiShort',model:'Gemini',cycle:'5h',value:'agGemini5h',reset:'agGeminiReset'},
  {key:'geminiWeek',model:'Gemini',cycle:'weekly',value:'agGeminiWeekly',reset:'agGeminiWeeklyReset'},
  {key:'claudeShort',model:'Claude/GPT',cycle:'5h',value:'agClaudeGpt5h',reset:'agClaudeGptReset'},
  {key:'claudeWeek',model:'Claude/GPT',cycle:'weekly',value:'agClaudeGptWeekly',reset:'agClaudeGptWeeklyReset'},
];
const quotaSlots=[{value:'codexQuotaValue',reset:'codexWeeklyReset'},...agCells];
async function assertQuotaTypography(card,id){
  const textSizes=await card.evaluate(e=>{
    const groups={amount:[],reset:[],label:[]};
    const walker=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      const text=node.textContent.trim(),parent=node.parentElement;
      if(!text||parent.closest('.q-not-applicable'))continue;
      const range=document.createRange();range.selectNodeContents(node);
      if(!Array.from(range.getClientRects()).some(r=>r.width>0&&r.height>0))continue;
      const style=getComputedStyle(parent);
      if(style.visibility!=='visible')continue;
      const group=parent.closest('.source-value')?'amount':parent.closest('.source-reset-time')?'reset':'label';
      groups[group].push({text,size:parseFloat(style.fontSize),weight:parseFloat(style.fontWeight)});
    }
    return groups;
  });
  const maxSizes={};
  for(const group of ['amount','reset','label']){
    const entries=textSizes[group];
    assert.ok(entries.length>0&&entries.every(entry=>entry.size>0),`${id}: visible ${group} text has a measurable font size: ${JSON.stringify(entries)}`);
    maxSizes[group]=Math.max(...entries.map(entry=>entry.size));
  }
  const percentages=textSizes.amount.filter(entry=>entry.text.endsWith('%'));
  if(percentages.length)maxSizes.percent=Math.max(...percentages.map(entry=>entry.size));
  assert.ok(textSizes.amount.every(entry=>entry.size>maxSizes.label&&(entry.text==='—'||entry.weight>=600)),`${id}: the compact percentage remains larger and bolder than the labels: ${JSON.stringify(textSizes)}`);
  return maxSizes;
}
async function assertQuotaStrip(page,scope='all',typeReport=null){
  const strip=page.locator('.source-quotas');
  const {root,codex,ag}=await measure(strip,{codex:'#codexSummary',ag:'#agSummary'});
  const expectedHeight={all:72,codex:0,antigravity:44}[scope];
  assert.ok(Math.abs(root.height-expectedHeight)<=1.1,`${scope}: quota uses the expected height (${root.height} vs ${expectedHeight})`);
  if(scope==='codex'){
    assert.ok(!visible(codex)&&!visible(ag)&&await page.locator('#quotaResetToggle').isVisible(),'original toolbar controls standalone Codex quota');
    return root.height;
  }else if(scope==='all'){
    const {guide,week,short,codexName,geminiName,claudeName,codexWeek,codexShort,geminiWeek,geminiShort,claudeWeek,claudeShort}=await measure(strip,{
      guide:'.quota-period-guide',week:'.quota-period-guide span:nth-child(2)',short:'.quota-period-guide span:last-child',
      codexName:'#codexSummary>.q-head',geminiName:'.q-gemini',claudeName:'.q-claude',
      codexWeek:'#codexSummary .q-cell[data-period=week]',codexShort:'#codexSummary .q-cell[data-period=short]',
      geminiWeek:'[data-model=gemini][data-period=week]',geminiShort:'[data-model=gemini][data-period=short]',
      claudeWeek:'[data-model=claude][data-period=week]',claudeShort:'[data-model=claude][data-period=short]',
    });
    assert.equal(await strip.locator('.quota-period-guide span').count(),3,'one header labels the model and two period columns');
    assert.ok([guide,codex,ag].every(part=>visible(part)&&contained(root,part)&&Math.abs(part.width-root.width)<=2)&&Math.abs(codex.top-guide.bottom)<=1&&Math.abs(ag.top-codex.bottom)<=1,'header and two provider buttons share the full width in adjacent bands');
    const rows=[[codexWeek,codexShort],[geminiWeek,geminiShort],[claudeWeek,claudeShort]];
    assert.ok(rows.every(([w,s],i)=>Math.abs(w.left-week.left)<=1&&Math.abs(s.left-short.left)<=1&&Math.abs(w.top-s.top)<=1&&(!i||rows[i-1][0].bottom<=w.top+.5)),'Codex, Gemini, Claude/GPT align in order under the weekly and five-hour headers');
    const names=[codexName,geminiName,claudeName];
    assert.ok(names.every((n,i)=>visible(n)&&!n.clipped&&n.right<=rows[i][0].left+.5&&Math.abs(midY(n)-midY(rows[i][0]))<=1),`labels fit and align with their model rows: ${JSON.stringify(names)}`);
    assert.equal(codexShort.text,'—','the comparison shows no Codex five-hour reading');
    assert.equal(await strip.locator('.q-not-applicable .source-reset-time,.q-not-applicable time').count(),0,'the non-applicable slot never invents a reset');
    assert.equal(await strip.locator('progress:visible').count(),0,'the ledger is bar-free');
  }else{
    const selected=scope==='codex'?codex:ag,other=scope==='codex'?ag:codex;
    assert.ok(visible(selected)&&!visible(other)&&Math.abs(selected.width-root.width)<=3,'the selected source fills the original single-source ribbon');
    assert.equal(await strip.locator('progress:visible').count(),0,'single-source views retain their original bar-free layout');
  }
  const report={};
  for(const [id,slots] of [['codex',[quotaSlots[0]]],['ag',agCells]]){
    if(scope!=='all'&&scope!==(id==='ag'?'antigravity':'codex'))continue;
    const button=page.locator('#'+id+'Summary');await assertHitArea(button,id);
    const {root:card,...parts}=await measure(button,Object.fromEntries(slots.flatMap(({value,reset})=>[
      [value,'#'+value],[reset,'#'+reset],[`${value}Cell`,`.q-cell:has(#${value})`],
    ])));
    for(const {value,reset} of slots){
      const a=parts[value],t=parts[reset],cell=parts[`${value}Cell`];
      assert.ok(visible(a)&&visible(t)&&!a.clipped&&!t.clipped&&contained(card,a)&&contained(card,t),`${value}: amount and reset fit the visible provider button: ${JSON.stringify({card,a,t})}`);
      const label=await button.getAttribute('aria-label');
      assert.ok(label&&(a.text==='—'||label.includes(a.text)),id+' accessible name includes actual amount');
      if(scope==='all')assert.ok(contained(cell,a)&&contained(cell,t)&&a.textRight<=t.textLeft+.5&&Math.abs(midY(a)-midY(t))<=3,`${value}: reset follows its amount in the same cell: ${JSON.stringify({cell,a,t})}`);
    }
    if(scope==='all'&&id==='ag'){
      for(const [s,w] of [[agCells[0],agCells[1]],[agCells[2],agCells[3]]])assert.ok(parts[w.reset].textRight<=parts[s.value].textLeft+.5&&Math.abs(midY(parts[w.value])-midY(parts[s.value]))<=1,'weekly precedes five hours on each model row');
      assert.ok(parts.agGemini5h.bottom<=parts.agClaudeGpt5h.top+.5,'Gemini is above Claude/GPT');
    }else if(scope==='antigravity'){
      for(let i=1;i<agCells.length;i++)assert.ok(parts[agCells[i-1].value].right<=parts[agCells[i].value].left+1&&Math.abs(midY(parts[agCells[0].value])-midY(parts[agCells[i].value]))<=1,'the original 5h/week readings share one horizontal line');
    }
    report[id]=await assertQuotaTypography(button,id);
  }
  if(scope==='all'&&report.codex.percent&&report.ag.percent)assert.equal(report.codex.percent,report.ag.percent,'observed provider percentages share the same size');
  if(typeReport)typeReport[scope]=report;
  return root.height;
}
async function assertResetReading(locator,expected,{includeDate=false}={}){
  assert.ok(await locator.isVisible(),`${locator} is visible in the primary quota view`);
  const reading=await locator.evaluate(e=>{
    const time=e.matches('time')?e:e.querySelector('time');
    return {iso:time?.dateTime??null,title:time?.title??null,text:e.innerText.trim()};
  });
  if(expected===null){
    assert.equal(reading.iso,null,`${locator} avoids inventing unavailable times`);
    assert.equal(reading.text,'—');
    return;
  }
  assert.equal(reading.iso,expected,`${locator} shows the matching confirmed reset timestamp`);
  assert.match(reading.text,/\d{1,2}:\d{2}/,`${locator} prints the reset clock time`);
  if(includeDate)assert.match(reading.text,/\d{1,2}\D+\d{1,2}.*\d{1,2}:\d{2}/,`${locator} prints the date as well as the time for this cross-day reset`);
  assert.ok(reading.title?.length>0,`${locator} retains the full timestamp`);
}
async function assertHealthReading(page,value){
  const health=page.locator('#runtimeHealthToggle'),reading=page.locator('#healthBadgeValue'),details=page.locator('#runtimeHealth');
  assert.equal(await reading.innerText(),value);
  await reading.click();
  assert.equal(await health.getAttribute('aria-expanded'),'true','click on the score opens health details');
  assert.ok(await details.isVisible());
  const frame=await page.locator('#appShell').boundingBox(),panel=await details.boundingBox();
  assert.ok(frame.height>=300&&frame.height<=page.viewportSize().height&&panel.y>=frame.y&&panel.y+panel.height<=frame.y+frame.height+1,'health details stay within the visible frame');
  assert.equal(await page.locator('#healthScoreValue').innerText(),value==='—'?value:`${value} /100`);
  await page.keyboard.press('Escape');
  assert.equal(await health.getAttribute('aria-expanded'),'false');
  assert.ok(await details.isHidden());
  assert.ok(await health.evaluate(e=>document.activeElement===e),'closing health details returns focus to the score button');
  await health.blur();
}
async function assertAgReadings(page,amounts){
  assert.equal(amounts.length,agCells.length);
  for(const [{model,cycle,value},expected] of agCells.map((cell,i)=>[cell,amounts[i]])){
    const reading=page.locator(`#${value}`);
    assert.equal((await reading.textContent()).trim(),expected,`${model} ${cycle} displays its own reading`);
    if(expected==='—')assert.equal(await reading.getAttribute('data-state'),'unknown');
  }
}
async function assertAgResets(page,times,{includeDate=false}={}){
  assert.equal(times.length,agCells.length);
  await Promise.all(agCells.map(({reset},i)=>assertResetReading(page.locator(`#${reset}`),times[i],{includeDate})));
}
async function assertAgOpenGeometry(page,{allowTaskScroll=false}={}){
  const geometry=await page.locator('#agDetails').evaluate(detail=>{
    const box=e=>{const {left,right,top,bottom,width,height}=e.getBoundingClientRect();return {left,right,top,bottom,width,height};};
    const table=detail.querySelector('#agQuotaTable'),list=document.querySelector('#taskList');
    const cells=[...table.querySelectorAll('tbody tr[data-group] td[data-window]')].map(e=>{
      const r=box(e),range=document.createRange();range.selectNodeContents(e);
      return {box:r,text:box(range),hit:e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};
    });
    const frames=[detail,table.parentElement];
    return {grid:box(table),detail:box(detail),list:box(list),firstCard:box(list.querySelector('.task-button')),cells,overflow:Math.max(...frames.map(e=>e.scrollHeight-e.clientHeight)),scrollTop:Math.max(...frames.map(e=>e.scrollTop))};
  });
  const {grid,detail,list,firstCard,cells,overflow,scrollTop}=geometry;
  assert.ok(cells.length===4&&visible(grid)&&contained(detail,grid)&&overflow<=1&&scrollTop===0,`all four readings fit at initial expansion without scrolling: ${JSON.stringify(geometry)}`);
  assert.ok(cells.every(({box,text,hit})=>visible(box)&&hit&&contained(grid,box)&&contained(box,text)),`all four readings are legible and individually in view: ${JSON.stringify(geometry)}`);
  assert.ok(cells[0].box.top===cells[1].box.top&&cells[2].box.top===cells[3].box.top&&cells[0].box.left===cells[2].box.left&&cells[1].box.left===cells[3].box.left&&cells[0].box.bottom<=cells[2].box.top+.5,`independent model rows align to the weekly / 5h columns: ${JSON.stringify(geometry)}`);
  assert.ok(detail.bottom<=list.top&&visible(firstCard),`task cards have a separate viewport below quota details: ${JSON.stringify(geometry)}`);
  if(allowTaskScroll&&!contained(list,firstCard)){
    assert.ok(list.height>=firstCard.height,`the task viewport can display a complete card: ${JSON.stringify(geometry)}`);
    const reachable=await page.locator('#taskList').evaluate(e=>{
      const card=e.querySelector('.task-button'),origin=e.scrollTop,view=e.getBoundingClientRect();
      e.scrollTop=origin+card.getBoundingClientRect().top-view.top;
      const after=card.getBoundingClientRect();
      const within=after.top>=view.top-.5&&after.bottom<=view.bottom+.5;
      e.scrollTop=origin;
      return within;
    });
    assert.ok(reachable,`a complete task card remains reachable under the stale status message: ${JSON.stringify(geometry)}`);
  }else assert.ok(contained(list,firstCard),`at least one complete task card remains in view: ${JSON.stringify(geometry)}`);
  return {detailsHeight:detail.height,listHeight:list.height};
}
async function tabToSummary(page,target){
  const visited=[];
  for(let i=0;i<12;i++){
    await page.keyboard.press('Tab');
    if(await target.evaluate(e=>document.activeElement===e))return;
    const active=await page.evaluate(()=>document.activeElement.id||document.activeElement.dataset.scope||document.activeElement.dataset.filter||document.activeElement.tagName);
    assert.ok(active&&!visited.includes(active)&&!['board','frequent','recent'].includes(active),`quota is reachable before the task filters; visited ${[...visited,active]}`);
    visited.push(active);
  }
  assert.fail(`quota disclosure was not reachable by Tab; visited ${visited}`);
}
(async()=>{
  fs.mkdirSync(out,{recursive:true});
  const layouts={};
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  try{
    for(const lang of ['zh','en'])for(const width of [344,300])for(const dpr of [2,1]){
      const page=await browser.newPage({viewport:{width,height:420},deviceScaleFactor:dpr,locale:lang==='en'?'en-US':'zh-CN',timezoneId:'Asia/Shanghai'});
      const capture=(key,raster=false)=>dpr===2||raster?page.locator('#appShell').screenshot({path:dpr===2?path.join(out,`${lang}-${width}-${key}.png`):undefined}):null;
      const captureHeader=async key=>{
        if(dpr!==2)return;
        const app=await page.locator('#appShell').boundingBox(),filters=await page.locator('.filters').boundingBox();
        await page.screenshot({path:path.join(out,`${lang}-${width}-header-${key}.png`),clip:{x:app.x,y:app.y,width:app.width,height:Math.ceil(filters.y+filters.height-app.y)}});
      };
      const errors=[],calls=[],stamp='2026-11-27T14:30:00.000Z',now=Date.parse(stamp)/1000;
      await page.clock.install({time:new Date(stamp)});
      page.on('pageerror',e=>errors.push(e.message));
      const pick=(zh,en)=>lang==='zh'?zh:en;
      const task=(id,provider,name,status,summary,more={})=>({id,provider,name,status,updated_at:now,project_key:'garden',project_label:pick('产品工作台','Product studio'),summary,...more});
      const resetAt=hours=>new Date((now+hours*3600)*1000).toISOString();
      const quota={state:'fresh',source:'agy_cli',observed_at:stamp,groups:[
        {label:'Claude and GPT models',windows:[{label:'5h',remaining_percent:35,resets_at:resetAt(3)},{label:'weekly',remaining_percent:64,resets_at:resetAt(96)}]},
        {label:'Gemini Models',windows:[{label:'weekly',remaining_percent:7,resets_at:resetAt(48)},{label:'5h',remaining_percent:90,resets_at:resetAt(2)}]},
      ]};
      const agAmounts=['90%','7%','35%','64%'],agDates=[2,48,3,96].map(resetAt);
      const unavailableAmounts=agCells.map(()=>'—'),unavailableResets=agCells.map(()=>null);
      const assertPrimaryDates=async()=>{
        await assertResetReading(page.locator('#codexWeeklyReset'),resetAt(24),{includeDate:true});
        await assertAgResets(page,agDates,{includeDate:true});
      };
      const assertUnavailablePrimaryDates=async()=>{
        await assertResetReading(page.locator('#codexWeeklyReset'),null);
        await assertAgResets(page,unavailableResets);
      };
      const knownWeekly={available:true,remaining_percent:94,observed_at:now,resets_at:now+86400};
      const diagnostics={observed_at:now,data_state:'current',score:{value:96,grade:'good',confidence:'short_check'},activity:{state:'active'},operational:{state:'active',level:'normal',code:'active'}};
      const feed={observed_at:now,health:{app_server:'online',usage:{weekly:{...knownWeekly},details:{observed_at:now,credit_balance:{available:true,balance:'123.45'},reset_cards:{available:true,available_count:2,expirations:[{count:1,expires_at:now+30*3600},{count:1,expires_at:now+96*3600}]},windows:[{window_minutes:10080,remaining_percent:94,resets_at:now+86400},{window_minutes:300,remaining_percent:73,resets_at:now+6000}]}}},
        weekly_harvest:{count:12,week_start:localWeekStart(now*1000)},
        antigravity:{state:'available',quota},threads:[
          task('codex-a','codex',pick('对齐首页组件','Align homepage components'),'running',pick('正在核对移动端布局','Checking the mobile layout')),
          task('ag:a','antigravity',pick('对齐首页组件','Align homepage components'),'running',pick('正在预览动效过渡帧','Previewing motion transitions')),
          task('codex-b','codex',pick('整理发布清单','Prepare release checklist'),'completed',pick('已整理本轮更新和截图','Release notes and screenshots are ready'),{unread:true}),
          task('ag:b','antigravity',pick('梳理产品手册','Review the product guide'),'unknown',pick('产品工作台','Product studio'),{unread:null}),
          task('ag:old','antigravity',pick('回看首屏排版','Review the home layout'),'idle',pick('界面设计','Layout design'),{unread:null,updated_at:now-200000})
        ]};
      let failOpen=false,offline=false,quotaRefresh=0,feedPolls=0,diagnosticFeed=diagnostics;
      await page.route('**/*',route=>{
        const url=new URL(route.request().url()),p=url.pathname;
        if(url.origin!=='http://monkex.test')return route.abort();
        if(p.startsWith('/api/')){
          if(offline&&p==='/api/threads')return route.abort();
          if(p==='/api/threads')feedPolls++;
          if(route.request().method()==='POST')calls.push(decodeURIComponent(p));
          if(p==='/api/events')return route.fulfill({contentType:'text/event-stream',body:'event: ready\ndata: {}\n\n'});
          if(p==='/api/antigravity/refresh'){quotaRefresh++;return route.fulfill({json:{ok:true}});}
          if(p.endsWith('/open'))return route.fulfill(failOpen?{status:400,json:{error:'未确认窗口已到达该对话，本次不计入打开记录。'}}:{json:{ok:true}});
          if(p.endsWith('/diagnostics'))return route.fulfill({json:diagnosticFeed});
          return route.fulfill({json:feed});
        }
        const file=path.resolve(root,'.'+p);
        if(!file.startsWith(root+path.sep)||!fs.existsSync(file))return route.fulfill({status:404,body:'Missing'});
        return route.fulfill({path:file});
      });
      await page.goto('http://monkex.test/shell/'+(lang==='en'?'en/':'')+'index.html?pet=1&expanded=1&lang='+lang);
      await page.locator('[data-thread-id="ag:a"]').waitFor();
      await page.locator('#healthBadgeValue:has-text("96")').waitFor();
      assert.equal(await page.locator('.task-button').count(),4);
      const cx=page.locator('[data-thread-id="codex-a"]'),ag=page.locator('[data-thread-id="ag:a"]'),read=page.locator('[data-thread-id="codex-b"]');
      const c=await frame(cx),a=await frame(ag),r=await frame(read);
      assertSourceFrame(c,'codex','Codex running',dpr);assertSourceFrame(a,'antigravity','Antigravity running',dpr);assertSourceFrame(r,'codex','Codex completed',dpr);
      assert.equal(c.bg,'rgb(222, 242, 227)');assert.equal(a.bg,c.bg);assert.equal(r.bg,'rgb(255, 243, 201)');assert.equal(a.trail,'status-flow');
      assert.equal(await page.locator('#codexQuotaValue').textContent(),'94%');
      await assertAgReadings(page,agAmounts);
      assert.ok(await page.locator('#agDetails').isHidden()&&await page.locator('#quotaDetails').isHidden(),'quota details start collapsed');
      await assertPrimaryDates();
      await assertSourceSelection(page,'all');
      const quotaTypography={};
      const topbarSpacing={all:await assertTopbar(page)};
      const allQuotaHeight=await assertQuotaStrip(page,'all',quotaTypography);await assertUsableBoard(page);
      const both=await capture('collapsed',true);
      if(dpr===2)await page.locator('.source-quotas').screenshot({path:path.join(out,`${lang}-${width}-quota.png`)});
      if(lang==='zh'&&width===344&&dpr===2){
        await page.evaluate(()=>{
          const now=Date.parse('2026-12-09T13:00:00+08:00')/1000;
          const values=[
            ['codexQuotaValue','codexWeeklyReset',68,'2026-12-13T16:32:00+08:00'],
            ['agGeminiWeekly','agGeminiWeeklyReset',46,'2026-12-13T15:05:00+08:00'],
            ['agGemini5h','agGeminiReset',34,'2026-12-09T14:41:00+08:00'],
            ['agClaudeGptWeekly','agClaudeGptWeeklyReset',23,'2026-12-11T13:49:00+08:00'],
            ['agClaudeGpt5h','agClaudeGptReset',86,'2026-12-09T17:05:00+08:00'],
          ];
          for(const [id,reset,pct,iso] of values){
            setSummaryReading(id,`${pct}%`,pct,'fresh');
            renderSummaryReset(reset,Date.parse(iso)/1000,now);
          }
        });
        await page.locator('.source-quotas').screenshot({path:path.join(out,'zh-344-quota-reference.png')});
        await page.evaluate(fixtureNow=>renderSourcePanel(fixtureNow),now);
      }
      await captureHeader('collapsed');
      const dualStrokes=await assertDrawnSources(page,both);
      const quotaSurface={all:await assertQuotaPaint(page,both)};
      await assertHealthReading(page,'96');
      await page.locator('#frequentCount').click();
      assert.equal(await page.locator('[data-filter=frequent]').getAttribute('aria-pressed'),'true','clicking the numeric badge activates its task filter');
      await page.locator('#boardCount').click();
      assert.equal(await page.locator('[data-filter=board]').getAttribute('aria-pressed'),'true');
      const toggle=sourceToggle(page),menu=page.locator('#sourceSwitch');
      await page.locator('#runtimeHealthToggle').focus();await page.keyboard.press('Shift+Tab');
      assert.ok(await toggle.evaluate(e=>e===document.activeElement),'source picker precedes the existing toolbar controls');
      const closedList=await page.locator('#taskList').boundingBox();
      await page.keyboard.press('Enter');
      assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      assert.ok(await scopeOption(page,'all').evaluate(e=>e===document.activeElement),'opening puts keyboard focus on the selected source');
      await assertSourceMenu(page);
      assert.deepEqual(await page.locator('#taskList').boundingBox(),closedList,'opening the floating menu preserves available task space');
      await capture('source-menu');
      await page.keyboard.press('Tab');
      assert.ok(await menu.isHidden()&&await page.locator('#runtimeHealthToggle').evaluate(e=>e===document.activeElement),'Tab dismisses the menu and continues to the next control');
      await toggle.focus();await page.keyboard.press('ArrowUp');
      assert.ok(await scopeOption(page,'antigravity').evaluate(e=>e===document.activeElement),'ArrowUp from the trigger opens at the last option');
      await page.keyboard.press('Escape');
      assert.ok(await menu.isHidden()&&await toggle.evaluate(e=>e===document.activeElement),'Escape closes the menu and restores focus');
      for(const [key,selected,count] of [['ArrowDown','codex',2],['End','antigravity',3],['ArrowUp','codex',2],['Home','all',4]]){
        await page.keyboard.press('Space');await page.keyboard.press(key);
        assert.ok(await scopeOption(page,selected).evaluate(e=>{
          const style=getComputedStyle(e);
          return e===document.activeElement&&e.matches(':focus-visible')&&style.outlineStyle!=='none'&&parseFloat(style.outlineWidth)>=2;
        }),`${selected} has a visible focus indicator before selection`);
        await page.keyboard.press('Enter');
        assert.ok(await menu.isHidden()&&await toggle.evaluate(e=>e===document.activeElement),'selection closes the menu and restores trigger focus');
        await assertSourceSelection(page,selected);
        assert.equal(await page.locator('.task-button').count(),count,`keyboard selection filters to ${selected}`);
      }
      await page.evaluate(()=>{
        window.qaDesktopInvocations=[];
        window.__TAURI__={core:{invoke:async name=>{window.qaDesktopInvocations.push(name);}}};
      });
      await selectScope(page,'all');
      assert.deepEqual(await page.evaluate(()=>window.qaDesktopInvocations),[],'clicking the source chip and option skips native drag');
      await toggle.click();await page.locator('#viewHeading').click();
      assert.ok(await menu.isHidden(),'clicking outside dismisses the floating menu');
      assert.deepEqual(await page.evaluate(()=>window.qaDesktopInvocations.filter(name=>name==='start_window_drag')),['start_window_drag'],'the original title still starts native drag');
      await page.evaluate(()=>{delete window.__TAURI__;delete window.qaDesktopInvocations;});
      await toggle.click();
      await page.evaluate(()=>window.dispatchEvent(new CustomEvent('work-twin-window-focus',{detail:{focused:false}})));
      assert.ok(await page.locator('#appShell').isHidden(),'an unpinned native board can fold while the source menu is open');
      await page.evaluate(()=>mode('compact'));
      assert.equal(await toggle.getAttribute('aria-expanded'),'false','reopening a board after focus loss starts with a closed menu');
      await page.locator('#pinButton').click();await toggle.click();
      await page.evaluate(()=>window.dispatchEvent(new CustomEvent('work-twin-window-focus',{detail:{focused:false}})));
      assert.ok(await menu.isHidden()&&await page.locator('#appShell').isVisible(),'native blur dismisses just the menu on a pinned board');
      await toggle.click();await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
      assert.ok(await menu.isHidden()&&await page.locator('#appShell').isVisible(),'browser blur dismisses just the menu');
      await page.locator('#pinButton').click();
      const position=()=>page.evaluate(()=>Object.fromEntries(['#appShell','.topbar','#sourcePickerToggle','#sourcePanel','.source-quotas','.filters','#taskList','#codexSummary','#agSummary'].map(selector=>{
        const {x,y,width,height}=document.querySelector(selector).getBoundingClientRect();return [selector,{x,y,width,height}];
      })));
      const availableLayout=await position();
      const layoutKey=`${lang}-${width}-${dpr}x`,layout=layouts[layoutKey]={available:availableLayout,quotaHeight:{all:allQuotaHeight},quotaTypography,quotaSurface,topbarSpacing,strokes:{all:dualStrokes}};
      feed.health.usage.weekly={...knownWeekly,remaining_percent:100};await page.evaluate(()=>refresh());
      assert.equal(await page.locator('#codexQuotaValue').textContent(),'100%');
      await assertAgReadings(page,agAmounts);
      await assertQuotaStrip(page);
      feed.health.usage.weekly={...knownWeekly,remaining_percent:99.9};
      feed.antigravity.quota={...quota,groups:quota.groups.map(g=>({...g,windows:g.windows.map(w=>({...w,remaining_percent:99.99}))}))};
      await page.evaluate(()=>refresh());
      assert.equal(await page.locator('#codexQuotaValue').textContent(),'99.9%');
      const longestAgAmounts=agCells.map(()=>'99.99%');
      await assertAgReadings(page,longestAgAmounts);
      await assertQuotaStrip(page);
      await assertPrimaryDates();
      await toggle.blur();await captureHeader('long-values');
      feed.health.usage.weekly={...knownWeekly,remaining_percent:100,refresh_pending:true};
      feed.antigravity.quota={...feed.antigravity.quota,state:'stale'};
      await page.evaluate(()=>refresh());
      assert.equal(await page.locator('#codexQuotaValue').textContent(),'100%');
      assert.equal(await page.locator('#codexQuotaValue').getAttribute('data-state'),'stale');
      assert.match(await page.locator('#codexSummary').innerText(),pick(/上次/,/Last/i));
      await assertAgReadings(page,longestAgAmounts);
      assert.deepEqual(await Promise.all(agCells.map(({value})=>page.locator(`#${value}`).getAttribute('data-state'))),agCells.map(()=>'stale'),'each cached weekly and five-hour reading keeps its last-known state');
      assert.match(await page.locator('#agSummary').innerText(),pick(/上次/,/Last/i));
      await assertUnavailablePrimaryDates();
      await assertQuotaStrip(page);
      feed.health.usage.weekly={...knownWeekly};
      feed.antigravity.quota={...quota,groups:quota.groups.map(g=>({...g,windows:g.windows.filter(w=>w.label==='weekly').map(w=>g.label.startsWith('Claude')?{...w,remaining_percent:0}:w)}))};
      await page.evaluate(()=>refresh());
      await assertAgReadings(page,['—','7%','—','0%']);
      await assertAgResets(page,[null,resetAt(48),null,resetAt(96)],{includeDate:true});
      assert.equal(await page.locator('#agClaudeGptWeekly').getAttribute('data-state'),'fresh','a confirmed weekly zero remains distinct from the missing short-window reading');
      await assertQuotaStrip(page);
      await captureHeader('weekly-only');
      feed.antigravity.quota=quota;
      const originalThreads=feed.threads;
      const extra=Array.from({length:11},(_,i)=>task(`codex-running-${i}`,'codex',`Demo running ${i}`,'running','Synthetic running'));
      const waiting=Array.from({length:2},(_,i)=>task(`codex-waiting-${i}`,'codex',`Demo waiting ${i}`,'running','Synthetic waiting',{
        latest_turn_id:'qa-turn',input_request:{pending:true,available:true,observed_at:now,turn_id:'qa-turn',count:1},
      }));
      feed.threads=[...originalThreads,...extra,...waiting];
      await page.evaluate(()=>refresh());
      await assertQuotaStrip(page);
      assert.ok(await page.locator('#taskList [data-status=waiting]').count()>=2,'reply tasks remain visible in the task area');
      feed.threads=originalThreads;
      feed.antigravity.quota={state:'unavailable',groups:[]};
      await page.evaluate(()=>refresh());
      await assertAgReadings(page,unavailableAmounts);
      await assertAgResets(page,unavailableResets);
      assert.equal(await page.locator('.quota-period-guide span:last-child').isVisible(),true,'unknown quota remains labeled by its shared period when tasks are synced');
      assert.equal(await page.locator('[data-thread-id="ag:a"]').isVisible(),true,'quota loss preserves synced tasks');
      await assertQuotaStrip(page);
      feed.threads=originalThreads.filter(t=>t.provider==='codex');
      feed.antigravity={state:'unavailable',quota};
      await page.evaluate(()=>refresh());
      await assertAgReadings(page,agAmounts);
      await assertAgResets(page,agDates);
      assert.equal(await page.locator('.quota-period-guide span:last-child').isVisible(),true,'known quota keeps its shared period when tasks are unavailable');
      await assertQuotaStrip(page);
      feed.antigravity={state:'unavailable',quota:{state:'unavailable',groups:[]}};
      await page.evaluate(()=>refresh());
      assert.equal(await page.locator('.task-button').count(),2);
      assert.ok(await scopeIsSelected(page,'all'));
      await assertTopbar(page);
      await assertAgReadings(page,unavailableAmounts);
      await assertQuotaStrip(page);await assertUsableBoard(page);
      layout.unsynced=await position();
      assert.ok(Math.abs(availableLayout['#taskList'].y-layout.unsynced['#taskList'].y)<=1,`pending data keeps the list start steady: ${JSON.stringify(layout)}`);
      feed.threads=[];feed.health.app_server='offline';feed.health.usage.weekly={...knownWeekly,available:false,remaining_percent:null};
      await page.evaluate(()=>refresh());
      await assertAgReadings(page,unavailableAmounts);
      assert.equal(await page.locator('#codexQuotaValue').textContent(),'—');
      await assertUnavailablePrimaryDates();
      await assertQuotaStrip(page);
      diagnosticFeed={...diagnostics,score:null};await page.evaluate(()=>refreshDiagnostics());
      await page.waitForFunction(()=>document.querySelector('#healthBadgeValue').textContent==='—');
      await toggle.blur();
      await assertTopbar(page);await captureHeader('unavailable');
      await assertHealthReading(page,'—');
      diagnosticFeed=diagnostics;await page.evaluate(()=>refreshDiagnostics());
      await page.waitForFunction(()=>document.querySelector('#healthBadgeValue').textContent==='96');
      const empty=await page.locator('#taskList .empty-note').evaluate(e=>{
        const range=document.createRange();range.selectNodeContents(e);
        const text=range.getBoundingClientRect(),list=e.parentElement.getBoundingClientRect();
        return {text:e.textContent,visible:text.height>0&&text.top>=list.top&&text.bottom<=list.bottom};
      });
      assert.ok(empty.visible,`the empty board fits its complete sync message: ${JSON.stringify(empty)}`);
      layout.empty=await position();
      feed.health.app_server='online';feed.health.usage.weekly={...knownWeekly};feed.antigravity={state:'available',quota};
      feed.threads=[originalThreads[0]];
      await page.evaluate(()=>refresh());
      layout.short=await position();
      assert.equal(await page.locator('.task-button').count(),1);
      assert.ok(layout.empty['#appShell'].height<layout.short['#appShell'].height&&layout.short['#appShell'].height<page.viewportSize().height,'the board uses only the space needed for an empty or short feed');
      const shortRemainder=await page.locator('#taskList').evaluate(e=>e.getBoundingClientRect().bottom-e.lastElementChild.getBoundingClientRect().bottom-parseFloat(getComputedStyle(e).paddingBottom));
      assert.ok(shortRemainder>=-.01&&shortRemainder<=1.01,`short feed leaves only the intended bottom padding: ${shortRemainder}px`);
      feed.threads=[...originalThreads,...Array.from({length:6},(_,i)=>task(`codex-extra-${i}`,'codex',`${pick('演示任务','Demo task')} ${i+1}`,'running',pick('正在核对功能状态','Checking feature status')))];
      await page.evaluate(()=>refresh());
      const list=page.locator('#taskList'),desktopHeight=900,shortViewportHeight=page.viewportSize().height;
      await page.setViewportSize({width,height:desktopHeight});
      layout.tall=await position();
      assert.ok(layout.tall['#appShell'].height>shortViewportHeight&&layout.tall['#appShell'].height<desktopHeight,'the window grows beyond the previous cap to fit more tasks');
      const tallContent=await list.evaluate(e=>({overflow:e.scrollHeight-e.clientHeight,bottomGap:e.getBoundingClientRect().bottom-e.lastElementChild.getBoundingClientRect().bottom-parseFloat(getComputedStyle(e).paddingBottom)}));
      assert.ok(tallContent.overflow<=1&&Math.abs(tallContent.bottomGap)<=1,`every task fits in the content-sized tall board: ${JSON.stringify(tallContent)}`);
      await page.setViewportSize({width,height:shortViewportHeight});
      layout.full=await position();
      assert.equal(layout.full['#appShell'].height,shortViewportHeight,'the busy board fits the smaller viewport');
      assert.ok(layout.full['#taskList'].height>=175,`compact chrome preserves space for busy tasks: ${JSON.stringify(layout.full)}`);
      await capture('full');
      const scrolled=await list.evaluate(e=>{
        const chrome=document.querySelector('.topbar'),chromeTop=chrome.getBoundingClientRect().top;
        e.scrollTop=e.scrollHeight;
        const list=e.getBoundingClientRect(),last=e.querySelector('.task-button:last-child').getBoundingClientRect();
        const result=e.scrollTop>0&&last.top>=list.top&&last.bottom<=list.bottom&&chrome.getBoundingClientRect().top===chromeTop;
        return result;
      });
      assert.ok(scrolled,'the last task scrolls fully into view without moving the chrome');
      const endScroll=await list.evaluate(e=>e.scrollTop);
      await page.evaluate(()=>syncBoardSize());
      assert.deepEqual(await position(),layout.full,'scrolling and remeasuring retain the board and toolbar geometry');
      assert.equal(await list.evaluate(e=>e.scrollTop),endScroll,'board remeasurement preserves the current scroll position');
      await list.evaluate(e=>{e.scrollTop=0;});
      feed.threads=originalThreads;await page.evaluate(()=>refresh());
      await selectScope(page,'codex');
      const codexSummary=page.locator('#codexSummary');
      const weeklyToggle=page.locator('#quotaResetToggle'),weeklyValue=page.locator('#weeklyRemaining');
      assert.ok(await scopeIsSelected(page,'codex'));
      assert.equal(await page.locator('#agSummary').isHidden(),true);
      assert.equal(await page.locator('.task-button').count(),2);
      assert.equal(await cx.isVisible(),true);assert.equal(await read.isVisible(),true);
      assert.equal(await cx.getAttribute('data-status'),'running');assert.equal(await read.getAttribute('data-status'),'unread');
      assert.ok(await codexSummary.isHidden()&&await page.locator('#quotaDetails').isVisible(),'single-source account preview is visible immediately');
      assert.ok(await page.locator('#quotaResetWindows').isHidden());assert.equal(await weeklyToggle.getAttribute('aria-controls'),'quotaResetWindows');
      assert.equal(await weeklyValue.innerText(),'94%');
      assert.equal(await page.locator('#resetCardCount').innerText(),'2');
      topbarSpacing.codex=await assertTopbar(page);layout.quotaHeight.codex=await assertQuotaStrip(page,'codex',quotaTypography);await assertUsableBoard(page);
      quotaSurface.codex=await assertQuotaPaint(page,await capture('codex-only',true));
      await page.locator('#runtimeHealthToggle').focus();await page.keyboard.press('Tab');
      assert.ok(await weeklyToggle.evaluate(e=>document.activeElement===e&&e.matches(':focus-visible')),'weekly amount follows health in keyboard navigation');
      await page.keyboard.press('Enter');
      assert.equal(await weeklyToggle.getAttribute('aria-expanded'),'true');assert.equal(await page.locator('#quotaDetails').isVisible(),true);
      assert.equal(await page.locator('#creditBalanceValue').textContent(),'123.45');
      assert.ok(await page.locator('#quotaResetWindows').isVisible(),'one expansion shows Codex reset times');
      assert.equal(await page.locator('#quotaDetails [aria-controls=quotaResetWindows]').count(),0,'Codex reset times have no secondary switch in source details');
      assert.deepEqual(await page.locator('#quotaResetWindows time').evaluateAll(times=>times.map(n=>n.dateTime)),[resetAt(24),resetAt(6000/3600)]);
      await captureHeader('codex-expanded');
      const expiry=page.locator('#resetCardDetails');
      assert.ok(!await expiry.evaluate(e=>e.open),'reset-card expiry remains separate from quota windows');
      await expiry.locator('summary').click();
      assert.ok(await expiry.evaluate(e=>e.open));
      assert.equal(await expiry.locator('li:visible').count(),2);
      assert.ok(await page.locator('#quotaResetWindows').isVisible(),'the independent card expiry disclosure keeps quota reset times visible');
      await expiry.locator('summary').click();
      const savedWindows=feed.health.usage.details.windows;
      feed.health.usage.weekly={...knownWeekly,resets_at:now+25*3600};
      feed.health.usage.details.windows=savedWindows.map(w=>w.window_minutes===10080?{...w,resets_at:now+25*3600}:w);
      await page.evaluate(()=>refresh());
      assert.ok(await page.locator('#quotaResetWindows').isVisible(),'Codex detail stays open across a feed refresh');
      await assertResetReading(page.locator('#quotaResetWindows time').first(),resetAt(25));
      feed.health.usage.weekly={...knownWeekly};feed.health.usage.details.windows=savedWindows;await page.evaluate(()=>refresh());
      await assertQuotaStrip(page,'codex');await assertUsableBoard(page);
      await selectScope(page,'codex');
      assert.ok(await page.locator('#quotaDetails').isVisible(),'reselecting the current source keeps its expanded details');
      await weeklyToggle.focus();
      await page.keyboard.press('Space');
      assert.equal(await weeklyToggle.getAttribute('aria-expanded'),'false');assert.equal(await page.locator('#quotaResetWindows').isHidden(),true);
      assert.ok(await page.locator('#creditBalanceValue').isVisible()&&await page.locator('#resetCardCount').isVisible());
      assert.equal(await weeklyToggle.evaluate(e=>document.activeElement===e),true,'quota disclosure keeps keyboard focus');
      feed.health.usage.weekly={...knownWeekly,remaining_percent:99.9};await page.evaluate(()=>refresh());
      assert.equal(await weeklyValue.innerText(),'99.9%');topbarSpacing.codexLongest=await assertTopbar(page);
      feed.health.usage.weekly={...knownWeekly,remaining_percent:0};await page.evaluate(()=>refresh());
      assert.equal(await weeklyValue.innerText(),'0%');
      assert.equal(await page.locator('#weeklyQuota').getAttribute('data-state'),'low');
      await assertQuotaStrip(page,'codex');
      feed.health.usage.weekly={...knownWeekly,resets_at:now-60};await page.evaluate(()=>refresh());
      assert.equal(await weeklyValue.innerText(),'—');
      feed.health.usage.weekly={...knownWeekly,available:false,remaining_percent:null};await page.evaluate(()=>refresh());
      assert.equal(await weeklyValue.innerText(),'—');
      assert.equal(await page.locator('#weeklyQuota').getAttribute('data-state'),'unknown');
      await assertQuotaStrip(page,'codex');await assertUsableBoard(page);
      feed.health.usage.weekly={...knownWeekly};await page.evaluate(()=>refresh());
      await selectScope(page,'all');assert.equal(await page.locator('.task-button').count(),4);
      assert.ok(await scopeIsSelected(page,'all'));
      const agSummary=page.locator('#agSummary');
      assert.equal(await agSummary.isVisible(),true);
      for(const [summary,details] of [[codexSummary,'#quotaDetails'],[agSummary,'#agDetails']]){
        const clickPadding=async()=>{
          // Probe the source card’s current padding in both disclosure states.
          const {width,height}=await summary.boundingBox();
          await summary.click({position:{x:Math.round(width/2),y:height-4}});
        };
        assert.equal(await summary.getAttribute('aria-expanded'),'false');
        await clickPadding();assert.ok(await page.locator(details).isVisible(),'blank padding opens quota details');
        assert.equal(await summary.getAttribute('aria-expanded'),'true');
        await clickPadding();assert.ok(await page.locator(details).isHidden(),'blank padding closes quota details');
        assert.equal(await summary.getAttribute('aria-expanded'),'false');
      }
      await toggle.focus();
      await tabToSummary(page,codexSummary);
      assert.ok(await codexSummary.evaluate(e=>e.matches(':focus-visible')));
      await page.keyboard.press('Enter');assert.ok(await page.locator('#quotaDetails').isVisible());
      await page.keyboard.press('Tab');
      assert.ok(await agSummary.evaluate(e=>e===document.activeElement&&e.matches(':focus-visible')));
      await page.keyboard.press('Space');
      assert.equal(await agSummary.getAttribute('aria-expanded'),'true');
      assert.ok(await page.locator('#quotaDetails').isHidden());
      const agDetail=page.locator('#agDetails'),observation=agDetail.locator('.ag-observation'),detailStatus=agDetail.locator('#agQuotaStatus');
      const quotaGrid=agDetail.locator('#agQuotaTable');
      const cell=(group,cycle)=>quotaGrid.locator(`tbody tr[data-group="${group}"] td[data-window="${cycle}"]`);
      const agGroups=['gemini','claude-gpt'],agWindows=['weekly','5h'];
      const expandValues=async()=>Promise.all(agGroups.flatMap(group=>agWindows.map(async cycle=>(await cell(group,cycle).locator('.ag-model-value').textContent()).trim())));
      const expandedResets=()=>agGroups.flatMap(group=>agWindows.map(cycle=>cell(group,cycle).locator('.ag-model-reset')));
      assert.equal(await agDetail.isVisible(),true);
      assert.deepEqual(await quotaGrid.locator('tbody tr[data-group]').evaluateAll(rows=>rows.map(n=>n.dataset.group)),agGroups);
      const [weeklyHeading,shortHeading]=(await quotaGrid.locator('thead th').allTextContents()).slice(-2).map(s=>s.trim());
      assert.match(weeklyHeading,pick(/周/,/^Weekly$/i));assert.match(shortHeading,/^5\s*(?:h(?:ours?)?|小时)$/i);
      assert.deepEqual(await expandValues(),['7%','90%','64%','35%']);
      assert.match(await observation.textContent(),pick(/^Antigravity CLI 自动同步 · 最后同步 /,/^Antigravity CLI auto-sync · Synced /));
      assert.ok((await observation.boundingBox()).height<=30,'quota provenance and local timestamp fit within two lines');
      assert.equal(await observation.locator('time').getAttribute('datetime'),stamp);
      assert.equal(await detailStatus.isHidden(),true);
      assert.equal(await agDetail.locator('details,summary').count(),0,'one expansion shows AG values and reset times');
      await Promise.all(expandedResets().map((node,i)=>assertResetReading(node,[resetAt(48),resetAt(2),resetAt(96),resetAt(3)][i])));
      layout.expanded=await assertAgOpenGeometry(page);
      await assertUsableBoard(page);
      if(lang==='en')assert.doesNotMatch(await agDetail.innerText(),/\p{Script=Han}/u,'English quota detail uses localized copy');
      await captureHeader('expanded-focus');
      await agSummary.blur();
      quotaSurface.expanded=await assertQuotaPaint(page,await capture('expanded',true));
      await agSummary.focus();
      const postsBeforePoll=calls.length;
      const pollsBefore=feedPolls;
      const agPolledAmounts=['89%','7%','35%','63%'],agPolledDates=[4,48,3,100].map(resetAt);
      feed.antigravity.quota={...quota,observed_at:new Date((now+4)*1000).toISOString(),groups:quota.groups.map(g=>({...g,windows:g.windows.map(w=>{
        if(g.label.startsWith('Gemini')&&w.label==='5h')return {...w,remaining_percent:89,resets_at:agPolledDates[0]};
        if(g.label.startsWith('Claude')&&w.label==='weekly')return {...w,remaining_percent:63,resets_at:agPolledDates[3]};
        return w;
      })}))};
      await page.clock.runFor(5400);
      await page.waitForFunction(()=>document.querySelector('#agGemini5h').textContent.trim()==='89%'&&document.querySelector('#agClaudeGptWeekly').textContent.trim()==='63%');
      assert.ok(feedPolls>pollsBefore,'the real periodic threads poll updates both short and weekly readings');
      assert.deepEqual(await expandValues(),['7%','89%','63%','35%']);
      await Promise.all(expandedResets().map((node,i)=>assertResetReading(node,[agPolledDates[1],agPolledDates[0],agPolledDates[3],agPolledDates[2]][i])));
      await assertAgReadings(page,agPolledAmounts);
      await assertAgResets(page,agPolledDates,{includeDate:true});
      assert.equal(await agSummary.getAttribute('aria-expanded'),'true','quota details stay open when polling changes the data');
      assert.ok(await agSummary.evaluate(e=>e===document.activeElement),'the polling update preserves quota disclosure focus');
      assert.equal(calls.length,postsBeforePoll,'regular polling carries reset updates without a secondary request');
      await assertUsableBoard(page);
      await agSummary.press('Space');
      await page.clock.runFor(5100);
      assert.ok(await agDetail.isHidden(),'closed details stay closed on polls');
      await assertAgResets(page,agPolledDates);
      await agSummary.click();
      feed.antigravity.quota={...quota,groups:[...quota.groups,{label:'Argon',windows:[{label:'weekly',remaining_percent:null,resets_at:null}]}]};
      await page.evaluate(()=>refresh());
      assert.equal(await quotaGrid.locator('tbody tr').count(),3);
      assert.match(await quotaGrid.locator('tbody tr').last().innerText(),/Argon/);
      assert.deepEqual(await expandValues(),['7%','90%','64%','35%']);
      feed.antigravity.quota={...quota,source:'desktop_models'};
      await page.evaluate(()=>refresh());
      assert.match(await observation.textContent(),pick(/^客户端设置页 · 最后同步 /,/^Desktop settings · Synced /));
      assert.equal(await observation.locator('time').getAttribute('datetime'),stamp);
      const incomplete={...quota,groups:quota.groups.map(g=>({...g,windows:g.windows.filter(w=>!g.label.startsWith('Gemini')||w.label!=='5h').map(w=>g.label.startsWith('Claude')&&w.label==='5h'?{...w,remaining_percent:0}:w)}))};
      feed.antigravity.quota=incomplete;await page.evaluate(()=>refresh());
      await assertAgReadings(page,['—','7%','0%','64%']);
      await assertAgResets(page,[null,agDates[1],agDates[2],agDates[3]],{includeDate:true});
      assert.equal(await page.locator('#agClaudeGpt5h').getAttribute('data-state'),'fresh');
      assert.deepEqual(await expandValues(),['7%','—','64%','0%']);
      await assertQuotaStrip(page);
      const stale={...incomplete,state:'stale',reason:'cli_network_unavailable'};
      feed.antigravity.quota=stale;await page.evaluate(()=>refresh());
      assert.match(await agSummary.getAttribute('aria-label'),pick(/上次/,/Last/i));
      assert.equal(await observation.locator('time').getAttribute('datetime'),stamp);
      assert.match(await detailStatus.textContent(),pick(/自动重试/,/retry automatically/));
      await assertAgReadings(page,['—','7%','0%','64%']);
      await assertAgResets(page,unavailableResets);
      assert.equal(await page.locator('#agClaudeGpt5h').getAttribute('data-state'),'stale');
      assert.deepEqual(await expandValues(),['7%','—','64%','0%'],'a stale snapshot preserves a measured zero');
      await assertQuotaStrip(page);layout.staleExpanded=await assertAgOpenGeometry(page,{allowTaskScroll:true});
      layout.staleExpanded.board=(await page.locator('#appShell').boundingBox()).height;
      assert.ok(layout.staleExpanded.board<=page.viewportSize().height,'long stale detail messages stay within the work area');
      await capture('stale-cli');
      await agSummary.click();
      assert.ok(await agDetail.isHidden()&&(await page.locator('#appShell').boundingBox()).height<layout.staleExpanded.board,'closing exceptional details shrinks the frame');
      await agSummary.click();
      feed.antigravity.quota={...stale,groups:stale.groups.map(g=>({...g,windows:g.windows.map(w=>w.remaining_percent===0||g.label.startsWith('Gemini')&&w.label==='weekly'?{...w,resets_at:resetAt(-1)}:w)}))};
      await page.evaluate(()=>refresh());
      await assertAgReadings(page,['—','—','—','64%']);
      await assertAgResets(page,unavailableResets);
      await assertResetReading(cell('claude-gpt','5h').locator('.ag-model-reset'),null);
      await assertResetReading(cell('gemini','weekly').locator('.ag-model-reset'),null);
      assert.deepEqual(await expandValues(),['—','—','64%','—'],'an expired cached period becomes unknown independently for each model and window');
      feed.antigravity.quota={state:'unavailable',source:'agy_cli',reason:'cli_signed_out',groups:[]};
      await page.evaluate(()=>refresh());
      assert.match(await observation.textContent(),pick(/尚未同步/,/No sync yet/));
      assert.equal(await observation.locator('time').count(),0);
      assert.equal(await detailStatus.textContent(),pick('请登录 Antigravity CLI，再点击金币重试。','Sign in to Antigravity CLI, then click the coin to retry.'));
      assert.deepEqual(await expandValues(),['—','—','—','—'],'the four positions distinguish wholly unknown quota from a measured zero');
      await assertAgReadings(page,unavailableAmounts);
      await assertAgResets(page,unavailableResets);
      await capture('signed-out');
      feed.antigravity.quota={state:'unavailable',groups:[]};await page.evaluate(()=>refresh());
      assert.match(await detailStatus.textContent(),pick(/暂未获取到模型额度/,/Model quota is not available yet/));
      offline=true;await page.evaluate(()=>refresh());
      assert.doesNotMatch(await agSummary.getAttribute('aria-label'),pick(/上次/,/Last known/i),'a local disconnect without any reading is not a stale quota');
      assert.match(await detailStatus.textContent(),pick(/本地连接暂时中断/,/local Monkex connection was interrupted/));
      offline=false;
      feed.antigravity.quota={state:'unavailable',source:'desktop_models',reason:'quota_panel_unavailable',groups:[]};
      await page.evaluate(()=>refresh());
      assert.match(await detailStatus.textContent(),/Models/);
      feed.antigravity.quota=quota;await page.evaluate(()=>refresh());
      await agSummary.click();assert.ok(await page.locator('#agDetails').isHidden());
      await codexSummary.click();assert.equal(await page.locator('#quotaDetails').isVisible(),true);
      assert.equal(await page.locator('#creditBalanceValue').textContent(),'123.45');assert.equal(await page.locator('#agDetails').isVisible(),false);
      await selectScope(page,'antigravity');assert.equal(await page.locator('.task-button').count(),3);
      assert.ok(await scopeIsSelected(page,'antigravity'));
      topbarSpacing.antigravity=await assertTopbar(page);layout.quotaHeight.antigravity=await assertQuotaStrip(page,'antigravity',quotaTypography);
      quotaSurface.antigravity=await assertQuotaPaint(page,await capture('antigravity-only',true));
      const idle=page.locator('[data-thread-id="ag:old"]');assert.equal(await idle.getAttribute('data-status'),'idle');
      await page.locator('#quotaCoinButton').click();assert.ok(quotaRefresh>=2);assert.ok(!calls.includes('/api/refresh'));
      feed.health.app_server='offline';feed.antigravity.quota={...quota,state:'stale'};await page.evaluate(()=>refresh());
      await ag.focus();await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');
      const focused=await frame(ag);
      assert.deepEqual(focused.edges,a.edges);assert.equal(focused.shadow,a.shadow);assert.equal(focused.outline,'solid');
      await ag.click();assert.ok(calls.includes('/api/threads/ag:a/open'));assert.ok(!calls.some(p=>p.endsWith('/ack')));
      assert.match(await agSummary.innerText(),pick(/上次/,/Last/i));
      failOpen=true;await idle.click();await page.locator('#systemBanner').waitFor();
      assert.match(await page.locator('#systemBanner').textContent(),lang==='en'?/not recorded/:/不计入打开记录/);
      offline=true;await page.evaluate(()=>refresh());
      assert.equal(await ag.getAttribute('data-status'),'pending');assert.ok(await ag.isDisabled());
      offline=false;await page.evaluate(()=>refresh());assert.equal(await ag.getAttribute('data-status'),'running');assert.ok(await ag.isEnabled());
      feed.antigravity.quota={state:'unavailable',groups:[]};
      // Drain a poll that may have started before the fixture changed.
      await page.evaluate(async()=>{await state.refreshPromise;await refresh();});
      await assertAgReadings(page,unavailableAmounts);
      await page.reload();await page.locator('[data-thread-id="ag:a"]').waitFor();
      assert.ok(await scopeIsSelected(page,'antigravity'));
      await selectScope(page,'codex');
      feed.health.app_server='online';feed.antigravity.state='unavailable';await page.evaluate(()=>refresh());
      assert.equal(await page.locator('#connectionDot').getAttribute('data-connected'),'true');assert.equal(await page.locator('.task-button[data-origin=antigravity]').count(),0);
      await toggle.click();delete feed.antigravity;feed.threads=originalThreads.filter(t=>t.provider==='codex');await page.evaluate(()=>refresh());
      assert.ok(await toggle.isHidden()&&await menu.isHidden()&&await weeklyToggle.isVisible(),'Codex-only feed hides the picker and keeps the original weekly quota');
      assert.equal(await page.evaluate(()=>localStorage.getItem('monkex-source-scope')),'codex','missing companion data preserves the selected source for its return');
      feed.antigravity={state:'available',quota};await page.evaluate(()=>refresh());
      assert.ok(await toggle.isVisible()&&await scopeIsSelected(page,'codex'),'companion return restores the saved selection');
      feed.provider={id:'workbuddy',label:'WorkBuddy'};feed.threads=[];await page.evaluate(()=>refresh());
      assert.ok(await toggle.isHidden()&&await menu.isHidden()&&await weeklyToggle.isHidden(),'WorkBuddy keeps its own toolbar without the source picker');
      assert.deepEqual(errors,[]);await page.close();
      console.log(`${layoutKey}: strip ${layout.full['.source-quotas'].height}px, full-board task list ${layout.full['#taskList'].height}px, expanded details ${layout.expanded.detailsHeight}px, expanded task list ${layout.expanded.listHeight}px.`);
    }
    fs.writeFileSync(path.join(out,'layout.json'),JSON.stringify(layouts,null,2)+'\n');
    console.log('PASS: model rows, original single-source views, live refresh, unknown and zero, and adaptive task room at 300/344px (1× and 2×).');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
