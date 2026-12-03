const WebSocket = require("ws");
const url = "ws://127.0.0.1:3999";
let got = [];
function client(name){ return new Promise(res=>{ const ws=new WebSocket(url); ws.on("open",()=>res(ws)); ws.name=name; }); }
(async()=>{
  const a = await client("A"), b = await client("B");
  let code=null;
  a.on("message", d=>{ const m=JSON.parse(d); if(m.t==="lobby"&&m.code) code=m.code; if(m.t==="fx") got.push(["A",m]); });
  b.on("message", d=>{ const m=JSON.parse(d); if(m.t==="fx") got.push(["B",m]); });
  a.send(JSON.stringify({t:"create", name:"A", size:2}));
  await new Promise(r=>setTimeout(r,400));
  b.send(JSON.stringify({t:"join", name:"B", code}));
  await new Promise(r=>setTimeout(r,400));
  a.send(JSON.stringify({t:"fx", fx:"dragon", to:1}));
  a.send(JSON.stringify({t:"fx", fx:"bogus", to:1}));
  a.send(JSON.stringify({t:"fx", fx:"wave", to:0}));
  await new Promise(r=>setTimeout(r,600));
  const ok = got.length===2 && got.every(g=>g[1].fx==="dragon"&&g[1].from===0&&g[1].to===1);
  console.log(ok ? "FX TEST PASS" : "FX TEST FAIL", JSON.stringify(got));
  process.exit(ok?0:1);
})().catch(e=>{console.error(e);process.exit(1)});
