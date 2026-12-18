import { createHash } from "node:crypto";
import { buildTransit, fromInstant, instantOf, applyChinaTrueSolarTime, solarTermDate, buildChart, getLuckPillars } from "./calendar.js";
import { resolveMarketBirthClock } from "./market-data.js";
import { MONTH_JIE, SOLAR_TERMS } from "./constants.js";
import { buildAnalysis, periodParticipantsFor, periodRoleFor, relationEvidence, projectProfessionalAnalysis } from "./analysis.js";
export { newModel, predict, predictMarket, sigmoid } from "./lightgbm-model.js";

export const FEATURE_VERSION = "market-bazi-return-v9";
export const SHARED_FEATURE_VERSION = "market-bazi-shared-v6";
export const RETURN_WINDOW = 11;
export const DAY_MS = 86400000;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export function canonical(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object") return Object.fromEntries(Object.keys(value).sort(compare).map(k => [k, canonical(value[k])]));
  return value;
}
export const stableKey = value => JSON.stringify(canonical(value));
const unclassifiedKey = ({benefitSign,...descriptor}) => stableKey(descriptor);
const distinct = values => [...new Map(values.map(v => [stableKey(v), v]))].sort(([a], [b]) => compare(a, b)).map(([, value]) => value);
const NODE_FIELDS = ["layer", "position", "role", "hiddenIndex", "char", "element", "tenGod"];
const nodeValue = n => canonical(Object.fromEntries(NODE_FIELDS.map(k => [k, n[k] ?? null])));

/** 金融分支只复用已有出生时间口径，绝不推定缺失时辰。 */
export function resolveMarketBirth(record) {
  if (!record?.birthDate || !record.birthTime) throw new Error("出生日期和时刻未齐全。");
  if (!record.timeZone || !["civil", "standard"].includes(record.timeBasis)) throw new Error("请明确出生时区和记录口径。");
  const birth = resolveMarketBirthClock(record.birthDate, record.birthTime, record.timeZone, record.timeBasis);
  return record.solarTime === "zone-meridian" ? applyChinaTrueSolarTime(birth, record.longitude ?? birth.standardOffset / 4) : birth;
}

const termStart = (year, term, offsetMinutes) => Math.floor((instantOf(solarTermDate(year, term)) + offsetMinutes * 60000) / DAY_MS) * DAY_MS + DAY_MS;

export function baziYears(from, to, offsetMinutes = 480) {
  if (![from, to].every(Number.isSafeInteger) || from >= to) throw new Error("八字年K区间无效。");
  const result = [];
  for (let year = new Date(from).getUTCFullYear() - 1; year <= new Date(to - 1).getUTCFullYear(); year++) {
    const startMs = termStart(year, 2, offsetMinutes), endMs = termStart(year + 1, 2, offsetMinutes);
    if (startMs < to && endMs > from) result.push({ startMs, endMs, calendar: "BAZI_DAY_APPROX", offsetMinutes,
      jie: "立春", nextJie: "立春", exactJieMs: instantOf(solarTermDate(year, 2)),
      ganZhi: buildChart(fromInstant(startMs - offsetMinutes * 60000, offsetMinutes)).pillars.year.ganZhi });
  }
  return result;
}

/** 用户指定日K近似：十二节当天沿用旧月，公历第二天开始新月。源日K不拆价。 */
export function baziMonths(from, to, offsetMinutes = 480) {
  if (![from, to].every(Number.isSafeInteger) || from >= to) throw new Error("命理月K区间无效。");
  const terms = [], result = [];
  for (let year = new Date(from).getUTCFullYear() - 1; year <= new Date(to).getUTCFullYear() + 1; year++) {
    for (const item of MONTH_JIE) {
      const exactMs = instantOf(solarTermDate(year, item.term));
      terms.push({ exactMs, at: termStart(year, item.term, offsetMinutes), name: SOLAR_TERMS[item.term] });
    }
  }
  terms.sort((a, b) => a.at - b.at);
  for (let i = 0; i < terms.length - 1; i++) if (terms[i].at < to && terms[i + 1].at > from) {
    const startMs = terms[i].at, referenceMs = startMs - offsetMinutes * 60000;
    result.push({ startMs, endMs: terms[i + 1].at, calendar: "BAZI_DAY_APPROX", offsetMinutes,
      jie: terms[i].name, nextJie: terms[i + 1].name, exactJieMs: terms[i].exactMs,
      ganZhi: buildChart(fromInstant(referenceMs, offsetMinutes)).pillars.month.ganZhi });
  }
  return result;
}

/** 行情只编码共用判断；不重新扫描关系、求值或选择命理依据。 */
export function featuresFromReport(report) {
  const shared = report.summary.judgmentContext, precision = report.summary.precision;
  const source = report.summary.stageContexts.find(s => s.scope.analysisContext.scopeId === report.professionalAnalysis?.activeScopeId);
  const activeStage = shared?.stages.find(s => s.scopeId === source?.scope.analysisContext.scopeId && s.precision === precision);
  if (!shared?.natal || !activeStage) throw new Error("缺少对应精度的共用命理判断。");
  const ctx = source.scope.analysisContext, natal = report.summary.natalContext;
  const sources = [{context:natal,stage:{precision:"natal",relations:shared.natal.relations,useRelations:[],conclusions:[]}},
    ...shared.stages.slice(0,shared.stages.indexOf(activeStage)+1).map(stage => ({stage,
      context:report.summary.stageContexts.find(s => s.scope.analysisContext.scopeId === stage.scopeId)?.scope.analysisContext}))];
  const ids = values => [...new Set(values || [])].sort(compare);
  const monthBranch = natal.natalPillars[1].branch, features = [];
  let normalNatal;
  for (const {context,stage} of sources) {
    if (!context) throw new Error("缺少对应精度的共用命理判断。");
    const provenance = group => group === "BACKGROUND" ? {sourceScopeId:context.scopeId,sourcePrecision:stage.precision,window:context.timeRange} : {};
    const nodes = new Map(context.nodes.map(n => [n.id,n]));
    const edges = new Map([...relationEvidence(natal),...relationEvidence(context)].map(e => [e.id,e]));
    const natalEffects = new Map(shared.natal.effects.map(e => [e.effectKey,e])), scopeEffects = new Map(context.effects.map(e => [e.effectKey,e]));
    const node = id => { const n = nodes.get(id); if (!n) throw new Error("共用判断的实际参与对象缺失。"); return nodeValue(n); };
    const edge = id => { const e = edges.get(id); if (!e) throw new Error("共用判断的实际作用证据缺失。");
      const participants = (e.group ? e.participants || [e.from,e.to] : [e.from,e.to]).map(node);
      return canonical({type:e.type,kind:e.kind,directed:e.directed !== false,complete:e.complete,element:e.element,
        participants:e.directed === false || e.group ? distinct(participants) : participants});
    };
    const target = id => id == null ? null : nodes.has(id) ? node(id) : edge(id);
    const origin = row => ({sourceId:row.sourceId,sourceVersion:row.sourceVersion,ruleSet:row.ruleSet,hypothesisId:row.hypothesisId,target:target(row.target),ruleIds:ids(row.ruleIds)});
    const effect = (key, map) => { const e = map.get(key); if (!e) throw new Error("共用判断的来源效果缺失。");
      return canonical({...origin(e),roles:Object.fromEntries(Object.entries(e.roles || {}).map(([role,id]) => [role,id == null ? null : node(id)])),
        status:e.status,formation:e.formation,applicability:e.applicability,candidateStatus:e.candidateStatus,patternPhase:e.patternPhase ?? null,
        counter:e.counterConditions?.value ?? null,conditions:e.conditionResults || {}});
    };
    const useful = r => {
      const present = r.presentNodeIds.map(node);
      return canonical({...origin(r),perspective:r.perspective,objectType:r.objectType,object:r.object,role:r.role,priority:r.priority ?? null,
        choiceKey:r.choiceKey ?? null,status:r.status,present:{visible:ids(present.filter(n => n.role === 'stem').map(n => n.char)),
          hidden:ids(present.filter(n => n.role === 'hidden').map(n => n.char))},missing:ids(r.missing),conflicts:ids(r.conflicts)});
    };
    if (context === natal) normalNatal = {patterns:distinct(shared.natal.patterns.map(r => canonical({...origin(r),kind:r.kind,name:r.name,selectionStatus:r.selectionStatus,
      patternResult:r.patternResult,missing:ids(r.missing),conflicts:ids(r.conflicts)}))),useful:distinct(shared.natal.useful.map(useful)),
      notes:distinct(shared.natal.notes.map(r => canonical({role:r.role,ruleIds:ids(r.ruleIds),conditions:distinct(r.effectKeys.map(key => effect(key,natalEffects)))})))};
    for (const row of stage.relations) {
      if (![-1,0,1].includes(row.benefitSign)) throw new Error("共用关系归类缺失或无效。");
      if (!row.edgeIds.length) throw new Error("共用当期关系缺少真实作用边。");
      const realEdges = distinct(row.edgeIds.map(edge)), allIds = ids([...row.nodeIds,...row.edgeIds.flatMap(id => {const e = edges.get(id);return [e.from,e.to,...(e.participants || []),...(e.hiddenIds || [])];})]);
      const primaryParticipants = distinct(periodParticipantsFor(context,{edgeIds:row.edgeIds}).map(nodeValue));
      const participants = distinct(allIds.map(node));
      const scopeRole = periodRoleFor(stage.precision,primaryParticipants), group = periodRoleFor(precision,primaryParticipants);
      if (row.periodRole !== scopeRole || (scopeRole !== (context.scopeId === "natal" ? "NATAL" : "CURRENT"))) throw new Error("共用当期关系的真实主证范围不一致。");
      const first = realEdges[0], {participants:ignored,...relation} = first;
      const descriptor = canonical({dayMaster:natal.dayMaster,family:'relation',benefitSign:row.benefitSign,relation,state:edges.get(row.edgeIds[0]).relation_presence || 'PRESENT',
        sourceId:'graph',sourceVersion:'v1',ruleSet:'graph',ruleIds:ids(row.baseRuleIds),hypothesisId:'default',
        roles:{bindings:{},target:first,participants,edges:realEdges},context:{monthBranch},judgment:{role:row.role,
          basis:distinct(row.scopeEffectKeys.map(key => effect(key,scopeEffects)))}});
      const key = stableKey(descriptor), conclusions = stage.conclusions.filter(c => c.relations.some(r => r.key === row.key));
      features.push({key,descriptor,family:'relation',benefitSign:row.benefitSign,group,primaryParticipants,text:row.text,status:row.status,rank:row.role,assumption:false,
        support:[...new Set([row.text,...conclusions.map(c => c.text)])],
        trace:{...provenance(group),benefitBasis:row.benefitBasis,nodeIds:allIds,edgeIds:ids(row.edgeIds),ruleIds:ids(row.ruleIds),effectKeys:ids([...row.basisEffectKeys,...row.scopeEffectKeys])}});
    }
    for (const row of stage.useRelations) {
      if (![-1,0,1].includes(row.benefitSign)) throw new Error("共用喜忌归类缺失或无效。");
      if (!["USEFUL","ADVERSE"].includes(row.nature)) throw new Error("共用喜忌作用的性质无效。");
      row.matchNodeIds.forEach(node);
      const primaryParticipants = distinct(periodParticipantsFor(context,{nodeIds:row.matchNodeIds}).map(nodeValue));
      const scopeRole = periodRoleFor(stage.precision,primaryParticipants), group = periodRoleFor(precision,primaryParticipants);
      if (row.periodRole !== scopeRole || (scopeRole !== (context.scopeId === "natal" ? "NATAL" : "CURRENT"))) throw new Error("共用喜忌作用的真实主证范围不一致。");
      const ruleIds = ids(row.basisRows.flatMap(r => r.ruleIds)), effectKeys = ids(row.basisRows.flatMap(r => r.effectKeys));
      effectKeys.forEach(key => effect(key,natalEffects));
      const descriptor = canonical({dayMaster:natal.dayMaster,family:'timing-use',benefitSign:row.benefitSign,nature:row.nature,
        current:{glyphChar:row.glyphChar,matchedChar:row.matchedChar},
        uses:distinct(row.basisRows.map(r => canonical({...useful(r),opposed:r.opposed}))),
        roles:{bindings:{},target:node(row.actorId),participants:distinct(row.nodeIds.map(node)),edges:distinct(row.edgeIds.map(edge))}});
      features.push({key:stableKey(descriptor),descriptor,family:'timing-use',benefitSign:row.benefitSign,group,nature:row.nature,primaryParticipants,
        text:row.text,status:row.status,rank:row.role,assumption:false,support:[row.text],
        trace:{...provenance(group),benefitBasis:row.benefitBasis,nodeIds:ids(row.nodeIds),edgeIds:ids(row.edgeIds),ruleIds,effectKeys}});
    }
  }
  features.sort((a,b) => compare(a.key,b.key));
  if (new Set(features.map(f => f.key)).size !== features.length) throw new Error("共用命理关系的学习身份重复。");
  const x = features.length ? 1 / Math.sqrt(features.length) : 0;
  return {features:features.map(f => ({...f,modelKey:createHash('sha256').update(f.key).digest('hex'),x})),rejected:[],
    graph:{nodes:ctx.nodes.map(n => Object.fromEntries(['id',...NODE_FIELDS,'owner','pillarKey','period'].filter(k => n[k] !== undefined).map(k => [k,n[k]]))),edges:ctx.relations.map(e => ({...e}))},
    background:{monthBranch,judgments:normalNatal}};
}

/** 日、八字月、八字年分别构建输入；周期内交运沿用次日边界分段。 */
const reportInputs = new Map();

export function buildMarketSample(variant, startMs, endMs = startMs + DAY_MS, day = new Date(startMs).toISOString().slice(0, 10), interval = "1d") {
  const birth = resolveMarketBirth(variant), offset = birth.standardOffset * 60000;
  if (![startMs, endMs].every(Number.isSafeInteger) || startMs < instantOf(birth) || endMs <= startMs) throw new Error("预测区间无效或早于出生时刻。");
  if (!["male", "female"].includes(variant.gender)) throw new Error("性别组合无效。");
  if (!["1d", "1M", "1Y"].includes(interval)) throw new Error("学习周期须为日、八字月或八字年。");
  const precision = ({ "1d": "day", "1M": "month", "1Y": "year" })[interval];
  const periodsFor = interval === "1Y" ? baziYears : baziMonths;
  if (interval !== "1d") {
    const period = periodsFor(startMs, startMs + DAY_MS, birth.standardOffset).find(p => p.startMs === startMs);
    if (!period || period.endMs !== endMs || day !== new Date(startMs).toISOString().slice(0, 10)) throw new Error(`样本起止须对应完整${interval === "1Y" ? "八字年" : "八字月"}。`);
  }
  const referenceMs = Date.parse(day + "T00:00:00Z") - offset;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(referenceMs) || referenceMs < instantOf(birth)) throw new Error("命理匹配日期无效或早于出生时刻。");
  const reportKey = at => stableKey({ birthDate: variant.birthDate, birthTime: variant.birthTime, timeZone: variant.timeZone,
    timeBasis: variant.timeBasis, solarTime: variant.solarTime, gender: variant.gender, precision, at });
  const reportAt = (at, clone = true) => {
    const key = reportKey(at);
    let value = reportInputs.get(key);
    if (!value) {
      const transit = buildTransit(fromInstant(at, birth.standardOffset), birth, variant.gender); transit.precision = precision;
      const report = buildAnalysis(transit, { birth, gender: variant.gender });
      const ctx = report.summary.stageContexts.at(-1).scope.analysisContext, display = projectProfessionalAnalysis(report.professionalAnalysis);
      value = { input: featuresFromReport(report), timeRange: ctx.timeRange,
        analysis: {...display,sections:display.sections.filter(s => ["格局","喜忌","命局"].includes(s.title) || s.scopeId === ctx.scopeId)},
        natal: report.panel.natalPillars.map(p => p.ganZhi),
        transit: report.panel.timePillars.map(p => ({ layer: p.stageKey, label: p.label, ganZhi: p.ganZhi })) };
    }
    reportInputs.delete(key); reportInputs.set(key, value);
    while (reportInputs.size > 2) reportInputs.delete(reportInputs.keys().next().value);
    return clone ? structuredClone(value) : value;
  };
  const sliceAt = (at, priorMs) => {
    // 保留原先先算本期的报错顺序；预先保留即将消费的前期，避免两槽互相挤出。
    const priorKey = reportKey(priorMs), cachedPrior = reportInputs.get(priorKey);
    if (cachedPrior) { reportInputs.delete(priorKey); reportInputs.set(priorKey, cachedPrior); }
    const view = reportAt(at), input = view.input;
    const prior = priorMs >= instantOf(birth) ? reportAt(priorMs, false).input.features : [];
    const priorKeys = new Set(prior.filter(f => f.group === "CURRENT").map(f => unclassifiedKey(f.descriptor)));
    const currentKeys = new Set(input.features.filter(f => f.group === "CURRENT").map(f => unclassifiedKey(f.descriptor)));
    const features = input.features.map(f => {
      const current = f.group === "CURRENT", activation = current ? priorKeys.has(unclassifiedKey(f.descriptor)) ? "CONTINUING" : "ENTERING" : null;
      const descriptor = canonical({ ...f.descriptor, timing: { granularity: current ? precision : f.trace.sourcePrecision,
        ...(current ? {activation} : {}), sourceRules: [],
        layers: [...new Set(f.descriptor.roles.participants.filter(n => n.layer === "transit").map(n => n.position))].sort(compare) } });
      const key = stableKey(descriptor);
      return { ...f, key, descriptor, modelKey: createHash("sha256").update(key).digest("hex"),
        ...(current ? {timingStatus: `${({ year: "当年", month: "当月", day: "当日" })[precision]}${activation === "ENTERING" ? "进入应期" : "延续作用"}`} : {}),
        trace: { ...f.trace, referenceMs: at, ...(current ? {window:view.timeRange} : {}) } };
    });
    return { ...input, features, timing: { calendar: "BAZI_DAY_APPROX", interval, granularity: precision, day, startMs, endMs, referenceMs: at,
      offsetMinutes: birth.standardOffset, natal: view.natal, analysis: view.analysis,
      transit: view.transit,
      phases: { entering: features.filter(f => f.descriptor.timing.activation === "ENTERING").length,
        continuing: features.filter(f => f.descriptor.timing.activation === "CONTINUING").length,
        exiting: prior.filter(f => f.group === "CURRENT" && !currentKeys.has(unclassifiedKey(f.descriptor))).length },
      status: `按${({ year: "八字年", month: "八字月", day: "日K" })[precision]}近似匹配八字岁运及应期；交节次日换月换年，只采用已核成立输入，贡献正负按已核归类，大小由行情反馈学习` } };
  };
  if (interval === "1d") return sliceAt(referenceMs, referenceMs - DAY_MS);
  const chart = buildChart(birth), count = Math.max(10, Math.ceil((new Date(endMs).getUTCFullYear() - birth.getFullYear()) / 10) + 1);
  const boundaries = [...new Set([startMs, ...getLuckPillars(birth, variant.gender, chart.pillars.year, chart.pillars.month, count)
    .flatMap(p => [p.startDate, p.endDate]).map(d => Math.floor((instantOf(d) + offset) / DAY_MS) * DAY_MS + DAY_MS)
    .filter(t => t > startMs && t < endMs), endMs])].sort((a, b) => a - b);
  const priorMonth = periodsFor(startMs - DAY_MS, startMs, birth.standardOffset).find(p => p.endMs === startMs);
  const parts = boundaries.slice(0, -1).map((from, i) => ({ from, to: boundaries[i + 1],
    sample: sliceAt(from - offset, (i ? from - DAY_MS : priorMonth.startMs) - offset) }));
  const accumulated = new Map(), baseExposure = new Map();
  for (const part of parts) for (const f of part.sample.features) {
    const fraction = (part.to - part.from) / (endMs - startMs), old = accumulated.get(f.key);
    const baseKey = unclassifiedKey(f.descriptor);
    baseExposure.set(baseKey,(baseExposure.get(baseKey) || 0)+fraction);
    const range = { startMs: part.from, endMs: part.to, referenceMs: part.from - offset };
    if (old) { old.exposure += fraction; old.trace.timingRanges.push(range); old.primaryParticipants = distinct([...old.primaryParticipants, ...f.primaryParticipants]); }
    else accumulated.set(f.key, { ...f, exposure: fraction, trace: { ...f.trace, timingRanges: [range] } });
  }
  const features = [...accumulated.values()].sort((a, b) => compare(a.key, b.key));
  const norm = Math.sqrt([...baseExposure.values()].reduce((sum, exposure) => sum + exposure ** 2, 0));
  const first = parts[0].sample;
  return { ...first, features: features.map(f => ({ ...f, x: norm ? f.exposure / norm : 0 })),
    rejected: parts.flatMap(p => p.sample.rejected), timing: { ...first.timing,
      segments: parts.map(p => ({ ...p.sample.timing, startMs: p.from, endMs: p.to, day: new Date(p.from).toISOString().slice(0, 10) })) } };
}

/** 只有真实当前关系转换周期别名，背景保留原来源与柱位。 */
export function sharedModelKey(descriptor, interval, group = "CURRENT") {
  const position = interval === "1d" ? "day" : interval === "1M" ? "month" : interval === "1Y" ? "year" : null;
  if (!position) throw new Error("共享学习周期无效。");
  if (!["CURRENT", "BACKGROUND"].includes(group)) throw new Error("共享学习组别无效。");
  const convert = value => {
    if (Array.isArray(value)) return value.map(convert);
    if (!value || typeof value !== "object") return value;
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convert(item)]));
    if (group === "CURRENT" && result.layer === "transit" && result.position === position) result.position = "CURRENT";
    if (result.directed === false && Array.isArray(result.participants)) result.participants = distinct(result.participants);
    return result;
  };
  const value = convert(descriptor);
  value.roles.participants = distinct(value.roles.participants);
  value.roles.edges = distinct(value.roles.edges);
  if (group === "CURRENT") value.timing.granularity = "CURRENT";
  value.timing.layers = [...new Set(value.timing.layers.map(layer => group === "CURRENT" && layer === position ? "CURRENT" : layer))].sort(compare);
  value.timing.sourceRules = distinct(value.timing.sourceRules);
  return createHash("sha256").update("shared-v6:" + stableKey(value)).digest("hex");
}

export function buildPeriodMarketSample(...args) {
  const raw = buildMarketSample(...args);
  const features = raw.features.map(f => ({ ...f, modelKey: sharedModelKey(f.descriptor, raw.timing.interval, f.group) }));
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const keys = new Set(), modelKeys = new Set(), interval = raw.timing.interval;
  for (const f of features) {
    check([-1,0,1].includes(f.benefitSign) && f.descriptor.benefitSign === f.benefitSign, "关系归类缺失或不一致。");
    check(typeof f.key === "string" && f.key && typeof f.modelKey === "string" && f.modelKey, "特征身份缺失。");
    check(!keys.has(f.key) && !modelKeys.has(f.modelKey), "特征身份重复。");
    keys.add(f.key); modelKeys.add(f.modelKey);
    check(Number.isFinite(f.x) && f.x >= 0, "原特征输入须为有限非负数。");
    const participants = f.descriptor.roles.participants;
    check(Array.isArray(participants) && participants.length, "关系参与者缺失。");
    for (const n of participants) {
      check(n && ["natal", "transit"].includes(n.layer) && ["stem", "branch", "hidden"].includes(n.role), "关系参与者层或角色无效。");
      const permitted = n.layer === "natal" ? ["year", "month", "day", "hour"]
        : interval === "1Y" ? ["luck", "year"] : interval === "1M" ? ["luck", "year", "month"] : ["luck", "year", "month", "day"];
      check(permitted.includes(n.position), "关系参与者位置超出当前精度。");
    }
    const layers = [...new Set(participants.filter(n => n.layer === "transit").map(n => n.position))].sort(compare);
    check(Array.isArray(f.descriptor.timing.layers) && stableKey(layers) === stableKey([...new Set(f.descriptor.timing.layers)].sort(compare)), "关系岁运层与参与者不一致。");
    check(Array.isArray(f.primaryParticipants), "缺少实际主证参与者。");
    check(f.primaryParticipants.every(n => n && participants.some(p => NODE_FIELDS.every(k => (p[k] ?? null) === (n[k] ?? null)))), "主证参与者不属于原关系。");
    check(f.group === periodRoleFor(raw.timing.granularity, f.primaryParticipants), "共用关系的真实主证范围不一致。");
  }
  return { ...raw, features };
}

export function labelFromCloses(close, prevClose) {
  if (![close, prevClose].every(v => typeof v === "number" && Number.isFinite(v) && v > 0)) throw new Error("缺少有效收盘及前收价格。");
  const change = close / prevClose - 1;
  if (!Number.isFinite(change)) throw new Error("涨跌率无效。");
  return { y: close === prevClose ? null : close > prevClose ? 1 : 0, change, close, prevClose };
}
/** 前11个同周期的绝对收盘涨跌幅均值；缺数和全平盘不得补造倍率。 */
export function withReturnStrength(actual, history) {
  if (!Array.isArray(history) || history.length > RETURN_WINDOW || history.some(p => p.change !== null && !Number.isFinite(p.change))) throw new Error("幅度基准数据无效。");
  const count = history.filter(p => p.change !== null).length;
  const status = count < history.length ? "MISSING_HISTORY" : count < RETURN_WINDOW ? "SHORT_HISTORY" : "READY";
  const meanAbsChange = status === "READY" ? history.reduce((sum, p) => sum + Math.abs(p.change) / RETURN_WINDOW, 0) : null;
  if (meanAbsChange !== null && !Number.isFinite(meanAbsChange)) throw new Error("幅度基准超出有效数值范围。");
  const strength = meanAbsChange > 0 ? Math.abs(actual.change) / meanAbsChange : null;
  if (strength !== null && !Number.isFinite(strength)) throw new Error("相对涨跌幅超出有效数值范围。");
  return { ...actual, strength, benchmark: { window: RETURN_WINDOW, count, status: status === "READY" && meanAbsChange === 0 ? "ZERO_BASELINE" : status, meanAbsChange, periods: history } };
}

/** 大小仅比较前11期同周期均幅，吸收机器等幅误差，不改变学习强度。 */
export function magnitudeLabel(actual) {
  if (actual.y === null || actual.benchmark?.status !== "READY" || !(actual.benchmark.meanAbsChange > 0) || !(actual.strength > 0)) return null;
  return Number(actual.strength > 1 + 32 * Number.EPSILON);
}

/** 仅评估冻结预测；调用方先按共同日期、模式和初始期筛选。 */
export function predictionMetrics(rows, { directionOnly = false, common = false } = {}) {
  const all = rows.filter(r => r.actual), flat = all.filter(r => r.actual.y === null).length;
  const eligible = all.filter(r => r.actual.y !== null && (common || r.featureCount > 0));
  const directed = eligible.filter(r => common ? r.direction === 1 || r.direction === -1 : r.direction !== 0);
  const metrics = { total: rows.length, eligible: eligible.length, flat, missing: rows.length - all.length,
    empty: all.filter(r => !r.featureCount).length,
    up: eligible.filter(r => r.actual.y === 1).length, down: eligible.filter(r => r.actual.y === 0).length,
    coverage: eligible.length ? directed.length / eligible.length : null,
    accuracy: directed.length ? directed.filter(r => Number(r.direction > 0) === r.actual.y).length / directed.length : null };
  if (common) return { ...metrics, undirected: eligible.length - directed.length };
  if (directionOnly) return metrics;
  return { ...metrics,
    brier: eligible.length ? eligible.reduce((s, r) => s + (r.p - r.actual.y) ** 2, 0) / eligible.length : null,
    logloss: eligible.length ? eligible.reduce((s, r) => s + Math.max(r.z, 0) + Math.log1p(Math.exp(-Math.abs(r.z))) - r.actual.y * r.z, 0) / eligible.length : null,
    alwaysUpAccuracy: eligible.length ? eligible.filter(r => r.actual.y === 1).length / eligible.length : null,
    alwaysUpCoverage: eligible.length ? 1 : null };
}
