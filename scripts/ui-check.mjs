/* ============================================================
   Проверка интерфейса в Edge через DevTools Protocol.
   Запуск: node scripts/ui-check.mjs

   Предусловия: сервер уже поднят (UI_BASE, по умолчанию http://127.0.0.1:8080)
   и Edge запущен с --remote-debugging-port=9225 (CDP_BASE). Скриншоты
   сохраняются во временный каталог OUT_DIR и в репозиторий не попадают.
   ============================================================ */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.CDP_BASE || "http://127.0.0.1:9225";
const APP = process.env.UI_BASE || "http://127.0.0.1:8080/";
const OUT = process.env.OUT_DIR || path.join(os.tmpdir(), "postenergy-ui");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

fs.mkdirSync(OUT, { recursive: true });
const targets = await (await fetch(`${BASE}/json/list`)).json();
const page = targets.find((t) => t.type === "page") || targets[0];
if (!page?.webSocketDebuggerUrl) throw new Error(`Нет вкладки Edge на ${BASE}/json/list`);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

let id = 0;
const pending = new Map();
const errors = [];
let collectErrors = false;
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (!collectErrors) return; // на странице мог остаться старый токен из прошлого профиля
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
    errors.push(msg.params.args.map((a) => a.value || a.description || "").join(" "));
  }
  if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails.text || "исключение");
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push(msg.params.entry.text);
};
const send = (method, params = {}) => new Promise((resolve) => {
  const n = ++id;
  pending.set(n, resolve);
  ws.send(JSON.stringify({ id: n, method, params }));
});
const evaluate = async (expression) => {
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text);
  return res.result?.result?.value;
};

await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: APP });
await sleep(1500);
/* Чистый вход: удаляем возможный токен от предыдущего профиля и перезагружаем
   страницу до начала сбора ошибок. */
await evaluate("localStorage.clear(); true");
await send("Page.reload", { ignoreCache: true });
await sleep(2500);
collectErrors = true;

const results = [];
for (const [width, height, mobile] of [[1440, 900, false], [768, 1024, false], [390, 844, true]]) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await sleep(700);
  for (const theme of ["dark", "light"]) {
    const current = await evaluate("document.documentElement.dataset.theme");
    if (current !== theme) {
      await evaluate("document.querySelector('[data-action=\"toggle-theme\"]').click()");
      await sleep(700);
    }
    const metric = await evaluate(`(() => {
      const de = document.documentElement, body = document.body;
      const overflow = [...document.querySelectorAll('*')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > window.innerWidth + 2 && getComputedStyle(el).position !== 'fixed';
      }).slice(0, 8).map((el) => el.tagName + (typeof el.className === 'string' ? '.' + el.className.split(' ').join('.') : ''));
      return {
        theme: de.dataset.theme,
        viewport: window.innerWidth,
        htmlScroll: de.scrollWidth,
        bodyScroll: body.scrollWidth,
        client: de.clientWidth,
        viewChars: (document.querySelector('#view')?.innerText || '').length,
        overflow,
      };
    })()`);
    const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = path.join(OUT, `ui-${width}-${theme}.png`);
    if (shot.result?.data) fs.writeFileSync(file, Buffer.from(shot.result.data, "base64"));
    results.push({ ...metric, screenshot: file });
    console.log(JSON.stringify({ ...metric, screenshot: path.basename(file) }));
  }
}
const uniqueErrors = [...new Set(errors)];
console.log("ошибки консоли:", uniqueErrors.length ? JSON.stringify(uniqueErrors) : "нет");
fs.writeFileSync(path.join(OUT, "ui-check.json"), JSON.stringify({ results, errors: uniqueErrors }, null, 2), "utf8");
console.log(`Отчёт: ${path.join(OUT, "ui-check.json")}`);
ws.close();
if (results.some((r) => r.htmlScroll > r.client + 1 || r.bodyScroll > r.client + 1)) process.exitCode = 1;
if (uniqueErrors.length) process.exitCode = 1;
