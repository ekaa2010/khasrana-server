"use strict";
const assert=require('node:assert/strict');
const {minimumPenalty,penalty}=require('./fairness-oracle');
const card=rank=>({rank,value:['J','Q','K'].includes(rank)?null:1});
const pool=s=>s.split(' ').map(card);
assert.equal(minimumPenalty(pool('K Q K J J Q J Q'),2),2);
assert.equal(minimumPenalty(pool('K Q K J J Q J 2'),2),1);
assert.equal(minimumPenalty(pool('K Q K J J Q 2 3'),2),0);
assert.equal(minimumPenalty(pool('K Q K J J Q J Q 2 3'),2),0);
assert.equal(penalty(pool('J J J J')),5);
// Independent brute force for small pools, including unused stock.
function brute(p,n){let best=Infinity;const hs=Array.from({length:n},()=>[]);function walk(i){if(i===p.length){if(hs.every(h=>h.length===4))best=Math.min(best,hs.reduce((s,h)=>s+penalty(h),0));return;}if(hs.reduce((s,h)=>s+h.length,0)+p.length-i<4*n)return;for(const h of hs){if(h.length<4){h.push(p[i]);walk(i+1);h.pop();}}if(p.length>4*n)walk(i+1);}walk(0);return best;}
let seed=158;function rnd(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;}
for(let i=0;i<100;i++){const ranks=['J','Q','K','2','3','4'];const p=Array.from({length:8+i%3},()=>card(ranks[rnd()%ranks.length]));assert.equal(minimumPenalty(p,2),brute(p,2));}
console.log('fairness-oracle: 5 fixtures + 100 seeded brute-force comparisons PASS');
