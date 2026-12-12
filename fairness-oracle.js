"use strict";
// Independent test oracle. No production imports or runtime changes.
// Minimum aggregate handFairnessScore over all partitions of hands+stock.
// Each rank can be used twice per hand free; excess costs 1 (J costs 2,
// because the engine separately counts the jack and same-rank caps).
// Each hand gets four cards; fourth face card costs 1. Unused stock is free.
function minimumPenalty(pool, n) {
  if (![2,3,4].includes(n) || pool.length < 4*n) throw Error("invalid deal pool");
  const ranks = new Map();
  for (const c of pool) {
    if (!c || typeof c.rank !== "string") throw Error("invalid card");
    const face = c.value === null;
    const old = ranks.get(c.rank);
    if (old && old.face !== face) throw Error("inconsistent rank");
    ranks.set(c.rank, {face, count:(old?.count || 0)+1});
  }
  const g=[]; const node=()=>{g.push([]);return g.length-1;};
  function edge(a,b,cap,cost){const u={to:b,cap,cost,rev:g[b].length},v={to:a,cap:0,cost:-cost,rev:g[a].length};g[a].push(u);g[b].push(v);}
  const src=node(), sink=node();
  const seats=Array.from({length:n},()=>{const f=node(),p=node(),h=node();edge(f,h,3,0);edge(f,h,1,1);edge(p,h,4,0);edge(h,sink,4,0);return {f,p};});
  for(const [rank,{face,count}] of ranks){const r=node();edge(src,r,count,0);for(const s of seats){const d=face?s.f:s.p;edge(r,d,2,0);edge(r,d,2,rank==="J"?2:1);}}
  let flow=0,cost=0;
  while(flow<4*n){
    const dist=g.map(()=>Infinity), prev=g.map(()=>null);dist[src]=0;
    // Bellman-Ford handles residual edges of negative cost.
    for(let k=0;k<g.length-1;k++){let changed=false;for(let u=0;u<g.length;u++){if(!Number.isFinite(dist[u]))continue;for(let j=0;j<g[u].length;j++){const e=g[u][j];if(e.cap>0&&dist[u]+e.cost<dist[e.to]){dist[e.to]=dist[u]+e.cost;prev[e.to]=[u,j];changed=true;}}}if(!changed)break;}
    if(!prev[sink])throw Error("infeasible full deal");
    let v=sink;while(v!==src){const [u,j]=prev[v],e=g[u][j];e.cap--;g[v][e.rev].cap++;v=u;}
    flow++;cost+=dist[sink];
  }
  return cost;
}
function penalty(hand){const ranks={};let faces=0,j=0;for(const c of hand){ranks[c.rank]=(ranks[c.rank]||0)+1;if(c.value===null)faces++;if(c.rank==="J")j++;}return Math.max(0,j-2)+Math.max(0,faces-3)+Object.values(ranks).reduce((s,n)=>s+Math.max(0,n-2),0);}
module.exports={minimumPenalty,penalty};
