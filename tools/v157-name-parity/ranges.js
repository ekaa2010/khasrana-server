const re=/[\p{L}\p{N}]/u; let out=[],start=-1;
for(let c=0;c<=0x10FFFF;c++){ if(c>=0xD800&&c<=0xDFFF){ if(start>=0){out.push([start,c-1]);start=-1} continue;}
 const m=re.test(String.fromCodePoint(c)); if(m&&start<0)start=c; if(!m&&start>=0){out.push([start,c-1]);start=-1} }
if(start>=0)out.push([start,0x10FFFF]);
const e=(c)=>c<=0xFFFF?"\\u"+c.toString(16).padStart(4,"0"):"\\U"+c.toString(16).padStart(8,"0");
const cls=out.map(([a,b])=>a===b?e(a):e(a)+"-"+e(b)).join("");
require("fs").writeFileSync("class.txt",cls);console.log(out.length,"ranges",cls.length,"chars; node",process.version,"unicode",process.versions.unicode,"icu",process.versions.icu);
