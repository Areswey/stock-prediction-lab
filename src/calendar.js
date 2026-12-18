import {
  BRANCHES,
  BRANCH_RELATION_PRIORITY,
  BRANCH_RELATION_RULES,
  STEM_COMBINES,
  CONTROLS,
  GENERATES,
  HIDDEN_STEMS,
  MONTH_JIE,
  STEM_ELEMENTS,
  STEMS
} from "./constants.js";
import { FIRST_TERM_YEAR, SOLAR_TERM_SECONDS } from "../assets/solar-terms.js";
import { CalendarDate, addCalendarInterval, asCalendarDate, fromInstant, instantOf, parseCalendarDate, shiftCalendarClock, wallDate } from "./calendar-time.js";
export { ageAt, BIRTH_TIME_ZONES, fromInstant, instantOf, resolveBirthClock, wallDate } from "./calendar-time.js";

const DAY_MS = 86400000;

export function padGanZhi(index) {
  const safe = ((index % 60) + 60) % 60;
  return STEMS[safe % 10] + BRANCHES[safe % 12];
}

export function parseLocalDateTime(date, time) {
  return parseCalendarDate(date, time);
}

export function equationOfTimeMinutes(date) {
  date = asCalendarDate(date);
  const year = date.getFullYear();
  const dayOfYear = Math.floor((Date.UTC(year, date.getMonth(), date.getDate()) - Date.UTC(year, 0, 1)) / DAY_MS) + 1;
  const daysInYear = wallDate(year, 2, 29).getMonth() === 1 ? 366 : 365;
  const hour = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  const gamma = 2 * Math.PI / daysInYear * (dayOfYear - 1 + (hour - 12) / 24);
  return 229.18 * (
    0.000075
    + 0.001868 * Math.cos(gamma)
    - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma)
    - 0.040849 * Math.sin(2 * gamma)
  );
}

export function applyChinaTrueSolarTime(date, longitude) {
  const legacyDate = !(date instanceof CalendarDate) ? date : null;
  date = asCalendarDate(date);
  const offsetMinutes = equationOfTimeMinutes(date) + 4 * longitude - (date.standardOffset ?? 480);
  if (legacyDate) return new Date(legacyDate.getTime() + offsetMinutes * 60000);
  return shiftCalendarClock(date, offsetMinutes);
}

export function solarTermDate(year, termIndex) {
  const seconds = SOLAR_TERM_SECONDS[year - FIRST_TERM_YEAR]?.[termIndex];
  if (seconds === undefined) throw new Error("节气日期超出本地历表范围（1599至2312年）。");
  return fromInstant(seconds * 1000);
}

export function getYearStemBranch(date) {
  date = asCalendarDate(date);
  const lichun = solarTermDate(date.getFullYear(), 2);
  const year = instantOf(date) >= instantOf(lichun) ? date.getFullYear() : date.getFullYear() - 1;
  const index = ((year - 4) % 60 + 60) % 60;
  return pillarFromIndex(index, "年柱");
}

export function getMonthStemBranch(date, yearStem) {
  date = asCalendarDate(date);
  const year = date.getFullYear();
  const boundaries = [
    { ...MONTH_JIE[0], date: solarTermDate(year - 1, 22) },
    ...MONTH_JIE.slice(1).map((item) => ({ ...item, date: solarTermDate(year, item.term) })),
    { ...MONTH_JIE[0], date: solarTermDate(year, 22) },
    { ...MONTH_JIE[1], date: solarTermDate(year + 1, 0) }
  ].sort((a, b) => a.date - b.date);
  const current = boundaries.filter((item) => instantOf(date) >= instantOf(item.date)).pop() || boundaries[0];
  const startStemByYearStem = { 甲: 2, 己: 2, 乙: 4, 庚: 4, 丙: 6, 辛: 6, 丁: 8, 壬: 8, 戊: 0, 癸: 0 };
  const stemIndex = (startStemByYearStem[yearStem] + current.order) % 10;
  return buildPillar(STEMS[stemIndex], current.branch, "月柱", { order: current.order });
}

export function getDayStemBranch(date) {
  date = asCalendarDate(date);
  const offset = Math.round((Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(1900, 0, 31)) / DAY_MS);
  return pillarFromIndex(offset + 40, "日柱");
}

export function getHourStemBranch(date, dayStem) {
  date = asCalendarDate(date);
  const branchIndex = Math.floor((date.getHours() + 1) / 2) % 12;
  const stemIndex = ((STEMS.indexOf(dayStem) % 5) * 2 + branchIndex) % 10;
  return buildPillar(STEMS[stemIndex], BRANCHES[branchIndex], "时柱");
}

export function buildChart(date) {
  date = asCalendarDate(date);
  const year = getYearStemBranch(date);
  const month = getMonthStemBranch(date, year.stem);
  const day = getDayStemBranch(date);
  const hour = getHourStemBranch(date, day.stem);
  const pillars = { year, month, day, hour };
  return {
    pillars,
    dayMaster: day.stem,
    elementBalance: scoreElements(Object.values(pillars)),
    solarTerms: {
      lichun: solarTermDate(date.getFullYear(), 2),
      currentMonthOrder: month.order
    }
  };
}

export function buildTransit(date, natalDate, gender) {
  date = asCalendarDate(date);
  const natal = buildChart(natalDate);
  const target = buildChart(date);
  const luck = getLuckPillar(natalDate, gender, natal.pillars.year, natal.pillars.month, date);
  return {
    natal,
    luck,
    year: target.pillars.year,
    month: target.pillars.month,
    day: target.pillars.day,
    hour: target.pillars.hour,
    precision: "hour",
    referenceDate: date,
    beforeLuck: !luck,
    selected: {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes()
    }
  };
}

export function getLuckPillar(birthDate, gender, yearPillar, monthPillar, targetDate) {
  const count = Math.max(10, Math.ceil((asCalendarDate(targetDate).getFullYear() - asCalendarDate(birthDate).getFullYear()) / 10) + 1);
  const list = getLuckPillars(birthDate, gender, yearPillar, monthPillar, count);
  const instant = instantOf(targetDate);
  return list.find((item) => instant >= instantOf(item.startDate) && instant < instantOf(item.endDate)) || null;
}

export function getLuckPillars(birthDate, gender, yearPillar, monthPillar, count = 10) {
  birthDate = asCalendarDate(birthDate);
  const standardBirth = birthDate.standardClock || birthDate;
  const yangYear = STEMS.indexOf(yearPillar.stem) % 2 === 0;
  const forward = (gender === "male" && yangYear) || (gender === "female" && !yangYear);
  const sorted = getJieTermsAround(birthDate.getFullYear()).sort((a, b) => a - b);
  const birthInstant = instantOf(birthDate);
  const targetTerm = forward ? sorted.find((d) => instantOf(d) > birthInstant) : sorted.filter((d) => instantOf(d) <= birthInstant).pop();
  // Existing three-days-per-year convention, resolved in minutes (lunar sect=2).
  let minutes = Math.abs(Math.floor(instantOf(targetTerm) / 60000) - Math.floor(birthInstant / 60000));
  const years = Math.floor(minutes / 4320); minutes %= 4320;
  const months = Math.floor(minutes / 360); minutes %= 360;
  const days = Math.floor(minutes / 12); minutes %= 12;
  const hours = minutes * 2;
  const startAge = years + months / 12 + days / 360 + hours / 8640;
  const startAgeParts = { years, months, days, hours };
  const firstStart = addCalendarInterval(standardBirth, years, months, days, hours);
  const monthCycleIndex = findCycleIndex(monthPillar.ganZhi);
  return Array.from({ length: count }, (_, index) => {
    const luckNumber = index + 1;
    const luckIndex = monthCycleIndex + (forward ? luckNumber : -luckNumber);
    const startDate = addCalendarInterval(firstStart, index * 10);
    const endDate = addCalendarInterval(firstStart, (index + 1) * 10);
    return {
      ...pillarFromIndex(luckIndex, "大运"),
      forward,
      startAge,
      startAgeParts,
      startAgeText: `${years}年${months}个月${days}天${hours}小时`,
      targetTerm,
      startDate,
      endDate,
      luckNumber,
      startYear: startDate.getFullYear(),
      endYear: new CalendarDate(endDate.getTime() - 1).getFullYear()
    };
  });
}

export function getLuckPeriods(birthDate, gender, yearPillar, monthPillar) {
  const luck = getLuckPillars(birthDate, gender, yearPillar, monthPillar);
  const startDate = asCalendarDate(birthDate).standardClock || asCalendarDate(birthDate);
  const endDate = luck[0].startDate;
  const childhood = { luckNumber: 0, isChildhood: true, startDate, endDate, startYear: startDate.getFullYear(), endYear: endDate.getFullYear() };
  return endDate > startDate ? [childhood, ...luck] : luck;
}

export function buildTransitFromCurrent(natalDate, gender, current) {
  natalDate = asCalendarDate(natalDate);
  const natal = buildChart(natalDate);
  const periods = getLuckPeriods(natalDate, gender, natal.pillars.year, natal.pillars.month);
  const period = periods.find((item) => item.luckNumber === Number(current.luckNumber));
  const precision = current.precision === "luck" && period?.isChildhood ? "year" : (current.precision || "hour");
  const year = Number(current.year);
  const month = Number(current.month);
  const day = Number(current.day);
  const hour = Number(current.hour);
  const minute = Number(current.minute || 0);
  const offset = natalDate.standardOffset ?? 480;
  const withOffset = (date) => fromInstant(date.getTime() - offset * 60000, offset);
  const yearDate = fromInstant(instantOf(solarTermDate(year, 2)) + 60000, offset);
  const monthDate = fromInstant(instantOf(solarTermDate(year, (month - 1) * 2)) + 60000, offset);
  const dayDate = withOffset(wallDate(year, month, day, 12));
  const hourDate = withOffset(wallDate(year, month, day, hour, minute));
  let referenceDate = precision === "hour" ? hourDate : precision === "day" ? dayDate : precision === "month" ? monthDate : yearDate;
  if (period && year >= period.startYear && year <= period.endYear && ["luck", "year"].includes(precision)) {
    if (instantOf(referenceDate) < instantOf(period.startDate)) referenceDate = period.startDate;
    if (instantOf(referenceDate) >= instantOf(period.endDate)) referenceDate = fromInstant(instantOf(period.endDate) - 1, offset);
  }
  const birthStandard = natalDate.standardClock || natalDate;
  if (instantOf(referenceDate) < instantOf(birthStandard)) referenceDate = birthStandard;
  const luck = getLuckPillar(natalDate, gender, natal.pillars.year, natal.pillars.month, referenceDate);
  const target = buildChart(referenceDate);
  return {
    natal,
    luck,
    year: target.pillars.year,
    month: target.pillars.month,
    day: target.pillars.day,
    hour: target.pillars.hour,
    precision,
    referenceDate,
    beforeLuck: !luck,
    selected: {
      year,
      month,
      day,
      hour,
      minute
    }
  };
}

export function annotatePillar(pillar, dayMaster) {
  return {
    ...pillar,
    tenGod: getTenGod(dayMaster, pillar.stem),
    hidden: HIDDEN_STEMS[pillar.branch].map((stem) => ({
      stem,
      tenGod: getTenGod(dayMaster, stem),
      element: STEM_ELEMENTS[stem]
    }))
  };
}

export function getTenGod(dayStem, targetStem) {
  const dayElement = STEM_ELEMENTS[dayStem];
  const targetElement = STEM_ELEMENTS[targetStem];
  const samePolarity = STEMS.indexOf(dayStem) % 2 === STEMS.indexOf(targetStem) % 2;
  if (dayElement === targetElement) return samePolarity ? "比肩" : "劫财";
  if (GENERATES[dayElement] === targetElement) return samePolarity ? "食神" : "伤官";
  if (GENERATES[targetElement] === dayElement) return samePolarity ? "偏印" : "正印";
  if (CONTROLS[dayElement] === targetElement) return samePolarity ? "偏财" : "正财";
  if (CONTROLS[targetElement] === dayElement) return samePolarity ? "七杀" : "正官";
  return "未知";
}

// 摘要只投影结构；详细扫描与旧的单参数调用共用下方组合枚举。
export function relationSummary(pillars, relationGraph) {
  const graph = relationGraph || scanRelations(pillars.map((pillar, index) => ({ pillar, position: String(index) })));
  return [...new Set([
    ...branchRelationDetails(pillars.map((p) => p.branch), graph).map((item) => item.label),
    ...graph.edges.filter((edge) => edge.type === "天干五合").map((edge) => `${edge.fromChar}${edge.toChar}合`)
  ])];
}

export function isSamePillar(left, right) {
  return Boolean(left && right && left.stem === right.stem && left.branch === right.branch);
}

export function branchRelationDetails(branches, relationGraph) {
  const graph = relationGraph || branchOnlyGraph(branches);
  const seen = new Set();
  return graph.edges.filter((edge) => edge.family === "地支").flatMap((edge) => {
    const label = edge.label;
    if (seen.has(label)) return [];
    seen.add(label);
    const type = edge.type;
    const priorityType = ["自刑", "三刑"].includes(type) ? "相刑" : type;
    const priority = BRANCH_RELATION_PRIORITY.find((item) => item.type === priorityType);
    const rank = priority.rank;
    return [{ type, display: edge.display, element: edge.element || "", missing: edge.missing || "", note: edge.note || "", rank,
      rule: priority?.rule || "仅说明支的组合结构，作用与领域另核。", label }];
  }).sort((a, b) => a.rank - b.rank || a.display.localeCompare(b.display, "zh-Hans-CN"));
}

function branchOnlyGraph(branches) {
  const nodes = [], edges = [];
  branches.forEach((char, index) => {
    if (!HIDDEN_STEMS[char]) throw new Error("地支输入不合法");
    const branch = { id: `branch:${index}`, char, role: "branch" };
    nodes.push(branch);  });
  enumerateBranchRelations(nodes, (type, from, to, extra) => edges.push({ id: `${type}:${from}:${to}:${extra.group}`, type, from, to, ...extra }));
  return { nodes, edges };
}

function enumerateBranchRelations(branchNodes, addEdge) {
  const byChar = new Map();
  for (const node of branchNodes) byChar.set(node.char, [...(byChar.get(node.char) || []), node]);
  const product = (lists) => lists.reduce((acc, list) => acc.flatMap((prefix) => list.map((node) => [...prefix, node])), [[]]);
  const addGroup = (rule, combo, complete, type = rule.type) => {
    if (new Set(combo.map((n) => n.id)).size !== combo.length) return;
    const group = `${type}:${combo.map((n) => n.id).sort().join("+")}`;
    const display = combo.map((n) => n.char).join("");
    const label = `${display}${type}${rule.element && ["三合", "三会"].includes(type) ? `趋向${rule.element}` : ""}${rule.missing ? `（缺${rule.missing}）` : ""}${rule.note ? `（${rule.note}）` : ""}`;
    for (let i = 0; i < combo.length; i += 1) for (let j = i + 1; j < combo.length; j += 1) {
      addEdge(type, combo[i].id, combo[j].id, { family: "地支", group, participants: combo.map((n) => n.id), label, display, complete,
        element: rule.element || "", missing: rule.missing || "", note: rule.note || "", directed: false });
    }
  };
  for (const rule of BRANCH_RELATION_RULES) {
    if (rule.require === "repeat2") {
      const list = byChar.get(rule.branches[0]) || [];
      for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) addGroup(rule, [list[i], list[j]], true, "自刑");
    } else if (rule.require === "all") {
      const lists = rule.branches.map((char) => byChar.get(char) || []);
      if (lists.every((list) => list.length)) for (const combo of product(lists)) addGroup(rule, combo, true);
    } else if (rule.require === "any2") {
      for (let i = 0; i < rule.branches.length; i += 1) for (let j = i + 1; j < rule.branches.length; j += 1) {
        for (const combo of product([byChar.get(rule.branches[i]) || [], byChar.get(rule.branches[j]) || []])) addGroup(rule, combo, false, "相刑");
      }
      const lists = rule.branches.map((char) => byChar.get(char) || []);
      if (lists.every((list) => list.length)) for (const combo of product(lists)) addGroup(rule, combo, true, "三刑");
    }
  }

}

function stemCombine(a, b) {
  return STEM_COMBINES.find((pair) => (pair[0] === a && pair[1] === b) || (pair[0] === b && pair[1] === a));
}

function buildPillar(stem, branch, label, extra = {}) {
  const index = findCycleIndex(stem + branch);
  return {
    label,
    stem,
    branch,
    ganZhi: stem + branch,
    index,
    stemElement: STEM_ELEMENTS[stem],
    branchElement: STEM_ELEMENTS[HIDDEN_STEMS[branch][0]],
    hiddenStems: HIDDEN_STEMS[branch],
    ...extra
  };
}

function pillarFromIndex(index, label) {
  const safe = ((index % 60) + 60) % 60;
  return buildPillar(STEMS[safe % 10], BRANCHES[safe % 12], label, { index: safe });
}

function findCycleIndex(ganZhi) {
  for (let i = 0; i < 60; i += 1) if (padGanZhi(i) === ganZhi) return i;
  return 0;
}

function scoreElements(pillars) {
  const score = { 木: 0, 火: 0, 土: 0, 金: 0, 水: 0 };
  for (const pillar of pillars) {
    score[STEM_ELEMENTS[pillar.stem]] += 2;
    for (const hidden of HIDDEN_STEMS[pillar.branch]) score[STEM_ELEMENTS[hidden]] += 1;
  }
  return score;
}

function getJieTermsAround(year) {
  const jieIndexes = MONTH_JIE.map((item) => item.term);
  const result = [];
  for (let y = year - 1; y <= year + 1; y += 1) {
    for (const term of jieIndexes) result.push(solarTermDate(y, term));
  }
  return result;
}

function appendRelationEdge(edges, edgeIds, type, from, to, extra = {}) {
  if (extra.directed === false && from > to) [from, to] = [to, from];
  const id = `${type}:${from}>${to}${extra.group ? `|${extra.group}` : ""}`;
  if (edgeIds.has(id)) return;
  edgeIds.add(id);
  edges.push({ id, type, from, to, relation_presence: "PRESENT", ...extra });
}

/** 只重扫传入的真实地支节点；不补柱、不补节点。 */
export function scanBranchRelations(nodes) {
  const edges = [], edgeIds = new Set();
  enumerateBranchRelations(nodes.filter(n => n.role === "branch"),
    (type, from, to, extra) => appendRelationEdge(edges, edgeIds, type, from, to, extra));
  return edges;
}

export function scanRelations(entries) {
  const nodes = [], edges = [], edgeIds = new Set(), byKey = [];
  const legal = new Set(Array.from({ length: 60 }, (_, index) => padGanZhi(index)));
  const addEdge = (type, from, to, extra) => appendRelationEdge(edges, edgeIds, type, from, to, extra);
  for (const entry of entries) {
    const pillar = entry.pillar;
    if (!pillar || !legal.has(pillar.stem + pillar.branch)) throw new Error("柱干支不属于六十甲子，不能进入分析");
    const layer = entry.layer || "natal";
    const period = layer === "natal" ? "" : `:${entry.period || pillar.period || pillar.ganZhi || pillar.stem + pillar.branch}`;
    const key = `${layer}:${entry.position}${period}`;
    if (byKey.some((item) => item.key === key)) throw new Error("同一截面出现重复柱位");
    const common = { layer, position: entry.position, pillarKey: key, period: entry.period || pillar.period || "", label: entry.label || pillar.natalLabel || pillar.label || key };
    const stem = { ...common, id: `${key}:stem`, role: "stem", char: pillar.stem, element: STEM_ELEMENTS[pillar.stem], tenGod: pillar.tenGod, owner: null };
    const branch = { ...common, id: `${key}:branch`, role: "branch", char: pillar.branch, element: branchElement(pillar.branch), owner: null };
    const hidden = HIDDEN_STEMS[pillar.branch].map((char, index) => ({ ...common, id: `${key}:hidden:${index}`, role: "hidden", char,
      element: STEM_ELEMENTS[char], tenGod: pillar.hidden?.find((item) => item.stem === char)?.tenGod, owner: branch.id, hiddenIndex: index }));
    nodes.push(stem, branch, ...hidden);
    byKey.push({ key, stem, branch, hidden, pillar });
  }
  const stemNodes = byKey.map((item) => item.stem), branchNodes = byKey.map((item) => item.branch), hiddenNodes = byKey.flatMap((item) => item.hidden);
  const elementNodes = [...stemNodes, ...hiddenNodes];
  for (const from of elementNodes) for (const to of elementNodes) {
    if (from.id === to.id) continue;
    const kind = from.element === to.element ? "same" : GENERATES[from.element] === to.element ? "generate" : CONTROLS[from.element] === to.element ? "control" : null;
    if (kind) addEdge("五行", from.id, to.id, { family: "五行", kind, internal: from.role === "hidden" && to.role === "hidden" && from.owner === to.owner, samePillar: from.pillarKey === to.pillarKey, directed: kind !== "same", fromChar: from.char, toChar: to.char });
  }
  for (let i = 0; i < stemNodes.length; i += 1) for (let j = i + 1; j < stemNodes.length; j += 1) {
    const left = stemNodes[i], right = stemNodes[j], combine = stemCombine(left.char, right.char);
    if (combine) addEdge("天干五合", left.id, right.id, { family: "天干", element: combine[2], directed: false, fromChar: left.char, toChar: right.char });
  }
  enumerateBranchRelations(branchNodes, addEdge);
  const byType = edges.reduce((acc, edge) => { acc[edge.type] = (acc[edge.type] || 0) + 1; return acc; }, {});
  return { nodes, edges, counts: { nodes: nodes.length, edges: edges.length, byType } };
}

function branchElement(branch) {
  return STEM_ELEMENTS[HIDDEN_STEMS[branch][0]];
}
