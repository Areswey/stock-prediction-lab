import { renderBaziPanel, renderTimelineSection, renderAnalysisConclusions, colorChar, colorText, TIME_PANEL_LABELS, PRECISION_ORDER } from "./bazi-panel.js";
import {
  applyChinaTrueSolarTime,
  annotatePillar,
  buildChart,
  buildTransitFromCurrent,
  getDayStemBranch,
  getHourStemBranch,
  getLuckPeriods,
  BIRTH_TIME_ZONES,
  fromInstant,
  instantOf,
  resolveBirthClock,
  wallDate,
  getMonthStemBranch,
  getYearStemBranch,
  parseLocalDateTime,
  solarTermDate
} from "./calendar.js?v=20260627-2";
import { buildAnalysis } from "./analysis.js?v=20260627-2";
import { loadPublicCases, savePublicCases } from "./caseStore.js?v=20260627-2";
import { matchPublicCases, parsePublicCases, publicCaseStats } from "./publicCases.js?v=20260627-2";

const CITY_LONGITUDE = {
  北京: 116.4074,
  上海: 121.4737,
  广州: 113.2644,
  深圳: 114.0579,
  成都: 104.0665,
  杭州: 120.1551,
  香港: 114.1694,
  台北: 121.5654
};

const HOUR_OPTIONS = [
  ["子", 23], ["丑", 1], ["寅", 3], ["卯", 5], ["辰", 7], ["巳", 9],
  ["午", 11], ["未", 13], ["申", 15], ["酉", 17], ["戌", 19], ["亥", 21]
];
const MONTH_TERMS = ["立春", "惊蛰", "清明", "立夏", "芒种", "小暑", "立秋", "白露", "寒露", "立冬", "大雪", "小寒"];
const TIMELINE_BUILDERS = [buildLuckTimeline, buildYearTimeline, buildMonthTimeline, buildDayTimeline, buildHourTimeline];

const form = document.querySelector("#bazi-form");
const panel = document.querySelector("#bazi-panel");
const timelineBox = document.querySelector("#transit-timeline");
const transitInfoBox = document.querySelector("#transit-info");
const analysisBox = document.querySelector("#analysis");
const targetNameInput = document.querySelector("#target-name");
const saveTargetButton = document.querySelector("#save-target");
const savedTargetsBox = document.querySelector("#saved-targets");
const publicCasesInput = document.querySelector("#public-cases-input");
const importPublicCasesButton = document.querySelector("#import-public-cases");
const publicCasesBox = document.querySelector("#public-cases");
const formErrorBox = document.querySelector("#form-error");
form.elements.birthTimeZone.innerHTML = BIRTH_TIME_ZONES.map((item) => `<option value="${item.id}">${item.label}</option>`).join("");
const analysisTimeForm = document.querySelector("#analysis-time-form");
analysisTimeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const date = parseLocalDateTime(analysisTimeForm.elements.targetDate.value, analysisTimeForm.elements.targetTime.value);
    const point = fromInstant(date.getTime() - state.input.birth.standardOffset * 60000, state.input.birth.standardOffset);
    if (instantOf(point) < instantOf(state.input.birth)) throw new Error("查看时刻不能早于出生时刻。");
    if (instantOf(point) >= instantOf(state.luckList.at(-1).endDate)) throw new Error("当前时间轴展示十步大运，请选择这十步以内的时刻。");
    clearFormError();
    state.notice = "";
    state.current = { ...state.current, year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), precision: "hour" };
    render();
  } catch (error) { showFormError(error.message); }
});

let state = null;
let publicCaseMessage = "";
let analysisWorker = null, pendingAnalysis = null, analysisRequest = 0, lastAnalysis = null;
const analysisStatus = document.createElement("p");
analysisStatus.setAttribute("role", "status");
formErrorBox.after(analysisStatus);

function analyzeInWorker(record, current) {
  if (pendingAnalysis) {
    analysisWorker.terminate(); analysisWorker = null;
    pendingAnalysis.reject(Object.assign(new Error("已选择其他时刻。"), { name: "AbortError" })); pendingAnalysis = null;
  }
  const key = JSON.stringify({ record, current });
  if (lastAnalysis?.key === key) return Promise.resolve(lastAnalysis.report);
  if (!analysisWorker) analysisWorker = new Worker(new URL("./analysis-worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    pendingAnalysis = { reject };
    analysisWorker.onmessage = ({ data }) => {
      pendingAnalysis = null;
      if (data.error) reject(new Error(data.error));
      else { lastAnalysis = { key, report: data.report }; resolve(data.report); }
    };
    analysisWorker.onerror = event => {
      pendingAnalysis = null; analysisWorker.terminate(); analysisWorker = null;
      reject(new Error(event.message || "分析计算未完成，请重新选择。"));
    };
    analysisWorker.postMessage({ record, current });
  });
}

window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  ++analysisRequest; analysisWorker?.terminate(); analysisWorker = null;
  pendingAnalysis?.reject(Object.assign(new Error("页面已关闭。"), { name: "AbortError" })); pendingAnalysis = null;
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    clearFormError();
    resetState();
    render();
  } catch (error) {
    showFormError(error.message);
  }
});

timelineBox.addEventListener("click", (event) => {
  const item = event.target.closest("[data-type]");
  if (!item) return;
  applyTimelineSelection(item.dataset);
  render();
});

saveTargetButton.addEventListener("click", () => {
  saveCurrentTarget();
  renderSavedTargets();
});

savedTargetsBox.addEventListener("click", (event) => {
  const button = event.target.closest("[data-load-target]");
  if (!button) return;
  loadSavedTarget(button.dataset.loadTarget);
});

importPublicCasesButton.addEventListener("click", async () => {
  try {
    await importPublicCases();
    await render();
  } catch (error) {
    publicCaseMessage = `导入失败：${error.message}`;
    renderPublicCasesMessage();
  }
});

try {
  resetState();
  render();
} catch (error) {
  showFormError(error.message);
}

function resetState() {
  const input = readInput();
  const natal = buildChart(input.birth);
  const luckList = getLuckPeriods(input.birth, input.gender, natal.pillars.year, natal.pillars.month);
  const now = fromInstant(Date.now(), input.birth.standardOffset);
  const birthStandard = input.birth.standardClock || input.birth;
  let reference = instantOf(now) < instantOf(birthStandard) ? birthStandard : now;
  let currentLuck = luckList.find((item) => instantOf(reference) >= instantOf(item.startDate) && instantOf(reference) < instantOf(item.endDate));
  let notice = "";
  if (!currentLuck) {
    const last = luckList[luckList.length - 1];
    if (instantOf(reference) >= instantOf(last.endDate)) {
      reference = fromInstant(instantOf(last.endDate) - 60000, input.birth.standardOffset);
      currentLuck = last;
      notice = "当前日期超出已展示的十步大运，已停在最后一步；请用“查看此时刻”选择十步以内时间。";
    } else {
      currentLuck = luckList[0];
      reference = currentLuck.startDate;
    }
  }
  state = {
    input,
    natal,
    luckList,
    notice,
    current: {
      luckNumber: currentLuck.luckNumber,
      year: reference.getFullYear(),
      month: reference.getMonth() + 1,
      day: reference.getDate(),
      hour: reference.getHours(),
      minute: reference.getMinutes(),
      precision: "hour"
    }
  };
}

function readInput() {
  const data = new FormData(form);
  const birth = applyTrueSolar(
    resolveBirthClock(data.get("birthDate"), data.get("birthTime"), data.get("birthTimeZone"), data.get("birthTimeBasis")),
    data.get("birthPlace"),
    data.get("birthLongitude"),
    data.get("trueSolar") === "on"
  );
  return {
    birth,
    gender: data.get("gender"),
    place: data.get("birthPlace") || "未填写",
    longitude: String(data.get("birthLongitude") || ""),
    trueSolar: data.get("trueSolar") === "on",
    timeZone: data.get("birthTimeZone"),
    timeBasis: data.get("birthTimeBasis")
  };
}

async function render() {
  const request = ++analysisRequest;
  analysisStatus.textContent = "正在分析……";
  analysisBox.setAttribute("aria-busy", "true");
  try {
    const transit = buildTransitFromCurrent(state.input.birth, state.input.gender, state.current);
    state.current.luckNumber = transit.luck?.luckNumber || 0;
    state.transit = transit;
    analysisTimeForm.elements.targetDate.value = transit.referenceDate.toISOString().slice(0, 10);
    analysisTimeForm.elements.targetTime.value = transit.referenceDate.toISOString().slice(11, 16);
    const record = { date: form.elements.birthDate.value, time: form.elements.birthTime.value,
      timeZone: state.input.timeZone, timeBasis: state.input.timeBasis, gender: state.input.gender,
      trueSolar: state.input.trueSolar, longitude: state.input.longitude.trim() ? Number(state.input.longitude) : CITY_LONGITUDE[state.input.place] };
    const [publicCases, report] = await Promise.all([loadPublicCases(), analyzeInWorker(record, { ...state.current })]);
    if (request !== analysisRequest) return;
    renderPanel(report);
    renderTimelines(report);
    renderTransitInfo(report);
    renderAnalysis(report);
    renderSavedTargets();
    renderPublicCases(report, publicCases);
    if (state.notice) showFormError(state.notice); else clearFormError();
  } catch (error) { if (request === analysisRequest && error.name !== "AbortError") showFormError(error.message); }
  finally { if (request === analysisRequest) { analysisStatus.textContent = ""; analysisBox.removeAttribute("aria-busy"); } }
}

function renderPanel(report) {
  panel.innerHTML = renderBaziPanel(report.panel, { gender: state.input.gender, birthRecorded: state.input.birth.birthClock.recorded });
}

function renderTimelines(report) {
  const dayMaster = report.summary.dayMaster;
  timelineBox.innerHTML = PRECISION_ORDER
    .map((type, index) => timelineSection(TIME_PANEL_LABELS[index], TIMELINE_BUILDERS[index](dayMaster), type))
    .join("");
}

function timelineSection(title, items, type) {
  return renderTimelineSection(title, items, type, PRECISION_ORDER.indexOf(type) <= PRECISION_ORDER.indexOf(state.current.precision));
}

function buildLuckTimeline(dayMaster) {
  return state.luckList.map((item) => {
    const pillar = item.isChildhood ? null : annotatePillar(item, dayMaster);
    return {
      top: item.startYear,
      sub: "",
      pillar,
      branchGod: pillar?.hidden[0].tenGod,
      active: item.luckNumber === state.current.luckNumber,
      data: `data-type="luck" data-luck-number="${item.luckNumber}" data-year="${item.startYear}"`
    };
  });
}

function buildYearTimeline(dayMaster) {
  const luck = state.luckList.find((item) => item.luckNumber === state.current.luckNumber) || state.luckList[0];
  const birthYear = (state.input.birth.standardClock || state.input.birth).getFullYear();
  return range(luck.startYear, luck.endYear).map((year) => {
    const transit = buildTransitFromCurrent(state.input.birth, state.input.gender, { luckNumber: luck.luckNumber, year, month: 1, day: 1, hour: 0, precision: "year" });
    const pillar = annotatePillar(transit.year, dayMaster);
    return {
      top: year,
      sub: `${year - birthYear}岁`,
      pillar,
      branchGod: pillar.hidden[0].tenGod,
      active: year === state.transit.referenceDate.getFullYear() && pillar.ganZhi === state.transit.year.ganZhi,
      data: `data-type="year" data-year="${year}"`
    };
  });
}

function buildMonthTimeline(dayMaster) {
  const reference = state.transit.referenceDate;
  const selectedTime = instantOf(reference);
  const baseYear = reference.getFullYear() - (selectedTime < instantOf(solarTermDate(reference.getFullYear(), 2)) ? 1 : 0);
  return range(1, 12).map((month) => {
    const calendarMonth = month === 12 ? 1 : month + 1;
    const year = baseYear + (month === 12 ? 1 : 0);
    const start = instantOf(solarTermDate(year, (calendarMonth - 1) * 2));
    const end = instantOf(solarTermDate(year + (calendarMonth === 12 ? 1 : 0), calendarMonth === 12 ? 0 : calendarMonth * 2));
    const boundary = fromInstant(start, state.input.birth.standardOffset);
    const date = fromInstant(start + 60000, state.input.birth.standardOffset);
    const yearPillar = getYearStemBranch(date);
    const pillar = annotatePillar(getMonthStemBranch(date, yearPillar.stem), dayMaster);
    return {
      top: MONTH_TERMS[month - 1],
      sub: `${boundary.getMonth() + 1}.${boundary.getDate()}`,
      pillar,
      branchGod: pillar.hidden[0].tenGod,
      active: selectedTime >= start && selectedTime < end,
      data: `data-type="month" data-year="${year}" data-month="${calendarMonth}"`
    };
  });
}

function buildDayTimeline(dayMaster) {
  const reference = state.transit.referenceDate;
  const year = reference.getFullYear(), month = reference.getMonth() + 1;
  const count = wallDate(year, month + 1, 0).getDate();
  return range(1, count).map((day) => {
    const date = wallDate(year, month, day, 12);
    const pillar = annotatePillar(getDayStemBranch(date), dayMaster);
    return {
      top: `${date.getMonth() + 1}.${date.getDate()}`,
      sub: "",
      pillar,
      branchGod: pillar.hidden[0].tenGod,
      active: date.getFullYear() === reference.getFullYear() && date.getMonth() === reference.getMonth() && date.getDate() === reference.getDate(),
      data: `data-type="day" data-year="${date.getFullYear()}" data-month="${date.getMonth() + 1}" data-day="${date.getDate()}"`
    };
  });
}

function buildHourTimeline(dayMaster) {
  const reference = state.transit.referenceDate;
  return HOUR_OPTIONS.map(([branchName, hour]) => {
    const date = wallDate(reference.getFullYear(), reference.getMonth() + 1, reference.getDate(), hour);
    const pillar = annotatePillar(getHourStemBranch(date, getDayStemBranch(date).stem), dayMaster);
    const currentBranch = Math.floor((state.transit.referenceDate.getHours() + 1) / 2) % 12;
    const itemBranch = Math.floor((hour + 1) / 2) % 12;
    return {
      top: `${branchName}时`,
      sub: `${hour}:00`,
      pillar,
      branchGod: pillar.hidden[0].tenGod,
      active: itemBranch === currentBranch,
      data: `data-type="hour" data-hour="${hour}"`
    };
  });
}

function renderTransitInfo(report) {
  const groups = report.panel.timePillars.map((pillar) => [TIME_PANEL_LABELS[PRECISION_ORDER.indexOf(pillar.stageKey)], pillar]);
  transitInfoBox.innerHTML = groups.map(([title, pillar]) => `
    <article class="info-card">
      <h3>${title}</h3>
      <strong>${colorChar(pillar.stem, pillar.stemElement)}${colorChar(pillar.branch, pillar.branchElement)}</strong>
      <p>十神：${pillar.tenGod}</p>
      <p>藏干：${pillar.hidden.map((h) => `${h.stem}${h.tenGod}`).join("、")}</p>
    </article>
  `).join("");
}

function renderAnalysis(report) {
  const activeScopeId = report.professionalAnalysis.activeScopeId;
  const sections = report.professionalAnalysis.sections.filter((s) => !["来源分支", "总结"].includes(s.title));
  const primary = section => ["格局", "喜忌"].includes(section.title);
  if (activeScopeId) sections.sort((a, b) => Number(primary(b)) - Number(primary(a)) || Number(b.scopeId === activeScopeId) - Number(a.scopeId === activeScopeId));
  analysisBox.innerHTML = `
    <div class="metric-row"><span>判断范围：本命与所选${escapeHtml(precisionName(report.summary.precision))}</span></div>
    <div class="professional-analysis">
      ${sections.map((section) => {
        const stage = report.summary.stageContexts.find((s) => s.scope.analysisContext.scopeId === section.scopeId);
        let title = ({ "格局": "格局判断", "喜忌": "喜用神", "命局": "命局总论" })[section.title] || `${section.title}｜${stage.pillar.ganZhi}`;
        if (primary(section)) title += "｜优先判断";
        else if (activeScopeId) title = section.scopeId === activeScopeId ? `本次${section.title}论断｜${stage.pillar.ganZhi}` : `${title}｜${section.scopeId ? "参考" : "基础"}`;
        return `<article class="analysis-card">
          <h3>${escapeHtml(title)}</h3>
          ${renderAnalysisConclusions(section.conclusions)}
        </article>`;
      }).join("")}
    </div>
  `;
}

function applyTimelineSelection(dataset) {
  const type = dataset.type;
  state.notice = "";
  if (["month", "day", "hour"].includes(type)) {
    const reference = state.transit.referenceDate;
    Object.assign(state.current, { year: reference.getFullYear(), month: reference.getMonth() + 1, day: reference.getDate(), hour: reference.getHours(), minute: reference.getMinutes() });
  }
  if (type === "luck") {
    const luck = state.luckList.find((item) => item.luckNumber === Number(dataset.luckNumber)) || state.luckList[0];
    state.current.luckNumber = luck.luckNumber;
    state.current.year = luck.startYear;
    state.current.month = luck.startDate.getMonth() + 1;
    state.current.day = luck.startDate.getDate();
    state.current.hour = luck.startDate.getHours();
    state.current.minute = luck.startDate.getMinutes();
  }
  if (type === "year") {
    state.current.year = Number(dataset.year);
    state.current.month = 1;
    state.current.day = 1;
    state.current.hour = 0;
  }
  if (type === "month") {
    state.current.year = Number(dataset.year);
    state.current.month = Number(dataset.month);
    state.current.day = 1;
    state.current.hour = 0;
  }
  if (type === "day") {
    state.current.year = Number(dataset.year);
    state.current.month = Number(dataset.month);
    state.current.day = Number(dataset.day);
    state.current.hour = 0;
  }
  if (type === "hour") state.current.hour = Number(dataset.hour);
  if (type !== "luck") state.current.minute = 0;
  state.current.precision = type;
}

function saveCurrentTarget() {
  const name = targetNameInput.value.trim();
  if (!name) return;
  const report = buildAnalysis(buildTransitFromCurrent(state.input.birth, state.input.gender, state.current), { gender: state.input.gender, birth: state.input.birth });
  const record = {
    id: Date.now(),
    name,
    savedAt: new Date().toISOString(),
    birthDate: form.elements.birthDate.value,
    birthTime: form.elements.birthTime.value,
    gender: state.input.gender,
    birthPlace: form.elements.birthPlace.value,
    birthLongitude: form.elements.birthLongitude.value,
    trueSolar: form.elements.trueSolar.checked,
    timeZone: state.input.timeZone,
    timeBasis: state.input.timeBasis,
    natal: report.panel.natalPillars.map((item) => item.ganZhi)
  };
  const targets = loadSavedTargets();
  targets.unshift(record);
  localStorage.setItem("baziSavedTargets", JSON.stringify(targets.slice(0, 50)));
  targetNameInput.value = "";
}

function renderSavedTargets() {
  const targets = loadSavedTargets();
  savedTargetsBox.innerHTML = targets.length ? targets.map((item) => `
    <button class="saved-case" type="button" data-load-target="${item.id}">
      <strong>${escapeHtml(item.name)}</strong>
      <p>${escapeHtml(item.birthDate)} ${escapeHtml(item.birthTime)}｜${item.gender === "male" ? "男" : "女"}｜${escapeHtml(item.birthPlace || "未填写")}</p>
      <p>本命：${item.natal.map(escapeHtml).join(" ")}</p>
    </button>
  `).join("") : "<p>暂无已存储目标八字。</p>";
}

function loadSavedTargets() {
  try {
    const current = JSON.parse(localStorage.getItem("baziSavedTargets") || "[]").map(normalizeLegacyTarget).filter(Boolean);
    const legacy = JSON.parse(localStorage.getItem("baziSavedCases") || "[]").map(normalizeLegacyTarget).filter(Boolean);
    const merged = mergeTargets(current, legacy);
    if (legacy.length && merged.length !== current.length) {
      localStorage.setItem("baziSavedTargets", JSON.stringify(merged.slice(0, 50)));
    }
    return merged;
  } catch {
    return [];
  }
}

function loadSavedTarget(id) {
  const target = loadSavedTargets().find((item) => String(item.id) === String(id));
  if (!target) return;
  form.elements.birthDate.value = target.birthDate;
  form.elements.birthTime.value = target.birthTime;
  form.elements.gender.value = target.gender;
  form.elements.birthPlace.value = target.birthPlace || "";
  form.elements.birthLongitude.value = target.birthLongitude || "";
  form.elements.trueSolar.checked = Boolean(target.trueSolar);
  form.elements.birthTimeZone.value = target.timeZone || "Asia/Shanghai";
  form.elements.birthTimeBasis.value = target.timeBasis || "standard";
  try {
    clearFormError();
    resetState();
    render();
  } catch (error) {
    showFormError(error.message);
  }
}

function normalizeLegacyTarget(item) {
  if (!item || typeof item !== "object") return null;
  const match = String(item.birth || "").match(/(\d{4})年(\d{2})月(\d{2})日\s+(\d{2}:\d{2})/);
  if (!(item.birthDate && item.birthTime) && !match) return null;
  return {
    id:item.id || Date.now(),name:item.name || "未命名目标",savedAt:item.savedAt || new Date().toISOString(),
    birthDate:item.birthDate || `${match[1]}-${match[2]}-${match[3]}`,birthTime:item.birthTime || match[4],
    gender:item.gender === "女" || item.gender === "female" ? "female" : "male",
    birthPlace:item.birthPlace || "",birthLongitude:item.birthLongitude || "",trueSolar:Boolean(item.trueSolar),
    timeZone:item.timeZone || "Asia/Shanghai",timeBasis:item.timeBasis || "standard",
    natal:Array.isArray(item.natal) ? item.natal.map(String) : []
  };
}

function mergeTargets(current, legacy) {
  const seen = new Set();
  return [...current, ...legacy].filter((item) => {
    const key = `${item.birthDate}|${item.birthTime}|${item.gender}|${item.birthPlace}|${item.birthLongitude || ""}|${Boolean(item.trueSolar)}|${item.timeZone || "Asia/Shanghai"}|${item.timeBasis || "standard"}|${escapeHtml(item.name)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function importPublicCases() {
  const text = publicCasesInput.value.trim();
  if (!text) return;
  const cases = parsePublicCases(text);
  await savePublicCases(cases);
  publicCasesInput.value = "";
  publicCaseMessage = `导入成功：${cases.length} 条案例。`;
}

function renderPublicCases(report, publicCases) {
  const stats = publicCaseStats(publicCases);
  const matches = matchPublicCases({ tags: report.summary.tags, structure: report.summary.caseProjection }, publicCases, 5);
  publicCasesBox.innerHTML = `
    ${publicCaseMessage ? `<p>${escapeHtml(publicCaseMessage)}</p>` : ""}
    <p>案例导入、检索与辅助参考；当前未建立自动学习。</p>
    <div class="metric-row">
      <span>公开案例：${stats.total}</span>
      <span>高频标签：${stats.tags.map(([tag, count]) => `${escapeHtml(tag)}${count}`).join("、") || "无"}</span>
    </div>
    <div class="saved-targets">
      ${matches.map((item) => `
        <article class="saved-case">
          <strong>${escapeHtml(item.name)}</strong>
          <p>${escapeHtml(item.category)}｜${escapeHtml(item.confidence)}</p>
          <p>参考级别：${escapeHtml(item.referenceLevel)}</p>
          <p>命盘：${item.pillars.map(escapeHtml).join(" ")}</p>
          <p>标签：${item.tags.map(escapeHtml).join("、")}</p>
          <p>${escapeHtml(item.referenceReason)}</p>
        </article>
      `).join("") || "<p>导入公开案例后，这里会显示相似案例。</p>"}
    </div>
  `;
}

function renderPublicCasesMessage() {
  publicCasesBox.innerHTML = `<p>${escapeHtml(publicCaseMessage)}</p>`;
}




function range(start, end) {
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}


function precisionName(precision) {
  return TIME_PANEL_LABELS[PRECISION_ORDER.indexOf(precision)] || "流时";
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[char]));
}

function applyTrueSolar(date, place, longitudeValue, enabled) {
  if (!enabled) return date;
  const manualLongitude = String(longitudeValue || "").trim();
  const longitude = manualLongitude ? Number(manualLongitude) : CITY_LONGITUDE[place];
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("使用真太阳时必须填写 -180° 至 180° 的有效经度（东经为正），或使用支持的城市名称。");
  }
  return applyChinaTrueSolarTime(date, longitude);
}

function showFormError(message) {
  formErrorBox.textContent = message;
}

function clearFormError() {
  formErrorBox.textContent = "";
}
