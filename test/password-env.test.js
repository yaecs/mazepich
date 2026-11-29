import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function login(base, password) {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: "admin", password }),
  });
  return res.status;
}

test("DEMO_PASSWORD задаёт пароль демо-пользователей без секретов в коде", async () => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "postenergy-password-"));
  const child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_FILE: path.join(dir, "store.json"), DEMO_PASSWORD: "deploy-secret-2026" },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 80; i += 1) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* ждём старт */ }
      await delay(50);
    }
    assert.equal(await login(base, "deploy-secret-2026"), 200);
    assert.equal(await login(base, "demo123"), 401);
    /* Перезапуск с тем же окружением не должен ломать вход. */
    child.kill();
    await delay(150);
    const again = spawn(process.execPath, [path.join(root, "server.js")], {
      cwd: root,
      env: { ...process.env, PORT: String(port), DATA_FILE: path.join(dir, "store.json"), DEMO_PASSWORD: "deploy-secret-2026" },
      stdio: "ignore",
    });
    try {
      for (let i = 0; i < 80; i += 1) {
        try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* ждём старт */ }
        await delay(50);
      }
      assert.equal(await login(base, "deploy-secret-2026"), 200);
    } finally {
      again.kill();
      await delay(150);
    }
  } finally {
    if (!child.killed) child.kill();
    await delay(150);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
