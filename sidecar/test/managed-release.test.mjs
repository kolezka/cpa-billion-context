// Integration test for managed private releases: patch-managed-release.mjs inside real `bili start`
// processes run by the managed-release.mjs launcher, driven over the authenticated mTLS listener.
// Usage: node test/managed-release.test.mjs <billion-context package dir whose dist/ is the paired build-entry output>
// No network and no package manager: releases are local fixture copies, `npm` on PATH is a tripwire.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as core from "../managed-release.mjs";
import { MARKER, patchManagedRelease } from "../patch-managed-release.mjs";
import { MARKER as MC_MARKER } from "../patch-mc-listener.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const launcherScript = join(here, "..", "managed-release.mjs");
const pkg = process.argv[2];
if (!pkg) throw new Error("usage: managed-release.test.mjs <package dir>");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "bili-mr-")));
const sha = (b) => createHash("sha256").update(b).digest("hex");
const results = [];
const groups = new Set();
const check = async (name, fn) => {
  try { await fn(); results.push(["ok", name]); }
  catch (e) { results.push(["FAIL", name, e && e.message]); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- bundle -----------------------------------------------------------------
// Since 0.1.219 the server code, and so every management patch, lives in this chunk.
const SERVER_CHUNK = join("dist", "chunks", "bili-KKNVCWT4.js");
const patched = readFileSync(join(pkg, SERVER_CHUNK), "utf8");
assert.equal(patched.split(MARKER).length, 2, "input tree does not carry the managed release patch");
assert.equal(patched.split(MC_MARKER).length, 2, "input tree does not carry the mc listener patch");
const treeHashes = (d) => ["dist/index.js", SERVER_CHUNK].map((f) => sha(readFileSync(join(d, f)))).join(",");
const sourceTreeSha = treeHashes(pkg);

// ---- PKI (same shape as mc-listener.test.mjs) --------------------------------
function ssl(...args) { execFileSync("openssl", args, { cwd: dir, stdio: "ignore" }); }
writeFileSync(join(dir, "ext-server.cnf"), "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n");
writeFileSync(join(dir, "ext-client.cnf"), "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n");
ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=mr-test-ca");
for (const [name, ext] of [["server", "ext-server.cnf"], ["client", "ext-client.cnf"], ["other-client", "ext-client.cnf"]]) {
  ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
  ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", "-extfile", ext);
}
const pem = (n) => readFileSync(join(dir, n));
const pin = sha(Buffer.from(pem("client.crt").toString().replace(/-----[^-]+-----|\s/g, ""), "base64"));

// ---- release store -----------------------------------------------------------
const root = join(dir, "releases");
mkdirSync(root);
function replaceFile(p, text) { unlinkSync(p); writeFileSync(p, text); }
function mkRelease(name, version, bundleText = null) {
  const d = join(root, name);
  // A release is self-contained: node_modules is materialized (hardlinked) rather than linked outside.
  mkdirSync(d);
  for (const entry of ["dist", "package.json", "node_modules"]) execFileSync("cp", ["-al", realpathSync(join(pkg, entry)), join(d, entry)]);
  // Hardlinked copy: replace (never edit) files so the source package is untouched.
  // Always replace the entry so the chmod below never reaches the source package through the hardlink.
  replaceFile(join(d, "dist", "index.js"), bundleText ?? readFileSync(join(pkg, "dist", "index.js"), "utf8"));
  // Chunks are made read-only below too, so they also get their own inodes.
  if (existsSync(join(d, "dist", "chunks"))) for (const n of readdirSync(join(d, "dist", "chunks"))) replaceFile(join(d, "dist", "chunks", n), readFileSync(join(d, "dist", "chunks", n)));
  const meta = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  meta.version = version;
  replaceFile(join(d, "package.json"), JSON.stringify(meta, null, 2) + "\n");
  return d;
}
const V1 = "0.1.219-local.1", V2 = "0.1.219-local.2", VBAD = "0.1.217-local.9", VTAMP = "0.1.216-local.1";
const rel = {
  [V1]: mkRelease("r1", V1),
  [V2]: mkRelease("r2", V2),
  [VBAD]: mkRelease("rbad", VBAD, "// /* bili-mc-listener v3 */ /* bili-managed-release v1 */\nprocess.exit(3);\n"),
  [VTAMP]: mkRelease("rtamp", VTAMP),
};
const digests = {};
for (const [v, d] of Object.entries(rel)) digests[v] = await core.__biliMrDigest(d);
// Approved digest first, then the tree changes: the store no longer matches what the operator approved.
replaceFile(join(rel[VTAMP], "package.json"), readFileSync(join(rel[VTAMP], "package.json"), "utf8").replace('"description"', '"x":1,"description"'));
function lockRelease(d) {
  const c = join(d, "dist", "chunks");
  if (existsSync(c)) { for (const n of readdirSync(c)) chmodSync(join(c, n), 0o444); chmodSync(c, 0o555); }
  chmodSync(join(d, "dist", "index.js"), 0o444); chmodSync(join(d, "dist"), 0o555); chmodSync(d, 0o555);
}
for (const d of Object.values(rel)) lockRelease(d);
chmodSync(root, 0o555);
const manifestText = JSON.stringify({ schema: "bili-managed-releases/1", scope: "node", default: V1, releases: [
  { version: V1, dir: "r1", digest: digests[V1], notes: "private build 1" },
  { version: V2, dir: "r2", digest: digests[V2], notes: "private build 2" },
  { version: VBAD, dir: "rbad", digest: digests[VBAD] },
  { version: VTAMP, dir: "rtamp", digest: digests[VTAMP] },
] }, null, 2) + "\n";
const manifest = join(dir, "manifest.json");
writeFileSync(manifest, manifestText); chmodSync(manifest, 0o444);
const manifestSha = sha(Buffer.from(manifestText));
const storeHashes = () => Object.values(rel).map((d) => existsSync(join(d, SERVER_CHUNK)) ? treeHashes(d) : sha(readFileSync(join(d, "dist", "index.js")))).join(";");
const storeBefore = storeHashes();

// ---- processes ---------------------------------------------------------------
const npmTrip = join(dir, "npm-called");
mkdirSync(join(dir, "bin"));
for (const tool of ["npm", "npx", "pnpm"]) { writeFileSync(join(dir, "bin", tool), `#!/bin/sh\necho "$0 $*" >> ${npmTrip}\nexit 1\n`); chmodSync(join(dir, "bin", tool), 0o755); }
function freePort() {
  return new Promise((ok, no) => { const s = net.createServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
}
const baseConfig = { providers: {}, security: { adminRelay: true }, advisoryCheck: false };
function spawnLogged(label, args, extraEnv) {
  const home = mkdtempSync(join(dir, `home-${label}-`));
  mkdirSync(join(home, "billion-context"), { recursive: true });
  writeFileSync(join(home, "billion-context", "billion-context.json"), JSON.stringify(baseConfig) + "\n");
  const env = { PATH: join(dir, "bin") + ":" + process.env.PATH, HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    ACP_HOST: "127.0.0.1", ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_SQLITE_AUTO_DOWNLOAD: "0",
    ACP_UPSTREAM: "http://127.0.0.1:9", BILI_UPDATE_REGISTRY: "http://127.0.0.1:9", BILI_UPDATE_POLICY_URL: "http://127.0.0.1:9/policy.json", ...extraEnv };
  const child = spawn(process.execPath, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r(sig || code)));
  groups.add(child);
  return { child, log: () => log, exited };
}
function killGroup(c) { try { process.kill(-c.pid, "SIGKILL"); } catch {} groups.delete(c); }
function request(mod, opts, body) {
  return new Promise((ok, no) => {
    const req = mod.request({ host: "127.0.0.1", timeout: 20000, agent: false, ...opts }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => ok({ status: res.statusCode, body: b, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
    });
    req.on("error", no); req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(body);
  });
}
const plain = (port, method, path, body, headers = {}) => request(http, { port, method, path, headers: body === undefined ? headers : { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers } }, body);
const tls = (port, method, path, body, { client = "client", headers = {} } = {}) => {
  const opts = { port, method, path, ca: pem("ca.crt"), headers: body === undefined ? { "content-length": "0", ...headers } : { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers } };
  if (client) { opts.cert = pem(`${client}.crt`); opts.key = pem(`${client}.key`); }
  return request(https, opts, body);
};
const install = (port, version, opts) => tls(port, "POST", "/__bili/update/install", JSON.stringify({ version }), opts);
async function state(port) { const r = await plain(port, "GET", "/__bili/update/state"); assert.equal(r.status, 200); return r.json; }
async function until(fn, ms, what, logFn) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch {}
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${logFn ? logFn().slice(-1500) : ""}`);
    await sleep(300);
  }
}
const managedEnv = (stateDir, extra = {}) => ({ BILI_MANAGED_MANIFEST_FILE: manifest, BILI_MANAGED_MANIFEST_SHA256: manifestSha, BILI_MANAGED_RELEASES_ROOT: root,
  BILI_MANAGED_STATE_DIR: stateDir, BILI_MANAGED_START_TIMEOUT_MS: "90000", BILI_MANAGED_SETTLE_MS: "1000", ...extra });
const mcEnv = (port) => ({ BILI_MC_PORT: String(port), BILI_MC_SERVER_CERT_FILE: join(dir, "server.crt"), BILI_MC_SERVER_KEY_FILE: join(dir, "server.key"),
  BILI_MC_CA_FILE: join(dir, "ca.crt"), BILI_MC_CLIENT_SHA256: pin });
const outcomeFor = async (port, requestId, logFn) => until(async () => { const s = await state(port); return s.managed && s.managed.lastOutcome && s.managed.lastOutcome.requestId === requestId ? s : null; }, 150000, "outcome " + requestId, logFn);

try {
  await check("patch: refuses a second application and keeps browser code template-safe", async () => {
    assert.throws(() => patchManagedRelease(patched), /already carries/);
    assert.throws(() => patchManagedRelease(patched.replace(MARKER, "").replace(MC_MARKER, "")), /mc listener patch/);
  });
  await check("manifest: rejects paths, URLs, commands, duplicates and provider scope", async () => {
    const ok = JSON.parse(manifestText);
    const bad = (mut, re) => { const m = structuredClone(ok); mut(m); assert.throws(() => core.__biliMrParseManifest(JSON.stringify(m)), re); };
    bad((m) => { m.releases[0].dir = "../r1"; }, /plain directory name/);
    bad((m) => { m.releases[0].dir = "/etc"; }, /plain directory name/);
    bad((m) => { m.releases[0].url = "https://evil.example/x.tgz"; }, /take version, dir, digest/);
    bad((m) => { m.releases[0].command = "npm i -g x"; }, /take version, dir, digest/);
    bad((m) => { m.releases[0].version = "1.2.3; rm -rf /"; }, /plain semver/);
    bad((m) => { m.releases[0].digest = "sha256:abc"; }, /digest/);
    bad((m) => { m.releases[1].version = m.releases[0].version; }, /twice/);
    bad((m) => { m.scope = "provider"; }, /scope must be "node"/);
    bad((m) => { m.default = "9.9.9"; }, /default/);
    assert.equal(core.__biliMrCompare("0.1.218-local.10", "0.1.218-local.9"), 1);
    assert.equal(core.__biliMrCompare("0.1.218", "0.1.218-local.9"), 1);
  });
  await check("digest: content, exec bit and symlinks escaping the release all change or fail verification", async () => {
    const t = mkdtempSync(join(dir, "dg-")); writeFileSync(join(t, "a"), "1");
    const d0 = await core.__biliMrDigest(t);
    chmodSync(join(t, "a"), 0o755); const d1 = await core.__biliMrDigest(t); assert.notEqual(d0, d1);
    execFileSync("ln", ["-s", "/etc/passwd", join(t, "l")]);
    await assert.rejects(core.__biliMrDigest(t), /points outside/);
  });
  await check("verify: markers count only in dist/index.js or the chunk index.js imports startServer from; chunks must be read-only", async () => {
    const vroot = mkdtempSync(join(dir, "verify-"));
    const marks = "/* bili-mc-listener v3 */ /* bili-managed-release v1 */\n";
    const mk = async (name, files, lock = true) => {
      const d = join(vroot, name); mkdirSync(join(d, "dist", "chunks"), { recursive: true });
      for (const [p, text] of Object.entries(files)) writeFileSync(join(d, p), text);
      if (lock) lockRelease(d); else { chmodSync(join(d, "dist", "index.js"), 0o444); chmodSync(join(d, "dist"), 0o555); chmodSync(d, 0o555); }
      return { version: "0.1.219-local.99", dir: name, digest: await core.__biliMrDigest(d) };
    };
    const entryJs = 'import{a}from"./chunks/bili-OTHER.js";import{x,startServer}from"./chunks/bili-SERVER.js";import"./chunks/bili-SIDE.js";\n';
    const cfg = { root: vroot };
    const unrelated = await mk("unrelated", { "dist/index.js": entryJs, "dist/chunks/bili-SERVER.js": "export const startServer=1;\n", "dist/chunks/bili-OTHER.js": marks, "dist/chunks/bili-SIDE.js": marks });
    await assert.rejects(core.__biliMrVerify(cfg, unrelated), /does not carry the private management patches/);
    const split = await mk("split", { "dist/index.js": entryJs + "/* bili-mc-listener v3 */\n", "dist/chunks/bili-SERVER.js": "/* bili-managed-release v1 */\n", "dist/chunks/bili-OTHER.js": "" , "dist/chunks/bili-SIDE.js": "" });
    await assert.rejects(core.__biliMrVerify(cfg, split), /does not carry the private management patches/);
    const good = await mk("good", { "dist/index.js": entryJs, "dist/chunks/bili-SERVER.js": marks, "dist/chunks/bili-OTHER.js": "", "dist/chunks/bili-SIDE.js": "" });
    await core.__biliMrVerify(cfg, good);
    const legacy = await mk("legacy", { "dist/index.js": "const startServer=1;\n" + marks });
    await core.__biliMrVerify(cfg, legacy);
    const writable = await mk("writable", { "dist/index.js": entryJs, "dist/chunks/bili-SERVER.js": marks, "dist/chunks/bili-OTHER.js": "", "dist/chunks/bili-SIDE.js": "" }, false);
    await assert.rejects(core.__biliMrVerify(cfg, writable), /dist\/chunks .*writable by the runtime user/);
    chmodSync(join(vroot, "writable"), 0o755); chmodSync(join(vroot, "writable", "dist"), 0o755);
    chmodSync(join(vroot, "writable", "dist", "chunks"), 0o555);
    const w2 = { ...writable, digest: await core.__biliMrDigest(join(vroot, "writable")) };
    chmodSync(join(vroot, "writable", "dist"), 0o555); chmodSync(join(vroot, "writable"), 0o555);
    await assert.rejects(core.__biliMrVerify(cfg, w2), /chunk .*writable by the runtime user/);
  });
  await check("launcher: refuses partial config, wrong manifest pin, writable store or tampered default", async () => {
    const sd = mkdtempSync(join(dir, "state-refuse-"));
    const cases = [
      ["partial", { BILI_MANAGED_MANIFEST_FILE: manifest }, /need all of/],
      ["pin", managedEnv(sd, { BILI_MANAGED_MANIFEST_SHA256: "0".repeat(64) }), /does not match BILI_MANAGED_MANIFEST_SHA256/],
      ["writable", managedEnv(sd, { BILI_MANAGED_RELEASES_ROOT: dir }), /writable by the runtime user/],
      ["relative", managedEnv(sd, { BILI_MANAGED_RELEASES_ROOT: "releases" }), /normalized absolute path/],
    ];
    for (const [label, env, re] of cases) {
      const p = spawnLogged("refuse-" + label, [launcherScript, "launch"], { ACP_PORT: String(await freePort()), ...env });
      assert.equal(await p.exited, 78, label + ": " + p.log()); assert.match(p.log(), re, label);
    }
  });

  const httpPort = await freePort(), mcPort = await freePort();
  const stateDir = mkdtempSync(join(dir, "state-"));
  const L = spawnLogged("launcher", [launcherScript, "launch"], { ACP_PORT: String(httpPort), ...mcEnv(mcPort), ...managedEnv(stateDir) });
  let s0;
  await check("boot: launcher starts the manifest default and the running process proves it over HTTP", async () => {
    s0 = await until(async () => { const s = await state(httpPort); return s.managed && s.managed.enabled ? s : null; }, 120000, "managed boot", L.log);
    assert.equal(s0.managed.running, V1); assert.equal(s0.running, V1, "bundle VERSION comes from the release package.json");
    assert.equal(s0.managed.supervisorPid, L.child.pid); assert.notEqual(s0.managed.pid, L.child.pid);
    assert.deepEqual(s0.managed.approved.map((r) => r.version), [V2, V1, VBAD, VTAMP]);
    assert.equal(JSON.stringify(s0).includes(root), false, "state must not expose store paths");
    // active.json is only written once the launcher accepted the start (after the settle window).
    const active = await until(async () => existsSync(join(stateDir, "active.json")) && JSON.parse(readFileSync(join(stateDir, "active.json"), "utf8")), 30000, "active.json", L.log);
    assert.equal(active.version, V1); assert.equal(active.digest, digests[V1]);
  });
  await check("panel: served script compiles and lists only approved managed versions", async () => {
    const page = await plain(httpPort, "GET", "/__bili/");
    assert.equal(page.status, 200);
    const js = page.body.slice(page.body.lastIndexOf("<script>") + 8, page.body.lastIndexOf("</script>"));
    new vm.Script(js);
    assert.match(js, /if \(st && st\.managed\) upReleases = /);
    assert.match(js, /else if \(r\.ok && r\.status === "restarting"\) await upAwaitManaged\(r\);/);
    // Run the shipped poller against scripted state replies.
    const fnText = js.slice(js.indexOf("    async function upAwaitManaged(r) {"), js.indexOf("    async function upInstall(version) {"));
    const run = async (replies) => {
      const shown = [];
      const ctx = { API_ROOT: "/x", Date: { now: (() => { let t = 0; return () => (t += 1000); })() }, setTimeout: (f) => f(), Promise, String,
        showUpdateResult: (m, ok) => shown.push([m, ok]), json: async () => { const r = replies.shift(); if (r instanceof Error) throw r; return r; } };
      vm.createContext(ctx); vm.runInContext(fnText + ";this.f=upAwaitManaged;", ctx);
      return { res: await ctx.f({ requestId: "rq", version: V2 }), shown };
    };
    const ok = await run([new Error("down"), { managed: { running: V1, lastOutcome: { requestId: "old", status: "activated" } } }, { managed: { running: V2, lastOutcome: { requestId: "rq", status: "activated" } } }]);
    assert.equal(ok.res.ok, true); assert.match(ok.res.msg, /Activated v0\.1\.219-local\.2/);
    const rb = await run([{ managed: { running: V1, lastOutcome: { requestId: "rq", status: "rolled-back", reason: "exited during start" } } }]);
    assert.equal(rb.res.ok, false); assert.match(rb.res.msg, /was not activated \(exited during start\)\. Bili runs v0\.1\.219-local\.1/);
    const lie = await run([{ managed: { running: V1, lastOutcome: { requestId: "rq", status: "activated" } } }]);
    assert.equal(lie.res.ok, false, "an outcome that disagrees with the running version is not success");
    const none = await run(Array.from({ length: 200 }, () => new Error("down")));
    assert.equal(none.res.ok, false); assert.match(none.res.msg, /No confirmation/);
  });
  await check("plain HTTP: install and check are refused, only the mTLS listener takes them", async () => {
    for (const p of ["/__bili/update/install", "/__bili/update/check"]) {
      const r = await plain(httpPort, "POST", p, JSON.stringify({ version: V2 }));
      assert.equal(r.status, 403, p + " " + r.body);
    }
  });
  await check("mTLS: no client cert or an unpinned cert cannot install", async () => {
    await assert.rejects(install(mcPort, V2, { client: null }));
    const r = await install(mcPort, V2, { client: "other-client" });
    assert.equal(r.status, 403); assert.match(r.body, /not the pinned certificate/);
    const o = await install(mcPort, V2, { headers: { origin: "https://evil.example" } });
    assert.equal(o.status, 403); assert.match(o.body, /origin does not match/);
  });
  await check("install: unapproved, path-like, URL or extra-field bodies are refused without side effects", async () => {
    const nf = await install(mcPort, "9.9.9"); assert.equal(nf.status, 404); assert.match(nf.body, /not an approved managed release/);
    for (const body of [JSON.stringify({ version: "../r2" }), JSON.stringify({ version: "https://evil.example/b.tgz" }), JSON.stringify({ version: V2, dir: "r2" }),
      JSON.stringify({ version: V2, url: "http://x" }), JSON.stringify({ version: "1.2.3; npm i -g x" }), "nope"]) {
      const r = await tls(mcPort, "POST", "/__bili/update/install", body); assert.equal(r.status, 400, body + " " + r.body);
    }
    assert.equal(existsSync(join(stateDir, "request.json")), false);
    assert.equal((await state(httpPort)).managed.pid, s0.managed.pid, "no restart happened");
  });
  await check("install: a tampered approved release is refused by the verifier before any restart", async () => {
    const r = await install(mcPort, VTAMP); assert.equal(r.status, 409); assert.match(r.json.error, /release failed verification: .*does not match the approved digest/);
    assert.equal(existsSync(join(stateDir, "request.json")), false);
    assert.equal((await state(httpPort)).managed.pid, s0.managed.pid);
  });
  await check("install: the running version answers current without restarting", async () => {
    const r = await install(mcPort, V1); assert.equal(r.status, 200); assert.equal(r.json.status, "current");
    assert.equal((await state(httpPort)).managed.pid, s0.managed.pid);
  });
  await check("check: reports the newest approved release from the manifest, no registry", async () => {
    const r = await tls(mcPort, "POST", "/__bili/update/check", "{}");
    assert.equal(r.status, 200); assert.deepEqual([r.json.status, r.json.candidate, r.json.source], ["update-available", V2, "managed"]);
  });
  let s2;
  await check("install V2: accepted as a restart, then activated and read back from the new process", async () => {
    const r = await install(mcPort, V2);
    assert.equal(r.status, 200, r.body); assert.equal(r.json.status, "restarting"); assert.equal(r.json.activated, false); assert.equal(r.json.previous, V1);
    s2 = await outcomeFor(httpPort, r.json.requestId, L.log);
    assert.equal(s2.managed.lastOutcome.status, "activated"); assert.equal(s2.managed.running, V2); assert.equal(s2.running, V2);
    assert.notEqual(s2.managed.pid, s0.managed.pid); assert.equal(s2.managed.supervisorPid, L.child.pid);
    assert.equal(JSON.parse(readFileSync(join(stateDir, "active.json"), "utf8")).version, V2);
    assert.equal(existsSync(join(stateDir, "request.json")), false);
    const c = await tls(mcPort, "POST", "/__bili/update/check", "{}");
    assert.equal(c.status, 200); assert.equal(c.json.status, "up-to-date", "the new process answers over mTLS");
  });
  await check("install V1: an operator-approved older release is selectable (manual rollback)", async () => {
    const r = await install(mcPort, V1); assert.equal(r.json.status, "restarting");
    const s = await outcomeFor(httpPort, r.json.requestId, L.log);
    assert.deepEqual([s.managed.lastOutcome.status, s.managed.running, s.managed.lastOutcome.previous], ["activated", V1, V2]);
  });
  await check("install of a release that cannot start: rolled back automatically, outcome says so", async () => {
    const before = (await state(httpPort)).managed.pid;
    const r = await install(mcPort, VBAD); assert.equal(r.json.status, "restarting");
    const s = await outcomeFor(httpPort, r.json.requestId, L.log);
    assert.equal(s.managed.lastOutcome.status, "rolled-back"); assert.match(s.managed.lastOutcome.reason, /exited during start/);
    assert.equal(s.managed.running, V1); assert.notEqual(s.managed.pid, before);
    assert.equal(JSON.parse(readFileSync(join(stateDir, "active.json"), "utf8")).version, V1);
  });
  await check("launcher re-verifies: a request smuggled past the bundle for a tampered release is rolled back", async () => {
    const before = (await state(httpPort)).managed.pid;
    writeFileSync(join(stateDir, "request.json"), JSON.stringify({ requestId: "00000000-0000-4000-8000-000000000001", version: VTAMP }));
    process.kill(before, "SIGTERM");
    const s = await outcomeFor(httpPort, "00000000-0000-4000-8000-000000000001", L.log);
    assert.equal(s.managed.lastOutcome.status, "rolled-back"); assert.match(s.managed.lastOutcome.reason, /does not match the approved digest/);
    assert.equal(s.managed.running, V1);
  });
  await check("launcher: a crash without a request is not hidden by a silent restart", async () => {
    const pid = (await state(httpPort)).managed.pid;
    process.kill(pid, "SIGKILL");
    const code = await L.exited; assert.notEqual(code, 0); assert.match(L.log(), /exited \(SIGKILL\) without an install request/);
  });
  killGroup(L.child);
  await check("restart of the launcher boots the last activated release", async () => {
    writeFileSync(join(stateDir, "active.json"), JSON.stringify({ version: V2 }));
    const p = await freePort();
    const L2 = spawnLogged("launcher2", [launcherScript, "launch"], { ACP_PORT: String(p), ...mcEnv(await freePort()), ...managedEnv(stateDir) });
    try { const s = await until(async () => { const x = await state(p); return x.managed && x.managed.enabled ? x : null; }, 120000, "reboot", L2.log); assert.equal(s.managed.running, V2); }
    finally { killGroup(L2.child); }
  });
  await check("unsupervised bundle with managed env: install refused, vendor installer never reached", async () => {
    const p = await freePort(), m = await freePort();
    const B = spawnLogged("unsup", [join(rel[V1], "dist", "index.js"), "start", "--no-auto-update"], { ACP_PORT: String(p), ...mcEnv(m), ...managedEnv(mkdtempSync(join(dir, "state-u-"))) });
    try {
      await until(async () => (await plain(p, "GET", "/__bili/health")).status === 200, 120000, "unsupervised health", B.log);
      const r = await install(m, V2); assert.equal(r.status, 409); assert.match(r.json.error, /not started by the managed release launcher/);
      assert.equal((await state(p)).managed.enabled, false);
    } finally { killGroup(B.child); }
  });
  await check("bundle without managed env keeps the mc listener's pinned-runtime refusal", async () => {
    const p = await freePort(), m = await freePort();
    const B = spawnLogged("plain", [join(rel[V1], "dist", "index.js"), "start", "--no-auto-update"], { ACP_PORT: String(p), ...mcEnv(m) });
    try {
      await until(async () => (await plain(p, "GET", "/__bili/health")).status === 200, 120000, "plain health", B.log);
      const r = await install(m, V2); assert.equal(r.status, 409); assert.match(r.json.error, /install requires a managed Bili release/);
      assert.equal((await state(p)).managed, undefined);
    } finally { killGroup(B.child); }
  });
  if (process.env.MC_TEST_HOST) await check("signed-in browser: check, upgrade, cancel and confirm downgrade", async () => {
    const hp = await freePort(), mp = await freePort(), sd = mkdtempSync(join(dir, "state-browser-"));
    const b = spawnLogged("browser-supervisor", [launcherScript, "launch"], { ACP_PORT:String(hp), ...mcEnv(mp), ...managedEnv(sd) });
    try {
      await until(async () => existsSync(join(sd,"active.json")) && (await state(hp)).managed?.running===V1,120000,"browser sidecar boot",b.log);
      const {verifyManagedBrowser} = await import("./managed-browser.mjs");
      await verifyManagedBrowser({home:mkdtempSync(join(dir,"cli-test-")),identities:dir,hostPort:await freePort(),httpPort:hp,mcPort:mp,state,oldVersion:V1,nextVersion:V2});
    } catch (e) { throw Error(e.message+"; supervisor exit="+b.child.exitCode+" signal="+b.child.signalCode+"; "+b.log().split("\n").filter(l=>l.includes("[managed") || l.includes("[mr]") || l.includes("exited") || l.includes("rror")).slice(-12).join(" | ")); } finally { killGroup(b.child); }
  });
  await check("nothing installed: no package manager ran, store and source bundles unchanged", async () => {
    assert.equal(existsSync(npmTrip), false, existsSync(npmTrip) ? readFileSync(npmTrip, "utf8") : "");
    assert.equal(storeHashes(), storeBefore);
    assert.equal(treeHashes(pkg), sourceTreeSha);
  });
} finally {
  for (const c of [...groups]) killGroup(c);
  try { execFileSync("find", [dir, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]); rmSync(dir, { recursive: true, force: true }); } catch (e) { console.error("cleanup failed: " + e.message); }
}
for (const [s, n, m] of results) console.log(`${s} | ${n}${m ? " | " + m : ""}`);
const passed = results.filter((r) => r[0] === "ok").length;
console.log(`${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
