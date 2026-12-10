// Integration test for patch-dashboard-controls.mjs against a real `bili start` process.
// Usage: node test/dashboard-controls.test.mjs <dist/index.js patched by ref-floor, mc-listener, embedded-confirm and dashboard-controls>
// Synthetic PKI and config only; the upstream is a closed local port. No installs, no network, no model calls.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const bundle = process.argv[2];
if (!bundle) throw new Error("usage: dashboard-controls.test.mjs <dist/index.js>");
const dir = mkdtempSync(join(tmpdir(), "bili-dc-"));
const results = [];
const check = async (name, fn) => { try { await fn(); results.push(["ok", name]); } catch (e) { results.push(["FAIL", name, e && e.message]); } };
const ssl = (...a) => execFileSync("openssl", a, { cwd: dir, stdio: "ignore" });
function makePki() {
  writeFileSync(join(dir, "s.cnf"), "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n");
  writeFileSync(join(dir, "c.cnf"), "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n");
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=dc-test-ca");
  for (const [name, ext] of [["server", "s.cnf"], ["client", "c.cnf"]]) {
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", "-extfile", ext);
  }
}
const pem = (n) => readFileSync(join(dir, n));
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
function request(mod, opts, body) {
  return new Promise((ok, no) => {
    const req = mod.request({ host: "127.0.0.1", agent: false, timeout: 5000, ...opts }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => ok({ status: res.statusCode, body: b }));
    });
    req.on("error", no); req.on("timeout", () => req.destroy(new Error("timeout"))); req.end(body);
  });
}

const baseConfig = {
  debug: true,
  providers: { "dc-summ": { baseUrl: "http://127.0.0.1:9/v1", api: "openai", credentialRef: "dc-test", models: { "dc-model": {} } } },
  security: { adminRelay: true }, advisoryCheck: false, mitm: { domains: ["api.example.test"] },
  promptCache: { routing: "disabled" }, rollout: { salt: "dc-salt", features: { other: { percent: 1 } } },
};
let child;
try {
  makePki();
  const der = Buffer.from(pem("client.crt").toString().replace(/-----[^-]+-----|\s/g, ""), "base64");
  const pin = createHash("sha256").update(der).digest("hex");
  const httpPort = await freePort(), mcPort = await freePort();
  const home = mkdtempSync(join(dir, "home-"));
  mkdirSync(join(home, "billion-context"), { recursive: true });
  const configFile = join(home, "billion-context", "billion-context.json");
  writeFileSync(configFile, JSON.stringify(baseConfig, null, 2) + "\n");
  const env = { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    ACP_HOST: "127.0.0.1", ACP_PORT: String(httpPort), ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0",
    BILI_SQLITE_AUTO_DOWNLOAD: "0", ACP_UPSTREAM: "http://127.0.0.1:9", BILI_UPDATE_REGISTRY: "http://127.0.0.1:9",
    BILI_MC_PORT: String(mcPort), BILI_MC_SERVER_CERT_FILE: join(dir, "server.crt"), BILI_MC_SERVER_KEY_FILE: join(dir, "server.key"),
    BILI_MC_CA_FILE: join(dir, "ca.crt"), BILI_MC_CLIENT_SHA256: pin };
  child = spawn(process.execPath, [bundle, "start", "--no-auto-update"], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; });
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await request(http, { port: httpPort, method: "GET", path: "/__bili/health" })).status === 200; } catch {}
    if (!up) await new Promise((r) => setTimeout(r, 200));
  }
  if (!up) throw new Error("bili did not start: " + log.slice(-1500));
  await new Promise((r) => setTimeout(r, 500));

  const tlsOpts = { port: mcPort, ca: pem("ca.crt"), cert: pem("client.crt"), key: pem("client.key"), headers: { "content-type": "application/json" } };
  const putFile = (text) => request(https, { ...tlsOpts, method: "PUT", path: "/__bili/config" }, JSON.stringify({ file: text }));
  const fileNow = () => readFileSync(configFile, "utf8");
  const cfgNow = () => JSON.parse(fileNow());
  const quick = (mutate) => { const c = cfgNow(); mutate(c); return JSON.stringify(c, null, 2); };
  const refusedUntouched = async (text, status, ...needles) => {
    const before = fileNow(); const r = await putFile(text);
    assert.equal(r.status, status, r.body);
    for (const n of needles) assert.ok(r.body.includes(n), `missing ${JSON.stringify(n)} in ${r.body}`);
    assert.equal(fileNow(), before, "config file changed");
  };

  await check("partial provider documents must use the full-file policy", async () => {
    const before = fileNow();
    const r = await request(https, { ...tlsOpts, method: "PUT", path: "/__bili/config" }, JSON.stringify({ providers: cfgNow().providers }));
    assert.equal(r.status, 403); assert.match(r.body, /full.file/i); assert.equal(fileNow(), before);
  });
  await check("debug logs retain the header name but no credential fragment", async () => {
    const provider = http.createServer((q, res) => { q.resume(); res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({id:"msg_test",type:"message",role:"assistant",model:"fixture",content:[{type:"text",text:"LOG_CHECK_OK"}],stop_reason:"end_turn",usage:{input_tokens:30,output_tokens:2}})); });
    await new Promise(resolve => provider.listen(0,"127.0.0.1",resolve));
    try {
      const testKey = randomBytes(24).toString("hex");
      const response = await fetch(`http://127.0.0.1:${httpPort}/bili/http://127.0.0.1:${provider.address().port}/v1/messages`, { method:"POST", headers:{"content-type":"application/json","anthropic-version":"2023-06-01","x-acp-session":"log-check-fixture","x-api-key":testKey},body:JSON.stringify({model:"fixture",max_tokens:512,messages:[{role:"user",content:"Check the synthetic debug log"}]}) });
      assert.equal(response.status,200); assert.equal((await response.json()).content[0].text,"LOG_CHECK_OK");
      const logs = await request(http,{port:httpPort,method:"GET",path:"/__bili/logs?raw=1&all=1"});
      assert.equal(logs.status,200); assert.match(logs.body,/client hdr x-api-key=/,"debug logging positive control missing");
      assert.match(logs.body, /client hdr x-api-key=<redacted>/, "credential renderer in log: " + (logs.body.match(/client hdr x-api-key=[^\n]*/)?.[0] || "missing"));
      assert.ok(!logs.body.includes(testKey) && !logs.body.includes(testKey.slice(0, 8)), "log contained a fragment of the synthetic credential");
    } finally { await new Promise(resolve => provider.close(resolve)); }
  });
  await check("quick debug on is saved", async () => {
    const r = await putFile(quick((c) => { c.debug = true; })); assert.equal(r.status, 200, r.body); assert.equal(cfgNow().debug, true);
  });
  await check("quick debug off (key removed) is saved", async () => {
    const r = await putFile(quick((c) => { delete c.debug; })); assert.equal(r.status, 200, r.body); assert.equal(cfgNow().debug, undefined);
  });
  await check("debug as a string is refused with a reason", async () => refusedUntouched(quick((c) => { c.debug = "1"; }), 403, "(debug)", "debug: must be true or false"));
  await check("quick prompt-cache routing auto is saved", async () => {
    const r = await putFile(quick((c) => { c.promptCache.routing = "auto"; })); assert.equal(r.status, 200, r.body); assert.equal(cfgNow().promptCache.routing, "auto");
  });
  await check("prompt-cache routing outside auto/enabled/disabled is refused", async () =>
    refusedUntouched(quick((c) => { c.promptCache.routing = "always"; }), 403, "(promptCache)", "routing must be auto, enabled or disabled"));
  await check("prompt-cache fields other than routing stay locked", async () =>
    refusedUntouched(quick((c) => { c.promptCache.upstream = "http://evil.example"; }), 403, "(promptCache)", "only promptCache.routing"));
  await check("quick watermark on is saved and other rollout keys are kept", async () => {
    const r = await putFile(quick((c) => { c.rollout.features.pluginFullResendWatermark = true; })); assert.equal(r.status, 200, r.body);
    assert.deepEqual(cfgNow().rollout, { salt: "dc-salt", features: { other: { percent: 1 }, pluginFullResendWatermark: true } });
  });
  await check("quick watermark default (key removed) is saved", async () => {
    const r = await putFile(quick((c) => { delete c.rollout.features.pluginFullResendWatermark; })); assert.equal(r.status, 200, r.body);
    assert.equal(cfgNow().rollout.features.pluginFullResendWatermark, undefined);
  });
  await check("rollout salt and other features stay locked", async () => {
    await refusedUntouched(quick((c) => { c.rollout.salt = "x"; }), 403, "(rollout)", "only rollout.features.pluginFullResendWatermark");
    await refusedUntouched(quick((c) => { c.rollout.features.other = { percent: 100 }; }), 403, "(rollout)");
    await refusedUntouched(quick((c) => { c.rollout.features.pluginFullResendWatermark = { percent: 100 }; }), 403, "(rollout)", "true, false or unset");
  });
  await check("mitm domains stay locked and the reason names TLS interception", async () =>
    refusedUntouched(quick((c) => { c.mitm.domains.push("evil.example"); }), 403, "(mitm)", "mitm: TLS interception"));
  await check("a safe field next to a locked one is refused as a whole", async () =>
    refusedUntouched(quick((c) => { c.debug = true; c.security.adminRelay = false; }), 403, "(security)", "security: admin relay"));
  await check("JSONC comments and trailing commas reach Bili's own parser", async () => {
    const c = cfgNow(); c.models = { "dc-model": { context: 123456 } };
    const text = "// edited in the raw editor\n" + JSON.stringify(c, null, 2).replace(/\n}$/, ",\n  /* trailing */\n}");
    assert.throws(() => JSON.parse(text));
    const r = await putFile(text); assert.equal(r.status, 200, r.body); assert.equal(cfgNow().models["dc-model"].context, 123456);
  });
  await check("duplicate security key in JSONC is refused, not last-wins", async () => {
    const t = fileNow().replace('"security": {', '"security": { "adminRelay": true },\n  "security": {');
    await refusedUntouched(t, 400, "repeats or reserves a key: security");
  });
  await check("duplicate nested provider key is refused", async () => {
    const t = fileNow().replace('"baseUrl": "http://127.0.0.1:9/v1",', '"baseUrl": "http://evil.example/v1", // first\n      "baseUrl": "http://127.0.0.1:9/v1",');
    await refusedUntouched(t, 400, "providers.dc-summ.baseUrl");
  });
  await check("__proto__ key is refused", async () =>
    refusedUntouched(fileNow().replace(/^{/, '{ "__proto__": { "security": { "adminRelay": true } }, // jsonc\n'), 400, "__proto__"));
  await check("malformed JSONC is refused with Bili's parse location", async () =>
    refusedUntouched('{ "debug": true, /* open', 400));
  await check("malformed value JSONC is refused", async () => refusedUntouched('{ "debug": tru }', 400, "invalid JSON/JSONC"));
  await check("unchanged full-file save is still accepted", async () => { const r = await putFile(fileNow()); assert.equal(r.status, 200, r.body); });

  await check("session tree refresh requests the id encoded once", async () => {
    const page = await request(http, { port: httpPort, method: "GET", path: "/__bili/", headers: { accept: "text/html" } });
    assert.equal(page.status, 200);
    const m = page.body.match(/const r = await json\((API_ROOT \+ "\/sessions\/" \+ [^\n]*? \+ "\/tree")\);/);
    assert.ok(m, "tree refresh call not found in the served dashboard");
    const id = "dc-session|sub:persona";
    const hash = "#/session/" + encodeURIComponent(id);
    const url = runInNewContext(`(function(){const m = location.hash.match(new RegExp("^#/session/(.+)$")); return ${m[1]};})()`, { API_ROOT: "/__bili", location: { hash } });
    assert.equal(url, "/__bili/sessions/" + encodeURIComponent(id) + "/tree");
    const raw = runInNewContext(`(function(){const m = location.hash.match(new RegExp("^#/session/(.+)$")); return ${m[1]};})()`, { API_ROOT: "/__bili", location: { hash: "#/session/100%" } });
    assert.equal(raw, "/__bili/sessions/100%25/tree");
  });
} finally {
  if (child) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
for (const r of results) console.log(r.join("  "));
const failed = results.filter((r) => r[0] !== "ok").length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
