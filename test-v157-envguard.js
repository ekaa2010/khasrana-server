// V157 closure F1: staging env guard (no silent production Supabase fallback). Spawns the real server.js.
const { spawnSync } = require("child_process");
const PROD = "https://ooyloaobatemfguiwyew.supabase.co", STG = "https://mmunbtxyttpywkqidrhn.supabase.co";
const jwt = (ref) => "h." + Buffer.from(JSON.stringify({ ref, role: "anon" })).toString("base64") + ".s";
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : (fail++, console.log("FAIL", m)); };
function run(env) {
  const r = spawnSync(process.execPath, ["-e", "process.env.PORT='0';require('./server.js');setTimeout(()=>process.exit(0),400)"], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 15000 });
  return { rc: r.status, out: (r.stdout || "") + (r.stderr || "") };
}
let r = run({ KHASRANA_ENV: "staging" });                                   ok(r.rc === 78 && /env-guard/.test(r.out), "staging without URL/anon refuses to start");
r = run({ KHASRANA_ENV: "staging", KHASRANA_SB_URL: PROD, KHASRANA_SB_ANON: jwt("mmunbtxyttpywkqidrhn") }); ok(r.rc === 78, "staging with production URL refuses");
r = run({ KHASRANA_ENV: "staging", KHASRANA_SB_URL: STG, KHASRANA_SB_ANON: jwt("ooyloaobatemfguiwyew") });  ok(r.rc === 78, "staging with production anon key refuses");
r = run({ KHASRANA_ENV: "staging", KHASRANA_SB_URL: STG });                  ok(r.rc === 78, "staging without anon refuses");
r = run({ KHASRANA_ENV: "staging", KHASRANA_SB_URL: "http://evil.example", KHASRANA_SB_ANON: jwt("x") }); ok(r.rc === 78, "staging with non-supabase URL refuses");
r = run({ KHASRANA_ENV: "staging", KHASRANA_SB_URL: STG, KHASRANA_SB_ANON: jwt("mmunbtxyttpywkqidrhn") });   ok(r.rc !== 78 && !/env-guard/.test(r.out), "valid staging config starts");
r = run({});                                                                ok(r.rc !== 78 && !/env-guard/.test(r.out), "production (ENV unset) unchanged: starts with defaults");
console.log(`\ntest-v157-envguard: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
