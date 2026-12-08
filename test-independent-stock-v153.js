'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createGlue,FX_SKU,FX_CATALOG_VERSION}=require('./economy-glue');
(async()=>{
 const uid=crypto.randomUUID(),match=crypto.randomUUID(),stock={dragon:2},events=new Map();let coins=200;
 const econ={
  init:async()=>econ.snapshot(),snapshot:async()=>({coins,inventory:{...stock}}),
  buy:async(u,sku,qty,key)=>{assert.equal(u,uid);let p=JSON.stringify({sku,qty});if(events.has(key)){assert.equal(events.get(key),p);return};events.set(key,p);coins-=25*qty;stock[sku]=(stock[sku]||0)+qty;},
  consume:async(u,sku,key)=>{assert.equal(u,uid);if(events.has(key)){assert.equal(events.get(key),sku);return};if(!stock[sku])throw Error('NO_STOCK');events.set(key,sku);stock[sku]--;}
 };
 const g=createGlue({econ,fxStaging:true,logger:{warn(){}}});
 const req=(op,params={})=>new Promise(resolve=>g.handleEcon({}, {op,fxCatalogVersion:FX_CATALOG_VERSION,authToken:'verified',...params},(_,r)=>resolve(r),async()=>uid));
 assert.equal(new Set(Object.values(FX_SKU)).size,18);
 assert.equal((await req('snapshot')).snapshot.fxCatalogVersion,2);
 assert.equal((await req('buy',{sku:'dragon',qty:1,event:crypto.randomUUID(),fxCatalogVersion:undefined})).error,'FX_UPDATE_REQUIRED');
 assert.equal((await req('consume_local_fx',{sku:'dragon',event:crypto.randomUUID(),fxCatalogVersion:1})).error,'FX_UPDATE_REQUIRED');
 assert.equal(await g.consumeFx(uid,'classic_dragon',crypto.randomUUID(),match,1),false);
 assert.equal(await g.consumeFx(uid,'classic_dragon',crypto.randomUUID(),match,2),false);
 assert.equal(stock.dragon,2);assert.equal(coins,200);
 let event=crypto.randomUUID();
 for(let i=0;i<2;i++)assert.equal((await req('buy',{sku:'classic_dragon',qty:1,event})).ok,true);
 assert.equal(coins,175);assert.deepEqual(stock,{dragon:2,classic_dragon:1});
 event=crypto.randomUUID();
 assert.equal((await req('consume_local_fx',{sku:'classic_dragon',event})).ok,true);
 assert.equal((await req('consume_local_fx',{sku:'classic_dragon',event})).ok,true);
 assert.deepEqual(stock,{dragon:2,classic_dragon:0});
 assert.equal((await req('consume_local_fx',{sku:'classic_dragon',event:crypto.randomUUID()})).error,'NO_STOCK');
 assert.equal(await g.consumeFx(uid,'dragon',crypto.randomUUID(),match,2),true);
 assert.deepEqual(stock,{dragon:1,classic_dragon:0});
 console.log('PASS independent paid stock, no double charge, legacy client rejected and all 18 unique IDs');
})().catch(e=>{console.error(e);process.exitCode=1});
