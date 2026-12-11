// Shared test harness: boots the built server (dist/) against a throwaway
// database on a random port, and gives each test a cookie-aware HTTP client.
// Never touches the real data directory.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

export async function startServer(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "finapp-test-"));
  const port = await freePort();
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: serverDir,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base,
    dataDir,
    log: () => log,
    async stop() {
      child.kill();
      await new Promise((r) => child.once("exit", r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

/** A logged-in (or anonymous) client that keeps its session cookie. */
export function client(base) {
  let cookie = "";
  async function call(method, url, body) {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }
  const ok = async (method, url, body) => {
    const r = await call(method, url, body);
    if (r.status >= 400) throw new Error(`${method} ${url} → ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
  };
  return {
    call,
    get: (u) => ok("GET", u),
    post: (u, b = {}) => ok("POST", u, b),
    put: (u, b) => ok("PUT", u, b),
    patch: (u, b) => ok("PATCH", u, b),
    del: (u) => ok("DELETE", u),
    async register(email, name = email.split("@")[0], password = "password123") {
      return ok("POST", "/api/auth/register", { email, name, password });
    }
  };
}

/** Register a user, claim the seed categories if offered, and return helpers. */
export async function newHousehold(base, email) {
  const c = client(base);
  const me = await c.register(email);
  if (me.is_first_user && me.unclaimed_count > 0) await c.post("/api/claim");
  const cats = await c.get("/api/categories");
  const cat = (name) => {
    const found = cats.find((x) => x.name === name);
    if (!found) throw new Error(`no category ${name}`);
    return found.id;
  };
  return { c, me, cat };
}

export function monthsAgo(n, day = 15) {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
