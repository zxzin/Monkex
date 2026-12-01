// Serve the production shell with deterministic synthetic providers. No real backend is contacted.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {localWeekStart}=require('../shell/read-play.js');
const shell=fs.realpathSync(path.join(__dirname,'../shell'));
const port=Number(process.env.MONKEX_PREVIEW_PORT||8794);
const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml'};
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Monkex · 合成来源预览</title><style>
body{margin:0;padding:24px;background:#18201c;color:#edf5ec;font:14px system-ui,sans-serif} h1{font-size:20px;margin:0 0 14px}
label{display:inline-flex;align-items:center;gap:6px;margin:0 12px 12px 0}select{font:inherit;padding:4px 8px;border:0;border-radius:5px}iframe{display:block;border:0;width:344px;height:420px}
</style><h1>Monkex · 来源与额度</h1>
<label>宽度 <select id="width"><option>344</option><option>300</option></select></label><label>语言 <select id="lang"><option value="zh">中文</option><option value="en">English</option></select></label>
<iframe id="board" title="合成数据 Monkex 看板"></iframe>
<script>
const width=document.querySelector('#width'),lang=document.querySelector('#lang'),board=document.querySelector('#board');
const params=new URLSearchParams(location.search);
width.value=params.get('width')==='300'?'300':'344';lang.value=params.get('lang')==='en'?'en':'zh';
width.onchange=()=>{board.style.width=width.value+'px';};
lang.onchange=()=>{board.src='/shell/index.html?pet=1&expanded=1&lang='+lang.value;};
width.onchange();lang.onchange();
</script></html>`;
function feed(en){
  const now=Date.now()/1000, stamp=new Date(now*1000).toISOString(),offset=(seconds)=>now+seconds;
  const weeklyReset=offset(7*86400),reset=seconds=>new Date(offset(seconds)*1000).toISOString();
  const task=(id,provider,name,status,extra={})=>({id,provider,name,status,updated_at:now,project_key:'fixture',
    project_label:en?'Demo project':'示例项目',unread:status==='completed',...extra});
  return {provider:{id:'codex',label:'Codex'},observed_at:now,health:{app_server:'online',usage:{
    weekly:{available:true,observed_at:now,remaining_percent:66,resets_at:weeklyReset},
    details:{observed_at:now,credit_balance:{available:true,balance:'123.45'},reset_cards:{available:true,available_count:2,expirations:[{count:2,expires_at:offset(4*86400)}]},windows:[{window_minutes:10080,resets_at:weeklyReset},{window_minutes:300,resets_at:offset(7200)}]}}},
    weekly_harvest:{count:7,week_start:localWeekStart(Date.now())},
    antigravity:{state:'available',quota:{state:'fresh',source:'agy_cli',observed_at:stamp,groups:[
      {label:'Gemini models',windows:[{label:'weekly',remaining_percent:63,resets_at:reset(4*86400)},{label:'5h',remaining_percent:100,resets_at:reset(5400)}]},
      {label:'Claude and GPT models',windows:[{label:'weekly',remaining_percent:23,resets_at:reset(4*86400-1620)}]}
    ]}},threads:[
      task('codex-preview','codex','Monkex','completed'),
      task('ag:preview','antigravity',en?'Check the board layout':'核对看板布局','running',{can_open:true}),
      task('codex-labels','codex',en?'Check translated labels':'检查中英文文案','running'),
      task('ag:guide','antigravity',en?'Review the guide':'核对产品手册','unknown',{can_open:true,unread:null})
    ]};
}
function reply(res,status,type,body){res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store'});res.end(body);}
const json=(res,data,status=200)=>reply(res,status,'application/json; charset=utf-8',JSON.stringify(data));
http.createServer((req,res)=>{
  const {pathname}=new URL(req.url,'http://127.0.0.1:'+port);
  if(pathname==='/')return reply(res,200,mime['.html'],html);
  if(pathname==='/api/events')return reply(res,200,'text/event-stream','event: ready\ndata: {}\n\n');
  if(pathname.includes('/diagnostics'))return json(res,{observed_at:Date.now()/1000,data_state:'current',score:{value:92,grade:'good',confidence:'short_check'},activity:{state:'active'},operational:{state:'active',level:'normal',code:'active'}});
  if(pathname==='/api/antigravity/refresh')return json(res,{ok:true});
  if(['/api/threads','/api/refresh','/api/snapshot','/api/health'].includes(pathname))return json(res,feed(/(?:\?|&)lang=en(?:&|$)/.test(req.headers.referer||'')));
  if(!['GET','HEAD'].includes(req.method)||!pathname.startsWith('/shell/'))return json(res,{error:'Synthetic preview route unavailable'},404);
  try{
    const file=fs.realpathSync(path.resolve(shell,decodeURIComponent(pathname.slice('/shell/'.length))));
    if(!file.startsWith(shell+path.sep)||!fs.statSync(file).isFile())return json(res,{error:'Synthetic asset unavailable'},404);
    return reply(res,200,mime[path.extname(file)]||'application/octet-stream',req.method==='GET'?fs.readFileSync(file):undefined);
  }catch{return json(res,{error:'Synthetic asset unavailable'},404);}
}).listen(port,'127.0.0.1',()=>console.log('Monkex synthetic preview: http://127.0.0.1:'+port+'/'));
