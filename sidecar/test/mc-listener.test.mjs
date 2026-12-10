// Integration test for patch-mc-listener.mjs against a real `bili start` process.
// Usage: node test/mc-listener.test.mjs <path to dist/index.js inside a billion-context package>
// No network: the upstream is a closed local port and the update registry is a local mock.
// No installs and no model calls. Everything lives in a temp dir.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bundle = process.argv[2];
if (!bundle) throw new Error("usage: mc-listener.test.mjs <dist/index.js>");
const dir = mkdtempSync(join(tmpdir(), "bili-mc-"));
const children = new Set();
const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(["ok", name]); }
  catch (e) { results.push(["FAIL", name, e && e.message]); }
};

function ssl(...args) { execFileSync("openssl", args, { cwd: dir, stdio: "ignore" }); }
function makePki() {
  writeFileSync(join(dir, "ext-server.cnf"), "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n");
  writeFileSync(join(dir, "ext-client.cnf"), "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n");
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=mc-test-ca");
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "rogue-ca.key", "-out", "rogue-ca.crt", "-days", "2", "-subj", "/CN=mc-rogue-ca");
  const leaf = (name, ext, ca) => {
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${ca}.crt`, "-CAkey", `${ca}.key`, "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", "-extfile", ext);
  };
  leaf("server", "ext-server.cnf", "ca");
  leaf("client", "ext-client.cnf", "ca");
  leaf("other-client", "ext-client.cnf", "ca");
  leaf("rogue-client", "ext-client.cnf", "rogue-ca");
}
const pem = (n) => readFileSync(join(dir, n));
function certSha256(name) {
  const der = Buffer.from(pem(name).toString().replace(/-----[^-]+-----|\s/g, ""), "base64");
  return createHash("sha256").update(der).digest("hex");
}
function freePort() {
  return new Promise((ok, no) => { const s = net.createServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
}
let mockRegistry = "http://127.0.0.1:9";
function startBili(label, extraEnv, configText) {
  const home = mkdtempSync(join(dir, `home-${label}-`));
  if (configText !== undefined) { mkdirSync(join(home, "billion-context"), { recursive: true }); writeFileSync(join(home, "billion-context", "billion-context.json"), configText); }
  const env = { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    ACP_HOST: "127.0.0.1", ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_SQLITE_AUTO_DOWNLOAD: "0",
    ACP_UPSTREAM: "http://127.0.0.1:9", BILI_UPDATE_REGISTRY: mockRegistry, BILI_UPDATE_POLICY_URL: `${mockRegistry}/policy.json`, ...extraEnv };
  const child = spawn(process.execPath, [bundle, "start", "--no-auto-update"], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  children.add(child);
  return { child, log: () => log, configFile: join(home, "billion-context", "billion-context.json") };
}
function stop(child) {
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  children.delete(child);
}
function plain(port, method, path, { body, headers } = {}) {
  return new Promise((ok, no) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, timeout: 5000 }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => ok({ status: res.statusCode, body: b }));
    });
    req.on("error", no); req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(body);
  });
}
function tls(port, method, path, { client = "client", body, headers, tlsOpts } = {}) {
  return new Promise((ok, no) => {
    const opts = { host: "127.0.0.1", port, method, path, headers, ca: pem("ca.crt"), agent: false, timeout: 5000, ...tlsOpts };
    if (client) { opts.cert = pem(`${client}.crt`); opts.key = pem(`${client}.key`); }
    const req = https.request(opts, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => ok({ status: res.statusCode, body: b }));
    });
    req.on("error", no); req.on("timeout", () => req.destroy(new Error("timeout")));
    if (typeof body === "function") body(req); else req.end(body);
  });
}
// A refused handshake must not yield an HTTP response.
async function refused(promise) {
  let res;
  try { res = await promise; } catch (e) { return e.code ?? e.message; }
  throw new Error(`expected TLS refusal, got HTTP ${res.status} ${res.body}`);
}
async function waitHealthy(port, logFn) {
  for (let i = 0; i < 150; i++) {
    try { const r = await plain(port, "GET", "/__bili/health"); if (r.status === 200) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`bili did not become healthy on ${port}: ${logFn().slice(-2000)}`);
}
async function waitPort(port) {
  for (let i = 0; i < 50; i++) {
    const up = await new Promise((ok) => { const s = net.connect(port, "127.0.0.1"); s.once("connect", () => { s.destroy(); ok(true); }); s.once("error", () => ok(false)); });
    if (up) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
const mcEnv = (port, pin) => ({ BILI_MC_PORT: String(port), BILI_MC_SERVER_CERT_FILE: join(dir, "server.crt"), BILI_MC_SERVER_KEY_FILE: join(dir, "server.key"),
  BILI_MC_CA_FILE: join(dir, "ca.crt"), BILI_MC_CLIENT_SHA256: pin });

const SYNTHETIC_KEY = "sk-mc-synthetic-" + "q7".repeat(12);
const baseConfig = { providers: { "mc-summ": { baseUrl: "http://127.0.0.1:9/v1", api: "openai", credentialRef: "mc-test", models: { "mc-model": {} } } }, security: { adminRelay: true }, advisoryCheck: false };
const registryHits = [];
let mockLatest = "0.1.218";
const registry = http.createServer((req, res) => {
  registryHits.push(`${req.method} ${req.url}`);
  res.writeHead(200, { "content-type": "application/json" });
  if (req.url.endsWith("/latest")) return res.end(JSON.stringify({ name: "billion-context", version: mockLatest,
    dist: { tarball: `${mockRegistry}/tarball/billion-context-${mockLatest}.tgz`, integrity: "sha512-AAAA" } }));
  res.end(JSON.stringify({ name: "billion-context", "dist-tags": { latest: "0.1.218" }, versions: { "0.1.218": { name: "billion-context", version: "0.1.218" } } }));
});

try {
  await new Promise((ok) => registry.listen(0, "127.0.0.1", ok));
  mockRegistry = `http://127.0.0.1:${registry.address().port}`;
  makePki();
  const pin = certSha256("client.crt");
  const bundleSha = createHash("sha256").update(readFileSync(bundle)).digest("hex");
  const httpPort = await freePort();
  const mcPort = await freePort();
  const run = startBili("main", { ACP_PORT: String(httpPort), ...mcEnv(mcPort, pin) }, JSON.stringify(baseConfig, null, 2) + "\n");
  await waitHealthy(httpPort, run.log);
  const json = { "content-type": "application/json" };

  await check("mTLS listener is up on 127.0.0.1", async () => assert.equal(await waitPort(mcPort), true, run.log().slice(-1500)));
  await check("pinned client: conflicts/clear reaches Bili's handler", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear");
    assert.equal(r.status, 200, r.body); assert.equal(JSON.parse(r.body).ok, true);
  });
  await check("pinned client: exact session query passes to Bili (unknown session 404 from Bili)", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear?session=mc-none");
    assert.equal(r.status, 404); assert.match(r.body, /unknown session: mc-none/);
  });
  await check("pinned client: notices/dismiss reaches Bili's handler", async () => {
    const r = await tls(mcPort, "POST", "/__bili/notices/dismiss", { body: "not json", headers: json });
    assert.equal(r.status, 400); assert.match(r.body, /expected JSON body/);
  });
  await check("pinned client: user pack PUT then DELETE", async () => {
    const put = await tls(mcPort, "PUT", "/__bili/packs/user/mc-test", { body: JSON.stringify({ json: "{}" }), headers: json });
    assert.equal(put.status, 400); assert.match(put.body, /no recognized pack fields/);
    const del = await tls(mcPort, "DELETE", "/__bili/packs/user/mc-test");
    assert.ok(del.status !== 403 && !/mc\]|not found"/.test(del.body), `${del.status} ${del.body}`);
  });
  await check("pinned client: Bili's tunnel refusal stays intact", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear", { headers: { "x-bili-tunnel": "1" } });
    assert.equal(r.status, 403); assert.match(r.body, /bili tunnel/);
  });
  await check("pinned client: Bili's origin check stays intact", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear", { headers: { origin: "https://evil.example" } });
    assert.equal(r.status, 403); assert.match(r.body, /origin does not match/);
  });
  await check("pinned client: foreign Host is refused by Bili", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear", { headers: { host: "evil.example" }, tlsOpts: { servername: "mc-test", checkServerIdentity: () => undefined } });
    assert.equal(r.status, 403);
  });
  for (const [method, path] of [["GET", "/__bili/config"], ["GET", "/__bili/health"], ["POST", "/__bili/shutdown"], ["POST", "/__bili/config/reload"], ["POST", "/__bili/plugin/tool"],
    ["POST", "/v1/messages"], ["PUT", "/__bili/config?x=1"], ["POST", "/__bili/conflicts/clearall"], ["POST", "/__bili/conflicts/clear?session=a&b=c"],
    ["POST", "/__bili/conflicts/clear?session="], ["PUT", "/__bili/packs/user/../x"], ["GET", "/__bili/packs/user/mc-test"], ["POST", "/__acp/conflicts/clear"]]) {
    await check(`pinned client: ${method} ${path} is not dispatched`, async () => {
      const r = await tls(mcPort, method, path, { body: method === "GET" ? undefined : "{}" });
      assert.equal(r.status, 404, r.body);
    });
  }
  // Node closes CONNECT sockets when no connect listener exists, so it never reaches Bili.
  await check("pinned client: CONNECT is not dispatched", async () => {
    let r; try { r = await tls(mcPort, "CONNECT", "127.0.0.1:1"); } catch { return; }
    assert.equal(r.status, 404, r.body);
  });
  await check("pinned client: oversized body is refused before Bili", async () => {
    const r = await tls(mcPort, "PUT", "/__bili/config", { body: "x".repeat(65537), headers: json });
    assert.equal(r.status, 413);
  });
  await check("pinned client: chunked body is refused", async () => {
    const r = await tls(mcPort, "PUT", "/__bili/config", { headers: json, body: (req) => { req.write("{"); req.end("}"); } });
    assert.equal(r.status, 411);
  });
  await check("CA-signed but not pinned client gets 403", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear", { client: "other-client" });
    assert.equal(r.status, 403); assert.match(r.body, /not the pinned/);
  });
  await check("client signed by another CA is refused in the handshake", async () => { await refused(tls(mcPort, "POST", "/__bili/conflicts/clear", { client: "rogue-client" })); });
  await check("no client certificate is refused in the handshake", async () => { await refused(tls(mcPort, "POST", "/__bili/conflicts/clear", { client: null })); });
  await check("TLS 1.2 is refused", async () => { await refused(tls(mcPort, "POST", "/__bili/conflicts/clear", { tlsOpts: { maxVersion: "TLSv1.2" } })); });
  await check("plain HTTP on the mTLS port gets no Bili response", async () => {
    let r; try { r = await plain(mcPort, "POST", "/__bili/conflicts/clear"); } catch { return; }
    assert.notEqual(r.status, 200, r.body);
  });
  await check("mTLS port is bound to 127.0.0.1 only", async () => {
    const out = execFileSync("ss", ["-Hltn", `sport = :${mcPort}`]).toString().trim().split("\n").filter(Boolean);
    assert.ok(out.length > 0 && out.every((l) => l.includes(`127.0.0.1:${mcPort}`)), out.join("|"));
  });
  await check("HTTP listener read control: GET /__bili/config still 200", async () => {
    const r = await plain(httpPort, "GET", "/__bili/config"); assert.equal(r.status, 200);
  });
  for (const [method, path] of [["POST", "/__bili/conflicts/clear"], ["PUT", "/__bili/config"], ["POST", "/__bili/notices/dismiss"], ["PUT", "/__bili/packs/user/mc-test"], ["POST", "/__bili/conflicts/clear?session=x"]]) {
    await check(`HTTP listener refuses ${method} ${path} while mTLS is enabled`, async () => {
      const r = await plain(httpPort, method, path, { body: "{}", headers: json });
      assert.equal(r.status, 403); assert.match(r.body, /authenticated management listener/);
    });
  }
  // Credential save: TLS-only handler on Bili's SummaryCredentialStore.
  const store = `${run.configFile}.summary-credentials.json`;
  const cred = (body, opts = {}) => tls(mcPort, "PUT", "/__bili/external-summary/credential", { body: JSON.stringify(body), headers: { ...json, ...opts.headers }, client: "client" in opts ? opts.client : "client", tlsOpts: opts.tlsOpts });
  await check("credential: pinned client saves a key, response is {configured:true} only", async () => {
    const r = await cred({ name: "mc-test", key: SYNTHETIC_KEY });
    assert.equal(r.status, 200, r.body); assert.deepEqual(JSON.parse(r.body), { configured: true });
    assert.equal(statSync(store).mode & 0o777, 0o600);
    assert.ok(readFileSync(store, "utf8").includes(SYNTHETIC_KEY), "key not stored");
  });
  await check("credential: Bili's own config read does not leak the key", async () => {
    const r = await plain(httpPort, "GET", "/__bili/config");
    assert.equal(r.status, 200); assert.ok(!r.body.includes(SYNTHETIC_KEY), "config read leaks the key");
  });
  await check("credential: null deletes it, response is {configured:false}", async () => {
    const r = await cred({ name: "mc-test", key: null });
    assert.equal(r.status, 200, r.body); assert.deepEqual(JSON.parse(r.body), { configured: false });
    assert.ok(!readFileSync(store, "utf8").includes("mc-test"));
  });
  for (const [label, body, status] of [["unreferenced name", { name: "mc-other", key: SYNTHETIC_KEY }, 404], ["bad name", { name: "../x", key: SYNTHETIC_KEY }, 400],
    ["extra field", { name: "mc-test", key: SYNTHETIC_KEY, ref: "x" }, 400], ["missing key field", { name: "mc-test" }, 400],
    ["key with whitespace", { name: "mc-test", key: "a b" }, 400], ["non-string key", { name: "mc-test", key: 5 }, 400]]) {
    await check(`credential: ${label} is refused with ${status}`, async () => {
      const r = await cred(body); assert.equal(r.status, status, r.body); assert.ok(!r.body.includes(SYNTHETIC_KEY));
    });
  }
  await check("credential: tunnel header and foreign origin are refused", async () => {
    assert.equal((await cred({ name: "mc-test", key: SYNTHETIC_KEY }, { headers: { "x-bili-tunnel": "1" } })).status, 403);
    assert.equal((await cred({ name: "mc-test", key: SYNTHETIC_KEY }, { headers: { origin: "https://evil.example" } })).status, 403);
  });
  await check("credential: no client cert and a cert from another CA fail the handshake", async () => {
    await refused(cred({ name: "mc-test", key: SYNTHETIC_KEY }, { client: null }));
    await refused(cred({ name: "mc-test", key: SYNTHETIC_KEY }, { client: "rogue-client" }));
  });
  await check("credential: foreign Host is refused", async () => {
    assert.equal((await cred({ name: "mc-test", key: SYNTHETIC_KEY }, { headers: { host: "evil.example" }, tlsOpts: { servername: "mc-test", checkServerIdentity: () => undefined } })).status, 403);
  });
  await check("credential: none of the refused requests stored anything", async () => {
    assert.ok(!existsSync(store) || !readFileSync(store, "utf8").includes(SYNTHETIC_KEY));
  });
  await check("credential: CA-signed but not pinned client gets 403", async () => {
    assert.equal((await cred({ name: "mc-test", key: SYNTHETIC_KEY }, { client: "other-client" })).status, 403);
  });
  await check("credential: HTTP listener answers 404 and never stores", async () => {
    const r = await plain(httpPort, "PUT", "/__bili/external-summary/credential", { body: JSON.stringify({ name: "mc-test", key: SYNTHETIC_KEY }), headers: json });
    assert.equal(r.status, 404, r.body); assert.ok(!readFileSync(store, "utf8").includes(SYNTHETIC_KEY));
  });

  // Config saves: security-posture fields cannot change through this listener.
  const cfgPut = (body) => tls(mcPort, "PUT", "/__bili/config", { body: JSON.stringify(body), headers: json });
  const fileNow = () => readFileSync(run.configFile, "utf8");
  await check("conflicts/clear: canonical encodeURIComponent of a |sub: id reaches Bili", async () => {
    const r = await tls(mcPort, "POST", "/__bili/conflicts/clear?session=" + encodeURIComponent("mc-none|sub:persona"));
    assert.equal(r.status, 404, r.body); assert.match(r.body, /unknown session: mc-none\|sub:persona/);
  });
  for (const q of ["session=mc-none|sub:persona", "session=mc%2dnone", "session=a+b", "session=%E0%A4%A", "session=a%00b", "session=x&session=y"]) {
    await check(`conflicts/clear: non-canonical ${q} is not dispatched`, async () => {
      const r = await tls(mcPort, "POST", "/__bili/conflicts/clear?" + q);
      assert.equal(r.status, 404, r.body); assert.doesNotMatch(r.body, /unknown session/);
    });
  }
  for (const name of ["a..b", "a.."]) {
    await check(`packs: name ${name} is not dispatched`, async () => {
      const r = await tls(mcPort, "DELETE", "/__bili/packs/user/" + name); assert.equal(r.status, 404, r.body); assert.match(r.body, /not found/);
    });
  }
  await check("config: unchanged full-file quick save is accepted by Bili", async () => {
    const r = await cfgPut({ file: fileNow() }); assert.equal(r.status, 200, r.body); assert.match(r.body, /config file/);
  });
  await check("config: full-file save changing a recipe reaches Bili and is written", async () => {
    const next = JSON.parse(fileNow()); next.providers["mc-summ2"] = { baseUrl: "http://127.0.0.1:9/v1", api: "openai", credentialRef: "mc-test2", models: { "mc-model": {} } };
    const r = await cfgPut({ file: JSON.stringify(next, null, 2) }); assert.equal(r.status, 200, r.body);
    assert.ok(JSON.parse(fileNow()).providers["mc-summ2"], "Bili did not write the new recipe");
  });
  for (const [label, mutate, field] of [["changing the host-owned relay opt-in", (c) => { c.security = { adminRelay: false }; }, "security"],
    ["dropping the security block", (c) => { delete c.security; }, "security"], ["binding host 0.0.0.0", (c) => { c.host = "0.0.0.0"; }, "host"],
    ["setting an update registry", (c) => { c.update = { registry: "https://evil.example" }; }, "update"], ["turning on autoUpdate", (c) => { c.autoUpdate = true; }, "autoUpdate"],
    ["pointing native.attachUrl elsewhere", (c) => { c.native = { attachUrl: "http://evil.example" }; }, "native"], ["setting logFile", (c) => { c.logFile = "/tmp/x"; }, "logFile"],
    ["turning on diagnostics.dumpBody", (c) => { c.diagnostics = { dumpBody: true }; }, "diagnostics"], ["adding network.caFile", (c) => { c.network = { caFile: "/tmp/ca.pem" }; }, "network"]]) {
    await check(`config: ${label} is refused and the file is untouched`, async () => {
      const before = fileNow(); const next = JSON.parse(before); mutate(next);
      const r = await cfgPut({ file: JSON.stringify(next) });
      assert.equal(r.status, 403, r.body); assert.ok(r.body.includes(`(${field})`), r.body); assert.equal(fileNow(), before);
    });
  }
  for (const [label, mutate, field] of [["adding an unknown top-level field", (c) => { c.mcUnknown = 1; }, "mcUnknown"],
    ["removing a preserved advisoryCheck", (c) => { delete c.advisoryCheck; }, "advisoryCheck"], ["adding top-level resign", (c) => { c.resign = { x: 1 }; }, "resign"],
    ["adding resign inside a provider", (c) => { c.providers["mc-summ"].resign = { x: 1 }; }, "providers.mc-summ.resign"],
    ["changing upstream", (c) => { c.upstream = "http://evil.example"; }, "upstream"], ["changing proxy", (c) => { c.proxy = "http://evil.example"; }, "proxy"]]) {
    await check(`config: ${label} is refused and the file is untouched`, async () => {
      const before = fileNow(); const next = JSON.parse(before); mutate(next);
      const r = await cfgPut({ file: JSON.stringify(next) });
      assert.equal(r.status, 403, r.body); assert.ok(r.body.includes(`(${field})`), r.body); assert.equal(fileNow(), before);
    });
  }
  await check("config: save changing only editable fields keeps preserved protected fields", async () => {
    const next = JSON.parse(fileNow()); next.models = { "mc-model": { context: 200000 } };
    const r = await cfgPut({ file: JSON.stringify(next, null, 2) }); assert.equal(r.status, 200, r.body);
    const after = JSON.parse(fileNow());
    assert.equal(after.advisoryCheck, false); assert.deepEqual(after.security, { adminRelay: true }); assert.equal(after.models["mc-model"].context, 200000);
  });
  await check("config: partial save still reaches Bili's handler", async () => {
    const r = await cfgPut({ passthrough: false }); assert.equal(r.status, 200, r.body);
  });
  await check("config: invalid JSON reaches Bili's own 400", async () => {
    const r = await tls(mcPort, "PUT", "/__bili/config", { body: "{", headers: json }); assert.equal(r.status, 400, r.body);
  });

  // Update: check goes to Bili against the local mock registry, install is refused before Bili.
  await check("update/check: reaches Bili's checker, which only queries the local mock", async () => {
    const before = registryHits.length;
    const r = await tls(mcPort, "POST", "/__bili/update/check", { body: "", headers: { "content-length": "0" } });
    assert.equal(r.status, 200, r.body); const doc = JSON.parse(r.body); assert.equal(typeof doc.ok, "boolean", r.body);
    console.log(`  update/check response: ${r.body.replace(/\s+/g, " ").slice(0, 300)}; mock hits: ${registryHits.slice(before).join(", ") || "none"}`);
  });
  await check("update/check: newer version on the mock is reported, never downloaded", async () => {
    mockLatest = "9.9.9"; const before = registryHits.length;
    try {
      const r = await tls(mcPort, "POST", "/__bili/update/check", { body: "", headers: { "content-length": "0" } });
      assert.equal(r.status, 200, r.body);
      console.log(`  update/check (newer) response: ${r.body.replace(/\s+/g, " ").slice(0, 300)}; mock hits: ${registryHits.slice(before).join(", ") || "none"}`);
      assert.ok(!registryHits.slice(before).some((h) => h.includes("/tarball/")), "check downloaded a tarball");
      assert.equal(createHash("sha256").update(readFileSync(bundle)).digest("hex"), bundleSha);
    } finally { mockLatest = "0.1.218"; }
  });
  await check("update/install: valid version is refused as pinned, nothing installed", async () => {
    const before = registryHits.length;
    const r = await tls(mcPort, "POST", "/__bili/update/install", { body: JSON.stringify({ version: "9.9.9" }), headers: json });
    assert.equal(r.status, 409, r.body); const doc = JSON.parse(r.body); assert.equal(doc.ok, false); assert.equal(doc.accepted, false);
    assert.match(doc.error, /requires a managed Bili release/);
    assert.equal(registryHits.length, before, "installer reached the registry");
    assert.equal(createHash("sha256").update(readFileSync(bundle)).digest("hex"), bundleSha);
  });
  await check("update/install: malformed version gets 400", async () => {
    const r = await tls(mcPort, "POST", "/__bili/update/install", { body: JSON.stringify({ version: "1.2.3; rm -rf /" }), headers: json });
    assert.equal(r.status, 400, r.body);
  });
  await check("no request body, key or pin in the log", async () => {
    assert.doesNotMatch(run.log(), new RegExp(pin)); assert.doesNotMatch(run.log(), /x{1000}/); assert.ok(!run.log().includes(SYNTHETIC_KEY));
  });
  stop(run.child);

  // Disabled: no BILI_MC_* at all keeps stock behaviour.
  const offPort = await freePort();
  const off = startBili("off", { ACP_PORT: String(offPort) });
  await waitHealthy(offPort, off.log);
  await check("disabled: HTTP write route behaves as stock Bili", async () => {
    const r = await plain(offPort, "POST", "/__bili/conflicts/clear"); assert.equal(r.status, 200, r.body);
  });
  await check("disabled: orphan credential route is a 404, not an upstream relay", async () => {
    const r = await plain(offPort, "PUT", "/__bili/external-summary/credential", { body: JSON.stringify({ name: "mc-test", key: SYNTHETIC_KEY }), headers: json });
    assert.equal(r.status, 404, r.body); assert.match(r.body, /not found/);
  });
  stop(off.child);

  const waitExit = (c, ms) => new Promise((ok) => { if (c.child.exitCode !== null) return ok(c.child.exitCode); const t = setTimeout(() => ok(null), ms); c.child.once("exit", (code) => { clearTimeout(t); ok(code); }); });
  const holder = net.createServer(); await new Promise((ok) => holder.listen(0, "127.0.0.1", ok));
  const busyPort = holder.address().port;
  const busy = startBili("busy", { ACP_PORT: String(await freePort()), ...mcEnv(busyPort, pin) });
  await check("mTLS port already in use: bili exits non-zero and never claims the listener", async () => {
    const code = await waitExit(busy, 30000);
    assert.notEqual(code, null, "bili kept running without its mTLS listener"); assert.notEqual(code, 0);
    assert.match(busy.log(), /\[mc\] authenticated management listener failed: EADDRINUSE/); assert.doesNotMatch(busy.log(), /\[mc\] authenticated management listener on/);
  });
  stop(busy.child); holder.close();
  const samePort = await freePort();
  const same = startBili("same", { ACP_PORT: String(samePort), ...mcEnv(samePort, pin) });
  await check("BILI_MC_PORT equal to the HTTP port: refuses to start", async () => {
    let healthy = false;
    for (let i = 0; i < 40 && !/\[mc\] refusing to start/.test(same.log()); i++) await new Promise((r) => setTimeout(r, 250));
    try { healthy = (await plain(samePort, "GET", "/__bili/health")).status === 200; } catch {}
    assert.match(same.log(), /\[mc\] refusing to start: BILI_MC_PORT equals the HTTP listener port/); assert.equal(healthy, false);
    assert.doesNotMatch(same.log(), /\[mc\] authenticated management listener on/);
  });
  stop(same.child);

  // Partial or malformed config must refuse, never run unguarded.
  const bad = [["partial", { BILI_MC_PORT: String(await freePort()) }], ["bad pin", { ...mcEnv(await freePort(), "nothex") }],
    ["empty CA", { ...mcEnv(await freePort(), pin), BILI_MC_CA_FILE: "" }], ["key mismatch", { ...mcEnv(await freePort(), pin), BILI_MC_SERVER_KEY_FILE: join(dir, "client.key") }]];
  for (const [label, envExtra] of bad) {
    const p = await freePort();
    const b = startBili(label.replace(/\W/g, ""), { ACP_PORT: String(p), ...envExtra });
    await check(`refuses to start on ${label} config`, async () => {
      let healthy = false;
      for (let i = 0; i < 40 && !healthy; i++) {
        try { healthy = (await plain(p, "GET", "/__bili/health")).status === 200; } catch {}
        if (/\[mc\] refusing to start/.test(b.log())) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(healthy, false, "bili served health with a broken mTLS config");
      assert.match(b.log(), /\[mc\] refusing to start/);
      let write; try { write = await plain(p, "POST", "/__bili/conflicts/clear"); } catch {}
      assert.ok(!write || write.status !== 200, `write accepted: ${write && write.body}`);
    });
    stop(b.child);
  }
} finally {
  registry.close();
  for (const c of children) stop(c);
  rmSync(dir, { recursive: true, force: true });
}
for (const r of results) console.log(r.join(" | "));
const failed = results.filter((r) => r[0] !== "ok").length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
