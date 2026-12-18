import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getTenGod } from "../src/calendar.js";
import { HIDDEN_STEMS, STEM_ELEMENTS, GENERATES, CONTROLS } from "../src/constants.js";
import { DAY_MS, stableKey, newModel } from "../src/market-model.js";
import { MODEL_ALGORITHM, LEARNING_BATCH_SIZE } from "../src/lightgbm-model.js";
import { downloadCategory } from "../src/market-data.js";

export const COMMON_FEATURE_VERSION = "market-common-v1";
export const COMMON_ASSET = "@common";
export const COMMON_UNCOVERED = "共用模型未覆盖：本期无有效学习作用";
export const commonScope = value => value?.modelScope === "common";
export const commonName = interval => ({ "1d": "共用日模型", "1M": "共用八字月模型", "1Y": "共用八字年模型" })[interval];

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const commonSource = digest(readFileSync(new URL(import.meta.url)));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const semanticSet = values => [...new Map(values.map(value => [stableKey(value), value]))]
  .sort(([a], [b]) => compare(a, b)).map(([, value]) => value);
const relativeElement = (element, master) => !element ? null
  : element === master ? "同我" : GENERATES[element] === master ? "生我" : GENERATES[master] === element ? "我生"
    : CONTROLS[element] === master ? "克我" : "我克";
const positions = { luck: "大运", year: "年", month: "月", day: "日", hour: "时" };
const roles = { stem: "干", branch: "支本气", hidden: "藏干" };
const roleText = ([layer, position, role, god]) =>
  (layer === "natal" ? "原局" : position === "luck" ? "" : "流") + positions[position] + roles[role] + (god ?? "");
const states = { PRESENT: "已出现", ENTERING: "进入应期", CONTINUING: "延续作用" };

export function projectCommonSample(sample) {
  const features = new Map();
  for (const f of sample.features) {
    if (!(f.x > 0) || !f.primaryParticipants?.some(n => n.layer === "transit")) continue;
    const d = f.descriptor, activation = d.timing.activation;
    const role = n => [n.layer, n.position, n.role, n.role === "branch" ? getTenGod(d.dayMaster, HIDDEN_STEMS[n.char][0]) : n.tenGod];
    let content, text, state;
    if (f.family === "timing-use") {
      const target = role(d.roles.target);
      content = [f.nature, target];
      state = states[activation] || "已核应期";
      text = roleText(target) + (f.nature === "USEFUL" ? "喜用应期" : "忌神应期");
    } else {
      const edges = semanticSet(d.roles.edges.map(e => {
        const participants = e.participants.map(role);
        if (!e.directed) participants.sort((a, b) => compare(stableKey(a), stableKey(b)));
        return [e.type, e.kind, e.directed, e.complete, relativeElement(e.element, STEM_ELEMENTS[d.dayMaster]), participants];
      }));
      const basis = semanticSet(d.judgment.basis.map(b => [b.formation, b.applicability, b.status, b.candidateStatus, b.patternPhase]));
      content = [d.state, edges, basis];
      state = states[d.state] || d.state;
      text = edges.map(([type, kind, directed, complete, tendency, nodes]) =>
        nodes.map(roleText).join(directed ? "→" : "与") + " " + (type === "五行" ? ({ generate: "生", control: "克", same: "同类" })[kind] : type)
        + (complete === false ? "（未齐）" : "") + (tendency ? "（趋向" + tendency + "）" : "")).join("；");
    }
    const key = digest(COMMON_FEATURE_VERSION + ":" + stableKey([f.family, f.group, f.benefitSign, activation, content]));
    if (!features.has(key)) features.set(key, {
      key, modelKey: key, x: 1, family: f.family, group: f.group, benefitSign: f.benefitSign,
      ...(f.family === "timing-use" ? { nature: f.nature } : {}), text, status: state, support: [],
      trace: { timingRanges: [] }
    });
    for (const { startMs, endMs, referenceMs } of f.trace?.timingRanges || []) {
      if (endMs > startMs) features.get(key).trace.timingRanges.push({ startMs, endMs, referenceMs });
    }
  }
  return { ...sample, features: [...features.values()].sort((a, b) => compare(a.key, b.key)).map(f => ({
    ...f, trace: { timingRanges: semanticSet(f.trace.timingRanges.map(r => [r.startMs, r.endMs, r.referenceMs]))
      .map(([startMs, endMs, referenceMs]) => ({ startMs, endMs, referenceMs })) }
  })) };
}

function countsByGroup(rows) {
  const groups = new Map(), columns = new Map();
  for (const row of rows) {
    groups.set(row.group, (groups.get(row.group) || 0) + 1);
    for (const f of row.features) {
      if (!columns.has(f.key)) columns.set(f.key, new Map());
      const byGroup = columns.get(f.key);
      byGroup.set(row.group, (byGroup.get(row.group) || 0) + 1);
    }
  }
  const supported = new Map();
  for (const [key, byGroup] of columns) {
    const n = [...byGroup].filter(([group, count]) => count < groups.get(group)).length;
    if (n >= 2) supported.set(key, n);
  }
  return supported;
}
const hasSplit = head => head?.trees.some(tree => tree.feature !== undefined);

export class CommonMarket {
  constructor(store, contract) { this.store = store; Object.assign(this, contract); }
  get db() { return this.store.db; }
  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS common_models(interval TEXT PRIMARY KEY CHECK(interval IN ('1d','1M','1Y')),
        generation INTEGER NOT NULL,identity TEXT,summary TEXT NOT NULL,data BLOB);
      CREATE TABLE IF NOT EXISTS common_work(groupId TEXT NOT NULL,ordinal INTEGER NOT NULL,data BLOB NOT NULL,
        PRIMARY KEY(groupId,ordinal));
      INSERT OR IGNORE INTO common_models VALUES ('1d',0,NULL,'{}',NULL),('1M',0,NULL,'{}',NULL),('1Y',0,NULL,'{}',NULL);
    `);
  }
  identity(interval) {
    return digest(stableKey(["common", interval, COMMON_FEATURE_VERSION, commonSource, this.engineVersion,
      this.store.identity, this.store.runtime, MODEL_ALGORITHM]));
  }
  record(interval, body = false) {
    return this.db.prepare("SELECT interval,generation,identity,summary,data IS NOT NULL AS published" + (body ? ",data" : "")
      + " FROM common_models WHERE interval=?").get(interval);
  }
  summary(row) {
    const meta = JSON.parse(row.summary).model, ready = Boolean(row.published && row.identity === this.identity(row.interval)
      && meta?.status === "READY" && meta.resultComplete === true && meta.step > 0);
    return { generation: row.generation, status: ready ? "READY" : row.published ? "INVALID" : "UNTRAINED",
      step: meta?.step ?? 0, resultComplete: Boolean(meta?.resultComplete),
      publicationRevision: meta?.publicationRevision ?? 0, predictionReady: ready, lastTrainedSession: meta?.lastTrainedSession ?? null };
  }
  summaries() { return Object.fromEntries(this.intervals.map(i => [i, this.summary(this.record(i))])); }
  projection(interval) {
    const row = this.record(interval, true), summary = this.summary(row);
    return { modelScope: "common", summary, model: summary.predictionReady ? this.unpack(row.data) : null };
  }
  receipt(id) {
    const row = this.db.prepare(`SELECT receipt.value AS data FROM common_models,json_each(summary,'$.learningRequests') receipt
      WHERE json_extract(receipt.value,'$.requestId')=? LIMIT 1`).get(id);
    return row ? JSON.parse(row.data) : null;
  }
  remember(job) {
    const { interval } = job.payload, meta = JSON.parse(this.record(interval).summary);
    (meta.learningRequests ??= []).push({ requestId: job.groupId, settings: job.payload, jobId: job.id });
    this.db.prepare("UPDATE common_models SET summary=? WHERE interval=?").run(JSON.stringify(meta), interval);
  }
  settings(payload) {
    const { sources, interval, from, to, rounds, requestId } = payload, assert = this.assert;
    assert(!Object.hasOwn(payload, "assetId") && !Object.hasOwn(payload, "variantId"), "共用学习只接收品种与组合名单。");
    assert(this.intervals.includes(interval), "共用学习周期须为日、八字月或八字年。");
    assert([from, to].every(n => Number.isSafeInteger(n) && n % DAY_MS === 0) && from < to, "请选择有效的共用学习起止日期。");
    assert(Number.isSafeInteger(rounds) && rounds > 0, "学习轮数必须为正整数。");
    assert(this.validRequestId(requestId), "共用学习请求标识无效。");
    assert(Array.isArray(sources) && sources.length >= 2 && sources.every(s => s && typeof s.assetId === "string" && s.assetId.trim()
      && typeof s.variantId === "string" && s.variantId.trim() && s.variantId !== "all"), "共用学习须选择至少两个独立品种，各选一个出生组合。");
    return { modelScope: "common", interval, from, to, rounds,
      sources: sources.map(({ assetId, variantId }) => ({ assetId, variantId }))
        .sort((a, b) => compare(a.assetId, b.assetId) || compare(a.variantId, b.variantId)) };
  }
  resolveSource(settings, source, now) {
    const { store, assert } = this, { assetId, variantId } = source;
    const data = store.dataAsset(assetId), category = this.isAutoBtc(data?.assetId) ? "crypto" : downloadCategory(data);
    assert(category, "所选品种未接入共用学习支持的行情来源。");
    const [variant] = store.trainingVariants({ ...settings, assetId, variantId }, now, false);
    assert(!this.isAutoBtc(data.assetId) || variant.gender === "female", "BTC男命学习已暂停，只允许选择女命。", 403);
    return { group: category + ":" + data.symbol.toUpperCase(), assetId, variantId, dataAssetId: data.assetId,
      dataIdentity: this.assetIdentity(data), birthIdentity: store.modelIdentity(variant, settings.interval), variant };
  }
  inputs(settings, source, now, chunk = null) {
    const { store } = this, { interval, from, to } = settings, { variant } = source;
    const periods = store.trainingSessions(variant, interval, from, to);
    const selected = chunk === null ? periods : periods.slice(chunk * LEARNING_BATCH_SIZE, (chunk + 1) * LEARNING_BATCH_SIZE);
    const units = store.targetUnits(variant, selected.map(({ startMs }) => ({ interval, startMs })));
    const snapshot = store.validateTrainingSessions(variant, interval, units, now);
    const rows = units.map(unit => {
      const { startMs, endMs, feedbackAt } = unit, actual = store.actual(variant.assetId, startMs, interval, variant, snapshot);
      const ends = interval === "1d" ? [snapshot.bars.get(startMs).endMs]
        : snapshot.monthSessions.get(startMs).map(s => snapshot.bars.get(s.startMs).endMs);
      return { ...unit, actual, availableAt: Math.max(endMs, feedbackAt, ...ends) };
    });
    return { rows, count: periods.length };
  }
  fingerprint(rows) {
    return digest(stableKey(rows.map(({ startMs, endMs, day, feedbackAt, availableAt, actual }) => [startMs, endMs, day, feedbackAt, availableAt, actual])));
  }
  forSource(source, action) {
    try { return action(); }
    catch (error) {
      if (error.status) error.message = (this.store.asset(source.assetId)?.name || source.assetId) + "：" + error.message;
      throw error;
    }
  }
  bindings(settings, now) {
    const sources = settings.sources.map(source => this.forSource(source, () => this.resolveSource(settings, source, now)))
      .sort((a, b) => compare(a.group, b.group));
    this.assert(new Set(sources.map(s => s.group)).size === sources.length, "同一底层品种只能选一个来源与组合。");
    return sources;
  }
  freeze(settings, now) {
    const frozen = this.bindings(settings, now).map(source => this.forSource(source, () => {
      const { rows, count } = this.inputs(settings, source, now), chunks = [];
      for (let i = 0; i < rows.length; i += LEARNING_BATCH_SIZE) chunks.push(this.fingerprint(rows.slice(i, i + LEARNING_BATCH_SIZE)));
      const { variant, ...binding } = source;
      return { ...binding, count, chunks };
    }));
    return { identity: this.identity(settings.interval), sources: frozen, total: frozen.reduce((n, s) => n + s.count, 0) };
  }
  check(job, now) {
    const { identity, sources, total } = job.commonPlan;
    this.assert(identity === this.identity(job.payload.interval), "共用模型版本已更正，请重新开始学习。", 409);
    this.assert(stableKey(this.freeze(job.payload, now)) === stableKey({ identity, sources, total }),
      "共用学习行情或出生资料已更正，请重新开始学习。", 409);
  }
  batch(job, now) {
    const { prepared, sources } = job.commonPlan;
    let first = 0;
    for (const source of sources) {
      if (prepared < first + source.count) return this.forSource(source, () => {
        const current = this.resolveSource(job.payload, source, now), { variant, ...binding } = current;
        const chunk = (prepared - first) / LEARNING_BATCH_SIZE;
        const { count, rows } = this.inputs(job.payload, current, now, chunk);
        this.assert(Number.isInteger(chunk) && stableKey({ ...binding, count, chunks: source.chunks }) === stableKey(source)
          && this.fingerprint(rows) === source.chunks[chunk], "共用学习资料已更正，请重新开始学习。", 409);
        return { variant, group: source.group, rows };
      });
      first += source.count;
    }
    this.assert(false, "共用学习游标已变更。", 409);
  }
  work(groupId, ordinal) {
    return this.unpack(this.db.prepare("SELECT data FROM common_work WHERE groupId=? AND ordinal=?").get(groupId, ordinal)?.data);
  }
  clear(groupId) { this.db.prepare("DELETE FROM common_work WHERE groupId=?").run(groupId); }
  put(groupId, ordinal, data) {
    this.db.prepare(`INSERT INTO common_work VALUES(?,?,?) ON CONFLICT(groupId,ordinal) DO UPDATE SET data=excluded.data`)
      .run(groupId, ordinal, this.pack(data));
  }
  async compute(jobId, now, cancelled) {
    const { store, assert } = this;
    const snapshot = store.readView(() => {
      const job = store.savedJob(jobId), plan = job?.commonPlan;
      assert(commonScope(job?.payload) && job.phase === "TRAIN" && plan?.identity === this.identity(job.payload.interval),
        "共用任务或版本已变更。", 409);
      if (plan.prepared < plan.total) return { job, batch: this.batch(job, now) };
      return { job, rows: this.db.prepare("SELECT data FROM common_work WHERE groupId=? AND ordinal>=0 ORDER BY ordinal")
        .all(job.groupId).map(row => this.unpack(row.data)), previous: this.work(job.groupId, -1) };
    });
    const { job, batch } = snapshot, { prepared, completedRounds, identity } = job.commonPlan, { interval } = job.payload;
    const token = { jobId, identity, settings: job.payload, prepared, completedRounds };
    if (batch) {
      const rows = [];
      for (const [index, { startMs, endMs, day, actual, availableAt }] of batch.rows.entries()) {
        if (cancelled()) return null;
        const raw = store.sampleBuilder(batch.variant, startMs, endMs, day, interval), row = store.learningRow(raw, actual);
        if (row) rows.push({ ordinal: prepared + index, group: batch.group, startMs, availableAt, y: row.y, strength: row.strength,
          magnitude: row.magnitude, features: projectCommonSample(raw).features.map(({ trace, ...feature }) => feature) });
        await new Promise(resolve => setImmediate(resolve));
      }
      return { ...token, rows, next: prepared + batch.rows.length };
    }
    return { ...token, candidate: await this.fit(job, snapshot.rows, snapshot.previous) };
  }
  async fit(job, rows, previous) {
    const { assert, store } = this, { interval } = job.payload, { sources, completedRounds } = job.commonPlan;
    assert((previous?.completedRounds ?? 0) === completedRounds, "共用候选与轮次不一致。", 409);
    const sums = new Map(), magnitudeRows = rows.filter(row => row.magnitude !== null), magnitudeSizes = new Map();
    for (const r of rows) sums.set(r.group, (sums.get(r.group) || 0) + r.strength);
    for (const r of magnitudeRows) magnitudeSizes.set(r.group, (magnitudeSizes.get(r.group) || 0) + 1);
    for (const source of sources) assert(sums.has(source.group), `品种 ${source.group} 没有有效方向样本。`, 409);
    assert(new Set(rows.map(r => r.y)).size === 2, "共用方向学习须同时有上涨和下跌样本。", 409);

    const model = previous?.model ?? { ...newModel(), interval, trainingMode: "LIGHTGBM_COMMON_V1" };
    const columnSupport = previous?.columnSupport ?? Object.fromEntries(countsByGroup(rows));
    const positive = new Set();
    if (!previous) {
      const representatives = new Map();
      for (const row of rows) for (const f of row.features) if (Object.hasOwn(columnSupport, f.key)) {
        representatives.set(f.key, f); positive.add(row.group);
      }
      for (const source of sources) assert(positive.has(source.group), `品种 ${source.group} 没有符合跨品种条件的输入。`, 409);
      store.registerTrainingFeatures(model, [...representatives.values()].sort((a, b) => compare(a.key, b.key)), new Map());
    }
    const indices = new Map(model.featureKeys.map((key, index) => [key, index]));
    const magnitudeSupport = !previous && new Set(magnitudeRows.map(r => r.magnitude)).size === 2 ? countsByGroup(magnitudeRows) : new Map();
    const magnitudeIndices = previous?.magnitudeIndices ?? model.featureKeys.flatMap((key, i) => magnitudeSupport.has(key) ? [i] : []);
    const byGroup = Object.fromEntries(sources.map(s => [s.group, { rows: 0, maxAvailableAt: null }]));
    const training = rows.map(row => {
      const evidence = byGroup[row.group];
      evidence.rows++; evidence.maxAvailableAt = Math.max(evidence.maxAvailableAt ?? -Infinity, row.availableAt);
      const x = row.features.flatMap(f => indices.has(f.key) ? [[indices.get(f.key), 1]] : []);
      for (const [i] of x) {
        const key = model.featureKeys[i]; model.counts[key] = (model.counts[key] || 0) + 1;
      }
      return { x, y: row.y, strength: (rows.length / sums.size) * (row.strength / sums.get(row.group)),
        magnitude: row.magnitude, ...(row.magnitude === null ? {} : {
          magnitudeWeight: magnitudeRows.length / (magnitudeSizes.size * magnitudeSizes.get(row.group))
        }) };
    });
    const trained = await store.trainer.train({ common: true, featureCount: indices.size, rows: training, magnitudeIndices,
      preferredIndices: model.featureKeys.flatMap((key, i) => model.featureInfo[key].family === "timing-use" ? [i] : []),
      monotoneConstraints: model.featureKeys.map(key => model.featureInfo[key].benefitSign),
      booster: model.booster?.modelString, magnitude: model.magnitude?.modelString });
    const lastTrainedSession = rows.reduce((last, row) => Math.max(last, row.startMs), -Infinity);
    Object.assign(model, { booster: trained.booster, magnitude: trained.magnitude, step: rows.length * (completedRounds + 1), lastTrainedSession });
    return { model, completedRounds: completedRounds + 1, columnSupport, magnitudeIndices, byGroup, libraryVersion: trained.libraryVersion };
  }
  commit(batch, request, now) {
    const { store, assert } = this;
    return store.transaction(() => {
      const job = store.savedJob(request.jobId), plan = job?.commonPlan;
      if (!commonScope(job?.payload) || job.phase !== "TRAIN" || batch.jobId !== request.jobId || job.payload.interval !== request.interval
        || !plan || plan.identity !== batch.identity || plan.prepared !== batch.prepared || plan.completedRounds !== batch.completedRounds
        || stableKey(job.payload) !== stableKey(batch.settings)) return { progress: false };
      assert(plan.identity === this.identity(job.payload.interval), "共用学习版本已更正，请重新开始学习。", 409);
      if (batch.rows) {
        const current = this.batch(job, now);
        assert(batch.next === plan.prepared + current.rows.length, "共用学习批次与游标不一致。", 409);
        for (const row of batch.rows) this.put(job.groupId, row.ordinal, row);
        plan.prepared = batch.next;
      } else {
        const candidate = batch.candidate;
        assert(plan.prepared === plan.total && candidate.completedRounds === plan.completedRounds + 1, "共用拟合轮次不一致。", 409);
        plan.completedRounds++;
        if (plan.completedRounds === job.roundCount) {
          this.check(job, now);
          this.publish(job, candidate);
          this.clear(job.groupId);
          job.phase = "DONE";
        } else this.put(job.groupId, -1, candidate);
      }
      job.roundNumber = Math.min(job.roundCount, plan.completedRounds + 1);
      job.updatedAt = now; store.saveJob(job);
      return { progress: true };
    });
  }
  publish(job, { model, byGroup, columnSupport, libraryVersion }) {
    this.assert(hasSplit(model.booster), "共用训练未形成可用的方向分裂，原成品保留。", 409);
    const { interval, from, to } = job.payload, row = this.record(interval), meta = JSON.parse(row.summary);
    const generation = row.generation + 1, publicationRevision = (meta.model?.publicationRevision || 0) + 1;
    Object.assign(model, { generation, publicationRevision, status: "READY", resultComplete: true });
    if (!hasSplit(model.magnitude)) model.magnitude = null;
    const { step, lastTrainedSession, status, resultComplete } = model;
    meta.model = { step, lastTrainedSession, status, resultComplete, publicationRevision };
    meta.manifest = { from, to, libraryVersion, independentPeriods: Object.values(byGroup).reduce((n, g) => n + g.rows, 0),
      sources: job.commonPlan.sources.map(({ chunks, ...binding }) => ({ ...binding, ...byGroup[binding.group] })), columnSupport };
    this.db.prepare("UPDATE common_models SET generation=?,identity=?,summary=?,data=? WHERE interval=?")
      .run(generation, this.identity(interval), JSON.stringify(meta), this.pack(model), interval);
  }
}

export function commonInput(sample, model) {
  const projected = projectCommonSample(sample);
  projected.features = projected.features.filter(f => Object.hasOwn(model.featureInfo, f.key));
  return projected;
}
