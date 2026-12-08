'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {createGlue,FX_SKU}=require('./economy-glue');
(async()=>{
 const uid=crypto.randomUUID(),match=crypto.randomUUID(),counts={},events=new Set();
 const econ={consume:async(u,sku,id)=>{assert.equal(u,uid);if(events.has(id))throw Error('EVENT_CONFLICT');if(sku==='shock'&&counts.shock)throw Error('NO_STOCK');events.add(id);counts[sku]=(counts[sku]||0)+1}};
 const g=createGlue({econ,fxStaging:true,logger:{warn(){},error(){}}});
 assert.equal(Object.keys(FX_SKU).length,18);
 for(const [fx,sku] of Object.entries(FX_SKU)){const id=crypto.randomUUID();assert.equal(await g.consumeFx(uid,fx,id,match),true,fx);assert.equal(await g.consumeFx(uid,fx,id,match),false,'replay '+fx);assert.equal(counts[sku],fx.startsWith("classic_")?2:1);}
 assert.equal(await g.consumeFx(uid,'shock',crypto.randomUUID(),match),false,'no stock');
 assert.equal(await g.consumeFx(uid,'dragon',undefined,match),false,'missing event');
 assert.equal(await g.consumeFx(uid,'fake',crypto.randomUUID(),match),false,'unknown effect');
 assert.equal(await g.consumeFx(uid,'laugh',crypto.randomUUID(),'not-match'),false,'invalid match');
 console.log('PASS all 18 FX styles, unique events, no-stock denial, invalid event and match');
})().catch(e=>{console.error(e);process.exitCode=1});
