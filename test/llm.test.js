import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "postenergy-llm-"));
const fakePort = 21000 + Math.floor(Math.random() * 500);
const appPort = fakePort + 500;
const base = `http://localhost:${appPort}/api`;
let fakeServer;
let app;
let answerText = "Проверьте уставку отопления в тёплые дни.";
let lastHeaders = {};

before(async () => {
  fakeServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      lastHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: answerText } }] }));
    });
  });
  await new Promise((resolve) => fakeServer.listen(fakePort, "127.0.0.1", resolve));
  app = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(appPort),
      DATA_FILE: path.join(tmp, "store.json"),
      LLM_URL: `http://127.0.0.1:${fakePort}/v1/chat/completions`,
      LLM_MODEL: "local-test",
      LLM_PROVIDER: "",
      LLM_API_KEY: "",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* сервер ещё стартует */ }
    await delay(50);
  }
  throw new Error("Сервер не запустился за 4 секунды");
});

after(async () => {
  if (app && !app.killed) app.kill();
  if (fakeServer) await new Promise((resolve) => fakeServer.close(resolve));
  if (app) await delay(150);
});

async function ask() {
  const login = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: "admin", password: "demo123" }),
  }).then((r) => r.json());
  const res = await fetch(`${base}/assistant`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ question: "Что делать с отоплением?" }),
  });
  return res.json();
}

test("локальная модель включается без ключа и получает только вычисленные факты", async () => {
  answerText = "Проверьте уставку отопления в тёплые дни.";
  const result = await ask();
  assert.equal(result.source, "llm");
  assert.ok(result.factsRefs.includes("/analytics/summary"));
  assert.equal(lastHeaders.authorization, undefined, "ключ не должен отправляться, если его нет");
});

test("число, которого нет среди фактов, отбрасывается: правиловый ответ", async () => {
  answerText = "Потрачено 987654321 ₽ за месяц.";
  const result = await ask();
  assert.equal(result.source, "rules-fallback");
  assert.ok(result.answer.length > 10);
});
