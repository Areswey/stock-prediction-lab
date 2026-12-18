import {renderBaziPanel,renderTimelineSection,renderAnalysisConclusions,colorText,colorChar,TIME_PANEL_LABELS,PRECISION_ORDER} from "../src/bazi-panel.js";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {createContext,runInContext} from "node:vm";
import {readFileSync,readdirSync} from "node:fs";
import {BRANCH_RELATION_PRIORITY,BRANCH_RELATION_RULES,HIDDEN_STEMS} from "../src/constants.js";
import {annotatePillar,applyChinaTrueSolarTime,branchRelationDetails,buildChart,buildTransit,buildTransitFromCurrent,equationOfTimeMinutes,getDayStemBranch,getLuckPillars,getTenGod,padGanZhi,parseLocalDateTime,scanBranchRelations,scanRelations,solarTermDate,getHourStemBranch,getMonthStemBranch,getYearStemBranch,getLuckPeriods} from "../src/calendar.js";
import {buildAnalysis,projectProfessionalAnalysis,buildDefaultEffects,evaluateCondition,evaluateRuleGraph,selectCaseProjection,buildNatalContext,buildSourceInstances,evaluateSourceRules,diffAnalysisContexts,classifyBranches,buildProfessionalAnalysis,periodRoleFor,periodParticipantsFor,targetPatternResult,buildJudgmentContext} from "../src/analysis.js";
import {THEORY_LIBRARY,RULE_REGISTRY,REGULATING_ENTRIES,REGULATING_DETAILS,RULE_BENEFIT} from "../src/knowledge.js";
import {CASE_LIBRARY,matchCases} from "../src/cases.js";
import {matchPublicCases,normalizePublicCase,parsePublicCases,publicCaseStats} from "../src/publicCases.js";
import {fromInstant,instantOf,resolveBirthClock,wallDate} from "../src/calendar-time.js";
const allowedTypes=new Set(["五行","天干五合","六合","六冲","三合","三会","相刑","三刑","自刑","六害","六破"]);

const relationEntry = (stem, branch, position = "year", layer = "natal", period) => ({
  pillar: annotatePillar({ stem, branch, ganZhi: stem + branch }, "甲"), position, layer, period
});
const pillarsOf = (chars) => chars.map((s, i) => ({ ...annotatePillar({ stem: s[0], branch: s[1], ganZhi: s }, chars[2][0]), natalLabel: ["年柱", "月柱", "日柱", "时柱"][i] }));
const fixtureContext = (chars, options = {}) => {
  const natalPillars = pillarsOf(chars);
  const graph = scanRelations(natalPillars.map((pillar, i) => ({ pillar, position: ["year", "month", "day", "hour"][i] })));
  return { natalPillars, dayMaster: chars[2][0], nodes: graph.nodes, relations: graph.edges, effects: buildDefaultEffects(graph), scopeId: "natal", timeRange: { id: "natal", granularity: "natal" }, ...options };
};
const sourceRules=()=>[...RULE_REGISTRY,...REGULATING_ENTRIES,...REGULATING_DETAILS].flatMap(r=>[r,...(r.variants||[])]);
const sourceRule=id=>sourceRules().find(r=>r.id===id);

function benefitReport(date, time, target, precision = "day", gender = "female") {
  const birth = resolveBirthClock(date,time,"Asia/Shanghai","standard");
  return buildAnalysis({...buildTransit(resolveBirthClock(target,"00:00","Asia/Shanghai","standard"),birth,gender),precision},{birth,gender});
}

test("SIGN-B01 505条文档索引与507个运行编号逐项对应，未知编号不默认归类", () => {
  const entries = [...readFileSync(new URL("../命理关系利弊归类.md",import.meta.url),"utf8")
    .matchAll(/^\| `([^`]+)` \|.*?\*\*(有利|不利|待定)\*\*/gm)];
  assert.equal(entries.length,505);assert.equal(new Set(entries.map(m=>m[1])).size,505);
  assert.deepEqual(entries.map(m=>m[1]).sort(),[...RULE_REGISTRY,...REGULATING_ENTRIES,...REGULATING_DETAILS].map(r=>r.id).sort());
  for (const [,id,nature] of entries) assert.equal(RULE_BENEFIT[id],({有利:1,不利:-1,待定:0})[nature],id);
  assert.equal(Object.keys(RULE_BENEFIT).length,507);
  assert.equal(RULE_BENEFIT['K12-DTS-HUA1'],0);assert.equal(RULE_BENEFIT['K12-DTS-HUA3'],0);
  assert.equal(Object.hasOwn(RULE_BENEFIT,'UNKNOWN'),false);
});

test("SIGN-B02 直接救应只记一次，既有喜忌到位分正负，冲突保留待定", () => {
  const report = benefitReport('2009-01-03','18:15','2027-01-06'), shared=report.summary.judgmentContext;
  assert.equal(shared.natal.relations.filter(r=>r.benefitSign===1).length,1);
  assert.equal(shared.natal.relations.filter(r=>r.benefitSign===0).length,34);
  const positive=shared.natal.relations.find(r=>r.benefitSign===1);
  assert.equal(positive.text,'日支申中庚（食神）克月干甲（七杀）');
  assert.equal(shared.stages.at(-1).relations.find(r=>r.text==='日支申中庚（食神）克流日干乙（正官）').benefitSign,0);
  const next=benefitReport('2009-01-03','18:15','2027-01-07').summary.judgmentContext.stages.at(-1);
  assert.deepEqual(next.useRelations.map(r=>r.benefitSign),[1]);
  const other=benefitReport('1989-11-28','16:00','2035-06-06','day','male').summary.judgmentContext;
  assert.deepEqual(other.stages.find(s=>s.precision==='year').useRelations.map(r=>r.benefitSign),[-1,-1]);
  assert.deepEqual(other.stages.at(-1).useRelations.map(r=>r.benefitSign),[1,1]);
  const disputed=benefitReport('1983-09-18','16:00','2026-06-23','month','male').summary.judgmentContext.stages.at(-1);
  assert.deepEqual(disputed.useRelations.map(r=>r.benefitSign).sort(),[-1,0]);
});

test("SIGN-B03 受阻、依赖、观察及多事件事实均不能冒充直接利弊", () => {
  const original=benefitReport('2009-01-03','18:15','2027-01-06'), frozen=JSON.stringify(original);
  const positive=original.summary.judgmentContext.natal.relations.find(r=>r.benefitSign===1);
  for (const mode of ['blocked','unresolved','conflict','false-condition','dependency','observation','multiple']) {
    const report=structuredClone(original), ctx=report.summary.natalContext;
    for (const key of new Set(positive.benefitBasis.effects.map(e=>e.effectKey))) {
      const effect=ctx.effects.find(e=>e.effectKey===key);
      if (mode==='blocked') effect.status='BLOCKED';
      if (mode==='unresolved') effect.status='UNRESOLVED';
      if (mode==='conflict') for (const row of [...report.summary.natalJudgments.patterns,...report.summary.natalJudgments.useful])
        if (row.effectKeys.includes(key)) row.conflicts.push('相反来源');
      for (const fact of effect.support.facts.filter(f=>positive.benefitBasis.effects.some(p=>p.conditionId===f.conditionId))) {
        if (mode==='false-condition') effect.conditionResults[fact.conditionId]='FALSE';
        if (mode==='dependency') fact.conditionId='仅依赖引用';
        if (mode==='observation') fact.kind='观察：实际作用';
        if (mode==='multiple') fact.edgeIds.push(ctx.relations.find(e=>!fact.edgeIds.includes(e.id)&&!e.group).id);
      }
    }
    const shared=buildJudgmentContext({natalContext:ctx,stageContexts:report.summary.stageContexts,natalJudgments:report.summary.natalJudgments});
    assert.equal(shared.natal.relations.find(r=>r.key===positive.key).benefitSign,0,mode);
  }
  const unknown=structuredClone(original);
  unknown.summary.natalContext.effects.find(e=>e.effectKey===positive.benefitBasis.effects[0].effectKey).ruleId='UNKNOWN';
  assert.throws(()=>buildJudgmentContext({natalContext:unknown.summary.natalContext,stageContexts:unknown.summary.stageContexts,natalJudgments:unknown.summary.natalJudgments}),/未登记/);
  assert.equal(JSON.stringify(original),frozen);
});

let cachedReport;

function sampleReport() {
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  return cachedReport ||= buildAnalysis(buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male"), { birth, gender: "male" });
}

const textOf=report=>report.professionalAnalysis.sections.flatMap(s=>[s.professional,s.plain]).join("\n");

const reportCache = new Map();

function reportFor(date = "1983-09-18", time = "16:00", precision = "year") {
  const key = `${date}:${time}:${precision}`;
  if (!reportCache.has(key)) {
    const birth = parseLocalDateTime(date, time);
    reportCache.set(key, buildAnalysis({ ...buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male"), precision }, { birth, gender: "male" }));
  }
  return reportCache.get(key);
}

const appSource = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");

function actualAppFunctions(names, globals = {}) {
  const functions = names.map((name) => {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(appSource);
    assert.ok(match, name);
    const tail = appSource.slice(match.index + match[0].length);
    const next = /\n(?:async )?function \w+\(/.exec(tail);
    return appSource.slice(match.index, next ? match.index + match[0].length + next.index : undefined);
  }).join("\n");
  const context = createContext({ ...globals });
  runInContext(`${functions}\nglobalThis.actual = {${names.join(",")}};`, context);
  return context;
}

function renderHtml(report, targets = []) {
  const analysisBox = { innerHTML: "" }, savedTargetsBox = { innerHTML: "" };
  const context = actualAppFunctions(["renderAnalysis", "renderSavedTargets", "escapeHtml", "precisionName"], {
    analysisBox, savedTargetsBox, renderAnalysisConclusions, TIME_PANEL_LABELS: ["大运", "流年", "流月", "流日", "流时"], PRECISION_ORDER: ["luck", "year", "month", "day", "hour"], loadSavedTargets: () => targets
  });
  context.actual.renderAnalysis(report); context.actual.renderSavedTargets();
  return { analysis: analysisBox.innerHTML, saved: savedTargetsBox.innerHTML, actual: context.actual };
}

function timelineUi(date = "1983-09-18", time = "16:00", gender = "male", zone = "Asia/Shanghai", basis = "standard") {
  const birth = resolveBirthClock(date, time, zone, basis);
  const natal = buildChart(birth);
  const state = { input: { birth, gender }, natal, luckList: getLuckPeriods(birth, gender, natal.pillars.year, natal.pillars.month),
    current: { year: Math.min(Number(date.slice(0, 4)) + 40, 2300), month: 10, day: 2, hour: 16, minute: 7, precision: "hour" } };
  const names = ["renderPanel", "renderTimelines", "timelineSection", "buildLuckTimeline", "buildYearTimeline", "buildMonthTimeline", "buildDayTimeline", "buildHourTimeline", "applyTimelineSelection", "range"];
  const context = actualAppFunctions(names, { renderBaziPanel, renderTimelineSection, colorText, colorChar, TIME_PANEL_LABELS, PRECISION_ORDER, state, panel: { innerHTML: "" }, timelineBox: { innerHTML: "" },
    annotatePillar, buildTransitFromCurrent, getDayStemBranch, getHourStemBranch, getYearStemBranch, getMonthStemBranch, solarTermDate, fromInstant, instantOf, wallDate });
  runInContext(appSource.slice(appSource.indexOf("const CITY_LONGITUDE"), appSource.indexOf("const form =")), context);
  refreshTimelineUi(context);
  return context;
}

function refreshTimelineUi(context) {
  const s = context.state;
  s.transit = buildTransitFromCurrent(s.input.birth, s.input.gender, s.current);
  s.current.luckNumber = s.transit.luck?.luckNumber || 0;
  return s.transit;
}

function timelineDataset(item) {
  return Object.fromEntries([...item.data.matchAll(/data-([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), value]));
}

function timelinePanel(context) {
  context.actual.renderPanel({ panel: { natalPillars: Object.values(context.state.natal.pillars).map((p) => annotatePillar(p, context.state.natal.pillars.day.stem)), timePillars: [] } });
  return context.panel.innerHTML.split('<table class="bazi-table">')[0];
}

const protectedFileHashes = {
  "八字/八字命理关系和解释.md": "292a031ebafafd1d9fbe578acb033576462192a0586358dba16e9f322c993f3a",
  "八字/package.json": "b151f384174a71a5bc9d3b20e789519042e613d7f68b3e060dd40eeb79702845",
  "八字/tests/calendar-boundaries.test.mjs": "f3b56f9b979cc3267d1c258236d9d46c07cb6048f7aa5c118967e7287b4e592e",
  "八字/docs/排盘口径与验收.md": "be2c1fcbb1185fdd236b285ae2e6a5613edbdbcd7c391a0c9d333925dcf1bb93",
  "八字/data/public-cases.sample.json": "016e0c7aa84b75095c522f96a789ef6197a2274572eaff99784b8e464f9bb445",
  "八字/assets/solar-terms.js": "6a459d3014b9c6d36151bcd4ffb3d4c92a18fae8da330555ddc30c2dcbe394ad",
  "八字/src/constants.js": "e9f916f0f2885fec495a4186ae5c725857b4c28ff9e613a0758d0fc73fb0c688",
  "八字/src/calendar-time.js": "c056ccdacb630f53ac5ffb6cf82d67c21ffc1c97bd790bc133498f96fa4f6805",
  "八字/src/publicCases.js": "b8243ada111c911a215afbd552223e242ace3f8972fb37773b96a53c9c498feb",
  "八字/src/styles.css": "12d987c21a7f2fc9750ac0b7c64eff75e3275ca4ce0aeb9c9b288e1c6d8f1c3f",
  "八字/src/cases.js": "03e1eabfc9e732cef9296e80f66c47e3cd7bfabafcd7e9eb9422e0ee4b7dcff7",
  "八字/src/caseStore.js": "1a619b9ffc1d973ce324252c6acbe70fb78fe576326556b92da20d33320ea0d5",
  "八字/src/calendar.js": "eeaa599f15d7f947edcfd49c248c10fc39ea79b00275989c967125938ffa59b7",
  "八字/tests/fixtures/calendar-reference.json": "30b87d72f7642bc54a137acdb2453dcb7075e3604edf2fdf890aef2f2ee58256"
};

const isMarketCsv = path => /^data\/market\/[A-Za-z0-9._:-]+\/(?:daily|monthly|(?:1d|1M)-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2})\.csv$/.test(path);

const listProjectFiles = (url, root = url) => readdirSync(url, { withFileTypes: true }).flatMap(item =>
  item.isDirectory() ? item.name === "runtime" && url.href === root.href ? [] : listProjectFiles(new URL(encodeURIComponent(item.name) + "/", url), root)
    : [new URL(encodeURIComponent(item.name), url)]);

function scopeFixture(chars, extras = [], granularity = "year") {
  const ctx = fixtureContext(chars, { effects: [], gender: "male", scopeId: granularity + ":case",
    timeRange: { id: granularity + ":case", granularity, validFrom: 100, validTo: 200 } });
  const graph = scanRelations([
    ...ctx.natalPillars.map((pillar, i) => ({ pillar, position: ["year", "month", "day", "hour"][i], layer: "natal" })),
    ...extras.map(([chars, position, period]) => ({ pillar: annotatePillar({ stem: chars[0], branch: chars[1], ganZhi: chars }, ctx.dayMaster), position, layer: "transit", period }))
  ]);
  return { ...ctx, nodes: graph.nodes, relations: graph.edges };
}

function scopeReport(date, time, target, precision) {
  const birth = resolveBirthClock(date, time, "Asia/Shanghai", "standard");
  const transit = buildTransit(resolveBirthClock(target, "18:00", "Asia/Shanghai", "standard"), birth, "male");
  transit.precision = precision;
  return buildAnalysis(transit, { birth, gender: "male" });
}

const scopeMembers = edge => [...new Set([edge.from, edge.to, ...(edge.participants || []), ...(edge.hiddenIds || [])])];

function assertScopeReferences(ctx) {
  const current = new Set([...ctx.nodes, ...ctx.relations].map(row => row.id));
  const nodes = new Set(ctx.nodes.map(n => n.id));
  for (const effect of ctx.effects) {
    const own = new Set((effect.support?.relations || []).map(e => e.id));
    const used = new Set((effect.support?.facts || []).flatMap(f => f.edgeIds));
    for (const edge of effect.support?.relations || []) {
      assert.ok(used.has(edge.id) && !ctx.relations.some(e => e.id === edge.id), effect.ruleId);
      assert.ok(scopeMembers(edge).every(id => nodes.has(id)), effect.ruleId);
    }
    for (const id of [...(effect.operands || []), ...(effect.evidence || []), ...used]) {
      assert.ok(current.has(id) || own.has(id), effect.ruleId + ": " + id);
    }
  }
}

test("日柱、时柱与十神计算稳定", () => {
  const date = parseLocalDateTime("2000-01-01", "23:30");
  assert.equal(getDayStemBranch(date).ganZhi, "戊午");
  assert.equal(getTenGod("甲", "己"), "正财");
  assert.equal(getTenGod("丁", "癸"), "七杀");
});

test("大运按月柱顺逆排布并带起止年份", () => {
  const birth = parseLocalDateTime("1990-06-15", "09:30");
  const natal = buildChart(birth);
  const list = getLuckPillars(birth, "male", natal.pillars.year, natal.pillars.month);
  assert.equal(list[0].ganZhi, "癸未");
  assert.equal(list[1].ganZhi, "甲申");
  assert.equal(list[2].ganZhi, "乙酉");
  assert.ok(list[0].startYear < list[1].startYear);
});

test("1983 样例在 2026 年仍处于丁巳大运", () => {
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  const natal = buildChart(birth);
  const list = getLuckPillars(birth, "male", natal.pillars.year, natal.pillars.month);
  const current = list.find((item) => 2026 >= item.startYear && 2026 <= item.endYear);
  const next = list.find((item) => item.startYear === 2027);
  assert.equal(current.ganZhi, "丁巳");
  assert.equal(next.ganZhi, "丙辰");
});

test("理论库与案例库满足可追溯字段", () => {
  assert.ok(THEORY_LIBRARY.length >= 8);
  for (const item of THEORY_LIBRARY) {
    assert.ok(item.source);
    assert.ok(item.rule);
    assert.ok(item.condition);
    assert.ok(item.trigger);
    assert.ok(item.output);
  }
  assert.ok(CASE_LIBRARY.length >= 3);
  for (const item of CASE_LIBRARY) {
    assert.ok(item.source);
    assert.ok(item.pillars.length === 4);
    assert.ok(item.events.length > 0);
  }
});

test("分析报告同时包含专业分析、理论和案例", () => {
  const birth = parseLocalDateTime("1955-10-28", "21:15");
  const target = parseLocalDateTime("1995-06-01", "10:00");
  const report = buildAnalysis(buildTransit(target, birth, "male"));
  assert.equal(report.professionalAnalysis.title, "专业分析");
  assert.ok(report.professionalAnalysis.sections.length >= 6);
  assert.ok(report.professionalAnalysis.sections.some((item) => item.title === "大运"));
  assert.ok(report.theories.length > 0);
  assert.ok(Array.isArray(report.cases));
  assert.ok(report.cases.every((item) => ["弱参考", "辅助校验"].includes(item.referenceLevel)));
  assert.ok(report.cases.every((item) => item.referenceReason.includes("不能替代命局推导") || item.referenceReason.includes("校验分析方向")));
});

test("点击到流月精度时不纳入流日和流时", () => {
  const birth = parseLocalDateTime("1990-06-15", "09:30");
  const transit = buildTransitFromCurrent(birth, "male", {
    luckNumber: 3,
    year: 2026,
    month: 6,
    day: 23,
    hour: 13,
    precision: "month"
  });
  const report = buildAnalysis(transit);
  assert.equal(report.summary.precision, "month");
  assert.deepEqual(report.panel.timePillars.map((item) => item.label), ["大运", "年柱", "月柱"]);
  assert.deepEqual(report.professionalAnalysis.sections.map((item) => item.title), ["格局", "喜忌", "命局", "来源分支", "大运", "流年", "流月", "总结"]);
  assert.ok(!report.professionalAnalysis.sections.some((item) => ["流日", "流时"].includes(item.title)));
});

test("地支关系表补全并按图中优先级排序", () => {
  assert.deepEqual(BRANCH_RELATION_PRIORITY.map((item) => item.type), ["三会", "三合", "六合", "六冲", "六害", "六破", "相刑"]);
  for (const type of BRANCH_RELATION_PRIORITY.map((item) => item.type)) {
    assert.ok(BRANCH_RELATION_RULES.some((item) => item.type === type));
  }
  const details = branchRelationDetails(["寅", "卯", "辰", "申"]);
  assert.equal(details[0].label, "寅卯辰三会趋向木");
  assert.ok(details.some((item) => item.label === "寅申六冲"));
  const partialPunishment = branchRelationDetails(["巳", "申"]);
  assert.ok(partialPunishment.some((item) => item.label === "巳申相刑（无恩）"));
  assert.ok(!partialPunishment.some((item) => item.label.includes("寅巳申")));
});

test("目标八字存储用于下次直接载入", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  assert.ok(html.includes("目标八字存储"));
  assert.ok(app.includes("baziSavedTargets"));
  assert.ok(app.includes("baziSavedCases"));
  assert.ok(app.includes("normalizeLegacyTarget"));
  assert.ok(app.includes("data-load-target"));
  assert.ok(app.includes("loadSavedTarget"));
});

test("公开案例库支持批量导入、统计和匹配", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const sample = readFileSync(new URL("../data/public-cases.sample.json", import.meta.url), "utf8");
  const cases = parsePublicCases(sample);
  const stats = publicCaseStats(cases);
  const matches = matchPublicCases(["官杀", "权力"], cases);
  assert.ok(html.includes("公开案例学习库"));
  assert.ok(cases.length >= 2);
  assert.equal(stats.total, cases.length);
  assert.ok(matches[0].score > 0);
  const pairs=[["structures","structureTags","月令"],["patterns","pattern","甲己化土格（滴天髓录本）"],["triggers","triggerTags","财星"],["relations","branchRelations","六冲"]];
  for(const [key,alias,value] of pairs){
    const flat={...cases[0]};delete flat.structure;
    for(const field of [key,alias]){
      const other=field===key?alias:key;
      for(const invalid of [
        {...cases[0],structure:{[other]:[value],[field]:["UNREGISTERED"]}},
        {...flat,[other]:[value],[field]:["UNREGISTERED"]},
        {...cases[0],structure:{[key]:[value]},[field]:["UNREGISTERED"]}
      ])assert.throws(()=>parsePublicCases(JSON.stringify([cases[0],invalid])), /当前范围/);
    }
    for(const invalid of [{...cases[0],structure:{[key]:[],[alias]:["UNREGISTERED"]}},{...flat,[key]:[],[alias]:["UNREGISTERED"]}]){
      assert.throws(()=>parsePublicCases(JSON.stringify([cases[0],invalid])), /当前范围/);
    }
    const valid=parsePublicCases(JSON.stringify([{...cases[0],structure:{[key]:[value],[alias]:[value]},[key]:[value],[alias]:[value]}]))[0];
    assert.deepEqual(valid.structure[key],[value]);
    const legacy={...cases[0],structure:{[key]:[value],[alias]:{toString:null}}};
    const restored=normalizePublicCase(legacy,{rejectInvalid:false});
    assert.deepEqual(restored.structure[key],[value]);
    assert.deepEqual(restored.events,cases[0].events);
    assert.throws(()=>parsePublicCases(JSON.stringify([cases[0],legacy])));
  }
});

test("藏干按上中下固定槽位显示", () => {
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.ok(app.includes("renderBaziPanel"));
  assert.ok(readFileSync(new URL("../src/bazi-panel.js", import.meta.url), "utf8").includes("fixedHiddenSlots"));
  assert.ok(css.includes("grid-template-rows: repeat(3"));
});

test("大运按整段真实组合复核，不套用五年主事", () => {
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  const transit = buildTransitFromCurrent(birth, "male", {
    luckNumber: 4,
    year: 2026,
    month: 6,
    day: 23,
    hour: 13,
    precision: "year"
  });
  const report = buildAnalysis(transit);
  const luck = report.professionalAnalysis.sections.find((item) => item.title === "大运");
  assert.ok(!luck.professional.includes("当前主事"));
  const context = report.summary.stageContexts.find((s) => s.key === "luck").scope.analysisContext;
  assert.ok(context.nodes.some((n) => n.position === "luck" && n.role === "stem"));
  assert.ok(context.nodes.some((n) => n.position === "luck" && n.role === "branch"));
  assert.ok(luck.professional.includes("本层"));
  assert.ok(luck.professional.includes("组合"));
});

test("页面只保留命理论断而不显示旧分析标题", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  assert.ok(html.includes("命理论断"));
  assert.ok(html.includes("import(`./src/app.js?v=${Date.now()}`)"));
  assert.ok(!html.includes("import `./src/app.js"));
  assert.ok(!app.includes("术语分析"));
  assert.ok(!app.includes("通俗讲解"));
});

test("案例按结构命中分为弱参考和辅助校验", () => {
  const matches = matchCases({
    tags: ["官杀", "权力", "竞争"],
    structure: {
      structures: ["月令"],
      pattern: "",
      triggers: ["官杀"],
      relations: ["六冲"]
    }
  });
  assert.equal(matches[0].referenceLevel, "弱参考");
  assert.deepEqual(matches[0].structureHits, ["岁运触发", "关键地支关系"]);
  assert.equal(matches[0].materialVerified, false);
  const weak = matchCases(["财星"]);
  assert.ok(weak.every((item) => item.referenceLevel === "弱参考"));
});

test("公开案例匹配保留导入格式并返回分级", () => {
  const sample = readFileSync(new URL("../data/public-cases.sample.json", import.meta.url), "utf8");
  const cases = parsePublicCases(sample);
  const [match] = matchPublicCases({
    tags: ["官杀", "权力"],
    structure: {
      structures: ["月令"],
      pattern: "",
      triggers: ["官杀"],
      relations: ["六冲"]
    }
  }, cases);
  assert.ok(match.referenceLevel);
  assert.ok(Array.isArray(match.structureHits));
  assert.equal(publicCaseStats(cases).total, cases.length);
});

test("理论依据只展示正文实际使用项", () => {
  const birth = parseLocalDateTime("1990-06-15", "09:30");
  const report = buildAnalysis(buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male"));
  const ids = report.theories.map((item) => item.id);
  const text = report.professionalAnalysis.sections.map((item) => `${item.professional}\n${item.plain}`).join("\n");
  if (ids.includes("regulating")) assert.ok(text.includes("调候"));
  if (ids.includes("case-depth")) assert.ok(report.cases.length > 0);
  assert.ok(!THEORY_LIBRARY.some((item) => /正式参考/.test(`${item.rule}${item.output}`)));
});

test("页面岁运链路与同一实际时点全年一致", () => {
  const birth = parseLocalDateTime("1990-06-15", "09:30");
  const target = parseLocalDateTime("2026-02-01", "13:00");
  const direct = buildTransit(target, birth, "male");
  const selected = buildTransitFromCurrent(birth, "male", {
    luckNumber: direct.luck.luckNumber,
    year: 2026,
    month: 2,
    day: 1,
    hour: 13,
    precision: "hour"
  });
  assert.deepEqual(
    [selected.year.ganZhi, selected.month.ganZhi, selected.day.ganZhi, selected.hour.ganZhi],
    ["乙巳", "己丑", "丙午", "乙未"]
  );
  for (let month = 1; month <= 12; month += 1) {
    const maxDay = new Date(2026, month, 0).getDate();
    for (let day = 1; day <= maxDay; day += 1) {
      const date = new Date(2026, month - 1, day, 13, 0, 0, 0);
      const expected = buildTransit(date, birth, "male");
      const actual = buildTransitFromCurrent(birth, "male", {
        luckNumber: expected.luck.luckNumber,
        year: 2026,
        month,
        day,
        hour: 13,
        precision: "hour"
      });
      assert.equal(actual.year.ganZhi, expected.year.ganZhi);
      assert.equal(actual.month.ganZhi, expected.month.ganZhi);
    }
  }
});

test("增加下级精度不改变上级阶段结果", () => {
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  const current = { luckNumber: 4, year: 2026, month: 6, day: 23, hour: 13 };
  const precisions = ["luck", "year", "month", "day", "hour"];
  const reports = Object.fromEntries(precisions.map((precision) => [
    precision,
    buildAnalysis(buildTransitFromCurrent(birth, "male", { ...current, precision }))
  ]));
  const stageRequirements = {
    大运: precisions,
    流年: precisions.slice(1),
    流月: precisions.slice(2),
    流日: precisions.slice(3)
  };
  for (const [title, availablePrecisions] of Object.entries(stageRequirements)) {
    const sections = availablePrecisions.map((precision) => reports[precision].professionalAnalysis.sections.find((item) => item.title === title));
    for (const section of sections.slice(1)) assert.deepEqual(section, sections[0]);
  }
});

test("真太阳时按 NOAA 均时差与中国标准时修正", () => {
  const samples = [
    ["1983-09-18", "16:00", 120.1551, 6.4594],
    ["2026-02-01", "13:00", 120, -13.1767],
    ["2024-11-03", "23:00", 116.4074, 1.9796]
  ];
  for (const [date, time, longitude, expectedOffset] of samples) {
    const original = parseLocalDateTime(date, time);
    const adjusted = applyChinaTrueSolarTime(original, longitude);
    const offset = (adjusted - original) / 60000;
    assert.ok(Math.abs(offset - expectedOffset) <= 0.1);
    assert.ok(Number.isFinite(equationOfTimeMinutes(original)));
  }
  const crossed = applyChinaTrueSolarTime(parseLocalDateTime("2026-02-01", "00:05"), 73.5);
  assert.equal(crossed.getDate(), 31);
});

test("均时差完整使用小时分钟和秒数", () => {
  const samples = [
    [new Date(2026, 11, 15, 23, 59, 0), 120, 4.701826948, 4.701826948],
    [new Date(1983, 8, 18, 16, 30, 0), 120.1551, 5.846800462, 6.467200462],
    [new Date(2024, 10, 3, 23, 45, 30), 116.4074, 16.349052101, 1.978652101]
  ];
  for (const [date, longitude, expectedEquation, expectedOffset] of samples) {
    const equation = equationOfTimeMinutes(date);
    assert.ok(Math.abs(equation - expectedEquation) <= 0.000001);
    assert.ok(Math.abs(equation + 4 * longitude - 60 * 8 - expectedOffset) <= 0.000001);
    const adjusted = applyChinaTrueSolarTime(date, longitude);
    assert.ok(Math.abs((adjusted - date) / 60000 - expectedOffset) <= 1 / 60000);
  }
  assert.notEqual(
    equationOfTimeMinutes(new Date(2026, 11, 15, 23, 0, 0)),
    equationOfTimeMinutes(new Date(2026, 11, 15, 23, 59, 0))
  );
});

test("每个核心判断绑定规则且理论集合双向一致", () => {
  const report = buildAnalysis(buildTransit(
    parseLocalDateTime("2026-06-23", "13:00"),
    parseLocalDateTime("1983-09-18", "16:00"),
    "male"
  ));
  const ruleIds = new Set();
  for (const section of report.professionalAnalysis.sections) {
    section.ruleIds.forEach((id) => ruleIds.add(id));
  }
  assert.deepEqual(new Set(report.theories.map((item) => item.id)), ruleIds);
  for (const item of report.theories) {
    assert.ok(["exact", "general"].includes(item.sourceLevel));
    assert.equal(typeof item.sourceDetail, "string");
  }
});

test("案例必须同时满足结构和资料门槛才能辅助校验", () => {
  const verifiedText = JSON.stringify([{
    name: "核验案例",
    birth: "1980-01-01 12:00",
    pillars: ["庚申", "戊子", "甲子", "庚午"],
    events: ["事业调整", "职位变化"],
    tags: ["官杀"],
    source: "核验资料",
    sourceDetail: "https://example.com/source",
    sourceVerified: true,
    birthTimeVerified: true,
    eventsVerified: true,
    eventYears: [2010, 2015],
    structures: ["月令"],
    patterns: [],
    triggers: ["官杀"],
    branchRelations: ["六冲"]
  }]);
  const cases = parsePublicCases(verifiedText);
  const analysis = {
    tags: ["官杀"],
    structure: {
      structures: ["月令"],
      pattern: "",
      triggers: ["官杀"],
      relations: ["六冲"]
    }
  };
  assert.equal(matchPublicCases(analysis, cases)[0].referenceLevel, "辅助校验");
  assert.equal(matchPublicCases(["官杀", "事业", "六冲"], cases)[0].referenceLevel, "弱参考");
  const unverified = parsePublicCases(verifiedText.replace('"sourceVerified":true', '"sourceVerified":false'));
  assert.equal(matchPublicCases(analysis, unverified)[0].referenceLevel, "弱参考");
});

test("导入内容按纯文本展示并对错误输入给出反馈", () => {
  const malicious = parsePublicCases(JSON.stringify([{
    name: "<img onerror=alert(1)>",
    birth: "2000-01-01 12:00",
    pillars: ["<script>", "乙丑", "丙寅", "丁卯"],
    events: ["<b>事件</b>"],
    tags: ["<i>标签</i>"],
    source: "<a>来源</a>"
  }]))[0];
  assert.equal(malicious.pillars[0], "<script>");
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  assert.ok(app.includes("item.pillars.map(escapeHtml)"));
  assert.equal(malicious.events[0], "<b>事件</b>");
  assert.ok(!app.includes("${item.events"));
  assert.ok(app.includes("String(value).replace"));
  assert.ok(app.includes("导入失败："));
  assert.throws(() => parsePublicCases("{"));
  assert.throws(() => parsePublicCases(JSON.stringify([malicious, { ...malicious, unknownStructure: ["未登记"] }])));
  assert.throws(() => parsePublicCases(JSON.stringify([{ ...malicious, structure: null }])));
});

test("原61项登记保持，新增本命条款限于冻结清单", () => {
  const allowed = new Set(["F01","F02","F03","F04","F05",...Array.from({length:10},(_,i)=>"T"+String(i+1).padStart(2,"0")),
    "G01","G02","G03","G04","G05","G12","G13",...Array.from({length:12},(_,i)=>"D"+String(i+1).padStart(2,"0")),...Array.from({length:24},(_,i)=>"D"+String(i+14).padStart(2,"0")),"C01","C05","K12"]);
  assert.deepEqual(new Set(RULE_REGISTRY.filter(r=>r.category!=="natalJudgment").map(r=>r.id)),allowed);
  assert.equal(RULE_REGISTRY.filter(r=>r.category==="natalJudgment").length,334);
  assert.equal(new Set(sourceRules().map(r=>r.id)).size,sourceRules().length);
  assert.deepEqual(RULE_REGISTRY.find(r=>r.id==="K12").variants.map(r=>r.id),["K12-DTS-HUA1","K12-DTS-HUA3"]);
  for(const r of sourceRules()) assert.ok(r.sourceId && r.sourceVersion && r.localReference);
});

test("调候入口只索引已核细则，不独立生成效果", () => {
  for(const r of REGULATING_ENTRIES){
    assert.match(r.id,/^H02-QT-[甲乙丙丁戊己庚辛壬癸]-[子丑寅卯辰巳午未申酉戌亥]$/);
    assert.ok(!r.when && r.text && r.resources);
    const details=REGULATING_DETAILS.filter(d=>d.id.startsWith(r.id+"-R"));
    assert.ok(details.length);
    const content=details.map(d=>[d.condition,d.result,d.note,JSON.stringify(d.when)].join(" ")).join(" ");
    assert.ok([...r.resources].every(c=>content.includes(c)), r.id);
  }
  for(const r of REGULATING_DETAILS)assert.ok(REGULATING_ENTRIES.some(e=>r.id.startsWith(e.id+"-R")));
});

test("T7—T8 基础配对及原三值求值", () => {
  const combos = scanRelations([relationEntry("甲", "子", "year"), relationEntry("己", "丑", "day")]);
  const effects = buildDefaultEffects(combos);
  assert.ok(effects.some((item) => item.relation === "天干五合" && item.status === "EFFECTIVE"));
  assert.ok(effects.some((item) => item.relation === "六合"));
  assert.equal(new Set(effects.map((item) => item.effectKey)).size, effects.length);
  assert.ok(combos.edges.some((edge) => edge.type === "五行" && edge.kind === "control"));
  assert.ok(combos.edges.some((edge) => edge.type === "天干五合"));
  const wuWei = scanRelations([relationEntry("丙", "午", "year"), relationEntry("丁", "未", "day")]);
  const wuWeiEffects = buildDefaultEffects(wuWei);
  assert.ok(wuWeiEffects.some((item) => item.relation === "六合"));
  assert.equal(evaluateCondition({ all: [{ kind: "flag", id: "missing" }, { kind: "always" }] }, {}), "UNKNOWN");
});

test("合法五合、六合、六冲可并存，配对不直接判成格", () => {
  const graph=scanRelations([relationEntry("甲","子","year"),relationEntry("丙","午","day"),relationEntry("己","丑","month")]);
  for(const type of ["天干五合","六合","六冲"])assert.ok(graph.edges.some(e=>e.type===type));
  const pairs=scanRelations([relationEntry("甲","子","year"),relationEntry("己","丑","day"),relationEntry("己","卯","month")]);
  assert.equal(pairs.edges.filter(e=>e.type==="天干五合").length,2);
});

test("T01 单参数兼容，缺上下文只影响依赖规则", () => {
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  const transit = buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male");
  const old = buildAnalysis(transit), withContext = sampleReport();
  assert.deepEqual(old.summary.relationGraph, withContext.summary.relationGraph);

});

test("T02 性别事实和出生节段与查看日期分别处理", () => {
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  const transit = buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male");
  const male = sampleReport().summary.natalContext;
  const female = buildAnalysis(transit, { birth, gender: "female" }).summary.natalContext;
  const later = buildAnalysis(buildTransit(parseLocalDateTime("2027-08-25", "09:00"), birth, "male"), { birth, gender: "male" }).summary.natalContext;
  assert.deepEqual(male, later);
  assert.deepEqual(male.nodes, female.nodes);
  assert.equal(male.gender,"male"); assert.equal(female.gender,"female");
});

test("T03 同字异位和实际期间身份不合并", () => {
  const entries = [relationEntry("甲", "子", "year"), relationEntry("甲", "子", "day")];
  const g = scanRelations(entries);
  assert.notEqual(g.nodes[0].id, g.nodes[3].id);
  const a = scanRelations([...entries, relationEntry("甲", "子", "month", "transit", "2026-m1")]);
  const b = scanRelations([...entries, relationEntry("甲", "子", "month", "transit", "2026-m2")]);
  assert.notEqual(a.nodes.find((n) => n.layer === "transit").id, b.nodes.find((n) => n.layer === "transit").id);
  assert.deepEqual(a.nodes.filter((n) => n.layer === "natal"), g.nodes);
  const born = parseLocalDateTime("1983-09-18", "16:00");
  const late = buildTransit(parseLocalDateTime("2026-06-23", "23:30"), born, "male");
  const early = buildTransit(parseLocalDateTime("2026-06-24", "00:30"), born, "male");
  const l = buildAnalysis(late), e = buildAnalysis(early);
  assert.notEqual(l.panel.timePillars.at(-1).period, e.panel.timePillars.at(-1).period);
});

test("自刑须有两个真实地支，藏干归属保持", () => {
  const one=scanRelations([relationEntry("甲","辰")]);
  assert.ok(!one.edges.some(e=>e.type==="自刑"));
  const two=scanRelations([relationEntry("甲","辰"),relationEntry("戊","辰","day")]);
  assert.ok(two.edges.some(e=>e.type==="自刑"&&e.participants.length===2));
  assert.ok(two.nodes.filter(n=>n.role==="hidden").every(n=>two.nodes.some(b=>b.id===n.owner&&b.role==="branch")));
});

test("T05 完整支局与缺支分别处理，摘要与图共享组合且排序完整", () => {
  const g = scanRelations([relationEntry("甲", "申"), relationEntry("庚", "申", "month"), relationEntry("丙", "子", "day"), relationEntry("戊", "辰", "hour")]);
  assert.equal(new Set(g.edges.filter((e) => e.type === "三合").map((e) => e.group)).size, 2);
  assert.ok(g.edges.every(e=>allowedTypes.has(e.type)));
  const full = branchRelationDetails(["申", "子", "辰"], g);
  assert.ok(full.some((r) => r.type === "三合"));
  assert.ok(!branchRelationDetails(["申","子"]).some(r=>r.type==="三合"));
  assert.ok(!branchRelationDetails(["申","辰"]).some(r=>r.type==="三合"));
  for (const parts of [["寅", "卯"], ["寅", "辰"], ["辰", "辰"], ["寅", "巳", "申"]]) assert.ok(branchRelationDetails(parts).every((r) => Number.isFinite(r.rank)));
  assert.ok(BRANCH_RELATION_PRIORITY.every((r) => !/暗损|迁移|内耗/.test(r.rule)));
});

test("藏干和十神使用真实节点，日干不冒充外来十神", () => {
  assert.equal(HIDDEN_STEMS.午.includes("乙"),false);
  const actual=buildNatalContext({natalPillars:pillarsOf(["癸亥","辛酉","己酉","壬申"]),dayMaster:"己"});
  assert.ok(!buildDefaultEffects({nodes:actual.nodes,edges:actual.relations}).some(e=>e.relation==="十神角色"&&e.target==="natal:day:stem"));
});

test("合法柱强校验，五合与生克仅追溯对应基础规则", () => {
  const illegal=relationEntry("甲","丑");illegal.pillar.index=0;
  assert.throws(()=>scanRelations([illegal]),/六十甲子/);
  const pair=scanRelations([relationEntry("甲","子"),relationEntry("己","丑","day")]);
  const combined=buildDefaultEffects(pair).find(e=>e.relation==="天干五合");
  assert.deepEqual(combined.ruleIds,["G01"]);
  assert.ok(combined.evidence.every(id=>pair.edges.some(e=>e.id===id)));
  const paths=buildDefaultEffects(scanRelations([relationEntry("甲","子"),relationEntry("戊","辰","day"),relationEntry("丙","午","hour")]));
  assert.ok(paths.some(e=>e.ruleIds.includes("G12")));assert.ok(paths.some(e=>e.ruleIds.includes("G13")));
});

test("T08 三值字符串、空集、循环和同源多目标实例", () => {
  for (const [value, expected] of [[true, "TRUE"], [false, "FALSE"], ["TRUE", "TRUE"], ["FALSE", "FALSE"], ["UNKNOWN", "UNKNOWN"], [null, "UNKNOWN"], [undefined, "UNKNOWN"]]) assert.equal(evaluateCondition({ kind: "flag", id: "a" }, { flags: { a: value } }), expected);
  assert.equal(evaluateCondition({ all: [] }), "TRUE"); assert.equal(evaluateCondition({ any: [] }), "FALSE");
  assert.equal(evaluateCondition({ not: { kind: "flag", id: "a" } }), "UNKNOWN");
  assert.equal(evaluateCondition({ kind: "stem_present", char: "甲" }, { stems: new Set(), scanComplete: false }), "UNKNOWN");
  const rules = [{ id: "a", when: { not: { kind: "rule", id: "b" } } }, { id: "b", when: { not: { kind: "rule", id: "a" } } }];
  assert.deepEqual(evaluateRuleGraph(rules), { a: "UNKNOWN", b: "UNKNOWN" }); assert.deepEqual(evaluateRuleGraph(rules), evaluateRuleGraph([...rules].reverse()));

});

test("T09 五合六合只记录原表配对", () => {
  for (const [a, b, expected] of [["甲子", "己丑", "土"], ["乙丑", "庚午", "金"], ["丙寅", "辛卯", "水"], ["丁卯", "壬辰", "木"], ["戊辰", "癸巳", "火"]]) {
    const g = scanRelations([relationEntry(a[0], a[1]), relationEntry(b[0], b[1], "day")]);
    assert.ok(g.edges.some((e) => e.type === "天干五合" && e.element === expected));
  }
  for (const [a, b, expected] of [["甲子", "乙丑", "土"], ["甲寅", "乙亥", "木"], ["乙卯", "甲戌", "火"], ["甲辰", "乙酉", "金"], ["乙巳", "甲申", "水"], ["甲午", "乙未", "土"]]) {
    const g = scanRelations([relationEntry(a[0], a[1]), relationEntry(b[0], b[1], "day")]);
    assert.ok(g.edges.some((e) => e.type === "六合" && e.element === expected));
  }
});

test("T14 原文可算的透取和成格配合确实求值，未知仅传给相关项", () => {
  const base = fixtureContext(["戊子", "戊辰", "甲寅", "癸亥"]);
  const contract = (target, phase, status = "EFFECTIVE") => ({ effectKey: `${target}-${phase}`, sourceId: "滴天髓", sourceVersion: "影印对照录文", hypothesisId: "default", branchId: "two-targets", kind: "derived", category: "patternFacts", patternPhase: phase, ruleId: "K12-DTS-HUA1", ruleIds: ["K12-DTS-HUA1"], ruleSet: "K12", target, roles: { target }, conditionResults: { 本源取格资格: "TRUE" }, formation: status === "UNRESOLVED" ? "UNKNOWN" : "TRUE", status, missing: status === "UNRESOLVED" ? ["本目标条件未决"] : [] });
  base.effects = [contract("natal:year:stem", "FORMED"), contract("natal:month:stem", "DAMAGED"), contract("natal:year:stem", "RESCUED")];
  let branch = classifyBranches(base).find((b) => b.id === "two-targets");
  assert.equal(branch.targetResults.find((t) => t.target === "natal:year:stem").patternResult, "FORMED");
  assert.equal(branch.targetResults.find((t) => t.target === "natal:month:stem").patternResult, "DAMAGED");
  base.effects.push(contract("natal:year:stem", "DAMAGED", "UNRESOLVED"));
  branch = classifyBranches(base).find((b) => b.id === "two-targets");
  assert.equal(branch.targetResults.find((t) => t.target === "natal:year:stem").patternResult, "UNRESOLVED");
  base.branches = classifyBranches(base);
  const A = base.effects[0], B = base.effects[1];
  assert.equal(targetPatternResult(base,A),"UNRESOLVED");
  assert.equal(targetPatternResult(base,B),"DAMAGED");
  const native = {...A,effectKey:"native-a",ruleId:"K12-DTS-HUA1",status:"EFFECTIVE",formation:"TRUE"};
  const pending = {...native,effectKey:"native-b",target:"natal:month:stem",status:"UNRESOLVED",formation:"UNKNOWN"};
  const exact = {id:native.branchId,sourceId:native.sourceId,sourceVersion:native.sourceVersion,ruleSet:native.ruleSet,hypothesisId:native.hypothesisId,
    effects:[native,pending],targetResults:[],patternResult:"FORMED"};
  assert.equal(targetPatternResult({branches:[exact]},native),"FORMED");
  assert.equal(targetPatternResult({branches:[exact]},pending),null);
  for(const field of ["sourceId","sourceVersion","ruleSet","hypothesisId","target"])assert.notEqual(targetPatternResult({branches:[exact]},{...native,[field]:"different"}),"FORMED");
  const transformation = fixtureContext(["丙午", "己丑", "甲子", "丁卯"]);
  assert.equal(evaluateSourceRules(transformation, [sourceRule("K12-DTS-HUA1")])[0].status, "EFFECTIVE");
  assert.equal(evaluateSourceRules(fixtureContext(["壬午", "己丑", "甲子", "丁卯"]), [sourceRule("K12-DTS-HUA1")])[0].status, "NOT_APPLICABLE");
  assert.equal(evaluateSourceRules(fixtureContext(["甲寅","丙午","戊子","癸巳"]),[sourceRule("K12-DTS-HUA3")])[0].status,"EFFECTIVE");
  assert.equal(evaluateSourceRules(fixtureContext(["戊寅","丙午","戊子","癸巳"]),[sourceRule("K12-DTS-HUA3")])[0].status,"NOT_APPLICABLE");
});

test("T15 调候明藏、出生节段和另癸分别核", () => {
  for (const hour of ["戊午", "壬午"]) {
    const unverified = buildNatalContext({ natalPillars: pillarsOf(["辛巳", "丙寅", "癸未", hour]), dayMaster: "癸" });
    assert.equal(unverified.regulatingEntry, null);
    assert.ok(unverified.relations.some(e => e.type === "三会" && e.element === "火" && e.complete));
    assert.equal(unverified.effects.filter(e => e.sourceId === "穷通宝鉴" && e.category !== "natalJudgment" && e.status === "EFFECTIVE").length, 0);
  }
  for (const chars of [["癸未", "乙卯", "甲戌", "丁卯"], ["丁巳", "庚申", "甲辰", "癸酉"], ["癸卯", "甲寅", "庚戌", "丙戌"], ["丙午", "丙申", "丁酉", "丙午"]]) {
    const checked = buildNatalContext({ natalPillars: pillarsOf(chars), dayMaster: chars[2][0] });
    assert.equal(checked.regulatingEntry, null);
    assert.equal(checked.effects.filter(e => e.sourceId === "穷通宝鉴" && e.category !== "natalJudgment" && e.status === "EFFECTIVE").length, 0);
  }
  const selfIsNotOther = fixtureContext(["辛酉", "甲戌", "癸巳", "丙辰"]);
  assert.equal(evaluateSourceRules(selfIsNotOther, [sourceRule("H02-QT-癸-戌-R01")])[0].formation, "FALSE");
  const base = ["丙寅", "癸酉", "乙亥", "丁丑"];
  const rule = sourceRule("H02-QT-乙-酉-R02"); const boundary = instantOf(solarTermDate(1983, 17));
  for (const [delta, expected] of [[-1, "FALSE"], [0, "FALSE"], [1, "TRUE"]]) {
    const ctx = fixtureContext(base, { birth: fromInstant(boundary + delta) });
    const effect = evaluateSourceRules(ctx, [rule])[0];
    assert.equal(effect.formation, expected);
  }
  const h = sampleReport().summary.regulatingEntry;
  assert.deepEqual(h.presentResources, []); assert.deepEqual(h.missingResources, ["丙", "丁"]);
  assert.ok(sampleReport().summary.branchResults.regulating.some((r) => r.effectStatus === "所选条件不成立"));
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  assert.ok(!app.includes("所选细则匹配"));
  assert.ok(sampleReport().professionalAnalysis.sections.find(s => s.title === "喜忌").professional.includes("所列用字"));
});

test("T20 案例只取同源已成分支，未决不进入", () => {
  const branch={id:"a",sourceId:"滴天髓",sourceVersion:"本地所引录文",ruleSet:"K12",status:"ACTIVE",patternResult:"FORMED",patternName:"甲己化土格（滴天髓录本）",structures:[]};
  const selected=selectCaseProjection({branches:[branch],triggers:["官杀"],relations:["六冲"]});
  assert.deepEqual(selected.structures,[]);
  assert.equal(selected.pattern,branch.patternName);
  assert.equal(selectCaseProjection({branches:[{...branch,status:"UNRESOLVED"}]}).pattern,"");
  assert.equal(selectCaseProjection({branches:[branch,{...branch,id:"b",patternName:"戊癸化火格（滴天髓录本）"}]}).branchId,null);
  assert.strictEqual(sampleReport().summary.caseStructure,sampleReport().summary.caseProjection);
  assert.equal(sampleReport().summary.caseProjection.pattern,"");
});

test("T21 仅显示顺序变化不算差异，查看日期变化只重算岁运", () => {
  const old = { nodes: [{ id: "a" }, { id: "b" }], relations: [], effects: [{ effectKey: "x", evaluationId: "old", status: "EFFECTIVE", evidence: ["a", "b"] }] };
  const changed = { ...old, nodes: [...old.nodes].reverse(), effects: [{ ...old.effects[0], evaluationId: "new", evidence: ["b", "a"] }] };
  assert.deepEqual(diffAnalysisContexts(old, changed).changedEffects, []);
  const birth = parseLocalDateTime("1983-09-18", "16:00");
  const next = buildAnalysis(buildTransit(parseLocalDateTime("2026-07-24", "13:00"), birth, "male"), { birth, gender: "male" });
  assert.deepEqual(sampleReport().summary.natalContext, next.summary.natalContext);
  assert.notDeepEqual(sampleReport().summary.relationGraph, next.summary.relationGraph);
});

test("T22 补局字仅在同一截面参与，退出后恢复原局缺局", () => {
  const entries = [relationEntry("甲", "申"), relationEntry("戊", "辰", "day")];
  const before = scanRelations(entries), during = scanRelations([...entries, relationEntry("丙", "子", "month", "transit", "month-one")]);
  const after = scanRelations([...entries, relationEntry("丁", "丑", "month", "transit", "month-two")]);
  assert.ok(!before.edges.some((e) => e.type === "三合")); assert.ok(during.edges.some((e) => e.type === "三合"));
  assert.ok(!after.edges.some((e) => e.type === "三合")); assert.ok(after.edges.every(e=>allowedTypes.has(e.type)));
  assert.ok(!after.nodes.some((n) => n.period === "month-one"));
});

test("T27 所有正文及其依赖引用均解析到唯一的本地条款", () => {
  const report = sampleReport();
  const used = new Set(report.professionalAnalysis.sections.flatMap((s) => s.ruleIds));
  assert.deepEqual(new Set(report.theories.map((t) => t.id)), used);
  const doc = readFileSync(new URL("../命理关系的规则和论断.md", import.meta.url), "utf8");
  for (const theory of report.theories) {
    assert.equal(theory.sourceLevel, "general"); assert.ok(theory.localReference.includes("命理关系的规则和论断.md#"));
    assert.ok(doc.includes(theory.id) || theory.sourceKind === "source_example");
    assert.ok(theory.sourceKind);
    if(sourceRule(theory.id)?.category==="natalJudgment") {assert.equal(theory.sourceDetail,sourceRule(theory.id).sourceDetail);assert.ok(theory.sourceDetail.includes("已核指定底本"));}
    else assert.ok(theory.sourceDetail.includes("未作逐字校勘"));
  }
});

test("T29 所有动态报告、理论和历史摘要文本按纯文本输出", () => {
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8") + readFileSync(new URL("../src/bazi-panel.js", import.meta.url), "utf8");
  for (const expression of ["title", "item.text", "relation.text"]) assert.ok(app.includes(`escapeHtml(${expression})`), expression);
  assert.ok(app.includes('"<": "&lt;"')); assert.ok(app.includes('">": "&gt;"'));
  assert.ok(!app.includes("${section.professional}"));
});

test("T32 穷举3600组合法双柱及完整多支，保留关系可达且身份闭合", () => {
  const legal=Array.from({length:60},(_,i)=>padGanZhi(i)),seen=new Set();
  for(const a of legal)for(const b of legal){
    const g=scanRelations([relationEntry(a[0],a[1]),relationEntry(b[0],b[1],"day")]);
    for(const edge of g.edges){assert.ok(allowedTypes.has(edge.type));seen.add(edge.type);assert.ok([edge.from,edge.to,...(edge.participants||[])].every(id=>g.nodes.some(n=>n.id===id)));}
    const effects=buildDefaultEffects(g);
    assert.equal(new Set(effects.map(e=>e.effectKey)).size,effects.length);
    assert.ok(effects.every(e=>e.ruleIds.every(id=>sourceRules().some(r=>r.id===id))));
  }
  for(const chars of [["甲寅","乙巳","庚申","壬午"],["甲辰","戊辰","庚午","壬子"],["甲寅","乙卯","戊辰","壬午"],["甲申","丙子","戊辰","壬午"]]){
    const ctx=fixtureContext(chars);for(const edge of ctx.relations){seen.add(edge.type);assert.ok(allowedTypes.has(edge.type));}
    assert.deepEqual(scanBranchRelations(ctx.nodes),ctx.relations.filter(e=>e.family==="地支"));
  }
  assert.deepEqual(seen,allowedTypes);
});

test("T38 原局无需时间对象即可算，五精度保持且童限不伪造大运", () => {
  const ctx = buildNatalContext({ natalPillars: pillarsOf(["癸亥", "辛酉", "己酉", "壬申"]), dayMaster: "己", gender: "male" });
  assert.ok(ctx.nodes.every((n) => n.layer === "natal"));
  const birth = parseLocalDateTime("1983-09-18", "16:00"), transit = buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male");
  assert.throws(() => buildAnalysis({ ...transit, year: null }), /缺少流年/);
  assert.throws(() => buildAnalysis({ ...transit, precision: "natal" }), /五种精度/);
  const child = buildAnalysis(buildTransit(birth, birth, "male")); assert.ok(child.panel.timePillars.every((p) => p.stageKey !== "luck"));
  assert.throws(() => buildNatalContext({ natalPillars: pillarsOf(["乙卯", "丙辰", "丙午", "癸卯"]), dayMaster: "甲" }), /日主与日柱/);
  const unknownGender = buildAnalysis(transit, { gender: "unselected", birth });
  assert.equal(unknownGender.summary.natalContext.gender, undefined);
  assert.ok(unknownGender.summary.stageContexts.every((s) => s.scope.analysisContext.gender === undefined));
});

test("UI01 出生黑条只显示已生成记录的性别、公历小时和真实农历时辰", () => {
  const c = timelineUi();
  const html = timelinePanel(c);
  assert.match(html, /gender-badge">男</);
  assert.match(html, /公历：1983年9月18日 16时/);
  assert.match(html, /农历：1983年八月十二 申时/);
  assert.equal((html.match(/<p>/g) || []).length, 2);
  assert.doesNotMatch(html, /出生记录|排盘时刻|出生地|所选时刻|起运|虚岁|16:00/);
  c.form = { elements: { birthDate: { value: "2000-01-01" }, birthTime: { value: "00:00" } } };
  assert.equal(timelinePanel(c), html);
  assert.match(timelinePanel(timelineUi("1983-09-18", "16:00", "female")), /gender-badge">女</);
  assert.ok(!readFileSync(new URL("../index.html", import.meta.url), "utf8").includes("八字面板"));
});

test("UI02 出生分钟、夏令时和真太阳时跨日只影响既有计算，黑条保留记录钟面", () => {
  for (const [date, time, zone, basis, longitude] of [
    ["1990-06-15", "09:37", "Asia/Shanghai", "civil", null],
    ["1983-09-18", "00:15", "Asia/Shanghai", "standard", 75],
    ["1983-09-18", "23:59", "America/New_York", "standard", null]
  ]) {
    const c = timelineUi(date, time, "male", zone, basis);
    if (longitude !== null) c.state.input.birth = applyChinaTrueSolarTime(c.state.input.birth, longitude);
    const before = JSON.stringify(c.state.input.birth);
    const pillars = JSON.stringify(buildChart(c.state.input.birth).pillars);
    const html = timelinePanel(c);
    const [y, m, d] = date.split("-").map(Number);
    assert.ok(html.includes(`公历：${y}年${m}月${d}日 ${Number(time.slice(0, 2))}时`));
    assert.equal(c.state.input.birth.birthClock.recorded.getMinutes(), Number(time.slice(3)));
    assert.equal(JSON.stringify(c.state.input.birth), before);
    assert.equal(JSON.stringify(buildChart(c.state.input.birth).pillars), pillars);
    if (basis === "civil") assert.equal(c.state.input.birth.getHours(), 8);
    if (longitude !== null) assert.equal(c.state.input.birth.getDate(), 17);
  }
});

test("UI03 大运显示起始年，流年年份在上年龄在下，保留干支与辅助信息", () => {
  const c = timelineUi();
  const luck = c.actual.buildLuckTimeline("己");
  assert.equal(luck[0].top, 1983);
  assert.equal(luck[1].top, 1987);
  assert.ok(luck.every((x) => x.sub === ""));
  const html = c.actual.timelineSection("大运", luck, "luck");
  assert.doesNotMatch(html, /童限|虚岁|日起|至\d|出生起|timeline-year/);
  assert.ok(html.includes("小运<br><small>尚未交大运"));
  assert.ok(html.includes("庚") && html.includes("伤官"));
  c.state.current.luckNumber = 0;
  const years = c.actual.buildYearTimeline("己");
  assert.equal(years[0].top, 1983);
  assert.equal(years[1].top, 1984);
  assert.equal(years[0].sub, "0岁");
  assert.equal(years[1].sub, "1岁");
  const yearHtml = c.actual.timelineSection("流年", years, "year");
  assert.ok(yearHtml.indexOf('class="timeline-age">1983') < yearHtml.indexOf('class="timeline-year">0岁'));
  assert.doesNotMatch(yearHtml, /本年满|周岁/);
  assert.doesNotMatch(c.actual.timelineSection("流年", years, "year"), /虚岁|参考|交界年分段/);
  const short = timelineUi("1990-02-03", "12:00", "female");
  for (const x of short.actual.buildLuckTimeline("己")) {
    const p = short.state.luckList.find((l) => l.luckNumber === Number(timelineDataset(x).luckNumber));
    assert.equal(x.top, p.startYear);
  }
});

test("UI04 五精度25格统一限制黑底，返回上级不残留下级选中", () => {
  const c = timelineUi();
  Object.assign(c.state.current, { year: 2026, month: 10, day: 2 }); refreshTimelineUi(c);
  const order = ["luck", "year", "month", "day", "hour"];
  const builders = ["buildLuckTimeline", "buildYearTimeline", "buildMonthTimeline", "buildDayTimeline", "buildHourTimeline"];
  for (const [i, precision] of order.entries()) {
    c.state.current.precision = precision;
    for (const [j, type] of order.entries()) {
      const html = c.actual.timelineSection(type, c.actual[builders[j]]("己"), type);
      assert.equal((html.match(/class="timeline-item active"/g) || []).length, j <= i ? 1 : 0, `${precision}/${type}`);
    }
  }
  for (const precision of ["day", "year", "luck"]) {
    c.state.current.precision = precision;
    c.actual.renderTimelines({ summary: { dayMaster: "己" } });
    assert.equal((c.timelineBox.innerHTML.match(/class="timeline-item active"/g) || []).length, order.indexOf(precision) + 1);
  }
});

test("UI05 点击小运只选小运，同时保留起运前原year分析且不造干支", () => {
  const c = timelineUi();
  c.actual.applyTimelineSelection({ type: "luck", luckNumber: "0" });
  const t = refreshTimelineUi(c);
  assert.equal(c.state.current.precision, "luck"); assert.equal(t.precision, "year"); assert.ok(t.beforeLuck && !t.luck);
  c.actual.renderTimelines({ summary: { dayMaster: "己" } });
  assert.equal((c.timelineBox.innerHTML.match(/class="timeline-item active"/g) || []).length, 1);
  assert.equal(c.actual.buildLuckTimeline("己")[0].pillar, null);
});

test("UI06 五个合法出生年60个月真实映射、排序、节名与点击干支逐项一致", () => {
  const expectedTerms = ["立春", "惊蛰", "清明", "立夏", "芒种", "小暑", "立秋", "白露", "寒露", "立冬", "大雪", "小寒"];
  const monthParams = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1];
  for (const year of [1600, 1983, 2023, 2026, 2200]) {
    const c = timelineUi(`${year}-01-01`, "00:00");
    Object.assign(c.state.current, { year, month: 10, day: 2 }); refreshTimelineUi(c);
    const rows = c.actual.buildMonthTimeline("己");
    assert.equal(rows.length, 12);
    let previous = -Infinity;
    for (const [i, row] of rows.entries()) {
      const d = timelineDataset(row), actualYear = year + (i === 11 ? 1 : 0);
      assert.equal(row.top, expectedTerms[i]); assert.match(row.sub, /^\d{1,2}\.\d{1,2}$/);
      assert.equal(Number(d.year), actualYear); assert.equal(Number(d.month), monthParams[i]);
      c.actual.applyTimelineSelection(d); const t = refreshTimelineUi(c);
      assert.equal(t.month.ganZhi, row.pillar.ganZhi);
      assert.equal(t.referenceDate.getFullYear(), actualYear);
      const days = c.actual.buildDayTimeline("己");
      const count = wallDate(actualYear, monthParams[i] + 1, 0).getDate();
      assert.equal(days.length, count);
      assert.equal(days[0].top, `${monthParams[i]}.1`);
      assert.equal(days.at(-1).top, `${monthParams[i]}.${count}`);
      assert.ok(days.every((d) => Number(timelineDataset(d).year) === actualYear && Number(timelineDataset(d).month) === monthParams[i]));
      assert.ok(instantOf(t.referenceDate) > previous); previous = instantOf(t.referenceDate);
    }
    if (year === 2026) { assert.equal(rows[0].sub, "2.4"); assert.equal(rows[11].sub, "1.5"); }
  }
});

test("UI07 立春小寒秒级边界与多地区标准时的流月归属保持一致", () => {
  for (const zone of ["Asia/Shanghai", "America/New_York", "Australia/Sydney"]) {
    const c = timelineUi("1983-09-18", "16:00", "male", zone);
    for (const [year, term, before, after] of [[2026, 2, "小寒", "立春"], [2027, 0, "大雪", "小寒"], [2027, 2, "小寒", "立春"]]) {
      const at = instantOf(solarTermDate(year, term));
      for (const delta of [-1000, 0, 1000]) {
        const reference = fromInstant(at + delta, c.state.input.birth.standardOffset);
        c.state.transit.referenceDate = reference;
        const rows = c.actual.buildMonthTimeline("己"), active = rows.filter((r) => r.active);
        assert.equal(active.length, 1); assert.equal(active[0].top, delta < 0 ? before : after);
        assert.equal(active[0].pillar.ganZhi, buildChart(reference).pillars.month.ganZhi);
        const d = timelineDataset(active[0]);
        const boundary = fromInstant(instantOf(solarTermDate(Number(d.year), (Number(d.month) - 1) * 2)), c.state.input.birth.standardOffset);
        assert.equal(active[0].sub, `${boundary.getMonth() + 1}.${boundary.getDate()}`);
      }
    }
  }
});

test("UI08 流日按公历整月从1日排至月末，覆盖28至31天与跨年点击", () => {
  const c = timelineUi();
  for (const [date, count] of [
    ["2026-10-02", 31], ["2023-03-22", 31], ["2024-02-10", 29],
    ["2025-02-09", 28], ["2026-04-15", 30], ["2027-01-06", 31]
  ]) {
    const [y, m, d] = date.split("-").map(Number);
    Object.assign(c.state.current, { year: y, month: m, day: d, precision: "hour" }); refreshTimelineUi(c);
    const rows = c.actual.buildDayTimeline("己"), row = rows.find((r) => r.active);
    assert.equal(row.top, `${m}.${d}`); assert.equal(row.sub, "");
    assert.equal(rows.filter((r) => r.active).length, 1);
    assert.equal(rows.length, count);
    const actualDate = (r) => { const v = timelineDataset(r); return wallDate(Number(v.year), Number(v.month), Number(v.day), 12); };
    assert.equal(actualDate(rows[0]).getDate(), 1);
    assert.equal(actualDate(rows.at(-1)).getDate(), count);
    for (const [i, item] of rows.entries()) {
      const value = actualDate(item);
      assert.equal(value.getFullYear(), y); assert.equal(value.getMonth() + 1, m); assert.equal(value.getDate(), i + 1);
      assert.equal(item.pillar.ganZhi, getDayStemBranch(value).ganZhi);
      assert.equal(item.top, `${value.getMonth() + 1}.${value.getDate()}`);
      if (i) assert.equal(value - actualDate(rows[i - 1]), 86400000);
      c.actual.applyTimelineSelection(timelineDataset(item)); refreshTimelineUi(c);
      assert.equal(c.state.transit.referenceDate.toISOString().slice(0, 10), value.toISOString().slice(0, 10));
      assert.equal(c.state.transit.day.ganZhi, item.pillar.ganZhi);
    }
    assert.doesNotMatch(c.actual.timelineSection("流日", rows, "day"), /公历|农历|timeline-year/);
  }
});

test("UI09 选流月后日时基于真实交节日期，跨年及裁剪年不回到月初", () => {
  const c = timelineUi();
  Object.assign(c.state.current, { year: 2026, month: 10, day: 2 }); refreshTimelineUi(c);
  const months = c.actual.buildMonthTimeline("己");
  c.actual.applyTimelineSelection(timelineDataset(months[0])); refreshTimelineUi(c);
  assert.equal(c.state.transit.referenceDate.toISOString().slice(0, 16), "2026-02-04T04:03");
  assert.equal(c.actual.buildDayTimeline("己").find((r) => r.active).top, "2.4");
  const hour = c.actual.buildHourTimeline("己")[8];
  c.actual.applyTimelineSelection(timelineDataset(hour)); refreshTimelineUi(c);
  assert.equal(c.state.transit.referenceDate.toISOString().slice(0, 16), "2026-02-04T15:00");
  assert.equal(c.state.transit.hour.ganZhi, hour.pillar.ganZhi);
  c.actual.applyTimelineSelection(timelineDataset(months[11])); refreshTimelineUi(c);
  assert.equal(c.state.transit.referenceDate.getFullYear(), 2027);
  c.actual.applyTimelineSelection({ type: "day", year: "2027", month: "1", day: "6" }); refreshTimelineUi(c);
  assert.equal(c.state.transit.referenceDate.toISOString().slice(0, 10), "2027-01-06");
  c.actual.applyTimelineSelection({ type: "luck", luckNumber: "1" }); refreshTimelineUi(c);
  c.actual.applyTimelineSelection({ type: "year", year: "1997" }); refreshTimelineUi(c);
  assert.equal(c.state.transit.referenceDate.toISOString().slice(0, 10), "1997-01-31");
  assert.equal(c.actual.buildDayTimeline("己").find((r) => r.active).top, "1.31");
  c.actual.applyTimelineSelection({ type: "hour", hour: "15" }); refreshTimelineUi(c);
  assert.equal(c.state.transit.referenceDate.toISOString().slice(0, 16), "1997-01-31T15:00");
});

test("UI10 十二时辰24小时和零点日期、农历年正确，不在23时提前换日", () => {
  const expected = ["子", "丑", "丑", "寅", "寅", "卯", "卯", "辰", "辰", "巳", "巳", "午", "午", "未", "未", "申", "申", "酉", "酉", "戌", "戌", "亥", "亥", "子"];
  for (const [hour, branch] of expected.entries()) {
    const c = timelineUi("1983-09-18", `${String(hour).padStart(2, "0")}:59`);
    assert.match(timelinePanel(c), new RegExp(`农历：1983年八月十二 ${branch}时`));
  }
  assert.match(timelinePanel(timelineUi("2024-02-10", "00:00")), /农历：2024年正月初一 子时/);
  assert.match(timelinePanel(timelineUi("2024-02-09", "23:00")), /农历：2023年腊月三十 子时/);
});

test("R07 十神通用定义不带甲日孤立例字，己日偏财仍为癸", () => {
  for (let i = 1; i <= 10; i++) {
    const t = THEORY_LIBRARY.find((t) => t.id === `T${String(i).padStart(2, "0")}`);
    assert.ok(!/；[甲乙丙丁戊己庚辛壬癸]；/.test(t.rule)); assert.ok(!/；[甲乙丙丁戊己庚辛壬癸]；/.test(t.plain));
  }
  assert.equal(getTenGod("甲", "戊"), "偏财"); assert.equal(getTenGod("己", "癸"), "偏财");
  assert.equal(getTenGod("己", "戊"), "劫财");
});

test("R11 原局调候投影独立，已核明透条款的资源与结果分开", () => {
  const shell=buildTransit(parseLocalDateTime("2026-06-23","13:00"),parseLocalDateTime("1983-09-18","16:00"),"male");
  const withChars=chars=>buildAnalysis({...shell,precision:"year",natal:{dayMaster:chars[2][0],elementBalance:{},pillars:Object.fromEntries(["year","month","day","hour"].map((k,i)=>[k,{stem:chars[i][0],branch:chars[i][1],ganZhi:chars[i]}]))}},{gender:"male"});
  for(const [chars,id,missing]of [[["癸酉","丁巳","甲子","庚午"],"H02-QT-甲-巳-R01",[[0,"辛亥"],[1,"乙巳"],[3,"辛巳"]]],[["壬寅","甲午","戊辰","庚申"],"H02-QT-戊-午-R01",[[0,"辛亥"],[1,"丙午"]]]]){
    const report=withChars(chars),ctx=report.summary.natalContext;
    const effect=ctx.effects.find(e=>e.ruleId===id);
    assert.equal(effect.status,"EFFECTIVE");assert.equal(effect.formation,"TRUE");
    assert.ok(ctx.branches.filter(b=>b.effects.some(e=>e.ruleId===id)).every(b=>b.patternResult!=="FORMED"));
    for(const [i,pillar] of missing){
      const changed=structuredClone(chars);changed[i]=pillar;
      if(changed.join()===chars.join())continue;
      const result=withChars(changed);
      const record=result.summary.natalContext.effects.find(e=>e.ruleId===id);
      if(record)assert.notEqual(record.status,"EFFECTIVE");
    }
  }
  const r=withChars(["癸酉","丁巳","甲子","庚午"]);
  for(const [presentResources,missingResources,phrase]of [[[],["壬","甲"],"原局未见所列用字"],[["壬","甲"],[],"所列用字均已出现"]]){
    const ctx=structuredClone(r.summary.natalContext);ctx.regulatingEntry={...ctx.regulatingEntry,presentResources,missingResources};
    const result=buildProfessionalAnalysis({natalContext:ctx,stageContexts:[],pattern:r.summary.pattern,precision:"year"});
    const section = result.sections.find(s => s.title === "喜忌");
    assert.ok(section.professional.includes(phrase));assert.ok(!/未见无|实际有无/.test(section.plain));
  }
});

test("P01 格局与喜用神先判断，已核结果先被总论采用且不删除一般事实", () => {
  const shell = JSON.stringify(sampleReport());
  const report = chars => {
    const birth = parseLocalDateTime("1983-09-18", "16:00");
    const transit = buildTransit(parseLocalDateTime("2026-06-23", "13:00"), birth, "male");
    transit.natal = { dayMaster: chars[2][0], elementBalance: {}, pillars: Object.fromEntries(["year", "month", "day", "hour"].map((key, i) => [key, { stem: chars[i][0], branch: chars[i][1], ganZhi: chars[i] }])) };
    return buildAnalysis(transit, { gender: "male" });
  };
  for (const [chars, id, sectionTitle] of [
    [["丙午", "己丑", "甲子", "丁卯"], "K12-DTS-HUA1", "格局"],
    [["癸酉", "丁巳", "甲子", "庚午"], "H02-QT-甲-巳-R01", "喜忌"]
  ]) {
    const r = report(chars), ctx = r.summary.natalContext, source = ctx.effects.filter(e => e.kind !== "base"), basic = ctx.effects.filter(e => e.kind === "base");
    assert.ok(source.length && basic.length);
    assert.ok(ctx.effects.indexOf(source.at(-1)) < ctx.effects.indexOf(basic[0]));
    assert.deepEqual(basic, buildDefaultEffects({ nodes: ctx.nodes, edges: ctx.relations }));
    assert.deepEqual(r.professionalAnalysis.sections.slice(0, 2).map(s => s.title), ["格局", "喜忌"]);
    const primary = r.professionalAnalysis.sections.find(s => s.title === sectionTitle), main = r.professionalAnalysis.sections.find(s => s.title === "命局").conclusions[0];
    assert.ok(primary.conclusions.some(c => c.ruleIds.includes(id)));
    assert.ok(main.ruleIds.includes(id));assert.match(main.text, /主要判断依据/);
    assert.ok(main.effectKeys.every(key => source.some(e => e.effectKey === key && e.formation === "TRUE" && e.status === "EFFECTIVE" && e.counterConditions.value === "FALSE")));
    assert.ok(r.professionalAnalysis.sections.filter(s => s.scopeId).some(s => s.conclusions.some(c => c.effectKeys.includes(ctx.effects.find(e => e.ruleId === id).effectKey))));
    const pending = r.professionalAnalysis.sections.find(s => s.title === "格局" && sectionTitle === "喜忌");
    if (pending) { assert.equal(pending.conclusions[0].status, "取格已确认");assert.ok(pending.conclusions[0].ruleIds.includes("NJ-ZP-S-七杀")); }
  }
  assert.equal(JSON.stringify(sampleReport()), shell);
});

test("P02 优先采用不提升受阻、未定或错误目标，不把入口资源当成取用结论", () => {
  const ctx = fixtureContext(["丙午", "己丑", "甲子", "丁卯"]);
  ctx.effects = evaluateSourceRules(ctx,sourceRules().filter(r=>r.category!=="natalJudgment"));ctx.branches = classifyBranches(ctx);
  const pattern = { name: "甲己化土格（滴天髓录本）", mainSupport: { ruleIds: ["K12-DTS-HUA1"] } };
  for (const change of [{ status: "BLOCKED" }, { formation: "UNKNOWN", status: "UNRESOLVED" }, { counterConditions: { value: "TRUE" } }, { target: "natal:year:stem" }]) {
    const current = structuredClone(ctx);
    current.effects = current.effects.map(e => ({ ...e }));
    const effect = current.effects.find(e => e.ruleId === "K12-DTS-HUA1");
    Object.assign(effect, change);
    const result = buildProfessionalAnalysis({ natalContext: current, stageContexts: [], pattern, precision: "year" });
    assert.equal(result.sections[0].conclusions[0].status, "暂不能确定");
    assert.deepEqual(result.sections.find(s => s.title === "命局").conclusions[0].effectKeys, []);
  }
  const unknown = structuredClone(sampleReport().summary.natalContext);
  unknown.regulatingEntry = { dayStem: unknown.dayMaster, monthBranch: unknown.natalPillars[1].branch, resources: "甲", presentResources: ["甲"], missingResources: [] };
  unknown.effects = unknown.effects.filter(e => e.kind === "base");unknown.branches = [];
  const result = buildProfessionalAnalysis({ natalContext: unknown, stageContexts: [], pattern, precision: "year" });
  assert.deepEqual(result.sections.find(s => s.title === "命局").conclusions[0].effectKeys, []);
  assert.equal(result.sections[1].conclusions[0].status, "暂不能确定");
});

test("P03 五种精度的页面优先显示格局与喜用神，再显示当期结论且保持报告只读", () => {
  for (const precision of ["luck", "year", "month", "day", "hour"]) {
    const r = reportFor("1983-09-18", "16:00", precision), before = JSON.stringify(r), html = renderHtml(r).analysis;
    const titles = [...html.matchAll(/<h3>(.*?)<\/h3>/g)].map(m => m[1]);
    assert.deepEqual(titles.slice(0, 2), ["格局判断｜优先判断", "喜用神｜优先判断"]);
    if (precision !== "hour") assert.ok(titles[2].startsWith("本次"));
    assert.ok(html.includes("食神格：取格已确认"));assert.ok(!html.includes("undefined"));
    assert.equal(JSON.stringify(r), before);
  }
});

test("P04 已核格局和喜用神实际决定主要关系与补充关系的采用集合", () => {
  for (const [date, time, id] of [["1967-01-20", "10:00", "K12-DTS-HUA1"], ["2013-05-08", "12:00", "H02-QT-甲-巳-R01"]]) {
    const r = scopeReport(date, time, "2031-06-23", "year"), section = r.professionalAnalysis.sections.find(s => s.title === "流年");
    assert.equal(section.conclusions.filter(c=>c.kind!=="timing-use").length, 2);
    const [main, supplementary] = section.conclusions;
    assert.ok(main.relations.length && supplementary.relations.length);
    assert.ok(main.relations.every(relation => relation.role === "主要关系"));
    assert.ok(supplementary.relations.every(relation => relation.role === "补充关系"));
    assert.ok(main.ruleIds.includes(id));assert.ok(main.effectKeys.length);
    assert.deepEqual(supplementary.effectKeys, []);assert.ok(!supplementary.ruleIds.includes(id));
    const first = new Set(main.relations.map(relation => relation.key));
    assert.ok(supplementary.relations.every(relation => !first.has(relation.key)));
    const html = renderHtml(r).analysis;
    assert.ok(html.includes("主要关系："));assert.ok(html.includes("补充关系："));
  }
});

test("P05 配对保持不变时，受阻或未定依据不能继续影响主要关系选择", () => {
  for (const [date, time, id] of [["1967-01-20", "10:00", "K12-DTS-HUA1"], ["2013-05-08", "12:00", "H02-QT-甲-巳-R01"]]) {
  const r = scopeReport(date, time, "2031-06-23", "year"), before = JSON.stringify(r.summary.stageContexts);
  const original = r.professionalAnalysis.sections.find(s => s.title === "流年");
  const keys = original.conclusions.filter(c=>c.kind!=="timing-use").flatMap(c => c.relations.map(relation => relation.key)).sort();
  const changes = [{ status: "BLOCKED" }, { status: "UNRESOLVED", formation: "UNKNOWN" }, { counterConditions: { value: "TRUE" } }];
  if (id === "K12-DTS-HUA1") changes.push({ target: "natal:year:stem" });
  for (const change of changes) {
    const ctx = structuredClone(r.summary.natalContext);ctx.effects = ctx.effects.filter(e=>e.category!=="natalJudgment").map(e => ({ ...e }));ctx.branches=classifyBranches(ctx);
    Object.assign(ctx.effects.find(e => e.ruleId === id), change);
    const result = buildProfessionalAnalysis({ natalContext: ctx, stageContexts: r.summary.stageContexts, pattern: r.summary.pattern, precision: "year" });
    const current = result.sections.find(s => s.title === "流年");
    assert.equal(current.conclusions.filter(c=>c.kind!=="timing-use").length, 1);
    assert.deepEqual(current.conclusions[0].effectKeys, []);
    assert.ok(current.conclusions[0].relations.every(relation => relation.role === "一般关系"));
    assert.deepEqual(current.conclusions[0].relations.map(relation => relation.key).sort(), keys);
    assert.equal(JSON.stringify(r.summary.stageContexts), before);
  }
  }
});

test("P06 喜用神依据绑定真实柱位，同字不同柱不冒充主要依据", () => {
  const r = scopeReport("2013-05-08", "12:00", "2031-06-23", "year"), stage = r.summary.stageContexts.find(s => s.key === "year");
  const records = r.professionalAnalysis.sections.find(s => s.title === "流年").conclusions;
  const yearBranch = stage.scope.analysisContext.nodes.find(n => n.layer === "transit" && n.position === "year" && n.role === "branch").id;
  const relationFor = position => records.flatMap(c => c.relations).find(relation => relation.kind === "六冲" && relation.nodeIds.includes(`natal:${position}:branch`) && relation.nodeIds.includes(yearBranch));
  assert.equal(relationFor("month").role, "主要关系");
  assert.equal(relationFor("year").role, "补充关系");
  const extra = structuredClone(stage), edge = stage.scope.analysisContext.relations.find(e => e.type === "六冲" && scopeMembers(e).includes("natal:year:branch") && scopeMembers(e).includes(yearBranch));
  extra.scope.analysisDiff.addedRelations = [edge.id];
  const result = buildProfessionalAnalysis({ natalContext: r.summary.natalContext, stageContexts: [extra], pattern: r.summary.pattern, precision: "year" });
  const only = result.sections.find(s => s.title === "流年").conclusions.filter(c=>c.kind!=="timing-use");
  assert.equal(only.length, 1);assert.deepEqual(only[0].effectKeys, []);
  assert.ok(only[0].relations.every(relation => relation.role === "补充关系"));
  assert.ok(!only[0].ruleIds.includes("H02-QT-甲-巳-R01"));
});

test("P07 应期两字均为已核取用字时支持增强，并实际优先采用两字的作用关系", () => {
  const r = scopeReport("2013-05-08", "12:00", "2020-06-23", "year"), stage = r.summary.stageContexts.find(s => s.key === "year"), ctx = stage.scope.analysisContext;
  assert.equal(stage.pillar.ganZhi, "庚子");
  const yearStem = ctx.nodes.find(n => n.layer === "transit" && n.position === "year" && n.role === "stem").id, byId = new Map(ctx.nodes.map(n => [n.id,n]));
  const edge = ctx.relations.find(e => scopeMembers(e).includes(yearStem) && scopeMembers(e).every(id => byId.get(id).layer === "transit") && scopeMembers(e).some(id => byId.get(id).position === "luck"));
  assert.ok(edge);
  const selected = structuredClone(stage);selected.scope.analysisDiff.addedRelations = [edge.id];
  const result = buildProfessionalAnalysis({ natalContext: r.summary.natalContext, stageContexts: [selected], pattern: r.summary.pattern, precision: "year" });
  const records = result.sections.find(s => s.title === "流年").conclusions;
  assert.equal(records.filter(c=>c.kind!=="timing-use").length, 1);assert.equal(records[0].periodRole, "CURRENT");
  assert.ok(records[0].text.includes("天干、地支为本层主导"));assert.ok(records[0].text.includes("喜用同向支持明显增强"));
  assert.ok(records[0].ruleIds.includes("H02-QT-甲-巳-R01"));
  assert.ok(records[0].relations.every(relation => relation.role === "主要关系" && relation.nodeIds.includes(yearStem)));
  const branch = ctx.nodes.find(n => n.layer === "transit" && n.position === "year" && n.role === "branch"), hidden = ctx.nodes.find(n => n.owner === branch.id && n.char === "癸");
  const hiddenEdge = ctx.relations.find(e => scopeMembers(e).includes(hidden.id) && scopeMembers(e).every(id => byId.get(id).layer === "transit") && scopeMembers(e).some(id => byId.get(id).position === "luck"));
  assert.ok(hiddenEdge);selected.scope.analysisDiff.addedRelations = [hiddenEdge.id];
  const hiddenRecords = buildProfessionalAnalysis({ natalContext: r.summary.natalContext, stageContexts: [selected], pattern: r.summary.pattern, precision: "year" }).sections.find(s => s.title === "流年").conclusions;
  assert.ok(hiddenRecords[0].relations.every(relation => relation.role === "主要关系" && relation.nodeIds.includes(hidden.id)));
  const single = scopeReport("2013-05-08", "12:00", "2016-06-23", "year").professionalAnalysis.sections.find(s => s.title === "流年");
  assert.ok(single.plain.includes("单字喜用支持"));assert.ok(!single.plain.includes("支持明显增强"));
});

test("P08 应期支持不借上层两字、不把同五行替换指定用字，未核资源不增强", () => {
  const r = scopeReport("2013-05-08", "12:00", "2020-09-23", "month");
  const year = r.professionalAnalysis.sections.find(s => s.title === "流年"), month = r.professionalAnalysis.sections.find(s => s.title === "流月");
  assert.ok(year.plain.includes("喜用同向支持明显增强"));
  assert.ok(month.plain.includes("尚未取得当期两字的明确喜用同向支持"));assert.ok(!month.plain.includes("支持明显增强"));
  const secondary = scopeReport("2013-05-08", "12:00", "2021-06-23", "year"), stage = secondary.summary.stageContexts.find(s => s.key === "year"), nodes = stage.scope.analysisContext.nodes, byId = new Map(nodes.map(n => [n.id,n]));
  const branch = nodes.find(n => n.layer === "transit" && n.position === "year" && n.role === "branch"), hidden = nodes.find(n => n.owner === branch.id && n.char === "癸");
  const edge = stage.scope.analysisContext.relations.find(e => scopeMembers(e).includes(hidden.id) && scopeMembers(e).every(id => byId.get(id).layer === "transit") && scopeMembers(e).some(id => byId.get(id).position === "luck"));
  assert.ok(edge);const selected = structuredClone(stage);selected.scope.analysisDiff.addedRelations = [edge.id];
  const minor = buildProfessionalAnalysis({ natalContext: secondary.summary.natalContext, stageContexts: [selected], pattern: secondary.summary.pattern, precision: "year" }).sections.find(s => s.title === "流年");
  assert.ok(minor.plain.includes("尚未取得当期两字的明确喜用同向支持"));assert.ok(minor.conclusions[0].relations.every(relation => relation.role === "补充关系"));
  const ctx = structuredClone(r.summary.natalContext);ctx.effects = ctx.effects.filter(e=>e.category!=="natalJudgment").map(e => ({ ...e }));ctx.branches=classifyBranches(ctx);
  Object.assign(ctx.effects.find(e => e.ruleId === "H02-QT-甲-巳-R01"), { status: "UNRESOLVED", formation: "UNKNOWN" });
  const result = buildProfessionalAnalysis({ natalContext: ctx, stageContexts: r.summary.stageContexts, pattern: r.summary.pattern, precision: "month" });
  const pending = result.sections.find(s => s.title === "流年");
  assert.ok(pending.plain.includes("喜用支持强弱保留未定"));assert.ok(!pending.plain.includes("支持明显增强"));
  assert.ok(pending.conclusions.every(c => c.effectKeys.length === 0 && c.relations.every(relation => relation.role === "一般关系")));
});

test("P09 条款已生效不等于有利取用，干扰、缺项和未完成判断不得增强喜用支持", () => {
  const chars = ["庚午", "丁酉", "甲子", "癸酉"], natal = fixtureContext(chars);
  natal.effects = evaluateSourceRules(natal,sourceRules().filter(r=>r.category!=="natalJudgment"));natal.branches = classifyBranches(natal);
  assert.ok(natal.effects.some(e => e.ruleId === "H02-QT-甲-酉-R01" && e.status === "EFFECTIVE" && e.formation === "TRUE"));
  const ctx = scopeFixture(chars, [["癸亥", "year", "current"]]);
  const stage = { title: "流年", key: "year", pillar: { ganZhi: "癸亥" }, scope: { analysisContext: ctx, analysisDiff: { addedRelations: ctx.relations.map(e => e.id) } } };
  const result = buildProfessionalAnalysis({ natalContext: natal, stageContexts: [stage], pattern: { name: "未定" }, precision: "year" });
  const current = result.sections.find(s => s.title === "流年");
  assert.ok(current.plain.includes("喜用支持强弱保留未定"));assert.ok(!current.plain.includes("单字喜用支持"));
  for (const id of ["H02-QT-甲-酉-R01", "H02-QT-乙-卯-R02", "H02-QT-丙-午-R01", "H02-QT-丁-午-R02", "H02-QT-戊-寅-R02", "H02-QT-戊-卯-R01", "H02-QT-己-酉-R01"]) {
    assert.equal(sourceRule(id).bridge?.usefulStems, undefined);
  }
});

test("P10 取用按已核细则及原有条件分支，原局缺用字仍可由应期补入", () => {
  const r = scopeReport("1990-09-17", "04:00", "2020-06-23", "year"), ctx = r.summary.natalContext;
  assert.ok(!ctx.nodes.some(n => n.char === "癸"));
  assert.ok(ctx.effects.some(e => e.ruleId === "H02-QT-乙-酉-R01" && e.status === "EFFECTIVE" && e.formation === "TRUE"));
  const year = r.professionalAnalysis.sections.find(s => s.title === "流年");
  assert.ok(year.plain.includes("单字喜用支持"));assert.ok(!year.plain.includes("支持明显增强"));
  assert.deepEqual(sourceRule("H02-QT-乙-酉-R01").bridge.usefulStems, ["癸"]);
  const natal = fixtureContext(["甲寅", "戊辰", "戊午", "癸亥"]), conditional = sourceRule("H02-QT-戊-辰-R01");
  natal.effects = evaluateSourceRules(natal,sourceRules().filter(r=>r.category!=="natalJudgment"));natal.branches = classifyBranches(natal);
  const current = scopeFixture(["甲寅", "戊辰", "戊午", "癸亥"], [["丙申", "year", "current"]]);
  const stage = { title: "流年", key: "year", pillar: { ganZhi: "丙申" }, scope: { analysisContext: current, analysisDiff: { addedRelations: current.relations.map(e => e.id) } } };
  assert.ok(natal.effects.some(e => e.ruleId === conditional.id && e.status === "EFFECTIVE"));
  const report = buildProfessionalAnalysis({ natalContext: natal, stageContexts: [stage], pattern: { name: "未定" }, precision: "year" });
  assert.ok(report.sections.find(s => s.title === "流年").plain.includes("尚未取得当期两字的明确喜用同向支持"));
  assert.equal(conditional.bridge.usefulStems, undefined);
  assert.deepEqual(conditional.bridge.readings.map(reading => reading.usefulStems), [["甲", "癸"], ["丙", "癸"]]);
});

test("R19 结论、支持关系及保存事实完整转义且只读", () => {
  const r=structuredClone(reportFor()),injected='<img src=x onerror="bad()">&';
  const section = r.professionalAnalysis.sections.find(s => s.title === "命局");
  section.conclusions[0].text=injected;
  section.conclusions[0].relations[0].text=injected;
  section.professional="依据专有文字";
  const records=[{id:1,name:injected,birthDate:"1983-09-18",birthTime:"16:00",gender:"male",birthPlace:"杭州",natal:["癸亥","辛酉","己酉","壬申"]}];
  const before=JSON.stringify(records),html=renderHtml(r,records);
  for(const part of [html.analysis,html.saved]){assert.ok(!part.includes("<img"));assert.ok(part.includes("&lt;img"));}
  assert.ok(!/<details/.test(html.saved));assert.ok(!/<details[^>]*\bopen\b/.test(html.analysis));
  assert.ok(!html.analysis.includes("依据专有文字"));assert.equal(JSON.stringify(records),before);
});

test("R20 运行实际render，案例与计算逆序返回只提交最新输入", async () => {
  for (const caseOrder of [[1, 0], [0, 1]]) for (const workOrder of [[1, 0], [0, 1]]) {
    const resolvers = [], workers = [], commits = [], calculations = [];
    const makeState = id => ({ input: { birth: id, gender: "male", longitude: "", trueSolar: false, place: "", timeZone: "UTC", timeBasis: "standard" }, current: { precision: id }, notice: "" });
    const form = { elements: { birthDate: { value: "A" }, birthTime: { value: "10:00" } } };
    const analysisBox = { setAttribute(name, value) { this.busy = value; }, removeAttribute() { this.busy = null; } };
    const environment = { state: makeState("A"), analysisRequest: 0, analysisStatus: {}, analysisBox, form, CITY_LONGITUDE: {},
      loadPublicCases: () => new Promise(resolve => resolvers.push(resolve)),
      analyzeInWorker: (record, current) => { calculations.push([record.date, current.precision]); return new Promise(resolve => workers.push(() => resolve({ key: record.date }))); },
      buildTransitFromCurrent: birth => ({ key: birth, luck: null, referenceDate: new Date("2026-06-23T13:00:00Z") }),
      analysisTimeForm: { elements: { targetDate: {}, targetTime: {} } }, clearFormError() {}, showFormError(error) { throw Error(error); } };
    for (const name of ["renderPanel", "renderTimelines", "renderTransitInfo", "renderAnalysis", "renderPublicCases"]) environment[name] = report => commits.push([name, report.key]);
    environment.renderSavedTargets = () => {};
    const context = actualAppFunctions(["render"], environment);
    const pending = [context.actual.render()]; context.state = makeState("B"); form.elements.birthDate.value = "B"; pending.push(context.actual.render());
    assert.deepEqual(calculations, [["A", "A"], ["B", "B"]]);
    assert.equal(environment.analysisStatus.textContent, "正在分析……"); assert.equal(analysisBox.busy, "true");
    for (const index of workOrder) workers[index]();
    for (const index of caseOrder) resolvers[index]([]);
    await Promise.all(pending);
    assert.equal(commits.length, 5); assert.ok(commits.every(([, key]) => key === "B"));
    assert.equal(context.state.transit.key, "B"); assert.equal(analysisBox.busy, null);
    assert.equal(environment.analysisStatus.textContent, "");
  }
});

test("Q22 两实际时点五精度保留面板层级原局调候和童限", () => {
  for (const target of [["2026-10-08", "14:30"], ["2026-06-23", "13:00"]]) for (const precision of ["luck", "year", "month", "day", "hour"]) {
    const birth = resolveBirthClock("1983-09-18", "16:00", "Asia/Shanghai", "civil");
    const r = buildAnalysis({ ...buildTransit(parseLocalDateTime(...target), birth, "male"), precision }, { birth, gender: "male" });
    assert.equal(r.summary.precision, precision);
    assert.deepEqual(r.summary.regulatingEntry.presentResources, []);
    assert.deepEqual(r.summary.regulatingEntry.missingResources, ["丙", "丁"]);
    assert.equal(r.panel.timePillars.at(-1).stageKey, precision);
  }
  assert.ok(!reportFor("2023-04-18", "13:00").panel.timePillars.some((p) => p.stageKey === "luck"));
});

test("Q25 修改源码和原正式测试均通过语法检查", () => {
  for (const file of ["src/analysis.js", "src/knowledge.js", "src/app.js", "tests/bazi.test.mjs"]) assert.doesNotThrow(() => execFileSync(process.execPath, ["--check", file], { cwd: new URL("../", import.meta.url), stdio: "pipe" }));
});


test("PER-01 共用身份只认真实目标层，不借原局同名柱或非法粒度", () => {
  const natal = { id: "n", layer: "natal", position: "day", role: "stem" };
  for (const granularity of ["luck", "year", "month", "day", "hour"]) {
    const actor = { id: "t", layer: "transit", position: granularity, role: "hidden" };
    assert.equal(periodRoleFor(granularity, [natal]), "BACKGROUND");
    assert.equal(periodRoleFor(granularity, [natal, actor]), "CURRENT");
    assert.equal(periodRoleFor(granularity, [actor, natal, actor]), "CURRENT");
  }
  assert.equal(periodRoleFor("natal", [natal]), "NATAL");
  for (const bad of ["minute", "constructor", "toString", ""]) assert.throws(() => periodRoleFor(bad, []));
});

test("PER-02 扫描对象不提升主证，真实边和藏干独立追溯", () => {
  const n={id:"n",layer:"natal",position:"day",role:"stem"},t={id:"t",layer:"transit",position:"day",role:"hidden"};
  const ctx={nodes:[n,t],relations:[{id:"edge",from:"n",to:"t"}],effects:[
    {effectKey:"scan",target:"n",operands:["n","t"],evidence:["n","t"],support:{facts:[],effectKeys:["actual"]}},
    {effectKey:"actual",target:"edge",roles:{}}
  ]},before=JSON.stringify(ctx);
  assert.deepEqual(periodParticipantsFor(ctx,{effectKeys:["scan"]}),[n]);
  assert.deepEqual(periodParticipantsFor(ctx,{effectKeys:["actual"]}),[n,t]);
  for(const count of [1,1000]){
    const expanded={...ctx,nodes:[...ctx.nodes,...Array.from({length:count},(_,i)=>({...n,id:"bg"+i}))]};
    assert.deepEqual(periodParticipantsFor(expanded,{effectKeys:["scan"]}),[n]);
  }
  assert.equal(JSON.stringify(ctx),before);
});

test("SPEED-01 主证索引在同长替换和标识修改后实时更新", () => {
  const ctx={nodes:[{id:"a",layer:"transit",position:"day"},{id:"b",layer:"natal"}],relations:[{id:"edge",from:"a",to:"b"}],effects:[{effectKey:"effect",target:"edge"}]};
  const ids=()=>periodParticipantsFor(ctx,{effectKeys:["effect"]}).map(n=>n.id);
  assert.deepEqual(ids(),["a","b"]);
  ctx.relations[0]={id:"edge",from:"b",to:"b"};assert.deepEqual(ids(),["b"]);
  ctx.relations[0].id="other";assert.deepEqual(ids(),[]);
  ctx.effects[0]={effectKey:"effect",target:"a"};assert.deepEqual(ids(),["a"]);
  ctx.effects[0]={effectKey:"missing",target:"b"};assert.deepEqual(ids(),[]);
});

test("SPEED-02 页面完成原局副本复用不改变全文，原模板不被后续分析修改", () => {
  const birth = resolveBirthClock("1983-09-18", "16:00", "Asia/Shanghai", "standard");
  const transit = buildTransitFromCurrent(birth, "male", { year: 2026, month: 10, day: 31, hour: 22, minute: 54, precision: "hour" });
  const original = buildAnalysis(transit, { birth, gender: "male" });
  const template = structuredClone(original.summary.natalContext), before = JSON.stringify(template);
  const reused = buildAnalysis(transit, { birth, gender: "male", natalContext: structuredClone(template) });
  assert.equal(JSON.stringify(reused), JSON.stringify(original));
  assert.equal(JSON.stringify(template), before);
  let projected;
  const workerSource = readFileSync(new URL("../src/analysis-worker.js", import.meta.url), "utf8").replace(/^import .*;$/gm, "");
  const environment = createContext({ structuredClone, projectProfessionalAnalysis, resolveBirthClock, applyChinaTrueSolarTime, buildTransitFromCurrent, buildAnalysis: () => original,
    self: { postMessage(value) { projected = value.report; } } });
  runInContext(workerSource, environment);
  environment.self.onmessage({ data: { record: { date: "1983-09-18", time: "16:00", timeZone: "Asia/Shanghai", timeBasis: "standard", gender: "male" }, current: { year: 2026, month: 10, day: 31, hour: 22, minute: 54, precision: "hour" } } });
  assert.ok(projected);
  assert.equal(renderHtml(projected).analysis, renderHtml(original).analysis);
});

test("SCOPE-A01 自然丁午原局条款不被2018流年补局改写", () => {
  const report = scopeReport("2010-06-06", "18:00", "2018-06-06", "year");
  assert.deepEqual(report.panel.natalPillars.map(p => p.ganZhi), ["庚寅", "壬午", "丁亥", "己酉"]);
  const contexts = [report.summary.natalContext, ...report.summary.stageContexts.map(s => s.scope.analysisContext)];
  for (const ctx of contexts) {
    const effects = ctx.effects.filter(e => e.ruleId === "H02-QT-丁-午-R02");
    assert.deepEqual(effects.map(e => e.status), ["EFFECTIVE"]);
    for (const e of effects) for (const fact of e.support.facts) {
      assert.ok(fact.nodeIds.every(id => ctx.nodes.find(n => n.id === id)?.layer === "natal"));
    }
  }
  assert.ok(contexts.at(-1).relations.some(e => e.type === "三合" && e.element === "火" && e.participants.some(id => id.startsWith("transit:year:"))));
});

test("SCOPE-A02 运年月日时分别补戌均不改变原局规则", () => {
  for (const position of ["luck", "year", "month", "day", "hour"]) {
    const ctx = scopeFixture(["庚寅", "壬午", "丁亥", "己酉"], [["戊戌", position, "case"]], position);
    assert.deepEqual(evaluateSourceRules(ctx, ["H02-QT-丁-午-R02"].map(sourceRule)).map(e => e.status), ["EFFECTIVE"], position);
  }
});

test("SCOPE-D03 自然出生六层的每条效果均有自身闭合证据", () => {
  const report = scopeReport("1989-11-28", "16:00", "2035-06-06", "hour");
  assert.deepEqual(report.panel.natalPillars.map(p => p.ganZhi), ["己巳", "乙亥", "壬辰", "戊申"]);
  assert.deepEqual(report.panel.timePillars.slice(0, 2).map(p => p.ganZhi), ["辛未", "乙卯"]);
  for (const ctx of [report.summary.natalContext, ...report.summary.stageContexts.map(s => s.scope.analysisContext)]) {
    assertScopeReferences(ctx);
  }
});
