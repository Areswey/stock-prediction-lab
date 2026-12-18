import { BRANCHES } from "./constants.js";

const ELEMENT_CLASS = { 木: "wood", 火: "fire", 土: "earth", 金: "metal", 水: "water" };
const NATAL_PANEL_LABELS = ["年柱", "月柱", "日柱", "时柱"];
export const TIME_PANEL_LABELS = ["大运", "流年", "流月", "流日", "流时"];
export const PRECISION_ORDER = ["luck", "year", "month", "day", "hour"];
const LUNAR_DAYS = [
  "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
  "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十"
];
const LUNAR_FORMAT = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

export function renderBaziPanel(panel, { gender, birthRecorded }) {
  const birth = birthRecorded;
  const lunar = formatLunarDate(birth);
  const natal = panel.natalPillars.map((item, index) => ({
    ...item,
    panelLabel: NATAL_PANEL_LABELS[index],
    mainStar: index === 2 ? `元${gender === "male" ? "男" : "女"}` : item.tenGod
  }));
  const transit = panel.timePillars.map((item, index) => ({
    ...item,
    panelLabel: TIME_PANEL_LABELS[PRECISION_ORDER.indexOf(item.stageKey)],
    mainStar: item.tenGod
  }));
  const columns = [...natal, ...transit];
  const rows = [
    ["主星", (p) => escapeHtml(p.mainStar)],
    ["天干", (p) => colorChar(p.stem, p.stemElement, "stem-char")],
    ["地支", (p) => colorChar(p.branch, p.branchElement, "branch-char")],
    ["藏干", (p) => fixedHiddenSlots(p.hidden, (h) => colorText(`${h.stem}${h.element}`, h.element))],
    ["副星", (p) => fixedHiddenSlots(p.hidden, (h) => escapeHtml(h.tenGod))]
  ];
  return `
    <div class="birth-strip">
      <div class="gender-badge">${gender === "male" ? "男" : "女"}</div>
      <div>
        <p>公历：${birth.getFullYear()}年${birth.getMonth() + 1}月${birth.getDate()}日 ${birth.getHours()}时</p>
        <p>农历：${lunar.year}年${lunar.monthDay} ${BRANCHES[Math.floor((birth.getHours() + 1) / 2) % 12]}时</p>
      </div>
    </div>
    <table class="bazi-table">
      <thead>
        <tr>
          <th>日期</th>
          ${columns.map((p) => `<th>${p.panelLabel}</th>`).join("")}
        </tr>
      </thead>
      <tbody>
        ${rows.map(([label, getter]) => `
          <tr>
            <th>${label}</th>
            ${columns.map((p) => `<td>${getter(p)}</td>`).join("")}
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

export function colorChar(text, element, className = "") {
  return `<span class="element ${ELEMENT_CLASS[element]} ${className}">${escapeHtml(text)}</span>`;
}

export function colorText(text, element) {
  return `<span class="element ${ELEMENT_CLASS[element]}">${escapeHtml(text)}</span>`;
}

function fixedHiddenSlots(items, renderItem) {
  const slots = [0, 1, 2].map((index) => `<span>${items[index] ? renderItem(items[index]) : ""}</span>`);
  return `<div class="hidden-slots">${slots.join("")}</div>`;
}

function formatLunarDate(date) {
  const parts = Object.fromEntries(LUNAR_FORMAT.formatToParts(date).map((item) => [item.type, item.value]));
  return { year: parts.relatedYear, monthDay: `${parts.month}${LUNAR_DAYS[Number(parts.day) - 1]}` };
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

export function renderTimelineSection(title, items, type, selected = true) {
  return `
    <section class="timeline-section">
      <div class="timeline-title">${title}</div>
      <div class="timeline-scroll ${type}">
        ${items.map((item) => `
          <button class="timeline-item ${selected && item.active ? "active" : ""}" type="button" ${item.data}>
            <div class="timeline-age">${item.top}</div>
            ${item.sub ? `<div class="timeline-year">${item.sub}</div>` : ""}
            ${item.pillar ? `<div class="timeline-pillar">
              ${colorText(item.pillar.stem, item.pillar.stemElement)}<small>${item.pillar.tenGod}</small><br>
              ${colorText(item.pillar.branch, item.pillar.branchElement)}<small>${item.branchGod}</small>
            </div>` : `<div class="timeline-pillar">小运<br><small>尚未交大运</small></div>`}
            ${item.forecastKey ? `<div class="timeline-direction" data-direction-key="${escapeHtml(item.forecastKey)}"><span>待计算</span></div>` : ""}
          </button>
        `).join("")}
      </div>
    </section>
  `;
}

export const renderAnalysisConclusions = (items, labeled = false) => (items || []).map((item) => `
    <p class="report-plain">${!labeled && item.status === "参考判断" && !item.text.startsWith("命局参考：") ? "参考判断：" : ""}${escapeHtml(item.text)}</p>
    ${item.relations.length ? `<details class="report-details"><summary>支持的命理关系</summary><ul class="report-plain">${item.relations.map((relation) => `<li>${relation.periodRole ? relation.periodRole === "CURRENT" ? "本期作用｜" : "辅助依据｜" : ""}${relation.role ? `${escapeHtml(relation.role)}：` : ""}${escapeHtml(relation.text)}</li>`).join("")}</ul></details>` : ""}
  `).join("");
