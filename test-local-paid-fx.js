'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createGlue}=require('./economy-glue');
const user=crypto.randomUUID(),other=crypto.randomUUID(),event=crypto.randomUUID();
let inventory={dragon:2},events=new Map(),calls=0;
const econ={consume:async(uid,sku,key)=>{assert.equal(uid,user);if(events.has(key)){assert.equal(events.get(key),sku);return {duplicate:true}}if(!inventory[sku])throw Error('NO_STOCK');inventory[sku]--;calls++;events.set(key,sku);return {ok:true}},snapshot:async uid=>({coins:42,inventory:{...inventory}})};
const g=createGlue({econ,fxStaging:true});
async function req(fields,token=user){return new Promise(resolve=>g.handleEcon({}, {op:'consume_local_fx',fxCatalogVersion:2,req:'test',authToken:token,...fields},(_,r)=>resolve(r),async t=>t===user?user:null));}
(async()=>{
 let r=await req({sku:'dragon',event,uid:other});assert.equal(r.ok,true);assert.equal(r.snapshot.inventory.dragon,1);
 r=await req({sku:'dragon',event});assert.equal(r.ok,true);assert.equal(r.snapshot.inventory.dragon,1);assert.equal(calls,1);
 r=await req({sku:'dragon',event:crypto.randomUUID()});assert.equal(r.ok,true);assert.equal(r.snapshot.inventory.dragon,0);
 r=await req({sku:'dragon',event:crypto.randomUUID()});assert.equal(r.error,'NO_STOCK');
 r=await req({sku:'avatar_prince',event:crypto.randomUUID()});assert.equal(r.error,'PRODUCT_NOT_ENABLED');
 r=await req({sku:'dragon',event:'bad'});assert.equal(r.error,'BAD_EVENT');
 r=await req({sku:'dragon',event},other);assert.equal(r.error,'AUTH');assert.equal(calls,2);
 console.log('PASS authenticated CPU consumption: own stock, exactly one item, idempotent retry, no stock, denied invalid SKU/event/auth');
})().catch(e=>{console.error(e);process.exitCode=1});
