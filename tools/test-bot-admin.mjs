import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
const ts = (await import(process.env.TS_MODULE || 'typescript')).default;
const bot=await readFile(new URL('../supabase/functions/telegram-bot/index.ts',import.meta.url),'utf8');
const take=(a,b)=>{const i=bot.indexOf(a);assert.ok(i>=0,a);return bot.slice(i,bot.indexOf(b,i));};
const transpile=s=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None}}).outputText;
const esc=s=>s.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const kb=rows=>({inline_keyboard:rows});
let cfg={title:'Sale',enabled:false,starts_at:null,ends_at:null,m:350,y:2650,rm:490,ry:3990,updated_at:'2026-12-27T22:00:00Z'};
let writes=0,state=new Map(),views=[];
const admin={
 from(name){assert.equal(name,'pro_campaign');return{
   select:()=>({eq:()=>({single:async()=>({data:cfg})})}),
   update(patch){return{eq:()=>({eq:()=>({select:()=>({maybeSingle:async()=>{writes++;cfg={...cfg,...patch,updated_at:'v'+writes};return{data:cfg}}})})})}}
 }}
};
const ctx=vm.createContext({ADMIN_ID:1,admin,RUB:{m:490,y:3990},STARS:{m:350,y:2650},crypto:{randomUUID},esc,kb,stSet:async(k,v)=>state.set(k,v),stGet:async(k,d)=>state.get(k)??d,stTake:async k=>{const v=state.get(k);state.delete(k);return v;},show:async(...a)=>views.push(a)});
vm.runInContext(transpile(take('const adminBtn =','// Все аккаунты')+take('type Campaign =','async function adminCallback')+'\nglobalThis.menu=MENU;'),ctx);
const cb=(a='',b='')=>ctx.campaignCallback(1,null,a,b);
assert.equal(ctx.menu().inline_keyboard[0][0].callback_data,'ca');
await ctx.campaignCallback(2,null,'discount','30');assert.equal(writes,0);
await cb();assert.match(views.at(-1)[2],/Выключена/);
await cb('discount','30');assert.equal(cfg.rm,343);assert.equal(cfg.enabled,false);
await cb('edit','rub');assert.equal(state.get('await').kind,'ca');
await ctx.campaignInput(1,'299 2990','rub',state.get('await').version);assert.equal(cfg.rm,299);assert.equal(cfg.enabled,false);
await cb('edit','end');await ctx.campaignInput(1,'31.02.2027 00:00','end',state.get('await').version);assert.equal(cfg.ends_at,null);
await ctx.campaignInput(1,'08.01.2027 00:00','end',state.get('await').version);assert.equal(cfg.ends_at,'2027-01-07T21:00:00.000Z');
await cb('confirm');assert.equal(cfg.enabled,false);const cancelled=state.get('ca_confirm').nonce;await cb();await assert.rejects(cb('yes',cancelled));
await cb('confirm');const nonce=state.get('ca_confirm').nonce;await cb('yes',nonce);assert.equal(cfg.enabled,true);
await assert.rejects(cb('yes',nonce));await assert.rejects(cb('edit','rub'));
await cb('confirm');await cb('yes',state.get('ca_confirm').nonce);assert.equal(cfg.enabled,false);
console.log('PASS Telegram campaign callbacks: drafts, exact prices, time, owner-only, confirm/cancel, expiration, repeated click');
let tgCalls=[],failRich=false;
const rc=vm.createContext({esc,APP:'https://example.invalid/',tg:async(method,body)=>{tgCalls.push({method,body});return failRich&&method==='sendRichMessage'?{ok:false,description:'unsupported'}:{ok:true};}});
vm.runInContext(transpile(take('const attrEsc =','type Campaign =')+take('function welcomeHtml(','// Кнопка «‹ Назад»')),rc);
const mark=kb([[{text:'A & B',style:'primary',callback_data:'ca:x'},{text:'Открыть',web_app:{url:'https://example.invalid/?p=1&x=2'}}]]);
await rc.show(1,null,'<b>Управление</b>\n\nТекст',mark);
assert.equal(tgCalls.at(-1).method,'sendRichMessage');
let h=tgCalls.at(-1).body.rich_message.html;assert.match(h,/<h2>Управление<\/h2>/);assert.match(h,/<tg-button-row>/);assert.match(h,/style="primary"/);assert.match(h,/A &amp; B/);assert.match(h,/p=1&amp;x=2/);
await rc.show(1,42,'Текст',mark);assert.equal(tgCalls.at(-1).method,'editMessageText');assert.equal(tgCalls.at(-1).body.message_id,42);
failRich=true;await rc.show(1,null,'Текст',mark);assert.equal(tgCalls.at(-1).method,'sendMessage');assert.equal(tgCalls.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data,'ca:x');
assert.equal(rc.welcomeHtml({text:'Hi <X>',entities:[{type:'bold',offset:0,length:2}]}),'<b>Hi</b> &lt;X&gt;');
assert.equal(rc.welcomeHtml({text:'⭐ hello',entities:[{type:'custom_emoji',offset:0,length:1,custom_emoji_id:'123'}]}),'<tg-emoji emoji-id="123">⭐</tg-emoji> hello');
assert.equal(rc.welcomeHtml({text:'a',entities:[{type:'unknown',offset:0,length:1}]}),null);
console.log('PASS RichMessage card HTML, button styles, callback/webapp, fallback, preserved greeting entities');
