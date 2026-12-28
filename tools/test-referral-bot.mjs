import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {webcrypto,randomUUID} from 'node:crypto';
const ts=(await import(process.env.TS_MODULE||'typescript')).default;
const bot=await readFile(new URL('../supabase/functions/telegram-bot/index.ts',import.meta.url),'utf8');
const take=(a,b)=>{const i=bot.indexOf(a);assert.ok(i>=0,a);return bot.slice(i,bot.indexOf(b,i));};
const source=take('/* ---------- Личная реферальная программа','async function adminCallback')+take('async function startKb(','// Длина строки');
let cfg={enabled:false,pro_days:3,pct:10,updated_at:'v1'},writes=0,views=[],calls=[],capturedAnswer='',pending=null,state=new Map(),paidWrites=0,beginResult='challenge';
const stats={invited:2,verified:1,registered:1,days:3,payers:1,rub:49,stars:25,held_rub:9,held_stars:5,paid_rub:0,paid_stars:0};
const result=(data)=>({data,error:null});
const admin={
 from(name){
  if(name==='referral_config')return{select:()=>({eq:()=>({maybeSingle:async()=>result(cfg)})}),update:p=>({eq:()=>({eq:(key,v)=>({select:()=>({maybeSingle:async()=>{if(v!==cfg.updated_at)return result(null);cfg={...cfg,...p};writes++;return result({singleton:true});}})})})})};
  if(name==='referral_invites')return{select:(fields,opts)=>opts?.head?{count:1,error:null,not:()=>({count:1,error:null})}:{eq:()=>({maybeSingle:async()=>result(pending)})}};
  if(name==='referral_links')return{select:(fields,opts)=>opts?.head?{count:1,error:null}:{eq:()=>({maybeSingle:async()=>result({tg_id:10})})}};
  throw Error('unexpected '+name);
 },
 async rpc(name,args){calls.push([name,args]);if(name==='referral_begin'){pending={challenge_salt:args.p_salt,verified_at:null};return result(beginResult);}
 if(name==='referral_verify'){const init=calls.findLast(c=>c[0]==='referral_begin')[1];return result(args.p_hash===init.p_hash&&args.p_salt===init.p_salt?'ok':'wrong');}
 if(name==='referral_resolve')return result(args.p_code==='a'.repeat(10)?'a'.repeat(32):null);
 if(name==='referral_link')return result('a'.repeat(32));if(name==='referral_stats')return result(stats);
 if(name==='referral_reconcile')return result({registrations:0,commissions:0});
 if(name==='referral_record_payout'){paidWrites++;return result({ok:true});}
 throw Error(name);
 }
};
const kb=rows=>({inline_keyboard:rows}),esc=s=>s.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const context=vm.createContext({ADMIN_ID:1,DAY:86400000,TOKEN:'fake',SUPPORT:'https://t.me/support',SUB_GATE:false,admin,crypto:{getRandomValues:webcrypto.getRandomValues.bind(webcrypto),subtle:webcrypto.subtle,randomUUID},
  SERVICE:'fake',APP:'https://example.invalid/',CHANNEL:'@channel',wbtn:(_cfg,key,opts)=>({text:key,...opts}),usefulCfg:async()=>({}),usefulShown:()=>[],userOfTg:async()=>null,trialFree:async()=>true,
  TextEncoder,Uint8Array,Uint32Array,FormData,Blob,AbortSignal,console,esc,kb,appBtn:()=>({text:'Open',url:'https://example.invalid'}),adminBtn:(text,callback_data,style)=>({text,callback_data,style}),
  toMenu:()=>kb([]),show:async(...a)=>views.push(a),menuScreen:async(...a)=>views.push(a),send:async(...a)=>views.push(a),tg:async(...a)=>views.push(a),
  stGet:async(k,d)=>state.get(k)??d,stSet:async(k,v)=>state.set(k,v),stTake:async k=>{let v=state.get(k);state.delete(k);return v;},rowsAll:async()=>[],isSubscribed:async()=>true,subPrompt:async()=>{},sendWelcome:async(...a)=>views.push(['welcome',...a]),background:p=>p,
  renderer:async()=>({Resvg:class {constructor(svg){capturedAnswer=[...svg.matchAll(/font-size="75" fill="[^"]+">([A-Z2-9])<\/text>/g)].map(m=>m[1]).join('');assert.equal(capturedAnswer.length,6);}render(){return {asPng:()=>new Uint8Array([0x89,0x50,0x4e,0x47])};}},fonts:[]}),
  fetch:async(url,opt)=>{assert.match(url,/sendPhoto$/);assert.notEqual(opt.body.get('caption').includes(capturedAnswer),true);assert.ok(opt.body.get('photo'));return {json:async()=>({ok:true})};}
});
const transpile=s=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None},reportDiagnostics:true});
const all=transpile(bot);assert.equal(all.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
vm.runInContext(transpile(source).outputText,context);
const cb=(a='',b='')=>context.rfAdminCallback(1,null,a,b);
assert.equal(await context.rfStart(10,'x'.repeat(10)),false);
assert.equal(await context.rfStart(10,'b'.repeat(10)),false);
assert.equal(await context.rfStart(10,'a'.repeat(10)),true);
assert.equal(calls.findLast(c=>c[0]==='referral_begin')[1].p_code,'a'.repeat(32));
const begin=calls.findLast(c=>c[0]==='referral_begin')[1];assert.equal(begin.p_hash.length,64);assert.equal(begin.p_salt.length,32);assert.notEqual(begin.p_hash,capturedAnswer);
assert.equal(await context.rfAnswer({from:{id:10},chat:{id:20},text:capturedAnswer}),false);
assert.equal(await context.rfAnswer({from:{id:10},chat:{id:10},text:'AAAAAA'}),true);
assert.match(views.at(-1)[1],/неверный/);
assert.equal(await context.rfAnswer({from:{id:10,first_name:'A'},chat:{id:10},text:capturedAnswer.toLowerCase()}),true);
assert.equal(views.at(-1)[0],'welcome');
beginResult='ignored';assert.equal(await context.rfStart(10,'a'.repeat(32)),false);
// Existing participant has a stored link, but it no longer keeps the invitation button visible.
assert.equal(await context.rfEnabled(),false);
let menu=await context.startKb(10,{});
assert.ok(!menu.inline_keyboard.flat().some(x=>x.callback_data==='my:ref'));
await context.rfCabinet(10,12,'link');
assert.match(views.at(-1)[2],/Приём новых приглашений приостановлен/);
assert.doesNotMatch(views.at(-1)[2],/r_aaaa|Приглашайте друзей/);
assert.equal(views.at(-1)[3].flat().map(x=>x.callback_data).join(','),'my:ref:balance,my:ref');
await context.rfCabinet(10,12,'balance');
assert.match(views.at(-1)[2],/К выплате сейчас/);
cfg.enabled=true;
assert.equal(await context.rfEnabled(),true);
menu=await context.startKb(10,{});
assert.ok(menu.inline_keyboard.flat().some(x=>x.callback_data==='my:ref'));
await context.rfCabinet(10,12);
assert.match(views.at(-1)[2],/Доступно к выплате/);
assert.match(views.at(-1)[2],/Зарегистрировались/);
assert.doesNotMatch(views.at(-1)[2],/r_aaaa|Комиссия платёжной/);
assert.equal(views.at(-1)[3][0][0].text,'📤 Пригласить друга');
await context.rfCabinet(10,12,'link');assert.match(views.at(-1)[2],/r_aaaaaaaaaa<\/code>/);assert.doesNotMatch(views.at(-1)[2],/a{11}/);
await context.rfCabinet(10,12,'rules');assert.match(views.at(-1)[2],/7 дней/);assert.match(views.at(-1)[2],/300 ₽/);
await context.rfCabinet(10,12,'balance');assert.match(views.at(-1)[2],/К выплате сейчас/);assert.match(views.at(-1)[2],/В ожидании/);
cfg.enabled=false;
await assert.rejects(context.rfAdminCallback(99,null,'toggle',''),/Только владелец/);
await cb('cfg');await context.rfAdminInput(1,'3 99','cfg',cfg.updated_at);assert.equal(writes,0);
await context.rfAdminInput(1,'4 12,5','cfg',cfg.updated_at);assert.equal(cfg.pro_days,4);assert.equal(cfg.pct,12.5);
assert.equal(cfg.enabled,false);
await cb('toggle');assert.equal(cfg.enabled,false);let nonce=state.get('rf_confirm').nonce;
await cb('yes',nonce);assert.equal(cfg.enabled,true);await assert.rejects(cb('yes',nonce));
await cb('payout');await context.rfAdminInput(1,'10 100 rub','payout');assert.equal(paidWrites,0);
await context.rfAdminInput(1,'10 20 rub','payout');assert.equal(paidWrites,0);nonce=state.get('rf_confirm').nonce;
await cb('yes',nonce);assert.equal(paidWrites,1);await assert.rejects(cb('yes',nonce));
assert.match(bot,/a==='ref'\|\|/);
assert.match(bot,/if\(await rfAnswer\(msg\)\)/);
console.log('PASS referral bot: randomized private CAPTCHA image, owner/recipient isolation, hash confirmation, stats, configuration bounds, explicit toggle and payout, duplicate confirmations.');
