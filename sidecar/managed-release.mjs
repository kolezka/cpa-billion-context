#!/usr/bin/env node
// Managed private Bili releases: an operator-pinned manifest of pre-provisioned, digest-checked
// release directories, plus the supervisor that activates a selected release and rolls back on failure.
// The __biliMr* functions are also embedded verbatim into the Bili bundle by patch-managed-release.mjs,
// so they must stay self-contained (builtins via require, no module-level state).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export function __biliMrVersionOk(v) {
  return typeof v === "string" && v.length <= 64 && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
}

// SemVer precedence; build metadata is ignored.
export function __biliMrCompare(a, b) {
  const parse = (v) => { const m = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([^+]+))?/.exec(v); return { n: [m[1], m[2], m[3]].map(Number), pre: m[4] === undefined ? null : m[4].split(".") }; };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i] ? -1 : 1;
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = /^[0-9]+$/.test(p), qn = /^[0-9]+$/.test(q);
    if (pn && qn) { if (Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1; }
    else if (pn !== qn) return pn ? -1 : 1;
    else if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

export function __biliMrParseManifest(text) {
  let m;
  try { m = JSON.parse(text); } catch { throw new Error("manifest is not valid JSON"); }
  const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
  if (!plain(m) || Object.keys(m).sort().join(",") !== "default,releases,schema,scope") throw new Error("manifest must have exactly the keys schema, scope, default, releases");
  if (m.schema !== "bili-managed-releases/1") throw new Error('manifest schema must be "bili-managed-releases/1"');
  if (m.scope !== "node") throw new Error('manifest scope must be "node": this runtime selects a release per node and has no provider-wide rollout');
  if (!Array.isArray(m.releases) || m.releases.length < 1 || m.releases.length > 32) throw new Error("manifest releases must list 1 to 32 entries");
  const versions = new Set(), dirs = new Set(), out = [];
  for (const r of m.releases) {
    if (!plain(r)) throw new Error("manifest release entries must be objects");
    const keys = Object.keys(r);
    if (keys.some((k) => !["version", "dir", "digest", "notes"].includes(k)) || !["version", "dir", "digest"].every((k) => keys.includes(k))) throw new Error("manifest release entries take version, dir, digest and optional notes");
    if (!__biliMrVersionOk(r.version)) throw new Error("manifest release version is not plain semver: " + JSON.stringify(r.version));
    if (typeof r.dir !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(r.dir) || r.dir.includes("..")) throw new Error("manifest release dir must be one plain directory name: " + JSON.stringify(r.dir));
    if (typeof r.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(r.digest)) throw new Error("manifest release digest must be sha256:<64 hex>");
    if (r.notes !== undefined && (typeof r.notes !== "string" || r.notes.length > 200 || /[\u0000-\u001f\u007f]/.test(r.notes))) throw new Error("manifest release notes must be a short single-line string");
    if (versions.has(r.version) || dirs.has(r.dir)) throw new Error("manifest lists a version or dir twice");
    versions.add(r.version); dirs.add(r.dir);
    out.push({ version: r.version, dir: r.dir, digest: r.digest, notes: r.notes || "" });
  }
  if (!versions.has(m.default)) throw new Error("manifest default must be one of the listed versions");
  out.sort((a, b) => __biliMrCompare(b.version, a.version));
  return { scope: "node", default: m.default, releases: out };
}

export function __biliMrReadOnly(p, label) {
  const fs = require("node:fs");
  if (fs.lstatSync(p).isSymbolicLink()) throw new Error(label + " must not be a symlink");
  try { fs.accessSync(p, fs.constants.W_OK); } catch { return; }
  throw new Error(label + " " + p + " is writable by the runtime user; provision it root-owned and read-only");
}

// Returns null when managed releases are not configured; throws on any partial or unsafe configuration.
export function __biliMrConfig(env) {
  const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
  const keys = ["BILI_MANAGED_MANIFEST_FILE", "BILI_MANAGED_MANIFEST_SHA256", "BILI_MANAGED_RELEASES_ROOT", "BILI_MANAGED_STATE_DIR"];
  const set = keys.filter((k) => typeof env[k] === "string" && env[k] !== "");
  if (set.length === 0) return null;
  if (set.length !== keys.length) throw new Error("managed releases need all of " + keys.join(", "));
  for (const k of ["BILI_MANAGED_MANIFEST_FILE", "BILI_MANAGED_RELEASES_ROOT", "BILI_MANAGED_STATE_DIR"]) {
    if (!path.isAbsolute(env[k]) || path.normalize(env[k]) !== env[k] || env[k].length > 1 && env[k].endsWith("/")) throw new Error(k + " must be a normalized absolute path");
  }
  if (!/^[0-9a-f]{64}$/.test(env.BILI_MANAGED_MANIFEST_SHA256)) throw new Error("BILI_MANAGED_MANIFEST_SHA256 must be 64 lowercase hex characters");
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new Error("managed releases refuse to run as root, which can write the read-only release store");
  __biliMrReadOnly(env.BILI_MANAGED_MANIFEST_FILE, "manifest");
  __biliMrReadOnly(env.BILI_MANAGED_RELEASES_ROOT, "release root");
  if (!fs.statSync(env.BILI_MANAGED_RELEASES_ROOT).isDirectory()) throw new Error("release root is not a directory");
  const bytes = fs.readFileSync(env.BILI_MANAGED_MANIFEST_FILE);
  const got = crypto.createHash("sha256").update(bytes).digest("hex");
  if (got !== env.BILI_MANAGED_MANIFEST_SHA256) throw new Error("manifest sha256 " + got + " does not match BILI_MANAGED_MANIFEST_SHA256");
  const manifest = __biliMrParseManifest(bytes.toString("utf8"));
  const st = fs.lstatSync(env.BILI_MANAGED_STATE_DIR);
  if (!st.isDirectory()) throw new Error("BILI_MANAGED_STATE_DIR must be a directory");
  fs.accessSync(env.BILI_MANAGED_STATE_DIR, fs.constants.W_OK);
  return { root: env.BILI_MANAGED_RELEASES_ROOT, stateDir: env.BILI_MANAGED_STATE_DIR, manifestSha256: got, manifest };
}

// Digest of a release tree: every entry's type, path, exec bit and content hash, in byte order.
export async function __biliMrDigest(dir) {
  const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
  const lines = [];
  let count = 0;
  const inside = (p) => p === dir || p.startsWith(dir + path.sep);
  const walk = async (rel) => {
    const names = (await fs.promises.readdir(rel ? path.join(dir, rel) : dir)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const n of names) {
      if (++count > 200000) throw new Error("release has too many entries");
      const r = rel ? rel + "/" + n : n, p = path.join(dir, r), st = await fs.promises.lstat(p);
      if (st.isDirectory()) { lines.push("D " + JSON.stringify(r)); await walk(r); }
      else if (st.isFile()) {
        const h = crypto.createHash("sha256");
        for await (const c of fs.createReadStream(p)) h.update(c);
        lines.push("F " + JSON.stringify(r) + " " + ((st.mode & 0o111) ? "x" : "-") + " " + h.digest("hex"));
      } else if (st.isSymbolicLink()) {
        const t = await fs.promises.readlink(p);
        if (path.isAbsolute(t) || !inside(path.resolve(path.dirname(p), t))) throw new Error("release symlink " + r + " points outside the release");
        lines.push("L " + JSON.stringify(r) + " " + JSON.stringify(t));
      } else throw new Error("release entry " + r + " is not a file, directory or symlink");
    }
  };
  await walk("");
  return "sha256:" + crypto.createHash("sha256").update(lines.join("\n") + "\n").digest("hex");
}

export async function __biliMrVerify(cfg, entry) {
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(cfg.root, entry.dir), bundle = path.join(dir, "dist", "index.js");
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(cfg.root), entry.dir)) throw new Error("release " + entry.version + " resolves outside the release root");
  __biliMrReadOnly(dir, "release " + entry.version);
  __biliMrReadOnly(path.join(dir, "dist"), "release " + entry.version + " dist");
  __biliMrReadOnly(bundle, "release " + entry.version + " bundle");
  // Since 0.1.219 the code is split into dist/chunks/*.js; those must be as immutable as the bundle.
  const chunks = path.join(dir, "dist", "chunks");
  if (fs.existsSync(chunks)) {
    __biliMrReadOnly(chunks, "release " + entry.version + " dist/chunks");
    for (const n of fs.readdirSync(chunks).sort()) __biliMrReadOnly(path.join(chunks, n), "release " + entry.version + " chunk");
  }
  const got = await __biliMrDigest(fs.realpathSync(dir));
  if (got !== entry.digest) throw new Error("release " + entry.version + " digest " + got + " does not match the approved digest");
  // The markers must sit together in the server module: dist/index.js itself (0.1.218), or the one chunk
  // that dist/index.js statically imports startServer from (0.1.219 and later). Other chunks do not count.
  const entryText = fs.readFileSync(bundle, "utf8");
  const servers = [];
  for (const m of entryText.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/chunks\/([A-Za-z0-9_-]+\.js)"/g)) {
    if (m[1].split(",").some((s) => s.trim().split(/\s+/)[0] === "startServer")) servers.push(m[2]);
  }
  if (servers.length > 1) throw new Error("release " + entry.version + " imports startServer from more than one chunk");
  const serverText = servers.length ? fs.readFileSync(path.join(chunks, servers[0]), "utf8") : entryText;
  // Markers are split so this check, once embedded in the bundle, does not count as a marker itself.
  const mark = (n) => "/* bili-" + n + " */";
  if (!serverText.includes(mark("mc-listener v3")) || !serverText.includes(mark("managed-release v1"))) throw new Error("release " + entry.version + " does not carry the private management patches");
  return { dir, bundle };
}

export function __biliMrReadJson(file) {
  const fs = require("node:fs");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e && e.code === "ENOENT") return null; throw e; }
  try { const v = JSON.parse(text); return v !== null && typeof v === "object" && !Array.isArray(v) ? v : { corrupt: true }; } catch { return { corrupt: true }; }
}

export function __biliMrWriteJson(file, value) {
  const fs = require("node:fs");
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---- supervisor -------------------------------------------------------------

const http = require("node:http");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const log = (msg) => process.stderr.write("[managed] " + msg + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getState(port) {
  return new Promise((ok, no) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/__bili/update/state", timeout: 3000 }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; });
      res.on("end", () => { try { ok({ status: res.statusCode, body: JSON.parse(b) }); } catch { no(new Error("state is not JSON")); } });
    });
    req.on("error", no); req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end();
  });
}

export async function launch(env = process.env) {
  let cfg;
  try { cfg = __biliMrConfig(env); if (!cfg) throw new Error("managed releases are not configured"); }
  catch (e) { log("refusing to start: " + e.message); process.exit(78); }
  const port = Number(env.ACP_PORT || 8790);
  const startTimeout = Number(env.BILI_MANAGED_START_TIMEOUT_MS || 120000);
  const settleMs = Number(env.BILI_MANAGED_SETTLE_MS || 3000);
  const file = (n) => path.join(cfg.stateDir, n);
  const find = (v) => cfg.manifest.releases.find((r) => r.version === v) || null;
  let child = null, current = null, stopping = false, childExit = null;

  const onSignal = (sig) => { stopping = true; if (child) child.kill(sig); else process.exit(0); };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));

  const kill = async (c) => {
    if (c.exitCode !== null || c.signalCode !== null) return;
    const done = new Promise((r) => c.once("exit", r));
    c.kill("SIGTERM");
    if (await Promise.race([done.then(() => true), sleep(30000).then(() => false)])) return;
    c.kill("SIGKILL"); await done;
  };

  // Starts and health-checks one release; resolves with the live child or throws with the reason.
  const start = async (entry) => {
    const { bundle } = await __biliMrVerify(cfg, entry);
    const c = spawn(process.execPath, [bundle, "start", "--no-auto-update"], {
      env: { ...env, BILI_MANAGED_SUPERVISOR_PID: String(process.pid), BILI_MANAGED_RUNNING_VERSION: entry.version, BILI_MANAGED_RUNNING_DIGEST: entry.digest },
      stdio: ["ignore", "inherit", "inherit"],
    });
    let exited = null;
    c.once("exit", (code, sig) => { exited = sig || String(code); });
    const deadline = Date.now() + startTimeout;
    let healthy = false;
    while (!healthy) {
      if (exited !== null) throw new Error("release " + entry.version + " exited during start (" + exited + ")");
      if (stopping) { await kill(c); throw new Error("stopping"); }
      if (Date.now() > deadline) { await kill(c); throw new Error("release " + entry.version + " did not report itself healthy within " + startTimeout + "ms"); }
      try {
        const r = await getState(port);
        const m = r.body && r.body.managed;
        healthy = r.status === 200 && m && m.enabled === true && m.running === entry.version && m.pid === c.pid && m.supervisorPid === process.pid;
      } catch {}
      if (!healthy) await sleep(300);
    }
    await sleep(settleMs);
    if (exited !== null) throw new Error("release " + entry.version + " exited right after start (" + exited + ")");
    return c;
  };

  const outcome = (o) => __biliMrWriteJson(file("outcome.json"), { ...o, at: new Date().toISOString() });
  const takeRequest = () => {
    const req = __biliMrReadJson(file("request.json"));
    if (req) fs.rmSync(file("request.json"), { force: true });
    return req;
  };
  const adopt = (c, entry) => {
    child = c; current = entry;
    __biliMrWriteJson(file("active.json"), { version: entry.version, digest: entry.digest });
    childExit = c.exitCode !== null || c.signalCode !== null ? Promise.resolve({ code: c.exitCode, sig: c.signalCode }) : new Promise((r) => c.once("exit", (code, sig) => r({ code, sig })));
  };

  // Boot: last activated release, else the manifest default.
  const active = __biliMrReadJson(file("active.json"));
  let boot = active && find(active.version) || find(cfg.manifest.default);
  const fallback = find(cfg.manifest.default);
  try { adopt(await start(boot), boot); }
  catch (e) {
    if (stopping) process.exit(0);
    log("boot of " + boot.version + " failed: " + e.message);
    if (boot === fallback) { outcome({ requestId: null, version: boot.version, status: "failed", running: null, reason: e.message }); process.exit(1); }
    try { adopt(await start(fallback), fallback); }
    catch (e2) { outcome({ requestId: null, version: fallback.version, status: "failed", running: null, reason: e2.message }); process.exit(1); }
    outcome({ requestId: null, version: boot.version, status: "rolled-back", running: fallback.version, previous: boot.version, reason: e.message });
  }
  log("running " + current.version + " (pid " + child.pid + ")");

  for (;;) {
    const { code, sig } = await childExit;
    if (stopping) process.exit(code === null ? 0 : code);
    const req = takeRequest();
    if (!req) { log(current.version + " exited (" + (sig || code) + ") without an install request"); process.exit(code === null ? 1 : code || 1); }
    const requestId = typeof req.requestId === "string" && /^[0-9a-f-]{36}$/.test(req.requestId) ? req.requestId : randomUUID();
    const previous = current;
    const target = __biliMrVersionOk(req.version) ? find(req.version) : null;
    let reason = null;
    if (!target) reason = "requested version is not an approved managed release";
    else {
      log("applying " + target.version + " (request " + requestId + ")");
      try { adopt(await start(target), target); }
      catch (e) { reason = e.message; }
    }
    if (reason === null) { outcome({ requestId, version: target.version, status: "activated", running: target.version, previous: previous.version }); log("activated " + target.version); continue; }
    if (stopping) process.exit(0);
    log("install failed (" + reason + "); restoring " + previous.version);
    try { adopt(await start(previous), previous); }
    catch (e) { outcome({ requestId, version: req.version || null, status: "failed", running: null, previous: previous.version, reason: reason + "; restoring " + previous.version + " also failed: " + e.message }); process.exit(1); }
    outcome({ requestId, version: req.version || null, status: "rolled-back", running: previous.version, previous: previous.version, reason });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "digest" && arg) console.log(await __biliMrDigest(fs.realpathSync(arg)));
  else if (cmd === "launch") await launch();
  else { console.error("usage: managed-release.mjs digest <release dir> | launch"); process.exit(64); }
}
