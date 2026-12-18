import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, openSync, closeSync, statSync, existsSync, realpathSync, renameSync, rmSync } from "node:fs";
import { resolve, dirname, join, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { gzipSync, gunzipSync } from "node:zlib";
import { annotatePillar, padGanZhi, buildChart, fromInstant, instantOf, getLuckPeriods, getYearStemBranch, getMonthStemBranch, getDayStemBranch, solarTermDate } from "../src/calendar.js";
import { STEM_ELEMENTS, BRANCH_ELEMENTS } from "../src/constants.js";
import { parseCalendarDate } from "../src/calendar-time.js";
import { FEATURE_VERSION, SHARED_FEATURE_VERSION, DAY_MS, RETURN_WINDOW, withReturnStrength, baziMonths, baziYears, buildPeriodMarketSample, resolveMarketBirth, newModel, predict, predictMarket, magnitudeLabel, labelFromCloses, stableKey, predictionMetrics } from "../src/market-model.js";

import { MODEL_ALGORITHM, LEARNING_BATCH_SIZE, featureIndex } from "../src/lightgbm-model.js";
import { LightGBMTrainer } from "../src/lightgbm-trainer.js";
import { CommonMarket, COMMON_ASSET, COMMON_FEATURE_VERSION, COMMON_UNCOVERED, commonScope, commonName, commonInput } from "./market-common.mjs";
import { marketBirthTimeZone, localDay, downloadCategory, validDownloadCategory, downloadDayLimit, alpacaConfigured, retryAfter,
  searchInstruments, resolveInstrument, sourceAsset, fetchAlpacaPage, fetchEastmoneyWindow } from "../src/market-data.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const STATE_DIR = join(ROOT, "runtime", "state");
export const BTC_ID = "btc-usd-cmc";
export const PUBLIC_BTC_ID = "btc-usd-bitstamp";
export const FIRST_BTC = Date.UTC(2020, 11, 31);
const json = JSON.stringify;
const parse = value => value == null ? null : JSON.parse(value);
const pack = value => gzipSync(json(value));
const idleForecastReaders = new WeakMap();
const unpack = value => value == null ? null : JSON.parse(gunzipSync(value).toString("utf8"));
const predictionSummary = ({ contributions, mode, timing, replayed, stale, ...summary }) => summary;
const publicPrediction = p => ({ ...predictionSummary(p), contributions: p.contributions.map(({ key, modelKey, descriptor, trace, ...display }) => ({ ...display, featureId: modelKey || hash(key), ranges: display.present ? [...new Map((trace?.timingRanges || []).map(({startMs,endMs,referenceMs}) => [stableKey([startMs,endMs,referenceMs]),{startMs,endMs,referenceMs}])).values()].sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs) : [] })) });
const dayStart = ms => Math.floor(ms / DAY_MS) * DAY_MS;
const dayText = ms => new Date(ms).toISOString().slice(0, 10);
const sessionDay = s => Date.parse(s.day + "T00:00:00Z");
const beforeBirth = (birth, day, startMs) => startMs < birth.instantMs
  || sessionDay({ day }) - birth.standardOffset * 60000 < birth.instantMs;
const hash = value => createHash("sha256").update(value).digest("hex");
// 本次只改服务生命周期。保留已训练模型身份；后续文件内容变化仍会生成新身份。
const engineSource = readFileSync(fileURLToPath(import.meta.url), "utf8");
const engineIdentity = hash(engineSource.replace(/(const lifecycleFingerprint = ")[a-f0-9]{64}(";)/, (_, left, right) => left + "0".repeat(64) + right));
const lifecycleFingerprint = "140023a6278b421c09d247e43e5e6bb6be84ee93a4dd7e32ec63c0e250044b31";
const ENGINE_VERSION = engineIdentity === lifecycleFingerprint ? "83a8045f2ff9cedcbef263ceb291344739560b777ad69b622baa9de6b966973a" : hash(engineSource);
const learningRequestFor = job => ({ requestId: job.groupId, settings: { assetId: job.payload.assetId, variantId: job.payload.variantId,
  interval: job.payload.interval || "1d", from: job.payload.from, to: job.payload.to, rounds: job.roundCount || 1 },
  jobId: `${job.assetId}/learn:${job.groupId}:1/${job.day}` });
const ACTIVE_JOBS = "COALESCE(json_extract(data,'$.reason'),'') <> 'legacy' AND json_extract(data,'$.phase') IN ('LOCAL','FETCH','BUILD','APPLY','TRAIN','QUEUED','EXPORT')";
const stopTimer = (job, now) => {
  if (job.runningSince != null) job.elapsedMs = (job.elapsedMs || 0) + Math.max(0, now - job.runningSince);
  job.runningSince = null;
};
const publication = (model, identity) => ({ publicationRevision: model?.publicationRevision || 0, predictionReady: displayModelReady(model, identity) });
const TRAINING_MODE = "LIGHTGBM_ACCUMULATE_V2";
const SHARED_SCOPE = "variant-period";
const intervals = ["1d", "1M", "1Y"];
const periodName = i => ({ "1d":"日","1M":"八字月","1Y":"八字年" })[i];
const periodsFor = i => i === "1Y" ? baziYears : baziMonths;
const unitKey = unit => `${unit.interval}:${unit.startMs}`;
const compareKey = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };
const feedbackKey = unit => [unit.feedbackAt, 1, intervals.indexOf(unit.interval), unit.startMs];
const nextEvent = plan => {
  let next = null;
  for (const unit of plan.targets) for (const key of [[unit.startMs, 0, intervals.indexOf(unit.interval), unit.startMs], feedbackKey(unit)]) {
    if ((plan.cursor == null || compareKey(key, plan.cursor) > 0) && (!next || compareKey(key, next.key) < 0)) next = { unit, key };
  }
  return next;
};
export const isDatabaseBusy = error => Number.isInteger(error?.errcode) && (error.errcode & 255) === 5;
const sqliteSupported = version => compareKey(version.split(".").map(Number), [3, 51, 3]) >= 0;
const periodState = () => ({ processedCount: 0, updateCount: 0, skippedAmplitude: 0, firstMs: null, evalFrom: null, lastProcessedSession: null, lastTrainedSession: null });
const modelDates = (model, interval) => ({ lastProcessedSession: model.experienceByInterval?.[interval]?.lastProcessedSession ?? null,
  lastTrainedSession: model.experienceByInterval?.[interval]?.lastTrainedSession ?? null });
export const SERVICE_VERSION = hash(["scripts/market-server.mjs", "scripts/market-common.mjs", "src/market-model.js", "src/market.js", "src/market-data.js", "market.html"].map(p => hash(readFileSync(join(ROOT, p)))).join(":") + ":" + sourceIdentity(ROOT));
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const assert = (ok, message, status = 400) => { if (!ok) fail(message, status); };
const validRequestId = id => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
function modelScopeOf(scope = "dedicated") {
  assert(scope === "dedicated" || scope === "common", "模型类别无效。");
  return scope;
}
const queryModelScope = url => modelScopeOf(url.searchParams.has("modelScope") ? url.searchParams.get("modelScope") : undefined);
export const BTC_ASSET = { assetId: BTC_ID, name: "比特币", type: "crypto", symbol: "BTC", market: "", chain: "Bitcoin", quoteCurrency: "USD", priceBasis: "unadjusted", dataSource: "cmc", dayBoundary: { timeZone: "UTC", openTime: "00:00", closeTime: "00:00", closeDayOffset: 1 } };
export const BITSTAMP_ASSET = { ...BTC_ASSET, assetId: PUBLIC_BTC_ID, name: "比特币（Bitstamp公开行情）", dataSource: "bitstamp" };
const isAutoBtc = id => id === BTC_ID || id === PUBLIC_BTC_ID;
const historyBase = id => id === PUBLIC_BTC_ID ? Date.UTC(2011, 11, 31) : FIRST_BTC;
const continuousDays = (id, category) => isAutoBtc(id) || category === "crypto";
const feedbackTime = (fixedDaily, period, next) => fixedDaily ? period.endMs : next?.startMs ?? period.endMs;
const covered = (ranges, from, to) => ranges === null || ranges.some(r => r.from <= from && r.to >= to);
const finishedDayLimit = (asset, interval, now) => {
  const category = interval === "1d" && downloadCategory(asset);
  return category ? downloadDayLimit(category, now) : dayStart(now);
};
function validateDownloadRange(category, { from, to }, now) {
  assert([from, to].every(t => Number.isSafeInteger(t) && t === dayStart(t))
    && from >= Date.UTC(1600, 0, 1) && from < to && to <= Date.UTC(2201, 0, 1) && to <= downloadDayLimit(category, now),
  "请选择有效的已结束日K起止日期，起止日期均包含。");
}
function loadConfig(stateDir, strict = false) {
  try {
    const config = parse(readFileSync(join(stateDir, "config.json"), "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
    return config;
  } catch (error) {
    if (error.code === "ENOENT" || !strict) return {};
    fail("本地行情配置无法读取或格式无效，未覆盖原配置。", 409);
  }
}
function saveDataConfig(stateDir, body) {
  const keys = ["alpacaKeyId", "alpacaSecret"];
  assert(keys.every(key => typeof body[key] === "string" && body[key].trim() && body[key].length <= 200
    && !/[\r\n\u0000]/.test(body[key])), "请填写有效的 Alpaca Key ID 和 Secret（各不超过200字符）。");
  const config = loadConfig(stateDir, true), path = join(stateDir, "config.json"), tmp = join(stateDir, ".config-" + randomUUID());
  for (const key of keys) config[key] = body[key].trim();
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, json(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch {
    rmSync(tmp, { force: true });
    fail("无法保存本地行情配置，原配置保持。", 500);
  }
  return { alpacaConfigured: true };
}
function hideCredentials(message, config) {
  return [config.cmcApiKey, config.alpacaKeyId, config.alpacaSecret].filter(v => typeof v === "string" && v)
    .sort((a, b) => b.length - a.length).reduce((text, value) => text.replaceAll(value, "[隐藏]"), String(message));
}
export const BTC_BIRTH = { recordId: "btc-birth", kind: "onchain", birthDate: "2009-01-03", birthTime: "18:15", timeZone: "Asia/Shanghai", timeBasis: "standard", source: "用户指定研究方案：北京时间" };
export function sourceIdentity(root = ROOT) {
  const paths = ["src/market-model.js", "src/market-data.js", "src/lightgbm-model.js", "src/lightgbm-trainer.js", "scripts/train_market_model.py", "requirements.txt", "src/market-period-weight.js", "src/analysis.js", "src/calendar.js", "src/calendar-time.js", "src/constants.js", "src/knowledge.js", "src/cases.js", "src/publicCases.js", "assets/solar-terms.js"];
  return hash(paths.map(p => `${p}:${hash(readFileSync(join(root, p)))}`).join("\n") + FEATURE_VERSION);
}
export function validateAsset(input) {
  assert(input && typeof input === "object", "缺少资产资料。");
  const fields = ["assetId", "name", "type", "symbol", "market", "chain", "quoteCurrency", "priceBasis", "dataSource"];
  const a = Object.fromEntries(fields.map(k => [k, input[k] ?? ""]));
  if (input.dataAssetId !== undefined) {
    assert(typeof input.dataAssetId === "string" && input.dataAssetId !== a.assetId, "请选择独立的已下载行情。");
    a.dataAssetId = input.dataAssetId;
  }
  assert(fields.every(k => typeof a[k] === "string"), "资产字段必须是文本。");
  assert(/^[a-zA-Z0-9._:-]{1,100}$/.test(a.assetId), "资产标识只允许字母、数字、点、下划线、冒号及短横线。");
  assert(a.name.trim() && a.symbol.trim() && a.quoteCurrency.trim() && a.dataSource.trim(), "资产名称、代码、计价及来源不能为空。");
  assert(["stock", "crypto"].includes(a.type) && (a.type === "stock" ? a.market && !a.chain
    : !a.market && (a.chain || downloadCategory({ ...a, assetId: a.dataAssetId || a.assetId }) === "crypto")), "请选择股票市场或数字货币所属链。");
  assert(["unadjusted", "adjusted"].includes(a.priceBasis), "价格口径须为不复权或统一复权。");
  const d = input.dayBoundary;
  assert(d && typeof d.timeZone === "string" && /^\d{2}:\d{2}$/.test(d.openTime) && /^\d{2}:\d{2}$/.test(d.closeTime), "请明确日边界时区和开收盘时间。");
  for (const t of [d.openTime, d.closeTime]) assert(+t.slice(0, 2) < 24 && +t.slice(3) < 60, "日边界时刻无效。");
  assert([0, 1].includes(d.closeDayOffset), "收盘日偏移须为0或1。");
  try { localDay(0, d.timeZone); } catch { fail("日边界时区无效。"); }
  a.dayBoundary = { timeZone: d.timeZone, openTime: d.openTime, closeTime: d.closeTime, closeDayOffset: d.closeDayOffset };
  if (isAutoBtc(a.assetId)) {
    const builtin = a.assetId === BTC_ID ? BTC_ASSET : BITSTAMP_ASSET;
    assert(stableKey({ ...a, name: builtin.name }) === stableKey(builtin), "内置BTC行情身份不能修改。", 409);
  }
  return a;
}
const assetIdentity = ({ deleted, ...asset }) => stableKey({ ...asset, name: null });
const actualValue = a => a ? stableKey({ y: a.y, change: a.change, close: a.close, prevClose: a.prevClose, strength: a.strength, benchmark: a.benchmark }) : null;
const learningValue = a => a ? stableKey({ y: a.y, strength: a.strength }) : null;
function normalizeBirth(record, kind) {
  const r = { recordId: record?.recordId || kind, kind, birthDate: record?.birthDate || null, birthTime: record?.birthTime || null,
    timeZone: record?.timeZone || "Asia/Shanghai", timeBasis: record?.timeBasis || "standard", source: record?.source || "待补资料" };
  if (record?.solarTime !== undefined) {
    assert(record.solarTime === "zone-meridian", "真太阳时口径无效。");
    r.solarTime = record.solarTime;
  }
  if (record?.gender !== undefined) {
    assert(["male", "female"].includes(record.gender), "请选择男性或女性。");
    r.gender = record.gender;
  }
  if (record?.longitude !== undefined) {
    assert(typeof record.longitude === "number" && Number.isFinite(record.longitude)
      && record.longitude >= -180 && record.longitude <= 180, "出生地经度须为 -180° 至 180°，东经为正，西经为负。");
    r.longitude = record.longitude;
  }
  assert(typeof r.recordId === "string" && typeof r.source === "string", "出生记录标识或来源无效。");
  assert(marketBirthTimeZone(r.timeZone) && ["civil", "standard"].includes(r.timeBasis), "出生时区或记录口径无效。");
  if (r.birthDate && r.birthTime) assert(record.timeZone && record.timeBasis, "齐全的出生记录必须明确提供时区和记录口径。");
  if (r.birthDate) {
    assert(typeof r.birthDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.birthDate), "出生日期格式无效。");
    assert(Number(r.birthDate.slice(0, 4)) <= 2200, "出生年份须在1600至2200年内。");
    parseCalendarDate(r.birthDate, "12:00");
  }
  if (r.birthTime) { assert(typeof r.birthTime === "string" && /^\d{2}:\d{2}$/.test(r.birthTime), "出生时刻须精确到分钟。"); parseCalendarDate("2000-01-01", r.birthTime); }
  if (r.birthDate && r.birthTime) resolveMarketBirth(r);
  return r;
}
export function validateBar(bar, asset, session, now) {
  assert(bar && session && bar.startMs === session.startMs && bar.endMs === session.endMs, "日K起止须对应已声明的交易时段。");
  assert(session.endMs <= now, "只接受已收盘日K。");
  const values = [bar.open, bar.high, bar.low, bar.close];
  assert(values.every(v => typeof v === "number" && Number.isFinite(v) && v > 0), "日K价格必须为有限正数，不能用文本或空值代替。");
  assert(typeof bar.volume === "number" && Number.isFinite(bar.volume) && bar.volume >= 0, "成交量必须为有限非负数。");
  assert(bar.high >= Math.max(bar.open, bar.close, bar.low) && bar.low <= Math.min(bar.open, bar.close, bar.high), "日K高低价格矛盾。");
  assert(bar.source === asset.dataSource, "日K来源与资产声明不一致。", 409);
  return { startMs: bar.startMs, endMs: bar.endMs, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume, source: bar.source };
}


const cyclePillars = new Map(Array.from({ length: 60 }, (_, index) => [padGanZhi(index), index]));
function assetDetailsOnly(payload) {
  assert([payload.bars, payload.sessions].every(value => value === undefined || Array.isArray(value) && value.length === 0),
    "人工行情导入已移除，仅可保存资产和出生资料。");
}

/** 仅将已有干支补为统一显示字段，不重选出生或岁运干支。 */
export function panelsFromTiming(timing, interval, bar, day) {
  if (!timing || (timing.interval || "1d") !== interval || timing.startMs !== bar.startMs || timing.endMs !== bar.endMs || timing.day !== day) return null;
  const permitted = interval === "1Y" ? ["luck","year"] : interval === "1M" ? ["luck","year","month"] : ["luck","year","month","day"];
  const required = permitted.filter(layer => layer !== "luck");
  const validNatal = natal => Array.isArray(natal) && natal.length === 4 && natal.every(gz => cyclePillars.has(gz));
  const validTransit = transit => Array.isArray(transit) && transit.every(p => permitted.includes(p.layer) && cyclePillars.has(p.ganZhi))
    && new Set(transit.map(p => p.layer)).size === transit.length && required.every(layer => transit.some(p => p.layer === layer));
  if (!validNatal(timing.natal) || !validTransit(timing.transit)) return null;
  const parts = interval !== "1d" ? timing.segments : [timing];
  if (!Array.isArray(parts) || !parts.length) return null;
  const result = [];
  let cursor = bar.startMs;
  for (const part of parts) {
    if (part.startMs !== cursor || !Number.isSafeInteger(part.endMs) || part.endMs <= cursor || part.endMs > bar.endMs
      || !Number.isSafeInteger(part.referenceMs) || !Number.isSafeInteger(part.offsetMinutes)
      || !validNatal(part.natal) || stableKey(part.natal) !== stableKey(timing.natal) || !validTransit(part.transit)
      || part.day !== (interval !== "1d" ? dayText(part.startMs) : day)) return null;
    const dayMaster = part.natal[2][0];
    const pillar = (gz, label) => annotatePillar({ stem: gz[0], branch: gz[1], ganZhi: gz, index: cyclePillars.get(gz), label,
      stemElement: STEM_ELEMENTS[gz[0]], branchElement: BRANCH_ELEMENTS[gz[1]] }, dayMaster);
    result.push({ from: part.startMs, to: part.endMs, referenceMs: part.referenceMs, analysis:part.analysis, panel: {
      natalPillars: part.natal.map((gz, i) => pillar(gz, ["年柱", "月柱", "日柱", "时柱"][i])),
      timePillars: permitted.flatMap(layer => {
        const p = part.transit.find(p => p.layer === layer);
        return p ? [{ ...pillar(p.ganZhi, p.label), stageKey: layer }] : [];
      })
    } });
    cursor = part.endMs;
  }
  return cursor === bar.endMs ? result : null;
}

/** 展示只消费同身份、已提交的经验，不更改训练。 */
export function displayModelReady(model, identity) {
  return Boolean(model && model.algorithm === MODEL_ALGORITHM && (model.booster || model.iterations > 0) && model.step > 0 && model.identity === identity && !model.replaySources?.length
    && (model.status === "READY" && model.resultComplete === true || ["PAUSED", "STOPPED"].includes(model.status) && model.resultComplete === false));
}

export function forecastCalendar(variant, day, interval = "1d") {
  const birth = resolveMarketBirth(variant), offset = birth.standardOffset * 60000;
  const at = Date.parse(day + "T00:00:00Z"), date = fromInstant(at - offset, birth.standardOffset);
  const natal = buildChart(birth), master = natal.pillars.day.stem;
  const lucks = getLuckPeriods(birth, variant.gender, natal.pillars.year, natal.pillars.month);
  const nextDay = date => Math.floor((instantOf(date) + offset) / DAY_MS) * DAY_MS + DAY_MS;
  const solarYear = point => point.getFullYear() - (instantOf(point) < instantOf(solarTermDate(point.getFullYear(), 2)) ? 1 : 0);
  const luck = lucks.find(l => at - offset >= instantOf(l.startDate) && at - offset < instantOf(l.endDate)) || lucks[0];
  const year = solarYear(date), currentMonth = getMonthStemBranch(date, getYearStemBranch(date).stem);
  const item = (top, pillar, target, precision, active, sub = "", arrow = false) => {
    const p = pillar ? annotatePillar(pillar, master) : null, targetDay = dayText(target);
    return { top, sub, pillar: p, branchGod: p?.hidden[0].tenGod, active,
      data: `data-market-day="${targetDay}" data-market-interval="${precision}" aria-pressed="${active}"`,
      forecastKey: arrow ? `${precision}:${targetDay}` : null };
  };
  const sections = [{ type: "luck", title: "大运", items: lucks.map(l => {
    return item(l.startYear, l.isChildhood ? null : l, nextDay(l.startDate), interval, l.luckNumber === luck?.luckNumber);
  }) }];
  const firstYear = solarYear(luck?.startDate || birth), lastYear = solarYear(fromInstant(instantOf(luck?.endDate || lucks.at(-1).endDate) - 1, birth.standardOffset));
  sections.push({ type: "year", title: "流年", items: Array.from({ length: lastYear - firstYear + 1 }, (_, i) => {
    const y = firstYear + i, start = Math.max(nextDay(solarTermDate(y, 2)), nextDay(luck?.startDate || birth));
    const point = fromInstant(start - offset, birth.standardOffset), p = annotatePillar(getYearStemBranch(point), master);
    return item(y, p, start, "1Y", y === year, `${y - birth.getFullYear()}岁`, true);
  }) });
  const start = nextDay(solarTermDate(year, 2)), end = nextDay(solarTermDate(year + 1, 2));
  const months = baziMonths(start, end, birth.standardOffset);
  sections.push({ type: "month", title: "流月", items: months.map(m => {
    const point = fromInstant(m.startMs - offset, birth.standardOffset), p = getMonthStemBranch(point, getYearStemBranch(point).stem);
    const boundary = fromInstant(m.exactJieMs, birth.standardOffset);
    return item(m.jie, p, m.startMs, "1M", p.order === currentMonth.order, `${boundary.getMonth() + 1}.${boundary.getDate()}`, true);
  }) });
  const y = date.getFullYear(), month = date.getMonth(), count = new Date(Date.UTC(y, month + 1, 0)).getUTCDate();
  sections.push({ type: "day", title: "流日", items: Array.from({ length: count }, (_, i) => {
    const target = Date.UTC(y, month, i + 1), point = fromInstant(target - offset, birth.standardOffset);
    return item(`${month + 1}.${i + 1}`, getDayStemBranch(point), target, "1d", interval === "1d" && target === at, "", true);
  }) });
  return { key: `${year}:${y}-${month + 1}`, sections };
}

/** SQLite连接仅由服务worker写；离线验收可直接使用:memory:。 */
export class MarketStore {
  constructor(path = ":memory:", { readOnly = false, sampleBuilder = buildPeriodMarketSample, identity = sourceIdentity(), now = () => Date.now(), migrationV4 = null } = {}) {
    this.path = path; this.db = new DatabaseSync(path, { readOnly }); this.sampleBuilder = sampleBuilder; this.identity = identity; this.now = now; this.trainer = new LightGBMTrainer(); this.trainingRows = null;
    try {
    this.db.exec("PRAGMA busy_timeout=5000");
    this.runtime = { node: process.versions.node, sqlite: this.db.prepare("SELECT sqlite_version() version").get().version };
    assert(path === ":memory:" || sqliteSupported(this.runtime.sqlite), "请使用本项目已验收的Node运行环境（SQLite至少3.51.3）。", 503);
    this.common = new CommonMarket(this, { pack, unpack, assert, engineVersion: ENGINE_VERSION, assetIdentity, isAutoBtc, intervals, validRequestId });
    if (readOnly) return;
    const version = this.db.prepare("PRAGMA user_version").get().user_version;
    assert([0, 2, 3, 4, 5].includes(version), "数据库结构版本不支持。", 503);
    if (path !== ":memory:") assert(this.db.prepare("PRAGMA journal_mode=WAL").get().journal_mode === "wal", "数据库未进入WAL模式。", 503);
    this.transaction(() => {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assets(assetId TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS birth_variants(variantId TEXT PRIMARY KEY,assetId TEXT,kind TEXT,gender TEXT,revision INTEGER,current INTEGER,data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS current_birth ON birth_variants(assetId,kind,gender) WHERE current=1;
      CREATE TABLE IF NOT EXISTS bars(assetId TEXT,startMs INTEGER,endMs INTEGER,revision INTEGER,data TEXT NOT NULL,PRIMARY KEY(assetId,startMs));
      CREATE TABLE IF NOT EXISTS sessions(assetId TEXT,startMs INTEGER,endMs INTEGER,day TEXT,PRIMARY KEY(assetId,startMs));
      CREATE TABLE IF NOT EXISTS samples(variantId TEXT,generation INTEGER,interval TEXT NOT NULL,startMs INTEGER,data BLOB,label TEXT,processed INTEGER DEFAULT 0,inputIdentity TEXT,PRIMARY KEY(variantId,generation,interval,startMs));
      CREATE TABLE IF NOT EXISTS models(variantId TEXT,generation INTEGER,status TEXT,identity TEXT,summary TEXT,data BLOB NOT NULL,interval TEXT,PRIMARY KEY(variantId,generation));
      CREATE TABLE IF NOT EXISTS predictions(variantId TEXT,generation INTEGER,interval TEXT NOT NULL,startMs INTEGER,mode TEXT,summary TEXT,data BLOB NOT NULL,PRIMARY KEY(variantId,generation,interval,startMs,mode));
      CREATE TABLE IF NOT EXISTS run_state(assetId TEXT,job TEXT,day TEXT,data TEXT NOT NULL,PRIMARY KEY(assetId,job,day));
    `);
      if (version < 3) {
        this.db.exec("DELETE FROM samples; DELETE FROM models; DELETE FROM predictions; DELETE FROM run_state WHERE json_extract(data,'$.type')='learn'");
      }
      if (version === 0) this.migratePeriods();
      if (version === 0) this.db.exec("DROP INDEX IF EXISTS ready_model");
      if(version===3) this.migrateIndependentPeriods(migrationV4);
      for(const [t,c] of [["models","interval"],["samples","inputIdentity"]]) if(!this.db.prepare("PRAGMA table_info("+t+")").all().some(x=>x.name===c)) this.db.exec("ALTER TABLE "+t+" ADD COLUMN "+c+" TEXT");
      if(version!==5) {
        this.migrateLatestModels();
        this.db.exec("DROP INDEX IF EXISTS ready_model");
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS current_period_model ON models(variantId,interval)");
      this.db.exec("CREATE INDEX IF NOT EXISTS sample_input_identity ON samples(variantId,interval,startMs,inputIdentity,generation DESC)");
      this.db.exec("CREATE INDEX IF NOT EXISTS processed_experience ON samples(variantId,processed,generation,interval,startMs)");
      this.db.exec(`CREATE INDEX IF NOT EXISTS market_active_jobs ON run_state(assetId,job,day) WHERE ${ACTIVE_JOBS}`);
      this.db.exec("PRAGMA user_version=5");
      this.common.init();
    });
    const variants = this.db.prepare("SELECT assetId FROM assets").all().flatMap(row => this.variants(row.assetId));
    this.transaction(() => {
      for (const v of variants) for(const interval of intervals) {
        const m = this.currentModel(v,interval);
        if (m && m.status !== "INVALID" && m.identity !== this.modelIdentity(v,interval)) this.saveModel({ ...m, status: "INVALID" });
      }
      this.db.prepare("DELETE FROM run_state WHERE json_extract(data,'$.type')='learn' AND json_extract(data,'$.phase')='DONE'").run();
    });
    } catch (error) { this.db.close(); throw error; }
  }
  migrateIndependentPeriods(context) {
    assert(context?.fromVersion===3&&typeof context.sourceIdentity==="string"&&typeof context.ENGINE_VERSION==="string"&&stableKey(context.runtime)===stableKey(this.runtime)&&Array.isArray(context.variants),"缺少周期升级的旧身份核验资料，未修改训练数据。",409);
    const entries=new Map(context.variants.map(x=>[x.variantId,x]));
    const variants=new Map(this.db.prepare("SELECT data FROM birth_variants").all().map(r=>{const v=parse(r.data);return [v.variantId,v];}));
    const rows=this.db.prepare("SELECT variantId,generation,status,identity,summary FROM models ORDER BY variantId,generation").all().map(r=>({...r,summary:parse(r.summary)}));
    const old=new Map(rows.map(r=>[r.variantId+":"+r.generation,r])),eligible=new Map(),bad=new Map();
    for(const v of variants.values()) {
      const has=this.db.prepare("SELECT 1 FROM models WHERE variantId=? UNION ALL SELECT 1 FROM samples WHERE variantId=? LIMIT 1").get(v.variantId,v.variantId);
      if(!has)continue;
      const entry=entries.get(v.variantId);
      assert(entry&&entry.assetHash===hash(assetIdentity(this.asset(v.assetId)))&&entry.birthHash===hash(stableKey(v)),"升级核验的资产或出生版本不一致，未修改训练数据。",409);
      const samples=this.db.prepare("SELECT generation,interval,startMs,label FROM samples WHERE variantId=? AND processed=1").all(v.variantId);
      for(const interval of ["1d","1M"]) {
        const selected=samples.filter(r=>r.interval===interval),units=this.targetUnits(v,selected),prices=units.length?this.feedbackSnapshot(v,interval,units):null;
        const failed=[];
        for(let i=0;i<selected.length;i++){const r=selected[i],label=parse(r.label),actual=this.actual(v.assetId,r.startMs,interval,v,prices);
          if(!label||learningValue(label)!==learningValue(actual)||label.feedbackAt!==units[i].feedbackAt)failed.push({generation:r.generation,startMs:r.startMs});}
        bad.set(v.variantId+":"+interval,failed);
      }
    }
    for(const r of rows) {
      const q=r.summary,a=q.experienceByInterval?.["1d"]?.updateCount,b=q.experienceByInterval?.["1M"]?.updateCount;
      if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<0||b<0||a+b!==q.step||q.step<=0||a&&b||q.algorithm!==MODEL_ALGORITHM||q.experienceVersion!==2||r.identity!==entries.get(r.variantId)?.expectedIdentity)continue;
      const interval=a>0?"1d":"1M";
      if(r.status==="INVALID"&&!rows.some(child=>child.variantId===r.variantId&&child.identity===r.identity&&child.summary.parentGeneration===r.generation))continue;
      if((bad.get(r.variantId+":"+interval)||[]).some(unit=>unit.generation<=r.generation))continue;
      const data=unpack(this.db.prepare("SELECT data FROM models WHERE variantId=? AND generation=?").get(r.variantId,r.generation).data);
      const native=head=>head&&typeof head.modelString==="string"&&head.modelString.length>0&&Array.isArray(head.trees)&&head.trees.length===head.iterations;
      if(data.algorithm!==MODEL_ALGORITHM||data.step!==q.step||!native(data.booster)||data.magnitude&&!native(data.magnitude)||!Array.isArray(data.featureKeys)||new Set(data.featureKeys).size!==data.featureKeys.length||data.featureKeys.some(key=>!data.featureInfo?.[key]||!(data.counts?.[key]>0)))continue;
      eligible.set(r.variantId+":"+r.generation,{...r,interval});
    }
    for(const [t,c] of [["models","interval"],["samples","inputIdentity"]]) if(!this.db.prepare("PRAGMA table_info("+t+")").all().some(x=>x.name===c))this.db.exec("ALTER TABLE "+t+" ADD COLUMN "+c+" TEXT");
    this.db.exec("DROP INDEX IF EXISTS ready_model");
    const latest=new Map();for(const r of eligible.values())latest.set(r.variantId+":"+r.interval,r);
    const jobs=this.db.prepare("SELECT data FROM run_state WHERE json_extract(data,'$.type')='learn' ORDER BY rowid").all().map(r=>parse(r.data));
    const preservedPlans=new Set();
    for(const job of jobs) {
      let compatible=!!job.learning;
      for(const [id,plan]of Object.entries(job.learning||{})){
        const owned=eligible.get(id+":"+plan.generation);
        if(!owned||owned.interval!==job.payload.interval||latest.get(id+":"+owned.interval)?.generation!==owned.generation)compatible=false;
      }
      if(job.learning&&!compatible){job.learning=null;job.variantCursor=0;job.elapsedMs=0;job.executionStartedAt=null;job.timerIncomplete=false;job.migrationNote="原模型含跨周期经验，本轮需重新开始";}
      if(compatible)for(const [id,plan]of Object.entries(job.learning||{}))if(plan.completedCount<plan.targets.length)preservedPlans.add(id+":"+plan.generation);
      if(["TRAIN","QUEUED","PAUSED"].includes(job.phase)){stopTimer(job,job.updatedAt);job.phase="PAUSED";job.resumePhase="QUEUED";}
      this.saveJob(job);
    }
    for(const r of eligible.values()) {
      const v=variants.get(r.variantId),q={...r.summary},stats=q.experienceByInterval[r.interval];
      q.interval=r.interval;q.learningScope=SHARED_SCOPE;q.experienceVersion=3;q.compatibleInputIdentity=null;q.experienceByInterval={[r.interval]:stats};
      q.skippedAmplitude=stats.skippedAmplitude||0;q.lastProcessedSession=stats.lastProcessedSession;q.lastTrainedSession=stats.lastTrainedSession;
      const unit=stats.lastProcessedSession==null?null:this.targetUnits(v,[{interval:r.interval,startMs:stats.lastProcessedSession}])[0];q.lastFeedbackKey=unit?feedbackKey(unit):null;
      let parent=q.parentGeneration;while(parent!=null&&eligible.get(r.variantId+":"+parent)?.interval!==r.interval)parent=old.get(r.variantId+":"+parent)?.summary.parentGeneration??null;q.parentGeneration=parent;
      const current=latest.get(r.variantId+":"+r.interval)?.generation===r.generation;
      const status=!current?"INVALID":preservedPlans.has(r.variantId+":"+r.generation)?"PAUSED":q.resultComplete?"READY":"STOPPED";
      q.status=status;if(status==="PAUSED"||status==="STOPPED")q.resultComplete=false;
      q.publicationRevision=(q.publicationRevision||0)+Number(current);
      this.db.prepare("UPDATE models SET interval=?,identity=?,status=?,summary=? WHERE variantId=? AND generation=?").run(r.interval,this.modelIdentity(v,r.interval),status,json(q),r.variantId,r.generation);
    }
    for(const r of this.db.prepare("SELECT rowid,variantId,generation,interval,startMs,label,processed FROM samples").iterate()) {
      const v=variants.get(r.variantId),origin=old.get(r.variantId+":"+r.generation);
      const valid=v&&["1d","1M"].includes(r.interval)&&origin?.identity===entries.get(r.variantId)?.expectedIdentity&&origin.summary.algorithm===MODEL_ALGORITHM;
      if(!valid){this.db.prepare("DELETE FROM samples WHERE rowid=?").run(r.rowid);continue;}
      const learned=eligible.get(r.variantId+":"+r.generation)?.interval===r.interval;
      const labelValid=!(bad.get(r.variantId+":"+r.interval)||[]).some(unit=>unit.generation===r.generation&&unit.startMs===r.startMs);
      this.db.prepare("UPDATE samples SET inputIdentity=?,processed=?,label=? WHERE rowid=?").run(this.modelIdentity(v,r.interval),Number(learned&&r.processed===1),labelValid?r.label:null,r.rowid);
    }
    for(const r of rows) {
      const good=eligible.get(r.variantId+":"+r.generation);
      if(good)this.db.prepare("DELETE FROM predictions WHERE variantId=? AND generation=? AND interval<>?").run(r.variantId,r.generation,good.interval);
      else {this.db.prepare("DELETE FROM predictions WHERE variantId=? AND generation=?").run(r.variantId,r.generation);this.db.prepare("DELETE FROM models WHERE variantId=? AND generation=?").run(r.variantId,r.generation);}
    }
    this.migrationReport={beforeModels:rows.length,retainedModels:eligible.size,removedModels:rows.length-eligible.size,selected:[...latest.values()].map(r=>({variantId:r.variantId,interval:r.interval,generation:r.generation,step:r.summary.step}))};
  }

  /** 只在旧库升级时转移归属；版本5运行不再读取模型父系。 */
  migrateLatestModels() {
    const rows=this.db.prepare("SELECT variantId,generation,interval,identity,summary FROM models ORDER BY variantId,generation").all().map(r=>({...r,summary:parse(r.summary)}));
    const old=new Map(rows.map(r=>[r.variantId+":"+r.generation,r])),heads=new Map();
    for(const row of rows)heads.set(row.variantId+":"+row.interval,row);
    const jobs=this.db.prepare("SELECT data FROM run_state WHERE json_extract(data,'$.type')='learn'").all().map(r=>parse(r.data));
    for(const row of heads.values()) {
      const generations=[],seen=new Set();let generation=row.generation;
      while(generation!=null&&!seen.has(generation)){
        seen.add(generation);const parent=old.get(row.variantId+":"+generation);
        if(!parent||parent.interval!==row.interval||parent.identity!==row.identity)break;
        generations.push(generation);generation=parent.summary.parentGeneration;
      }
      const samples=this.db.prepare("SELECT rowid,startMs,generation FROM samples WHERE variantId=? AND interval=? AND inputIdentity=? AND processed=1 AND generation IN ("+generations.map(()=>"?").join(",")+") ORDER BY generation")
        .all(row.variantId,row.interval,row.identity,...generations);
      const keep=new Map(samples.map(r=>[r.startMs,r.rowid]));
      for(const job of jobs) {
        const plan=job.learning?.[row.variantId];
        if(plan?.generation!==row.generation||job.payload.interval!==row.interval)continue;
        for(const unit of plan.targets) {
          assert(unit.interval===row.interval,"当前轮样本周期不一致，未升级或清理。",409);
          if(unit.inputGeneration!=null) {
            const sample=this.db.prepare("SELECT rowid,processed,inputIdentity FROM samples WHERE variantId=? AND generation=? AND interval=? AND startMs=?")
              .get(row.variantId,unit.inputGeneration,row.interval,unit.startMs);
            const completed=plan.cursor&&compareKey(feedbackKey(unit),plan.cursor)<=0;
            assert(sample&&sample.inputIdentity===row.identity&&(!completed||sample.processed===1),"缺少当前轮已提交样本，未升级或清理。",409);
            keep.set(unit.startMs,sample.rowid);
          }
          assert(!(plan.cursor&&compareKey(feedbackKey(unit),plan.cursor)<=0)||keep.has(unit.startMs),"缺少当前轮已提交样本，未升级或清理。",409);
          delete unit.inputGeneration;
        }
      }
      this.db.prepare("UPDATE OR REPLACE samples SET generation=? WHERE rowid IN (SELECT value FROM json_each(?))").run(row.generation,json([...keep.values()]));
      this.db.prepare("DELETE FROM samples WHERE variantId=? AND interval=? AND (generation<>? OR inputIdentity IS NOT ?)").run(row.variantId,row.interval,row.generation,row.identity);
      const m=this.currentModel({variantId:row.variantId},row.interval);
      const receipts=new Map();
      for(const previous of rows.filter(r=>r.variantId===row.variantId&&r.interval===row.interval))for(const receipt of [...(previous.summary.learningRequests||[]),previous.summary.learningRequest].filter(Boolean))receipts.set(receipt.requestId,receipt);
      m.learningRequests=[...receipts.values()];delete m.parentGeneration;delete m.learningRequest;
      this.saveModel(m);
    }
    for(const job of jobs)this.saveJob(job);
    this.pruneModels();
  }
  pruneModels() {
    return this.db.prepare("DELETE FROM models WHERE generation<>(SELECT MAX(current.generation) FROM models current WHERE current.variantId=models.variantId AND current.interval=models.interval)").run().changes;
  }
  deleteRedundant() {
    return this.transaction(()=>{
      const predictions=this.db.prepare("DELETE FROM predictions").run().changes,models=this.pruneModels();
      let samples=this.db.prepare("DELETE FROM samples WHERE NOT EXISTS(SELECT 1 FROM models m WHERE m.variantId=samples.variantId AND m.interval=samples.interval AND m.generation=samples.generation AND m.identity=samples.inputIdentity)").run().changes;
      const jobs=this.db.prepare("SELECT data FROM run_state WHERE json_extract(data,'$.type')='learn' AND json_extract(data,'$.phase') IN ('TRAIN','QUEUED','PAUSED')").all().map(r=>parse(r.data));
      for(const m of this.db.prepare("SELECT variantId,generation,interval FROM models").all()) {
        const targets=jobs.flatMap(job=>job.payload.interval===m.interval&&job.learning?.[m.variantId]?.generation===m.generation?job.learning[m.variantId].targets.map(t=>t.startMs):[]);
        samples+=this.db.prepare("DELETE FROM samples WHERE variantId=? AND generation=? AND interval=? AND processed=0 AND startMs NOT IN (SELECT value FROM json_each(?))").run(m.variantId,m.generation,m.interval,json(targets)).changes;
      }
      return {predictions,models,samples,retainedModels:this.db.prepare("SELECT count(*) n FROM models").get().n};
    });
  }

  migratePeriods() {
    const summaries = new Map(this.db.prepare("SELECT variantId,generation,summary FROM models").all().map(r => [`${r.variantId}:${r.generation}`, parse(r.summary)]));
    const period = (row, prediction = false) => {
      const model = summaries.get(`${row.variantId}:${row.generation}`);
      assert(model, "旧记录缺少所属模型，迁移已回滚。", 409);
      const data = unpack(row.data), own = prediction ? parse(row.summary)?.interval || data?.interval || data?.baziTiming?.interval : data?.timing?.interval;
      const values = [model.interval, own].filter(v => v != null);
      assert(values.every(v => intervals.includes(v)) && new Set(values).size <= 1, "旧记录周期冲突，迁移已回滚。", 409);
      return own || model.interval || "1d";
    };
    for (const table of ["samples", "predictions"]) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (columns.some(c => c.name === "interval")) continue;
      const prediction = table === "predictions", count = this.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
      const indexes = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table);
      this.db.exec(prediction
        ? "CREATE TABLE predictions_new(variantId TEXT,generation INTEGER,interval TEXT NOT NULL,startMs INTEGER,mode TEXT,summary TEXT,data BLOB NOT NULL,PRIMARY KEY(variantId,generation,interval,startMs,mode))"
        : "CREATE TABLE samples_new(variantId TEXT,generation INTEGER,interval TEXT NOT NULL,startMs INTEGER,data BLOB,label TEXT,processed INTEGER DEFAULT 0,PRIMARY KEY(variantId,generation,interval,startMs))");
      const insert = this.db.prepare(`INSERT INTO ${table}_new VALUES(${Array(7).fill("?").join(",")})`);
      for (const r of this.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) insert.run(...(prediction ? [r.variantId, r.generation, period(r, true), r.startMs, r.mode, r.summary, r.data]
        : [r.variantId, r.generation, period(r), r.startMs, r.data, r.label, r.processed]));
      const equal = columns.map(c => `o."${c.name.replaceAll('"', '""')}" IS n."${c.name.replaceAll('"', '""')}"`).join(" AND ");
      const matched = this.db.prepare(`SELECT COUNT(*) n FROM ${table} o JOIN ${table}_new n USING(variantId,generation,startMs${prediction ? ",mode" : ""}) WHERE ${equal}`).get().n;
      assert(this.db.prepare(`SELECT COUNT(*) n FROM ${table}_new`).get().n === count && matched === count, "旧数据迁移核对失败。", 409);
      this.db.exec(`DROP TABLE ${table}; ALTER TABLE ${table}_new RENAME TO ${table}`);
      for (const index of indexes) this.db.exec(index.sql);
    }
    assert(this.db.prepare("PRAGMA integrity_check").get().integrity_check === "ok", "数据库完整性检查失败。", 409);
    for (const row of this.db.prepare("SELECT assetId,job,day,data FROM run_state").all()) {
      const job = parse(row.data);
      if (job.type !== "learn" || job.reason !== "manual" || job.phase !== "FAILED" || job.error !== "database is locked") continue;
      Object.assign(job, { phase: "TRAIN", error: null, learning: null, cursor: null, variantCursor: 0, recoveredFromError: "database is locked", recoveryPending: true });
      this.db.prepare("UPDATE run_state SET data=? WHERE assetId=? AND job=? AND day=?").run(json(job), row.assetId, row.job, row.day);
    }
  }
  close() { this.trainer.close(); idleForecastReaders.get(this)?.terminate(); idleForecastReaders.delete(this); this.db.close(); }
  transaction(action) {
    if(this.db.isTransaction)return action();
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = action(); this.db.exec("COMMIT"); return result; }
    catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw error; }
  }
  readView(action) {
    if (this.db.isTransaction) return action();
    this.db.exec("BEGIN");
    try { const result = action(); this.db.exec("COMMIT"); return result; }
    catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw error; }
  }
  asset(id) { return parse(this.db.prepare("SELECT data FROM assets WHERE assetId=?").get(id)?.data); }
  dataAssetId(id) { return this.asset(id)?.dataAssetId || id; }
  dataAsset(id) { return this.asset(this.dataAssetId(id)); }
  assetDetails(payload) {
    assetDetailsOnly(payload);
    if (payload.dataAssetId === undefined) return payload;
    assert([payload.assetId, payload.dataAssetId].every(id => typeof id === "string" && /^[a-zA-Z0-9._:-]{1,100}$/.test(id)), "资产标识无效。");
    const source = this.asset(payload.dataAssetId);
    assert(source && !source.dataAssetId && this.db.prepare("SELECT 1 FROM bars WHERE assetId=? LIMIT 1").get(source.assetId), "请选择已经下载好K线的资产。");
    assert(typeof payload.name === "string" && payload.name.trim() && payload.name.trim().length <= 100, "请填写1至100个字符的资产名称。");
    assert(payload.type === source.type, "资产类型须与所选行情一致。");
    const gender = payload.gender ?? "male";
    assert(["male", "female"].includes(gender), "请选择男性或女性。");
    const existing = this.asset(payload.assetId);
    assert(!existing?.deleted, "此资产已删除，请新建资产。", 409);
    assert(!existing || existing.dataAssetId === source.assetId, "已保存资产不能更换行情，请新建资产。", 409);
    assert(Array.isArray(payload.birthRecords) && payload.birthRecords.length === 2
      && ["registration", "listing"].every(kind => payload.birthRecords.some(r => r?.kind === kind)), "请提供公司注册和公司上市两组出生资料。");
    return { asset: { ...source, assetId: payload.assetId, dataAssetId: source.assetId, name: payload.name.trim() },
      birthRecords: payload.birthRecords.map(r => ({ recordId: r.kind, kind: r.kind, birthDate: r.birthDate, birthTime: r.birthTime,
        timeZone: r.timeZone, timeBasis: "civil", solarTime: "zone-meridian", gender, source: "用户提供",
        ...(r.longitude === undefined ? {} : { longitude: r.longitude }) })), bars: [], sessions: [] };
  }
  variants(id, current = true) {
    return this.db.prepare(`SELECT data FROM birth_variants WHERE assetId=? ${current ? "AND current=1" : ""} ORDER BY kind,gender`).all(id).map(r => parse(r.data));
  }
  sessions(id) { return this.db.prepare("SELECT startMs,endMs,day FROM sessions WHERE assetId=? ORDER BY startMs").all(this.dataAssetId(id)).map(r => ({ ...r })); }
  bar(id, start) { return parse(this.db.prepare("SELECT data FROM bars WHERE assetId=? AND startMs=?").get(this.dataAssetId(id), start)?.data); }
  coverageRanges(assetId, category = downloadCategory(this.dataAsset(assetId))) {
    if (!category) return null;
    const rows = this.db.prepare(`SELECT json_extract(data,'$.completedCoverage.from') AS "from",
      json_extract(data,'$.completedCoverage.to') AS "to" FROM run_state
      WHERE assetId=? AND json_extract(data,'$.downloadVersion')=1 AND json_type(data,'$.completedCoverage')='object' ORDER BY "from"`).all(this.dataAssetId(assetId));
    const ranges = [];
    for (const { from, to } of rows) {
      const previous = ranges.at(-1);
      if (previous && from <= previous.to) previous.to = Math.max(previous.to, to);
      else ranges.push({ from, to });
    }
    return ranges;
  }
  aggregateBars(assetId, bars, sessions, offset, periods, interval) {
    const category = downloadCategory(this.dataAsset(assetId));
    return monthlyBars(bars, sessions, this.now(), continuousDays(this.dataAssetId(assetId), category), offset, periods, interval, this.coverageRanges(assetId, category));
  }
  bars(id, from = null, to = null) {
    return this.db.prepare("SELECT data FROM bars WHERE assetId=? AND (? IS NULL OR startMs>=?) AND (? IS NULL OR startMs<=?) ORDER BY startMs")
      .all(this.dataAssetId(id), from, from, to, to).map(r => parse(r.data));
  }
  calendarOffset(assetId, variantId = null) {
    const variants = this.variants(assetId);
    const selected = variantId ? variants.find(v => v.variantId === variantId) : variants.find(v => v.ready && v.gender === "female") || variants.find(v => v.ready);
    assert(!variantId || selected, "历法组合与品种不一致。", 400);
    return selected?.ready ? resolveMarketBirth(selected).standardOffset : 480;
  }
  currentModel(v,interval,options={}) {
    assert(intervals.includes(interval),"模型周期无效。",409);
    const r=this.db.prepare("SELECT variantId,generation,status,identity,interval,summary"+(options.summaryOnly?"":",data")+" FROM models WHERE variantId=? AND interval=? AND json_extract(summary,'$.experienceVersion')=3 AND json_extract(summary,'$.learningScope')=? ORDER BY generation DESC LIMIT 1").get(v.variantId,interval,SHARED_SCOPE);
    if(!r)return null;
    const summary=parse(r.summary);
    if(options.summaryOnly)return {...summary,variantId:r.variantId,generation:r.generation,status:r.status,identity:r.identity,interval:r.interval};
    const value=unpack(r.data);
    for(const k of ["learningScope","experienceVersion","resultComplete","publicationRevision","experienceByInterval","skippedAmplitude","lastProcessedSession","lastTrainedSession","lastFeedbackKey","compatibleInputIdentity"]) if(Object.hasOwn(summary,k))value[k]=summary[k];
    return {...value,variantId:r.variantId,generation:r.generation,status:r.status,identity:r.identity,interval};
  }
  nextGeneration(v) {
    return 1+(this.db.prepare("SELECT MAX(n) n FROM (SELECT MAX(generation) n FROM models WHERE variantId=? UNION ALL SELECT MAX(generation) n FROM samples WHERE variantId=?)").get(v.variantId,v.variantId).n||0);
  }
  processedExperiences(v,m) {
    if(!m)return [];
    return this.db.prepare("SELECT interval,startMs,generation FROM samples WHERE variantId=? AND generation=? AND interval=? AND inputIdentity=? AND processed=1 ORDER BY startMs")
      .all(v.variantId,m.generation,m.interval,m.identity).map(r=>({...r}));
  }
  savedJob(id) {
    return parse(this.db.prepare("SELECT data FROM run_state WHERE json_extract(data,'$.id')=?").get(id)?.data);
  }
  saveJob(job, enqueue = false) {
    if (job.type === "learn" && job.phase === "DONE") return this.db.prepare("DELETE FROM run_state WHERE assetId=? AND job=? AND day=?").run(job.assetId, job.job, job.day);
    this.db.prepare(enqueue ? "INSERT OR REPLACE INTO run_state VALUES(?,?,?,?)"
      : "INSERT INTO run_state VALUES(?,?,?,?) ON CONFLICT(assetId,job,day) DO UPDATE SET data=excluded.data")
      .run(job.assetId, job.job, job.day, json(job));
  }
  acceptedLearningRequest(id) {
    return parse(this.db.prepare("SELECT receipt.value data FROM models m,json_each(m.summary,'$.learningRequests') receipt WHERE json_extract(receipt.value,'$.requestId')=? LIMIT 1").get(id)?.data) ?? this.common.receipt(id);
  }
  latestLearning(v, m) {
    if (!m) return null;
    const job = this.db.prepare("SELECT data FROM run_state WHERE assetId=? ORDER BY rowid DESC").all(v.assetId).map(r => parse(r.data))
      .find(j => j.type === "learn" && j.learning?.[v.variantId]?.generation === m.generation);
    return job?.learning[v.variantId] || null;
  }
  modelIdentity(v,interval,{engine=ENGINE_VERSION,source=this.identity}={}) {
    assert(intervals.includes(interval),"模型周期无效。",409);
    return hash(stableKey({learningScope:SHARED_SCOPE,experienceVersion:3,interval,runtime:this.runtime,algorithm:MODEL_ALGORITHM,variant:v,asset:assetIdentity(this.asset(v.assetId)),source,engine,feature:SHARED_FEATURE_VERSION,historyStart:isAutoBtc(v.assetId)?historyBase(v.assetId)+DAY_MS:null}));
  }
  saveModel(m) {
    assert(intervals.includes(m.interval),"模型缺少独立周期。",409);
    const {variantId,generation,status,identity,...data}=m;
    const {featureKeys,featureInfo,counts,booster,magnitude,...summary}=data;
    if(magnitude)summary.magnitude={step:magnitude.step,iterations:magnitude.iterations};
    if(booster)summary.iterations=booster.iterations;
    this.db.prepare("INSERT OR REPLACE INTO models(variantId,generation,status,identity,summary,data,interval) VALUES(?,?,?,?,?,?,?)").run(variantId,generation,status,identity,json({variantId,generation,status,...summary}),pack(data),m.interval);
  }
  validateImport(payload, now = this.now()) {
    const a = validateAsset(payload?.asset);
    const old = this.asset(a.assetId);
    assert(!old?.deleted, "此资产已删除，不能覆盖出生资料。", 409);
    assert(!old || assetIdentity(a) === assetIdentity(old), "同一资产不能覆盖来源、市场、计价或价格日界；请新建资产。", 409);
    assert(Array.isArray(payload.birthRecords) && Array.isArray(payload.bars) && Array.isArray(payload.sessions), "导入须包含出生记录、日K和交易时段数组。");
    if (a.dataAssetId) {
      const source = this.asset(a.dataAssetId), { dataAssetId, ...linked } = a;
      assert(source && !source.dataAssetId && this.db.prepare("SELECT 1 FROM bars WHERE assetId=? LIMIT 1").get(source.assetId), "请选择已经下载好K线的资产。");
      assert(assetIdentity({ ...linked, assetId: source.assetId }) === assetIdentity(source), "共享行情的来源和交易口径不能修改。", 409);
      assert(!payload.bars.length && !payload.sessions.length, "共享资产只保存标签，行情请在原来源下载。");
    }
    const kinds = a.dataAssetId || a.type === "stock" ? ["registration", "listing"] : ["onchain"];
    const births = new Map();
    for (const [index, input] of payload.birthRecords.entries()) {
      assert(kinds.includes(input?.kind) && !births.has(input.kind), `第${index + 1}条出生记录类别错误或重复。`);
      let r;
      try { r = normalizeBirth(input, input.kind); } catch (error) { fail(`第${index + 1}条出生记录：${error.message}`, error.status || 400); }
      if (isAutoBtc(a.assetId)) assert(stableKey(r) === stableKey(BTC_BIRTH), "内置BTC出生方案不能修改。", 409);
      births.set(input.kind, r);
    }
    const existing = this.sessions(a.assetId), sessions = new Map(existing.map(r => [r.startMs, r]));
    const supplied = new Map();
    for (const [index, input] of payload.sessions.entries()) {
      try {
        assert(input && Number.isSafeInteger(input.startMs) && Number.isSafeInteger(input.endMs) && input.startMs < input.endMs && Number.isFinite(new Date(input.startMs).getTime()) && Number.isFinite(new Date(input.endMs).getTime()), "交易时段起止无效。");
        const r = { startMs: input.startMs, endMs: input.endMs, day: localDay(input.startMs, a.dayBoundary.timeZone) };
        if (isAutoBtc(a.assetId)) assert(r.startMs === dayStart(r.startMs) && r.endMs === r.startMs + DAY_MS && r.startMs >= historyBase(a.assetId), "BTC必须使用UTC自然日。");
        const before = sessions.get(r.startMs);
        assert(!before || before.endMs === r.endMs, "已记录的交易时段起止不能移动。", 409);
        assert(!supplied.has(r.startMs) || stableKey(supplied.get(r.startMs)) === stableKey(r), "同批交易时段相互冲突。", 409);
        supplied.set(r.startMs, r); sessions.set(r.startMs, r);
      } catch (error) { fail(`第${index + 1}条交易时段：${error.message}`, error.status || 400); }
    }
    const ordered = [...sessions.values()].sort((a, b) => a.startMs - b.startMs), days = new Set();
    ordered.forEach((r, i) => {
      assert(!i || ordered[i - 1].endMs <= r.startMs, `${r.day}的交易时段不能重叠。`, 409);
      assert(!days.has(r.day), `${r.day}不能拆成多根日K。`, 409); days.add(r.day);
    });
    const bars = new Map();
    for (const [index, input] of payload.bars.entries()) {
      try {
        const b = validateBar(input, a, sessions.get(input?.startMs), now);
        assert(!bars.has(b.startMs) || stableKey(bars.get(b.startMs)) === stableKey(b), "同批日K价格冲突。", 409);
        bars.set(b.startMs, b);
      } catch (error) { fail(`第${index + 1}根日K：${error.message}`, error.status || 400); }
    }
    return { asset: a, births, sessions: [...supplied.values()], bars: [...bars.values()], now };
  }
  importData(payload, now = this.now(), downloadJob = null) {
    const prepared = this.validateImport(payload, now);
    return this.transaction(() => {
      const { asset: a, births, sessions, bars } = prepared;
      const previousCoverage = downloadJob && this.coverageRanges(a.assetId);
      // 整合源的旧标签可以已知失效；只比较本次导入前后尚待重放的反馈。
      const replayBefore = new Map();
      const affected = this.db.prepare("SELECT assetId FROM assets WHERE assetId=? OR json_extract(data,'$.dataAssetId')=?").all(a.assetId, a.assetId).map(r => r.assetId);
      for (const v of affected.flatMap(id => this.variants(id))) for(const interval of intervals) {
        const m = this.currentModel(v,interval);
        if (m && m.status !== "INVALID") replayBefore.set(v.variantId+":"+interval, this.revisionState(v, m));
      }
      this.db.prepare("INSERT OR REPLACE INTO assets VALUES(?,?)").run(a.assetId, json(a));
      const kinds = a.dataAssetId || a.type === "stock" ? ["registration", "listing"] : ["onchain"];
      for (const kind of kinds) {
        const current = this.variants(a.assetId).find(v => v.kind === kind);
        if (!a.dataAssetId && !current && !births.has(kind)) continue;
        const record = births.get(kind) || current?.record || normalizeBirth(null, kind);
        if (current && stableKey(current.record) === stableKey(record)) continue;
        const revision = (this.db.prepare("SELECT MAX(revision) n FROM birth_variants WHERE assetId=? AND kind=?").get(a.assetId, kind).n || 0) + 1;
        this.db.prepare("UPDATE birth_variants SET current=0 WHERE assetId=? AND kind=?").run(a.assetId, kind);
        for (const gender of record.gender ? [record.gender] : ["female", "male"]) {
          const birth = record.birthDate && record.birthTime ? resolveMarketBirth(record) : null;
          const variantId = `${a.assetId}:${kind}:${gender}:r${revision}`;
          const v = { ...record, record, variantId, assetId: a.assetId, kind, gender, revision, ready: !!birth, birthMs: birth?.instantMs ?? null };
          this.db.prepare("INSERT INTO birth_variants VALUES(?,?,?,?,?,?,?)").run(variantId, a.assetId, kind, gender, revision, 1, json(v));
        }
      }
      const newPastSessions = [];
      for (const s of sessions) {
        if (!this.db.prepare("SELECT 1 FROM sessions WHERE assetId=? AND startMs=?").get(a.assetId, s.startMs)) newPastSessions.push(s.startMs);
        this.db.prepare("INSERT OR IGNORE INTO sessions VALUES(?,?,?,?)").run(a.assetId, s.startMs, s.endMs, s.day);
      }
      const changed = [];
      for (const b of bars) {
        const old = this.bar(a.assetId, b.startMs);
        const previous = old && Object.fromEntries(Object.keys(b).map(k => [k, old[k]]));
        if (previous && stableKey(previous) === stableKey(b)) continue;
        const revision = (old?.revision || 0) + 1;
        this.db.prepare("INSERT OR REPLACE INTO bars VALUES(?,?,?,?,?)").run(a.assetId, b.startMs, b.endMs, revision, json({ ...b, revision, fetchedAt: now }));
        changed.push(b.startMs);
      }
      if (downloadJob) this.saveJob(downloadJob);
      const coverageChanged = downloadJob && stableKey(previousCoverage) !== stableKey(this.coverageRanges(a.assetId));
      if (changed.length || newPastSessions.length || coverageChanged) for (const id of affected) this.reconcileRevisions(id, newPastSessions, replayBefore);
      return { assetId: a.assetId, changed: changed.length, sessions: sessions.length };
    });
  }
  priceActual(assetId, startMs, interval = "1d", variant = null, snapshot = null) {
    if (snapshot?.prices.has(startMs)) return snapshot.prices.get(startMs);
    const readBar = t => snapshot ? snapshot.bars.get(t) : this.bar(assetId, t);
    const read = () => {
      const category = snapshot ? snapshot.category : downloadCategory(this.dataAsset(assetId));
      const continuous = continuousDays(this.dataAssetId(assetId), category);
      const coverage = snapshot ? snapshot.coverage : this.coverageRanges(assetId, category);
      if (interval !== "1d") {
        const offset = variant?.ready ? resolveMarketBirth(variant).standardOffset : this.calendarOffset(assetId);
        const period = snapshot ? snapshot.months.get(startMs) : periodsFor(interval)(startMs, startMs + DAY_MS, offset).find(p => p.startMs === startMs);
        if (!period) return null;
        const sessions = (snapshot?.sessions || this.sessions(assetId)), from = dayText(startMs), to = dayText(period.endMs);
        const selected = snapshot ? snapshot.monthSessions.get(startMs) || [] : sessions.filter(s => s.day >= from && s.day < to);
        const rows = selected.map(s => readBar(s.startMs)).filter(Boolean);
        const b = monthlyBars(rows, selected, this.now(), continuous, offset, [period], interval, coverage).find(b => b.startMs === startMs);
        const previous = snapshot ? snapshot.monthPrevious.get(startMs) : sessions.filter(s => s.day < from).at(-1), p = previous && readBar(previous.startMs);
        if (!b?.complete || !p || continuous && previous.startMs !== startMs - DAY_MS
          || category && !continuous && !covered(coverage, sessionDay(previous) + DAY_MS, startMs + DAY_MS)) return null;
        return { ...labelFromCloses(b.close, p.close), dataRevision: `${p.revision}:${rows.map(r => r.revision).join(":")}` };
      }
      const previous = continuous ? { startMs: startMs - DAY_MS }
        : snapshot ? snapshot.previous.get(startMs) : this.db.prepare("SELECT startMs,day FROM sessions WHERE assetId=? AND startMs<? ORDER BY startMs DESC LIMIT 1").get(this.dataAssetId(assetId), startMs);
      const b = readBar(startMs), p = previous && readBar(previous.startMs);
      if (!b || !p || b.endMs > this.now()) return null;
      if (category && !continuous) {
        const session = snapshot ? snapshot.months.get(startMs) : this.db.prepare("SELECT day FROM sessions WHERE assetId=? AND startMs=?").get(this.dataAssetId(assetId), startMs);
        if (!session || !covered(coverage, sessionDay(previous) + DAY_MS, sessionDay(session) + DAY_MS)) return null;
      }
      return { ...labelFromCloses(b.close, p.close), dataRevision: `${p.revision}:${b.revision}` };
    };
    const result = read();
    if (snapshot) snapshot.prices.set(startMs, result);
    return result;
  }

  actual(assetId, startMs, interval = "1d", variant = null, snapshot = null) {
    const actual = this.priceActual(assetId, startMs, interval, variant, snapshot);
    if (!actual) return null;
    const v = variant || this.variants(assetId).find(v => v.ready) || { assetId };
    const sourceSessions = snapshot?.sessions || this.sessions(assetId);
    const periods = snapshot?.periods || (interval !== "1d" ? this.modelSessions(v, { interval }).filter(s => s.day > sourceSessions[0].day) : sourceSessions.slice(1));
    let before;
    if (snapshot) {
      let low = 0, high = periods.length;
      while (low < high) { const mid = (low + high) >>> 1; if (periods[mid].startMs < startMs) low = mid + 1; else high = mid; }
      before = periods.slice(Math.max(0, low - RETURN_WINDOW), low);
    } else before = periods.filter(s => s.startMs < startMs).slice(-RETURN_WINDOW);
    const history = before.map(s => ({ startMs: s.startMs, endMs: s.endMs,
      change: this.priceActual(assetId, s.startMs, interval, v, snapshot)?.change ?? null }));
    return withReturnStrength(actual, history);
  }
  modelSessions(v, m, sessions = this.sessions(v.assetId)) {
    if (m.interval === "1d" || !sessions.length) return sessions;
    const from = Date.parse(sessions[0].day + "T00:00:00Z"), to = Math.max(Date.parse(sessions.at(-1).day + "T00:00:00Z") + DAY_MS, dayStart(this.now()) + DAY_MS);
    return periodsFor(m.interval)(from, to, resolveMarketBirth(v).standardOffset).map(p => ({ ...p, day: dayText(p.startMs) }));
  }
  revisionState(v, m) {
    return this.targetUnits(v, this.processedExperiences(v,m)).map(unit => {
      const done = !m.replaySources?.length || m.lastFeedbackKey && compareKey(feedbackKey(unit), m.lastFeedbackKey) <= 0;
      if (!done) return { ...unit, value: learningValue(this.actual(v.assetId, unit.startMs, unit.interval, v)) };
      const row = this.db.prepare("SELECT label FROM samples WHERE variantId=? AND generation=? AND interval=? AND startMs=?").get(v.variantId, m.generation, unit.interval, unit.startMs);
      return { ...unit, value: learningValue(parse(row?.label)), feedbackAt: parse(row?.label)?.feedbackAt ?? unit.feedbackAt };
    });
  }
  reconcileRevisions(assetId, newSessions, replayBefore = new Map()) {
    for (const v of this.variants(assetId)) for(const interval of intervals) {
      const m = this.currentModel(v,interval); if (!m || m.status === "INVALID") continue;
      const before = replayBefore.get(v.variantId+":"+interval) || this.revisionState(v, m);
      const current = new Map(this.targetUnits(v, before).map(t => [unitKey(t), t]));
      const snapshot = before.length ? this.feedbackSnapshot(v, interval, before) : null;
      if (!m.manual && newSessions.some(at => m.lastFeedbackKey && at <= m.lastFeedbackKey[0])
        || before.some(t => t.feedbackAt !== current.get(unitKey(t)).feedbackAt || t.value !== learningValue(this.actual(assetId, t.startMs, t.interval, v, snapshot)))) this.saveModel({ ...m, status: "INVALID" });
    }

    // 历史预测摘要与正文同步保存。逐期复用实绩，只为确需修订的记录读取正文。
    const periods = this.db.prepare("SELECT DISTINCT startMs FROM predictions WHERE variantId=? AND interval=?");
    const summaries = this.db.prepare("SELECT generation,startMs,mode,summary FROM predictions WHERE variantId=? AND interval=?");
    const readBody = this.db.prepare("SELECT data FROM predictions WHERE variantId=? AND generation=? AND interval=? AND startMs=? AND mode=?");
    const update = this.db.prepare("UPDATE predictions SET summary=?,data=? WHERE variantId=? AND generation=? AND interval=? AND startMs=? AND mode=?");
    const needsUpdate = (prediction, actual) => actual && (!prediction.actual || actualValue(actual) !== actualValue(prediction.revisedActual || prediction.actual));
    for (const { variantId, data } of this.db.prepare("SELECT variantId,data FROM birth_variants WHERE assetId=?").all(assetId)) {
      const v = parse(data);
      for (const interval of intervals) {
        const targets = periods.all(variantId, interval);
        if (!targets.length) continue;
        const snapshot = this.feedbackSnapshot(v, interval, targets), outcomes = new Map();
        const feedbackFor = (prediction, startMs) => {
          const kind = prediction.returnWindow === RETURN_WINDOW ? "actual" : "priceActual";
          if (!outcomes.has(startMs)) outcomes.set(startMs, {});
          const outcome = outcomes.get(startMs);
          if (!Object.hasOwn(outcome, kind)) outcome[kind] = this[kind](assetId, startMs, interval, v, snapshot);
          return outcome[kind];
        };
        for (const row of summaries.iterate(variantId, interval)) {
          const summary = parse(row.summary);
          if (!needsUpdate(summary, feedbackFor(summary, row.startMs))) continue;
          const key = [variantId, row.generation, interval, row.startMs, row.mode];
          const p = unpack(readBody.get(...key).data), actual = feedbackFor(p, row.startMs);
          if (!needsUpdate(p, actual)) continue;
          if (p.actual) p.revisedActual = actual;
          else p.actual = actual;
          update.run(json(predictionSummary(p)), pack(p), ...key);
        }
      }
    }
  }
  ensureBtcSessions(now = this.now(), assetId = BTC_ID) {
    const present = new Set(this.sessions(assetId).map(s => s.startMs)), missing = [];
    for (let t = historyBase(assetId); t <= dayStart(now); t += DAY_MS) if (!present.has(t)) missing.push({ startMs: t, endMs: t + DAY_MS });
    if (missing.length) this.importData({ asset: this.asset(assetId), birthRecords: [], bars: [], sessions: missing }, now);
  }
  targetUnits(v, units, calendars = new Map()) {
    for (const interval of new Set(units.map(unit => unit.interval))) if (!calendars.has(interval)) {
      const periods = this.modelSessions(v, { interval }), fixedDaily = interval === "1d" && downloadCategory(this.dataAsset(v.assetId));
      calendars.set(interval, new Map(periods.map((period, i) => [period.startMs, { ...period, feedbackAt: feedbackTime(fixedDaily, period, periods[i + 1]) }])));
    }
    return units.map(unit => {
      const s = calendars.get(unit.interval).get(unit.startMs);
      assert(s, "旧学习期次与当前交易/八字历法不一致。", 409);
      return { ...unit, endMs: s.endMs, day: s.day, feedbackAt: s.feedbackAt };
    });
  }
  sample(v,m,startMs,options={}) {
    const interval=options.interval||m.interval;
    assert(intervals.includes(interval)&&interval===m.interval,"命理输入周期不一致。",409);
    const unit=options.unit||this.targetUnits(v,[{interval,startMs}])[0],identity=this.modelIdentity(v,interval);
    let row=options.rebuild?null:this.db.prepare("SELECT data,generation,label,processed FROM samples WHERE variantId=? AND generation=? AND interval=? AND startMs=? AND inputIdentity=?").get(v.variantId,m.generation,interval,startMs,identity);
    const metadata={interval,startMs,endMs:unit.endMs,day:unit.day,feedbackAt:unit.feedbackAt};
    let sample=row?unpack(row.data):null;
    if(sample&&stableKey(sample.period)!==stableKey(metadata)){row=null;sample=null;}
    if(!sample)sample={...this.sampleBuilder(v,startMs,unit.endMs,unit.day,interval),period:metadata};
    assert(Array.isArray(sample.features),"命理输入缺少特征。");
    return options.reference?{sample,generation:row?.generation??m.generation,fresh:!row}:sample;
  }
  prediction(v, generation, startMs, interval = "1d") {
    return unpack(this.db.prepare("SELECT data FROM predictions WHERE variantId=? AND generation=? AND interval=? AND startMs=? AND mode='SIMULATION'").get(v.variantId, generation, interval, startMs)?.data);
  }
  snapshot(v, m, s, sample, now) {
    return { ...predictMarket(m, sample), ...modelDates(m, s.interval), variantId: v.variantId, assetId: v.assetId, generation: m.generation, identity: m.identity, ...publication(m, this.modelIdentity(v,s.interval)),
      ...(m.trainingMode ? { trainingMode: m.trainingMode } : {}),
      returnWindow: RETURN_WINDOW, interval: s.interval, baziTiming: sample.timing || null, startMs: s.startMs, endMs: s.endMs, day: s.day, createdAt: now, actual: null,
      evalFrom: m.experienceByInterval[s.interval].evalFrom, experienceByInterval: structuredClone(m.experienceByInterval) };
  }
  putPrediction(p) {
    this.db.prepare("INSERT OR IGNORE INTO predictions VALUES(?,?,?,?,?,?,?)").run(p.variantId, p.generation, p.interval, p.startMs, "SIMULATION", json(predictionSummary(p)), pack(p));
  }
  learningRow(sample, actual) {
    assert(actual.y === null || [0, 1].includes(actual.y), "反馈标签无效。");
    assert(actual.strength === null || Number.isFinite(actual.strength) && actual.strength >= 0, "反馈强度无效。");
    const x = sample.features.map(f => [featureIndex(f), f.x]);
    assert(x.every(([key, value]) => typeof key === "string" && key && Number.isFinite(value) && value >= 0)
      && new Set(x.map(([key]) => key)).size === x.length, "命理模型输入无效或重复。");
    // 历史不足时方向等权学习，实际强度及依赖它的程度标签仍留空。
    const weight = actual.strength === null && actual.benchmark?.status === "SHORT_HISTORY" ? 1 : actual.strength;
    return actual.y === null || !weight || !x.length ? null : { x, y: actual.y, strength: weight, magnitude: magnitudeLabel(actual) };
  }
  registerTrainingFeatures(model, features, indices, count = false) {
    for (const f of features) {
      const key = featureIndex(f);
      assert(["relation","timing-use"].includes(f.family) && (f.family !== "timing-use" || ["USEFUL","ADVERSE"].includes(f.nature)), "命理学习关系类型缺失或无效。");
      assert([-1,0,1].includes(f.benefitSign), "命理学习归类缺失或无效。");
      const prior = model.featureInfo[key];
      assert(!prior || prior.family === f.family && prior.nature === f.nature && prior.group === f.group && prior.benefitSign === f.benefitSign, "同一命理学习身份的类型或归类不一致。");
      if (!indices.has(key)) { indices.set(key, model.featureKeys.length); model.featureKeys.push(key); }
      if (!prior) model.featureInfo[key] = { text: f.text, support: f.support, status: f.status, rank:f.rank, group: f.group, timingStatus: f.timingStatus,
        family:f.family,benefitSign:f.benefitSign,...(f.family === "timing-use" ? {nature:f.nature} : {}) };
      if (count) model.counts[key] = (model.counts[key] || 0) + 1;
    }
  }
  trainingPrefix(v, job, plan, model) {
    if (this.trainingRows?.jobId !== job.id) this.trainingRows = { jobId: job.id, variants: new Map() };
    const cached = this.trainingRows.variants.get(v.variantId);
    if (cached?.completedCount === plan.completedCount) return cached.rows;
    const rows = [], indices = new Map(model.featureKeys.map((key, index) => [key, index]));
    for (const unit of plan.targets.filter(t => plan.cursor && compareKey(feedbackKey(t), plan.cursor) <= 0)) {
      const saved = this.db.prepare("SELECT data,label,processed FROM samples WHERE variantId=? AND generation=? AND interval=? AND startMs=?")
        .get(v.variantId, plan.generation, unit.interval, unit.startMs);
      assert(saved?.processed, "缺少本轮已提交的训练样本。", 409);
      const sample = unpack(saved.data), row = this.learningRow(sample, parse(saved.label));
      if (row) { rows.push(row); this.registerTrainingFeatures(model, sample.features, indices); }
    }
    return rows;
  }
  async stepVariant(v, now = this.now(), { interval = null, jobId = null } = {}) {
    assert(intervals.includes(interval) && jobId, "人工学习缺少周期或任务上下文。", 409);
    return this.stepManual(v, now, interval, jobId);
  }
  async computeManualBatch(v, now, interval, jobId) {
    const {original,originalPlan,model,plan,events,refs,nextUnits,prices,dataFrom,dataTo,originalDataRevision,prefix}=this.readView(()=>{
    const original = this.savedJob(jobId), originalPlan = original?.learning?.[v.variantId];
    assert(this.db.prepare("SELECT 1 FROM birth_variants WHERE variantId=? AND current=1").get(v.variantId),"出生组合已更正，未提交旧版本学习。",409);
    const model = this.currentModel(v,interval, { feedback: false });
    assert(original?.phase === "TRAIN" && original.assetId === v.assetId && original.payload.interval === interval && originalPlan,
      "人工学习缺少周期或任务上下文。", 409);
    if (originalPlan.completedCount === originalPlan.targets.length) return { progress: false, waiting: "本批学习完成" };
    assert(model?.algorithm === MODEL_ALGORITHM && model.manual && model.generation === originalPlan.generation
      && model.identity === this.modelIdentity(v,interval) && model.status === "BUILDING", "训练期间行情、规则或组合已更正，请重新人工开始学习。", 409);
    assert(!isAutoBtc(v.assetId) || v.gender === "female", "BTC男命学习已暂停。", 403);
    assert(originalPlan.cursor == null || Array.isArray(originalPlan.cursor) && originalPlan.cursor.length === 4, "学习游标与已提交状态不一致。", 409);
    assert(originalPlan.completedCount === originalPlan.targets.filter(t => originalPlan.cursor && compareKey(feedbackKey(t), originalPlan.cursor) <= 0).length,
      "学习游标与已提交反馈不一致。", 409);
    const plan = structuredClone(originalPlan), events = [], refs = new Map();
    const nextUnits = plan.targets.filter(t => !plan.cursor || compareKey(feedbackKey(t), plan.cursor) > 0).slice(0, LEARNING_BATCH_SIZE);
    const prices = this.feedbackSnapshot(v, interval, nextUnits);
    const dataFrom = Math.min(...prices.bars.keys()), dataTo = Math.max(...prices.bars.keys());
    const dataRevision = () => this.batchDataRevision(v.assetId,dataFrom,dataTo);
    const originalDataRevision = dataRevision();
    const fixedDaily = interval === "1d" && prices.category;
    assert(nextUnits.every(unit => {
      const index = prices.periods.findIndex(p => p.startMs === unit.startMs), current = prices.periods[index];
      return current && current.endMs === unit.endMs && current.day === unit.day
        && feedbackTime(fixedDaily, current, prices.periods[index + 1]) === unit.feedbackAt;
    }), "所选日期或周期已更正，请删除任务后重新选择。", 409);

    const prefix=this.trainingPrefix(v,original,originalPlan,model);
    return {original,originalPlan,model,plan,events,refs,nextUnits,prices,dataFrom,dataTo,originalDataRevision,prefix};
    });
    const dataRevision=()=>this.batchDataRevision(v.assetId,dataFrom,dataTo);
    const unchanged = () => {
      const job = this.savedJob(jobId), current = this.currentModel(v,interval, { summaryOnly: true });
      return job?.phase === "TRAIN" && job.learning?.[v.variantId]?.generation === model.generation
        && stableKey(job.learning[v.variantId].cursor) === stableKey(originalPlan.cursor)
        && current?.status === "BUILDING" && current.identity === model.identity && current.publicationRevision === model.publicationRevision;
    };
    while (plan.completedCount - originalPlan.completedCount < LEARNING_BATCH_SIZE) {
      const event = nextEvent(plan);
      if (!event) break;
      assert(event.key[1] !== 1 || !model.lastFeedbackKey || compareKey(event.key, model.lastFeedbackKey) > 0, "反馈游标倒退，不能再次学习。", 409);
      const unit = event.unit, key = unitKey(unit);
      if (!refs.has(key)) refs.set(key, this.sample(v, model, unit.startMs, { interval, unit, reference: true }));
      const ref = refs.get(key), feedback = event.key[1] === 1;
      const actual = feedback ? this.actual(v.assetId, unit.startMs, interval, v, prices) : null;
      assert(!feedback || actual && unit.endMs <= now, "所选学习周期尚无完整实绩，请补齐行情。", 409);
      const row = feedback ? this.learningRow(ref.sample, actual) : null;
      const prediction = !feedback && unit.requested ? this.snapshot(v, model, unit, ref.sample, now) : null;
      events.push({ ...event, ref, actual, row, prediction });
      plan.cursor = event.key;
      if (feedback) plan.completedCount++;
      await new Promise(resolve => setImmediate(resolve));
      if (!unchanged()) return { progress: false, cancelled: true };
    }
    const accepted = events.filter(event => event.row), m = { ...model, counts: { ...model.counts }, featureKeys: [...model.featureKeys],
      featureInfo: { ...model.featureInfo }, experienceByInterval: structuredClone(model.experienceByInterval) };
    const rows = prefix.concat(accepted.map(event => event.row));
    if (accepted.length) {
      const indices = new Map(m.featureKeys.map((key, index) => [key, index]));
      for (const event of accepted) this.registerTrainingFeatures(m, event.ref.sample.features, indices, true);
      const preferredIndices = [], monotoneConstraints = [];
      m.featureKeys.forEach((key,index) => {
        const detail = m.featureInfo[key];
        assert(["relation","timing-use"].includes(detail?.family) && (detail.family !== "timing-use" || ["USEFUL","ADVERSE"].includes(detail.nature)), "已登记命理学习关系类型缺失或无效。");
        assert([-1,0,1].includes(detail.benefitSign), "已登记命理学习归类缺失或无效。");
        monotoneConstraints.push(detail.benefitSign);
        if (detail.family === "timing-use") preferredIndices.push(index);
      });
      let trained;
      try {
        trained = await this.trainer.train({ featureCount: m.featureKeys.length, preferredIndices, monotoneConstraints,
          rows: rows.map(row => ({ ...row, x: row.x.map(([key, value]) => [indices.get(key), value]) })),
          booster: m.booster?.modelString, magnitude: m.magnitude?.modelString });
      } catch (error) {
        if (!unchanged()) return { progress: false, cancelled: true };
        throw error;
      }
      m.booster = trained.booster; m.libraryVersion = trained.libraryVersion;
      if (trained.magnitude) m.magnitude = { ...trained.magnitude, step: (m.magnitude?.step || 0) + accepted.filter(e => e.row.magnitude !== null).length };
      m.step += accepted.length;
    }
    if (!unchanged() || dataRevision() !== originalDataRevision || this.targetUnits(v, nextUnits).some((unit, i) =>
      ["endMs", "day", "feedbackAt"].some(key => unit[key] !== nextUnits[i][key]))) return { progress: false, cancelled: true };
    return {variantId:v.variantId,interval,jobId,model:m,events,original,dataFrom,dataTo,originalDataRevision,cache:{completedCount:plan.completedCount,rows,finished:plan.completedCount===plan.targets.length}};
  }
  batchDataRevision(assetId,from,to) {
    assetId = this.dataAssetId(assetId);
    const counts = [this.db.prepare("SELECT count(*) n,total(revision) revision FROM bars WHERE assetId=? AND startMs>=? AND startMs<=?").get(assetId,from,to),
      this.db.prepare("SELECT count(*) n FROM sessions WHERE assetId=? AND startMs<=?").get(assetId,to)];
    const coverage = this.coverageRanges(assetId);
    if (coverage) counts.push(coverage);
    return json(counts);
  }
  acceptComputedCache(variantId,jobId,cache) {
    if(!cache)return;
    if(this.trainingRows?.jobId!==jobId)this.trainingRows={jobId,variants:new Map()};
    if(cache.finished)this.trainingRows.variants.delete(variantId);
    else this.trainingRows.variants.set(variantId,{completedCount:cache.completedCount,rows:cache.rows});
    if(!this.trainingRows.variants.size)this.trainingRows=null;
  }
  commitComputedBatch(batch) {
    if(!batch||batch.cancelled||!batch.model)return {progress:false,cancelled:true};
    return this.transaction(()=>{
      const job=this.savedJob(batch.jobId),v=parse(this.db.prepare("SELECT data FROM birth_variants WHERE variantId=? AND current=1").get(batch.variantId)?.data);
      const current=v&&this.currentModel(v,batch.interval,{summaryOnly:true}),before=batch.original.learning?.[batch.variantId];
      if(!v||job?.phase!=="TRAIN"||job.assetId!==v.assetId||job.assetId!==batch.original.assetId||job.payload.interval!==batch.interval||job.learning?.[batch.variantId]?.generation!==batch.model.generation||stableKey(job.payload)!==stableKey(batch.original.payload)||current?.status!=="BUILDING"||current.generation!==batch.model.generation||current.identity!==this.modelIdentity(v,batch.interval)||current.publicationRevision!==batch.model.publicationRevision||stableKey(job.learning?.[batch.variantId]?.cursor)!==stableKey(before?.cursor))return {progress:false,cancelled:true};
      if(this.batchDataRevision(v.assetId,batch.dataFrom,batch.dataTo)!==batch.originalDataRevision)return {progress:false,cancelled:true};
      const units=[...new Map(batch.events.map(e=>[unitKey(e.unit),e.unit])).values()];
      if(this.targetUnits(v,units).some((u,i)=>["day","endMs","feedbackAt"].some(k=>u[k]!==units[i][k])))return {progress:false,cancelled:true};
      const prices=this.feedbackSnapshot(v,batch.interval,units);
      this.commitBatch(v,batch.model,batch.events,batch.original,prices);
      return {progress:true,generation:batch.model.generation};
    });
  }
  async stepManual(v,now,interval,jobId) {
    const batch=await this.computeManualBatch(v,now,interval,jobId);
    const result=this.commitComputedBatch(batch);
    if(result.progress)this.acceptComputedCache(v.variantId,jobId,batch.cache);
    return result;
  }

  commitBatch(v, m, events, original, prices) {
    return this.transaction(() => {
      const job = this.savedJob(original.id), plan = job?.learning?.[v.variantId];
      assert(job?.phase === "TRAIN" && plan.generation === m.generation && stableKey(plan.cursor) === stableKey(original.learning[v.variantId].cursor),
        "学习批次已取消，未提交新经验。", 409);
      for (const event of events) {
        const { ref, actual, prediction } = event, unit = plan.targets.find(t => unitKey(t) === unitKey(event.unit));
        const feedback = event.key[1] === 1;
        const generation=m.generation;
        if (ref.fresh) this.db.prepare("INSERT OR IGNORE INTO samples(variantId,generation,interval,startMs,data,inputIdentity) VALUES(?,?,?,?,?,?)")
          .run(v.variantId,generation,unit.interval,unit.startMs,pack(ref.sample),m.identity);
        if (prediction) this.putPrediction(prediction);
        if (feedback) {
          const stats = m.experienceByInterval[unit.interval];
          stats.processedCount++; stats.updateCount += Number(Boolean(event.row)); stats.lastProcessedSession = unit.startMs;
          m.lastProcessedSession = unit.startMs;
          if (event.row) { stats.lastTrainedSession = m.lastTrainedSession = unit.startMs; }
          if (actual.strength === null && actual.y !== null) { stats.skippedAmplitude++; m.skippedAmplitude = (m.skippedAmplitude || 0) + 1; }
          this.db.prepare("UPDATE samples SET processed=1,label=? WHERE variantId=? AND generation=? AND interval=? AND startMs=?")
            .run(json({ ...actual, feedbackAt: unit.feedbackAt }), v.variantId, generation, unit.interval, unit.startMs);
          this.updatePredictionFeedback(v, unit, actual, prices);
          m.lastFeedbackKey = event.key; plan.completedCount++;
        }
        plan.cursor = event.key;
      }
      if (plan.completedCount === plan.targets.length) { m.status = "READY"; m.resultComplete = true; m.publicationRevision = (m.publicationRevision || 0) + 1; }
      if (Object.values(job.learning).every(p => p.completedCount === p.targets.length)) { job.phase = "DONE"; stopTimer(job, this.now()); }
      const variants = Object.keys(job.learning);
      job.variantCursor = (variants.indexOf(v.variantId) + 1) % variants.length;
      job.updatedAt = this.now(); this.saveJob(job); this.saveModel(m);
      return m;
    });
  }
  updatePredictionFeedback(v, unit, actual, snapshot = null) {
    let price, priceRead = false;
    for (const row of this.db.prepare("SELECT variantId,generation,interval,startMs,mode,summary FROM predictions WHERE variantId=? AND interval=? AND startMs=?").all(v.variantId, unit.interval, unit.startMs)) {
      const summary = parse(row.summary);
      if (summary?.returnWindow === RETURN_WINDOW && summary.actual && actualValue(summary.revisedActual || summary.actual) === actualValue(actual)) continue;
      const p = unpack(this.db.prepare("SELECT data FROM predictions WHERE variantId=? AND generation=? AND interval=? AND startMs=? AND mode=?")
        .get(row.variantId, row.generation, row.interval, row.startMs, row.mode).data);
      if (p.returnWindow !== RETURN_WINDOW && !priceRead) { price = this.priceActual(v.assetId, unit.startMs, unit.interval, v, snapshot); priceRead = true; }
      const feedback = p.returnWindow === RETURN_WINDOW ? actual : price;
      if (p.actual && actualValue(p.revisedActual || p.actual) === actualValue(feedback)) continue;
      if (!p.actual) p.actual = feedback;
      else p.revisedActual = feedback;
      this.db.prepare("UPDATE predictions SET summary=?,data=? WHERE variantId=? AND generation=? AND interval=? AND startMs=? AND mode=?")
        .run(json(predictionSummary(p)), pack(p), row.variantId, row.generation, row.interval, row.startMs, row.mode);
    }
  }
  trainingSessions(v, interval, from, to) {
    return this.modelSessions(v, { interval }).filter(s => sessionDay(s) >= from
      && (interval !== "1d" ? s.endMs <= to : sessionDay(s) < to));
  }
  trainingVariants(payload, now = this.now(), validate = true) {
    const asset = this.asset(payload.assetId);
    assert(asset && !asset.deleted, "学习品种不存在或已删除。", 404);
    const interval = payload.interval === undefined ? "1d" : payload.interval;
    assert(intervals.includes(interval), "学习周期须为日、八字月或八字年。");
    assert([payload.from, payload.to].every(t => Number.isSafeInteger(t) && t === dayStart(t)) && payload.from < payload.to && payload.to <= finishedDayLimit(this.dataAsset(asset.assetId), interval, now), "请选择有效的已收盘行情学习范围。");
    assert(!isAutoBtc(payload.assetId) || payload.from >= historyBase(payload.assetId) + DAY_MS, "学习起点早于所选来源的历史起点。");
    let variants = this.variants(payload.assetId).filter(v => payload.variantId === "all" || v.variantId === payload.variantId);
    if (isAutoBtc(payload.assetId) && payload.variantId === "all") variants = variants.filter(v => v.gender === "female");
    assert(variants.length && variants.every(v => v.ready), "请选择出生资料完整的学习组合。");
    assert(!isAutoBtc(payload.assetId) || variants.every(v => v.gender === "female"), "BTC男命学习已暂停，只允许选择女命。", 403);
    if (validate) for (const v of variants) {
      const selected = this.trainingSessions(v, interval, payload.from, payload.to);
      this.validateTrainingSessions(v, interval, selected, now);
    }
    return variants;
  }
  feedbackSnapshot(v, interval, targets) {
    const sessions = this.sessions(v.assetId), previous = new Map(sessions.map((s, i) => [s.startMs, sessions[i - 1]]));
    const category = downloadCategory(this.dataAsset(v.assetId)), coverage = this.coverageRanges(v.assetId, category);
    const allPeriods = this.modelSessions(v, { interval }, sessions);
    const periods = interval !== "1d" ? allPeriods.filter(s => s.day > sessions[0]?.day) : sessions.slice(1);
    const needed = new Map();
    for (const target of targets) {
      let low = 0, high = periods.length;
      while (low < high) { const mid = (low + high) >>> 1; if (periods[mid].startMs < target.startMs) low = mid + 1; else high = mid; }
      for (const period of periods.slice(Math.max(0, low - RETURN_WINDOW), low)) needed.set(period.startMs, period);
      needed.set(target.startMs, allPeriods.find(p => p.startMs === target.startMs) || target);
    }
    const months = new Map(allPeriods.map(p => [p.startMs, p])), monthSessions = new Map(), monthPrevious = new Map(), anchors = [];
    if (interval !== "1d") {
      let index = 0;
      const sorted = [...needed.values()].sort((a, b) => a.startMs - b.startMs);
      for (let i = 0; i < sessions.length; i++) {
        const session = sessions[i], at = sessionDay(session);
        while (index < sorted.length && sorted[index].endMs <= at) index++;
        const period = sorted[index];
        if (period && at >= period.startMs && at < period.endMs) {
          if (!monthSessions.has(period.startMs)) { monthSessions.set(period.startMs, []); monthPrevious.set(period.startMs, sessions[i - 1]); }
          monthSessions.get(period.startMs).push(session); anchors.push(session.startMs);
        }
      }
      for (const prior of monthPrevious.values()) if (prior) anchors.push(prior.startMs);
    } else {
      for (const period of needed.values()) {
        anchors.push(period.startMs);
        const prior = continuousDays(this.dataAssetId(v.assetId), category) ? { startMs: period.startMs - DAY_MS } : previous.get(period.startMs);
        if (prior) anchors.push(prior.startMs);
      }
    }
    const bars = new Map((anchors.length ? this.bars(v.assetId, Math.min(...anchors), Math.max(...anchors)) : []).map(b => [b.startMs, b]));
    return { sessions, previous, bars, prices: new Map(), periods, months, monthSessions, monthPrevious, category, coverage };
  }
  validateTrainingSessions(v, interval, sessions, now) {
    assert(sessions.length, interval !== "1d" ? `所选范围没有完整${periodName(interval)}，请扩大日期范围。` : "所选范围没有日K。");
    const offset = resolveMarketBirth(v).standardOffset;
    const snapshot = this.feedbackSnapshot(v, interval, sessions);
    for (const period of sessions) {
      const actual = this.actual(v.assetId, period.startMs, interval, v, snapshot);
      assert(period.endMs <= now && actual && actual.benchmark?.status !== "MISSING_HISTORY", `${period.day}缺少完整行情或前收（含此前11期基准），请先下载完整行情。`);
      assert(period.startMs >= v.birthMs && sessionDay(period) - offset * 60000 >= v.birthMs, "学习起点不能早于所选组合的出生时间。");
    }
    return snapshot;
  }
  /** 所有组合及周期核验通过后，由beginManualLearning一次落盘。 */
  startManualModel(v, from, to, interval = "1d", now = this.now()) {
    const old = this.currentModel(v,interval), identity = this.modelIdentity(v,interval);
    const history = this.processedExperiences(v,old), known = new Set(history.map(unitKey));
    const selected = this.trainingSessions(v, interval, from, to).map(s => ({ interval, startMs: s.startMs }));
    const targets = this.targetUnits(v, selected).map(t => ({ ...t, requested: true }));
    this.validateTrainingSessions(v, interval, targets, now);
    assert(old ? old.identity === identity && old.status !== "INVALID" && old.trainingMode === TRAINING_MODE && !old.replaySources?.length : !history.length,
      "缺少相容有效的累计模型，请先核对模型升级或资料更正；本批未清零、未重放。", 409);
    const model = { ...(old ? structuredClone(old) : { ...newModel(), experienceByInterval: {[interval]:periodState()}, skippedAmplitude: 0 }),
      interval, variantId: v.variantId, generation: this.nextGeneration(v),
      compatibleInputIdentity: old?.compatibleInputIdentity ?? null, identity, status: "BUILDING", learningScope: SHARED_SCOPE,
      experienceVersion: 3, replaySources: [], manual: true, resultComplete: false, trainingMode: TRAINING_MODE, lastFeedbackKey: null, publicationRevision: 0, magnitude: old?.magnitude || null };
    for (const period of [interval]) {
      const firstMs = [...history, ...selected].filter(t => t.interval === period).reduce((first, t) => first == null || t.startMs < first ? t.startMs : first, null);
      const firstDay = firstMs == null ? null : period === "1d" ? this.sessions(v.assetId).find(s => s.startMs === firstMs)?.day : dayText(firstMs);
      Object.assign(model.experienceByInterval[period], { firstMs, evalFrom: firstDay == null ? null : period === "1Y" ? this.targetUnits(v,[...new Map([...history,...selected].map(t=>[unitKey(t),t])).values()]).sort((a,b)=>a.startMs-b.startMs).find(t=>{const a=this.actual(v.assetId,t.startMs,interval,v);return a?.y!=null&&a.strength>0;})?.day??null : String(Number(firstDay.slice(0, 4)) + 4) + "-01-01" });
    }
    const repeated = selected.filter(t => known.has(unitKey(t))).length;
    return { old, model, plan: { generation: model.generation, kind: old ? "CONTINUE" : "INITIAL", targets, cursor: null,
      newCount: targets.length - repeated, relearnCount: repeated, replayCount: 0, completedCount: 0 } };
  }
  beginManualLearning(originalJob, now = this.now()) {
    const job = structuredClone(originalJob), variants = this.trainingVariants(job.payload, now, false), interval = job.payload.interval || "1d";
    assert(!job.variantIds || stableKey(job.variantIds) === stableKey(variants.map(v => v.variantId)), "本轮所选组合已更正，请删除后重新选择。", 409);
    return this.transaction(() => {
      const prepared = variants.map(v => [v, this.startManualModel(v, job.payload.from, job.payload.to, interval, now)]);
      job.learning = {};
      for (const [v, item] of prepared) {
        if(item.old)this.db.prepare("UPDATE OR REPLACE samples SET generation=? WHERE variantId=? AND generation=? AND interval=? AND inputIdentity=?")
          .run(item.model.generation,v.variantId,item.old.generation,interval,item.old.identity);
        item.model.learningRequests ||= [];
        if(!item.model.learningRequests.some(r=>r.requestId===job.groupId))item.model.learningRequests.push(learningRequestFor(job));
        this.saveModel(item.model); job.learning[v.variantId] = item.plan;
      }
      delete job.recoveryPending;
      job.updatedAt = now; this.saveJob(job); return job;
    });
  }
  modelSummary(v, interval) {
    return this.readView(() => {
      const internal = this.currentModel(v,interval, { summaryOnly: true });
      const m = internal && (({ identity, learningRequests, ...summary }) => summary)(internal);
      const published = publication(internal, this.modelIdentity(v,interval));
      const history = this.processedExperiences(v,internal);
      if (!m && !history.length) return null;
      const counts = Object.fromEntries(intervals.map(i => [i, history.filter(t => t.interval === i).length]));
      const integrated = Object.fromEntries(intervals.map(i => [i, m?.experienceByInterval?.[i]?.processedCount || 0]));
      const selected = history.filter(t => interval == null || t.interval === interval);
      const calendar = new Map((interval ? this.modelSessions(v, { interval }) : this.sessions(v.assetId)).map(p => [p.startMs, p.day]));
      const stats = m?.experienceByInterval?.[interval];
      return { ...(m || { status: "INVALID", experienceVersion: 0, step: 0 }), ...(interval ? { interval, ...modelDates(m || {}, interval), firstMs: stats?.firstMs ?? null, evalFrom: stats?.evalFrom ?? null, skippedAmplitude: stats?.skippedAmplitude || 0 } : {}),
        experienceCount: history.length, experienceCountByInterval: counts, experienceByInterval: m?.experienceByInterval || {},
        integratedCount: Object.values(integrated).reduce((a, b) => a + b, 0), integratedCountByInterval: integrated,
        experienceFrom: selected.length ? calendar.get(selected[0].startMs) ?? dayText(selected[0].startMs) : null,
        experienceThrough: selected.length ? calendar.get(selected.at(-1).startMs) ?? dayText(selected.at(-1).startMs) : null,
        integrating: Boolean(m?.replaySources?.length), ...published };
    });
  }
  assetList() {
    return this.readView(() => this.db.prepare("SELECT data FROM assets WHERE COALESCE(json_extract(data,'$.deleted'),0)=0 ORDER BY assetId").all().map(r => {
      const a = parse(r.data), dataId = a.dataAssetId || a.assetId, bars = this.bars(a.assetId), last = dayStart(this.now()) - DAY_MS;
      const present = new Set(bars.map(b => b.startMs)); let missing = [];
      if (isAutoBtc(dataId)) for (let t = historyBase(dataId); t <= last; t += DAY_MS) if (!present.has(t)) missing.push(t);
      const declared = this.sessions(a.assetId), gap = declared.some(s => s.endMs <= this.now() && !present.has(s.startMs));
      const dataState = isAutoBtc(dataId) ? (missing.length ? "历史行情待补齐" : "日K日期完整") : gap ? "历史行情存在缺口" : !declared.length ? "待补行情和交易时段" : declared.some(s => s.endMs > this.now()) ? "已提供当前或下一交易时段" : "待补下一交易时段";
      return { ...a, barCount: bars.length, dataFrom: bars[0]?.startMs ?? null, dataThrough: bars.at(-1)?.startMs ?? null,
        dataState,
        coverage: isAutoBtc(dataId) ? { from: historyBase(dataId), through: last, complete: missing.length === 0, missingCount: missing.length, missing: missing.slice(0, 20) } : null,
        variants: this.variants(a.assetId).map(v => ({ ...v, models: Object.fromEntries(intervals.map(i=>[i,this.modelSummary(v,i)])) })) };
    }));
  }
  /** 同一短读快照取数，结束读事务后才运行命理/预测；不创建任何学习记录。 */
  projectionContext(variant, interval, modelScope = "dedicated") {
    return this.readView(() => modelScope === "common" ? this.common.projection(interval)
      : { model: this.currentModel(variant,interval, { feedback: false }), summary: this.modelSummary(variant, interval),
        identity: this.modelIdentity(variant,interval), calendars: new Map() });
  }
  verification(assetId, variantId, interval, startMs, { panels: panelsRequired = true, context = null } = {}) {
    assert(typeof assetId === "string" && assetId.trim() && typeof variantId === "string" && variantId.trim(), "资产与出生组合为必填项。");
    assert(intervals.includes(interval) && Number.isSafeInteger(startMs) && startMs >= Date.UTC(1599, 11, 31) && startMs < Date.UTC(2312, 0, 2), "核对周期或K线起点无效，须在本地历表范围内。");
    let asset, variant, bar, day, actual;
    this.db.exec("BEGIN");
    try {
      asset = this.asset(assetId); assert(asset, "资产不存在。", 404);
      variant = this.variants(assetId).find(v => v.variantId === variantId);
      assert(variant, "核对组合不属于当前资产。");
      const requestedDay = interval === "1d" ? localDay(startMs, asset.dayBoundary.timeZone) : dayText(startMs);
      assert(requestedDay >= "1600-01-01" && requestedDay < "2312-01-01", "核对周期或K线起点无效，须在本地历表范围内。");
      const sessions = this.sessions(assetId), offset = this.calendarOffset(assetId, variantId);
      if (interval !== "1d") {
        bar = this.aggregateBars(assetId, this.bars(assetId), sessions, offset, periodsFor(interval)(startMs,startMs+DAY_MS,offset), interval).find(b => b.startMs === startMs);
        day = bar ? dayText(startMs) : null;
      } else {
        const session = sessions.find(s => s.startMs === startMs), raw = this.bar(assetId, startMs);
        assert(!raw || session && raw.endMs === session.endMs, "日K与交易时段不一致。");
        day = session?.day;
        if (raw) bar = { ...raw, calendar: "BAZI_DAY_APPROX", calendarDay: day, offsetMinutes: offset,
          referenceMs: Date.parse(day + "T00:00:00Z") - offset * 60000 };
      }
      assert(bar, "所选K线不存在。", 404);
      context ||= this.projectionContext(variant, interval);
      actual = this.actual(assetId, startMs, interval, variant);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    const base = { asset, variant, bar, interval };
    return this.currentProjection(base, variant, context.model, context.summary, context.identity, day, "", actual, panelsRequired, context.calendars, context.modelScope);
  }

  /** 独立日期只读查看；历史和未来均使用同一可用的已提交模型。 */
  forecastDate(assetId, variantId, interval, requestedDay, { calendar = true, panels = true, context = null, modelScope = "dedicated" } = {}) {
    assert(intervals.includes(interval), "预测周期无效。");
    const code = /^\d{4}-\d{2}-\d{2}$/.test(requestedDay || "") ? Date.parse(requestedDay + "T00:00:00Z") : NaN;
    assert(Number.isSafeInteger(code) && dayText(code) === requestedDay && requestedDay >= "1600-01-01" && requestedDay < "2312-01-01", "查看日期无效或超出本地历表。");
    let asset, variant, target, actualBar;
    this.db.exec("BEGIN");
    try {
      asset = this.asset(assetId); assert(asset, "资产不存在。", 404);
      variant = this.variants(assetId).find(v => v.variantId === variantId); assert(variant, "出生组合不属于当前资产。");
      const offset = variant.ready ? resolveMarketBirth(variant).standardOffset : 480;
      const period = interval !== "1d" ? periodsFor(interval)(code, code + DAY_MS, offset)[0] : { startMs: code, endMs: code + DAY_MS };
      target = { ...period, day: dayText(period.startMs), referenceDay: requestedDay, interval };
      const session = interval === "1d" ? this.sessions(assetId).find(s => s.day === requestedDay) : null;
      actualBar = interval === "1d" ? session && this.bar(assetId, session.startMs)
        : period.endMs <= this.now() ? this.aggregateBars(assetId, this.bars(assetId), this.sessions(assetId), offset, [period], interval).find(b => b.startMs === period.startMs) : null;
      if (!actualBar || modelScope === "common") context ||= this.projectionContext(variant, interval, modelScope);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    const data = actualBar ? this.verification(assetId, variantId, interval, actualBar.startMs, { panels, context })
      : this.currentProjection({ asset, variant, target, bar: null, interval }, variant, context.model, context.summary, context.identity, target.day, "该日期无行情；", null, panels, context.calendars, context.modelScope);
    return { ...data, target, calendar: calendar && variant.ready ? forecastCalendar(variant, requestedDay, interval) : null };
  }

  currentProjection(base, variant, model, summary, expectedIdentity, day, prefix = "", actual = null, panelsRequired = true, calendars = new Map(), modelScope = "dedicated") {
    const assetId = base.asset.assetId, variantId = variant.variantId, interval = base.interval, bar = base.target || base.bar, startMs = bar.startMs;
    const common = modelScope === "common", scope = common ? { modelScope } : {};
    const unavailable = (reason, panels = []) => ({ ...base, panels, forecast: { kind: "UNAVAILABLE", result: null, reason, model: summary, ...scope }, chartFeedback: actual });
    if (!variant.ready) return unavailable("出生资料待补，不能核对完整八字。");
    if (beforeBirth(resolveMarketBirth(variant), day, startMs)) return unavailable("目标区间或排盘基准早于出生。");
    const untrained = panels => {
      const state = common && summary.status === "INVALID" ? "共用模型已失效，请重新人工学习。" : !model ? "尚未学习。" : model.status === "BUILDING" ? "训练未完成，暂不使用本轮未发布结果。"
        : model.algorithm === MODEL_ALGORITHM && model.identity === expectedIdentity && model.status !== "INVALID" && !model.step ? "尚未学到有效经验。" : "模型已失效，请核对资料更正。";
      return { ...base, panels, forecast: { kind: "UNTRAINED", result: null, reason: prefix + "尚未形成学习方向；" + state, model: summary, ...scope }, chartFeedback: actual };
    };
    const ready = common ? summary.predictionReady : displayModelReady(model, expectedIdentity);
    if (!panelsRequired && !ready) return untrained([]);
    const unit = ready && !common ? base.bar ? this.targetUnits(variant, [{ interval, startMs }], calendars)[0] : { ...bar, day, feedbackAt: bar.endMs } : null;
    const sample = unit ? this.sample(variant, model, startMs, { interval, unit }) : this.sampleBuilder(variant, startMs, bar.endMs, day, interval);
    const panels = panelsRequired ? panelsFromTiming(sample.timing, interval, bar, day) : [];
    assert(panels, "当前排盘缺少完整对应时序。");
    if (!ready) return untrained(panels);
    const prediction = common ? predictMarket(model, commonInput(sample, model), { requireEffect: true }) : predictMarket(model, sample);
    if (common && !prediction.covered) return unavailable(COMMON_UNCOVERED, panels);
    if (common) {
      const result = { ...publicPrediction(prediction), assetId, variantId, interval, startMs, endMs: bar.endMs,
        generation: model.generation, trainingMode: model.trainingMode, computedAt: this.now(),
        publicationRevision: summary.publicationRevision, predictionReady: true };
      return { ...base, panels, forecast: { kind: "CURRENT", result, reason: prefix + "共用·研究；包含已学历史，仅供复核。", model: summary, ...scope }, chartFeedback: actual };
    }
    const result = { ...publicPrediction(prediction), ...modelDates(model, interval), assetId, variantId, interval, startMs, endMs: bar.endMs,
      generation: model.generation, trainingMode: model.trainingMode, computedAt: this.now(), ...publication(model, expectedIdentity) };
    return { ...base, panels, forecast: { kind: "CURRENT", result, reason: prefix + (model.status === "STOPPED" ? "学习已停止，使用保留经验推演" : model.status === "PAUSED" ? "本轮已暂停，使用已提交经验推演" : "训练完成模型推演") + "；包含已学历史，不代表当时预测。", model: summary }, chartFeedback: actual };
  }

  /** 人工核对固定使用启动时的已提交模型；只读命理输入与实绩，不写学习记录。 */
  async accuracy(assetId, variantId, interval, from, to, sourceAssetId, sourceVariantId, sourceInterval, cancelled = () => false, { modelScope = "dedicated" } = {}) {
    const common = modelScope === "common";
    assert((common ? [assetId, variantId] : [assetId, variantId, sourceAssetId, sourceVariantId]).every(value => typeof value === "string" && value.trim()), "模型来源和预测品种的资产与出生组合为必填项，请刷新页面后重试。");
    if (common) assert(sourceAssetId == null && sourceVariantId == null && interval === sourceInterval, "共用核对只接受同周期的共用模型。");
    assert(intervals.includes(interval), "核对单位无效。");
    assert(intervals.includes(sourceInterval), "来源模型周期无效。");
    assert([from, to].every(t => Number.isSafeInteger(t) && t % DAY_MS === 0) && from < to
      && from >= Date.UTC(1600, 0, 1) && to <= Date.UTC(2312, 0, 1), "请选择有效的核对起止日期。");
    let asset, variant, sourceAsset, sourceVariant, model, expectedIdentity, periods, commonSummary;
    const now = this.now();
    this.db.exec("BEGIN");
    try {
      asset = this.asset(assetId); assert(asset, "资产不存在。", 404);
      variant = this.variants(assetId).find(v => v.variantId === variantId);
      assert(variant?.ready, "出生组合不属于当前资产或资料待补。");
      if (common) {
        ({ model, summary: commonSummary } = this.common.projection(sourceInterval));
        assert(commonSummary.predictionReady, "所选周期尚无可用共用模型，请先人工完成共用学习。", 409);
      } else {
        sourceAsset = this.asset(sourceAssetId); assert(sourceAsset, "来源资产不存在。", 404);
        sourceVariant = this.variants(sourceAssetId).find(v => v.variantId === sourceVariantId);
        assert(sourceVariant?.ready, "模型来源出生组合不属于该资产或资料待补。");
        model = this.currentModel(sourceVariant, sourceInterval, { feedback: false });
        expectedIdentity = this.modelIdentity(sourceVariant, sourceInterval);
        assert(displayModelReady(model, expectedIdentity) && model.step > 0 && model.lastTrainedSession != null,
          "所选来源尚无可用的已学习模型，请先完成人工学习。", 409);
      }
      periods = this.targetUnits(variant, this.modelSessions(variant, { interval }).filter(s => sessionDay(s) >= from && sessionDay(s) < to
        && s.endMs <= now && (interval === "1d" || s.endMs <= to)).map(s => ({ interval, startMs: s.startMs })));
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    const rows = [], birth = common ? resolveMarketBirth(variant) : null;
    for (const period of periods) {
      await new Promise(resolve => setImmediate(resolve));
      if (cancelled()) return null;
      let actual;
      this.db.exec("BEGIN");
      try {
        actual = this.priceActual(assetId, period.startMs, interval, variant);
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      const tooEarly = common && beforeBirth(birth, period.day, period.startMs);
      const shouldBuild = actual && !tooEarly && (!common || actual.y !== null);
      const sample = shouldBuild ? this.sampleBuilder(variant, period.startMs, period.endMs, period.day, interval) : null;
      if (shouldBuild) assert(Array.isArray(sample?.features), "命理输入缺少特征。");
      const p = sample ? predict(model, common ? commonInput(sample, model) : sample, { explain: false, requireEffect: common })
        : { direction: 0, featureCount: 0 };
      const reason = !actual ? "待实绩" : actual.y === null ? "平盘，不计" : tooEarly ? "目标区间或排盘基准早于出生。"
        : !p.covered ? COMMON_UNCOVERED : p.direction === 0 ? "无主导" : "";
      rows.push({ day: period.day, startMs: period.startMs, endMs: period.endMs, direction: p.direction, featureCount: p.featureCount, actual,
        ...(common ? { reason } : {}) });
    }
    return { assetId, variantId, dataSource: asset.dataSource, assetName: asset.name, variant, interval, from: dayText(from), to: dayText(to - DAY_MS), computedAt: now,
      modelSource: common ? { modelScope, interval: sourceInterval, assetName: commonName(sourceInterval) }
        : { assetId: sourceAssetId, variantId: sourceVariantId, interval: sourceInterval, assetName: sourceAsset.name, dataSource: sourceAsset.dataSource, variant: sourceVariant },
      model: common ? commonSummary : { generation: model.generation, step: model.step, trainingMode: model.trainingMode, status: model.status, resultComplete: model.resultComplete, ...publication(model, expectedIdentity), ...modelDates(model, sourceInterval) },
      rows, metrics: predictionMetrics(rows, { directionOnly: true, common }) };
  }

  results(variantId, { from = null, to = null, allRows = false, interval = "1d" } = {}) {
    return this.readView(() => {
      const v = parse(this.db.prepare("SELECT data FROM birth_variants WHERE variantId=?").get(variantId)?.data);
      assert(v, "组合不存在。", 404); interval ??= "1d";
      assert(intervals.includes(interval), "结果周期无效。");
      const m = this.currentModel(v,interval, { summaryOnly: true }), plan = this.latestLearning(v, m);
      const history = this.processedExperiences(v,m);
      const expected = this.targetUnits(v, [...new Map([...history, ...(plan?.targets || [])].map(t => [unitKey(t), { interval: t.interval, startMs: t.startMs }])).values()]);
      const expectedByKey = new Map(expected.map(t => [unitKey(t), t]));
      const inRange = t => t.interval === interval && (from == null || sessionDay(t) >= from) && (to == null || sessionDay(t) < to);
      const pending = new Set(m?.replaySources?.length ? history.filter(t => {
        const unit = expectedByKey.get(unitKey(t));
        return !m.lastFeedbackKey || compareKey(feedbackKey(unit), m.lastFeedbackKey) > 0;
      }).map(unitKey) : []);
      const all = m?.resultComplete ? this.db.prepare("SELECT variantId,generation,interval,startMs,mode,summary FROM predictions WHERE variantId=? AND interval=? AND generation=? AND mode='SIMULATION' AND (? IS NULL OR CAST(strftime('%s',json_extract(summary,'$.day')) AS INTEGER)*1000>=?) AND (? IS NULL OR CAST(strftime('%s',json_extract(summary,'$.day')) AS INTEGER)*1000<?) ORDER BY startMs")
        .all(variantId,interval,m.generation,from,from,to,to) : [];
      const expectedKeys = new Set(expected.map(unitKey));
      const current = all.filter(r=>expectedKeys.has(unitKey(r))).map(r=>predictionSummary(parse(r.summary)))
        .map(p => ({ ...p, interval, originalActual: p.actual, actual: p.revisedActual || p.actual, actualRevised: !!p.revisedActual })).filter(inRange);
      const selected = !allRows && from == null && to == null ? current.slice(-30) : current;
      const rows = allRows ? selected : selected.map(p => ({ ...publicPrediction(this.prediction(v, p.generation, p.startMs, interval)), originalActual: p.originalActual, actual: p.actual, actualRevised: p.actualRevised }));
      const metrics = predictionMetrics(current.filter(r => r.day >= (r.evalFrom || "9999")));
      const frozen = new Set(current.map(unitKey)), unpublished = new Set();
      if (m && !m.resultComplete) {
        for (const t of plan?.targets || []) if (t.requested) unpublished.add(unitKey(t));
        for (const r of this.db.prepare("SELECT interval,startMs FROM predictions WHERE variantId=? AND generation=?").all(variantId, m.generation)) unpublished.add(unitKey(r));
      }
      const first = expected.filter(t => t.interval === interval).sort((a, b) => a.startMs - b.startMs)[0];
      const evalFrom = m?.experienceByInterval?.[interval]?.evalFrom || (interval === "1Y" ? "9999" : first ? String(Number(first.day.slice(0, 4)) + 4) + "-01-01" : "9999");
      metrics.missingPredictions = expected.filter(t => inRange(t) && t.endMs <= this.now() && t.day >= evalFrom && !frozen.has(unitKey(t)) && !pending.has(unitKey(t)) && !unpublished.has(unitKey(t))).length;
      return { variant: v, interval, model: this.modelSummary(v, interval), rows, learningRows: current.filter(r => r.day < r.evalFrom).length,
        pendingIntegration: expected.filter(t => inRange(t) && pending.has(unitKey(t))).length, metrics };
    });
  }

}

/** 只适配OHLCV，接口权限/网络失败不降级为其他来源。 */
export async function fetchCmcWindow(fetchImpl, key, startMs, endMs, now) {
  assert(key, "待配置CMC历史权限密钥。", 401);
  const params = new URLSearchParams({ id: "1", time_period: "daily", interval: "daily", convert: "USD", skip_invalid: "false",
    time_start: dayText(startMs - DAY_MS), time_end: dayText(endMs), count: String((endMs - startMs) / DAY_MS + 1) });
  let response;
  try { response = await fetchImpl(`https://pro-api.coinmarketcap.com/v2/cryptocurrency/ohlcv/historical?${params}`, { headers: { Accept: "application/json", "X-CMC_PRO_API_KEY": key }, signal: AbortSignal.timeout(20000) }); }
  catch { fail("CMC网络请求失败或超时。", 502); }
  if (response.status === 429) {
    const value = response.headers?.get("Retry-After");
    const notBefore = value && /^\d+(\.\d+)?$/.test(value) ? now + Number(value) * 1000 : Date.parse(value || "");
    throw Object.assign(new Error("CMC请求受限。"), { status: 429, notBefore: Number.isFinite(notBefore) ? notBefore : null });
  }
  assert(response.ok, [401, 403].includes(response.status) ? "CMC密钥或历史权限不足。" : "CMC服务返回错误。", response.status);
  const payload = await response.json();
  assert(!payload.status?.error_code, `CMC业务错误：${payload.status?.error_code}。`, 502);
  const data = payload.data?.id === 1 ? payload.data : payload.data?.["1"];
  assert(data?.id === 1 && Array.isArray(data.quotes), "CMC未返回BTC历史日K。", 502);
  const bars = data.quotes.map(q => {
    const start = Date.parse(q.time_open);
    assert(Number.isSafeInteger(start) && start === dayStart(start), "CMC日K起点不是UTC零点。", 502);
    assert(q.quote?.USD, "CMC缺少USD日K。", 502);
    return { startMs: start, endMs: start + DAY_MS, ...Object.fromEntries(["open", "high", "low", "close", "volume"].map(k => [k, q.quote.USD[k]])), source: "cmc" };
  }).filter(b => b.startMs >= startMs && b.startMs <= endMs);
  return bars;
}

/** Bitstamp公开日K；显式end和条数，接口同时给start/end时以end为准。 */
export async function fetchBitstampWindow(fetchImpl, startMs, endMs, now, { marketSymbol = "btcusd", pair = "BTC/USD" } = {}) {
  const p = new URLSearchParams({ step: "86400", limit: String((endMs - startMs) / DAY_MS + 1), end: String(endMs / 1000), exclude_current_candle: "true" });
  let response;
  try { response = await fetchImpl(`https://www.bitstamp.net/api/v2/ohlc/${marketSymbol}/?${p}`, { signal: AbortSignal.timeout(20000), redirect: "error" }); }
  catch { fail("Bitstamp网络请求失败或超时。", 502); }
  if (response.status === 429) {
    throw Object.assign(new Error("Bitstamp请求受限。"), { status: 429, notBefore: retryAfter(response, now) });
  }
  assert(response.ok, `Bitstamp返回错误（${response.status}）。`, 502);
  const d = (await response.json()).data;
  assert((d?.pair || d?.market) === pair && Array.isArray(d.ohlc), `Bitstamp未返回${pair}日K。`, 502);
  return d.ohlc.map(r => {
    assert(typeof r.timestamp === "string" && /^\d+$/.test(r.timestamp), "Bitstamp时间戳无效。", 502);
    const start = Number(r.timestamp) * 1000;
    assert(Number.isSafeInteger(start) && start === dayStart(start), "Bitstamp日K起点不是UTC零点。", 502);
    const values = Object.fromEntries(["open", "high", "low", "close", "volume"].map(k => {
      assert(typeof r[k] === "string" && /^\d+(\.\d+)?$/.test(r[k]), "Bitstamp OHLCV数值格式无效。", 502);
      return [k, Number(r[k])];
    }));
    return { startMs: start, endMs: start + DAY_MS, ...values, source: "bitstamp" };
  }).filter(b => b.startMs >= startMs && b.startMs <= endMs);
}

/** 按完整八字月或八字年区间汇总源日K，沿用同一完整性判定。 */
export function monthlyBars(bars, sessions, now, continuous = false, offsetMinutes = 480, preparedPeriods = null, interval = "1M", coverage = null) {
  if (!bars.length) return [];
  const days = new Map(sessions.map(s => [s.startMs, s.day]));
  const dated = bars.map(b => ({ ...b, dateMs: Date.parse((days.get(b.startMs) || dayText(b.startMs)) + "T00:00:00Z") }))
    .sort((a, b) => a.dateMs - b.dateMs);
  const periods = preparedPeriods || periodsFor(interval)(dated[0].dateMs, dated.at(-1).dateMs + DAY_MS, offsetMinutes);
  const present = new Set(bars.map(b => b.startMs));
  return periods.flatMap(period => {
    const rows = dated.filter(b => b.dateMs >= period.startMs && b.dateMs < period.endMs);
    if (!rows.length) return [];
    const declared = sessions.filter(s => { const d = Date.parse(s.day + "T00:00:00Z"); return d >= period.startMs && d < period.endMs; });
    const volume = rows.reduce((sum, b) => sum + b.volume, 0);
    assert(Number.isFinite(volume), "周期成交量超出有效数值范围。");
    return [{ ...period, open: rows[0].open, high: Math.max(...rows.map(b => b.high)), low: Math.min(...rows.map(b => b.low)),
      close: rows.at(-1).close, volume, source: rows[0].source, dayCount: rows.length, firstStartMs: rows[0].startMs, lastEndMs: rows.at(-1).endMs,
      complete: period.endMs <= dayStart(now) && (!continuous || rows.length === (period.endMs - period.startMs) / DAY_MS)
        && declared.every(s => s.endMs <= now && present.has(s.startMs)) && covered(coverage, period.startMs, period.endMs) }];
  });
}

export function barsCsv(bars, asset, interval) {
  const cell = v => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const header = ["UTC开始", "UTC结束", "开盘", "最高", "最低", "收盘", "成交量", "来源", "计价币种", "周期", "数据完整", "历法口径", "开始节", "下一节", interval === "1Y" ? "年柱" : "月柱", "匹配日期", "标准时偏移分钟"];
  const lines = bars.map(b => [new Date(b.startMs).toISOString(), new Date(b.endMs).toISOString(), b.open, b.high, b.low, b.close, b.volume, b.source, asset.quoteCurrency, interval, interval === "1d" || b.complete,
    "日K近似：交节公历次日生效；原始日K不拆价", b.jie, b.nextJie, b.ganZhi, b.calendarDay || dayText(b.startMs), b.offsetMinutes]);
  return "\uFEFF" + [header, ...lines].map(row => row.map(cell).join(",")).join("\r\n") + "\r\n";
}

export class MarketEngine {
  constructor(store, { fetchImpl = fetch, config = {}, dataDir = null, onDatabaseWait = () => {} } = {}) {
    this.store = store; this.fetch = fetchImpl; this.config = config; this.dataDir = dataDir; this.onDatabaseWait = onDatabaseWait; this.retryAt = 0; this.computeSlots=[]; this.computeSequence=0; this.onWake=()=>{};
  }
  waitForDatabase(job = null) {
    this.retryAt = performance.now() + 250;
    this.onDatabaseWait({ assetId: job?.assetId ?? null, jobId: job?.id ?? null, message: "数据库忙，保留本批等待自动继续" });
  }
  databaseAvailable() { if (this.retryAt) this.onDatabaseWait(null); this.retryAt = 0; }
  saveCsv(assetId, range = null) {
    if (!this.dataDir) return [];
    if (this.store.asset(assetId)?.dataAssetId && !range) return [];
    const dir = resolve(this.dataDir, assetId);
    assert(dir.startsWith(resolve(this.dataDir) + sep), "品种标识不能用作数据目录。");
    const asset = this.store.asset(assetId), daily = this.store.bars(assetId), files = [];
    const offset = this.store.calendarOffset(assetId, range?.variantId);
    const sessions = this.store.sessions(assetId), days = new Map(sessions.map(s => [s.startMs, s.day]));
    if (!daily.length && !range) return files;
    mkdirSync(dir, { recursive: true });
    for (const interval of range ? [range.interval] : ["1d", "1M"]) {
      let bars = interval !== "1d" ? this.store.aggregateBars(assetId, daily, sessions, offset, null, interval) : daily.map(b => ({ ...b, calendarDay: days.get(b.startMs), offsetMinutes: offset }));
      if (interval !== "1d" && isAutoBtc(assetId)) bars = bars.filter(b => b.endMs > historyBase(assetId) + DAY_MS);
      if (range) bars = bars.filter(b => (interval !== "1d" ? b.endMs > range.from : Date.parse(b.calendarDay + "T00:00:00Z") >= range.from) && (interval !== "1d" ? b.startMs : Date.parse(b.calendarDay + "T00:00:00Z")) < range.to);
      assert(bars.length, "所选范围没有已下载行情，请先获取行情。");
      const name = range ? `${interval}-${dayText(range.from)}-${dayText(range.to - DAY_MS)}.csv` : interval === "1d" ? "daily.csv" : "monthly.csv";
      const path = join(dir, name); writeFileSync(path, barsCsv(bars, asset, interval)); files.push(path);
    }
    return files;
  }

  runnableLearning() {
    const heads=new Map();
    for(const job of this.learningJobs())if(["TRAIN","QUEUED","PAUSED"].includes(job.phase)){
      const key=job.assetId+":"+job.payload.interval;if(!heads.has(key))heads.set(key,job);
    }
    const occupied=new Set(this.computeSlots.filter(x=>x.request).map(x=>x.request.lane));
    return [...heads.entries()].filter(([key,j])=>!occupied.has(key)&&j.phase!=="PAUSED").sort((a,b)=>(a[1].phase==="TRAIN"?0:1)-(b[1].phase==="TRAIN"?0:1)).map(([lane,job])=>({lane,job}));
  }
  retireSlot(slot) {
    if(slot.closing)return;slot.closing=true;slot.result=null;
    if(slot.worker)slot.worker.postMessage({type:"close"});else{slot.request=null;slot.closing=false;}
  }
  failCommon(job, message, now) {
    job.phase = "FAILED"; job.error = message; job.updatedAt = now;
    stopTimer(job, now);
    this.store.common.clear(job.groupId);
    this.save(job);
  }
  failLearning(request,message) {
    if(request.handled)return;
    this.store.transaction(()=>{
      const job=this.store.savedJob(request.jobId);
      if (commonScope(request)) {
        if (commonScope(job?.payload) && job.payload.interval === request.interval
          && (job.phase === "TRAIN" || request.starting && job.phase === "QUEUED")) this.failCommon(job, message, this.store.now());
        return;
      }
      if(!(job?.phase==="TRAIN"||request.starting&&job?.phase==="QUEUED")||job.learning?.[request.variantId]?.generation!==request.generation)return;
      for(const [id,plan]of Object.entries(job.learning||{})) {
        if(plan.completedCount===plan.targets.length)continue;
        const record=this.store.db.prepare("SELECT data,current FROM birth_variants WHERE variantId=? AND assetId=?").get(id,job.assetId),v=parse(record?.data),m=v&&this.store.currentModel(v,job.payload.interval);
        if(m&&m.generation===plan.generation&&!m.resultComplete&&m.status!=="INVALID")this.store.saveModel({...m,status:record.current&&m.identity===this.store.modelIdentity(v,job.payload.interval)?"STOPPED":"INVALID",resultComplete:false,publicationRevision:(m.publicationRevision||0)+1});
      }
      job.phase="FAILED";job.error=message;job.updatedAt=this.store.now();stopTimer(job,job.updatedAt);this.save(job);
    });
    request.handled=true;
  }
  computeWorker(slot) {
    if(slot.worker)return slot.worker;
    const worker=slot.worker=new Worker(new URL(import.meta.url),{workerData:{role:"learning-compute",dbPath:this.store.path,identity:this.store.identity}});
    const failed=error=>{
      if(slot.worker!==worker||!slot.request||slot.closing)return;
      slot.failure=error?.message||"训练计算进程退出。";slot.result=null;slot.closing=true;
      worker.postMessage({type:"close"});this.onWake();
    };
    worker.on("message",message=>{
      if(slot.worker!==worker||slot.closing||!slot.request||message.id!==slot.request.id)return;
      if(message.error){failed(new Error(message.error));return;}
      slot.result=unpack(message.data);this.onWake();
    });
    worker.on("error",error=>{failed(error);worker.terminate();});
    worker.on("exit",code=>{
      if(slot.worker!==worker)return;
      if(!slot.closing&&slot.request)failed(new Error("训练计算进程退出："+code));
      slot.worker=null;slot.result=null;
      if(!slot.failure){slot.request=null;slot.closing=false;}
      this.onWake();
    });
    return worker;
  }
  dispatchLearning(now) {
    for(const candidate of this.runnableLearning()){
      let job=candidate.job;
      const common = commonScope(job.payload);
      try{
        if(job.phase==="QUEUED")this.store.transaction(()=>{
          job=this.store.savedJob(job.id);job.phase="TRAIN";job.executionStartedAt??=now;job.runningSince=now;job.updatedAt=now;this.save(job);
          if (common) {
            if (job.commonPlan) this.store.common.check(job, now);
            else job.commonPlan = { ...this.store.common.freeze(job.payload, now), prepared: 0, completedRounds: 0 };
            this.save(job);
          } else if(!job.learning)job=this.store.beginManualLearning(job,now);
          else for(const [id,plan]of Object.entries(job.learning)){
            if(plan.completedCount===plan.targets.length)continue;
            const v=this.store.variants(job.assetId).find(v=>v.variantId===id),m=v&&this.store.currentModel(v,job.payload.interval);
            assert(m&&m.status==="PAUSED"&&m.generation===plan.generation&&m.identity===this.store.modelIdentity(v,job.payload.interval),"原游标或模型不可继续。",409);
            this.store.saveModel({...m,status:"BUILDING"});
          }
        });
        let scope;
        if (common) scope = { modelScope: "common" };
        else {
          const ids=Object.keys(job.learning),remaining=ids.filter(id=>job.learning[id].completedCount<job.learning[id].targets.length);
          if(!remaining.length){job.phase="DONE";stopTimer(job,now);this.save(job);continue;}
          const order=ids.slice(job.variantCursor||0).concat(ids.slice(0,job.variantCursor||0)),id=order.find(id=>remaining.includes(id));
          scope = { variantId: id, generation: job.learning[id].generation };
        }
        let slot=this.computeSlots.find(x=>!x.request&&!x.closing);
        if(!slot){slot={worker:null,request:null,result:null,closing:false};this.computeSlots.push(slot);}
        slot.request={id:++this.computeSequence,jobId:job.id,interval:job.payload.interval,lane:candidate.lane,handled:false,...scope};
        this.computeWorker(slot).postMessage({type:"compute",...slot.request,now});
      }catch(error){
        if(isDatabaseBusy(error))throw error;
        const saved=this.store.savedJob(job.id);
        if (saved && common) this.failLearning({ jobId: job.id, interval: job.payload.interval, modelScope: "common", starting: true }, error.message);
        else if(saved){const id=Object.keys(saved.learning||{})[0];if(id)this.failLearning({jobId:job.id,variantId:id,generation:saved.learning[id].generation,starting:true},error.message);else{saved.phase="FAILED";saved.error=error.message;stopTimer(saved,now);this.save(saved);}}
      }
    }
  }

  learningJobs() {
    return this.store.db.prepare("SELECT data FROM run_state WHERE json_extract(data,'$.type')='learn' AND COALESCE(json_extract(data,'$.reason'),'')<>'legacy' ORDER BY rowid").all().map(r => parse(r.data));
  }
  pauseTrainingOnStart() { return this.learningControl({ action: "pause", all:true }, this.store.now(), true); }
  enqueueCommonLearning(payload, now, reason) {
    const settings = this.store.common.settings(payload), groupId = payload.requestId;
    return this.store.transaction(() => {
      const existing = this.learningJobs().filter(j => j.groupId === groupId);
      const receipt = this.store.acceptedLearningRequest(groupId);
      if (existing.length || receipt) {
        assert(existing.every(j => stableKey(j.payload) === stableKey(settings))
          && (!receipt || stableKey(receipt.settings) === stableKey(settings)), "同一学习请求不能更改设置。", 409);
        return existing.length ? { ...existing[0], groupJobs: existing }
          : { id: receipt.jobId, alreadyAccepted: true, groupJobs: [] };
      }
      this.store.common.bindings(settings, now);
      const day = dayText(dayStart(now)), key = `learn:${groupId}:1`;
      const job = { assetId: COMMON_ASSET, job: key, day, id: `${COMMON_ASSET}/${key}/${day}`, type: "learn", payload: settings,
        phase: "QUEUED", reason, groupId, roundNumber: 1, roundCount: settings.rounds, startedAt: now, updatedAt: now,
        error: null, elapsedMs: 0, executionStartedAt: null, runningSince: null };
      this.save(job, true); this.store.common.remember(job);
      return { ...job, groupJobs: [job] };
    });
  }
  enqueueLearning(payload, now, reason) {
    const rounds = payload.rounds === undefined ? 1 : payload.rounds;
    assert(Number.isSafeInteger(rounds) && rounds > 0, "学习轮数必须为正整数。");
    assert(payload.requestId === undefined || validRequestId(payload.requestId), "学习请求标识无效。");
    const settings = { assetId: payload.assetId, variantId: payload.variantId, interval: payload.interval === undefined ? "1d" : payload.interval, from: payload.from, to: payload.to, rounds };
    const all = this.learningJobs(), existing = payload.requestId ? all.filter(j => j.groupId === payload.requestId)
      : [];
    if (existing.length) {
      assert(existing.every(j => stableKey(j.payload) === stableKey(settings) && j.roundCount === rounds), "同一学习请求不能更改设置。", 409);
      return { ...existing[0], groupJobs: existing };
    }
    const receipt = payload.requestId && this.store.acceptedLearningRequest(payload.requestId);
    if (receipt) {
      assert(stableKey(receipt.settings) === stableKey(settings), "同一学习请求不能更改设置。", 409);
      return { id: receipt.jobId, alreadyAccepted: true, groupJobs: [] };
    }
    const variants = this.store.trainingVariants(settings, now);
    const groupId = payload.requestId || randomUUID(), day = dayText(dayStart(now));
    return this.store.transaction(() => {
      const jobs = [];
      for (let roundNumber = 1; roundNumber <= rounds; roundNumber++) {
        const key = `learn:${groupId}:${roundNumber}`;
        const job = { assetId: settings.assetId, job: key, day, id: `${settings.assetId}/${key}/${day}`, type: "learn", payload: settings,
          phase: "QUEUED", reason, groupId, roundNumber, roundCount: rounds, startedAt: now, updatedAt: now, error: null,
          variantIds: variants.map(v => v.variantId), learning: null, variantCursor: 0, elapsedMs: 0, executionStartedAt: null, runningSince: null, timerIncomplete: false };
        this.save(job, true); jobs.push(job);
      }
      return { ...jobs[0], groupJobs: jobs };
    });
  }
  learningControl(payload,now=this.store.now(),restart=false) {
    const {action,all,groupId}=payload;
    if(action==="cleanup"){
      assert(all===true&&!groupId&&!Object.hasOwn(payload,"ids"),"请选择清理全部冗余。");
      return this.store.deleteRedundant();
    }
    assert(["pause","resume","delete"].includes(action),"学习控制操作无效。");
    assert((all===true)!==!!groupId&&!Object.hasOwn(payload,"ids"),"请选择任务组或明确操作全部任务。");
    const targets=this.learningJobs().filter(j=>(all===true||j.groupId===groupId)&&(action==="pause"?["TRAIN","QUEUED"].includes(j.phase):action==="resume"?j.phase==="PAUSED":true));
    const result=this.store.transaction(()=>{
      const models=new Map();
      for(const job of targets) {
        const interval=job.payload.interval;
        if (commonScope(job.payload)) {
          if (action === "resume" && job.commonPlan) {
            try { this.store.common.check(job, now); }
            catch (error) {
              if (isDatabaseBusy(error)) throw error;
              this.failCommon(job, error.message, now); continue;
            }
          }
          if (action === "delete") this.store.common.clear(job.groupId);
        } else if(action==="resume") {
          const variants=this.store.trainingVariants(job.payload,now,false);
          assert(stableKey(job.variantIds)===stableKey(variants.map(v=>v.variantId)),"出生组合已更正，不能继续。",409);
          for(const [id,p]of Object.entries(job.learning||{})){
            const v=variants.find(v=>v.variantId===id),m=v&&this.store.currentModel(v,interval);
            assert(m&&m.generation===p.generation&&m.identity===this.store.modelIdentity(v,interval)&&m.status!=="INVALID","原模型已更正，不能继续。",409);
          }
        }
        for(const [id,p]of Object.entries(job.learning||{})) {
          const v=this.store.variants(job.assetId).find(v=>v.variantId===id),m=v&&this.store.currentModel(v,interval);
          if(!m||m.generation!==p.generation||m.interval!==interval||m.resultComplete||m.status==="INVALID"||p.completedCount===p.targets.length)continue;
          if(action!=="resume"){const updated={...m,status:action==="delete"?"STOPPED":"PAUSED",publicationRevision:(m.publicationRevision||0)+1};this.store.saveModel(updated);models.set(id+":"+interval,{variantId:id,interval,generation:m.generation,status:updated.status,resultComplete:false,...publication(updated,this.store.modelIdentity(v,interval))});}
        }
        if(action==="delete")this.store.db.prepare("DELETE FROM run_state WHERE assetId=? AND job=? AND day=?").run(job.assetId,job.job,job.day);
        else {if(action==="pause"){stopTimer(job,restart?job.updatedAt:now);job.resumePhase=job.phase;job.phase="PAUSED";}
          else{job.phase="QUEUED";delete job.resumePhase;}job.updatedAt=now;this.save(job);}
      }
      return {affectedIds:targets.map(j=>j.id),deletedCount:action==="delete"?targets.length:0,jobs:this.learningJobs().map(j=>jobSummary(j)),models:[...models.values()]};
    });
    if(action!=="resume")for(const slot of this.computeSlots)if(slot.request&&targets.some(j=>j.id===slot.request.jobId && j.payload.interval===slot.request.interval
      && (commonScope(slot.request) ? commonScope(j.payload) : j.learning?.[slot.request.variantId]?.generation===slot.request.generation)))this.retireSlot(slot);
    return result;
  }
  job(assetId, job, day) { return parse(this.store.db.prepare("SELECT data FROM run_state WHERE assetId=? AND job=? AND day=?").get(assetId, job, day)?.data); }
  save(job, enqueue = false) { this.store.saveJob(job, enqueue); }
  enqueueDownload({ asset, from, to }, now = this.store.now()) {
    const a = validateAsset(asset);
    assert(isAutoBtc(a.assetId) || downloadCategory(a), "该资产未接入行情下载。");
    return this.store.transaction(() => {
      const old = this.store.asset(a.assetId);
      assert(!old || assetIdentity(old) === assetIdentity(a), "所选资产与已保存行情身份冲突，请核对来源。", 409);
      if (!old) {
        this.store.importData({ asset: a, birthRecords: [], sessions: [], bars: [] }, now);
        if (isAutoBtc(a.assetId)) this.store.ensureBtcSessions(now, a.assetId);
      }
      return this.enqueue("update", { assetId: a.assetId, from, to }, now);
    });
  }
  deleteAsset({ assetId }) {
    return this.store.transaction(() => {
      assert(typeof assetId === "string" && assetId.trim(), "请选择已命名的资产。");
      const asset = this.store.asset(assetId);
      assert(asset?.dataAssetId && !asset.deleted, "请选择已命名的资产。", 404);
      const learning = this.learningJobs().some(job => ["TRAIN", "QUEUED", "PAUSED"].includes(job.phase)
        && (job.assetId === assetId || job.payload.sources?.some(source => source.assetId === assetId)));
      assert(!learning, "该资产正在学习任务中，请先删除相应学习任务再删除资产。", 409);
      assert(!this.pending().some(job => job.assetId === assetId), "该资产正在保存，请完成后再删除。", 409);
      this.store.db.prepare("UPDATE assets SET data=? WHERE assetId=?").run(json({ ...asset, deleted: true }), assetId);
      return { assetId };
    });
  }
  enqueue(type, payload, now = this.store.now(), reason = "manual") {
    assert(["assets", "update", "learn", "export"].includes(type), "人工行情导入已移除或任务类型无效。");
    if (type === "assets") payload = this.store.assetDetails(payload);
    if (type === "learn") {
      const { modelScope, ...dedicated } = payload;
      if (modelScopeOf(modelScope) === "common") return this.enqueueCommonLearning(payload, now, reason);
      assert(!Object.hasOwn(dedicated, "sources"), "专有学习不接收共用品种名单。");
      payload = dedicated;
    }
    const assetId = payload.assetId || payload.asset?.assetId;
    const asset = typeof assetId === "string" ? this.store.asset(assetId) : null, category = downloadCategory(asset);
    if (["update", "learn", "export"].includes(type)) assert(asset, "资产不存在。", 404);
    else {
      assert(asset || payload.asset?.dataAssetId, "请先下载行情，再建立资产标签。");
      this.store.validateImport({ ...payload, sessions: payload.sessions || [], bars: payload.bars || [] }, now);
    }
    if (type === "learn") return this.enqueueLearning(payload, now, reason);
    if (type === "update") assert(!asset.dataAssetId, "共享资产请在原来源下载行情。");
    if (type === "export") this.store.calendarOffset(assetId, payload.variantId);
    if (type === "export") assert(intervals.includes(payload.interval) && [payload.from, payload.to].every(t => Number.isSafeInteger(t) && t === dayStart(t))
      && payload.from < payload.to && payload.to <= finishedDayLimit(this.store.dataAsset(assetId), payload.interval, now), "请选择有效的CSV周期和已收盘日期范围。");
    const bounded = type === "update" && (payload.from != null || payload.to != null);
    if (type === "update" && category) {
      assert(payload.from != null && payload.to != null, "请使用顶部行情下载选择完整起止日期。");
      validateDownloadRange(category, payload, now);
    } else if (bounded) assert(isAutoBtc(assetId) && [payload.from, payload.to].every(t => Number.isSafeInteger(t) && t === dayStart(t))
      && payload.from >= historyBase(assetId) + DAY_MS && payload.from < payload.to && payload.to <= dayStart(now), "下载范围须符合所选来源的历史起点，且必须是已收盘的完整UTC日期。");
    const day = dayText(dayStart(now)), key = type === "update" ? bounded ? `update:${payload.from}:${payload.to}` : "update" : `${type}:${hash(stableKey(payload)).slice(0, 20)}`;
    let job = this.job(assetId, key, day);
    if (job && ["LOCAL", "FETCH", "BUILD", "APPLY", "TRAIN", "EXPORT"].includes(job.phase)) return job;
    const reset = type === "update" ? "LOCAL" : type === "export" ? "EXPORT" : "APPLY";
    job = { ...job, assetId, job: key, day, id: `${assetId}/${key}/${day}`, type, payload, phase: reset, reason,
      startedAt: now, updatedAt: now, error: null, cursor: null, slots: job?.slots || [], variantCursor: 0, savedFiles: [] };
    if (type === "update" && category) Object.assign(job, { baselineChecked: false, baselineDay: null, firstDataDay: null, lastDataDay: null,
      count: 0, pageToken: null, pageTokens: [], completedDataAt: null, downloadResult: null,
      asof: category === "us" ? localDay(now, asset.dayBoundary.timeZone) : null });
    if (type === "update" && (isAutoBtc(assetId) || category)) {
      const limits = this.store.db.prepare("SELECT data FROM run_state WHERE assetId=?").all(assetId).map(r => parse(r.data).notBefore || 0).filter(t => t > now);
      job.notBefore = limits.length ? Math.max(...limits) : null;
    }
    this.save(job, true); return job;
  }
  reconcile(now = this.store.now()) {
    const day = dayText(dayStart(now)), elapsed = now - dayStart(now);
    const slot = [0, 5, 10, 15].findIndex(m => elapsed >= m * 60000 && elapsed < (m + 1) * 60000);
    for (const assetId of [BTC_ID, PUBLIC_BTC_ID].filter(id => this.store.asset(id))) {
      this.store.ensureBtcSessions(now, assetId);
      let btc = this.job(assetId, "update", day);
      if (!btc) btc = this.enqueue("update", { assetId }, now, "clock");
      else if (btc.phase === "WAIT_PUBLICATION" && slot >= 0 && !btc.slots.includes(slot) && (!btc.notBefore || now >= btc.notBefore)) {
        btc.phase = "FETCH"; btc.slots.push(slot); btc.updatedAt = now; this.save(btc);
      }
    }
  }
  pending() {
    const today=dayText(dayStart(this.store.now()));
    const priority=j=>isAutoBtc(j.assetId)&&j.day===today&&["LOCAL","FETCH"].includes(j.phase)?0:j.phase==="APPLY"?1:2;
    return this.store.db.prepare("SELECT data FROM run_state INDEXED BY market_active_jobs WHERE "+ACTIVE_JOBS+" ORDER BY rowid").all().map(r=>parse(r.data)).filter(j=>j.type!=="learn").sort((a,b)=>priority(a)-priority(b)||a.startedAt-b.startedAt);
  }
  hasPending() {
    return !!this.pending().length||this.computeSlots.some(x=>x.failure||x.result&&!x.closing)||this.runnableLearning().length>0;
  }
  async runOne(now=this.store.now()) {
    try {
      for(const slot of this.computeSlots)if(slot.failure){
        this.failLearning(slot.request,slot.failure);slot.failure=null;slot.request=null;
        if(!slot.worker)slot.closing=false;
      }
      for(const slot of this.computeSlots)if(slot.result&&!slot.closing){
        const batch=slot.result;let result;
        try{result=commonScope(slot.request) ? this.store.common.commit(batch, slot.request, now) : this.store.commitComputedBatch(batch);}
        catch(error){
          if(isDatabaseBusy(error))throw error;
          this.failLearning(slot.request,error.message);this.retireSlot(slot);continue;
        }
        slot.worker.postMessage({type:"settled",id:slot.request.id,committed:!!result.progress});
        slot.result=null;slot.request=null;
      }
      this.dispatchLearning(now);
      if(this.pending().length)await this.performOne(now);
      this.databaseAvailable();return true;
    }catch(error){if(!isDatabaseBusy(error))throw error;this.waitForDatabase();return false;}
  }
  async fetchDownloadPage(job, asset, category, now) {
    const { from, to } = job.payload, baseline = !job.baselineChecked;
    const start = baseline ? from - DAY_MS : job.cursor ?? from;
    const end = baseline ? from : category === "us" ? to : Math.min(to, start + 365 * DAY_MS);
    const next = { ...job, updatedAt: now };
    let rows, token = null;
    if (category === "crypto") {
      rows = await fetchBitstampWindow(this.fetch, start, end - DAY_MS, now,
        { marketSymbol: asset.assetId.slice("bitstamp-".length), pair: `${asset.symbol}/${asset.quoteCurrency}` });
    } else if (category === "cn") {
      rows = await fetchEastmoneyWindow(this.fetch, asset, { from: start, to: end, now, baseline });
    } else if (baseline && from <= Date.UTC(1970, 0, 1)) {
      rows = [];
    } else {
      const result = await fetchAlpacaPage(this.fetch, asset, this.config, { from: start, to: end, now,
        asof: job.asof, token: job.pageToken, baseline });
      rows = result.rows;
      token = baseline && rows.length ? null : result.nextToken;
    }
    if (token) {
      assert(!job.pageTokens.includes(token), "Alpaca重复返回分页标识，下载未完成。", 502);
      next.pageTokens = [...job.pageTokens, token];
    }
    next.pageToken = token;
    const distinct = new Map();
    for (const row of rows) {
      const prior = distinct.get(row.startMs);
      assert(!prior || stableKey(prior) === stableKey(row), "来源返回同一日K的不同价格或成交量。", 502);
      distinct.set(row.startMs, row);
    }
    rows = [...distinct.values()].sort((a, b) => a.startMs - b.startMs);
    const dayOf = b => Date.parse(localDay(b.startMs, asset.dayBoundary.timeZone) + "T00:00:00Z");
    if (baseline) {
      assert(rows.length <= 1, "来源返回了多条前收基准。", 502);
      if (!token) {
        next.baselineChecked = true;
        next.baselineDay = rows.length ? dayOf(rows[0]) : null;
        next.cursor = from;
        next.pageTokens = [];
      }
    } else {
      if (category === "us" && job.lastDataDay != null) rows = rows.filter(row => {
        const date = dayOf(row);
        assert(date >= job.lastDataDay, "Alpaca跨页日K时间顺序错误。", 502);
        if (date > job.lastDataDay) return true;
        const old = this.store.bar(asset.assetId, row.startMs);
        assert(old && stableKey(Object.fromEntries(Object.keys(row).map(key => [key, old[key]]))) === stableKey(row),
          "Alpaca跨页重复日K的价格或成交量冲突。", 502);
        return false;
      });
      if (category === "crypto") {
        const first = job.baselineDay != null || job.firstDataDay != null ? start : rows[0]?.startMs;
        if (first != null) {
          const received = new Set(rows.map(b => b.startMs)), holes = [];
          for (let date = first; date < end && holes.length < 5; date += DAY_MS) if (!received.has(date)) holes.push(dayText(date));
          assert(!holes.length, `Bitstamp历史日K存在缺口：${holes.join("、")}。`, 502);
        }
      }
      if (rows.length) {
        next.firstDataDay ??= dayOf(rows[0]);
        next.lastDataDay = dayOf(rows.at(-1));
        next.count += rows.length;
      }
      if (!token && end < to) next.cursor = end;
      else if (!token) {
        const coverageFrom = next.baselineDay == null ? next.firstDataDay : next.baselineDay + DAY_MS;
        if (coverageFrom != null) {
          next.downloadVersion = 1;
          next.completedCoverage = { from: Math.min(job.completedCoverage?.from ?? coverageFrom, coverageFrom), to, completedAt: now };
        }
        next.downloadResult = next.count === 0 ? "empty" : coverageFrom > from ? "leading" : "complete";
        Object.assign(next, { phase: "DONE", cursor: null, pageTokens: [], completedDataAt: now });
      }
    }
    this.store.importData({ asset, birthRecords: [], sessions: rows, bars: rows }, now, next);
    if (next.phase === "DONE") {
      let files, exportError = null;
      try { files = this.saveCsv(job.assetId); }
      catch { exportError = "日K已入库，CSV未保存成功，可用“保存CSV到项目”重试。"; }
      const committed = this.store.savedJob(job.id);
      this.save({ ...committed, savedFiles: files || [], error: exportError });
    }
    return true;
  }
  async performOne(now) {
    let job = this.pending()[0]; if (!job) return false;
    try {
      assert(job.type !== "import", "人工行情导入已移除。");
      if (job.phase === "EXPORT") { job.savedFiles = this.saveCsv(job.assetId, job.payload); job.phase = "DONE";
      } else if (job.phase === "APPLY") {
        assert(job.type === "assets", "人工行情导入已移除。");
        assetDetailsOnly(job.payload);
        this.store.importData({ ...job.payload, bars: job.payload.bars || [], sessions: job.payload.sessions || [] }, now);
        job.savedFiles = this.saveCsv(job.assetId); job.phase = "DONE"; job.payload = { assetId: job.assetId };
      } else if (job.phase === "LOCAL") {
        job.phase = isAutoBtc(job.assetId) || downloadCategory(this.store.asset(job.assetId)) ? "FETCH" : "DONE";
      } else if (job.phase === "BUILD") {
        // 旧版遗留的自动训练作业只保存行情并结束，绝不恢复梯度更新。
        job.savedFiles = this.saveCsv(job.assetId); job.phase = "DONE";
      } else if (job.phase === "FETCH") {
        const asset = this.store.asset(job.assetId), category = downloadCategory(asset);
        if (job.notBefore && now < job.notBefore) { job.phase = "FAILED"; job.error = "数据源仍在限流等待期。"; }
        else if (category) return await this.fetchDownloadPage(job, asset, category, now);
        else {
          const bounded = job.payload.from != null;
          const base = historyBase(job.assetId), first = bounded ? job.payload.from - DAY_MS : base;
          const last = bounded ? job.payload.to - DAY_MS : dayStart(now) - DAY_MS, bars = new Set(this.store.bars(job.assetId).map(b => b.startMs));
          let missing = first;
          while (missing <= last && bars.has(missing)) missing += DAY_MS;
          const start = job.cursor ?? (bounded ? first : Math.min(missing, last - DAY_MS));
          const end = Math.min(last, start + 364 * DAY_MS);
          if (end < base) { job.phase = "WAIT_DATA"; }
          else {
            const rows = job.assetId === PUBLIC_BTC_ID ? await fetchBitstampWindow(this.fetch, Math.max(start, base), end, now)
              : await fetchCmcWindow(this.fetch, this.config.cmcApiKey, Math.max(start, base), end, now);
            this.store.importData({ asset: this.store.asset(job.assetId), birthRecords: [], bars: rows, sessions: [] }, now);
            job.savedFiles = this.saveCsv(job.assetId);
            const dates = new Set(rows.map(b => b.startMs));
            const holes = [];
            for (let t = Math.max(start, base); t <= end; t += DAY_MS) if (!dates.has(t) && !bars.has(t)) holes.push(t);
            if (holes.length) {
              job.phase = holes.length === 1 && holes[0] === last ? "WAIT_PUBLICATION" : "FAILED";
              job.error = job.phase === "WAIT_PUBLICATION" ? "昨日日K尚未发布。" : `历史日K存在缺口：${holes.slice(0, 5).map(dayText).join("、")}。`;
            } else if (end < last) { job.cursor = end + DAY_MS; }
            else { job.phase = "DONE"; job.completedDataAt = now; job.cursor = null; }
            const slot = [0, 5, 10, 15].findIndex(m => now - dayStart(now) >= m * 60000 && now - dayStart(now) < (m + 1) * 60000);
            if (slot >= 0 && !job.slots.includes(slot)) job.slots.push(slot);
          }
        }
      }
    } catch (error) {
      if (isDatabaseBusy(error)) throw error;
      job = this.store.savedJob(job.id) || job;
      delete job.recoveryPending;
      job.phase = error.missingDataConfig || job.assetId === BTC_ID && error.status === 401 && !this.config.cmcApiKey ? "WAIT_CONFIG" : "FAILED";
      job.error = hideCredentials(error.message, this.config);
      if (error.notBefore) job.notBefore = error.notBefore;
    }
    if (job.type === "learn" && ["DONE", "FAILED"].includes(job.phase)) stopTimer(job, this.store.now());
    job.updatedAt = this.store.now(); this.save(job);
    return true;
  }
}

function rangeParams(url) {
  const value = name => {
    if (!url.searchParams.has(name)) return null;
    const raw = url.searchParams.get(name);
    assert(/^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number.isFinite(new Date(Number(raw)).getTime()), "日期范围须为有效UTC毫秒整数。");
    return Number(raw);
  };
  const from = value("from"), to = value("to");
  assert(from == null || to == null || from < to, "日期范围起点须小于终点。");
  return { from, to };
}
const jobSummary = (j, submissionOrder = 0) => ({ id: j.id, assetId: j.assetId, phase: j.phase, error: j.error, updatedAt: j.updatedAt, submissionOrder,
  completedDataAt: j.completedDataAt || null, notBefore: j.notBefore || null, slots: j.slots, variantCursor: j.variantCursor || 0,
  type: j.type, startedAt: j.startedAt, from: j.payload?.from ?? null, to: j.payload?.to ?? null, savedFiles: j.savedFiles || [],
  interval: j.type === "learn" ? j.payload.interval || "1d" : null, variantId: j.type === "learn" ? j.payload.variantId : null,
  groupId: j.groupId ?? null, roundNumber: j.roundNumber ?? 1, roundCount: j.roundCount ?? 1, resumePhase: j.resumePhase ?? null,
  executionStartedAt: j.executionStartedAt ?? null, elapsedMs: j.elapsedMs || 0, runningSince: j.runningSince ?? null, timerIncomplete: Boolean(j.timerIncomplete), migrationNote:j.migrationNote||null,
  ...(j.count == null ? {} : { count: j.count, firstDataDay: j.firstDataDay, lastDataDay: j.lastDataDay, baselineDay: j.baselineDay, downloadResult: j.downloadResult }),
  learning: j.learning ? Object.fromEntries(Object.entries(j.learning).map(([id, { targets, ...plan }]) => [id, { ...plan, totalCount: targets.length }])) : null,
  ...(commonScope(j.payload) ? { modelScope: "common", sources: j.payload.sources,
    prepared: j.commonPlan?.prepared ?? 0, total: j.commonPlan?.total ?? 0, completedRounds: j.commonPlan?.completedRounds ?? 0,
    learningStage: j.commonPlan && j.commonPlan.prepared === j.commonPlan.total ? "fit" : "prepare" } : {}) });

/** 处理器可直接传伪request/response验收，不需要真实监听端口。 */
function directionForDate(store, assetId, variantId, key, context) {
  const [interval, day] = key.split(":");
  const version = context.modelScope === "common" ? { ...context.summary, modelScope: "common", interval, assetId, variantId }
    : { generation: context.model?.generation ?? null, step: context.model?.step ?? null, trainingMode: context.model?.trainingMode ?? null,
    status: context.model?.status ?? null, resultComplete: context.model?.resultComplete ?? null, ...publication(context.model, context.identity) };
  try {
    const data = store.forecastDate(assetId, variantId, interval, day, { calendar: false, panels: false, context });
    return { key, ...version, kind: data.forecast.kind, direction: data.forecast.result?.direction ?? null,
      predictionClass: data.forecast.result?.predictionClass ?? null, magnitudeStatus: data.forecast.result?.magnitudeStatus ?? "UNTRAINED", magnitudeProbability: data.forecast.result?.magnitudeProbability ?? null,
      p: data.forecast.result?.p ?? null, z: data.forecast.result?.z ?? null, reason: data.forecast.reason };
  } catch (error) { return { key, ...version, kind: "ERROR", direction: null, p: null, z: null, reason: error.status ? error.message : "此日期预测计算失败。" }; }
}

function forecastInWorker(store, res, args) {
  return new Promise((resolve, reject) => {
    let worker = idleForecastReaders.get(store); idleForecastReaders.delete(store);
    if (!worker) {
      worker = new Worker(new URL(import.meta.url), { workerData: { role: "forecast", dbPath: store.path, identity: store.identity } });
      const discard = () => { if (idleForecastReaders.get(store) === worker) idleForecastReaders.delete(store); };
      worker.on("error", discard); worker.on("exit", discard);
    }
    worker.ref();
    const cleanup = () => { res.off("close", cancel); worker.off("message", finish); worker.off("error", failed); worker.off("exit", exited); };
    const cancel = () => { cleanup(); worker.terminate(); resolve(null); };
    const finish = value => {
      cleanup();
      const old = idleForecastReaders.get(store); if (old && old !== worker) old.terminate();
      idleForecastReaders.set(store, worker); worker.unref(); resolve(value);
    };
    const failed = error => { cleanup(); worker.terminate(); reject(error); };
    const exited = () => { cleanup(); if (!res.destroyed) reject(new Error("排盘预测未完成。")); else resolve(null); };
    res.once("close", cancel); worker.once("message", finish); worker.once("error", failed); worker.once("exit", exited);
    worker.postMessage({ args, now: store.now() });
  });
}

async function resolveDownloadAsset(store, fetchImpl, body, config, now) {
  const { category, instrumentId } = body;
  assert(validDownloadCategory(category) && typeof instrumentId === "string" && instrumentId.length <= 106, "请选择资产类别及一条检索结果。");
  const isExisting = instrumentId.startsWith("asset:"), existing = isExisting ? store.asset(instrumentId.slice(6)) : null;
  if (isExisting) {
    assert(existing, "资产不存在。", 404);
    if (category === "crypto" && isAutoBtc(existing.assetId)) return existing;
    assert(downloadCategory(existing) === category, "该资产未接入所选类别的行情下载。");
  }
  validateDownloadRange(category, body, now);
  const sourceId = existing ? existing.assetId.slice(existing.assetId.indexOf("-") + 1) : instrumentId;
  const item = await resolveInstrument(fetchImpl, category, sourceId, config, now);
  if (existing) assert(item.assetId === existing.assetId, "来源返回的资产身份已改变。", 409);
  return item.assetId === PUBLIC_BTC_ID ? BITSTAMP_ASSET : sourceAsset(category, item);
}

export function createHandler({ store, enqueue, enqueueDownload, learningControl, deleteAsset, root = ROOT, stateDir = join(root, "runtime", "state"),
  origin = "http://127.0.0.1:8788", getDatabaseWait = () => null, fetchImpl = fetch }) {
  return async (req, res) => {
    const readInWorker = (role, args, options) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { role, dbPath: store.path, identity: store.identity, now: store.now(), args, options } });
      const cancel = () => { worker.terminate(); resolve(null); };
      res.once("close", cancel);
      worker.once("message", resolve); worker.once("error", reject);
      worker.once("exit", code => { res.off("close", cancel); if (code && !res.destroyed) reject(new Error(role === "accuracy" ? "准确率核对未完成。" : "排盘预测未完成。")); else resolve(null); });
    });
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0" });
      res.end(json(status >= 400 ? { ok: false, data: null, error: data } : { ok: true, data, error: null }));
    };
    try {
      assert(req.headers.host === new URL(origin).host, "请求地址不是本地服务。", 403);
      const url = new URL(req.url, origin), route = url.pathname;
      if (route.startsWith("/api/market/")) {
        if (req.method === "GET") {
          if (route === "/api/market/status") return send(200, { ...store.readView(() => {
            const catalog = store.assetList();
            return { projectRoot: root, assets: catalog.filter(asset => asset.dataAssetId),
            dataSources: catalog.filter(asset => !asset.dataAssetId),
            serviceVersion: SERVICE_VERSION, featureVersion: SHARED_FEATURE_VERSION, modelAlgorithm: MODEL_ALGORITHM, learningVersion: 6, resultVersion: 8,
            commonFeatureVersion: COMMON_FEATURE_VERSION, commonModels: store.common.summaries(), runtime: { ...store.runtime, nodePath: process.execPath }, historyStart: FIRST_BTC + DAY_MS,
            preferredAssetId: catalog.find(asset => asset.dataAssetId)?.assetId || null,
            jobs: store.db.prepare("SELECT rowid,data FROM run_state ORDER BY rowid DESC").all().map(r => ({ job: parse(r.data), order: r.rowid })).sort((a, b) => b.job.updatedAt - a.job.updatedAt).map(r => jobSummary(r.job, r.order)) };
          }),
            databaseWait: getDatabaseWait(), alpacaConfigured: alpacaConfigured(loadConfig(stateDir)) });
          if (route === "/api/market/asset-search") return send(200, await searchInstruments(fetchImpl,
            url.searchParams.get("category"), url.searchParams.get("q"), loadConfig(stateDir), store.now()));
          if (route === "/api/market/assets") return send(200, store.assetList().filter(asset => asset.dataAssetId));
          if (route === "/api/market/bars") {
            const id = url.searchParams.get("assetId");
            const interval = url.searchParams.get("interval") || "1d", format = url.searchParams.get("format") || "json";
            const { asset, bars } = store.readView(() => {
              const asset = store.asset(id); assert(asset, "资产不存在。", 404);
              const { from, to } = rangeParams(url);
              assert(intervals.includes(interval) && ["json", "csv"].includes(format), "K线周期或下载格式无效。");
              const offset = store.calendarOffset(id, url.searchParams.get("variantId"));
              const sessions = store.sessions(id), days = new Map(sessions.map(s => [s.startMs, s.day]));
              let rows = store.bars(id);
              if (interval !== "1d") rows = store.aggregateBars(id, rows, sessions, offset, null, interval);
              else rows = rows.map(b => ({ ...b, calendar: "BAZI_DAY_APPROX", calendarDay: days.get(b.startMs), offsetMinutes: offset,
                referenceMs: Date.parse(days.get(b.startMs) + "T00:00:00Z") - offset * 60000 }));
              rows = rows.filter(b => (from == null || (interval !== "1d" ? b.endMs > from : Date.parse(b.calendarDay + "T00:00:00Z") >= from))
                && (to == null || (interval !== "1d" ? b.startMs : Date.parse(b.calendarDay + "T00:00:00Z")) < to));
              return { asset, bars: from == null && to == null ? rows.slice(-30) : rows };
            });
            if (format === "csv") {
              assert(bars.length, "所选时间范围没有已下载行情，请先获取行情。");
              res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${id}-${interval}.csv"`, "Cache-Control": "no-store" });
              return res.end(barsCsv(bars, asset, interval));
            }
            return send(200, bars);
          }
          if (route === "/api/market/accuracy") {
            const options = { modelScope: queryModelScope(url) };
            const { from, to } = rangeParams(url);
            const args = [url.searchParams.get("assetId"), url.searchParams.get("variantId"), url.searchParams.get("interval"), from, to,
              url.searchParams.get("sourceAssetId"), url.searchParams.get("sourceVariantId"), url.searchParams.get("sourceInterval")];
            if (store.path === ":memory:") {
              const result = await store.accuracy(...args, () => res.destroyed, options);
              if (result && !res.destroyed) send(200, result);
            } else {
              const value = await readInWorker("accuracy", args, options);
              if (value && !res.destroyed) send(value.error ? value.status : 200, value.error || value);
            }
            return;
          }
          if (route === "/api/market/forecast") {
            const args = [url.searchParams.get("assetId"), url.searchParams.get("variantId"), url.searchParams.get("interval"), url.searchParams.get("day"),
              { modelScope: queryModelScope(url) }];
            if (store.path === ":memory:") return send(200, store.forecastDate(...args));
            const value = await forecastInWorker(store, res, args);
            if (value && !res.destroyed) send(value.error ? value.status : 200, value.error || value);
            return;
          }
          if (route === "/api/market/directions") {
            const modelScope = queryModelScope(url);
            const assetId = url.searchParams.get("assetId"), variantId = url.searchParams.get("variantId"), day = url.searchParams.get("day");
            const variant = store.variants(assetId).find(v => v.variantId === variantId);
            assert(variant?.ready, "出生资料无效。");
            assert(/^\d{4}-\d{2}-\d{2}$/.test(day || "") && Number.isSafeInteger(Date.parse(day + "T00:00:00Z")) && dayText(Date.parse(day + "T00:00:00Z")) === day && day >= "1600-01-01" && day < "2312-01-01", "查看日期无效。");
            const interval=url.searchParams.get("interval");assert(intervals.includes(interval),"箭头周期无效。");
            const calendar = forecastCalendar(variant, day,interval), items = calendar.sections.flatMap(s => s.items).filter(i => i.forecastKey?.startsWith(interval+":"));
            res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
            res.flushHeaders?.();
            if (store.path !== ":memory:") {
              await new Promise((resolve, reject) => {
                const worker = new Worker(new URL(import.meta.url), { workerData: { role: "directions", dbPath: store.path, identity: store.identity, now: store.now(), assetId, variantId, interval, modelScope, keys: items.map(i => i.forecastKey) } });
                const cancel = () => { worker.terminate(); resolve(); };
                res.once("close", cancel);
                worker.on("message", item => { if (!res.destroyed) res.write(json(item) + "\n"); });
                worker.once("error", reject);
                worker.once("exit", code => { res.off("close", cancel); if (code && !res.destroyed) reject(new Error("按钮方向计算未完成。")); else resolve(); });
              });
            } else {
              const context = store.projectionContext(variant,interval,modelScope);
              for (const item of items) {
                await new Promise(resolve => setImmediate(resolve));
                if (res.destroyed) break;
                res.write(json(directionForDate(store, assetId, variantId, item.forecastKey, context)) + "\n");
              }
            }
            return res.end();
          }
          if (route === "/api/market/verification") {
            const start = url.searchParams.get("startMs");
            assert(start !== null && /^-?\d+$/.test(start) && Number.isSafeInteger(Number(start)), "K线起点无效。");
            return send(200, store.verification(url.searchParams.get("assetId"), url.searchParams.get("variantId"),
              url.searchParams.get("interval"), Number(start)));
          }
          if (route === "/api/market/results") {
            const opts = { ...rangeParams(url), interval: url.searchParams.get("interval"), allRows: true };
            const result = store.results(url.searchParams.get("variantId"), opts);
            return send(200, result);
          }
          return send(404, "接口不存在。");
        }
        assert(req.method === "POST", "请求方法不支持。", 405);
        assert(req.headers.origin === origin && /^application\/json\b/i.test(req.headers["content-type"] || ""), "只接受本地同源JSON提交。", 403);
        const routes = { "/api/market/learning-control": "learning-control", "/api/market/assets": "assets", "/api/market/assets/delete": "delete-asset", "/api/market/update": "update",
          "/api/market/learn": "learn", "/api/market/export": "export", "/api/market/download": "download", "/api/market/data-config": "data-config" };
        assert(routes[route], "接口不存在。", 404);
        let body;
        try { req.setEncoding("utf8"); let raw = ""; for await (const chunk of req) raw += chunk; body = JSON.parse(raw); }
        catch { return send(400, "JSON格式错误。"); }
        assert(body && typeof body === "object" && !Array.isArray(body), "JSON提交内容必须是对象。");
        if (routes[route] === "delete-asset") {
          assert(typeof deleteAsset === "function", "资产删除入口尚未加载。", 503);
          return send(200, await deleteAsset(body));
        }
        if (routes[route] === "data-config") return send(200, saveDataConfig(stateDir, body));
        if (routes[route] === "download") {
          assert(typeof enqueueDownload === "function", "行情下载尚未加载。", 503);
          const a = await resolveDownloadAsset(store, fetchImpl, body, loadConfig(stateDir), store.now());
          return send(202, jobSummary(await enqueueDownload({ asset: a, from: body.from, to: body.to })));
        }
        if (routes[route] === "learning-control") {
          assert(typeof learningControl === "function", "学习控制尚未加载。", 503);
          return send(200, await learningControl(body));
        }
        if (routes[route] === "learn" && modelScopeOf(body.modelScope) === "common") store.common.settings(body);
        else if (["update", "learn", "export"].includes(routes[route])) {
          assert(store.asset(body?.assetId), "资产不存在。", 404);
          if (routes[route] === "learn") {
            assert(!Object.hasOwn(body, "sources"), "专有学习不接收共用品种名单。");
            store.trainingVariants(body, store.now(), false);
          }
        } else { body = store.assetDetails(body); store.validateImport({ ...body, bars: body.bars || [], sessions: body.sessions || [] }); }
        if (routes[route] === "export") store.calendarOffset(body.assetId, body.variantId);
        const job = await enqueue(routes[route], body);
        if (job.alreadyAccepted) return send(202, { id: job.id, jobs: [], alreadyAccepted: true });
        return send(202, { ...jobSummary(job), ...(job.groupJobs ? { jobs: job.groupJobs.map(jobSummary) } : {}) });
      }
      assert(req.method === "GET", "请求方法不支持。", 405);
      const path = decodeURIComponent(route);
      const allowed = path === "/" || path === "/index.html" || path === "/market.html" || /^\/src\/[A-Za-z0-9-]+\.(js|css)$/.test(path)
        || path === "/assets/lightweight-charts.standalone.production.js" || path === "/assets/solar-terms.js" || path === "/data/public-cases.sample.json";
      assert(allowed, "文件不可访问。", 404);
      const file = resolve(root, path === "/" ? "index.html" : path.slice(1));
      assert(existsSync(file) && realpathSync(file).startsWith(realpathSync(root) + sep), "文件不存在。", 404);
      const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
      res.writeHead(200, { "Content-Type": `${types[extname(file)]}; charset=utf-8`, "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", Pragma: "no-cache", Expires: "0" });
      res.end(readFileSync(file));
    } catch (error) {
      if (res.headersSent) return res.end();
      send(error.status || 500, error.status ? hideCredentials(error.message, loadConfig(stateDir)) : "本地服务处理失败。");
    }
  };
}

/** 手动打开时启动本项目服务，不向 macOS 注册常驻任务。 */
export async function manageService({ root = ROOT, nodePath = process.execPath, stateDir = STATE_DIR,
  exec = execFileSync, start = spawn, fetchImpl = fetch, pause = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  // 先检查本机 SQLite 与库版本；不满足运行条件时不写入项目。
  const migrationPending = String(exec(nodePath, ["-e", "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(':memory:');const v=d.prepare('select sqlite_version() version').get().version.split('.').map(Number);d.close();const min=[3,51,3];for(let i=0;i<3;i++){if(v[i]>min[i])break;if(v[i]<min[i])process.exit(1)}if(require('node:fs').existsSync(process.argv[1])){const f=new DatabaseSync(process.argv[1],{readOnly:true});try{console.log(f.prepare('pragma user_version').get().user_version)}finally{f.close()}}", join(stateDir, "market.sqlite")], { stdio: "pipe" })).trim().match(/^(0|2|3|4)$/) !== null;
  const runtimePath = join(stateDir, "runtime.json");
  async function running() {
    try {
      const runtime = parse(readFileSync(runtimePath, "utf8"));
      if (runtime.projectRoot === root && /^http:\/\/127\.0\.0\.1:\d+$/.test(runtime.origin)) {
        const r = await fetchImpl(runtime.origin + "/api/market/status", { signal: AbortSignal.timeout(2000) });
        const data = r.ok && (await r.json()).data;
        if (data?.projectRoot === root && data.serviceVersion === SERVICE_VERSION && data.runtime?.nodePath === nodePath) return runtime.origin;
        if (data?.projectRoot === root) return false;
      }
    } catch { /* 旧运行记录不代表服务还在线。 */ }
    return null;
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = join(stateDir, "launch.lock");
  try { mkdirSync(lock); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert(Date.now() - statSync(lock).mtimeMs > 600000, "项目正在打开，请稍候。", 409);
    rmSync(lock, { force: true, recursive: true }); mkdirSync(lock);
  }
  let child;
  try {
    const active = await running();
    assert(active !== false, "项目还有旧版服务，请先退出再重新打开。", 409);
    if (active) return active;
    const config = join(stateDir, "config.json");
    if (!existsSync(config)) writeFileSync(config, json({ cmcApiKey: "" }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(config, 0o600);
    const log = openSync(join(stateDir, "service.log"), "a", 0o600);
    try {
      child = start(nodePath, [join(root, "scripts/market-server.mjs"), "--serve"], { cwd: root, detached: true, stdio: ["ignore", log, log] });
    } finally { closeSync(log); }
    let failed = false;
    child.once("error", () => { failed = true; });
    child.once("exit", () => { failed = true; });
    for (let attempt = 0; !failed && attempt < (migrationPending ? 3000 : 150); attempt++) {
      const ready = await running();
      if (ready) { child.unref(); return ready; }
      await pause(100);
    }
    fail("本地页面未能启动，请查看该项目服务日志。", 503);
  } catch (error) {
    child?.kill("SIGTERM");
    throw error;
  } finally { rmSync(lock, { force: true, recursive: true }); }
}

/** 唯一真实运行入口；测试import不会注册服务、监听端口或读用户密钥。 */
async function serve() {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const dbPath = join(STATE_DIR, "market.sqlite");
  const worker = new Worker(new URL(import.meta.url), { workerData: { stateDir: STATE_DIR, dbPath } });
  const waits = new Map(); let sequence = 0, databaseWait = null;
  const request = (type, data = {}) => new Promise((resolve, reject) => { const id = ++sequence; waits.set(id, { resolve, reject }); worker.postMessage({ id, type, requestedAt: Date.now(), ...data }); });
  await new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.on("message", msg => {
      if (Object.hasOwn(msg, "databaseWait")) databaseWait = msg.databaseWait;
      else if (msg.ready) resolve();
      else if (waits.has(msg.id)) { const p = waits.get(msg.id); waits.delete(msg.id); msg.error ? p.reject(Object.assign(new Error(msg.error), { status: msg.status })) : p.resolve(msg.result); }
    });
  });
  const store = new MarketStore(dbPath, { readOnly: true });
  worker.on("error", () => { process.stderr.write("本地计算进程异常，服务已停止。请重新打开项目。\n"); process.exit(1); });
  let port = 8788, origin;
  let shutdown, interval, midnight, stopping = false;
  const pages = new Set();
  const server = createServer((req, res) => {
    if (req.url === "/api/project/open-page") {
      if (req.method !== "GET" || req.headers.host !== new URL(origin).host
        || req.headers["sec-fetch-site"] !== "same-origin" || req.headers.accept !== "text/event-stream") {
        res.writeHead(403).end();
        return;
      }
      if (stopping) { res.writeHead(503).end(); return; }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write(": open\n\n");
      clearTimeout(shutdown);
      pages.add(res);
      if (pages.size === 1) {
        tick(); interval = setInterval(tick, 60000); schedule();
      }
      res.once("close", () => {
        pages.delete(res);
        if (pages.size === 0 && !stopping) {
          clearInterval(interval); clearTimeout(midnight);
          shutdown = setTimeout(stop, 3000); // 刷新或项目内切页时允许新连接接上。
        }
      });
      return;
    }
    return createHandler({ store, root: ROOT, origin, getDatabaseWait: () => databaseWait,
      enqueue: (type, payload) => request("enqueue", { kind: type, payload }), enqueueDownload: payload => request("download", { payload }),
      learningControl: payload => request("learning-control", { payload }), deleteAsset: payload => request("delete-asset", { payload }) })(req, res);
  });
  for (;;) {
    try {
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); }); }); break;
    } catch (error) { if (error.code !== "EADDRINUSE") throw error; port++; }
  }
  origin = `http://127.0.0.1:${port}`;
  writeFileSync(join(STATE_DIR, "runtime.json"), json({ origin, projectRoot: ROOT, pid: process.pid }), { mode: 0o600 });
  const tick = () => { if (pages.size && !stopping) request("tick").catch(() => {}); };
  const schedule = () => { midnight = setTimeout(() => { tick(); schedule(); }, dayStart(Date.now()) + DAY_MS - Date.now()); };
  const stop = async () => {
    if (stopping) return;
    stopping = true; clearTimeout(shutdown); clearInterval(interval); clearTimeout(midnight);
    server.close(); server.closeAllConnections();
    // 手动启动器给服务分配独立进程组，关页时也停止其中的训练子进程。
    try { process.kill(-process.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    await worker.terminate(); store.close(); process.exit(0);
  };
  shutdown = setTimeout(stop, 20000); // 启动后没有打开任何页面，不继续驻留。
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
if (!isMainThread && workerData?.role === "forecast") {
  let now;
  const store = new MarketStore(workerData.dbPath, { readOnly: true, identity: workerData.identity, now: () => now });
  parentPort.on("message", message => {
    now = message.now;
    try { parentPort.postMessage(store.forecastDate(...message.args)); }
    catch (error) { parentPort.postMessage({ error: error.status ? error.message : "排盘预测失败。", status: error.status || 500 }); }
  });
} else if (!isMainThread && workerData?.role === "accuracy") {
  const store = new MarketStore(workerData.dbPath, { readOnly: true, identity: workerData.identity, now: () => workerData.now });
  try { parentPort.postMessage(await store.accuracy(...workerData.args, undefined, workerData.options)); }
  catch (error) { parentPort.postMessage({ error: error.status ? error.message : "准确率核对失败。", status: error.status || 500 }); }
  finally { store.close(); }
} else if (!isMainThread && workerData?.role === "directions") {
  const store = new MarketStore(workerData.dbPath, { readOnly: true, identity: workerData.identity, now: () => workerData.now });
  try {
    const variant = store.variants(workerData.assetId).find(v => v.variantId === workerData.variantId), context = store.projectionContext(variant,workerData.interval,workerData.modelScope);
    for (const key of workerData.keys) parentPort.postMessage(directionForDate(store, workerData.assetId, workerData.variantId, key, context));
  }
  finally { store.close(); }
} else if (!isMainThread && workerData?.role === "learning-compute") {
  let now=Date.now(),closing=false,pending=null;
  const store=new MarketStore(workerData.dbPath,{readOnly:true,identity:workerData.identity,now:()=>now});
  process.once("exit",()=>{if(!closing){closing=true;store.close();}});
  parentPort.on("message",async message=>{
    if(message.type==="close"){closing=true;store.close();parentPort.close();return;}
    if(message.type==="settled"){if(pending?.id===message.id&&message.committed)store.acceptComputedCache(pending.variantId,pending.jobId,pending.cache);pending=null;return;}
    if(message.type!=="compute"||closing)return;
    now=message.now;
    try{
      if (commonScope(message)) {
        const result = await store.common.compute(message.jobId, now, () => closing);
        if (!closing) parentPort.postMessage({ id: message.id, data: pack(result) });
        return;
      }
      const v=parse(store.db.prepare("SELECT data FROM birth_variants WHERE variantId=?").get(message.variantId)?.data);
      const result=await store.computeManualBatch(v,now,message.interval,message.jobId),{cache,...data}=result;
      if(closing)return;
      pending={id:message.id,variantId:message.variantId,jobId:message.jobId,cache};
      parentPort.postMessage({id:message.id,data:pack(data)});
    }catch(error){if(!closing)parentPort.postMessage({id:message.id,error:error.message});}
  });
} else if (!isMainThread && workerData?.dbPath) {
  const previousRuntime=join(workerData.stateDir,"runtime.json");
  const migrationV4=existsSync(previousRuntime)?parse(readFileSync(previousRuntime,"utf8"))?.migrationV4:null;
  const store = new MarketStore(workerData.dbPath,{migrationV4});
  const engine = new MarketEngine(store, { config: loadConfig(workerData.stateDir), dataDir: workerData.dataDir ?? join(ROOT, "data/market"), onDatabaseWait: value => parentPort.postMessage({ databaseWait: value }) }); let busy = false, retryTimer = null;
  engine.pauseTrainingOnStart();
  for (const asset of store.assetList()) {
    for (const v of store.variants(asset.assetId)) {
      for(const interval of intervals){const m = store.currentModel(v,interval);
      if (m && !m.manual && m.status !== "INVALID") store.transaction(() => store.saveModel({ ...m, status: "INVALID" }));}
    }
    engine.saveCsv(asset.assetId);
  }
  const pump = async () => {
    if (busy) return;
    clearTimeout(retryTimer); retryTimer = null; busy = true;
    try { engine.config = loadConfig(workerData.stateDir); await engine.runOne(); }
    finally {
      busy = false;
      try { if (engine.retryAt) retryTimer = setTimeout(pump, Math.max(0, engine.retryAt - performance.now()));
        else if (engine.hasPending()) setImmediate(pump);
      } catch (error) { if (!isDatabaseBusy(error)) throw error; engine.waitForDatabase(); retryTimer = setTimeout(pump, 250); }
    }
  };
  engine.onWake=()=>setImmediate(pump);
  let commands = Promise.resolve();
  parentPort.on("message", msg => {
    const requestedAt = msg.requestedAt ?? store.now();
    commands = commands.then(async () => {
      for (;;) {
        try {
          let result = null;
          if (msg.type === "enqueue") result = engine.enqueue(msg.kind, msg.payload, requestedAt);
          else if (msg.type === "download") result = engine.enqueueDownload(msg.payload, requestedAt);
          else if (msg.type === "learning-control") result = engine.learningControl(msg.payload);
          else if (msg.type === "delete-asset") result = engine.deleteAsset(msg.payload);
          else if (msg.type === "tick") engine.reconcile(requestedAt);
          engine.databaseAvailable(); parentPort.postMessage({ id: msg.id, result }); setImmediate(pump); return;
        } catch (error) {
          if (!isDatabaseBusy(error)) { parentPort.postMessage({ id: msg.id, error: error.status ? hideCredentials(error.message, engine.config) : "后台任务提交失败。", status: error.status || 500 }); return; }
          engine.waitForDatabase(); await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    });
  });
  parentPort.postMessage({ ready: true });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  try {
    if (action === "--serve") await serve();
    else if (action === "--ensure-service") process.stdout.write((await manageService()) + "\n");
    else fail("请选择--serve 或 --ensure-service。\n");
  } catch (error) { process.stderr.write((error.status ? error.message : "本地页面启动失败，请核对 Node 及项目日志。") + "\n"); process.exitCode = 1; }
}
