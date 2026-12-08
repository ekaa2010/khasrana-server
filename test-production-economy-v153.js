'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createGlue}=require('./economy-glue');
(async()=>{
 const uid=crypto.randomUUID(),other=crypto.randomUUID(),match=crypto.randomUUID();
 const receipts=new Map(),q=new Map();let ready=false,stock=2,flushed=0,reconciled=0;
 const econ={
  health:async()=>ready?{version:153,fxCatalogVersion:2,products:18}:{version:152,products:10},
  enqueueFree:async p=>{q.set(p.id,p)},flushFree:async()=>flushed++,reconcileFx:async()=>reconciled++,
  onlineFx:async(op,u,sku,k)=>{
   assert.equal(u,uid);assert.equal(sku,'classic_dragon');
   if(op==='consume'){if(!receipts.has(k)){if(stock===0)throw Error('NO_STOCK');stock--;receipts.set(k,'pending')}}
   if(op==='refund'&&receipts.get(k)==='pending'){stock++;receipts.set(k,'refunded')}
   if(op==='deliver'&&receipts.get(k)==='pending')receipts.set(k,'delivered');
   return {status:receipts.get(k)||'missing'};
  }
 };
 const g=createGlue({econ,requireHealth:true,fxStaging:true,publicRoomStaging:true,logger:{warn(){},error(){}}});
 assert.equal(g.available(),false);await g.flushOutbox();assert.equal(g.available(),false);
 assert.equal(await g.consumeFx(uid,'classic_dragon',crypto.randomUUID(),match,2),false);assert.equal(stock,2);
 ready=true;await g.flushOutbox();assert.equal(g.health(),'ready');
 const e=crypto.randomUUID();
 assert.equal(await g.consumeFx(uid,'classic_dragon',e,match,2),true);assert.equal(stock,1);
 assert.equal(await g.consumeFx(uid,'classic_dragon',e,match,2),false);assert.equal(stock,1);
 assert.equal(await g.finishFx(uid,'classic_dragon',e,match,false),true);assert.equal(stock,2);
 assert.equal(await g.finishFx(uid,'classic_dragon',e,match,false),true);assert.equal(stock,2);
 const e2=crypto.randomUUID();
 assert.equal(await g.consumeFx(uid,'classic_dragon',e2,match,2),true);
 assert.equal(await g.finishFx(uid,'classic_dragon',e2,match,true),true);assert.equal(stock,1);
 assert.equal(await g.finishFx(uid,'classic_dragon',e2,match,false),false);assert.equal(stock,1);
 let room={matchKey:match,listed:true,seats:[{name:'A',userId:uid,memberId:'a',connected:true},{name:'B',userId:other,memberId:'b',connected:true}]};
 assert.equal(g.markMatchStart(room),true);assert.equal(g.settleFreeMatch(room,[],{winnerSeat:0}),true);
 await new Promise(r=>setImmediate(r));assert.equal(q.size,1);assert.deepEqual(q.get(match).players,[uid,other]);
 assert.ok(flushed>=2&&reconciled>=2);
 room.seats[1].bot=true;assert.equal(g.markMatchStart(room),false);
 console.log('PASS production health gate, independent online FX debit/delivery/refund, idempotent refund, DB queue, no bot rewards');
})().catch(e=>{console.error(e);process.exitCode=1});
