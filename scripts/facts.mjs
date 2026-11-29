/* ============================================================
   Единый источник чисел для презентации, README и техдокументации.
   Запуск: node scripts/facts.mjs [--json] [--update]

   Скрипт поднимает сервер на временном хранилище, считает все цифры
   через HTTP /api (как это делает интерфейс) и сверяет их с чистой
   моделью. Флаг --update перезаписывает docs/facts.json.
   ============================================================ */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createSeedState } from "../js/data.js";
import { allMonths, networkStats, recommendations, scenarioSavings, forecast } from "../js/model.js";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** Рубли без копеек, с обычными пробелами (устойчиво к text layer PDF). */
export function rub(value) {
  return `${Math.round(Number(value)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ")} ₽`;
}

/** Рубли с копеками: 962,76 ₽. */
export function rubExact(value) {
  const fixed = round2(value).toFixed(2);
  const [whole, cents] = fixed.split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, " ")},${cents} ₽`;
}

/** Все контрольные числа считаются из состояния; в демо это фиксированный сид. */
export function computeFacts(state = createSeedState()) {
  const months = allMonths(state);
  const month = state.settings.month || months.at(-1);
  const net = networkStats(state, month, { months, normalize: true });
  const recs = recommendations(state, { months: months.slice(-12) });
  const scenario = scenarioSavings(state, { scenario: { heatSetpoint: -1 } });
  const f = forecast(state);
  const readingMonths = new Set();
  state.meters.forEach((m) => m.readings.forEach((r) => readingMonths.add(r.month)));
  const sorted = Array.from(readingMonths).sort();

  return {
    generatedBy: "node scripts/facts.mjs",
    seed: 20261125,
    months: { count: months.length, from: sorted[0], to: sorted.at(-1) },
    departments: state.departments.length,
    meters: state.meters.length,
    tasks: state.tasks.length,
    month,
    cost: round2(net.totals.cost),
    expectedCost: round2(net.totals.expectedCost),
    normalizedCost: round2(net.totals.normalizedCost),
    anomalies: net.totals.anomalies,
    anomalyLoss: round2(net.totals.loss),
    recommendations: { count: recs.length, saving: round2(recs.reduce((sum, r) => sum + r.saving, 0)) },
    scenario: { saving: round2(scenario.saving), co2: round2(scenario.co2) },
    forecast: { next: f.next, value: round2(f.value), low: round2(f.low), high: round2(f.high) },
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base, child) {
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`Сервер завершился с кодом ${child.exitCode}`);
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch { /* сервер ещё поднимается */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Сервер не ответил на /api/health за 10 секунд");
}

async function request(base, urlPath, { token, method = "GET", body } = {}) {
  const res = await fetch(`${base}/api${urlPath}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${urlPath}: ${res.status} ${data.error || ""}`);
  return data;
}

/** Цифры из реального HTTP API — того же контракта, что использует UI. */
export async function factsFromServer() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "postenergy-facts-"));
  const child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_FILE: path.join(temp, "store.json"),
      LLM_URL: "", LLM_MODEL: "", LLM_API_KEY: "", OCR_ENGINE: "",
    },
    stdio: "ignore",
  });
  try {
    await waitForHealth(base, child);
    const login = await request(base, "/login", {
      method: "POST",
      body: { login: "admin", password: process.env.DEMO_PASSWORD || "demo123" },
    });
    const token = login.token;
    const [state, net, recs, scenario, f] = await Promise.all([
      request(base, "/state", { token }),
      request(base, "/analytics/summary", { token }),
      request(base, "/recommendations", { token }),
      request(base, "/scenario", { token, method: "POST", body: { scenario: { heatSetpoint: -1 } } }),
      request(base, "/forecast", { token }),
    ]);
    const readingMonths = new Set();
    state.meters.forEach((m) => m.readings.forEach((r) => readingMonths.add(r.month)));
    const sorted = Array.from(readingMonths).sort();
    return {
      generatedBy: "node scripts/facts.mjs",
      seed: 20261125,
      months: { count: sorted.length, from: sorted[0], to: sorted.at(-1) },
      departments: state.departments.length,
      meters: state.meters.length,
      tasks: state.tasks.length,
      month: state.settings.month,
      cost: round2(net.totals.cost),
      expectedCost: round2(net.totals.expectedCost),
      normalizedCost: round2(net.totals.normalizedCost),
      anomalies: net.totals.anomalies,
      anomalyLoss: round2(net.totals.loss),
      recommendations: { count: recs.length, saving: round2(recs.reduce((sum, r) => sum + r.saving, 0)) },
      scenario: { saving: round2(scenario.saving), co2: round2(scenario.co2) },
      forecast: { next: f.next, value: round2(f.value), low: round2(f.low), high: round2(f.high) },
    };
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 1000).unref?.(); });
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* файл ещё занят */ }
  }
}

function printFacts(f) {
  console.log(`Окно данных: ${f.months.count} месяцев, ${f.months.from}…${f.months.to}; ${f.departments} отделений, ${f.meters} счётчиков, ${f.tasks} работ`);
  console.log(`Месяц ${f.month}: факт ${rubExact(f.cost)}, ожидание ${rubExact(f.expectedCost)}, приведённая стоимость ${rubExact(f.normalizedCost)}`);
  console.log(`Аномалии: ${f.anomalies}, потери ${rubExact(f.anomalyLoss)}`);
  console.log(`Рекомендации: ${f.recommendations.count} правил, сумма ${rubExact(f.recommendations.saving)}/год`);
  console.log(`Сценарий «уставка −1 °C»: ${rubExact(f.scenario.saving)}/год, ${f.scenario.co2.toFixed(1).replace(".", ",")} т CO₂-экв/год`);
  console.log(`Прогноз ${f.forecast.next}: ${rubExact(f.forecast.value)} (${rubExact(f.forecast.low)} … ${rubExact(f.forecast.high)})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const fromApi = await factsFromServer();
    const fromModel = computeFacts(createSeedState());
    if (JSON.stringify(fromApi) !== JSON.stringify(fromModel)) {
      throw new Error("HTTP API и чистая модель дали разные контрольные числа");
    }
    if (process.argv.includes("--update")) {
      const file = path.join(root, "docs", "facts.json");
      fs.writeFileSync(file, `${JSON.stringify(fromModel, null, 2)}\n`, "utf8");
      console.log(`Обновлён ${path.relative(root, file)}`);
    }
    if (process.argv.includes("--json")) console.log(JSON.stringify(fromModel, null, 2));
    else printFacts(fromModel);
  } catch (err) {
    console.error(`Не удалось получить контрольные числа: ${err.message}`);
    process.exitCode = 1;
  }
}
