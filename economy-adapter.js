'use strict';
// SERVER ONLY: construct with service role key, never expose this module to APK/WebView.
// Do not attach free/royal RPC calls to arbitrary client socket messages.
class SupabaseEconomy {
 constructor({url,key,fetchImpl=fetch,royalEnabled=false}){if(!url||!key)throw Error('economy service unavailable');this.url=url.replace(/\/$/,'');this.key=key;this.fetch=fetchImpl;this.royalEnabled=royalEnabled}
 async rpc(name,body){const res=await this.fetch(this.url+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:this.key,Authorization:'Bearer '+this.key,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});if(!res.ok){let code='';try{const j=await res.json();code=String(j.message||'').match(/^[A-Z_]{3,64}$/)?.[0]||''}catch{}throw Error('ECONOMY_DB_'+res.status+(code?'_'+code:''))}return res.json()}
 core(op,uid,event,payload={}){return this.rpc('kh_econ_core',{op,u:uid,k:event,payload})}
 async init(uid){await this.core('init',uid,'init');return this.snapshot(uid)}
 snapshot(uid){return this.rpc('kh_econ_snapshot',{u:uid})}
 daily(uid){return this.core('daily',uid,'daily')}
 mission(uid,mission_key){return this.rpc('kh_econ_mission',{u:uid,mission_key})}
 tutorial(uid){return this.core('tutorial',uid,'tutorial')}
 cpu100(uid,verifiedCount){if(!Number.isSafeInteger(verifiedCount)||verifiedCount<100)throw Error('CPU_NOT_VERIFIED');return this.core('cpu100',uid,'cpu100',{server_verified_count:100})}
 buy(uid,sku,qty,event){return this.core('buy',uid,event,{sku,qty})}
 subscribe(uid,plan,event){return this.rpc('kh_econ_subscribe',{u:uid,plan,k:event})}
 consume(uid,sku,event){return this.core('consume',uid,event,{sku})}
 health(){return this.rpc('kh_econ_health',{})}
 onlineFx(op,uid,sku,event){return this.rpc('kh_econ_online_fx',{op,u:uid,k:event,product:sku})}
 reconcileFx(){return this.rpc('kh_econ_reconcile_fx',{})}
 enqueueFree({id,players,winner=null}){return this.rpc('kh_econ_queue_free',{m:id,players,winner})}
 flushFree(){return this.rpc('kh_econ_flush_free',{})}
 freeFinish({id,players,winner=null,forfeits=[]}){return this.rpc('kh_econ_match',{op:'free',m:id,participants:players,stake:0,winner,forfeits,voided:false})}
 royalReserve({id,players,stake}){if(!this.royalEnabled)throw Error('ROYAL_DISABLED');return this.rpc('kh_econ_match',{op:'reserve',m:id,participants:players,stake,winner:null,forfeits:[],voided:false})}
 royalFinish({id,winner=null,voided=false}){return this.rpc('kh_econ_match',{op:'settle',m:id,participants:null,stake:0,winner,forfeits:[],voided})}
}
module.exports={SupabaseEconomy};
