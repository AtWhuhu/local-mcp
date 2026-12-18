"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_PORT_MIN = 20000;
const DEFAULT_PORT_MAX = 45000;

function isExcludedStickyPort(port) {
  return port === 22083 || (port >= 20241 && port <= 20249);
}

function sanitizeProfileSlug(raw) {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 40);
  if (!clean || clean === "default") return "";
  return clean;
}

function resolveCoordDir({ homedir = os.homedir(), env = process.env } = {}) {
  const override = String(env?.LOCAL_MCP_COORD_DIR || "").trim();
  if (override) return path.resolve(override);
  return path.join(homedir || os.homedir(), ".local-mcp-locks");
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function safeReadJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseDesktopMultiInstanceArgs(argv = process.argv, env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  let rawProfile = String(env?.LOCAL_MCP_PROFILE || env?.LOCAL_MCP_INSTANCE_ID || "").trim();
  let wantsNewInstance = env?.LOCAL_MCP_NEW_INSTANCE === "1";

  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] || "");
    if (arg === "--new-instance" || arg === "--multi-instance" || arg === "--ctrl-multi") {
      wantsNewInstance = true;
    } else if (arg.startsWith("--profile=")) {
      rawProfile = arg.slice("--profile=".length);
    } else if (arg === "--profile" && i + 1 < list.length) {
      rawProfile = String(list[i + 1] || "");
      i += 1;
    } else if (arg.startsWith("--instance=")) {
      rawProfile = arg.slice("--instance=".length);
    } else if (arg === "--instance" && i + 1 < list.length) {
      rawProfile = String(list[i + 1] || "");
      i += 1;
    }
  }

  const profileSlug = sanitizeProfileSlug(rawProfile);
  return {
    profileSlug,
    wantsNewInstance,
    explicitMulti: Boolean(profileSlug || wantsNewInstance),
  };
}

function detectCtrlLaunchModifier({
  platform = process.platform,
  argv = process.argv,
  env = process.env,
  execFileSyncFn = execFileSync,
} = {}) {
  if (env?.LOCAL_MCP_CTRL_LAUNCH === "1" || (Array.isArray(argv) && argv.includes("--ctrl-multi"))) {
    return true;
  }
  if (platform !== "win32") return false;
  try {
    const psBin = path.join(
      env?.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
    const script =
      "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern short GetAsyncKeyState(int vKey);' -Name K -Namespace W; if (([W.K]::GetAsyncKeyState(0x11) -band 0x8000) -ne 0) { exit 0 } else { exit 1 }";
    execFileSyncFn(psBin, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function isInstanceLockAlive(lockPath) {
  const data = safeReadJson(lockPath);
  if (!data || !data.pid) return false;
  if (Number(data.pid) === process.pid) return false;
  return isPidAlive(data.pid);
}

function writeInstanceLockFile({ dataDir, instanceId = "", mode = "desktop", pid = process.pid } = {}) {
  if (!dataDir) return "";
  const lockPath = path.join(dataDir, "instance.lock.json");
  try {
    writeJsonAtomic(lockPath, {
      pid: Number(pid) || process.pid,
      instanceId: String(instanceId || ""),
      mode: String(mode || "desktop"),
      dataDir: path.resolve(dataDir),
      startedAt: new Date().toISOString(),
    });
    return lockPath;
  } catch {
    return "";
  }
}

function releaseInstanceLockFile({ dataDir, pid = process.pid } = {}) {
  if (!dataDir) return;
  const lockPath = path.join(dataDir, "instance.lock.json");
  try {
    const cur = safeReadJson(lockPath);
    if (!cur || Number(cur.pid) === Number(pid) || !isPidAlive(cur.pid)) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {}
}

function allocateAutoInstanceSlot({
  baseProfilesDir,
  prefix = "instance-",
  maxSlots = 64,
  ownerPid = process.pid,
  scopePrefix = "desktop",
} = {}) {
  fs.mkdirSync(baseProfilesDir, { recursive: true });
  for (let idx = 2; idx <= maxSlots; idx += 1) {
    const slotName = `${prefix}${idx}`;
    const slotDir = path.join(baseProfilesDir, slotName);
    const lockPath = path.join(slotDir, "instance.lock.json");
    if (isInstanceLockAlive(lockPath)) {
      continue;
    }
    const instanceId = scopePrefix ? `${scopePrefix}:${slotName}` : slotName;
    fs.mkdirSync(slotDir, { recursive: true });
    writeInstanceLockFile({ dataDir: slotDir, instanceId, mode: scopePrefix || "desktop", pid: ownerPid });
    return { slotName, instanceId, dataDir: slotDir };
  }
  const fallbackSlug = `instance-${Date.now().toString(36)}`;
  const fallbackDir = path.join(baseProfilesDir, fallbackSlug);
  const fallbackId = scopePrefix ? `${scopePrefix}:${fallbackSlug}` : fallbackSlug;
  fs.mkdirSync(fallbackDir, { recursive: true });
  writeInstanceLockFile({ dataDir: fallbackDir, instanceId: fallbackId, mode: scopePrefix || "desktop", pid: ownerPid });
  return { slotName: fallbackSlug, instanceId: fallbackId, dataDir: fallbackDir };
}

function buildInstanceRegistryFilePath(coordDir, instanceKey) {
  const hash = crypto.createHash("sha256").update(String(instanceKey || "")).digest("hex").slice(0, 20);
  return path.join(coordDir, "instances", `${hash}.json`);
}

function registerActiveInstancePort({
  coordDir,
  instanceKey,
  pid = process.pid,
  backendPid = 0,
  mode = "desktop",
  instanceId = "",
  deviceId = "",
  dataDir = "",
  port = 0,
  publicOrigin = "",
  provider = "",
} = {}) {
  if (!coordDir || !instanceKey) return "";
  const filePath = buildInstanceRegistryFilePath(coordDir, instanceKey);
  try {
    writeJsonAtomic(filePath, {
      instanceKey: String(instanceKey),
      pid: Number(pid) || process.pid,
      backendPid: Number(backendPid) || 0,
      mode: String(mode || "desktop"),
      instanceId: String(instanceId || ""),
      deviceId: String(deviceId || ""),
      dataDir: dataDir ? path.resolve(dataDir) : "",
      port: Number(port) || 0,
      publicOrigin: String(publicOrigin || ""),
      provider: String(provider || ""),
      updatedAt: new Date().toISOString(),
    });
    return filePath;
  } catch {
    return "";
  }
}

function unregisterActiveInstancePort({ coordDir, instanceKey, pid = process.pid } = {}) {
  if (!coordDir || !instanceKey) return;
  const filePath = buildInstanceRegistryFilePath(coordDir, instanceKey);
  try {
    const existing = safeReadJson(filePath);
    if (!existing || Number(existing.pid) === Number(pid) || !isPidAlive(existing.pid)) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {}
}

function listLiveInstances({ coordDir, excludePid = 0, excludeDataDir = "" } = {}) {
  if (!coordDir) return [];
  const dir = path.join(coordDir, "instances");
  if (!fs.existsSync(dir)) return [];
  const normExcludeDir = excludeDataDir ? path.resolve(excludeDataDir).toLowerCase() : "";
  const live = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(dir, name);
    const data = safeReadJson(full);
    if (!data) continue;
    const mainAlive = isPidAlive(data.pid);
    const backendAlive = Number(data.backendPid) > 0 && isPidAlive(data.backendPid);
    if (!mainAlive && !backendAlive) {
      try {
        fs.rmSync(full, { force: true });
      } catch {}
      continue;
    }
    const normDataDir = data.dataDir ? path.resolve(data.dataDir).toLowerCase() : "";
    if (excludePid && Number(data.pid) === Number(excludePid) && (!normExcludeDir || normDataDir === normExcludeDir)) {
      continue;
    }
    if (normExcludeDir && normDataDir === normExcludeDir) {
      continue;
    }
    live.push(data);
  }
  return live;
}

function isPortBindable(port, host = "127.0.0.1") {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return Promise.resolve({ ok: false, code: "EINVAL" });
  }
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref?.();
    srv.once("error", (err) => {
      resolve({ ok: false, code: err?.code || "ERR" });
    });
    srv.listen(num, host, () => {
      srv.close(() => resolve({ ok: true }));
    });
  });
}

function probeLocalMcpHealth(port, { host = "127.0.0.1", timeoutMs = 600 } = {}) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return Promise.resolve({ isLocalMcp: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        host,
        port: num,
        path: "/health",
        method: "GET",
        agent: false,
        headers: { accept: "application/json", connection: "close" },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (parsed && typeof parsed === "object" && (parsed.mcpPath || parsed.service === "local-mcp" || parsed.deviceId)) {
              done({
                isLocalMcp: true,
                deviceId: String(parsed.deviceId || ""),
                name: String(parsed.name || ""),
                version: String(parsed.version || ""),
              });
              return;
            }
          } catch {}
          done({ isLocalMcp: false });
        });
      }
    );
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {}
      done({ isLocalMcp: false });
    });
    req.on("error", () => done({ isLocalMcp: false }));
    req.end();
  });
}

async function inspectPortConflict({
  port,
  host = "127.0.0.1",
  coordDir = "",
  selfPid = process.pid,
  selfDataDir = "",
  extraPidFiles = [],
} = {}) {
  const bind = await isPortBindable(port, host);
  if (bind.ok) {
    return { ok: true, available: true, code: "", ownerKind: "free", ownerInfo: null };
  }

  const numPort = Number(port);
  const live = listLiveInstances({ coordDir, excludePid: selfPid, excludeDataDir: selfDataDir });
  const regOwner = live.find((item) => Number(item.port) === numPort);
  if (regOwner) {
    return {
      ok: false,
      available: false,
      code: bind.code,
      ownerKind: "localmcp-instance",
      ownerInfo: {
        pid: Number(regOwner.pid) || 0,
        mode: String(regOwner.mode || "localmcp"),
        instanceId: String(regOwner.instanceId || ""),
        deviceId: String(regOwner.deviceId || ""),
        dataDir: String(regOwner.dataDir || ""),
      },
    };
  }

  for (const pidFile of Array.isArray(extraPidFiles) ? extraPidFiles : []) {
    const rec = safeReadJson(pidFile);
    if (rec && Number(rec.port) === numPort && isPidAlive(rec.pid) && Number(rec.pid) !== Number(selfPid)) {
      return {
        ok: false,
        available: false,
        code: bind.code,
        ownerKind: "localmcp-instance",
        ownerInfo: {
          pid: Number(rec.pid),
          mode: "cli",
          instanceId: "cli",
          deviceId: "",
          dataDir: path.dirname(pidFile),
        },
      };
    }
  }

  const health = await probeLocalMcpHealth(numPort, { host });
  if (health.isLocalMcp) {
    return {
      ok: false,
      available: false,
      code: bind.code,
      ownerKind: "localmcp-instance",
      ownerInfo: {
        pid: 0,
        mode: "localmcp",
        instanceId: "",
        deviceId: health.deviceId,
        name: health.name,
      },
    };
  }

  return {
    ok: false,
    available: false,
    code: bind.code,
    ownerKind: "external",
    ownerInfo: null,
  };
}

async function pickAvailablePort({
  preferredPort = null,
  excludePorts = [],
  min = DEFAULT_PORT_MIN,
  max = DEFAULT_PORT_MAX,
  host = "127.0.0.1",
  coordDir = "",
  selfPid = process.pid,
  selfDataDir = "",
  extraPidFiles = [],
} = {}) {
  const excluded = new Set((Array.isArray(excludePorts) ? excludePorts : []).map((p) => Number(p)).filter(Boolean));
  const reservedLive = new Set(
    listLiveInstances({ coordDir, excludePid: selfPid, excludeDataDir: selfDataDir })
      .map((item) => Number(item.port))
      .filter((p) => Number.isInteger(p) && p > 0)
  );

  let initialConflict = null;
  const pref = Number(preferredPort);
  if (Number.isInteger(pref) && pref >= 1 && pref <= 65535 && !excluded.has(pref)) {
    const check = await inspectPortConflict({
      port: pref,
      host,
      coordDir,
      selfPid,
      selfDataDir,
      extraPidFiles,
    });
    if (check.ok) {
      return { port: pref, changed: false, previousPort: null, conflict: null };
    }
    initialConflict = check;
    excluded.add(pref);
  }

  const span = max - min + 1;
  const seen = new Set();
  for (let i = 0; i < 48; i += 1) {
    const candidate = min + crypto.randomInt(0, span);
    if (seen.has(candidate) || isExcludedStickyPort(candidate) || excluded.has(candidate) || reservedLive.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    const probe = await isPortBindable(candidate, host);
    if (probe.ok) {
      return {
        port: candidate,
        changed: Boolean(initialConflict),
        previousPort: initialConflict ? pref : null,
        conflict: initialConflict,
      };
    }
  }

  for (let candidate = min; candidate <= max; candidate += 1) {
    if (seen.has(candidate) || isExcludedStickyPort(candidate) || excluded.has(candidate) || reservedLive.has(candidate)) {
      continue;
    }
    const probe = await isPortBindable(candidate, host);
    if (probe.ok) {
      return {
        port: candidate,
        changed: Boolean(initialConflict),
        previousPort: initialConflict ? pref : null,
        conflict: initialConflict,
      };
    }
  }

  const ephemeralPort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 28795;
      srv.close(() => resolve(port));
    });
  });

  return {
    port: ephemeralPort,
    changed: Boolean(initialConflict),
    previousPort: initialConflict ? pref : null,
    conflict: initialConflict,
  };
}

function buildFixedTunnelResourceKeys({
  provider = "",
  hostname = "",
  cfTunnelId = "",
  cfTunnelName = "",
  frpServerAddr = "",
  frpServerPort = 7000,
  frpProxyType = "http",
  frpRemotePort = "",
  frpCustomDomain = "",
  frpSubdomain = "",
  frpPublicUrl = "",
  tsHostname = "",
  tsStateDir = "",
} = {}) {
  const mode = String(provider || "").trim().toLowerCase();
  const keys = [];
  let displayTarget = mode;

  if (mode === "cloudflare_auth") {
    const cleanHost = String(hostname || "").replace(/^https?:\/\//i, "").replace(/\/+$/, "").trim().toLowerCase();
    const cleanId = String(cfTunnelId || "").trim().toLowerCase();
    const cleanName = String(cfTunnelName || "").trim().toLowerCase();
    if (cleanHost) {
      keys.push(`cf_auth:host:${cleanHost}`);
      displayTarget = cleanHost;
    }
    if (cleanId) {
      keys.push(`cf_auth:tunnel:${cleanId}`);
      if (!cleanHost) displayTarget = cleanId;
    } else if (cleanName) {
      keys.push(`cf_auth:name:${cleanName}`);
      if (!cleanHost) displayTarget = cleanName;
    }
    return { provider: mode, keys: Array.from(new Set(keys)), displayTarget };
  }

  if (mode === "frp_custom") {
    const srv = String(frpServerAddr || "").trim().toLowerCase();
    const srvPort = Number(frpServerPort) || 7000;
    const pType = String(frpProxyType || "http").trim().toLowerCase() === "tcp" ? "tcp" : "http";
    const remotePort = String(frpRemotePort || "").trim();
    const customDomain = String(frpCustomDomain || "").replace(/^https?:\/\//i, "").replace(/\/+$/, "").trim().toLowerCase();
    const subdomain = String(frpSubdomain || "").trim().toLowerCase();
    const origin = String(frpPublicUrl || "").replace(/\/+$/, "").trim().toLowerCase();
    if (srv && pType === "tcp" && remotePort) {
      keys.push(`frp:tcp:${srv}:${srvPort}:${remotePort}`);
      displayTarget = origin || `${srv}:${remotePort}`;
    } else if (srv && customDomain) {
      keys.push(`frp:http:${srv}:${srvPort}:${customDomain}`);
      displayTarget = origin || customDomain;
    } else if (srv && subdomain) {
      keys.push(`frp:sub:${srv}:${srvPort}:${subdomain}`);
      displayTarget = origin || subdomain;
    }
    if (origin) {
      keys.push(`frp:origin:${origin}`);
      if (displayTarget === mode) displayTarget = origin;
    }
    return { provider: mode, keys: Array.from(new Set(keys)), displayTarget };
  }

  if (mode === "tailscale_funnel") {
    const cleanTsHost = String(tsHostname || "").trim().toLowerCase();
    const cleanStateDir = tsStateDir ? path.resolve(String(tsStateDir)).toLowerCase() : "";
    if (cleanTsHost) {
      keys.push(`ts:host:${cleanTsHost}`);
      displayTarget = cleanTsHost;
    }
    if (cleanStateDir) {
      keys.push(`ts:statedir:${cleanStateDir}`);
      if (!cleanTsHost) displayTarget = path.basename(cleanStateDir);
    }
    return { provider: mode, keys: Array.from(new Set(keys)), displayTarget };
  }

  return { provider: mode, keys: [], displayTarget };
}

function buildTunnelLeaseFilePath(coordDir, resourceKey) {
  const hash = crypto.createHash("sha256").update(String(resourceKey || "")).digest("hex").slice(0, 24);
  return path.join(coordDir, "tunnels", `${hash}.json`);
}

function normalizeProcessName(rawName) {
  const clean = String(rawName || "").trim();
  if (!clean) return "";
  return path.basename(clean).toLowerCase().replace(/\.exe$/i, "");
}

function isExpectedOwnerProcessName(procName, _mode = "") {
  const norm = normalizeProcessName(procName);
  if (!norm) return false;
  return /^(?:localmcp|local-mcp|electron|node)$/i.test(norm) || /(?:localmcp|electron)/i.test(norm);
}

function defaultTunnelChildProcName(provider = "") {
  const p = String(provider || "").trim().toLowerCase();
  if (p === "cloudflare_auth" || p === "cloudflare_quick") return "cloudflared";
  if (p === "frp_custom") return "frpc";
  if (p === "tailscale_funnel") return "tsfunnel";
  return "";
}

function isExpectedTunnelChildProcessName(procName, provider = "") {
  const norm = normalizeProcessName(procName);
  if (!norm) return false;
  const p = String(provider || "").trim().toLowerCase();
  if (p === "cloudflare_auth" || p === "cloudflare_quick") {
    return /cloudflared/i.test(norm);
  }
  if (p === "frp_custom") {
    return /^frpc/i.test(norm);
  }
  if (p === "tailscale_funnel") {
    return /(?:tsfunnel|tailscale)/i.test(norm);
  }
  return /(?:cloudflared|frpc|tsfunnel|tailscale|ssh)/i.test(norm);
}

function isPidReusedByStartTime(startTimeMs, refTimeMs, toleranceMs = 60_000) {
  const st = Number(startTimeMs) || 0;
  const ref = Number(refTimeMs) || 0;
  if (st <= 0 || ref <= 0) return false;
  return st > ref + toleranceMs;
}

function inspectProcessIdentity(pid, { platform = process.platform, execFileSyncFn = execFileSync } = {}) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) {
    return { alive: false, name: "", startTimeMs: 0 };
  }
  if (!isPidAlive(num)) {
    return { alive: false, name: "", startTimeMs: 0 };
  }
  if (num === process.pid) {
    return {
      alive: true,
      name: normalizeProcessName(process.execPath),
      startTimeMs: Math.max(0, Math.round(Date.now() - process.uptime() * 1000)),
    };
  }
  if (platform === "win32") {
    try {
      const psBin = path.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe"
      );
      const psScript = [
        "$ErrorActionPreference='SilentlyContinue'",
        `try { $p=[System.Diagnostics.Process]::GetProcessById(${num}); $st=0; try { $st=([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch {}; Write-Output ($p.ProcessName + '|' + $st) } catch {}`,
      ].join("; ");
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      const raw = execFileSyncFn(
        psBin,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
        {
          encoding: "utf8",
          timeout: 3000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      const line = String(raw || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.includes("|"))
        .pop();
      if (line) {
        const sepIdx = line.lastIndexOf("|");
        const rawName = line.slice(0, sepIdx).trim();
        const rawStart = Number(line.slice(sepIdx + 1).trim()) || 0;
        return {
          alive: true,
          name: normalizeProcessName(rawName),
          startTimeMs: rawStart,
        };
      }
      if (!isPidAlive(num)) {
        return { alive: false, name: "", startTimeMs: 0 };
      }
    } catch {
      if (!isPidAlive(num)) {
        return { alive: false, name: "", startTimeMs: 0 };
      }
    }
    return null;
  }

  try {
    const raw = execFileSyncFn("ps", ["-p", String(num), "-o", "lstart=,comm="], {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const line = String(raw || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    if (line) {
      const m = line.match(/^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
      if (m) {
        const parsedTs = Date.parse(m[1]);
        return {
          alive: true,
          name: normalizeProcessName(m[2]),
          startTimeMs: Number.isFinite(parsedTs) ? parsedTs : 0,
        };
      }
      return {
        alive: true,
        name: normalizeProcessName(line),
        startTimeMs: 0,
      };
    }
    if (!isPidAlive(num)) {
      return { alive: false, name: "", startTimeMs: 0 };
    }
  } catch {
    if (!isPidAlive(num)) {
      return { alive: false, name: "", startTimeMs: 0 };
    }
  }
  return null;
}

function defaultKillOrphanedChildPid(pid, { platform = process.platform, execFileSyncFn = execFileSync } = {}) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return true;
  if (!isPidAlive(num)) return true;
  if (platform === "win32") {
    try {
      const tk = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      execFileSyncFn(tk, ["/F", "/T", "/PID", String(num)], {
        timeout: 4000,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      try {
        process.kill(num);
      } catch {}
    }
    return !isPidAlive(num);
  }
  try {
    process.kill(num, "SIGTERM");
  } catch (err) {
    if (err?.code === "ESRCH") return true;
  }
  if (!isPidAlive(num)) return true;
  try {
    process.kill(num, "SIGKILL");
  } catch {}
  return !isPidAlive(num);
}

function evaluateTunnelLeaseLiveness(rec, { inspectProcessFn = inspectProcessIdentity } = {}) {
  if (!rec || typeof rec !== "object") {
    return { alive: false, ownerAlive: false, childAlive: false, childVerifiedTunnel: false, reason: "invalid_record" };
  }
  const safeInspect = (pid) => {
    try {
      return typeof inspectProcessFn === "function" ? inspectProcessFn(pid) : null;
    } catch {
      return null;
    }
  };

  let ownerAlive = false;
  let ownerReason = "owner_dead";
  const ownerPid = Number(rec.ownerPid) || 0;
  if (ownerPid > 0 && isPidAlive(ownerPid)) {
    const ownerInfo = safeInspect(ownerPid);
    if (ownerInfo && ownerInfo.alive === false) {
      ownerAlive = false;
      ownerReason = "owner_dead";
    } else if (ownerInfo && ownerInfo.alive === true) {
      const recordedOwnerName = normalizeProcessName(rec.ownerProcName);
      const ownerNameMatches = ownerInfo.name
        ? recordedOwnerName
          ? ownerInfo.name === recordedOwnerName || isExpectedOwnerProcessName(ownerInfo.name, rec.ownerMode)
          : isExpectedOwnerProcessName(ownerInfo.name, rec.ownerMode)
        : true;
      const leaseRefMs = Date.parse(rec.acquiredAt || "") || 0;
      const recordedOwnerStart = Number(rec.ownerStartTimeMs) || 0;
      const startTimeReused =
        isPidReusedByStartTime(ownerInfo.startTimeMs, leaseRefMs) ||
        (recordedOwnerStart > 0 && ownerInfo.startTimeMs > 0 && Math.abs(ownerInfo.startTimeMs - recordedOwnerStart) > 60_000);
      if (!ownerNameMatches || startTimeReused) {
        ownerAlive = false;
        ownerReason = !ownerNameMatches ? "owner_pid_reused_name" : "owner_pid_reused_time";
      } else {
        ownerAlive = true;
        ownerReason = "owner_alive";
      }
    } else {
      ownerAlive = true;
      ownerReason = "owner_probe_inconclusive";
    }
  }

  if (ownerAlive) {
    return { alive: true, ownerAlive: true, childAlive: false, childVerifiedTunnel: false, reason: ownerReason };
  }

  let childAlive = false;
  let childVerifiedTunnel = false;
  let childReason = "child_dead";
  const childPid = Number(rec.ownerChildPid) || 0;
  if (childPid > 0 && isPidAlive(childPid)) {
    const childInfo = safeInspect(childPid);
    if (childInfo && childInfo.alive === false) {
      childAlive = false;
      childReason = "child_dead";
    } else if (childInfo && childInfo.alive === true) {
      const recordedChildName = normalizeProcessName(rec.ownerChildProcName);
      const childNameMatches = childInfo.name
        ? recordedChildName
          ? childInfo.name === recordedChildName || isExpectedTunnelChildProcessName(childInfo.name, rec.provider)
          : isExpectedTunnelChildProcessName(childInfo.name, rec.provider)
        : true;
      const childRefMs =
        Number(rec.ownerChildAssignedAtMs) ||
        Date.parse(rec.heartbeatAt || rec.acquiredAt || "") ||
        0;
      const recordedChildStart = Number(rec.ownerChildStartTimeMs) || 0;
      const startTimeReused =
        isPidReusedByStartTime(childInfo.startTimeMs, childRefMs) ||
        (recordedChildStart > 0 && childInfo.startTimeMs > 0 && Math.abs(childInfo.startTimeMs - recordedChildStart) > 60_000);
      if (!childNameMatches || startTimeReused) {
        childAlive = false;
        childReason = !childNameMatches ? "child_pid_reused_name" : "child_pid_reused_time";
      } else {
        childAlive = true;
        childVerifiedTunnel = Boolean(childInfo.name && isExpectedTunnelChildProcessName(childInfo.name, rec.provider));
        childReason = childVerifiedTunnel ? "child_tunnel_alive" : "child_alive";
      }
    } else {
      childAlive = true;
      childReason = "child_probe_inconclusive";
    }
  }

  return {
    alive: ownerAlive || childAlive,
    ownerAlive,
    childAlive,
    childVerifiedTunnel,
    reason: childReason !== "child_dead" ? childReason : ownerReason,
  };
}

function isTunnelLeaseRecordAlive(rec, opts = {}) {
  return evaluateTunnelLeaseLiveness(rec, opts).alive;
}

function createTunnelLeaseConflictError({ provider, displayTarget, conflict }) {
  const holderPid = Number(conflict?.ownerPid) || 0;
  const holderInstance = String(conflict?.ownerInstanceId || conflict?.ownerMode || "other");
  const targetLabel = displayTarget || provider;
  const err = new Error(
    `固定隧道 ${targetLabel} (${provider}) 已被本机存活实例占用 (PID=${holderPid || "?"}, 实例=${holderInstance})，已阻止强占`
  );
  err.code = "TUNNEL_LEASE_CONFLICT";
  err.isTunnelLeaseConflict = true;
  err.cfControlPlaneError = true;
  err.cfEnteredTunnelRun = false;
  err.provider = provider;
  err.displayTarget = targetLabel;
  err.conflict = conflict || null;
  return err;
}

function releaseTunnelLeaseFiles(files = [], token = "", opts = {}) {
  for (const filePath of Array.isArray(files) ? files : []) {
    try {
      const existing = safeReadJson(filePath);
      if (!existing || !token || existing.token === token || !isTunnelLeaseRecordAlive(existing, opts)) {
        fs.rmSync(filePath, { force: true });
      }
    } catch {}
  }
}

function acquireTunnelLease({
  coordDir,
  provider = "",
  displayTarget = "",
  keys = [],
  owner = {},
  inspectProcessFn = inspectProcessIdentity,
  killOrphanedChildFn = defaultKillOrphanedChildPid,
  reclaimOrphanedSameInstance = true,
} = {}) {
  const cleanKeys = Array.from(new Set((Array.isArray(keys) ? keys : []).map((k) => String(k || "").trim()).filter(Boolean)));
  if (!coordDir || cleanKeys.length === 0) {
    return {
      ok: true,
      lease: {
        coordDir: coordDir || "",
        provider,
        keys: [],
        files: [],
        token: "",
        renew: () => {},
        release: () => {},
      },
    };
  }

  fs.mkdirSync(path.join(coordDir, "tunnels"), { recursive: true });
  const ownerPid = Number(owner.pid) || process.pid;
  const ownerInstanceId = String(owner.instanceId || "");
  const ownerDataDir = owner.dataDir ? path.resolve(String(owner.dataDir)) : "";
  const ownerProcName = normalizeProcessName(
    owner.procName || (ownerPid === process.pid ? process.execPath : "")
  );
  const ownerStartTimeMs =
    Number(owner.startTimeMs) ||
    (ownerPid === process.pid ? Math.max(0, Math.round(Date.now() - process.uptime() * 1000)) : 0);
  const token = String(owner.token || crypto.randomBytes(12).toString("hex"));
  const acquiredFiles = [];
  const livenessOpts = { inspectProcessFn };

  const isSameOwner = (rec) => {
    if (!rec) return false;
    if (Number(rec.ownerPid) !== ownerPid) return false;
    if (ownerInstanceId || rec.ownerInstanceId) {
      return String(rec.ownerInstanceId || "") === ownerInstanceId;
    }
    if (ownerDataDir && rec.ownerDataDir) {
      return path.resolve(String(rec.ownerDataDir)).toLowerCase() === ownerDataDir.toLowerCase();
    }
    return true;
  };

  const isSameInstanceIdentity = (rec) => {
    if (!rec) return false;
    if (ownerDataDir && rec.ownerDataDir) {
      if (path.resolve(String(rec.ownerDataDir)).toLowerCase() !== ownerDataDir.toLowerCase()) {
        return false;
      }
      if (ownerInstanceId || rec.ownerInstanceId) {
        return String(rec.ownerInstanceId || "") === ownerInstanceId;
      }
      return true;
    }
    if (ownerInstanceId && rec.ownerInstanceId) {
      return String(rec.ownerInstanceId) === ownerInstanceId;
    }
    return false;
  };

  for (const key of cleanKeys) {
    const filePath = buildTunnelLeaseFilePath(coordDir, key);
    const nowIso = new Date().toISOString();
    const initialChildPid = Number(owner.childPid) || 0;
    const payload = {
      resourceKey: key,
      provider: String(provider || ""),
      displayTarget: String(displayTarget || ""),
      ownerPid,
      ownerProcName,
      ownerStartTimeMs,
      ownerChildPid: initialChildPid,
      ownerChildProcName: initialChildPid > 0 ? defaultTunnelChildProcName(provider) : "",
      ownerChildAssignedAtMs: initialChildPid > 0 ? Date.now() : 0,
      ownerInstanceId,
      ownerMode: String(owner.mode || "desktop"),
      ownerDeviceId: String(owner.deviceId || ""),
      ownerDataDir,
      port: Number(owner.port) || 0,
      token,
      acquiredAt: nowIso,
      heartbeatAt: nowIso,
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
        acquiredFiles.push(filePath);
        break;
      } catch (err) {
        if (err?.code !== "EEXIST") {
          releaseTunnelLeaseFiles(acquiredFiles, token, livenessOpts);
          throw err;
        }
        const existing = safeReadJson(filePath);
        const liveness = existing ? evaluateTunnelLeaseLiveness(existing, livenessOpts) : { alive: false };
        if (existing && liveness.alive) {
          if (isSameOwner(existing)) {
            writeJsonAtomic(filePath, payload);
            acquiredFiles.push(filePath);
            break;
          }
          let reclaimedOrphan = false;
          if (
            reclaimOrphanedSameInstance &&
            !liveness.ownerAlive &&
            liveness.childAlive &&
            liveness.childVerifiedTunnel &&
            isSameInstanceIdentity(existing)
          ) {
            try {
              const killed = typeof killOrphanedChildFn === "function" ? killOrphanedChildFn(existing.ownerChildPid, existing) : false;
              if (killed) {
                reclaimedOrphan = true;
              }
            } catch {}
          }
          if (!reclaimedOrphan) {
            releaseTunnelLeaseFiles(acquiredFiles, token, livenessOpts);
            return {
              ok: false,
              resourceKey: key,
              conflict: existing,
              error: createTunnelLeaseConflictError({ provider, displayTarget, conflict: existing }),
            };
          }
        }
        try {
          fs.rmSync(filePath, { force: true });
        } catch {}
        if (attempt === 1) {
          releaseTunnelLeaseFiles(acquiredFiles, token, livenessOpts);
          return {
            ok: false,
            resourceKey: key,
            conflict: existing || null,
            error: createTunnelLeaseConflictError({ provider, displayTarget, conflict: existing }),
          };
        }
      }
    }
  }

  let released = false;
  const lease = {
    coordDir,
    provider,
    displayTarget,
    keys: cleanKeys,
    files: acquiredFiles,
    owner: { ...owner, pid: ownerPid, instanceId: ownerInstanceId, dataDir: ownerDataDir },
    token,
    renew(patch = {}) {
      if (released) return;
      for (const filePath of acquiredFiles) {
        const cur = safeReadJson(filePath);
        if (!cur || cur.token !== token) continue;
        try {
          const nextChildPid = patch.childPid !== undefined ? Number(patch.childPid) || 0 : undefined;
          writeJsonAtomic(filePath, {
            ...cur,
            ...(nextChildPid !== undefined
              ? {
                  ownerChildPid: nextChildPid,
                  ownerChildProcName: nextChildPid > 0 ? normalizeProcessName(patch.childProcName) || defaultTunnelChildProcName(provider) : "",
                  ownerChildAssignedAtMs: nextChildPid > 0 ? Date.now() : 0,
                }
              : {}),
            ...(patch.port !== undefined ? { port: Number(patch.port) || 0 } : {}),
            heartbeatAt: new Date().toISOString(),
          });
        } catch {}
      }
    },
    release() {
      if (released) return;
      released = true;
      releaseTunnelLeaseFiles(acquiredFiles, token, livenessOpts);
    },
  };
  return { ok: true, lease };
}

module.exports = {
  DEFAULT_PORT_MAX,
  DEFAULT_PORT_MIN,
  acquireTunnelLease,
  allocateAutoInstanceSlot,
  buildFixedTunnelResourceKeys,
  buildTunnelLeaseFilePath,
  createTunnelLeaseConflictError,
  detectCtrlLaunchModifier,
  evaluateTunnelLeaseLiveness,
  inspectPortConflict,
  inspectProcessIdentity,
  isExcludedStickyPort,
  isPidAlive,
  isPortBindable,
  isTunnelLeaseRecordAlive,
  listLiveInstances,
  parseDesktopMultiInstanceArgs,
  pickAvailablePort,
  probeLocalMcpHealth,
  registerActiveInstancePort,
  releaseInstanceLockFile,
  resolveCoordDir,
  sanitizeProfileSlug,
  unregisterActiveInstancePort,
  writeInstanceLockFile,
};
