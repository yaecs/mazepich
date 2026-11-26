/* ============================================================
   Почта·Энерго — пользовательский интерфейс.
   Ванильный JS, без сборщиков и внешних зависимостей.
   ============================================================ */

import {
  $, $$, esc, icon, fmt, money, pct, toast, uid, clamp, downloadFile, toCSV, debounce, deepClone, localISODate,
} from "./utils.js";
import {
  getState, updateState, replaceState, subscribe, snapshot, currentUser, createSeedState,
  MONTHS, REGIONS, REGION_MAP, ROLES, ROLE_TABS, findDepartment, regionOf, STORAGE_KEY,
} from "./data.js";
import {
  RESOURCE_META, SEASONS, climate, monthLabel, monthNumber, seasonOf,
  expectedConsumption, normalizeConsumption,
} from "./physics.js";
import {
  allMonths, tariffFor, meterFor, readingValue, consumptionForMeter,
  departmentStats, networkStats, monthlySeries, anomalyList, recommendations,
  scenarioSavings, forecast, assistantAnswer, exportRows, energyPassportRows, nextMonthKey, isMyDepartmentTask, valueForEveryone,
  RESOURCE_ORDER,
} from "./model.js";
import { ENDPOINTS, openapiSpec, request, switchRole, initRemote, remoteStatus, refreshState } from "./api.js";
import { sparkline, lineChart, barChart, heatColor } from "./charts.js";

/* ---------------------- локальное состояние UI ----------------------- */

const NAV = [
  { id: "dashboard", name: "Обзор", icon: "dashboard", group: "Работа" },
  { id: "departments", name: "Отделения", icon: "building", group: "Работа" },
  { id: "resources", name: "Ресурсы и счётчики", icon: "bolt", group: "Работа" },
  { id: "journal", name: "Журнал работ", icon: "calendar", group: "Работа" },
  { id: "analytics", name: "Аналитика", icon: "chart", group: "Управление" },
  { id: "recommendations", name: "Рекомендации", icon: "bulb", group: "Управление" },
  { id: "dictionaries", name: "Справочники", icon: "sliders", group: "Настройки" },
  { id: "api", name: "API и данные", icon: "code", group: "Настройки" },
];

const TAB_TITLES = Object.fromEntries(NAV.map((n) => [n.id, n.name]));

const ui = {
  search: "",
  region: "all",
  type: "all",
  status: "all",
  drawerId: null,
  drawerTab: "overview",
  modal: null,
  confirmCallback: null,
  resourceDep: null,
  resourceType: "all",
  journalMonth: localISODate().slice(0, 7),
  journalFilter: "all",
  analyticsMonths: 12,
  dictTab: "objectTypes",
  apiResult: null,
  chatOpen: false,
  chat: [{ role: "bot", text: "Здравствуйте! Я локальный помощник. Спросите про зимние потери, тепло от посетителей, аномалии или экономию." }],
};

function state() { return getState(); }
function role() { return state().settings.role || "admin"; }
function allowed(tab) { return (ROLE_TABS[role()] || []).includes(tab); }
/* Все роли могут вести своё отделение; создание/удаление отделений — только
   администратор, служба эксплуатации и региональный менеджер. */
function canEdit() { return ["admin", "facility", "regional", "manager", "employee"].includes(role()); }
function canManageDepartments() { return ["admin", "facility", "regional"].includes(role()); }

/** Точечное REST-изменение: сервер проверяет права и корректность данных. */
async function mutate(method, path, body, successText) {
  const result = await request(method, path, body);
  if (result.status >= 400) {
    toast(result.data?.error || "Не удалось сохранить изменения", "err");
    return null;
  }
  await refreshState();
  if (successText) toast(successText);
  return result.data;
}

function applyTheme() {
  document.documentElement.dataset.theme = state().settings.theme === "light" ? "light" : "dark";
}

/* ------------------------------ helpers ------------------------------ */

function options(items, selected, placeholder) {
  const list = placeholder ? [{ value: "", label: placeholder }, ...items] : items;
  return list.map((it) => `<option value="${esc(it.value)}" ${String(it.value) === String(selected) ? "selected" : ""}>${esc(it.label)}</option>`).join("");
}

function deptOptions(selected, includeAll = false) {
  const items = state().departments.map((d) => ({ value: d.id, label: d.name }));
  return options(includeAll ? [{ value: "all", label: "Вся сеть" }, ...items] : items, selected);
}

function regionOptions(selected, includeAll = false) {
  const items = REGIONS.map((r) => ({ value: r.id, label: r.name }));
  return options(includeAll ? [{ value: "all", label: "Все регионы" }, ...items] : items, selected);
}

function monthOptions(selected, months = allMonths()) {
  return options(months.slice().reverse().map((m) => ({ value: m, label: monthLabel(m) })), selected);
}

function field(label, name, value, type = "text", extra = "") {
  return `<label class="field"><span>${esc(label)}</span><input class="input" type="${type}" name="${esc(name)}" value="${esc(value ?? "")}" ${extra}></label>`;
}

function selectField(label, name, html) {
  return `<label class="field"><span>${esc(label)}</span><select class="select" name="${esc(name)}">${html}</select></label>`;
}

function pageHead(title, subtitle, tools = "") {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div><div class="page-head__tools">${tools}</div></div>`;
}

function kpiCard(label, value, unit, delta, iconName, spark = [], color = "#4d8dff") {
  const dClass = delta > 0 ? "delta-up" : delta < 0 ? "delta-down" : "delta-flat";
  return `<div class="card kpi">
    <div class="kpi__top"><span class="kpi__label">${esc(label)}</span><span class="kpi__icon">${icon(iconName)}</span></div>
    <div class="kpi__value">${value}<span class="kpi__unit">${esc(unit)}</span></div>
    <div class="kpi__delta ${dClass}">${delta === 0 ? "—" : `${delta > 0 ? "▲" : "▼"} ${esc(pct(Math.abs(delta)))} к модели`}</div>
    <div class="kpi__spark">${sparkline(spark, color)}</div>
  </div>`;
}

function lockedView(tab) {
  return pageHead("Раздел недоступен", `Роль «${role()}» не имеет доступа к разделу «${TAB_TITLES[tab]}».`, "")
    + `<div class="card empty"><div class="empty__icon">${icon("shield", 22)}</div>
      <div class="strong">Недостаточно прав</div>
      <p class="text-muted text-sm">Переключите роль в правом верхнем углу на «Администратор» или «Региональный менеджер», чтобы увидеть все возможности сервиса.</p>
    </div>`;
}

/* ------------------------------- shell -------------------------------- */

function renderSidebar() {
  const s = state();
  const anomalies = anomalyList(s, allMonths(s).slice(-12)).filter((a) => a.level === "high").length;
  const current = s.settings.tab;
  const groups = ["Работа", "Управление", "Настройки"];
  const navHtml = groups.map((g) => {
    const items = NAV.filter((n) => n.group === g).map((n) => {
      const locked = !allowed(n.id);
      return `<button class="nav-item ${current === n.id ? "is-active" : ""} ${locked ? "nav-item--locked" : ""}"
        data-action="tab" data-tab="${n.id}" title="${locked ? "Нет доступа для текущей роли" : esc(n.name)}">
        <span class="nav-item__icon">${icon(locked ? "shield" : n.icon)}</span>
        <span class="nav-item__text">${esc(n.name)}</span>
        ${n.id === "analytics" && anomalies ? `<span class="nav-item__badge">${anomalies}</span>` : ""}
      </button>`;
    }).join("");
    return `<div class="nav-label">${esc(g)}</div><nav class="nav">${items}</nav>`;
  }).join("");

  const recs = recommendations(s);
  const saving = recs.reduce((a, r) => a + r.saving, 0);
  $("#sidebar").innerHTML = `
    <div class="brand">
      <div class="brand__mark">${icon("bolt", 22)}</div>
      <div><div class="brand__title">Почта·Энерго</div><div class="brand__sub">energy desk</div></div>
    </div>
    ${navHtml}
    <div class="sidebar__bottom">
      <div class="mini-panel">
        <div class="mini-panel__title"><span>Потенциал экономии</span>${icon("sparkles", 14)}</div>
        <div class="mini-panel__value">${money(saving)}</div>
        <div class="mini-panel__bar"><i style="width:${clamp(saving / 1e7 * 100, 8, 100)}%"></i></div>
      </div>
      <div class="sidebar__hint">Синтетические данные · ${s.departments.length} отделений в области доступа · ${allMonths(s).length} мес. · расчёты сервера</div>
    </div>`;
}

function renderTopbar() {
  const s = state();
  const tab = s.settings.tab;
  $("#topbar").innerHTML = `
    <button class="icon-btn mobile-menu" data-action="toggle-nav" title="Меню">${icon("menu")}</button>
    <div class="topbar__crumb">
      <small>PostCode Challenge · задача 1</small>
      <strong>${esc(TAB_TITLES[tab] || "Обзор")}</strong>
    </div>
    <div class="topbar__actions">
      <input id="global-search" class="input hide-sm" style="width:190px" placeholder="Найти отделение…" aria-label="Поиск отделения">
      <select class="select hide-sm" data-action="role" style="width:auto;max-width:170px" title="Роль">
        ${options(ROLES.map((r) => ({ value: r.id, label: r.short })), role())}
      </select>
      <button class="icon-btn" data-action="toggle-theme" title="Тема">${icon(s.settings.theme === "light" ? "moon" : "sun")}</button>
      <button class="icon-btn" data-action="export-csv" title="Выгрузить CSV">${icon("download")}</button>
    </div>`;
  const input = $("#global-search");
  if (input && ui.search) input.value = ui.search;
}

function renderFooter() {
  $("#app-footer").innerHTML = `Данные синтетические. Общее хранилище — сервер (<code>data/store.json</code>), <code>${STORAGE_KEY}</code> — кэш и офлайн-режим. Нормативная база: 261-ФЗ, ГОСТ Р ИСО 50001.`;
}

/* ------------------------------ views -------------------------------- */

function renderView() {
  const tab = state().settings.tab;
  if (!allowed(tab)) { $("#view").innerHTML = lockedView(tab); return; }
  const views = {
    dashboard: renderDashboard,
    departments: renderDepartments,
    resources: renderResources,
    journal: renderJournal,
    analytics: renderAnalytics,
    recommendations: renderRecommendations,
    dictionaries: renderDictionaries,
    api: renderApi,
  };
  $("#view").innerHTML = (views[tab] || renderDashboard)();
}

function renderDashboard() {
  const s = state();
  const months = allMonths(s).slice(-12);
  const month = s.settings.month && months.includes(s.settings.month) ? s.settings.month : months.at(-1);
  const normalize = s.settings.normalize;
  const net = networkStats(s, month, { months, normalize });
  const series = monthlySeries(s, { months, normalize });
  const recs = recommendations(s, { months });
  const anomalies = anomalyList(s, months);
  const everyone = valueForEveryone(s, { anomalies });
  const tasks = s.tasks.filter((t) => !t.done).sort((a, b) => a.dueDate.localeCompare(b.dueDate)).slice(0, 5);
  const labels = series.map((r) => monthLabel(r.month));
  const sparkCost = series.map((r) => r.cost);
  const sparkE = series.map((r) => r.quantity);

  const climateRows = s.departments.map((d) => {
    const region = regionOf(d);
    const c = climate(region, month);
    const m = expectedConsumption(d, region, "heat", month);
    return { region, c, door: m.parts.door || 0, internal: m.parts.internalGains || 0, area: d.area };
  });
  const avgTemp = climateRows.reduce((a, r) => a + r.c.temp * r.area, 0) / climateRows.reduce((a, r) => a + r.area, 0);
  const doorGcal = climateRows.reduce((a, r) => a + r.door, 0);
  const doorCost = s.departments.reduce((a, d) => a + climate(regionOf(d), month).hdd * 0 + (expectedConsumption(d, regionOf(d), "heat", month).parts.door || 0) * tariffFor(s, "heat", d.regionId), 0);
  const peopleKwh = climateRows.reduce((a, r) => a + r.internal * 1163, 0);
  const season = seasonOf(month);

  const chart = lineChart(labels, [
    { label: "Факт", values: series.map((r) => r.cost), color: "#4d8dff" },
    { label: "Модель (погода + загрузка)", values: series.map((r) => r.expected), color: "#a98bff", dashed: true },
    { label: "Приведённое", values: series.map((r) => r.normalized), color: "#37d39b", dashed: true },
  ]);

  const seasonStrip = SEASONS.map((sn) => {
    const vals = series.filter((r) => sn.months.includes(monthNumber(r.month))).map((r) => r.cost);
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    return `<div class="season ${sn.id === season.id ? "is-current" : ""}">
      <div class="season__name">${esc(sn.name)}</div><div class="season__months">${esc(sn.note)}</div>
      <div class="season__val">${money(avg)}</div></div>`;
  }).join("");

  return `${pageHead("Энергоэффективность отделений", "Единое рабочее пространство сети: учёт ресурсов, работы, аналитика и объяснимые рекомендации.", `
    <select class="select" data-action="month" style="width:auto">${monthOptions(month, months)}</select>
    <button class="btn ${normalize ? "btn--success" : ""}" data-action="toggle-normalize">${icon("target")} ${normalize ? "Погода учтена" : "Сырые данные"}</button>
    <button class="btn btn--primary" data-action="tab" data-tab="recommendations">${icon("sparkles")} План экономии</button>
  `)}
  <div class="grid grid--kpi">
    ${kpiCard("Расход сети", money(net.totals.displayCost), "", net.totals.deviation, "chart", sparkCost)}
    ${kpiCard("Электроэнергия", fmt(net.byResource.electricity / 1000, 1), "тыс. кВт·ч", 0, "bolt", sparkE, "#ffc93c")}
    ${kpiCard("Тепло", fmt(net.byResource.heat, 1), "Гкал", 0, "flame", [], "#ff6b6b")}
    ${kpiCard("Потенциал экономии", money(recs.reduce((a, r) => a + r.saving, 0) / 12), "/мес", 0, "bulb", [], "#37d39b")}
  </div>
  <div class="quickbar card mt12">
    <div><div class="strong text-sm">Быстрые действия</div><div class="text-muted text-sm">Два касания от главной страницы: показание, фото, отметка работы.</div></div>
    <div class="row">
      <button class="btn btn--sm btn--primary" data-action="new-reading">${icon("plus", 13)} Показание</button>
      <button class="btn btn--sm" data-action="new-reading-photo">${icon("upload", 13)} Фото счётчика</button>
      <button class="btn btn--sm" data-action="tab" data-tab="journal">${icon("check", 13)} Отметить работу</button>
    </div>
  </div>

  <div class="grid grid--kpi mt12">
    ${kpiCard("Удельно на м²", money(net.totals.perM2, 1), "/м²", 0, "building", [], "#a98bff")}
    ${kpiCard("Удельно на посетителя", money(net.totals.perVisitor, 1), "/чел.", 0, "users", [], "#4fd1c5")}
    ${kpiCard("Аномалии", String(net.totals.anomalies), "за месяц", 0, "target", [], "#ff6b6b")}
    ${kpiCard("Вода", fmt(net.byResource.water, 0), "м³", 0, "water", [], "#4fd1c5")}
  </div>

  <details class="card mt12 text-sm">
    <summary class="strong">Почему потери аномалий и потенциал экономии не совпадают</summary>
    <div class="grid grid--3 mt12">
      <div><div class="text-muted">Аномалии за месяц</div><b>${money(net.totals.loss)}</b>
        <div class="mt8">Отклонение факта от ожидания за ${esc(monthLabel(month))}. Это уже случившиеся потери, а не годовой прогноз.</div></div>
      <div><div class="text-muted">Рекомендации за год</div><b>${money(recs.reduce((a, r) => a + r.saving, 0))}</b>
        <div class="mt8">Расчётный эффект, если внедрить меры во всех отделениях на 12 месяцев. Месячный эквивалент — ${money(recs.reduce((a, r) => a + r.saving, 0) / 12)}.</div></div>
      <div><div class="text-muted">Приведённая стоимость</div><b>${money(net.totals.normalizedCost)}</b>
        <div class="mt8">Факт × модель(эталон) / модель(факт). Значение выше факта (${money(net.totals.cost)}) означает, что в этом месяце погода и загрузка были дешевле эталонных условий.</div></div>
    </div>
  </details>

  <div class="grid grid--kpi mt12">
    <div class="card"><div class="card__title">${icon("bolt")} Эксплуатация</div>
      <div class="mt8"><b>${fmt(everyone.autoHoursPerMonth)} ч/мес</b></div>
      <div class="text-sm text-muted">Автосбор вместо ручного обхода ${fmt(everyone.meters)} счётчиков (по 6 мин на каждый).</div></div>
    <div class="card"><div class="card__title">${icon("file")} Подрядчики</div>
      <div class="mt8"><b>${fmt(everyone.contractorTasks)} заданий · SLA ${fmt(everyone.avgSlaHours)} ч</b></div>
      <div class="text-sm text-muted">Срок, исполнитель и фото-подтверждение привязаны к каждой работе.</div></div>
    <div class="card"><div class="card__title">${icon("shield")} Безопасность</div>
      <div class="mt8"><b>${fmt(everyone.safetySignals)} сигналов</b></div>
      <div class="text-sm text-muted">Просроченные поверки и аномалии воды: возможные утечки и неисправности.</div></div>
    <div class="card"><div class="card__title">${icon("users")} ИТ и HR</div>
      <div class="mt8"><b>${fmt(everyone.terminalVisits)} визитов · ${fmt(everyone.laborHours, 0)} ч</b></div>
      <div class="text-sm text-muted">Нагрузка на терминалы и плановое время обходов по открытым работам.</div></div>
  </div>

  <div class="grid grid--main mt12">
    <div class="card">
      <div class="card__head"><div><div class="card__title">${icon("chart")} Динамика расходов</div><div class="card__sub">${months[0] ? monthLabel(months[0]) : ""} — ${monthLabel(months.at(-1))} · ₽</div></div>
        <div class="segmented">
          <button class="${s.settings.chartMode === "cost" ? "is-active" : ""}" data-action="chart-mode" data-mode="cost">₽</button>
          <button class="${s.settings.chartMode === "qty" ? "is-active" : ""}" data-action="chart-mode" data-mode="qty">кВт·ч</button>
        </div>
      </div>
      ${chart}
      <div class="card__foot">Зелёная линия — потребление, приведённое к эталонной погоде и загрузке. Именно её корректно сравнивать между месяцами.</div>
    </div>

    <div class="card news-card">
      <div class="card__head"><div><div class="card__title">${icon("thermometer")} Климатический контекст</div><div class="card__sub">${esc(season.name)} · ${monthLabel(month)}</div></div><span class="chip chip--blue">${fmt(avgTemp, 1)} °C</span></div>
      <div class="stack text-sm">
        <div class="row row--between"><span class="text-muted">Теплопотери через вход</span><b>${fmt(doorGcal, 2)} Гкал · ${money(doorCost)}</b></div>
        <div class="row row--between"><span class="text-muted">Тепло от людей в зале</span><b>${fmt(peopleKwh, 0)} кВт·ч/мес</b></div>
        <div class="row row--between"><span class="text-muted">Отклонение от модели</span><b class="${net.totals.deviation > 0 ? "text-red" : "text-green"}">${pct(net.totals.deviation)}</b></div>
      </div>
      <div class="divider"></div>
      <div class="text-sm">${esc(seasonClimateNote(season.id, avgTemp))}</div>
      <div class="heatmap mt12" style="grid-template-columns:1fr">${seasonStrip}</div>
      <details class="mt12 text-sm text-muted">
        <summary>Как считаем и почему зимой дороже</summary>
        <div class="mt8">Отопление ≈ HDD × площадь × 0,000027 + инфильтрация через дверь − внутреннее тепло людей. HDD = (21 − T<sub>ул</sub>) × число дней. Летом включается CDD и охлаждение; люди, наоборот, добавляют нагрузку на кондиционер. Сравнение идёт после нормализации.</div>
      </details>
    </div>
  </div>

  <div class="grid grid--2 mt12">
    <div class="card card--flush">
      <div class="card__head" style="padding:16px 16px 0"><div class="card__title">${icon("building")} Топ отделений</div><button class="btn btn--sm btn--ghost" data-action="tab" data-tab="departments">Все ${icon("chevron")}</button></div>
      <div class="table-wrap mt12"><table><thead><tr><th>Отделение</th><th class="num">₽/м²</th><th class="num">Приведение</th><th>Статус</th></tr></thead><tbody>
      ${net.stats.slice().sort((a, b) => b.perM2 - a.perM2).slice(0, 6).map((r) => `<tr class="row-click" data-action="open-dep" data-id="${r.department.id}">
        <td><div class="cell-strong">${esc(r.department.name)}</div><div class="cell-muted">${esc(REGION_MAP[r.department.regionId]?.short || "")}</div></td>
        <td class="num">${money(r.perM2, 1)}</td><td class="num">${pct(r.deviation)}</td>
        <td>${r.anomalies.length ? `<span class="chip chip--red">${r.anomalies.length} аном.</span>` : `<span class="chip chip--green">норма</span>`}</td>
      </tr>`).join("")}
      </tbody></table></div>
    </div>
    <div class="stack">
      <div class="card">
        <div class="card__head"><div class="card__title">${icon("calendar")} Ближайшие работы</div><span class="chip chip--amber">${s.tasks.filter((t) => !t.done).length}</span></div>
        <div class="list">${tasks.map((t) => `<div class="list-item">
          ${canEdit() ? `<button class="task-check" data-action="toggle-task" data-id="${t.id}" aria-label="Отметить работу выполненной">${icon("check", 12)}</button>` : `<div class="list-item__icon">${icon(t.type === "Поверка счётчика" ? "target" : "calendar")}</div>`}
          <div class="list-item__main"><div class="list-item__title">${esc(t.title)}</div><div class="list-item__meta">${esc(findDepartment(t.departmentId)?.name || "")} · ${esc(t.assignee)}</div></div>
          <div class="list-item__right"><span class="chip ${t.dueDate < localISODate() ? "chip--red" : "chip--blue"}">${esc(t.dueDate.slice(5))}</span></div>
        </div>`).join("") || `<div class="empty text-sm">Все работы выполнены</div>`}</div>
      </div>
      <div class="card">
        <div class="card__head"><div class="card__title">${icon("bulb")} Что сделать первым</div><button class="btn btn--sm btn--ghost" data-action="tab" data-tab="recommendations">Все ${icon("chevron")}</button></div>
        ${recs.slice(0, 3).map((r, i) => `<div class="list-item">
          <div class="list-item__icon">${icon(r.icon)}</div>
          <div class="list-item__main"><div class="list-item__title">${i + 1}. ${esc(r.title)}</div><div class="list-item__meta">${esc(r.scope)} · ${esc(r.confidence)} уверенность</div></div>
          <div class="list-item__right"><b class="text-green">${money(r.saving)}</b><div class="list-item__meta">в год</div></div>
        </div>`).join("")}
      </div>
    </div>
  </div>`;
}

function seasonClimateNote(id, temp) {
  const notes = {
    winter: `При средней ${fmt(temp, 1)} °C каждый лишний цикл открывания двери стоит денег. Доводчик и тамбур — самый быстрый эффект; при этом больше людей в зале уменьшает отопление.`,
    spring: "Переходный период: отопление ещё включено, а световой день уже растёт. Сверяйте уставки, чтобы не платить за отопление при +12 °C на улице.",
    summer: `При ${fmt(temp, 1)} °C охлаждение и вентиляция выходят на первый план. Посетители и оргтехника добавляют внутреннее тепло — уставку +1 °C даёт заметную экономию.`,
    autumn: "Осенью стартует отопление при коротком световом дне. Заранее проверьте счётчики и уплотнители — иначе зимой аномалия будет стоить дороже.",
  };
  return notes[id] || notes.autumn;
}

function renderDepartments() {
  const s = state();
  const list = filteredDepartments();
  return `${pageHead("Реестр отделений", "Карточки объектов с адресом, площадью, режимом работы, ответственными и фотографией. Фильтры по региону и типу.", `
    ${canManageDepartments() ? `<button class="btn btn--primary" data-action="new-dep">${icon("plus")} Добавить отделение</button>` : ""}
  `)}
  <div class="filterbar">
    <input id="dep-search" class="input search" placeholder="Название, адрес, ответственный…" value="${esc(ui.search)}">
    <select class="select" data-action="filter-region">${regionOptions(ui.region, true)}</select>
    <select class="select" data-action="filter-type">${options([{ value: "all", label: "Все типы" }, ...s.dictionaries.objectTypes.map((t) => ({ value: t, label: t }))], ui.type)}</select>
    <select class="select" data-action="filter-status">${options([{ value: "all", label: "Любой статус" }, { value: "Активно", label: "Активно" }, { value: "На ремонте", label: "На ремонте" }], ui.status)}</select>
    <span class="chip chip--blue">${list.length} из ${s.departments.length}</span>
  </div>
  <div class="grid grid--cards" id="dep-list">${list.map(departmentCard).join("") || emptyCard("Отделения не найдены", "Измените фильтры или добавьте новый объект.")}</div>`;
}

function filteredDepartments() {
  const s = state();
  const q = ui.search.trim().toLowerCase();
  return s.departments.filter((d) => {
    if (ui.region !== "all" && d.regionId !== ui.region) return false;
    if (ui.type !== "all" && d.type !== ui.type) return false;
    if (ui.status !== "all" && d.status !== ui.status) return false;
    if (q && !`${d.name} ${d.address} ${d.responsible} ${d.type}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function departmentCard(d) {
  const s = state();
  const months = allMonths(s);
  const st = departmentStats(s, d, s.settings.month || months.at(-1), { months });
  const series = monthlySeries(s, { departmentId: d.id, months: months.slice(-6) });
  const initials = d.name.replace(/[^А-Яа-яA-Za-z0-9 ]/g, "").split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  return `<div class="card object-card" data-action="open-dep" data-id="${d.id}">
    <div class="object-card__top">
      <div class="object-card__photo">${d.photo ? `<img src="${esc(d.photo)}" alt="">` : esc(initials)}</div>
      <div><div class="object-card__name">${esc(d.name)}</div><div class="object-card__addr">${esc(REGION_MAP[d.regionId]?.name || "")} · ${esc(d.address)}</div></div>
    </div>
    <div class="row"><span class="chip chip--blue">${esc(d.type)}</span><span class="chip">${esc(d.status)}</span>${st.anomalies.length ? `<span class="chip chip--red">аномалия</span>` : ""}</div>
    <div class="object-card__stats">
      <div class="object-card__stat"><small> ₽/м²</small><b>${money(st.perM2, 1)}</b></div>
      <div class="object-card__stat"><small>площадь</small><b>${fmt(d.area)} м²</b></div>
      <div class="object-card__stat"><small>посетителей/день</small><b>${fmt(d.visitorsPerDay)}</b></div>
    </div>
    <div class="row row--between"><span class="text-muted text-sm">${esc(d.schedule)}</span>${sparkline(series.map((r) => r.cost), st.anomalies.length ? "#ff6b6b" : "#4d8dff", 30)}</div>
  </div>`;
}

function emptyCard(title, text) {
  return `<div class="card empty"><div class="empty__icon">${icon("search", 22)}</div><div class="strong">${esc(title)}</div><div class="text-sm">${esc(text)}</div></div>`;
}

function renderResources() {
  const s = state();
  const months = allMonths(s);
  const depId = ui.resourceDep && findDepartment(ui.resourceDep) ? ui.resourceDep : s.departments[0]?.id;
  const dep = findDepartment(depId) || s.departments[0];
  if (!dep) return pageHead("Ресурсы и счётчики", "Нет отделений", "");
  const meter = meterFor(s, dep.id, ui.resourceType === "all" ? "electricity" : ui.resourceType)
    || s.meters.find((m) => m.departmentId === dep.id);
  const resource = meter?.resource || "electricity";
  const tariffs = s.dictionaries.tariffs;

  return `${pageHead("Учёт ресурсов", "Показания счётчиков вручную или из файла, расчёт потребления и стоимости по тарифам.", `
    ${canEdit() ? `<button class="btn btn--primary" data-action="new-reading">${icon("plus")} Добавить показание</button>` : ""}
  `)}
  <div class="filterbar">
    <select class="select" data-action="resource-dep">${deptOptions(dep.id)}</select>
    <select class="select" data-action="resource-type">${options([{ value: "all", label: "Все ресурсы" }, ...RESOURCE_ORDER.map((r) => ({ value: r, label: RESOURCE_META[r].name }))], ui.resourceType)}</select>
    <button class="btn" data-action="export-csv">${icon("download")} CSV</button>
    <button class="btn" data-action="import-open">${icon("upload")} Импорт</button>
  </div>

  <div class="grid grid--2">
    <div class="card card--flush">
      <div class="card__head" style="padding:16px 16px 0"><div><div class="card__title">${icon("bolt")} Показания · ${esc(RESOURCE_META[resource].name)}</div><div class="card__sub">${esc(dep.name)} · ${esc(meter?.name || "")} · тариф ${fmt(tariffFor(s, resource, dep.regionId), 2)} ${esc(RESOURCE_META[resource].tariff)}</div></div></div>
      <div class="table-wrap mt12"><table><thead><tr><th>Месяц</th><th class="num">Счётчик</th><th class="num">Потребление</th><th class="num">₽</th><th class="num">К модели</th><th></th></tr></thead><tbody>
      ${months.slice().reverse().map((m) => {
        const val = readingValue(meter, m);
        const q = consumptionForMeter(meter, m, months);
        const region = regionOf(dep);
        const exp = expectedConsumption(dep, region, resource, m).value;
        return `<tr><td class="cell-strong">${monthLabel(m)}</td><td class="num">${val != null ? fmt(val, 2) : "—"}</td>
          <td class="num">${fmt(q, 2)} ${esc(RESOURCE_META[resource].unit)}</td>
          <td class="num">${money(q * tariffFor(s, resource, dep.regionId))}</td>
          <td class="num ${q > exp * 1.12 ? "text-red" : q < exp * .82 ? "text-amber" : "text-green"}">${exp ? pct((q - exp) / exp * 100) : "—"}</td>
          <td class="num">${canEdit() ? `<button class="btn btn--sm btn--icon" data-action="edit-reading" data-meter="${meter?.id}" data-month="${m}" title="Изменить">${icon("edit", 14)}</button>` : ""}</td></tr>`;
      }).join("")}
      </tbody></table></div>
    </div>
    <div class="stack">
      <div class="card">
        <div class="card__head"><div class="card__title">${icon("file")} Импорт показаний из CSV</div></div>
        <div class="text-sm text-muted">Колонки: <code>meterId;month;value</code>. Разделитель «;», кодировка UTF-8. Можно загрузить файл или вставить текст.</div>
        <textarea id="csv-import" class="textarea mt8" placeholder="meter_o1_electricity;2026-11;12345.6">${esc(ui.importText || "")}</textarea>
        <div class="row mt8"><input type="file" id="csv-file" accept=".csv,text/csv" data-action="csv-file" class="hidden"><button class="btn btn--sm" data-action="pick-csv">${icon("file")} Выбрать файл</button><button class="btn btn--sm btn--primary" data-action="import-csv">${icon("upload")} Применить</button></div>
      </div>
      <div class="card">
        <div class="card__head"><div class="card__title">${icon("sliders")} Тарифы</div><span class="chip chip--amber">adm</span></div>
        <div class="table-wrap"><table><thead><tr><th>Ресурс</th><th>Регион</th><th class="num">₽/ед.</th></tr></thead><tbody>
        ${tariffs.map((t) => `<tr><td>${esc(RESOURCE_META[t.resource]?.short || t.resource)}</td><td>${esc(t.regionId === "all" ? "Все" : REGION_MAP[t.regionId]?.short || t.regionId)}</td><td class="num">${fmt(t.value, 2)}</td></tr>`).join("")}
        </tbody></table></div>
        <div class="hint">Тарифы редактируются в разделе «Справочники» (доступно администратору).</div>
      </div>
    </div>
  </div>`;
}

function renderJournal() {
  const s = state();
  const month = ui.journalMonth;
  const [y, m] = month.split("-").map(Number);
  const firstDow = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const days = new Date(y, m, 0).getDate();
  const today = localISODate();
  const cells = Array.from({ length: firstDow }, () => `<div class="calendar__day is-empty"></div>`);
  for (let d = 1; d <= days; d += 1) {
    const date = `${month}-${String(d).padStart(2, "0")}`;
    const tasks = s.tasks.filter((t) => t.dueDate === date);
    const dots = tasks.slice(0, 4).map((t) => `<i class="calendar__dot" style="background:${t.done ? "#37d39b" : t.dueDate < today ? "#ff6b6b" : "#4d8dff"}" title="${esc(t.title)}"></i>`).join("");
    cells.push(`<div class="calendar__day ${date === today ? "is-today" : ""}" data-action="day-click" data-date="${date}" title="Создать работу на ${date}">
      <div class="calendar__date">${d}</div><div class="calendar__dots">${dots}</div>
      ${tasks.length > 4 ? `<div class="calendar__more">+${tasks.length - 4}</div>` : ""}</div>`);
  }
  const filtered = s.tasks.filter((t) => {
    if (ui.journalFilter === "overdue") return !t.done && t.dueDate < today;
    if (ui.journalFilter === "upcoming") return !t.done && t.dueDate >= today;
    if (ui.journalFilter === "done") return t.done;
    if (ui.journalFilter === "mine") return isMyDepartmentTask(s, t);
    return true;
  }).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const reminders = s.tasks.filter((t) => !t.done && t.dueDate <= addDays(today, 7));

  return `${pageHead("Журнал эксплуатационных работ", "Уборки, ТО, поверка приборов учёта и ремонты с календарём, напоминаниями и отметкой выполнения.", `
    ${canEdit() ? `<button class="btn btn--primary" data-action="new-task">${icon("plus")} Новая работа</button>` : ""}
  `)}
  <div class="grid grid--main">
    <div class="card">
      <div class="card__head"><div class="card__title">${icon("calendar")} Календарь</div>
        <input type="month" class="input" style="width:auto" data-action="journal-month" value="${month}"></div>
      <div class="calendar">${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((d) => `<div class="calendar__dow">${d}</div>`).join("")}${cells.join("")}</div>
    </div>
    <div class="stack">
      <div class="card">
        <div class="card__head"><div class="card__title">${icon("bell")} Напоминания</div><span class="chip chip--amber">${reminders.length}</span></div>
        ${reminders.slice(0, 5).map((t) => `<div class="list-item"><div class="list-item__icon">${icon("bell")}</div>
          <div class="list-item__main"><div class="list-item__title">${esc(t.title)}</div><div class="list-item__meta">${esc(findDepartment(t.departmentId)?.name || "")}</div></div>
          <span class="chip ${t.dueDate < today ? "chip--red" : "chip--amber"}">${esc(t.dueDate.slice(5))}</span></div>`).join("") || `<div class="text-sm text-muted">Напоминаний нет</div>`}
      </div>
      <div class="card news-card">
        <div class="card__title">${icon("info")} Практические меры</div>
        <div class="text-sm text-muted mt8">Поверка счётчика, закрытый доводчик, утечка в санузле и ночной режим терминала дают больший эффект, чем глобальные «умные» системы. Каждая работа привязана к объекту, исполнителю и сроку — это снижает трудозатраты на контроль подрядчиков.</div>
      </div>
    </div>
  </div>
  <div class="card mt12">
    <div class="card__head"><div class="card__title">${icon("file")} Список работ</div>
      <div class="segmented">${[["all", "Все"], ["overdue", "Просрочено"], ["upcoming", "Плановые"], ["done", "Готово"], ...(currentUser(s).departmentId ? [["mine", "Моё отделение"]] : [])].map(([id, label]) => `<button class="${ui.journalFilter === id ? "is-active" : ""}" data-action="journal-filter" data-filter="${id}">${label}</button>`).join("")}</div>
    </div>
    ${filtered.map((t) => `<div class="task-row ${t.done ? "is-done" : ""} ${!t.done && t.dueDate < today ? "is-overdue" : ""}">
      <button class="task-check" data-action="toggle-task" data-id="${t.id}" title="Отметить выполнение">${icon("check", 12)}</button>
      <div class="task-row__main"><div class="task-row__title">${esc(t.title)}</div>
        <div class="task-row__meta"><span>${esc(t.type)}</span><span>${esc(findDepartment(t.departmentId)?.name || "")}</span><span>${esc(t.assignee)}</span><span>${esc(t.priority)} приоритет</span></div></div>
      <div class="row"><span class="chip ${t.dueDate < today && !t.done ? "chip--red" : "chip--blue"}">${esc(t.dueDate)}</span>
        ${canEdit() ? `<button class="btn btn--sm btn--icon" data-action="edit-task" data-id="${t.id}">${icon("edit", 14)}</button>` : ""}</div>
    </div>`).join("") || `<div class="empty text-sm">Работ по фильтру нет</div>`}
  </div>`;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return localISODate(d);
}

function renderAnalytics() {
  const s = state();
  const months = allMonths(s).slice(-ui.analyticsMonths);
  const depId = s.settings.departmentId || "all";
  const resource = ui.resourceType === "all" ? "all" : ui.resourceType;
  const normalize = s.settings.normalize;
  const series = monthlySeries(s, { departmentId: depId, resource, months, normalize });
  const labels = series.map((r) => monthLabel(r.month));
  const net = networkStats(s, months.at(-1), { months, normalize });
  const stats = net.stats;
  const f = forecast(s, depId, resource);
  const heatRows = stats.map((st) => {
    const cells = months.map((m) => {
      const x = departmentStats(s, st.department, m, { months });
      const dev = x.deviation;
      return `<div class="heatmap__cell" style="background:${heatColor(dev / 30)}" title="${esc(st.department.name)} · ${monthLabel(m)}: ${pct(dev)}">${Math.round(dev)}</div>`;
    }).join("");
    return `<div class="heatmap__row"><div class="heatmap__label" title="${esc(st.department.name)}">${esc(st.department.name)}</div>${cells}</div>`;
  }).join("");

  return `${pageHead("Аналитика сети", "Сравнение отделений и периодов, удельные показатели, аномалии и прогноз. Нормализация убирает искажения погоды и загрузки.", `
    <select class="select" data-action="analytics-dep" style="width:auto">${deptOptions(depId, true)}</select>
    <div class="segmented"><button class="${ui.analyticsMonths === 6 ? "is-active" : ""}" data-action="analytics-period" data-n="6">6 мес</button><button class="${ui.analyticsMonths === 12 ? "is-active" : ""}" data-action="analytics-period" data-n="12">12 мес</button></div>
    <button class="btn ${normalize ? "btn--success" : ""}" data-action="toggle-normalize">${icon("target")} ${normalize ? "Нормализовано" : "Сырые данные"}</button>
  `)}
  <div class="grid grid--kpi">
    ${kpiCard("Расход за период", money(series.reduce((a, r) => a + r.cost, 0)), "", net.totals.deviation, "chart", series.map((r) => r.cost))}
    ${kpiCard("Погодная поправка", money(series.reduce((a, r) => a + Math.abs(r.cost - r.normalized), 0)), "", 0, "thermometer", [], "#a98bff")}
    ${kpiCard("Аномалий", String(anomalyList(s, months).length), "", 0, "target", [], "#ff6b6b")}
    ${kpiCard("Прогноз", money(f.value), `на ${monthLabel(f.next)}`, f.change, "sparkles", [], "#37d39b")}
  </div>
  <div class="card mt12">
    <div class="card__head"><div class="card__title">${icon("chart")} Факт · модель · приведённое</div><div class="card__sub">${resource === "all" ? "Все ресурсы в ₽" : RESOURCE_META[resource]?.name}</div></div>
    ${lineChart(labels, [
      { label: "Факт", values: series.map((r) => r.cost), color: "#4d8dff" },
      { label: "Модель", values: series.map((r) => r.expected), color: "#a98bff", dashed: true },
      { label: "Приведённое", values: series.map((r) => r.normalized), color: "#37d39b", dashed: true },
    ])}
  </div>
  <div class="grid grid--2 mt12">
    <div class="card">
      <div class="card__head"><div class="card__title">${icon("target")} Отклонения по объектам, %</div><div class="card__sub">красный — перерасход, синий — экономия</div></div>
      <div class="heatmap">${heatRows}<div class="heatmap__row"><div class="heatmap__label"></div>${months.map((m) => `<div class="heatmap__cell" style="background:transparent;color:var(--muted)">${esc(monthLabel(m).slice(0, 3))}</div>`).join("")}</div></div>
      <div class="card__foot">Отклонение считается к ожидаемому значению при фактической температуре и посещаемости.</div>
    </div>
    <div class="card">
      <div class="card__head"><div class="card__title">${icon("building")} Удельная стоимость</div><div class="card__sub">₽/м², приведённое</div></div>
      ${barChart(stats.map((st) => ({ label: st.department.name, value: st.perM2, display: money(st.perM2, 1), color: st.anomalies.length ? "#ff6b6b" : "#4d8dff" })), { labelWidth: 170 })}
    </div>
  </div>
  <div class="card card--flush mt12">
    <div class="card__head" style="padding:16px 16px 0"><div class="card__title">${icon("file")} Детализация по отделениям</div></div>
    <div class="table-wrap mt12"><table><thead><tr><th>Отделение</th><th class="num">Факт ₽</th><th class="num">Модель ₽</th><th class="num">Отклонение</th><th class="num">₽/м²</th><th class="num">₽/посет.</th><th>Причина</th></tr></thead><tbody>
    ${stats.map((st) => `<tr class="row-click" data-action="open-dep" data-id="${st.department.id}"><td class="cell-strong">${esc(st.department.name)}</td>
      <td class="num">${money(st.cost)}</td><td class="num">${money(st.expectedCost)}</td><td class="num ${st.deviation > 0 ? "text-red" : "text-green"}">${pct(st.deviation)}</td>
      <td class="num">${money(st.perM2, 1)}</td><td class="num">${money(st.perVisitor, 1)}</td>
      <td class="text-sm">${st.anomalies.length ? esc(st.anomalies[0].reason) : `<span class="chip chip--green">в коридоре</span>`}</td></tr>`).join("")}
    </tbody></table></div>
  </div>`;
}

function renderRecommendations() {
  const s = state();
  const recs = recommendations(s);
  const sc = scenarioSavings(s);
  const range = (id, label, min, max, step, value, fmtFn) => `<div class="range-row">
    <div class="range-row__top"><span>${esc(label)}</span><b>${esc(fmtFn(value))}</b></div>
    <input type="range" min="${min}" max="${max}" step="${step}" value="${value}" data-action="scenario" data-key="${id}">
  </div>`;
  return `${pageHead("Рекомендации и сценарии", "Каждая рекомендация объяснена и оценена в рублях. Сценарный моделинг показывает эффект сразу для всей сети.", `
    <button class="btn" data-action="reset-scenario">${icon("refresh")} Сбросить сценарий</button>
  `)}
  <div class="grid grid--main">
    <div class="card">
      <div class="card__head"><div class="card__title">${icon("sliders")} Сценарное моделирование</div><div class="card__sub">сеть из ${s.departments.length} отделений</div></div>
      <div class="grid grid--2">
        <div>
          ${range("heatSetpoint", "Уставка отопления", -2, 0, .5, s.scenario.heatSetpoint, (v) => `${v > 0 ? "+" : ""}${fmt(v, 1)} °C`)}
          ${range("acSetpoint", "Уставка кондиционера", 0, 3, .5, s.scenario.acSetpoint, (v) => `+${fmt(v, 1)} °C`)}
          ${range("ledDelta", "Доля LED", 0, .5, .05, s.scenario.ledDelta, (v) => `+${fmt(v * 100)} п.п.`)}
        </div>
        <div>
          ${range("doorDelta", "Открывания двери", -.7, 0, .05, s.scenario.doorDelta, (v) => `${fmt(v * 100)}%`)}
          ${range("visitorsDelta", "Посещаемость", -.3, .1, .05, s.scenario.visitorsDelta, (v) => `${fmt(v * 100)}%`)}
          <div class="mini-panel mt8"><div class="mini-panel__title">Годовой эффект сценария</div>
            <div class="mini-panel__value text-green">${money(sc.saving)}</div>
            <div class="mini-panel__bar"><i style="width:${clamp(sc.percent * 6, 6, 100)}%"></i></div></div>
        </div>
      </div>
      <div class="divider"></div>
      <div class="row row--between text-sm"><span class="text-muted">Базовый расход: ${money(sc.baseCost)}/год</span><b>Новый: ${money(sc.newCost)}/год</b></div>
      <div class="row row--between text-sm mt8"><span class="text-muted">Снижение выбросов CO₂</span><b class="text-green">${fmt(sc.co2, 1)} т/год</b></div>
      <div class="card__foot">Модель: оперируем теми же формулами, что и в аналитике. Зимой снижаем инфильтрацию и уставку, летом — охлаждение.</div>
    </div>
    <div class="card news-card">
      <div class="card__title">${icon("sparkles")} Как формируется эффект</div>
      <div class="text-sm text-muted mt8">
        <p><b>Зима:</b> холодный воздух при открытии двери, отопление, короткий световой день. Но люди в зале отдают тепло и уменьшают расход отопления.</p>
        <p><b>Лето:</b> кондиционер борется и с улицей, и с посетителями. +1 °C уставки и расписание дают быструю экономию.</p>
        <p><b>Межсезонье:</b> легко «перетопить» при +12 °C снаружи — модель подсказывает, когда выключать отопление.</p>
        <p><b>Счётчики:</b> просроченная поверка и неверный тариф искажают все отчёты и счета.</p>
      </div>
    </div>
  </div>
  <div class="grid grid--3 mt12">
    ${recs.map((r, i) => `<div class="card rec-card">
      <div class="rec-card__num">${String(i + 1).padStart(2, "0")}</div>
      <div class="rec-card__title">${icon(r.icon, 16)} ${esc(r.title)}</div>
      <div class="rec-card__text">${esc(r.action)}</div>
      <div class="rec-card__why">${esc(r.why)}</div>
      <div class="rec-card__foot"><div class="rec-card__saving">${money(r.saving)}<small>в год · ${esc(r.scope)}</small></div>
        <div class="row"><span class="chip chip--green">${esc(r.confidence)}</span>
        <button class="btn btn--sm ${r.adopted ? "btn--success" : ""}" data-action="adopt" data-id="${r.id}">${r.adopted ? `${icon("check", 14)} Внедрено` : "Внедрить"}</button></div></div>
      <div class="card__foot">Окупаемость: ${esc(r.payback)}</div>
    </div>`).join("")}
  </div>`;
}

function renderDictionaries() {
  if (!allowed("dictionaries")) return lockedView("dictionaries");
  const s = state();
  const kinds = [
    { id: "objectTypes", name: "Типы объектов" },
    { id: "equipment", name: "Оборудование" },
    { id: "works", name: "Работы" },
    { id: "customFields", name: "Поля карточки" },
    { id: "tariffs", name: "Тарифы" },
    { id: "resources", name: "Ресурсы" },
  ];
  const tab = ui.dictTab;
  const list = s.dictionaries[tab] || [];
  const addForm = (() => {
    if (tab === "tariffs") return `${selectField("Ресурс", "resource", options(RESOURCE_ORDER.map((r) => ({ value: r, label: RESOURCE_META[r].name })), "electricity"))}
      ${selectField("Регион", "regionId", regionOptions("all", true))}${field("Тариф", "value", "0", "number", 'step="0.01" min="0"')}`;
    if (tab === "customFields") return `${field("Название поля", "name", "")}${selectField("Тип", "type", options([{ value: "text", label: "Текст" }, { value: "number", label: "Число" }, { value: "date", label: "Дата" }, { value: "bool", label: "Да/Нет" }], "text"))}
      ${selectField("Применять к", "target", options([
        { value: "department", label: "Карточка отделения" },
        { value: "meter", label: "Счётчик" },
        { value: "task", label: "Работа" },
        { value: "equipment", label: "Оборудование" },
        { value: "objectType", label: "Тип объекта" },
      ], "department"))}${field("Ключ (латиницей)", "id", "")}${field("Влияет на расчёт", "affects", "")}`;
    return field("Название", "name", "");
  })();
  const rows = list.map((item, i) => {
    let label, meta;
    if (tab === "tariffs") {
      label = `${RESOURCE_META[item.resource]?.name || item.resource}`;
      meta = `${item.regionId === "all" ? "Все регионы" : REGION_MAP[item.regionId]?.name || item.regionId} · ${fmt(item.value, 2)} ₽`;
    } else if (tab === "customFields") {
      label = item.name; meta = `${item.type} · ${item.id} · ${({ department: "отделение", meter: "счётчик", task: "работа", equipment: "оборудование", objectType: "тип объекта" })[item.target] || item.target}`;
    } else if (tab === "resources") {
      label = RESOURCE_META[item]?.name || item; meta = RESOURCE_META[item]?.unit || "";
    } else { label = item; meta = "#" + (i + 1); }
    return `<div class="list-item"><div class="list-item__icon">${icon(tab === "tariffs" ? "chart" : "sliders")}</div>
      <div class="list-item__main"><div class="list-item__title">${esc(label)}</div><div class="list-item__meta">${esc(meta)}</div></div>
      <button class="btn btn--sm btn--icon" data-action="delete-dict" data-index="${i}" title="Удалить">${icon("trash", 14)}</button></div>`;
  }).join("");

  return `${pageHead("Настраиваемые справочники", "Типы объектов, оборудование, ресурсы, работы и пользовательские параметры добавляются без участия программиста.", `
    <button class="btn" data-action="export-json">${icon("download")} Скачать JSON</button>
  `)}
  <div class="card">
    <div class="tabs">${kinds.map((k) => `<button class="${tab === k.id ? "is-active" : ""}" data-action="dict-tab" data-tab="${k.id}">${esc(k.name)}</button>`).join("")}</div>
    <div class="grid grid--main">
      <div>
        <div class="list">${rows || `<div class="empty text-sm">Пока пусто</div>`}</div>
      </div>
      <div class="card" style="background:var(--panel-2)">
        <div class="card__title">${icon("plus")} Добавить запись</div>
        <form id="dict-add-form" class="mt12">${addForm}
          <button class="btn btn--primary" data-action="add-dict">${icon("plus")} Добавить</button>
        </form>
        <div class="hint mt8">Изменения сразу доступны в карточках отделений, журнале работ и расчётах.</div>
      </div>
    </div>
  </div>
  <div class="card mt12">
    <div class="card__head"><div class="card__title">${icon("code")} Текущий справочник (JSON)</div></div>
    <div class="code-block">${esc(JSON.stringify(list, null, 2))}</div>
  </div>`;
}

function renderApi() {
  if (!allowed("api")) return lockedView("api");
  return `${pageHead("API и данные", "Открытый HTTP API для интеграции с 1С и системами учёта, выгрузки Excel/CSV и общее серверное хранилище.", `
    <button class="btn" data-action="download-openapi">${icon("file")} OpenAPI 3.0</button>
  `)}
  <div class="grid grid--main">
    <div class="card">
      <div class="card__head"><div class="card__title">${icon("code")} Методы</div><div class="card__sub">${remoteStatus().ready ? "HTTP /api · сервер подключён" : "офлайн-режим"}</div></div>
      ${ENDPOINTS.map((e) => `<div class="api-row">
        <span class="method method--${e.method.toLowerCase()}">${e.method}</span>
        <code>${esc(e.path)}</code><span class="text-muted">${esc(e.desc)}</span>
        <button class="btn btn--sm" data-action="api-try" data-method="${e.method}" data-path="${esc(e.path.replace(/\{id\}/g, "o1"))}">Вызвать</button>
      </div>`).join("")}
    </div>
    <div class="stack">
      <div class="card">
        <div class="card__head"><div class="card__title">${icon("eye")} Ответ</div><span class="chip chip--blue">${ui.apiResult?.status ?? "—"}</span></div>
        <div class="code-block">${esc(ui.apiResult ? JSON.stringify(ui.apiResult.data, null, 2).slice(0, 6000) : "Нажмите «Вызвать» у любого метода.")}</div>
      </div>
      <div class="card">
        <div class="card__title">${icon("download")} Выгрузки и восстановление</div>
        <div class="row mt12">
          <button class="btn btn--sm" data-action="export-json">JSON</button>
          <button class="btn btn--sm" data-action="export-csv">CSV для Excel</button>
          <button class="btn btn--sm" data-action="import-open">Импорт JSON</button>
          <button class="btn btn--sm btn--danger" data-action="reset-confirm">Сбросить демо</button>
        </div>
        <div class="hint mt8">Данные хранятся в localStorage браузера. Для проверки сервиса достаточно <code>start.bat</code> → <code>http://localhost:8080</code>.</div>
      </div>
    </div>
  </div>`;
}

/* ---------------------------- drawer / modal -------------------------- */

function renderDrawer() {
  const root = $("#drawer-root");
  const id = ui.drawerId;
  if (!id) { root.innerHTML = ""; return; }
  const dep = findDepartment(id);
  if (!dep) { ui.drawerId = null; root.innerHTML = ""; return; }
  const s = state();
  const months = allMonths(s);
  const st = departmentStats(s, dep, s.settings.month || months.at(-1), { months });
  const tabs = [["overview", "Обзор"], ["readings", "Показания"], ["tasks", "Работы"], ["equipment", "Оснащение"], ["plan", "План"]];
  let body = "";
  if (ui.drawerTab === "overview") {
    body = `<div class="row"><span class="chip chip--blue">${esc(dep.type)}</span><span class="chip">${esc(dep.status)}</span>
      ${st.anomalies.length ? `<span class="chip chip--red">${st.anomalies.length} аномалия</span>` : `<span class="chip chip--green">норма</span>`}</div>
      <div class="grid grid--2 mt16">
        <div><div class="text-muted text-sm">Адрес</div><div class="strong">${esc(dep.address)}</div></div>
        <div><div class="text-muted text-sm">Ответственный</div><div class="strong">${esc(dep.responsible)}</div></div>
        <div><div class="text-muted text-sm">Режим работы</div><div class="strong">${esc(dep.schedule)}</div></div>
        <div><div class="text-muted text-sm">Телефон</div><div class="strong">${esc(dep.phone)}</div></div>
        <div><div class="text-muted text-sm">Площадь / этажи</div><div class="strong">${fmt(dep.area)} м² / ${esc(dep.floors)}</div></div>
        <div><div class="text-muted text-sm">Посещаемость</div><div class="strong">${fmt(dep.visitorsPerDay)} чел./день</div></div>
      </div>
      <div class="divider"></div>
      <div class="card__title">${icon("target")} Показатели за ${monthLabel(st.month)}</div>
      <div class="grid grid--3 mt12">
        <div class="mini-panel"><div class="mini-panel__title">Расход</div><div class="mini-panel__value">${money(st.cost)}</div></div>
        <div class="mini-panel"><div class="mini-panel__title">₽/м²</div><div class="mini-panel__value">${money(st.perM2, 1)}</div></div>
        <div class="mini-panel"><div class="mini-panel__title">₽/посет.</div><div class="mini-panel__value">${money(st.perVisitor, 1)}</div></div>
      </div>
      ${st.anomalies.length ? `<div class="card mt12" style="border-color:rgba(255,107,107,.4)"><div class="strong text-red">Обнаруженные аномалии</div>
        ${st.anomalies.map((a) => `<div class="text-sm mt8">• ${esc(RESOURCE_META[a.resource].name)}: ${pct(a.deviation)}. ${esc(a.reason)}</div>`).join("")}</div>` : ""}
      <div class="divider"></div>
      <div class="card__title">${icon("sliders")} Пользовательские поля</div>
      <div class="grid grid--2 mt12">${(s.dictionaries.customFields || []).filter((f) => ["department", "equipment", "objectType"].includes(f.target)).map((f) => `<div><div class="text-muted text-sm">${esc(f.name)} · ${esc(fieldTargetName(f.target))}</div><div class="strong">${esc(customValue(dep, f))}</div></div>`).join("") || `<div class="text-sm text-muted">Полей нет</div>`}</div>
      <div class="divider"></div>
      <div class="row"><label class="btn btn--sm">${icon("upload", 14)} Загрузить фото<input type="file" accept="image/*" class="hidden" data-action="photo-input" data-id="${dep.id}"></label>
      ${canEdit() ? `<button class="btn btn--sm" data-action="edit-dep" data-id="${dep.id}">${icon("edit", 14)} Редактировать</button>` : ""}
      ${role() === "admin" ? `<button class="btn btn--sm btn--danger" data-action="delete-dep" data-id="${dep.id}">${icon("trash", 14)} Удалить</button>` : ""}</div>`;
  } else if (ui.drawerTab === "readings") {
    body = `<div class="table-wrap"><table><thead><tr><th>Месяц</th><th class="num">Эл-во</th><th class="num">Тепло</th><th class="num">Вода</th><th class="num">₽</th></tr></thead><tbody>
      ${months.slice().reverse().map((m) => {
        const x = departmentStats(s, dep, m, { months });
        return `<tr><td>${monthLabel(m)}</td><td class="num">${fmt(x.actual.electricity, 0)}</td><td class="num">${fmt(x.actual.heat, 1)}</td>
          <td class="num">${fmt(x.actual.water, 0)}</td><td class="num">${money(x.cost)}</td></tr>`;
      }).join("")}</tbody></table></div>`;
  } else if (ui.drawerTab === "tasks") {
    const tasks = s.tasks.filter((t) => t.departmentId === dep.id).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    body = tasks.map((t) => `<div class="task-row ${t.done ? "is-done" : ""}"><button class="task-check" data-action="toggle-task" data-id="${t.id}">${icon("check", 12)}</button>
      <div class="task-row__main"><div class="task-row__title">${esc(t.title)}</div><div class="task-row__meta">${esc(t.type)} · ${esc(t.assignee)} · ${esc(t.dueDate)}${t.custom?.workSla ? ` · SLA ${esc(t.custom.workSla)} ч` : ""}</div></div></div>`).join("") || `<div class="empty text-sm">Работ нет</div>`;
  } else if (ui.drawerTab === "equipment") {
    body = `<div class="grid grid--2 mt8">
      <div class="mini-panel"><div class="mini-panel__title">Тип двери</div><div class="mini-panel__value">${esc(dep.doorType)}</div></div>
      <div class="mini-panel"><div class="mini-panel__title">Открываний/день</div><div class="mini-panel__value">${fmt(dep.openingsPerDay)}</div></div>
      <div class="mini-panel"><div class="mini-panel__title">Доля LED</div><div class="mini-panel__value">${fmt(dep.ledShare * 100)}%</div></div>
      <div class="mini-panel"><div class="mini-panel__title">Отопление</div><div class="mini-panel__value">${fmt(dep.heatSetpoint, 1)} °C</div></div>
      <div class="mini-panel"><div class="mini-panel__title">Кондиционер</div><div class="mini-panel__value">${dep.hasAc ? `${fmt(dep.acSetpoint, 1)} °C` : "нет"}</div></div>
      <div class="mini-panel"><div class="mini-panel__title">Газ</div><div class="mini-panel__value">${dep.hasGas ? "есть" : "нет"}</div></div>
    </div><div class="divider"></div><div class="card__title">${icon("building")} Оборудование</div>
    <div class="list mt8">${["LED-освещение", ...(dep.hasAc ? ["Кондиционер"] : []), ...(dep.hasGas ? ["Газовый котёл"] : []), ...(dep.doorType === "тамбур" ? ["Тамбур-шлюз"] : []), "Счётчик воды", "Видеонаблюдение"].map((x) => `<div class="list-item"><div class="list-item__icon">${icon("check")}</div><div class="list-item__main"><div class="list-item__title">${esc(x)}</div></div></div>`).join("")}</div>
    ${s.dictionaries.customFields.filter((f) => ["equipment", "objectType"].includes(f.target)).map((f) => `<div class="mini-panel mt8"><div class="mini-panel__title">${esc(f.name)}</div><div class="mini-panel__value">${esc(customValue(dep, f))}</div></div>`).join("")}`;
  } else {
    body = planSvg(dep);
  }
  root.innerHTML = `<div class="drawer-overlay" data-action="close-drawer"></div>
    <aside class="drawer"><div class="drawer__head"><div><h2>${esc(dep.name)}</h2><div class="text-muted text-sm">${esc(REGION_MAP[dep.regionId]?.name || "")} · ${esc(dep.address)}</div></div>
      <div class="row"><button class="btn btn--sm" data-action="export-passport" data-id="${dep.id}">${icon("file", 13)} Энергопаспорт</button>
      <button class="icon-btn" data-action="close-drawer">${icon("close")}</button></div></div>
      <div class="drawer__body"><div class="tabs">${tabs.map(([id, label]) => `<button class="${ui.drawerTab === id ? "is-active" : ""}" data-action="drawer-tab" data-tab="${id}">${label}</button>`).join("")}</div>${body}</div></aside>`;
}

function customValue(dep, field) {
  const v = dep.custom?.[field.id];
  if (field.type === "bool") return v ? "Да" : "Нет";
  return v ?? "—";
}

function fieldTargetName(target) {
  return ({ department: "отделение", equipment: "оборудование", objectType: "тип объекта", meter: "счётчик", task: "работа" })[target] || target;
}

function planSvg(dep) {
  const label = esc(dep.name.slice(0, 22));
  return `<svg class="plan-svg" viewBox="0 0 560 330" role="img" aria-label="План отделения">
    <rect x="10" y="10" width="540" height="310" rx="12" fill="var(--panel-2)" stroke="var(--line)"/>
    <rect x="28" y="28" width="250" height="160" rx="8" fill="rgba(77,141,255,.08)" stroke="#4d8dff"/>
    <rect x="290" y="28" width="242" height="100" rx="8" fill="rgba(55,211,155,.07)" stroke="#37d39b"/>
    <rect x="290" y="140" width="242" height="160" rx="8" fill="rgba(255,201,60,.07)" stroke="#ffc93c"/>
    <rect x="28" y="200" width="250" height="100" rx="8" fill="rgba(169,139,255,.07)" stroke="#a98bff"/>
    <text x="42" y="52" fill="var(--text)" font-size="13" font-weight="700">Зал выдачи</text>
    <text x="304" y="52" fill="var(--text)" font-size="13" font-weight="700">Кассы</text>
    <text x="304" y="164" fill="var(--text)" font-size="13" font-weight="700">Подсобка</text>
    <text x="42" y="224" fill="var(--text)" font-size="13" font-weight="700">Вход / тамбур</text>
    <g stroke="#ffc93c" fill="none" stroke-width="2">
      <path d="M28 240 a34 34 0 0 1 34 -34"/><path d="M62 206 v-22"/>
    </g>
    <circle cx="150" cy="100" r="7" fill="#ffc93c"><title>Датчик температуры</title></circle>
    <circle cx="380" cy="80" r="7" fill="#4d8dff"><title>Счётчик электроэнергии</title></circle>
    <circle cx="410" cy="220" r="7" fill="#4fd1c5"><title>Счётчик воды</title></circle>
    <text x="28" y="318" fill="var(--muted)" font-size="10">${label} · схема носит демонстрационный характер</text>
  </svg>
  <div class="row mt12"><span class="chip chip--amber">${icon("door", 13)} Вход: ${esc(dep.doorType)}</span><span class="chip chip--blue">${icon("thermometer", 13)} Уставка ${fmt(dep.heatSetpoint)} °C</span>
  <span class="chip chip--green">${icon("bolt", 13)} ${fmt(dep.ledShare * 100)}% LED</span></div>`;
}

function renderModal() {
  const root = $("#modal-root");
  const m = ui.modal;
  if (!m) { root.innerHTML = ""; return; }
  let title = "", body = "", foot = "", small = false;
  const s = state();

  if (m.type === "department") {
    const dep = m.id ? findDepartment(m.id) : null;
    small = false;
    title = dep ? `Редактировать: ${dep.name}` : "Новое отделение";
    const f = s.dictionaries.customFields || [];
    body = `<form id="modal-form" class="form-grid">
      ${field("Название", "name", dep?.name || "")}
      ${selectField("Регион", "regionId", regionOptions(dep?.regionId || REGIONS[0].id))}
      ${selectField("Тип", "type", options((s.dictionaries.objectTypes || []).map((t) => ({ value: t, label: t })), dep?.type || s.dictionaries.objectTypes[0]))}
      ${field("Адрес", "address", dep?.address || "")}
      ${field("Площадь, м²", "area", dep?.area || 100, "number", 'min="10" step="1"')}
      ${field("Этажей", "floors", dep?.floors || 1, "number", 'min="1"')}
      <div class="full">${field("Режим работы", "schedule", dep?.schedule || "Пн–Пт 09:00–18:00")}</div>
      ${field("Ответственный", "responsible", dep?.responsible || "")}
      ${field("Телефон", "phone", dep?.phone || "")}
      ${field("Посетителей/день", "visitorsPerDay", dep?.visitorsPerDay || 100, "number", 'min="0"')}
      ${field("Сотрудников", "staff", dep?.staff || 4, "number", 'min="1"')}
      ${selectField("Тип двери", "doorType", options([{ value: "тамбур", label: "Тамбур" }, { value: "обычная", label: "Обычная" }, { value: "открытая", label: "Открытая" }], dep?.doorType || "обычная"))}
      ${field("Доля LED, 0–1", "ledShare", dep?.ledShare ?? .5, "number", 'min="0" max="1" step="0.05"')}
      ${field("Уставка отопления, °C", "heatSetpoint", dep?.heatSetpoint ?? 22, "number", 'min="18" max="26" step="0.5"')}
      ${field("Уставка кондиционера, °C", "acSetpoint", dep?.acSetpoint ?? 24, "number", 'min="20" max="28" step="0.5"')}
      ${field("Уборок в неделю", "cleaningsPerWeek", dep?.cleaningsPerWeek ?? 4, "number", 'min="0"')}
      ${selectField("Статус", "status", options([{ value: "Активно", label: "Активно" }, { value: "На ремонте", label: "На ремонте" }], dep?.status || "Активно"))}
      <div class="full"><label class="checkbox-row"><input type="checkbox" name="hasAc" ${dep?.hasAc ? "checked" : ""}> Есть кондиционер</label>
      <label class="checkbox-row"><input type="checkbox" name="hasGas" ${dep?.hasGas ? "checked" : ""}> Есть газовый котёл</label></div>
      ${f.filter((cf) => ["department", "equipment", "objectType"].includes(cf.target)).map((cf) => {
        const v = dep?.custom?.[cf.id];
        const label = `${cf.name} · ${fieldTargetName(cf.target)}`;
        if (cf.type === "bool") return `<label class="checkbox-row"><input type="checkbox" name="cf_${cf.id}" ${v ? "checked" : ""}> ${esc(label)}</label>`;
        return field(label, `cf_${cf.id}`, v ?? "", cf.type === "number" ? "number" : cf.type === "date" ? "date" : "text");
      }).join("")}
    </form>`;
    foot = `<button class="btn" data-action="close-modal">Отмена</button><button class="btn btn--primary" data-action="save-dep" data-id="${dep?.id || ""}">${icon("check")} Сохранить</button>`;
  } else if (m.type === "reading") {
    small = true;
    title = "Показание счётчика";
    const meters = s.meters.filter((x) => x.departmentId === (m.depId || s.departments[0]?.id));
    const selected = meters.find((x) => x.id === m.meterId) || meters[0];
    const months = uniqueSorted([...allMonths(s), nextMonthKey(allMonths(s))]);
    body = `<form id="modal-form">
      ${selectField("Счётчик", "meterId", options(meters.map((x) => ({ value: x.id, label: `${RESOURCE_META[x.resource].name} · ${x.name}` })), selected?.id))}
      ${selectField("Месяц", "month", options(months.slice().reverse().map((x) => ({ value: x, label: monthLabel(x) })), m.month || months.at(-1)))}
      ${field("Показание счётчика", "value", m.value ?? "", "number", 'step="0.01" required')}
      <div class="row mt12"><label class="btn btn--sm">${icon("upload", 14)} Снять фото счётчика<input type="file" accept="image/*" capture="environment" class="hidden" data-action="ocr-input"></label><span class="text-sm text-muted" id="ocr-hint">Можно сфотографировать квитанцию — число подставится, но его нужно подтвердить.</span></div>
      <div class="hint">Значение должно быть не меньше предыдущего показания. Расход = разница соседних показаний.</div>
    </form>`;
    foot = `<button class="btn" data-action="close-modal">Отмена</button><button class="btn btn--primary" data-action="save-reading">${icon("check")} Сохранить</button>`;
  } else if (m.type === "task") {
    small = false;
    const t = m.id ? s.tasks.find((x) => x.id === m.id) : null;
    title = t ? "Редактировать работу" : "Новая работа";
    body = `<form id="modal-form" class="form-grid">
      ${field("Название", "title", t?.title || "", "text", "required")}
      ${selectField("Отделение", "departmentId", deptOptions(t?.departmentId || s.departments[0]?.id))}
      ${selectField("Тип работы", "type", options(s.dictionaries.works.map((w) => ({ value: w, label: w })), t?.type || s.dictionaries.works[0]))}
      ${field("Срок (дата)", "dueDate", t?.dueDate || localISODate(), "date")}
      ${field("Исполнитель", "assignee", t?.assignee || "")}
      ${selectField("Приоритет", "priority", options([{ value: "Высокий", label: "Высокий" }, { value: "Средний", label: "Средний" }, { value: "Обычный", label: "Обычный" }], t?.priority || "Средний"))}
      <div class="full">${field("Заметка", "note", t?.note || "")}</div>
      ${(s.dictionaries.customFields || []).filter((f) => f.target === "task").map((cf) => {
        const v = t?.custom?.[cf.id];
        if (cf.type === "bool") return `<label class="checkbox-row"><input type="checkbox" name="cf_${cf.id}" ${v ? "checked" : ""}> ${esc(cf.name)}</label>`;
        return field(cf.name, `cf_${cf.id}`, v ?? "", cf.type === "number" ? "number" : cf.type === "date" ? "date" : "text");
      }).join("")}
    </form>`;
    foot = `<button class="btn" data-action="close-modal">Отмена</button><button class="btn btn--primary" data-action="save-task" data-id="${t?.id || ""}">${icon("check")} Сохранить</button>`;
  } else if (m.type === "import") {
    small = false;
    title = "Импорт данных";
    body = `<div class="text-sm text-muted">Вставьте JSON ранее выгруженного состояния сервиса (версия 1). Текущие данные будут заменены.</div>
      <textarea id="import-json" class="textarea mt12" style="min-height:260px" placeholder='{"version":1,...}'>${esc(ui.importText || "")}</textarea>`;
    foot = `<button class="btn" data-action="close-modal">Отмена</button><button class="btn btn--primary" data-action="apply-import">${icon("upload")} Заменить данные</button>`;
  } else if (m.type === "confirm") {
    small = true;
    title = m.title || "Подтверждение";
    body = `<div class="text-sm">${esc(m.text || "")}</div>`;
    foot = `<button class="btn" data-action="close-modal">Отмена</button><button class="btn btn--danger" data-action="confirm-yes">${icon("trash")} Подтвердить</button>`;
  }

  root.innerHTML = `<div class="overlay" data-action="close-modal"><div class="modal ${small ? "modal--sm" : ""}">
    <div class="modal__head"><h2>${esc(title)}</h2><button class="icon-btn" data-action="close-modal">${icon("close")}</button></div>
    <div class="modal__body">${body}</div><div class="modal__foot">${foot}</div>
  </div></div>`;
  const first = root.querySelector("input:not([type=hidden]), select, textarea");
  if (first && !small) setTimeout(() => first.focus(), 30);
}

function uniqueSorted(arr) { return Array.from(new Set(arr)).sort(); }

/* ------------------------------ actions ------------------------------- */

function openModal(type, payload = {}) {
  ui.modal = { type, ...payload };
  renderModal();
}

function closeModal() { ui.modal = null; ui.confirmCallback = null; renderModal(); }

function openDrawer(id, tab = "overview") {
  ui.drawerId = id;
  ui.drawerTab = tab;
  renderDrawer();
}

function closeDrawer() { ui.drawerId = null; renderDrawer(); }

function confirmAction(text, callback, title = "Подтверждение") {
  ui.confirmCallback = callback;
  openModal("confirm", { text, title });
}

async function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const scale = Math.min(1, 420 / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", .78));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(file, "utf-8");
  });
}

async function saveDepartment() {
  const form = $("#modal-form");
  const fd = new FormData(form);
  const get = (k) => String(fd.get(k) ?? "");
  const num = (k, fallback = 0) => Number(get(k)) || fallback;
  const id = ui.modal?.id;
  const s = state();
  const custom = {};
  (s.dictionaries.customFields || []).filter((f) => ["department", "equipment", "objectType"].includes(f.target)).forEach((f) => {
    custom[f.id] = f.type === "bool" ? fd.has(`cf_${f.id}`) : get(`cf_${f.id}`);
  });
  const data = {
    name: get("name") || "Новое отделение",
    regionId: get("regionId"),
    type: get("type"),
    address: get("address"),
    area: num("area", 100),
    floors: num("floors", 1),
    schedule: get("schedule"),
    responsible: get("responsible"),
    phone: get("phone"),
    visitorsPerDay: num("visitorsPerDay", 100),
    staff: num("staff", 4),
    doorType: get("doorType"),
    ledShare: clamp(num("ledShare", .5), 0, 1),
    heatSetpoint: num("heatSetpoint", 22),
    acSetpoint: num("acSetpoint", 24),
    cleaningsPerWeek: num("cleaningsPerWeek", 4),
    status: get("status"),
    hasAc: fd.has("hasAc"),
    hasGas: fd.has("hasGas"),
    custom,
  };
  if (!data.name.trim()) { toast("Укажите название отделения", "err"); return; }
  if (id && !canManageDepartments()) delete data.regionId;
  if (!canManageDepartments() && !id) { toast("Ваша роль не может создавать отделения", "err"); return; }
  const result = await mutate(
    id ? "PATCH" : "POST", id ? `/departments/${id}` : "/departments", data, "Отделение сохранено",
  );
  if (result) closeModal();
}

async function saveReading() {
  const fd = new FormData($("#modal-form"));
  const meterId = String(fd.get("meterId"));
  const month = String(fd.get("month"));
  const value = Number(fd.get("value"));
  const takenAt = String(fd.get("takenAt") || "");
  const reset = fd.has("reset");
  const s = state();
  const meter = s.meters.find((m) => m.id === meterId);
  if (!meter) { toast("Счётчик не найден", "err"); return; }
  if (!Number.isFinite(value) || value < 0) { toast("Введите корректное показание", "err"); return; }
  const existing = meter.readings.find((r) => r.month === month);
  const result = await mutate("POST", "/readings", {
    meterId, month, value, takenAt: takenAt || null, reset,
    overwrite: !!existing,
  }, "Показание сохранено, перерасчёт выполнен");
  if (result) closeModal();
}

async function saveTask() {
  const fd = new FormData($("#modal-form"));
  const get = (k) => String(fd.get(k) ?? "");
  const id = ui.modal?.id;
  const custom = {};
  (state().dictionaries.customFields || []).filter((f) => f.target === "task").forEach((f) => {
    custom[f.id] = f.type === "bool" ? fd.has(`cf_${f.id}`) : get(`cf_${f.id}`);
  });
  const data = {
    title: get("title") || "Новая работа",
    type: get("type"),
    dueDate: get("dueDate"),
    assignee: get("assignee"),
    priority: get("priority"),
    note: get("note"),
    custom,
  };
  if (!id) data.departmentId = get("departmentId");
  const result = await mutate(
    id ? "PATCH" : "POST", id ? `/tasks/${id}` : "/tasks", data, "Работа сохранена",
  );
  if (result) closeModal();
}

async function addDictItem() {
  const form = $("#dict-add-form");
  if (!form) return;
  const fd = new FormData(form);
  const get = (k) => String(fd.get(k) ?? "");
  const kind = ui.dictTab;
  let item;
  if (kind === "tariffs") {
    item = { resource: get("resource"), regionId: get("regionId"), value: Number(get("value")) || 0 };
  } else if (kind === "customFields") {
    item = {
      id: get("id") || uid("cf"), name: get("name") || "Новое поле",
      type: get("type"), target: get("target") || "department", affects: get("affects") || "",
    };
  } else {
    item = get("name") || "Новый элемент";
  }
  await mutate("POST", `/dictionaries/${kind}`, item, "Элемент справочника добавлен");
}

async function importCSV() {
  const text = $("#csv-import")?.value || ui.importText || "";
  const rows = text.split(/\r?\n/).filter((l) => l.trim());
  let count = 0;
  const errors = [];
  for (const [i, line] of rows.entries()) {
    const [meterId, month, raw] = line.split(";").map((x) => x.trim());
    const value = Number(raw);
    if (!meterId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isFinite(value)) { errors.push(i + 1); continue; }
    const result = await request("POST", "/readings", { meterId, month, value, overwrite: true });
    if (result.status < 400) count += 1;
    else errors.push(`${i + 1}: ${result.data?.error || "ошибка"}`);
  }
  await refreshState();
  toast(errors.length ? `Импортировано ${count}, ошибочных строк: ${errors.join(", ")}` : `Импортировано ${count} показаний`, errors.length ? "warn" : "ok");
}

/* ------------------------------ events -------------------------------- */

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  // Клики внутри модального окна / шторки не должны «проваливаться»
  // на overlay с data-action, если у самого элемента нет действия.
  const container = e.target.closest(".modal, .drawer");
  if (container && !container.contains(el)) return;
  const action = el.dataset.action;
  const s = state();

  if (action === "toggle-nav") { document.body.classList.toggle("nav-open"); return; }
  if (action === "tab") {
    const tab = el.dataset.tab;
    if (!allowed(tab)) { toast("Недостаточно прав для раздела", "warn"); return; }
    updateState((st) => { st.settings.tab = tab; });
    document.body.classList.remove("nav-open");
    window.scrollTo({ top: 0 });
    return;
  }
  if (action === "toggle-theme") {
    updateState((st) => { st.settings.theme = st.settings.theme === "dark" ? "light" : "dark"; });
    return;
  }
  if (action === "toggle-normalize") {
    updateState((st) => { st.settings.normalize = !st.settings.normalize; });
    return;
  }
  if (action === "chart-mode") {
    updateState((st) => { st.settings.chartMode = el.dataset.mode; });
    return;
  }
  if (action === "open-dep") { openDrawer(el.dataset.id); return; }
  if (action === "close-drawer") { closeDrawer(); return; }
  if (action === "drawer-tab") { ui.drawerTab = el.dataset.tab; renderDrawer(); return; }
  if (action === "close-modal") { closeModal(); return; }
  if (action === "new-dep") { openModal("department"); return; }
  if (action === "edit-dep") { openModal("department", { id: el.dataset.id }); return; }
  if (action === "save-dep") { await saveDepartment(); return; }
  if (action === "delete-dep") {
    if (!canManageDepartments()) { toast("Недостаточно прав для удаления отделения", "warn"); return; }
    const dep = findDepartment(el.dataset.id);
    confirmAction(`Удалить «${dep?.name}» и все связанные показания и работы?`, async () => {
      const result = await mutate("DELETE", `/departments/${dep.id}`, null, "Отделение удалено");
      if (result) closeDrawer();
    }, "Удаление отделения");
    return;
  }
  if (action === "new-reading") { openModal("reading"); return; }
  if (action === "new-reading-photo") {
    openModal("reading", { photoFirst: true });
    setTimeout(() => document.querySelector('#modal-form [data-action="ocr-input"]')?.click(), 60);
    return;
  }
  if (action === "edit-reading") { openModal("reading", { meterId: el.dataset.meter, month: el.dataset.month }); return; }
  if (action === "save-reading") { await saveReading(); return; }
  if (action === "new-task") { openModal("task"); return; }
  if (action === "edit-task") { openModal("task", { id: el.dataset.id }); return; }
  if (action === "save-task") { await saveTask(); return; }
  if (action === "day-click") { openModal("task", { dueDate: el.dataset.date }); setTimeout(() => { const d = document.querySelector('#modal-form [name="dueDate"]'); if (d) d.value = el.dataset.date; }, 40); return; }
  if (action === "toggle-task") {
    if (!canEdit()) { toast("Недостаточно прав", "warn"); return; }
    const task = s.tasks.find((t) => t.id === el.dataset.id);
    if (task) await mutate("PATCH", `/tasks/${task.id}`, { done: !task.done }, "Статус работы обновлён");
    return;
  }
  if (action === "journal-filter") { ui.journalFilter = el.dataset.filter; renderView(); return; }
  if (action === "analytics-period") { ui.analyticsMonths = Number(el.dataset.n); renderView(); return; }
  if (action === "dict-tab") { ui.dictTab = el.dataset.tab; renderView(); return; }
  if (action === "add-dict") { await addDictItem(); return; }
  if (action === "delete-dict") {
    const kind = ui.dictTab;
    const item = s.dictionaries[kind]?.[Number(el.dataset.index)];
    const id = typeof item === "string" ? item : item?.id;
    if (id == null) return;
    const result = await mutate("DELETE", `/dictionaries/${kind}/${encodeURIComponent(id)}`, null, "Элемент справочника удалён или отправлен в архив");
    if (!result?.archived) return;
    return;
  }
  if (action === "adopt") {
    updateState((st) => {
      st.recommendations ||= [];
      st.recommendations = st.recommendations.includes(el.dataset.id)
        ? st.recommendations.filter((x) => x !== el.dataset.id)
        : [...st.recommendations, el.dataset.id];
    }, "Статус внедрения рекомендации обновлён");
    return;
  }
  if (action === "reset-scenario") {
    updateState((st) => { st.scenario = { heatSetpoint: 0, acSetpoint: 0, ledDelta: 0, doorDelta: 0, visitorsDelta: 0 }; });
    toast("Сценарий сброшен");
    return;
  }
  if (action === "export-csv") {
    const rows = exportRows(s);
    downloadFile("postenergy-readings.csv", "\uFEFF" + toCSV(rows), "text/csv;charset=utf-8");
    toast("CSV выгружен");
    return;
  }
  if (action === "export-passport") {
    const dep = findDepartment(el.dataset.id);
    if (!dep) return;
    const rows = energyPassportRows(s, dep);
    downloadFile(`energy-passport-${dep.id}.csv`, "\uFEFF" + toCSV(rows), "text/csv;charset=utf-8");
    toast("Заготовка энергопаспорта выгружена");
    return;
  }
  if (action === "export-json") {
    downloadFile("postenergy-state.json", JSON.stringify(snapshot(), null, 2), "application/json");
    toast("JSON выгружен");
    return;
  }
  if (action === "download-openapi") {
    downloadFile("openapi.json", JSON.stringify(openapiSpec, null, 2), "application/json");
    toast("OpenAPI-спецификация скачана");
    return;
  }
  if (action === "import-open") { ui.importText = ""; openModal("import"); return; }
  if (action === "apply-import") {
    try {
      const parsed = JSON.parse($("#import-json").value);
      if (parsed.version !== 2 || !Array.isArray(parsed.departments)) throw new Error("Неверный формат");
      const result = await request("POST", "/import", { state: parsed });
      if (result.status >= 400) { toast(result.data?.error || "Ошибка импорта", "err"); return; }
      await refreshState();
      closeModal();
      toast("Данные импортированы");
    } catch (err) { toast(`Ошибка импорта: ${err.message}`, "err"); }
    return;
  }
  if (action === "reset-confirm") {
    confirmAction("Сбросить все изменения и вернуть синтетические данные по умолчанию?", async () => {
      const result = await request("POST", "/import", { state: createSeedState() });
      if (result.status >= 400) { toast(result.data?.error || "Не удалось сбросить данные", "err"); return; }
      await refreshState();
      closeModal();
      toast("Демо-данные восстановлены", "warn");
    }, "Сброс демо-данных");
    return;
  }
  if (action === "confirm-yes") {
    const cb = ui.confirmCallback;
    ui.confirmCallback = null;
    closeModal();
    if (cb) cb();
    return;
  }
  if (action === "pick-csv") { $("#csv-file")?.click(); return; }
  if (action === "import-csv") { importCSV(); return; }
  if (action === "api-try") {
    const path = el.dataset.path.replace(/\{[^}]+\}/g, "o1").replace("format=csv|json", "format=json");
    const result = await request(el.dataset.method, path);
    ui.apiResult = result;
    renderView();
    return;
  }
  if (action === "chat-toggle") { ui.chatOpen = !ui.chatOpen; renderChat(); return; }
  if (action === "chat-close") { ui.chatOpen = false; renderChat(); return; }
  if (action === "chat-suggest") { sendChat(el.dataset.q); return; }
  if (action === "chat-send") {
    const input = $("#chat-input");
    if (input?.value.trim()) sendChat(input.value.trim());
    return;
  }
});

document.addEventListener("change", async (e) => {
  const el = e.target;
  const action = el.dataset.action;
  if (!action) return;
  if (action === "role") {
    const roleUser = { admin: "u_admin", regional: "u_regional", facility: "u_facility", manager: "u_manager", employee: "u_employee" }[el.value];
    const result = await switchRole(roleUser || state().settings.userId);
    if (result?.status === 200) {
      toast(`Роль: ${ROLES.find((r) => r.id === el.value)?.name} · права проверены сервером`);
    } else {
      toast("Не удалось сменить роль, сохранён текущий доступ", "err");
    }
    renderAll();
    return;
  }
  if (action === "month") { updateState((st) => { st.settings.month = el.value; }); return; }
  if (action === "filter-region") { ui.region = el.value; renderView(); return; }
  if (action === "filter-type") { ui.type = el.value; renderView(); return; }
  if (action === "filter-status") { ui.status = el.value; renderView(); return; }
  if (action === "resource-dep") { ui.resourceDep = el.value; renderView(); return; }
  if (action === "resource-type") { ui.resourceType = el.value; renderView(); return; }
  if (action === "journal-month") { ui.journalMonth = el.value; renderView(); return; }
  if (action === "analytics-dep") { updateState((st) => { st.settings.departmentId = el.value; }); return; }
  if (action === "scenario") {
    updateState((st) => { st.scenario[el.dataset.key] = Number(el.value); });
    return;
  }
  if (action === "photo-input") {
    const file = el.files?.[0];
    if (!file) return;
    try {
      const data = await resizeImage(file);
      const result = await mutate("PATCH", `/departments/${el.dataset.id}`, { photo: data }, "Фото сохранено и сжато до 420 px");
      if (!result) toast("Фото не сохранено: проверьте права и размер файла", "err");
    } catch { toast("Не удалось прочитать изображение", "err"); }
    return;
  }
  if (action === "ocr-input") {
    const file = el.files?.[0];
    if (!file) return;
    const hint = $("#ocr-hint");
    try {
      const data = await resizeImage(file);
      const result = await request("POST", "/ocr", { image: data });
      if (result.status === 200 && result.data?.recognized && Number.isFinite(Number(result.data.value))) {
        const input = $("#modal-form [name='value']");
        if (input) { input.value = result.data.value; input.focus(); }
        if (hint) hint.textContent = `Распознано ${result.data.value}. Проверьте число и нажмите «Сохранить» — без подтверждения показание не сохраняется.`;
        toast("Число распознано, требуется подтверждение", "warn");
      } else if (hint) {
        hint.textContent = result.data?.message || "Не удалось распознать число — введите показание вручную.";
      }
    } catch {
      if (hint) hint.textContent = "Не удалось прочитать фото — введите показание вручную.";
    }
    return;
  }
  if (action === "csv-file") {
    const file = el.files?.[0];
    if (!file) return;
    ui.importText = await readFileText(file);
    const area = $("#csv-import");
    if (area) area.value = ui.importText;
    toast(`Файл ${file.name} загружен`);
  }
});

const onSearch = debounce((value) => {
  ui.search = value;
  renderView();
  const input = $("#dep-search") || $("#global-search");
  if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
}, 220);

document.addEventListener("input", (e) => {
  if (e.target.id === "dep-search" || e.target.id === "global-search") onSearch(e.target.value);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (ui.modal) closeModal();
    else if (ui.drawerId) closeDrawer();
    else if (ui.chatOpen) { ui.chatOpen = false; renderChat(); }
  }
  if (e.key === "Enter" && e.target.id === "global-search") {
    ui.search = e.target.value;
    updateState((st) => { st.settings.tab = "departments"; });
  }
  if (e.key === "Enter" && e.target.id === "chat-input") {
    sendChat(e.target.value.trim());
  }
});

/* ------------------------------- chat --------------------------------- */

async function sendChat(text) {
  if (!text) return;
  ui.chat.push({ role: "user", text });
  ui.chatOpen = true;
  renderChat();
  const result = await request("POST", "/assistant", { question: text });
  const answer = result.data?.answer || assistantAnswer(state(), text);
  const source = result.data?.source === "llm" ? " · GigaChat/совместимый провайдер" : " · локальные вычисления сервиса";
  ui.chat.push({ role: "bot", text: answer + source });
  renderChat();
  const body = $("#chat-body");
  if (body) body.scrollTop = body.scrollHeight;
}

function renderChat() {
  const root = $("#chat-root");
  if (!ui.chatOpen) {
    root.innerHTML = `<button class="chat-fab" data-action="chat-toggle" title="Помощник">${icon("robot", 22)}</button>`;
    return;
  }
  root.innerHTML = `<div class="chat-panel">
    <div class="chat-panel__head"><div class="row"><span class="kpi__icon">${icon("robot")}</span><b>Помощник по энергоэффективности</b></div>
      <button class="icon-btn" data-action="chat-close">${icon("close")}</button></div>
    <div class="chat-panel__body" id="chat-body">${ui.chat.map((m) => `<div class="msg msg--${m.role}">${esc(m.text)}</div>`).join("")}</div>
    <div class="chat-suggest">${["Почему зимой дороже?", "Влияние посетителей", "Где аномалии?", "Прогноз"].map((q) => `<button data-action="chat-suggest" data-q="${esc(q)}">${esc(q)}</button>`).join("")}</div>
    <div class="chat-panel__foot"><input class="input" id="chat-input" placeholder="Спросите про энергоэффективность…"><button class="btn btn--primary btn--icon" data-action="chat-send">${icon("chevron")}</button></div>
  </div>`;
}

/* ------------------------------- init --------------------------------- */

function renderAll() {
  applyTheme();
  renderSidebar();
  renderTopbar();
  renderView();
  renderFooter();
  renderDrawer();
  renderModal();
  renderChat();
}

subscribe(() => renderAll());
renderAll();
initRemote().then((status) => {
  if (status.error) toast(status.error, "warn");
  renderAll();
});
