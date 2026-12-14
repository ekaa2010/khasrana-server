'use strict';
// v153 production: server-authoritative economy, durable PostgreSQL queues. No real payments.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {SupabaseEconomy}=require('./economy-adapter');
const FX_SKU=Object.freeze({dragon:'dragon',wave:'wave',tomato:'tomato',bomb:'bomb',chickenfly:'chicken',freeze:'freeze',punch:'punch',hearts:'hearts',laugh:'laugh',shock:'shock',classic_dragon:'classic_dragon',classic_wave:'classic_wave',classic_tomato:'classic_tomato',classic_bomb:'classic_bomb',classic_chicken:'classic_chicken',classic_freeze:'classic_freeze',classic_punch:'classic_punch',classic_hearts:'classic_hearts'});
const FX_CATALOG_VERSION=2;
const FX_PRODUCTS=new Set(Object.values(FX_SKU));
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function createGlue({econ=null,outboxDir=null,publicRoomStaging=false,fxStaging=false,requireHealth=false,clock=()=>Date.now(),logger=console}={}){
 let flushing=false,ready=!requireHealth;const rate=new Map(),seen=new Map(),active=new Set(),pendingFree=new Map();
 // V159: kh_econ_core('init') only creates the wallet (+ one-time welcome grant) and is idempotent. Once it has
 // succeeded for a uid in this process the wallet exists (wallets are never deleted), so later requests skip that
 // round trip: snapshot 2 -> 1 DB call, buy/daily 4 -> 2. A NO_WALLET answer (should never happen) re-runs init and
 // retries the SAME idempotent event once. Bounded; lost on restart (then init simply runs again).
 const walletReady=new Set();
 async function ensureWallet(uid,force){if(!force&&walletReady.has(uid))return;if(typeof econ.core==='function')await econ.core('init',uid,'init');else await econ.init(uid);if(walletReady.size>=50000)walletReady.clear();walletReady.add(uid)}
 async function withWallet(uid,fn){await ensureWallet(uid);try{return await fn()}catch(e){if(String(e?.message||e).includes('NO_WALLET')){walletReady.delete(uid);await ensureWallet(uid,true);return fn()}throw e}}
 function available(){return !!econ&&ready}
 function health(){return available()?'ready':econ?'pending':'off'}
 function withCatalog(snapshot){return {...snapshot,fxCatalogVersion:FX_CATALOG_VERSION}}
 function canQueue(){return !!outboxDir||typeof econ?.enqueueFree==='function'}
 function ensureOut(){if(!outboxDir)throw Error('ECON_OUTBOX_REQUIRED');fs.mkdirSync(outboxDir,{recursive:true,mode:0o700})}
 function fileFor(id){return path.join(outboxDir,crypto.createHash('sha256').update(id).digest('hex')+'.json')}
 function persist(kind,payload){
  ensureOut();const id=kind+':'+payload.id;const dest=fileFor(id);if(fs.existsSync(dest))return dest;
  const tmp=dest+'.'+crypto.randomUUID()+'.tmp';const fd=fs.openSync(tmp,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify({kind,payload,at:clock()}));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  try{fs.renameSync(tmp,dest)}catch(e){try{fs.unlinkSync(tmp)}catch{}throw e}return dest
 }
 async function flushOutbox(){
  if(!econ||flushing)return;flushing=true;
  try{
   if(requireHealth){const h=await econ.health();ready=!!(h&&h.version===153&&h.fxCatalogVersion===2&&h.products===18);if(!ready)return;}
   if(typeof econ.enqueueFree==='function'){
    for(const [id,payload] of pendingFree){try{await econ.enqueueFree(payload);pendingFree.delete(id)}catch(e){logger.warn('[econ] unacknowledged result retained in memory',String(e.message).slice(0,90));break}}
    await econ.flushFree();
    await econ.reconcileFx();
   }else if(outboxDir){
    ensureOut();const files=fs.readdirSync(outboxDir).filter(f=>/^[a-f0-9]{64}\.json$/.test(f));for(const f of files){const full=path.join(outboxDir,f);try{const entry=JSON.parse(fs.readFileSync(full,'utf8'));if(entry.kind!=='freeFinish')throw Error('UNSUPPORTED_OUTBOX_KIND');await econ.freeFinish(entry.payload);fs.unlinkSync(full)}catch(e){logger.warn('[econ] pending entry retained:',f,String(e.message).slice(0,90))}}
   }
  } catch(e){if(requireHealth)ready=false;logger.warn('[econ] DB temporarily unavailable',String(e.message).slice(0,90))}
  finally{flushing=false}
 }
 // Snapshot taken at match birth, not fabricated by client. In production only server-owned
 // public listed-room rewards are explicitly enabled; private/CPU/bot matches do not earn coins.
 function markMatchStart(room){
  room.economyStart=null;
  if(!available()||!canQueue()||!room.matchKey||!(room.economyMode==='official_free'||publicRoomStaging&&room.listed===true))return false;
  const ss=room.seats;if(!Array.isArray(ss)||ss.length<2||ss.length>4||ss.some(s=>!s||!s.name||s.bot||!s.connected||!UUID.test(s.userId||'')))return false;
  const uids=ss.map(s=>s.userId);if(new Set(uids).size!==uids.length)return false;
  room.economyStart={id:room.matchKey,seats:ss.map(s=>({uid:s.userId,member:s.memberId}))};return true
 }
 function settlement(room,plan){
  const start=room.economyStart;if(!econ||!start||start.id!==room.matchKey||!plan||!Array.isArray(room.seats)||room.seats.length!==start.seats.length)return null;
  // Conservative first rollout: no mixed matches, no converted bots, no absences at finish.
  if(room.seats.some((s,i)=>!s||s.bot||s.departed||!s.connected||s.userId!==start.seats[i].uid||s.memberId!==start.seats[i].member))return null;
  if(plan.winnerSeat!==-2&&(!Number.isInteger(plan.winnerSeat)||plan.winnerSeat<0||plan.winnerSeat>=room.seats.length))return null;
  const players=start.seats.map(s=>s.uid);return {id:start.id,players,winner:plan.winnerSeat>=0?players[plan.winnerSeat]:null,forfeits:[]}
 }
 function settleFreeMatch(room,totals,plan){
  const payload=settlement(room,plan);if(!payload)return false;
  // Persist via the database queue; unacknowledged requests retry in memory.
  try{
   if(typeof econ.enqueueFree==='function'){
    if(pendingFree.size>=10000&&!pendingFree.has(payload.id))throw Error('ECON_QUEUE_FULL');
    pendingFree.set(payload.id,payload);
   }else persist('freeFinish',payload);
   void flushOutbox();return true
  }catch(e){logger.error('[econ] settlement queue failed; NO award attempted',String(e.message));return false}
 }
 /* V159 R2 (F1) + R2 Closure (A1): two independent per-ACCOUNT budgets (keyed by the authenticated uid, so
    extra sockets or reconnects never add budget), sliding 60 s windows:
      money — buy, daily, mission, consume_local_fx: 20 per minute (unchanged ceiling for money operations);
      read  — snapshot, missions and any other op: 60 per minute (V158 shared ONE counter, so store/wallet reads
              used up the purchase budget: ~9 buys/min in practice).
    A money op whose event id belongs to an operation that was ADMITTED and actually reached the database
    (in flight, or executed) is a RETRY of the same intent: the database answers it idempotently without
    charging, so it is billed to the read budget instead — a player whose reply was lost can always learn
    the outcome even with a full money budget.
    A1 closure: an event is registered ONLY at the moment its database call is made (beginEvent, after all
    validation), never at admission time. A request refused by this limiter, refused by validation, or
    definitively refused by the database (insufficient funds, no stock, conflict...) leaves NO record, so
    resending it is a brand-new money operation — invalid or rejected requests never become free retries.
    An ambiguous database error (timeout, connection loss) keeps the in-flight record: the operation was
    admitted and may have executed, so its retry stays read-billed and the database decides the outcome. */
 const MONEY_OPS=new Set(['buy','daily','mission','consume_local_fx']),BUDGET={money:20,read:60},eventLog=new Map();
 const EVENT_TTL=600000,DEFINITIVE_REFUSAL=new Set(['INSUFFICIENT_COINS','ALREADY_OWNED','NO_STOCK','MISSION_INCOMPLETE','TIER_LOCKED','BAD_EVENT','EVENT_CONFLICT','NO_WALLET']);
 function opEventKey(uid,m){return MONEY_OPS.has(m.op)&&typeof m.event==='string'&&UUID.test(m.event)?uid+'|'+m.op+'|'+m.event:null}
 function eventRec(k){if(!k)return null;const r=eventLog.get(k);if(!r)return null;if(clock()-r.ts>=EVENT_TTL){eventLog.delete(k);return null}return r}
 function isRetry(k){return !!eventRec(k)}
 function beginEvent(k){if(!k||eventRec(k))return;eventLog.set(k,{st:'inflight',ts:clock()});if(eventLog.size>100000){const now=clock();for(const [x,r] of eventLog){if(now-r.ts>=EVENT_TTL)eventLog.delete(x)}while(eventLog.size>100000)eventLog.delete(eventLog.keys().next().value)}}
 function completeEvent(k){const r=k&&eventLog.get(k);if(r){r.st='executed';r.ts=clock()}}
 function failEvent(k,code){if(!k)return;if(DEFINITIVE_REFUSAL.has(code)){eventLog.delete(k);return}const r=eventLog.get(k);if(r&&r.st!=='executed')r.ts=clock()}
 function limited(uid,op,m){
  const k=m?opEventKey(uid,m):null,bucket=MONEY_OPS.has(op)&&!isRetry(k)?'money':'read',now=clock(),id=uid+'|'+bucket;
  let w=rate.get(id);if(!w){w=[];rate.set(id,w)}
  while(w.length&&now-w[0]>=60000)w.shift();
  if(w.length>=BUDGET[bucket])return true;   // refused requests do not consume budget and register nothing
  w.push(now);
  if(rate.size>20000){for(const [x,v] of rate){if(!v.length||now-v[v.length-1]>=60000)rate.delete(x)}while(rate.size>20000)rate.delete(rate.keys().next().value)}
  return false;
 }
 function errorCode(e){const m=String(e?.message||e);for(const c of ['INSUFFICIENT_COINS','ALREADY_OWNED','MISSION_INCOMPLETE','NO_STOCK','BAD_EVENT','EVENT_CONFLICT','TIER_LOCKED','NO_WALLET'])if(m.includes(c))return c;return 'ECONOMY_TEMPORARY'}
 async function handleEcon(ws,m,send,validateToken){
  const reply=(o)=>send(ws,{t:'econ',req:typeof m.req==='string'?m.req.slice(0,96):'',...o});
  if(!available())return reply({ok:false,error:'ECONOMY_OFF'});
  const token=typeof m.authToken==='string'&&m.authToken.length<=2000?m.authToken:'';let uid;
  try{uid=await validateToken(token)}catch{return reply({ok:false,error:'AUTH'})}
  if(!uid||!UUID.test(uid))return reply({ok:false,error:'AUTH'});
  if(limited(uid,m.op,m))return reply({ok:false,error:'RATE_LIMIT'});
  const evKey=opEventKey(uid,m);
  try{
   let result;
   switch(m.op){
    case 'snapshot':{await ensureWallet(uid);let snap=await econ.snapshot(uid);if(!snap){walletReady.delete(uid);await ensureWallet(uid,true);snap=await econ.snapshot(uid)}return reply({ok:true,snapshot:withCatalog(snap)})}
    case 'daily':result=await withWallet(uid,()=>econ.daily(uid));break;
    case 'missions':return reply({ok:true,missions:await econ.rpc('kh_econ_missions',{u:uid})});
    case 'mission':if(!['daily_play3','daily_win2','weekly_play20'].includes(m.mission))return reply({ok:false,error:'BAD_MISSION'});result=await econ.mission(uid,m.mission);break;
    case 'tutorial':return reply({ok:false,error:'SERVER_EVIDENCE_REQUIRED'});
    case 'subscribe':return reply({ok:false,error:'BILLING_DISABLED'});
    case 'buy':{
     // FX catalog revision prevents stale clients purchasing the wrong edition.
     // The DB catalog, never client price, is authoritative.
     const BUYABLE=[...FX_PRODUCTS];
     if(!fxStaging||!BUYABLE.includes(m.sku))return reply({ok:false,error:'PRODUCT_NOT_ENABLED'});
     if(FX_PRODUCTS.has(m.sku)&&m.fxCatalogVersion!==FX_CATALOG_VERSION)return reply({ok:false,error:'FX_UPDATE_REQUIRED'});
     if(!UUID.test(m.event||'')||![1,5,10,25].includes(m.qty))return reply({ok:false,error:'BAD_BUY'});
     beginEvent(evKey);result=await withWallet(uid,()=>econ.buy(uid,m.sku,m.qty,'buy:'+m.event));break
    }
    case 'consume_local_fx':{
     // CPU play is local, never evidence for a reward or a match result.
     // Authenticated users can only consume their own purchased FX quantity.
     if(!fxStaging||!FX_PRODUCTS.has(m.sku))return reply({ok:false,error:'PRODUCT_NOT_ENABLED'});
     if(m.fxCatalogVersion!==FX_CATALOG_VERSION)return reply({ok:false,error:'FX_UPDATE_REQUIRED'});
     if(!UUID.test(m.event||''))return reply({ok:false,error:'BAD_EVENT'});
     beginEvent(evKey);result=await econ.consume(uid,m.sku,'local-fx:'+m.event);break
    }
    default:return reply({ok:false,error:'BAD_OP'})
   }
   completeEvent(evKey);
   return reply({ok:true,result,snapshot:withCatalog(await econ.snapshot(uid))})
  }catch(e){const code=errorCode(e);failEvent(evKey,code);return reply({ok:false,error:code})}
 }
 async function consumeFx(uid,fxName,event,matchId,fxCatalogVersion){
  if(fxCatalogVersion!==FX_CATALOG_VERSION||!available()||!fxStaging||!UUID.test(uid||'')||!UUID.test(event||'')||!UUID.test(matchId||'')||!Object.hasOwn(FX_SKU,fxName))return false;
  const id=matchId+':'+uid+':'+event, now=clock();if(active.has(id)||seen.has(id))return false;
  if(seen.size>50000){for(const [k,v] of seen){if(now-v>86400000)seen.delete(k)}if(seen.size>50000)return false}
  active.add(id);
  try{
   if(typeof econ.onlineFx==='function'){
    const receipt=await econ.onlineFx('consume',uid,FX_SKU[fxName],'fx:'+id);
    if(receipt?.status!=='pending')return false;
   }else await econ.consume(uid,FX_SKU[fxName],'fx:'+id);
   seen.set(id,now);return true
  }
  catch(e){logger.warn('[econ] FX denied; no fail-open',errorCode(e));return false}finally{active.delete(id)}
 }
 async function finishFx(uid,fxName,event,matchId,delivered){
  if(!econ||typeof econ.onlineFx!=='function'||!Object.hasOwn(FX_SKU,fxName)||!UUID.test(uid||'')||!UUID.test(event||'')||!UUID.test(matchId||''))return false;
  try{const r=await econ.onlineFx(delivered?'deliver':'refund',uid,FX_SKU[fxName],'fx:'+matchId+':'+uid+':'+event);return r?.status===(delivered?'delivered':'refunded')}
  catch(e){logger.warn('[econ] FX receipt will reconcile',errorCode(e));return false}
 }
 return {available,health,markMatchStart,settleFreeMatch,settlement,flushOutbox,handleEcon,consumeFx,finishFx,FX_SKU}
}
let singleton=createGlue();
function init(sbUrl,serviceKey){
 if(process.env.ECONOMY_ENABLED!=='1'||!serviceKey){console.log('[econ] disabled');return null}
 if(process.env.KHASRANA_ENV==='staging'&&!process.env.KHASRANA_EXPECTED_SB_URL){console.warn('[econ] staging requires KHASRANA_EXPECTED_SB_URL');return null}
  const expectedSbUrl=process.env.KHASRANA_EXPECTED_SB_URL||'https://ooyloaobatemfguiwyew.supabase.co';
  if(sbUrl!==expectedSbUrl){console.warn('[econ] unexpected Supabase project');return null}
 const econ=new SupabaseEconomy({url:sbUrl,key:serviceKey,royalEnabled:false});
 singleton=createGlue({econ,requireHealth:true,publicRoomStaging:process.env.ECONOMY_PUBLIC_REWARD_ENABLED==='1',fxStaging:process.env.ECONOMY_FX_ENABLED==='1'});
 setInterval(()=>void singleton.flushOutbox(),30000).unref();void singleton.flushOutbox();return econ
}
module.exports={createGlue,init,FX_SKU,FX_CATALOG_VERSION,...Object.fromEntries(['available','health','markMatchStart','settleFreeMatch','flushOutbox','handleEcon','consumeFx','finishFx'].map(k=>[k,(...a)=>singleton[k](...a)]))};
