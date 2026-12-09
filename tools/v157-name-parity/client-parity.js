// client khNames.blocked vs server chatfilter.nameBlocked over every BMP/SMP/SIP code point x templates + named corpus
const fs=require('fs'),vm=require('vm');
const html=fs.readFileSync(process.argv[2],'utf8');
const m=html.match(/var khNames = \(function\(\)\{[\s\S]*?\n    \}\)\(\);/);
const kh=vm.runInNewContext(m[0]+'; khNames');
const cf=require(process.argv[3]);
const T=[c=>c,c=>"fuck"+c,c=>c+"fuck",c=>"ك"+c+"س",c=>"a.com"+c,c=>"كس"+c,c=>"x"+c+"fuck"+c+"y",c=>"b"+c+"tch",c=>"نيك"+c,c=>"خ"+c+"ول",c=>"دوت"+c+"كوم",c=>"ك"+c+c+c+"س",c=>"  "+c+"ab  "+c];
let n=0,bad=[];
const chk=(s)=>{n++;const a=!!kh.blocked(s),b=!!cf.nameBlocked(s);if(a!==b&&bad.length<20)bad.push([JSON.stringify(s),a,b]);};
for(let c=1;c<=0x10FFFF;c++){if(c>=0xD800&&c<=0xDFFF)continue;if(c>0xFFFF&&!(c<0x20000||(c>=0xE0000&&c<0xE0200)))continue;const ch=String.fromCodePoint(c);for(const t of T)chk(t(ch));}
for(const s of ["عfuckع","名fuck名","éfucké","Nick","نيك","نيكي","a.comé","دوووتكوم","İfuck","Kosom"])chk(s);
console.log(JSON.stringify({strings:n,mismatches:bad.length}),bad.map(b=>b.join(' ')).join('\n'));
