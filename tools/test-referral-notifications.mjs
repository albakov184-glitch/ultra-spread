import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const ts=(await import(process.env.TS_MODULE||'typescript')).default;
const bot=await readFile(new URL('../supabase/functions/telegram-bot/index.ts',import.meta.url),'utf8');
const start=bot.indexOf("const RF_NOTIFY_SINCE="),end=bot.indexOf("async function rfReconcile(",start);assert.ok(start>0&&end>start);
const saved=new Map(),calls=[];
let response={ok:true};
const admin={from(name){assert.equal(name,'bot_state');return{
 select:()=>({eq:(col,k)=>({maybeSingle:async()=>({data:saved.has(k)?{value:saved.get(k)}:null,error:null})})}),
 insert:async({key,value})=>{if(saved.has(key))return{error:{code:'23505'}};saved.set(key,value);return{error:null};},
 delete:()=>({eq:async(col,k)=>{saved.delete(k);return{};}})
};}};
const ctx=vm.createContext({admin,DAY:86400000,Date,console,rfRub:v=>v+' ₽',rfStars:v=>v+' ⭐',
  tg:async(method,body)=>{calls.push(body);return response;},kb:rows=>({inline_keyboard:rows}),stSet:async(k,v)=>saved.set(k,v),rowsAll:async()=>[]});
vm.runInContext(ts.transpileModule(bot.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None}}).outputText,ctx);
const e={key:'verify:one',tg:123,at:'2026-12-28T00:00:00Z',text:'Referral'};
await Promise.all([ctx.rfNotifyOnce(e),ctx.rfNotifyOnce(e),ctx.rfNotifyOnce(e)]);assert.equal(calls.length,1);assert.equal(calls[0].chat_id,123);assert.equal(saved.get('rfn:verify:one').state,'sent');
await ctx.rfNotifyOnce(e);assert.equal(calls.length,1);
saved.set('rfmute:123',true);await ctx.rfNotifyOnce({...e,key:'register:two'});assert.equal(calls.length,1);assert.equal(saved.get('rfn:register:two').state,'muted');
saved.set('rfmute:123',false);await ctx.rfNotifyOnce({...e,key:'register:two'});assert.equal(calls.length,1);
response={ok:false,error_code:429};await ctx.rfNotifyOnce({...e,key:'pay:three'});assert.equal(saved.has('rfn:pay:three'),false);
response={ok:true};await ctx.rfNotifyOnce({...e,key:'pay:three'});assert.equal(saved.get('rfn:pay:three').state,'sent');
response=null;await ctx.rfNotifyOnce({...e,key:'pay:four'});assert.equal(saved.get('rfn:pay:four').state,'unknown');const n=calls.length;await ctx.rfNotifyOnce({...e,key:'pay:four'});assert.equal(calls.length,n);
assert.match(bot,/rfn:\s*'\s*\+event.key/);
assert.match(bot,/rfc:|referral_verify/);
console.log('PASS referral notifications: atomic claim, simultaneous duplicate suppression, user mute, explicit Telegram rejection retry, ambiguous response not replayed.');
