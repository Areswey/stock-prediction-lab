import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, cpSync, symlinkSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync, gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { MarketStore, MarketEngine, BTC_ID, BTC_ASSET, BTC_BIRTH, FIRST_BTC, ROOT, STATE_DIR, createHandler, fetchCmcWindow, manageService, sourceIdentity, SERVICE_VERSION, monthlyBars, PUBLIC_BTC_ID, BITSTAMP_ASSET, fetchBitstampWindow } from "../../scripts/market-server.mjs";
import { DAY_MS, newModel, predict, buildPeriodMarketSample, stableKey, SHARED_FEATURE_VERSION, predictionMetrics } from "../../src/market-model.js";
import { LEARNING_BATCH_SIZE, MODEL_ALGORITHM, predictMarket } from "../../src/lightgbm-model.js";
import { COMMON_FEATURE_VERSION, projectCommonSample } from "../../scripts/market-common.mjs";

const asset = { assetId: "fixture", name: "<测试&股票>", type: "stock", symbol: "FIX", market: "TEST", chain: "", quoteCurrency: "USD", priceBasis: "unadjusted", dataSource: "fixture", dayBoundary: { timeZone: "UTC", openTime: "09:30", closeTime: "16:00", closeDayOffset: 0 } };
const birth = kind => ({ recordId: kind, kind, birthDate: "1980-01-01", birthTime: "10:00", timeZone: "UTC", timeBasis: "standard", source: "隔离测试" });
const session = date => ({ startMs: Date.parse(`${date}T09:30:00Z`), endMs: Date.parse(`${date}T16:00:00Z`) });
const sessions = ["2020-01-02", "2020-01-03", "2020-01-06", "2020-01-07", "2020-01-08"].map(session);
const bar = (s, close = 10, source = "fixture") => ({ ...s, open: 10, high: Math.max(close, 10) + 1, low: Math.min(close, 10) - 1, close, volume: 1, source });
const simpleSample = v => ({ features: [{ key: v.gender, x: 1, family: "relation",benefitSign:0, text: "实际关系", status: "结构存在", rank: "一般关系", support: ["原局与流日关系"], descriptor: {}, trace: {} }], graph: { nodes: [], edges: [] }, rejected: [] });
test("ASSET 同源资产的经度、改名回写、原生专有学习与删除归属独立", async t => {
  const start = Date.UTC(2020, 0, 1), now = start + 65 * DAY_MS;
  const store = new MarketStore(":memory:", { now: () => now, identity: "named-asset-regression", sampleBuilder: simpleSample });
  t.after(() => store.close());
  assert.deepEqual(store.assetList(), []);
  const dates = Array.from({ length: 60 }, (_, i) => ({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }));
  store.importData({ asset, birthRecords: [], sessions: dates, bars: dates.map((s, i) => bar(s, i % 3 ? 11 : 9)) });
  assert.deepEqual(store.variants(asset.assetId), []);
  const engine = fixtureEngine(store);
  for (const assetId of [undefined, null, "", {}, []]) {
    assert.throws(() => engine.deleteAsset({ assetId }), { status: 400 });
  }
  const payload = (assetId, name, longitude) => ({ assetId, name, dataAssetId: asset.assetId, type: "stock", gender: "male",
    birthRecords: [
      { kind: "registration", birthDate: "1990-07-15", birthTime: "00:30", timeZone: "Asia/Shanghai", longitude },
      { kind: "listing", birthDate: null, birthTime: null, timeZone: "UTC", longitude: 0 }
    ] });
  const first = payload("named-one", "资产甲", 106.7), second = payload("named-two", "资产乙", -73.5);
  const save = async p => { engine.enqueue("assets", p); await finishJobs(engine); };
  await save(first); await save(second);
  const v1 = store.variants(first.assetId).find(v => v.ready), v2 = store.variants(second.assetId).find(v => v.ready);
  assert.equal(v1.record.longitude, 106.7);
  assert.equal(v2.record.longitude, -73.5);
  assert.equal(store.variants(first.assetId).find(v => !v.ready).record.longitude, 0);
  assert.notEqual(v1.variantId, v2.variantId);
  assert.notEqual(store.modelIdentity(v1, "1d"), store.modelIdentity(v2, "1d"));
  const barsBefore = store.db.prepare("SELECT * FROM bars ORDER BY startMs").all();
  assert.deepEqual(store.bars(first.assetId), store.bars(second.assetId));
  assert.equal(store.db.prepare("SELECT count(*) n FROM models").get().n, 0);
  for (const longitude of [null, "106.7", NaN, 181, -181]) {
    assert.throws(() => store.importData(store.assetDetails(payload("bad-longitude", "非法", longitude))), /经度/);
  }
  await save({ ...first, name: "资产甲改名" }); await save(first);
  assert.equal(store.asset(first.assetId).name, "资产甲");
  assert.deepEqual(store.variants(first.assetId).find(v => v.ready), v1);
  await learnRange(engine, v1, start + 12 * DAY_MS, start + 44 * DAY_MS);
  const firstModel = store.currentModel(v1, "1d");
  const firstSamples = store.db.prepare("SELECT * FROM samples WHERE variantId=? ORDER BY startMs").all(v1.variantId);
  assert.equal(firstSamples.length, 32);
  assert.equal(store.currentModel(v2, "1d"), null);
  assert.equal(store.db.prepare("SELECT count(*) n FROM samples WHERE variantId=?").get(v2.variantId).n, 0);
  await learnRange(engine, v2, start + 12 * DAY_MS, start + 28 * DAY_MS);
  assert.deepEqual(store.currentModel(v1, "1d"), firstModel);
  assert.deepEqual(store.db.prepare("SELECT * FROM samples WHERE variantId=? ORDER BY startMs").all(v1.variantId), firstSamples);
  const secondModel = store.currentModel(v2, "1d");
  const secondSamples = store.db.prepare("SELECT * FROM samples WHERE variantId=? ORDER BY startMs").all(v2.variantId);
  const pending = engine.enqueue("learn", manualPayload(v2, start + 28 * DAY_MS, start + 30 * DAY_MS));
  assert.throws(() => engine.deleteAsset({ assetId: second.assetId }), /学习任务/);
  engine.learningControl({ action: "delete", groupId: pending.groupId });
  engine.deleteAsset({ assetId: second.assetId });
  assert.ok(!store.assetList().some(a => a.assetId === second.assetId));
  assert.deepEqual(store.currentModel(v2, "1d"), secondModel);
  assert.deepEqual(store.db.prepare("SELECT * FROM samples WHERE variantId=? ORDER BY startMs").all(v2.variantId), secondSamples);
  assert.throws(() => store.assetDetails(second), /已删除/);
  assert.deepEqual(store.currentModel(v1, "1d"), firstModel);
  assert.deepEqual(store.db.prepare("SELECT * FROM bars ORDER BY startMs").all(), barsBefore);
  await save({ ...first, birthRecords: first.birthRecords.map(r => r.kind === "registration" ? { ...r, longitude: 120 } : r) });
  assert.notEqual(store.variants(first.assetId).find(v => v.ready).variantId, v1.variantId);
  assert.deepEqual(store.currentModel(v1, "1d"), firstModel);
  assert.deepEqual(store.db.prepare("SELECT * FROM samples WHERE variantId=? ORDER BY startMs").all(v1.variantId), firstSamples);
  const handler = createHandler({ store, deleteAsset: body => engine.deleteAsset(body) });
  const status = (await request(handler, "/api/market/status")).body.data;
  assert.deepEqual(status.assets.map(a => a.assetId), [first.assetId]);
  assert.deepEqual(status.dataSources.map(a => a.assetId), [asset.assetId]);
  assert.deepEqual((await request(handler, "/api/market/assets")).body.data.map(a => a.assetId), [first.assetId]);
});

// 内存库不能由另一个线程打开；这里只替换计算线程的消息传递，仍使用正式计算、训练和提交方法。
// 真实文件库线程、取消、并发及重启由后面的文件库用例独立覆盖。
function fixtureEngine(store, options) {
  const engine = new MarketEngine(store, options);
  engine.computeWorker = slot => slot.worker ||= { postMessage(message) {
    if (message.type === "close") { slot.request = null; slot.result = null; slot.worker = null; slot.closing = false; return; }
    if (message.type === "settled") {
      if (message.committed) store.acceptComputedCache(slot.request.variantId, slot.request.jobId, slot.cache);
      slot.cache = null; return;
    }
    const request = slot.request, variant = store.variants(store.savedJob(request.jobId).assetId).find(v => v.variantId === request.variantId);
    slot.work = store.computeManualBatch(variant, message.now, request.interval, request.jobId).then(({ cache, ...data }) => {
      if (slot.request === request) { slot.cache = cache; slot.result = data; }
    }).catch(error => { if (slot.request === request) slot.failure = error.message; });
  } };
  const dispatch = engine.dispatchLearning.bind(engine), run = engine.runOne.bind(engine);
  engine.dispatchLearning = now => { if (!engine.settling) dispatch(now); };
  engine.runOne = async (...args) => {
    const ready = engine.computeSlots.some(slot => slot.result || slot.failure), queued = engine.runnableLearning().some(({ job }) => job.phase === "QUEUED");
    engine.settling = ready;
    try {
      const result = await run(...args);
      await Promise.all(engine.computeSlots.map(slot => slot.work));
      if (!ready && (!queued || engine.computeSlots.some(slot => slot.failure)) && engine.computeSlots.some(slot => slot.result || slot.failure)) {
        engine.settling = true; return run(...args);
      }
      return result;
    } finally { engine.settling = false; }
  };
  return engine;
}

function lightgbmSetup(t, { path = ":memory:", count = 150, sampleBuilder } = {}) {
  const start = Date.UTC(2020, 0, 1), now = start + (count + 2) * DAY_MS;
  const builder = sampleBuilder || ((v, at) => ({ features: [{ key: "relation-a", family: "relation",benefitSign:0, modelKey: "a", x: (at - start) / DAY_MS % 3, text: "关系甲", status: "成立", rank: "一般关系", support: ["甲关系"] },
    ...((at - start) / DAY_MS >= 60 ? [{ key: "relation-b", family: "relation",benefitSign:0, modelKey: "b", x: 1, text: "关系乙", status: "成立", rank: "一般关系", support: ["乙关系"] }] : [])] }));
  const store = new MarketStore(path, { identity: "lightgbm-fixture", now: () => now, sampleBuilder: builder }); t.after(() => store.close());
  const dates = Array.from({ length: count }, (_, i) => ({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }));
  let close = 100;
  const bars = dates.map((s, i) => { const open = close; close *= i % 3 === 1 ? .98 : 1.04; return { ...s, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 1, source: "fixture" }; });
  store.importData({ asset, birthRecords: [birth("registration"), birth("listing")], sessions: dates, bars });
  const v = store.variants(asset.assetId).find(v => v.kind === "listing" && v.gender === "female");
  return { store, v, start, now, builder, bars, engine: fixtureEngine(store),
    payload: { assetId: v.assetId, variantId: v.variantId, interval: "1d", from: start + 12 * DAY_MS, to: start + 108 * DAY_MS } };
}

test("LGB-S01 原生32期批训练、三轮继承、扩列、覆盖去重和未见标签隔离", async t => {
  const f = lightgbmSetup(t), calls = [], train = f.store.trainer.train.bind(f.store.trainer);
  f.store.trainer.train = async data => { calls.push({ rows: data.rows.length, parent: data.booster, columns: data.featureCount }); return train(data); };
  f.engine.enqueue("learn", { ...f.payload, rounds: 3 }); await finishJobs(f.engine);
  const m = f.store.currentModel(f.v, "1d");
  assert.equal(m.algorithm, MODEL_ALGORITHM); assert.equal(m.libraryVersion, "4.7.0");
  assert.equal(m.step, 288); assert.equal(m.magnitude.step, 288);
  assert.equal(f.store.modelSummary(f.v, "1d").experienceCount, 96); assert.equal(f.store.modelSummary(f.v, "1d").integratedCount, 288);
  assert.deepEqual(calls.map(c => c.rows), [32, 64, 96, 32, 64, 96, 32, 64, 96]);
  assert.equal(calls[0].parent, undefined); assert.ok(calls.slice(1).every(c => c.parent.startsWith("tree\n")));
  assert.deepEqual(m.featureKeys, ["a", "b"]); assert.equal(calls[0].columns, 1); assert.equal(calls[1].columns, 2);
  assert.equal(f.engine.learningJobs().length, 0); assert.equal(m.status, "READY");
  assert.equal(f.store.currentModel(f.store.variants(asset.assetId).find(v => v.gender === "male"), "1d"), null);
  assert.deepEqual([0, 1, 2].map(x => predictMarket(m, { features: [{ key: "a", x, benefitSign:0 }] }).direction), [1, -1, 1]);
  const summary = JSON.stringify(f.store.modelSummary(f.v, "1d"));
  for (const key of ["modelString", "featureKeys", "featureInfo", "trees"]) assert.ok(!summary.includes(`"${key}"`));
});

test("SIGN-S01 两阶段全宽方向约束、程度全0、扩列与恢复保持单项正负", async t => {
  const start=Date.UTC(2020,0,1),sampleBuilder=(_v,at)=>{
    const i=(at-start)/DAY_MS,base={status:'成立',rank:'一般关系',support:[],trace:{},descriptor:{}};
    return {features:[{...base,key:'good',modelKey:'good',family:'timing-use',nature:'USEFUL',group:'CURRENT',benefitSign:1,x:i%3,text:'有利到位'},
      {...base,key:'bad',modelKey:'bad',family:'relation',group:'BACKGROUND',benefitSign:-1,x:Number(i%3===1),text:'不利作用'},
      ...(i>=60?[{...base,key:'pending',modelKey:'pending',family:'relation',group:'CURRENT',benefitSign:0,x:i%2,text:'待定作用'}]:[])]};
  };
  const f=lightgbmSetup(t,{sampleBuilder}),calls=[],train=f.store.trainer.train.bind(f.store.trainer);
  f.store.trainer.train=data=>{calls.push(structuredClone({featureCount:data.featureCount,preferredIndices:data.preferredIndices,monotoneConstraints:data.monotoneConstraints}));return train(data);};
  f.engine.enqueue('learn',f.payload);await finishJobs(f.engine);
  const model=JSON.parse(JSON.stringify(f.store.currentModel(f.v,'1d')));
  assert.equal(model.step,96);assert.equal(model.magnitude.step,96);assert.deepEqual(model.featureKeys,['good','bad','pending']);
  assert.deepEqual(calls.map(c=>c.monotoneConstraints),[[1,-1],[1,-1,0],[1,-1,0]]);
  assert.ok(calls.every(c=>c.featureCount===c.monotoneConstraints.length&&JSON.stringify(c.preferredIndices)==='[0]'));
  assert.throws(()=>f.store.registerTrainingFeatures(model,[{...sampleBuilder(f.v,start).features[0],benefitSign:-1}],new Map(model.featureKeys.map((k,i)=>[k,i]))),/归类不一致/);
  assert.throws(()=>f.store.registerTrainingFeatures(model,[{...sampleBuilder(f.v,start).features[0],benefitSign:undefined}],new Map()),/归类缺失/);
  const matrices=[];for(const a of [0,1,2])for(const b of [0,1])for(const c of [0,1])matrices.push([a,b,c]);
  const metadata=JSON.parse(execFileSync(fileURLToPath(new URL('../../runtime/lightgbm/bin/python',import.meta.url)),['-c',
    "import json,sys,lightgbm as l,numpy as n;d=json.load(sys.stdin);b=l.Booster(model_str=d['model']['booster']['modelString']);m=l.Booster(model_str=d['model']['magnitude']['modelString']);print(json.dumps({'direction':b.params['monotone_constraints'],'magnitude':m.params['monotone_constraints'],'raw':b.predict(n.array(d['x'],dtype=float),raw_score=True).tolist()}))"],
    {input:JSON.stringify({model,x:matrices}),encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',DYLD_FALLBACK_LIBRARY_PATH:fileURLToPath(new URL('../../runtime/lightgbm/lib',import.meta.url))}}));
  assert.deepEqual(metadata.direction,[1,-1,0]);assert.deepEqual(metadata.magnitude,[0,0,0]);
  const results=matrices.map((x,i)=>{const template=sampleBuilder(f.v,start+90*DAY_MS).features;
    const p=predictMarket(model,{features:template.map((f,j)=>({...f,x:x[j]}))});assert.ok(Math.abs(p.z-metadata.raw[i])<1e-10);
    assert.ok(Math.abs(p.baseValue+p.contributions.reduce((s,c)=>s+c.value,0)-p.z)<1e-10);
    assert.ok(p.contributions.every(c=>!c.benefitSign||c.benefitSign*c.value>=0));return p;});
  assert.ok(results.some(p=>p.contributions.some(c=>c.benefitSign===1&&c.value>0)));
  assert.ok(results.some(p=>p.contributions.some(c=>c.benefitSign===-1&&c.value<0)));
});

test("SIGN-S02 保留旧样本后编号不复用，重建及恢复不读取旧关系", async t => {
  const f=lightgbmSetup(t),from=f.payload.from,to=from+45*DAY_MS;
  const legacy=gzipSync(JSON.stringify({features:[{key:'legacy-relation',modelKey:'legacy-relation',family:'relation',x:1,
    text:'旧关系',status:'成立',rank:'一般关系',support:['旧版'],trace:{},descriptor:{}}]})),label=JSON.stringify({y:0,strength:90000});
  const insert=f.store.db.prepare('INSERT INTO samples(variantId,generation,interval,startMs,data,label,processed,inputIdentity) VALUES(?,?,?,?,?,?,?,?)');
  insert.run(f.v.variantId,1,'1d',from,legacy,label,1,'old-version');
  assert.equal(f.store.nextGeneration(f.v),2);assert.equal(f.store.modelSummary(f.v,'1d'),null);
  assert.deepEqual(f.store.processedExperiences(f.v,null),[]);
  const calls=[],train=f.store.trainer.train.bind(f.store.trainer);
  f.store.trainer.train=data=>{calls.push(structuredClone(data));return train(data);};
  let job=f.engine.enqueue('learn',{...f.payload,to});job={...job,phase:'TRAIN'};f.store.saveJob(job);job=f.store.beginManualLearning(job,f.now);
  const initial=f.store.currentModel(f.v,'1d');assert.equal(initial.generation,2);assert.equal(initial.step,0);
  assert.equal(initial.booster,null);assert.equal(initial.magnitude,null);assert.deepEqual(initial.featureKeys,[]);
  assert.equal((await f.store.stepManual(f.v,f.now,'1d',job.id)).progress,true);
  f.store.trainingRows=null;
  assert.equal((await f.store.stepManual(f.v,f.now,'1d',job.id)).progress,true);
  const model=f.store.currentModel(f.v,'1d');assert.equal(model.status,'READY');assert.equal(model.step,45);
  assert.deepEqual(calls.map(c=>c.rows.length),[32,45]);assert.ok(calls.every(c=>c.rows.every(r=>r.strength!==90000)));
  assert.deepEqual(model.featureKeys,['a']);assert.equal(f.store.processedExperiences(f.v,model).length,45);
  const old=f.store.db.prepare('SELECT data,label,inputIdentity,processed FROM samples WHERE variantId=? AND generation=1').get(f.v.variantId);
  assert.deepEqual(Buffer.from(old.data),legacy);assert.equal(old.label,label);assert.equal(old.inputIdentity,'old-version');assert.equal(old.processed,1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM samples WHERE variantId=? AND generation=? AND inputIdentity=?').get(f.v.variantId,2,model.identity).n,45);
  insert.run(f.v.variantId,120,'1M',from,legacy,label,1,'older-month');assert.equal(f.store.nextGeneration(f.v),121);
  const other=f.store.variants(f.v.assetId).find(v=>v.kind===f.v.kind&&v.gender==='male');assert.equal(f.store.nextGeneration(other),1);
});

test("LGB-S02 训练中暂停立即确认，丢弃未提交批次，保留已学预测并原游标继续", async t => {
  const f = lightgbmSetup(t); const job = f.engine.enqueue("learn", f.payload);
  await learningStep(f.engine); await f.engine.runOne();
  assert.equal(f.store.savedJob(job.id).learning[f.v.variantId].completedCount, LEARNING_BATCH_SIZE);
  const saved = f.store.currentModel(f.v, "1d"), train = f.store.trainer.train.bind(f.store.trainer);
  let enter, release; const entered = new Promise(r => { enter = r; }), barrier = new Promise(r => { release = r; });
  f.store.trainer.train = async data => { const result = await train(data); enter(); await barrier; return result; };
  const running = f.engine.runOne(); await entered;
  const paused = f.engine.learningControl({ action: "pause" , all: true });
  assert.equal(paused.models[0].predictionReady, true); assert.equal(f.store.savedJob(job.id).phase, "PAUSED");
  const checkpoint = f.store.currentModel(f.v, "1d"); assert.deepEqual(checkpoint.booster, saved.booster);
  const before = tableState(f.store); release(); await running; assert.equal(tableState(f.store), before);
  const view = f.store.forecastDate(asset.assetId, f.v.variantId, "1d", "2020-02-01", { calendar: false, panels: false });
  assert.equal(view.forecast.kind, "CURRENT"); assert.equal(view.forecast.result.algorithm, MODEL_ALGORITHM);
  const checked = await f.store.accuracy(asset.assetId, f.v.variantId, "1d", f.payload.from, f.payload.from + DAY_MS, asset.assetId, f.v.variantId, "1d");
  assert.equal(checked.model.status, "PAUSED"); assert.equal(tableState(f.store), before);
  f.store.trainer.train = train; f.engine.learningControl({ action: "resume" , all: true }); await finishJobs(f.engine);
  assert.equal(f.store.currentModel(f.v, "1d").step, 96); assert.equal(f.store.savedJob(job.id), null);
});

test("LGB-S03 删除正在计算与排队轮次，已提交树和经验不变且不能复活任务", async t => {
  const f = lightgbmSetup(t), job = f.engine.enqueue("learn", { ...f.payload, rounds: 5 });
  await learningStep(f.engine); await f.engine.runOne(); const saved = f.store.currentModel(f.v, "1d");
  const train = f.store.trainer.train.bind(f.store.trainer); let enter, release;
  const entered = new Promise(r => { enter = r; }), barrier = new Promise(r => { release = r; });
  f.store.trainer.train = async data => { await train(data); enter(); await barrier; throw Error("已删除批次的迟到错误"); };
  const running = f.engine.runOne(); await entered;
  const kept = { assetId: asset.assetId, job: "keep", day: "test", id: "keep", type: "update", phase: "WAIT_CONFIG" }; f.store.saveJob(kept);
  const result = f.engine.learningControl({ action: "delete", all: true }); assert.equal(result.deletedCount, 5);
  release(); await running;
  assert.equal(f.store.savedJob(job.id), null); assert.deepEqual(f.store.savedJob(kept.id), kept);
  const model = f.store.currentModel(f.v, "1d"); assert.equal(model.status, "STOPPED"); assert.equal(model.step, 32); assert.deepEqual(model.booster, saved.booster);
  assert.equal(f.engine.learningJobs().length, 0); assert.equal(f.engine.hasPending(), false);
});

test("LGB-S04 末批删除任务和保存树失败整体回滚，重试只提交一次", async t => {
  for (const method of ["saveModel", "saveJob"]) {
    const f = lightgbmSetup(t), job = f.engine.enqueue("learn", { ...f.payload, to: f.payload.from + 16 * DAY_MS });
    await learningStep(f.engine); const before = tableState(f.store), original = f.store[method];
    f.store[method] = function (...args) { original.apply(this, args); throw Error("原子提交失败"); };
    await assert.rejects(f.store.stepVariant(f.v, f.now, { interval: "1d", jobId: job.id }), /原子提交失败/);
    assert.equal(tableState(f.store), before); f.store[method] = original;
    await f.engine.runOne(); assert.equal(f.store.savedJob(job.id), null); assert.equal(f.store.currentModel(f.v, "1d").step, 16);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM samples WHERE processed=1").get().n, 16);
  }
});

test("LGB-S05 COMMIT忙保留批次自动重试，原生失败报告错误且不回退旧模型", async t => {
  const f = lightgbmSetup(t), job = f.engine.enqueue("learn", f.payload); await learningStep(f.engine);
  const before = tableState(f.store), exec = f.store.db.exec.bind(f.store.db); let once = true;
  f.store.db.exec = sql => { if (sql === "COMMIT" && once) { once = false; throw Object.assign(Error("busy"), { errcode: 5 }); } return exec(sql); };
  assert.equal(await f.engine.runOne(), false); assert.equal(tableState(f.store), before); f.store.db.exec = exec;
  await f.engine.runOne(); assert.equal(f.store.currentModel(f.v, "1d").step, 32);
  const checkpoint = f.store.currentModel(f.v, "1d"); f.store.trainer.train = async () => { throw Error("原生训练失败"); };
  await f.engine.runOne(); assert.equal(f.store.savedJob(job.id).phase, "FAILED"); assert.match(f.store.savedJob(job.id).error, /原生训练失败/);
  const stopped = f.store.currentModel(f.v, "1d");
  assert.equal(stopped.status, "STOPPED"); assert.equal(stopped.publicationRevision, checkpoint.publicationRevision + 1);
  assert.deepEqual(learningNumbers(stopped), learningNumbers(checkpoint));
});

test("LGB-S06 计算中行情修订不提交旧标签，保留任务并按新实绩重算本批", async t => {
  const f = lightgbmSetup(t), job = f.engine.enqueue("learn", f.payload);
  const train = f.store.trainer.train.bind(f.store.trainer); let once = true;
  f.store.trainer.train = async data => {
    const result = await train(data);
    if (once) {
      once = false; const changed = { ...f.bars[20], close: f.bars[20].open * .8, low: f.bars[20].open * .8 };
      f.store.importData({ asset, birthRecords: [], sessions: [], bars: [changed] });
    }
    return result;
  };
  await learningStep(f.engine);
  assert.equal(f.store.savedJob(job.id).phase, "TRAIN"); assert.equal(f.store.currentModel(f.v, "1d").step, 0);
  await f.engine.runOne(); assert.equal(f.store.currentModel(f.v, "1d").step, 0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM samples").get().n, 0);
  await f.engine.runOne(); assert.equal(f.store.currentModel(f.v, "1d").step, 32);
  const actual = JSON.parse(f.store.db.prepare("SELECT label FROM samples WHERE variantId=? AND startMs=?").get(f.v.variantId, f.bars[20].startMs).label);
  assert.equal(actual.y, 0); assert.equal(actual.close, f.bars[20].open * .8);
});

test("LGB-S07 文件库暂停重启、批内样本恢复与不间断两轮训练结果完全一致", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stock-lightgbm-restart-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = lightgbmSetup(t, { path: join(dir, "market.sqlite") });
  const builder=(...args)=>{const sample=f.builder(...args);return {...sample,features:sample.features.map(row=>({...row,benefitSign:row.modelKey==='a'?1:-1}))};};
  f.store.sampleBuilder=builder;
  const job = f.engine.enqueue("learn", { ...f.payload, rounds: 2 });
  await learningStep(f.engine); await f.engine.runOne(); f.engine.learningControl({ action: "pause" , all: true });
  const saved = f.store.currentModel(f.v, "1d"); f.store.close(); f.store.close = () => {};
  const next = new MarketStore(join(dir, "market.sqlite"), { identity: "lightgbm-fixture", now: () => f.now, sampleBuilder: builder }); t.after(() => next.close());
  const engine = fixtureEngine(next); engine.pauseTrainingOnStart(); assert.equal(engine.hasPending(), false); assert.deepEqual(next.currentModel(f.v, "1d"), saved);
  assert.deepEqual(saved.featureKeys.map(key=>saved.featureInfo[key].benefitSign),[1]);
  const constraints=[],train=next.trainer.train.bind(next.trainer);next.trainer.train=data=>{constraints.push(data.monotoneConstraints);return train(data);};
  engine.learningControl({ action: "resume" , all: true }); await finishJobs(engine); assert.equal(next.savedJob(job.id), null);
  assert.ok(constraints.length>0&&constraints.every(vector=>JSON.stringify(vector)==='[1,-1]'));
  const reference = lightgbmSetup(t);reference.store.sampleBuilder=builder; reference.engine.enqueue("learn", { ...reference.payload, rounds: 2 }); await finishJobs(reference.engine);
  const a = next.currentModel(f.v, "1d"), b = reference.store.currentModel(reference.v, "1d");
  for (const key of ["booster", "magnitude", "counts", "featureKeys", "featureInfo", "step", "experienceByInterval"]) assert.deepEqual(a[key], b[key], key);
});

test("LGB-S08 升级清空全部旧模型样本结果和学习任务，原行情资料逐字保留且重启不再清空", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stock-lightgbm-reset-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "market.sqlite"), f = lightgbmSetup(t, { path });
  const old = { ...newModel(), variantId: f.v.variantId, generation: 1, interval: "1d", status: "READY", identity: "old", weights: { old: 1 },
    algorithm: "linear", learningScope: "variant-all-periods", experienceVersion: 2 };
  f.store.saveModel(old); f.store.db.prepare("INSERT INTO samples(variantId,generation,interval,startMs,data,label,processed) VALUES(?,?,?,?,?,?,?)").run(f.v.variantId, 1, "1d", f.start, gzipSync("{}"), "{}", 1);
  f.store.putPrediction({ ...predict(newModel(), simpleSample(f.v)), variantId: f.v.variantId, generation: 1, interval: "1d", startMs: f.start });
  f.engine.enqueue("learn", f.payload);
  const kept = { assetId: asset.assetId, job: "keep", day: "test", id: "keep", type: "update", phase: "WAIT_CONFIG" }; f.store.saveJob(kept);
  const raw = () => JSON.stringify(["assets", "birth_variants", "bars", "sessions"].map(table => f.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const before = raw(); f.store.db.exec("PRAGMA user_version=2"); f.store.close(); f.store.close = () => {};
  const next = new MarketStore(path, { identity: "lightgbm-fixture", now: () => f.now, sampleBuilder: f.builder });
  t.after(() => next.close());
  assert.equal(JSON.stringify(["assets", "birth_variants", "bars", "sessions"].map(table => next.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())), before);
  for (const table of ["samples", "models", "predictions"]) assert.equal(next.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  const engine = fixtureEngine(next); assert.equal(engine.learningJobs().length, 0); assert.deepEqual(next.savedJob(kept.id), kept);
  assert.equal(next.db.prepare("PRAGMA user_version").get().user_version, 5);
  engine.enqueue("learn", { ...f.payload, to: f.payload.from + 3 * DAY_MS }); await finishJobs(engine);
  const model = next.currentModel(f.v, "1d"); next.close(); next.close = () => {};
  const reopened = new MarketStore(path, { identity: "lightgbm-fixture", now: () => f.now, sampleBuilder: f.builder }); t.after(() => reopened.close());
  assert.deepEqual(reopened.currentModel(f.v, "1d"), model); assert.equal(model.algorithm, MODEL_ALGORITHM); assert.equal(model.step, 3);
});

test("LGB-S09 历史不足仅方向等权学习，平盘、缺行情、零基准与空特征仍不入训练", t => {
  const f = lightgbmSetup(t), sample = f.builder(f.v, f.start);
  for (const actual of [{ y: null, strength: 1 }, { y: 1, strength: null }, { y: 0, strength: 0 }]) assert.equal(f.store.learningRow(sample, actual), null);
  for (const y of [0, 1]) {
    const actual = { y, strength: null, benchmark: { status: "SHORT_HISTORY", count: 0, window: 11 } };
    const row = f.store.learningRow(sample, actual);
    assert.equal(row.y, y); assert.equal(row.strength, 1); assert.equal(row.magnitude, null); assert.equal(actual.strength, null);
    assert.equal(f.store.learningRow(sample, { ...actual, y: null }), null);
    assert.equal(f.store.learningRow({ features: [] }, actual), null);
    for (const status of ["MISSING_HISTORY", "ZERO_BASELINE"]) assert.equal(f.store.learningRow(sample, { ...actual, benchmark: { status } }), null);
  }
  assert.equal(f.store.learningRow({ features: [] }, { y: 1, strength: 1 }), null);
  for (const strength of [-1, NaN, Infinity, "1"]) assert.throws(() => f.store.learningRow(sample, { y: 1, strength }));
  assert.throws(() => f.store.learningRow(sample, { y: true, strength: 1 }));
});

test("LGB-S10 真实三周期背景进入原生训练、预测箭头及九种交叉核对，旧身份拒绝", { timeout: 60000 }, async t => {
  const f = lightgbmSetup(t, { count: 425, sampleBuilder: buildPeriodMarketSample });
  const train = f.store.trainer.train.bind(f.store.trainer), calls = new Map();let trainingInterval="1d";
  f.store.trainer.train = async data => {calls.set(trainingInterval,structuredClone(data));return train(data);};
  await learnRange(f.engine, f.v, f.start + 12 * DAY_MS, f.start + 48 * DAY_MS);
  const daily = f.store.currentModel(f.v, "1d");trainingInterval="1M";
  const month = f.store.modelSessions(f.v, { interval: "1M" }).find(p => p.startMs >= Date.UTC(2021, 0, 1) && p.endMs < f.now);
  await learnRange(f.engine, f.v, month.startMs, month.endMs, "1M");
  const m = f.store.currentModel(f.v, "1M"); assert.equal(calls.get("1M").booster, undefined); assert.equal(m.step, 1);
  assert.deepEqual(f.store.currentModel(f.v, "1d"), daily);
  assert.notEqual(daily.identity, m.identity); assert.equal(daily.step, 36);
  const year = f.store.modelSessions(f.v,{interval:"1Y"}).find(p => p.startMs>=f.start && p.endMs<f.now);
  trainingInterval="1Y";await learnRange(f.engine,f.v,year.startMs,year.endMs,"1Y");
  const annual = f.store.currentModel(f.v,"1Y");assert.equal(annual.step,1);assert.equal(calls.get("1Y").booster,undefined);
  assert.deepEqual(f.store.currentModel(f.v,"1d"),daily);assert.deepEqual(f.store.currentModel(f.v,"1M"),m);
  for (const interval of ["1d","1M","1Y"]) {
    const model=f.store.currentModel(f.v,interval),call=calls.get(interval),indices=new Set(call.rows.flatMap(r => r.x.map(([i]) => i)));
    assert.deepEqual([...new Set(model.featureKeys.map(key => model.featureInfo[key].group))].sort(),["BACKGROUND","CURRENT"]);
    assert.equal(call.featureCount,model.featureKeys.length);
    model.featureKeys.forEach((key,i) => {
      assert.ok(indices.has(i));assert.equal(call.preferredIndices.includes(i),model.featureInfo[key].family==="timing-use");
    });
  }
  for (const row of f.store.db.prepare("SELECT interval,startMs,data FROM samples WHERE processed=1 ORDER BY startMs").all()) {
    const sample = JSON.parse(gunzipSync(row.data));
    assert.equal(sample.period.interval, row.interval); assert.equal(sample.timing.interval, row.interval);
    assert.equal(sample.period.startMs, row.startMs); assert.equal(sample.timing.startMs, row.startMs);
    assert.equal(sample.period.day, sample.timing.day); assert.equal(sample.period.endMs, sample.timing.endMs);
    if (row.interval === "1M") { assert.equal(row.startMs, month.startMs); assert.equal(sample.timing.endMs, month.endMs); assert.ok(!sample.timing.transit.some(p => p.layer === "day")); }
    else if (row.interval === "1Y") {assert.equal(row.startMs,year.startMs);assert.equal(sample.timing.endMs,year.endMs);assert.ok(!sample.timing.transit.some(p => ["month","day"].includes(p.layer)));}
    else assert.equal(sample.timing.endMs - row.startMs, DAY_MS);
    const model=f.store.currentModel(f.v,row.interval),call=calls.get(row.interval);
    const trainRow=call.rows.find(r => r.x.length===sample.features.length && r.x.every(([i,x]) => sample.features.some(f => model.featureKeys[i]===f.modelKey && f.x===x)));
    assert.ok(trainRow,"实际两组键值须逐项进入原生稀疏矩阵");
    assert.ok(sample.features.some(f => f.group==="BACKGROUND" && f.x>0));
  }
  const snapshot = tableState(f.store), forecast = f.store.forecastDate(asset.assetId, f.v.variantId, "1M", month.day, { calendar: false });
  assert.equal(forecast.forecast.kind, "CURRENT"); assert.equal(forecast.forecast.result.algorithm, MODEL_ALGORITHM);
  assert.equal(forecast.panels[0].from, month.startMs); assert.equal(forecast.panels.at(-1).to, month.endMs);
  assert.equal(tableState(f.store), snapshot);
  const builds=[],builder=f.store.sampleBuilder;
  f.store.sampleBuilder=(...args) => {const sample=builder(...args);builds.push(sample);return sample;};
  const targets=[["1d",f.store.modelSessions(f.v,{interval:"1d"}).find(p => p.startMs===f.start+12*DAY_MS)],["1M",month],["1Y",year]];
  const changes=f.store.db.prepare("SELECT total_changes() n").get().n,handler=createHandler({store:f.store,enqueue(){throw Error("禁止新增任务");}});
  for (const [interval,unit] of targets) {
    for (const sourceInterval of ["1d","1M","1Y"]) {
      const count=builds.length,result=await f.store.accuracy(f.v.assetId,f.v.variantId,interval,unit.startMs,unit.endMs,f.v.assetId,f.v.variantId,sourceInterval);
      assert.equal(result.rows.length,1);assert.equal(builds.length,count+1);
      assert.equal(result.rows[0].direction,predict(f.store.currentModel(f.v,sourceInterval),builds.at(-1),{explain:false}).direction);
      assert.ok(builds.at(-1).features.some(f => f.group==="BACKGROUND"));
    }
    const items=[],req=Readable.from([]);
    Object.assign(req,{url:"/api/market/directions?"+new URLSearchParams({assetId:f.v.assetId,variantId:f.v.variantId,day:unit.day,interval}),method:"GET",headers:{host:"127.0.0.1:8788"}});
    const res={destroyed:false,headersSent:false,writeHead(status){assert.equal(status,200);this.headersSent=true;},
      write(line){const item=JSON.parse(line);items.push(item);if(item.kind==="CURRENT")this.destroyed=true;},end(){}};
    const count=builds.length;await handler(req,res);assert.ok(items.some(item => item.kind==="CURRENT"));assert.ok(builds.length>count);
    const item=items.find(i => i.kind==="CURRENT"),view=f.store.forecastDate(f.v.assetId,f.v.variantId,interval,item.key.split(":")[1],{calendar:false,panels:false});
    assert.equal(item.direction,view.forecast.result.direction);assert.ok(builds.at(-1).features.some(f => f.group==="BACKGROUND"));
  }
  assert.equal(tableState(f.store),snapshot);assert.equal(f.store.db.prepare("SELECT total_changes() n").get().n,changes);
  const paused={...daily,status:"PAUSED",resultComplete:false};f.store.saveModel(paused);
  const job={id:"bg-old-task",assetId:f.v.assetId,job:"bg-old-task",day:"2020-01-01",type:"learn",phase:"PAUSED",resumePhase:"TRAIN",groupId:"bg-old-task",
    payload:{...f.payload,rounds:1},variantIds:[f.v.variantId],learning:{[f.v.variantId]:{generation:daily.generation,targets:[]}}};
  f.store.saveJob(job);const oldState=tableState(f.store);f.store.identity="changed-background-source";
  assert.throws(() => f.store.startManualModel(f.v,f.payload.from,f.payload.to,"1d",f.now),/相容有效/);
  assert.throws(() => f.engine.learningControl({action:"resume",groupId:job.groupId}),/原模型已更正/);
  const fresh=f.store.sample(f.v,daily,targets[0][1].startMs,{interval:"1d",reference:true});
  assert.equal(fresh.fresh,true);assert.ok(fresh.sample.features.some(f => f.group==="BACKGROUND"));
  assert.equal(tableState(f.store),oldState);
});

test("OP1-A0—A3 真实新进程导入服务，共享源码更新版本且文档不误触发", t => {
  const dir = mkdtempSync(join(tmpdir(), "stock-op1-version-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(ROOT, dir, { recursive: true, filter: p => !p.split(/[\\/]/).some(part => [".git", "node_modules", "runtime"].includes(part)) });
  const analysis = readFileSync(join(dir, "src/analysis.js"), "utf8"), knowledge = readFileSync(join(dir, "src/knowledge.js"), "utf8");
  const load = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `const m=await import(${JSON.stringify(pathToFileURL(join(dir, "scripts/market-server.mjs")).href)}); process.stdout.write(JSON.stringify([m.sourceIdentity(),m.SERVICE_VERSION,m.STATE_DIR]));`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const a0 = load();
  assert.equal(STATE_DIR, join(ROOT, "runtime", "state"));
  assert.equal(a0[2], join(realpathSync(dir), "runtime", "state")); assert.notEqual(a0[2], STATE_DIR);
  assert.equal(existsSync(a0[2]), false, "只导入模块不得创建或打开项目数据库");
  writeFileSync(join(dir, "src/analysis.js"), analysis + "\n// OP1 A1 isolated version check\n");
  const a1 = load(); assert.notEqual(a1[0], a0[0]); assert.notEqual(a1[1], a0[1]);
  writeFileSync(join(dir, "src/analysis.js"), analysis); writeFileSync(join(dir, "src/knowledge.js"), knowledge + "\n// OP1 A2 isolated version check\n");
  const a2 = load(); assert.notEqual(a2[0], a0[0]); assert.notEqual(a2[1], a0[1]);
  writeFileSync(join(dir, "src/knowledge.js"), knowledge); writeFileSync(join(dir, "readme.md"), readFileSync(join(dir, "readme.md"), "utf8") + "\nOP1 A3 isolated document check\n");
  assert.deepEqual(load(), a0);
  const periodPath = join(dir, "src/market-period-weight.js");
  writeFileSync(periodPath, readFileSync(periodPath, "utf8") + "\n// shared period identity contract\n");
  const changedPeriod = load(); assert.notEqual(changedPeriod[0], a0[0]); assert.notEqual(changedPeriod[1], a0[1]);
});
function setup(t, { dates = sessions, prices = [10, 11, 9, 9], now = sessions[4].startMs, sampleBuilder = simpleSample, path = ":memory:", identity = "offline" } = {}) {
  const clock = { value: now };
  const store = new MarketStore(path, { identity, now: () => clock.value, sampleBuilder }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  store.importData({ asset, birthRecords: [birth("registration"), birth("listing")], sessions: dates, bars: dates.slice(0, prices.length).map((s, i) => bar(s, prices[i])) });
  // 此夹具只隔离验证事务／时序；反馈计算由R系列真实窗口用例独立覆盖。
  store.actual = (...args) => { const a = store.priceActual(...args); return a && { ...a, strength: 1 }; };
  return { store, clock, variants: store.variants(asset.assetId) };
}
function cacheSample(store, v, model, period, interval = "1d") {
  const sample = store.sample(v, model, period.startMs, { interval });
  store.db.prepare("INSERT OR IGNORE INTO samples(variantId,generation,interval,startMs,data,inputIdentity) VALUES(?,?,?,?,?,?)")
    .run(v.variantId, model.generation, interval, period.startMs, gzipSync(JSON.stringify(sample)), model.identity);
  return sample;
}
function experienceStarts(store, v, model = store.currentModel(v, "1d")) {
  return store.processedExperiences(v, model).filter(t => t.interval === "1d").map(t => t.startMs);
}


test("T02/T11 四组合与待补槽位，严格类型、身份、时段及整批回滚", t => {
  const { store } = setup(t);
  assert.equal(store.variants("fixture").length, 4); assert.equal(store.variants(BTC_ID).length, 2);
  assert.throws(() => store.importData({ asset: { ...asset, quoteCurrency: "CNY" }, birthRecords: [], sessions: [], bars: [] }), /不能覆盖/);
  for (const value of [null, "10", true, NaN, 0, -1]) {
    const bad = { ...bar(sessions[0]), open: value };
    assert.throws(() => store.importData({ asset, birthRecords: [], sessions: [], bars: [bad] }));
  }
  const count = store.bars("fixture").length;
  assert.throws(() => store.importData({ asset, birthRecords: [], sessions: [session("2020-01-09")], bars: [bar(sessions[0], 12), { ...bar(sessions[1]), low: 100 }] }));
  assert.equal(store.bars("fixture").length, count); assert.equal(store.bar("fixture", sessions[0].startMs).close, 10);
  assert.ok(!store.sessions("fixture").some(s => s.startMs === session("2020-01-09").startMs));
  assert.throws(() => store.importData({ asset, birthRecords: [], sessions: [{ ...sessions[0], endMs: sessions[0].endMs - 1 }], bars: [] }));
  assert.throws(() => store.importData({ asset, birthRecords: [], sessions: [], bars: [bar(sessions[4])] }), /已收盘/);
  assert.throws(() => store.importData({ asset, birthRecords: [], sessions: [], bars: [bar(sessions[0]), { ...bar(sessions[1]), low: 100 }] }), /第2根日K/);
  store.importData({ asset: { ...asset, assetId: "pending" }, birthRecords: [{ ...birth("registration"), birthTime: null }], sessions: [], bars: [] });
  assert.equal(store.variants("pending").length, 2); assert.ok(store.variants("pending").every(v => !v.ready));
  assert.throws(() => store.importData({ asset: BTC_ASSET, birthRecords: [{ ...BTC_BIRTH, birthTime: "10:00" }], sessions: [], bars: [] }));
});

const cmc = rows => ({ ok: true, status: 200, json: async () => ({ status: { error_code: 0 }, data: { id: 1, quotes: rows.map(b => ({ time_open: new Date(b.startMs).toISOString(), time_close: new Date(b.endMs - 1).toISOString(), quote: { USD: b } })) } }) });
test("T10/T12 CMC窗口边界/count/包装及有限错误处理，不做真实网络请求", async () => {
  let call;
  const rows = [bar({ startMs: FIRST_BTC, endMs: FIRST_BTC + DAY_MS }, 10, "cmc")];
  const out = await fetchCmcWindow(async (url, options) => { call = { url, options }; return cmc(rows); }, "fake-key", FIRST_BTC, FIRST_BTC, FIRST_BTC + 2 * DAY_MS);
  const u = new URL(call.url); assert.equal(u.searchParams.get("time_start"), "2020-12-30"); assert.equal(u.searchParams.get("count"), "1"); assert.equal(u.searchParams.get("convert"), "USD");
  assert.equal(call.options.headers["X-CMC_PRO_API_KEY"], "fake-key"); assert.equal(out[0].endMs, FIRST_BTC + DAY_MS);
  const wrapped = cmc(rows); const original = wrapped.json; wrapped.json = async () => { const p = await original(); return { ...p, data: { 1: p.data } }; };
  assert.equal((await fetchCmcWindow(async () => wrapped, "fake", FIRST_BTC, FIRST_BTC, FIRST_BTC + 2 * DAY_MS)).length, 1);
  await assert.rejects(fetchCmcWindow(async () => { throw Error("offline"); }, "fake", FIRST_BTC, FIRST_BTC, FIRST_BTC), /网络/);
  await assert.rejects(fetchCmcWindow(async () => ({ status: 403, ok: false }), "fake", FIRST_BTC, FIRST_BTC, FIRST_BTC), /权限/);
  await assert.rejects(fetchCmcWindow(async () => ({ status: 429, headers: { get: () => "120" } }), "fake", FIRST_BTC, FIRST_BTC, 1000), e => e.notBefore === 121000);
  await assert.rejects(fetchCmcWindow(async () => cmc([]), "", FIRST_BTC, FIRST_BTC, FIRST_BTC), /待配置/);
});

test("T10/T15 BTC分365天、08点/有限补查、初始化和源权限状态", async t => {
  const clock = { value: Date.UTC(2021, 0, 3) };
  const store = new MarketStore(":memory:", { identity: "schedule", sampleBuilder: simpleSample, now: () => clock.value }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  let calls = 0;
  const engine = fixtureEngine(store, { config: { cmcApiKey: "fake" }, fetchImpl: async url => {
    calls++; const u = new URL(url); const start = Date.parse(u.searchParams.get("time_start")) + DAY_MS, end = Date.parse(u.searchParams.get("time_end"));
    return cmc(Array.from({ length: (end - start) / DAY_MS + 1 }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10 + i, "cmc")).filter(b => b.startMs !== Date.UTC(2021, 0, 2)));
  } });
  engine.reconcile(); while (engine.hasPending()) await learningStep(engine);
  assert.equal(calls, 1); assert.equal(engine.job(BTC_ID, "update", "2021-01-03").phase, "WAIT_PUBLICATION");
  clock.value += 4 * 60000; engine.reconcile(); assert.equal(engine.pending().length, 0);
  for (const minute of [5, 10, 15]) { clock.value = Date.UTC(2021, 0, 3, 0, minute); engine.reconcile(); while (engine.hasPending()) await learningStep(engine); }
  assert.equal(calls, 4); engine.reconcile(); assert.equal(engine.pending().length, 0);
  clock.value = Date.UTC(2021, 0, 3, 23, 59); engine.reconcile(); assert.equal(engine.pending().length, 0);
  assert.equal(store.assetList()[0].coverage.complete, false);
  const noKey = fixtureEngine(store, { config: {} }); noKey.enqueue("update", { assetId: BTC_ID }); while (noKey.pending().length) await noKey.runOne();
  assert.equal(noKey.job(BTC_ID, "update", "2021-01-03").phase, "WAIT_CONFIG");
});

async function request(handler, url, { method = "GET", body, chunks, origin = "http://127.0.0.1:8788", host = "127.0.0.1:8788" } = {}) {
  const req = Readable.from(chunks || (body === undefined ? [] : [typeof body === "string" ? body : JSON.stringify(body)])); req.url = url; req.method = method;
  req.headers = { host, origin, "content-type": "application/json" };
  let status, headers, value;
  const res = { writeHead: (s, h) => { status = s; headers = h; }, end: raw => { value = raw; } };
  await handler(req, res); return { status, headers, body: headers["Content-Type"].startsWith("application/json") ? JSON.parse(String(value)) : String(value) };
}


test("T17 手动启动预检、复用、旧版拒绝、迁移等待及失败清理", async t => {
  const dir = mkdtempSync(join(tmpdir(), "market-service-test-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state"), started = [];
  const origin = "http://127.0.0.1:8999";
  const runtime = join(stateDir, "runtime.json");
  const child = new EventEmitter();
  child.unref = () => { child.released = true; };
  child.kill = () => { child.stopped = true; };
  const status = version => ({ ok: true, json: async () => ({ data: { projectRoot: ROOT, runtime: { nodePath: process.execPath }, serviceVersion: version } }) });
  const options = { stateDir, exec: (_bin, args) => { assert.equal(args[0], "-e"); return ""; },
    fetchImpl: async () => status(SERVICE_VERSION), pause: async () => {},
    start: (bin, args, opts) => {
      started.push({ bin, args, opts });
      writeFileSync(runtime, JSON.stringify({ projectRoot: ROOT, origin }));
      return child;
    } };
  assert.equal(await manageService(options), origin);
  assert.equal(child.released, true);
  assert.equal(started[0].bin, process.execPath);
  assert.deepEqual(started[0].args, [join(ROOT, "scripts/market-server.mjs"), "--serve"]);
  assert.equal(started[0].opts.detached, true);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "config.json"))), { cmcApiKey: "" });
  assert.equal(await manageService(options), origin);
  await assert.rejects(manageService({ ...options, fetchImpl: async () => status("stale") }), /旧版服务/);
  assert.equal(started.length, 1);
  rmSync(runtime); let checks = 0;
  assert.equal(await manageService({ ...options, exec: () => "0", fetchImpl: async () => ++checks > 160 ? status(SERVICE_VERSION) : { ok: false } }), origin);
  assert.ok(checks > 150);
  rmSync(runtime);
  await assert.rejects(manageService({ ...options, fetchImpl: async () => ({ ok: false }) }), /未能启动/);
  assert.equal(child.stopped, true);
  assert.equal(existsSync(join(stateDir, "launch.lock")), false);
  const missing = join(dir, "preflight-must-not-write");
  await assert.rejects(manageService({ ...options, stateDir: missing, exec: () => { throw Error("unsupported"); } }));
  assert.equal(existsSync(missing), false);
});

test("T17-L 一键启动等待超过两秒的状态响应，真实错误仍停止且不打开网页", t => {
  const dir = mkdtempSync(join(tmpdir(), "market-launch-test-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  cpSync(join(ROOT, "一键启动.command"), join(dir, "一键启动.command"));
  writeFileSync(join(dir, "open"), '#!/bin/sh\nprintf "OPEN:%s\\n" "$1"\n', { mode: 0o755 });
  writeFileSync(join(dir, "scripts/market-server.mjs"), `
    globalThis.fetch = (_url, { signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: true }), 2250);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    export async function manageService({ fetchImpl = fetch } = {}) {
      if (process.env.MARKET_LAUNCH_FAIL === "1") throw Object.assign(Error("就绪检查失败"), { status: 503 });
      await fetchImpl("http://127.0.0.1:8999/api/market/status", { signal: AbortSignal.timeout(2000) });
      return "http://127.0.0.1:8999";
    }
    if (process.argv[2] === "--ensure-service") process.stdout.write(await manageService() + "\\n");
  `);
  const options = { encoding: "utf8", stdio: "pipe", env: { ...process.env, PATH: dir + ":" + process.env.PATH, MARKET_LAUNCH_FAIL: "0" } };
  const output = execFileSync("/bin/bash", [join(dir, "一键启动.command")], options);
  assert.match(output, /访问地址：http:\/\/127\.0\.0\.1:8999/);
  assert.match(output, /OPEN:http:\/\/127\.0\.0\.1:8999\/\?v=\d+/);
  assert.throws(() => execFileSync("/bin/bash", [join(dir, "一键启动.command")], {
    ...options, env: { ...options.env, MARKET_LAUNCH_FAIL: "1" }
  }), error => error.status === 1 && String(error.stderr).includes("就绪检查失败") && !String(error.stdout).includes("OPEN:"));
});

test("T10/T11 真正跨365日的两窗，以及后窗失败保留已成功前窗", async t => {
  const now = Date.UTC(2022, 0, 2), store = new MarketStore(":memory:", { identity: "windows", now: () => now, sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  let calls = 0; const windows = [];
  const engine = fixtureEngine(store, { config: { cmcApiKey: "fake" }, fetchImpl: async url => {
    const p = new URL(url).searchParams; windows.push({ count: Number(p.get("count")), start: p.get("time_start"), end: p.get("time_end") });
    if (++calls === 2) return { ok: false, status: 403 };
    const start = Date.parse(p.get("time_start")) + DAY_MS;
    return cmc(Array.from({ length: Number(p.get("count")) }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10, "cmc")));
  } });
  engine.reconcile(); await learningStep(engine); await learningStep(engine);
  assert.equal(store.bars(BTC_ID).length, 365); assert.equal(windows[0].count, 365);
  await learningStep(engine); assert.equal(store.bars(BTC_ID).length, 365); assert.ok(windows[1].count < 365);
  assert.equal(engine.job(BTC_ID, "update", "2022-01-02").phase, "FAILED"); assert.equal(calls, 2);
});

test("T12/T15 Retry-After跨UTC日期仍有效，权限失败不启动发布延迟补查", async t => {
  const clock = { value: Date.UTC(2021, 0, 3) }, store = new MarketStore(":memory:", { identity: "limit", now: () => clock.value, sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  let calls = 0;
  const engine = fixtureEngine(store, { config: { cmcApiKey: "fake" }, fetchImpl: async () => { calls++; return { status: 429, headers: { get: () => "172800" } }; } });
  engine.reconcile(); while (engine.hasPending()) await learningStep(engine); assert.equal(calls, 1);
  clock.value += 5 * 60000; engine.reconcile(); assert.equal(engine.pending().length, 0);
  clock.value = Date.UTC(2021, 0, 4); engine.reconcile(); while (engine.hasPending()) await learningStep(engine); assert.equal(calls, 1);
  assert.equal(engine.job(BTC_ID, "update", "2021-01-04").phase, "FAILED");
});

test("T17 入队防重、非BTC不查CMC，更新和资料导入绝不自动学习", async t => {
  const { store, clock } = setup(t); let fetched = 0;
  const engine = fixtureEngine(store, { fetchImpl: async () => { fetched++; throw Error("must not fetch"); } });
  const a = engine.enqueue("update", { assetId: "fixture" }), b = engine.enqueue("update", { assetId: "fixture" }); assert.equal(a.id, b.id);
  let steps = 0; while (engine.hasPending()) { await learningStep(engine); assert.ok(++steps < 40); }
  assert.equal(fetched, 0); assert.ok(store.variants("fixture").every(v => store.currentModel(v, "1d") === null));
  const payload = { assetId: "new-profile", dataAssetId: asset.assetId, name: "新资料", type: "stock", birthRecords: [birth("registration"), birth("listing")] };
  engine.enqueue("assets", payload, clock.value); await learningStep(engine);
  assert.equal(store.variants("new-profile").length, 2); assert.ok(store.variants("new-profile").every(v => v.gender === "male"));
  assert.equal(engine.pending().length, 0); assert.ok(store.variants("new-profile").every(v => store.currentModel(v, "1d") === null));
});

test("T18/T19 无时区/无效日期是400，不提交错误资料", async t => {
  const { store } = setup(t);
  const handler = createHandler({ store, enqueue: () => {} });
  for (const record of [{ ...birth("registration"), birthDate: "2020-02-30" }, { ...birth("registration"), timeZone: null }]) {
    const response = await request(handler, "/api/market/assets", { method: "POST", body: { asset: { ...asset, assetId: "bad-birth" }, birthRecords: [record] } }); assert.equal(response.status, 400);
  }
});

test("K21 手动下载严格使用所选日期及前收，不同范围独立作业，非法日期拒绝", async t => {
  const now = Date.UTC(2021, 0, 10), store = new MarketStore(":memory:", { now: () => now, identity: "range", sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  store.ensureBtcSessions(now); const calls = [];
  const engine = fixtureEngine(store, { config: { cmcApiKey: "fake" }, fetchImpl: async url => {
    const p = new URL(url).searchParams; calls.push(Object.fromEntries(p));
    const start = Date.parse(p.get("time_start")) + DAY_MS;
    return cmc(Array.from({ length: Number(p.get("count")) }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10 + i, "cmc")));
  } });
  const payload = { assetId: BTC_ID, from: Date.UTC(2021, 0, 1), to: Date.UTC(2021, 0, 4) };
  const job = engine.enqueue("update", payload); assert.equal(engine.enqueue("update", payload).id, job.id);
  assert.notEqual(engine.enqueue("update", { ...payload, from: Date.UTC(2021, 0, 2) }).id, job.id);
  for (const bad of [{ ...payload, from: 0 }, { ...payload, to: payload.from }, { ...payload, from: payload.from + 1 }, { ...payload, to: now + DAY_MS }]) assert.throws(() => engine.enqueue("update", bad));
  let units = 0; while (!calls.length) { await learningStep(engine); assert.ok(++units < 5); }
  assert.equal(calls.length, 1); assert.equal(calls[0].time_start, "2020-12-30"); assert.equal(calls[0].time_end, "2021-01-03"); assert.equal(calls[0].count, "4");
  assert.equal(store.bars(BTC_ID).length, 4); assert.equal(store.bar(BTC_ID, Date.UTC(2021, 0, 4)), null);
});

test("K22 月K按交节次日汇总，跨年/闰日/缺日/当前月与CSV共用日K", async t => {
  const now = Date.UTC(2024, 2, 5), store = new MarketStore(":memory:", { now: () => now, identity: "monthly", sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  store.ensureBtcSessions(now);
  const start = Date.UTC(2024, 0, 1), rows = Array.from({ length: 64 }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10 + i, "cmc"));
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: rows });
  const monthly = monthlyBars(rows, store.sessions(BTC_ID), now, true);
  assert.equal(monthly.length, 3); assert.equal(monthly[0].open, 10); assert.equal(monthly[0].close, 15); assert.equal(monthly[0].volume, 6); assert.equal(monthly[0].complete, false);
  assert.equal(monthly[1].startMs, Date.UTC(2024, 0, 7)); assert.equal(monthly[1].endMs, Date.UTC(2024, 1, 5));
  assert.equal(monthly[1].dayCount, 29); assert.equal(monthly[1].volume, 29); assert.equal(monthly[1].complete, true); assert.equal(monthly[2].complete, false);
  assert.equal(monthlyBars(rows.filter(b => b.startMs !== start + DAY_MS), store.sessions(BTC_ID), now)[0].complete, false);
  assert.equal(monthlyBars(rows.slice(0, 1), rows.slice(0, 1), now, true)[0].complete, false, "即使声明日期也缺失，1根日K仍不能冒充完整月K");
  const handler = createHandler({ store, enqueue: () => {} }), q = `assetId=${BTC_ID}&from=${Date.UTC(2024, 0, 15)}&to=${Date.UTC(2024, 1, 10)}&interval=1M`;
  const result = await request(handler, `/api/market/bars?${q}`);
  assert.equal(result.status, 200); assert.equal(result.body.data.length, 2); assert.equal(result.body.data[0].open, monthly[1].open);
  const csv = await request(handler, `/api/market/bars?${q}&format=csv`);
  assert.equal(csv.status, 200); assert.ok(csv.headers["Content-Disposition"].includes("1M.csv")); assert.ok(csv.body.includes('"USD","1M","true"')); assert.equal(csv.body.trim().split("\r\n").length, 3); assert.ok(csv.body.includes("交节公历次日") && csv.body.includes("小寒"));
  assert.equal((await request(handler, `/api/market/bars?assetId=${BTC_ID}&interval=1w`)).status, 400);
  assert.equal((await request(handler, `/api/market/bars?assetId=${BTC_ID}&from=0&to=1&format=csv`)).status, 400);
  assert.equal((await request(handler, "/api/market/status")).body.data.serviceVersion, SERVICE_VERSION);
  assert.equal((await request(handler, "/api/market/status")).body.data.featureVersion, "market-bazi-shared-v6");
});

const bitstamp = rows => ({ ok: true, status: 200, json: async () => ({ data: { pair: "BTC/USD", ohlc: rows.map(b => ({ timestamp: String(b.startMs / 1000), ...Object.fromEntries(["open", "high", "low", "close", "volume"].map(k => [k, String(b[k])])) })) } }) });
test("K23 Bitstamp公开2012日K适配不需密钥，严格解析/日界/限流且不降级其他来源", async () => {
  const start = Date.UTC(2011, 11, 31), rows = Array.from({ length: 3 }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10 + i, "bitstamp"));
  let call;
  const result = await fetchBitstampWindow(async (url, options) => { call = { url, options }; return bitstamp(rows); }, start, start + 2 * DAY_MS, start + 3 * DAY_MS);
  assert.equal(result.length, 3); assert.equal(result[0].source, "bitstamp");
  const p = new URL(call.url).searchParams; assert.equal(p.get("step"), "86400"); assert.equal(p.get("limit"), "3"); assert.equal(p.get("start"), null); assert.equal(p.get("end"), String((start + 2 * DAY_MS) / 1000)); assert.equal(call.options.headers, undefined);
  await assert.rejects(fetchBitstampWindow(async () => ({ ok: true, json: async () => ({ data: { pair: "BTC/EUR", ohlc: [] } }) }), start, start, start), /BTC\/USD/);
  await assert.rejects(fetchBitstampWindow(async () => { const r = bitstamp(rows), d = await r.json(); d.data.ohlc[0].volume = null; return { ...r, json: async () => d }; }, start, start, start), /数值/);
  await assert.rejects(fetchBitstampWindow(async () => ({ status: 429, headers: { get: () => "60" } }), start, start, 1000), e => e.notBefore === 61000);
});

test("K24 公开源从2012开始、与CMC分库内隔离，共用原调度学习及月K/CSV", async t => {
  const start = Date.UTC(2011, 11, 31), now = Date.UTC(2012, 0, 4);
  const store = new MarketStore(":memory:", { now: () => now, identity: "public-source", sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  let calls = 0;
  const engine = fixtureEngine(store, { config: {}, fetchImpl: async url => {
    calls++; const p = new URL(url).searchParams, end = Number(p.get("end")) * 1000, count = Number(p.get("limit"));
    return bitstamp(Array.from({ length: count }, (_, i) => bar({ startMs: end - (count - i - 1) * DAY_MS, endMs: end - (count - i - 2) * DAY_MS }, 10 + i, "bitstamp")));
  } });
  engine.reconcile(); let units = 0; while (engine.hasPending()) { await learningStep(engine); assert.ok(++units < 30); }
  assert.equal(calls, 1); assert.equal(store.bars(PUBLIC_BTC_ID).length, 4); assert.equal(store.bars(BTC_ID).length, 0);
  const v = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "female"); assert.equal(store.currentModel(v, "1d"), null);
  engine.enqueue("learn", { assetId: PUBLIC_BTC_ID, variantId: v.variantId, from: Date.UTC(2012, 0, 1), to: Date.UTC(2012, 0, 4) });
  while (engine.hasPending()) { await learningStep(engine); assert.ok(++units < 40); }
  const m = store.currentModel(v, "1d"); assert.equal(m.manual, true); assert.equal(m.step, 3); assert.equal(m.skippedAmplitude, 3);
  assert.equal(store.currentModel(store.variants(PUBLIC_BTC_ID).find(v => v.gender === "male"), "1d"), null);
  assert.equal(m.experienceByInterval["1d"].firstMs, Date.UTC(2012, 0, 1)); assert.equal(m.experienceByInterval["1d"].evalFrom, "2016-01-01"); assert.equal(store.assetList().find(a => a.assetId === PUBLIC_BTC_ID).coverage.complete, true);
  assert.equal(store.assetList().find(a => a.assetId === PUBLIC_BTC_ID).coverage.from, start);
  assert.throws(() => store.importData({ asset: { ...BITSTAMP_ASSET, dataSource: "cmc" }, birthRecords: [], bars: [], sessions: [] }), /身份/);
  const handler = createHandler({ store, enqueue: (kind, data) => engine.enqueue(kind, data) });
  assert.equal((await request(handler, "/api/market/status")).body.data.preferredAssetId, null);
  const payload = { assetId: PUBLIC_BTC_ID, from: Date.UTC(2012, 0, 1), to: Date.UTC(2012, 0, 3) };
  assert.equal((await request(handler, "/api/market/update", { method: "POST", body: payload })).status, 202);
});

test("K25 仅人工点击选择范围才训练BTC女命；男命403，更新/刷新/旧任务/重启不训练", async t => {
  const now = Date.UTC(2012, 0, 10), start = Date.UTC(2011, 11, 31);
  const store = new MarketStore(":memory:", { now: () => now, identity: "manual", sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [BTC_BIRTH], sessions: [], bars: [] }); store.ensureBtcSessions(now, PUBLIC_BTC_ID);
  const rows = Array.from({ length: 10 }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10 + i, "bitstamp"));
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [], sessions: [], bars: rows });
  const engine = fixtureEngine(store), female = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "female"), male = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "male");
  const payload = { assetId: PUBLIC_BTC_ID, variantId: female.variantId, from: Date.UTC(2012, 0, 2), to: Date.UTC(2012, 0, 4) };
  const handler = createHandler({ store, enqueue: (type, body) => engine.enqueue(type, body) });
  assert.equal((await request(handler, "/api/market/learn", { method: "POST", body: { ...payload, variantId: male.variantId } })).status, 403);
  const old = engine.enqueue("update", { assetId: PUBLIC_BTC_ID }); old.phase = "BUILD"; engine.save(old); await learningStep(engine);
  assert.equal(store.currentModel(female, "1d"), null); assert.equal(store.currentModel(male, "1d"), null);
  assert.equal((await request(handler, "/api/market/learn", { method: "POST", body: payload })).status, 202);
  let count = 0; while (engine.hasPending()) { await learningStep(engine); assert.ok(++count < 10); }
  const m = store.currentModel(female, "1d"); assert.equal(m.manual, true); assert.equal(m.step, 2); assert.equal(m.skippedAmplitude, 2); assert.equal(m.experienceByInterval["1d"].firstMs, payload.from); assert.equal(m.lastProcessedSession, payload.to - DAY_MS); assert.equal(store.currentModel(male, "1d"), null);
  const trained = store.db.prepare("SELECT startMs FROM samples WHERE variantId=? AND generation=? AND processed=1 ORDER BY startMs").all(female.variantId, m.generation).map(r => r.startMs);
  assert.deepEqual(trained, [payload.from, payload.from + DAY_MS]);
  const before = JSON.stringify(store.currentModel(female, "1d"));
  await request(handler, `/api/market/results?variantId=${encodeURIComponent(female.variantId)}`); assert.equal(JSON.stringify(store.currentModel(female, "1d")), before);
  engine.enqueue("learn", { ...payload, from: payload.to, to: payload.to + 2 * DAY_MS }); await learningStep(engine); const step = store.currentModel(female, "1d").step;
  engine.pauseTrainingOnStart(); assert.ok(!engine.pending().some(j => j.phase === "TRAIN")); assert.equal(store.currentModel(female, "1d").step, step);
  assert.ok(store.db.prepare("SELECT data FROM run_state").all().some(r => JSON.parse(r.data).phase === "PAUSED"));
});

test("K26 行情和按范围导出的日/月CSV直接写入指定项目目录，保存不触发学习", async t => {
  const dir = mkdtempSync(join(tmpdir(), "market-project-data-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.UTC(2012, 1, 8), start = Date.UTC(2011, 11, 31), store = new MarketStore(":memory:", { now: () => now, identity: "project-files", sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [BTC_BIRTH], sessions: [], bars: [] }); store.ensureBtcSessions(now, PUBLIC_BTC_ID);
  const rows = Array.from({ length: 39 }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, 10 + i, "bitstamp"));
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [], sessions: [], bars: rows });
  const engine = fixtureEngine(store, { dataDir: dir }), files = engine.saveCsv(PUBLIC_BTC_ID);
  assert.equal(files.length, 2); assert.ok(files.every(f => f.startsWith(join(dir, PUBLIC_BTC_ID))));
  assert.equal(readFileSync(join(dir, PUBLIC_BTC_ID, "daily.csv"), "utf8").trim().split("\r\n").length, 40);
  const monthly = readFileSync(join(dir, PUBLIC_BTC_ID, "monthly.csv"), "utf8"); assert.ok(monthly.includes('"USD","1M","true"')); assert.ok(!monthly.includes("2011-12-01"));
  const payload = { assetId: PUBLIC_BTC_ID, interval: "1M", from: Date.UTC(2012, 0, 15), to: Date.UTC(2012, 0, 16) };
  const handler = createHandler({ store, enqueue: (type, body) => engine.enqueue(type, body) });
  const accepted = await request(handler, "/api/market/export", { method: "POST", body: payload }); assert.equal(accepted.status, 202);
  await learningStep(engine); const job = (await request(handler, "/api/market/status")).body.data.jobs.find(j => j.id === accepted.body.data.id);
  assert.equal(job.phase, "DONE"); assert.ok(existsSync(job.savedFiles[0])); assert.ok(readFileSync(job.savedFiles[0], "utf8").includes("2012-01-07T00:00:00.000Z"));
  assert.ok(store.variants(PUBLIC_BTC_ID).every(v => store.currentModel(v, "1d") === null));
});

function monthlySetup(t) {
  const now = Date.UTC(2021, 4, 1), start = Date.UTC(2019, 11, 31), calls = [];
  const store = new MarketStore(":memory:", { now: () => now, identity: "monthly-learning", sampleBuilder: (v, from, to, day, interval) => {
    calls.push({ from, to, day, interval }); return { ...simpleSample(v), timing: { interval, day } };
  } }); t.after(() => store.close());
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [BTC_BIRTH], sessions: [], bars: [] }); store.ensureBtcSessions(now, PUBLIC_BTC_ID);
  const prices = new Map([[Date.UTC(2021, 1, 3), 200], [Date.UTC(2021, 1, 4), 201], [Date.UTC(2021, 2, 5), 180]]);
  const rows = Array.from({ length: (now - start) / DAY_MS }, (_, i) => bar({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }, prices.get(start + i * DAY_MS) || 10 + i, "bitstamp"));
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [], sessions: [], bars: rows });
  const v = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "female"), engine = fixtureEngine(store);
  return { store, v, engine, calls, rows, now, payload: { assetId: PUBLIC_BTC_ID, variantId: v.variantId, interval: "1M", from: Date.UTC(2021, 0, 1), to: Date.UTC(2021, 3, 1) } };
}

test("P03 人工月学习仅用范围内完整八字月，月末收盘标签和尾月反馈不混日样本", async t => {
  const { store, v, engine, calls, now, payload } = monthlySetup(t);
  const handler = createHandler({ store, enqueue: (type, p) => engine.enqueue(type, p) });
  const accepted = await request(handler, "/api/market/learn", { method: "POST", body: payload }); assert.equal(accepted.status, 202);
  let steps = 0; while (engine.hasPending()) { await learningStep(engine); assert.ok(++steps < 10); }
  const m = store.currentModel(v, "1M");
  assert.equal(m.learningScope, "variant-period"); assert.equal(m.step, 2); assert.equal(m.experienceByInterval["1M"].firstMs, Date.UTC(2021, 0, 6)); assert.equal(m.lastProcessedSession, Date.UTC(2021, 1, 4));
  const samples = store.db.prepare("SELECT startMs,label FROM samples WHERE variantId=? AND generation=? AND processed=1 ORDER BY startMs").all(v.variantId, m.generation);
  assert.deepEqual(samples.map(s => s.startMs), [Date.UTC(2021, 0, 6), Date.UTC(2021, 1, 4)]);
  assert.equal(JSON.parse(samples[1].label).y, 0); assert.equal(store.actual(PUBLIC_BTC_ID, Date.UTC(2021, 1, 4)).y, 1);
  assert.ok(calls.every(c => c.interval === "1M")); assert.ok(calls.some(c => c.from === Date.UTC(2021, 1, 4) && c.to === Date.UTC(2021, 2, 6)));
  assert.equal(store.currentModel(store.variants(PUBLIC_BTC_ID).find(v => v.gender === "male"), "1d"), null);
  assert.equal(store.results(v.variantId, { interval: "1M" }).rows.length, 2);
  assert.equal(store.results(v.variantId, { interval: "1d" }).rows.length, 0);
  assert.ok(store.results(v.variantId, { interval: "1M" }).rows.every(r => r.interval === "1M"));
  const state = JSON.stringify(store.currentModel(v, "1M"));
  const read = await request(handler, `/api/market/results?variantId=${encodeURIComponent(v.variantId)}&interval=1M`);
  assert.equal(read.status, 200); assert.equal(read.body.data.interval, "1M"); assert.ok(!("comparison" in read.body.data)); assert.equal(JSON.stringify(store.currentModel(v, "1M")), state);
  engine.enqueue("learn", { ...payload, from: Date.UTC(2021, 2, 6), to: Date.UTC(2021, 3, 5) }); await learningStep(engine); engine.pauseTrainingOnStart();
  assert.equal(engine.pending().filter(j => j.phase === "TRAIN").length, 0); assert.equal(store.currentModel(v, "1M").step, 2);
});

test("P04 月学习拒绝部分月、缺日、缺前收、非法周期及男命；验证不产生模型或任务", async t => {
  const { store, v, engine, payload } = monthlySetup(t);
  const handler = createHandler({ store, enqueue: (type, p) => engine.enqueue(type, p) });
  const male = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "male");
  for (const [body, status] of [[{ ...payload, to: Date.UTC(2021, 0, 31) }, 400], [{ ...payload, interval: "1w" }, 400], [{ ...payload, interval: null }, 400], [{ ...payload, interval: "" }, 400], [{ ...payload, variantId: male.variantId }, 403]]) {
    assert.equal((await request(handler, "/api/market/learn", { method: "POST", body })).status, status);
  }
  store.db.prepare("DELETE FROM bars WHERE assetId=? AND startMs=?").run(PUBLIC_BTC_ID, Date.UTC(2021, 1, 15));
  assert.throws(() => store.trainingVariants(payload), /完整行情或前收/);
  const firstOnly = { ...payload, to: Date.UTC(2021, 1, 4) };
  assert.equal(store.trainingVariants(firstOnly)[0].variantId, v.variantId);
  store.db.prepare("DELETE FROM bars WHERE assetId=? AND startMs=?").run(PUBLIC_BTC_ID, Date.UTC(2021, 0, 5));
  assert.throws(() => store.trainingVariants(firstOnly), /完整行情或前收/);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM models").get().n, 0); assert.equal(engine.pending().length, 0);
});

test("P05 日月同起点共存、模型身份独立，反馈与更正按周期定位", async t => {
  const {store,v,engine,payload}=monthlySetup(t); await learnRange(engine,v,payload.from,payload.to,"1M");
  const month=store.currentModel(v, "1M"),at=Date.UTC(2021,1,4),monthPrediction=store.prediction(v,month.generation,at,"1M"); assert.ok(monthPrediction);
  await learnRange(engine,v,at,at+DAY_MS); const daily=store.currentModel(v, "1d"); assert.notEqual(daily.identity,month.identity); assert.equal(daily.status,"READY");
  assert.deepEqual(store.currentModel(v,"1M"),month);
  const p=store.prediction(v,daily.generation,at,"1d"); assert.ok(p); store.putPrediction(p);
  assert.equal(store.prediction(v,month.generation,at,"1M").actual.y,0); assert.equal(store.prediction(v,daily.generation,at,"1d").actual.y,1);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM predictions WHERE variantId=? AND startMs=? AND mode='SIMULATION'").get(v.variantId,at).n,2);
  assert.equal(store.sample(v,daily,at,{interval:"1d"}).timing.interval,"1d"); assert.equal(store.sample(v,month,at,{interval:"1M"}).timing.interval,"1M");
  store.importData({asset:BITSTAMP_ASSET,birthRecords:[],sessions:[],bars:[bar({startMs:at-DAY_MS,endMs:at},150,"bitstamp")]});
  const revised=store.prediction(v,month.generation,at,"1M"); assert.equal(revised.actual.y,0); assert.equal(revised.revisedActual.y,1);
  assert.equal(store.prediction(v,daily.generation,at,"1d").actual.y,1); assert.ok(store.results(v.variantId,{interval:"1M"}).rows.every(p=>p.interval==="1M"));
});

test("P07 股票月预测按声明交易日汇总，出生方案更正后仍可核对旧方案的月实绩", t => {
  const now = Date.UTC(2021, 3, 2), store = new MarketStore(":memory:", { now: () => now, identity: "monthly-birth", sampleBuilder: simpleSample }); t.after(() => store.close());
  const a = { ...asset, assetId: "monthly-birth" }, start = Date.UTC(2020, 11, 31);
  const declared = Array.from({ length: (Date.UTC(2021, 3, 1) - start) / DAY_MS }, (_, i) => session(new Date(start + i * DAY_MS).toISOString().slice(0, 10)));
  store.importData({ asset: a, birthRecords: [birth("listing"), birth("registration")], sessions: declared, bars: declared.map((s, i) => bar(s, 10 + i)) });
  const v = store.variants(a.assetId).find(v => v.kind === "listing" && v.gender === "female"), from = Date.UTC(2021, 1, 4);
  const actual = store.actual(a.assetId, from, "1M", v); assert.equal(actual.y, 1);
  store.putPrediction({ variantId: v.variantId, generation: 1, startMs: from, endMs: Date.UTC(2021, 2, 6), day: "2021-02-04", interval: "1M", contributions: [], actual });
  const last = declared.find(s => s.startMs === Date.UTC(2021, 2, 5, 9, 30));
  assert.doesNotThrow(() => store.importData({ asset: a, birthRecords: [{ ...birth("listing"), birthDate: "1981-01-01" }], sessions: [], bars: [bar(last, 5)] }));
  const p = store.prediction(v, 1, from, "1M"); assert.equal(p.actual.y, 1); assert.equal(p.revisedActual.y, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM models").get().n, 0);
});

test("P08 月模型重启保持同周期身份与权重，完成状态不因按日身份核对而误作废", async t => {
  const dir = mkdtempSync(join(tmpdir(), "market-period-model-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "market.sqlite"), now = Date.UTC(2022, 3, 2), options = { now: () => now, identity: "monthly-restart", sampleBuilder: simpleSample };
  let store = new MarketStore(path, options);
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  store.ensureBtcSessions(now);
  const rows = Array.from({ length: (now - FIRST_BTC) / DAY_MS }, (_, i) => bar({ startMs: FIRST_BTC + i * DAY_MS, endMs: FIRST_BTC + (i + 1) * DAY_MS }, 10 + i, "cmc"));
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: rows });
  const v = store.variants(BTC_ID).find(v => v.gender === "female"), engine = fixtureEngine(store);
  engine.enqueue("learn", { assetId: BTC_ID, variantId: v.variantId, interval: "1M", from: Date.UTC(2022, 0, 1), to: Date.UTC(2022, 3, 1) });
  while (engine.hasPending()) await learningStep(engine);
  const before = store.currentModel(v, "1M"); assert.equal(before.status, "READY"); assert.equal(before.step, 2); store.close();
  store = new MarketStore(path, options); t.after(() => store.close());
  fixtureEngine(store).pauseTrainingOnStart(); assert.deepEqual(store.currentModel(v, "1M"), before); assert.equal(store.currentModel(v,"1d"),null); assert.equal(store.modelSummary(v, "1M").learningScope, "variant-period");
});

function returnSetup(t, { flatThrough = -1, end = 46 } = {}) {
  const now = FIRST_BTC + (end + 1) * DAY_MS;
  const store = new MarketStore(":memory:", { now: () => now, identity: "relative-return", sampleBuilder: simpleSample }); t.after(() => store.close());
  store.importData({ asset: BTC_ASSET, birthRecords: [BTC_BIRTH], bars: [], sessions: [] });
  store.ensureBtcSessions(now);
  const rows = Array.from({ length: end + 1 }, (_, i) => bar({ startMs: FIRST_BTC + i * DAY_MS, endMs: FIRST_BTC + (i + 1) * DAY_MS }, flatThrough >= 0 ? i <= flatThrough ? 100 : 100 * 1.06 ** (i - flatThrough) : 100 * 1.02 ** i, "cmc"));
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: rows });
  const v = store.variants(BTC_ID).find(v => v.gender === "female"), engine = fixtureEngine(store);
  return { store, v, engine, rows, now };
}

test("R03 三周期首11期学习方向且强度留空，满11期保留原权重，续训不改其他周期或已有程度", { timeout: 60000 }, async t => {
  const start = Date.UTC(2011, 11, 31), now = Date.UTC(2026, 10, 4);
  const store = new MarketStore(":memory:", { now: () => now, identity: "short-history", sampleBuilder: (v, at, end, day, interval) => ({
    ...simpleSample(v), features: [{ ...simpleSample(v).features[0], key: interval, x: (at - start) / DAY_MS % 2 + 1 }], timing: { interval }
  }) }); t.after(() => store.close());
  const count = (now - start) / DAY_MS, dates = Array.from({ length: count }, (_, i) => ({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }));
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [BTC_BIRTH], sessions: dates,
    bars: dates.map((s, i) => bar(s, 100 + i % 2 * 10 + i % 17 / 5, "bitstamp")) });
  const v = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "female"), engine = fixtureEngine(store), calls = [], train = store.trainer.train.bind(store.trainer);
  store.trainer.train = async data => { calls.push(structuredClone(data)); return train(data); };
  for (const interval of ["1d", "1M", "1Y"]) await t.test(interval, async () => {
    const periods = store.modelSessions(v, { interval }).filter(p => p.startMs >= start + DAY_MS && p.endMs <= now).slice(0, 14);
    assert.equal(periods.length, 14);
    const siblings = () => store.db.prepare("SELECT interval,summary,data FROM models WHERE interval<>? ORDER BY interval").all(interval)
      .map(r => [r.interval, r.summary, createHash("sha256").update(r.data).digest("hex")]);
    const before = siblings(), payload = { assetId: PUBLIC_BTC_ID, variantId: v.variantId, interval, from: periods[0].startMs, to: periods.at(-1).endMs };
    const job = engine.enqueue("learn", payload), running = store.beginManualLearning({ ...store.savedJob(job.id), phase: "TRAIN" }, now);
    await store.stepManual(v, now, interval, running.id);
    const model = store.currentModel(v, interval), rows = calls.at(-1).rows;
    assert.equal(store.savedJob(job.id), null); assert.equal(model.status, "READY"); assert.equal(model.step, 14); assert.equal(model.magnitude.step, 3);
    assert.deepEqual(Object.keys(model.experienceByInterval), [interval]); assert.equal(model.experienceByInterval[interval].processedCount, 14); assert.equal(model.skippedAmplitude, 11);
    assert.equal(rows.length, 14); assert.ok(rows.slice(0, 11).every(r => r.strength === 1 && r.magnitude === null));
    const samples = () => store.db.prepare("SELECT startMs,label,processed,data FROM samples WHERE variantId=? AND interval=? ORDER BY startMs").all(v.variantId, interval)
      .map(r => ({ startMs: r.startMs, label: r.label, processed: r.processed, hash: createHash("sha256").update(r.data).digest("hex") }));
    const labels = samples(), actuals = labels.map(r => JSON.parse(r.label));
    assert.equal(labels.length, 14); assert.ok(labels.every(r => r.processed === 1));
    assert.ok(actuals.slice(0, 11).every((a, i) => a.strength === null && a.benchmark.status === "SHORT_HISTORY" && a.benchmark.count === i));
    for (let i = 11; i < 14; i++) {
      const a = actuals[i]; assert.equal(a.benchmark.status, "READY"); assert.equal(a.benchmark.periods.length, 11);
      assert.equal(rows[i].strength, a.strength); assert.ok(a.strength > 0);
      assert.ok(a.benchmark.periods.every(p => p.startMs < periods[i].startMs && p.endMs <= periods[i].startMs));
    }
    const next = engine.enqueue("learn", { ...payload, to: periods[10].endMs });
    store.beginManualLearning({ ...store.savedJob(next.id), phase: "TRAIN" }, now);
    await store.stepManual(v, now, interval, next.id);
    const continued = store.currentModel(v, interval), request = calls.at(-1);
    assert.equal(continued.step, 25); assert.equal(request.rows.length, 11); assert.ok(request.rows.every(r => r.strength === 1 && r.magnitude === null));
    assert.equal(request.booster, model.booster.modelString); assert.deepEqual(continued.magnitude, model.magnitude);
    assert.deepEqual(samples(), labels); assert.deepEqual(siblings(), before); assert.equal(store.modelSummary(v, interval).experienceCount, 14);
  });
});

test("R03-RESTART 旧任务恢复补齐早期方向条件，零更新批次和原进度保持", { timeout: 60000 }, async t => {
  for (const flatMiddle of [false, true]) await t.test(flatMiddle ? "恢复后先经过平盘批次" : "恢复后直接继续学习", async t => {
    const dir = mkdtempSync(join(tmpdir(), "market-short-restart-")), start = Date.UTC(2020, 0, 1);
    const builder = (v, at) => { const key = at < start + 12 * DAY_MS ? "early-only" : "later-only"; return { features: [{ key, x: 1, family: "relation",benefitSign:0, text: key, status: "成立", support: [key] }] }; };
    const f = lightgbmSetup(t, { path: join(dir, "market.sqlite"), count: 100, sampleBuilder: builder });
    let next; t.after(() => { next?.close(); rmSync(dir, { recursive: true, force: true }); });
    if (flatMiddle) {
      const close = f.bars[32].close;
      f.store.importData({ asset, birthRecords: [], sessions: [], bars: f.bars.slice(33, 65).map(b => ({ ...b, open: close, high: close + 1, low: close - 1, close })) });
    }
    const job = f.engine.enqueue("learn", { ...f.payload, from: start + DAY_MS, to: start + (flatMiddle ? 81 : 46) * DAY_MS });
    f.store.beginManualLearning({ ...f.store.savedJob(job.id), phase: "TRAIN" }, f.now);
    const currentRow = f.store.learningRow.bind(f.store);
    f.store.learningRow = (sample, actual) => actual.strength === null ? null : currentRow(sample, actual);
    await f.store.stepManual(f.v, f.now, "1d", job.id);
    assert.equal(f.store.currentModel(f.v, "1d").step, 21);
    assert.deepEqual(f.store.currentModel(f.v, "1d").featureKeys, ["later-only"]);
    f.engine.learningControl({ action: "pause", groupId: job.groupId });
    const checkpoint = f.store.currentModel(f.v, "1d"), cursor = f.store.savedJob(job.id).learning[f.v.variantId].cursor;
    const firstSamples = store => store.db.prepare("SELECT startMs,label,data FROM samples WHERE variantId=? ORDER BY startMs LIMIT 32").all(f.v.variantId)
      .map(r => [r.startMs, r.label, createHash("sha256").update(r.data).digest("hex")]);
    const before = firstSamples(f.store); f.store.close(); f.store.close = () => {};
    next = new MarketStore(join(dir, "market.sqlite"), { identity: "lightgbm-fixture", now: () => f.now, sampleBuilder: builder });
    const engine = fixtureEngine(next), calls = [], train = next.trainer.train.bind(next.trainer);
    assert.deepEqual(next.savedJob(job.id).learning[f.v.variantId].cursor, cursor);
    assert.equal(next.savedJob(job.id).learning[f.v.variantId].completedCount, 32);
    assert.deepEqual(next.currentModel(f.v, "1d"), checkpoint);
    next.trainer.train = async data => { assert.ok(data.rows.every(r => r.x.every(([i]) => Number.isSafeInteger(i)))); calls.push(data); return train(data); };
    engine.learningControl({ action: "resume", groupId: job.groupId });
    engine.computeWorker = () => ({ postMessage() {} }); engine.dispatchLearning(f.now);
    await next.stepManual(f.v, f.now, "1d", job.id);
    if (flatMiddle) {
      const waiting = next.currentModel(f.v, "1d");
      assert.equal(calls.length, 0); assert.equal(waiting.step, checkpoint.step);
      assert.deepEqual(waiting.booster, checkpoint.booster); assert.deepEqual(waiting.magnitude, checkpoint.magnitude);
      assert.equal(next.savedJob(job.id).learning[f.v.variantId].completedCount, 64);
      assert.ok(waiting.featureKeys.includes("early-only"));
      await next.stepManual(f.v, f.now, "1d", job.id);
    }
    const model = next.currentModel(f.v, "1d");
    assert.equal(calls.length, 1); assert.equal(calls[0].booster, checkpoint.booster.modelString);
    assert.ok(calls[0].rows.slice(0, 11).every(r => r.strength === 1 && r.magnitude === null));
    assert.equal(model.featureKeys[0], "later-only"); assert.ok(model.featureKeys.includes("early-only")); assert.equal(model.featureInfo["early-only"].text, "early-only");
    assert.equal(model.counts["early-only"] || 0, 0, "恢复已提交前缀不回填或重复计数");
    assert.equal(model.step, flatMiddle ? 36 : 34); assert.equal(model.magnitude.step, model.step);
    assert.equal(model.status, "READY"); assert.equal(next.savedJob(job.id), null); assert.deepEqual(firstSamples(next), before);
  });
});

test("R04 全平盘基准不造倍率，缺历史不向更远处凑11期，成交量／未来不影响反馈", t => {
  const { store, v, rows } = returnSetup(t, { flatThrough: 11 });
  const at = FIRST_BTC + 12 * DAY_MS, zero = store.actual(BTC_ID, at, "1d", v);
  assert.equal(zero.benchmark.status, "ZERO_BASELINE"); assert.equal(zero.strength, null);
  assert.ok(Math.abs(store.actual(BTC_ID, at + DAY_MS, "1d", v).strength - 11) < 1e-10);
  const before = store.actual(BTC_ID, at + DAY_MS, "1d", v);
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: [{ ...rows[13], volume: 999 }, { ...rows[20], high: 10000, close: 10000 }] });
  assert.deepEqual(store.actual(BTC_ID, at + DAY_MS, "1d", v).benchmark, before.benchmark);
  assert.equal(store.actual(BTC_ID, at + DAY_MS, "1d", v).strength, before.strength);
  store.db.prepare("DELETE FROM bars WHERE assetId=? AND startMs=?").run(BTC_ID, FIRST_BTC + 5 * DAY_MS);
  const gap = store.actual(BTC_ID, at, "1d", v); assert.equal(gap.benchmark.periods.length, 11); assert.equal(gap.benchmark.status, "MISSING_HISTORY"); assert.equal(gap.strength, null);
  assert.throws(() => store.trainingVariants({ assetId: BTC_ID, variantId: v.variantId, interval: "1d", from: at, to: at + DAY_MS }), /此前11期/);
});

test("R05 月反馈取前11个完整八字月而非公历月，均幅及当前月均不混日数据", t => {
  const { store, v } = monthlySetup(t), at = Date.UTC(2021, 1, 4), a = store.actual(PUBLIC_BTC_ID, at, "1M", v);
  assert.equal(a.benchmark.status, "READY"); assert.equal(a.benchmark.periods.length, 11);
  assert.equal(a.benchmark.periods[0].startMs, Date.UTC(2020, 2, 6)); assert.equal(a.benchmark.periods.at(-1).endMs, at);
  assert.ok(a.benchmark.periods.every(p => p.startMs < at && p.endMs <= at && p.endMs - p.startMs > 25 * DAY_MS));
  const mean = a.benchmark.periods.reduce((sum, p) => sum + Math.abs(p.change) / 11, 0);
  assert.equal(a.benchmark.meanAbsChange, mean); assert.equal(a.strength, Math.abs(a.change) / mean);
  const missing = a.benchmark.periods[5]; store.db.prepare("DELETE FROM bars WHERE assetId=? AND startMs>=? AND startMs<?").run(PUBLIC_BTC_ID, missing.startMs, missing.endMs);
  const gap = store.actual(PUBLIC_BTC_ID, at, "1M", v); assert.equal(gap.benchmark.status, "MISSING_HISTORY"); assert.equal(gap.benchmark.periods.length, 11); assert.equal(gap.benchmark.count, 9, "整月缺失也使次月缺少前收，两期涨跌幅均不可用");
});

test("R06 同方向改幅度或更正前11期会作废旧权重，冻结预测保留；窗口外与仅成交量不误伤", async t => {
  const { store, v, engine, rows } = returnSetup(t), at = FIRST_BTC + 30 * DAY_MS;
  const payload = { assetId: BTC_ID, variantId: v.variantId, interval: "1d", from: at, to: at + DAY_MS };
  engine.enqueue("learn", payload); while (engine.hasPending()) await learningStep(engine);
  const m = store.currentModel(v, "1d"), original = store.prediction(v, m.generation, at), target = store.actual(BTC_ID, at);
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: [{ ...rows[16], open: 11, high: 500, low: 10, close: 400, volume: 999 }] });
  assert.equal(store.currentModel(v, "1d").status, "READY"); assert.equal(store.actual(BTC_ID, at).strength, target.strength);
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: [{ ...rows[25], volume: 888 }] });
  assert.equal(store.currentModel(v, "1d").status, "READY");
  const correction = { ...rows[25], high: rows[25].high * 1.2, close: rows[25].close * 1.1 };
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: [correction] });
  assert.equal(store.currentModel(v, "1d").status, "INVALID"); assert.equal(store.actual(BTC_ID, at).y, target.y);
  const revised = store.prediction(v, m.generation, at); assert.equal(revised.p, original.p); assert.equal(revised.actual.strength, original.actual.strength); assert.notEqual(revised.revisedActual.strength, original.actual.strength);
  engine.enqueue("learn", payload); while (engine.hasPending()) await learningStep(engine);
  const n = store.currentModel(v, "1d"); assert.equal(n.status, "INVALID"); assert.equal(n.generation,m.generation);
  store.importData({ asset: BTC_ASSET, birthRecords: [], sessions: [], bars: [{ ...rows[30], high: rows[30].high * 1.1, close: rows[30].close * 1.05 }] });
  assert.equal(store.currentModel(v, "1d").status, "INVALID"); assert.equal(store.actual(BTC_ID, at).y, 1); assert.equal(engine.pending().length, 0);
});

test("C01 非UTC日界按声明公历日筛选日K和学习，跨UTC日不出现前后错一天", async t => {
  const now = Date.UTC(2021, 1, 4), sourceStart = Date.UTC(2020, 11, 30, 16);
  const store = new MarketStore(":memory:", { now: () => now, identity: "calendar-day", sampleBuilder: simpleSample }); t.after(() => store.close());
  const a = { ...BTC_ASSET, assetId: "local-day-fixture", name: "日界夹具", dataSource: "fixture", dayBoundary: { timeZone: "Asia/Shanghai", openTime: "00:00", closeTime: "00:00", closeDayOffset: 1 } };
  const declared = Array.from({ length: 34 }, (_, i) => ({ startMs: sourceStart + i * DAY_MS, endMs: sourceStart + (i + 1) * DAY_MS }));
  store.importData({ asset: a, birthRecords: [{ ...BTC_BIRTH, birthDate: "1980-01-01", source: "隔离夹具" }], sessions: declared, bars: declared.map((s, i) => bar(s, 100 * 1.02 ** i)) });
  const v = store.variants(a.assetId).find(v => v.gender === "female"), engine = fixtureEngine(store);
  const from = Date.UTC(2021, 0, 15), to = Date.UTC(2021, 0, 16), expectedStart = Date.UTC(2021, 0, 14, 16);
  const prepared = store.startManualModel(v, from, to, "1d"); assert.equal(prepared.model.experienceByInterval["1d"].firstMs, expectedStart); assert.equal(store.currentModel(v, "1d"), null);
  const handler = createHandler({ store, enqueue: (type, p) => engine.enqueue(type, p) });
  const response = await request(handler, `/api/market/bars?assetId=${a.assetId}&variantId=${encodeURIComponent(v.variantId)}&from=${from}&to=${to}&interval=1d`);
  assert.equal(response.status, 200); assert.equal(response.body.data.length, 1); assert.equal(response.body.data[0].calendarDay, "2021-01-15"); assert.equal(response.body.data[0].referenceMs, expectedStart);
  engine.enqueue("learn", { assetId: a.assetId, variantId: v.variantId, interval: "1d", from, to }); let steps = 0; while (engine.hasPending()) { await learningStep(engine); assert.ok(++steps < 10); }
  const model = store.currentModel(v, "1d"), records = store.results(v.variantId, { interval: "1d", from, to }).rows;
  assert.equal(model.step, 1); assert.equal(model.experienceByInterval["1d"].firstMs, expectedStart); assert.equal(records.length, 1); assert.equal(records[0].day, "2021-01-15");
  const dir = mkdtempSync(join(tmpdir(), "market-calendar-csv-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = fixtureEngine(store, { dataDir: dir }).saveCsv(a.assetId, { interval: "1d", from, to });
  const csv = readFileSync(files[0], "utf8"); assert.equal(csv.trim().split("\r\n").length, 2); assert.ok(csv.includes("2021-01-14T16:00:00.000Z") && csv.includes('"2021-01-15"'));
});

// 持续学习正式回归：复用原学习器，独立数值对照，不访问真实服务或行情源。
const feedbackAt = n => FIRST_BTC + n * DAY_MS;
const manualPayload = (v, from, to, interval = "1d") => ({ assetId: v.assetId, variantId: v.variantId, interval, from, to });
// 每次调用沿实际队列推进；计算与提交边界由隔离消息夹具保留。
async function learningStep(engine, now = engine.store.now()) {
  return engine.runOne(now);
}

async function finishJobs(engine) {
  let turns = 0;
  while (engine.hasPending()) { await learningStep(engine); assert.ok(++turns < 2000, "人工批次未收敛"); }
}

async function learnRange(engine, v, from, to, interval = "1d") {
  const job = engine.enqueue("learn", manualPayload(v, from, to, interval));
  await learningStep(engine);
  const prepared = engine.store.savedJob(job.id);
  await finishJobs(engine);
  assert.equal(engine.store.savedJob(job.id), null);
  assert.equal(engine.store.currentModel(v, interval).status, "READY");
  return prepared;
}

test("A08 日月独立READY、同周期继承，升级保留最新模型与合法样本", async t => {
  const {store:source,rows,now,payload}=monthlySetup(t),dir=mkdtempSync(join(tmpdir(),"market-period-index-")); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"market.sqlite"),options={identity:"continuous-month",sampleBuilder:simpleSample,now:()=>now}; let store=new MarketStore(path,options); t.after(()=>store.close());
  store.importData({asset:BITSTAMP_ASSET,birthRecords:[BTC_BIRTH],sessions:source.sessions(PUBLIC_BTC_ID),bars:rows});
  const v=store.variants(PUBLIC_BTC_ID).find(v=>v.gender==="female"),engine=fixtureEngine(store);
  await learnRange(engine,v,payload.from,payload.to,"1M"); const initialMonth=store.currentModel(v,"1M");
  await learnRange(engine,v,Date.UTC(2021,1,10),Date.UTC(2021,1,12)); const daily=store.currentModel(v,"1d");
  assert.equal(daily.step,2);assert.notEqual(daily.identity,initialMonth.identity);assert.deepEqual(store.currentModel(v,"1M"),initialMonth);
  await learnRange(engine,v,Date.UTC(2021,2,6),Date.UTC(2021,3,5),"1M");const month=store.currentModel(v,"1M");
  assert.equal(month.step,3);assert.equal(month.counts.female,3);assert.deepEqual(store.currentModel(v,"1d"),daily);
  assert.equal(store.prediction(v,month.generation,Date.UTC(2021,2,6),"1M").p,predict(initialMonth,simpleSample(v)).p);
  store.db.exec("DROP INDEX current_period_model;CREATE INDEX ready_model ON models(variantId,interval);PRAGMA user_version=4");
  store.saveModel({...initialMonth,generation:0});
  store.db.prepare("INSERT INTO samples SELECT variantId,0,interval,startMs,data,label,processed,inputIdentity FROM samples WHERE variantId=? AND interval='1M' ORDER BY startMs LIMIT 1").run(v.variantId);
  store.close();store=new MarketStore(path,options);
  assert.equal(store.db.prepare("PRAGMA user_version").get().user_version,5);assert.equal(store.db.prepare("SELECT count(*) n FROM models").get().n,2);
  assert.equal(store.db.prepare("SELECT count(*) n FROM samples WHERE generation=0").get().n,0);
  assert.equal(store.db.prepare("SELECT sql FROM sqlite_master WHERE name='ready_model'").get(),undefined);
  assert.match(store.db.prepare("SELECT sql FROM sqlite_master WHERE name='current_period_model'").get().sql,/UNIQUE.*variantId,interval/);
  assert.deepEqual(store.currentModel(v,"1d"),daily);assert.equal(store.currentModel(v,"1M").step,3);
  await learnRange(fixtureEngine(store),v,Date.UTC(2020,11,8),Date.UTC(2021,0,6),"1M");const model=store.currentModel(v,"1M");
  assert.equal(model.step,4);assert.equal(model.generation,4);assert.deepEqual(store.currentModel(v,"1d"),daily);
  store.close();store=new MarketStore(path,options);fixtureEngine(store).pauseTrainingOnStart();assert.deepEqual(store.currentModel(v,"1M"),model);
});

test("A09/A10 价格更正后同identity的INVALID模型也拒绝继承，成交量不误伤", async t => {
  const {store,v,engine,payload,rows}=monthlySetup(t),at=Date.UTC(2021,1,10);
  await learnRange(engine,v,payload.from,payload.to,"1M");await learnRange(engine,v,at,at+DAY_MS);const old=store.currentModel(v, "1d"),b=rows.find(b=>b.startMs===Date.UTC(2021,1,3));
  store.importData({asset:BITSTAMP_ASSET,birthRecords:[],sessions:[],bars:[{...b,volume:b.volume+7}]});assert.deepEqual(store.currentModel(v, "1d"),old);
  store.importData({asset:BITSTAMP_ASSET,birthRecords:[],sessions:[],bars:[{...b,high:b.high*1.2,close:b.close*1.1}]});assert.equal(store.currentModel(v, "1d").status,"INVALID");assert.equal(store.currentModel(v, "1d").identity,store.modelIdentity(v, "1d"));
  const before=tableState(store);for(const interval of ["1d","1M"])assert.throws(()=>store.startManualModel(v,payload.from,payload.to,interval),/相容有效/);assert.equal(tableState(store),before);assert.equal(engine.pending().length,0);
});

test("A19 多组合准备失败和保存中故障均整体回滚，不留下半批模型", async t => {
  const {store,variants,clock}=setup(t),engine=fixtureEngine(store),payload={assetId:asset.assetId,variantId:"all",from:Date.UTC(2020,0,6),to:Date.UTC(2020,0,7)};
  const first=engine.enqueue("learn",payload),actual=store.actual;
  store.actual=(...args)=>args[3]?.variantId===variants[1].variantId?null:actual(...args);await learningStep(engine);store.actual=actual;
  assert.equal(store.savedJob(first.id).phase,"FAILED");assert.equal(store.db.prepare("SELECT COUNT(*) n FROM models").get().n,0);
  const save=store.saveModel;let calls=0;store.saveModel=function(m){save.call(this,m);if(++calls===2)throw Error("group-rollback");};
  const second=engine.enqueue("learn",payload,clock.value);await learningStep(engine);store.saveModel=save;
  assert.equal(calls,2);assert.match(store.savedJob(second.id).error,/group-rollback/);assert.equal(store.db.prepare("SELECT COUNT(*) n FROM models").get().n,0);assert.equal(store.db.prepare("SELECT COUNT(*) n FROM samples").get().n,0);
});

test("A16/A21 状态API明确日月摘要与固定批计数，不向页面传targets", async t => {
  const { store, v, engine } = returnSetup(t);
  const job = await learnRange(engine, v, feedbackAt(20), feedbackAt(23)), handler = createHandler({ store, enqueue: () => {} });
  const result = await request(handler, "/api/market/status"); assert.equal(result.body.data.learningVersion, 6);
  const asset = result.body.data.dataSources.find(a => a.assetId === v.assetId), variant = asset.variants.find(r => r.variantId === v.variantId);
  assert.equal(variant.models["1d"].experienceCount, 3); assert.equal(variant.models["1d"].experienceFrom, "2021-01-20"); assert.equal(variant.models["1M"], null); assert.equal(variant.models["1Y"], null);
  assert.ok(!result.body.data.jobs.some(j=>j.id===job.id));
  const active=engine.enqueue("learn",manualPayload(v,feedbackAt(23),feedbackAt(26)));await learningStep(engine);
  const live=await request(handler,"/api/market/status"),summary=live.body.data.jobs.find(j=>j.id===active.id);
  assert.equal(summary.interval,"1d");assert.equal(summary.variantId,v.variantId);assert.equal(summary.learning[v.variantId].totalCount,3);assert.equal(summary.learning[v.variantId].completedCount,0);assert.ok(!Object.hasOwn(summary.learning[v.variantId],"targets"));
});

test("A12 跨批周末从最新完成权重开始，批内反馈仍按真实下次开盘准入", async t => {
  const {store,variants}=setup(t),v=variants[0],engine=fixtureEngine(store);
  await learnRange(engine,v,Date.UTC(2020,0,3),Date.UTC(2020,0,4));const first=store.currentModel(v, "1d");
  await learnRange(engine,v,Date.UTC(2020,0,6),Date.UTC(2020,0,7));assert.equal(store.prediction(v,2,sessions[2].startMs).p,predict(first,simpleSample(v)).p);
  const label=JSON.parse(store.db.prepare("SELECT label FROM samples WHERE variantId=? AND interval='1d' ORDER BY startMs LIMIT 1").get(v.variantId).label);assert.equal(label.feedbackAt,sessions[2].startMs);
  store.db.prepare("DELETE FROM sessions WHERE assetId=? AND startMs=?").run(v.assetId,sessions[4].startMs);const second=store.currentModel(v, "1d");
  await learnRange(engine,v,Date.UTC(2020,0,7),Date.UTC(2020,0,8));assert.equal(store.prediction(v,3,sessions[3].startMs).p,predict(second,simpleSample(v)).p);assert.deepEqual(experienceStarts(store,v),sessions.slice(1,4).map(s=>s.startMs));assert.equal(store.currentModel(v, "1d").status,"READY");
});

// K系列对应《优化方案2》的A01—A15；不改变既有学习裁判。
const businessTables = ["assets", "birth_variants", "bars", "sessions", "samples", "models", "predictions", "run_state"];
const tableState = store => JSON.stringify(businessTables.map(table => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
function verificationSample(v, startMs, endMs, day, interval = "1d") {
  const timing = { interval, day, startMs, endMs, referenceMs: Date.parse(day + "T00:00:00Z"), offsetMinutes: 0,
    natal: ["庚申", "戊子", "癸酉", "丁巳"], transit: [{ layer: "year", label: "流年", ganZhi: "庚子" }, { layer: "month", label: "流月", ganZhi: "己丑" }, ...(interval === "1d" ? [{ layer: "day", label: "流日", ganZhi: "甲辰" }] : [])] };
  if (interval === "1M") timing.segments = [{ ...timing }];
  return { ...simpleSample(v), timing };
}
function verifyPath(v, startMs, interval = "1d") {
  return "/api/market/verification?" + new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, interval, startMs: String(startMs) });
}
function fixtureScore(key, score) {
  return { featureKeys: [key], featureInfo: { [key]: { family: "relation",benefitSign:0, text: "实际关系", support: [] } },
    booster: { iterations: 1, trees: [{ feature: 0, threshold: .5, value: score / 2, left: { value: 0 }, right: { value: score } }] } };
}

function readyForView(store, v, interval = "1d", status = "READY") {
  const m = { ...newModel(), variantId: v.variantId, generation: store.nextGeneration(v), interval, status, identity: store.modelIdentity(v, interval), firstMs: sessions[1].startMs, evalFrom: "2020-01-01", step: 2, ...fixtureScore(v.gender, .8), counts: { [v.gender]: 2 } };
  return saveSharedFixture(store, v, m, interval);
}

function saveSharedFixture(store, v, value, interval) {
  const { firstMs, evalFrom, ...data } = value;
  const state = { processedCount: data.step, updateCount: data.step, skippedAmplitude: 0, firstMs, evalFrom,
    lastProcessedSession: data.lastProcessedSession, lastTrainedSession: data.lastTrainedSession };
  const model = { ...data, interval, firstMs, evalFrom, experienceVersion: 3, learningScope: "variant-period", resultComplete: true, trainingMode:"LIGHTGBM_ACCUMULATE_V2",manual:true,
    experienceByInterval: { [interval]: state } };
  store.saveModel(model); return model;
}

function learnedForAccuracy(store, v, interval = "1d", weight = .8) {
  const model = { ...newModel(), variantId: v.variantId, generation: store.nextGeneration(v), interval, status: "READY", identity: store.modelIdentity(v, interval),
    firstMs: sessions[0].startMs, evalFrom: "2099-01-01", step: 12, lastTrainedSession: sessions[2].startMs,
    ...fixtureScore(v.gender, weight), counts: { [v.gender]: 12 } };
  Object.assign(model, { learningScope: "variant-period", experienceVersion: 3, resultComplete: true, trainingMode: "LIGHTGBM_ACCUMULATE_V2", manual: true, replaySources: [], publicationRevision: 1,
    experienceByInterval: { [interval]: { processedCount: 12, updateCount: 12, skippedAmplitude: 0, firstMs: model.firstMs, evalFrom: model.evalFrom,
      lastProcessedSession: model.lastTrainedSession, lastTrainedSession: model.lastTrainedSession } } });
  store.saveModel(model); return model;
}

test("MA01 人工核对使用已学习权重，逐期重新构建且全库不写入", async t => {
  const { store, variants } = setup(t), v = variants[0], m = learnedForAccuracy(store, v);
  for (const period of store.sessions(v.assetId).slice(1, 4)) {
    const sample = cacheSample(store, v, m, period);
    store.putPrediction(store.snapshot(v, { ...m, ...newModel() }, { ...period, interval: "1d" }, sample, store.now()));
  }
  const before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
  let builds = 0;
  store.sampleBuilder = variant => { builds++; return simpleSample(variant); };
  store.ensureModel = store.putPrediction = store.saveModel = () => { throw Error("核对禁止写入"); };
  const result = await store.accuracy(v.assetId, v.variantId, "1d", Date.UTC(2020, 0, 3), Date.UTC(2020, 0, 8), v.assetId, v.variantId, "1d");
  assert.equal(result.rows.length, 3); assert.ok(result.rows.every(r => r.direction === 1));
  assert.ok(result.rows.every(r => r.direction === predict(m, simpleSample(v)).direction));
  assert.ok(result.rows.every(r => ["p", "z", "predictionClass", "magnitudeStatus", "magnitudeProbability", "contributions"].every(key => !(key in r))));
  for (const key of ["brier", "logloss", "alwaysUpAccuracy", "alwaysUpCoverage"]) assert.ok(!(key in result.metrics));
  assert.equal(result.metrics.accuracy, .5); assert.equal(result.metrics.flat, 1); assert.equal(result.model.step, 12);
  assert.equal(result.model.lastTrainedSession, m.lastTrainedSession); assert.ok(!("weights" in result.model));
  const handler = createHandler({ store, enqueue() { throw Error("核对禁止学习入队"); } });
  const q = new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, interval: "1d", from: Date.UTC(2020, 0, 3), to: Date.UTC(2020, 0, 8) });
  for (const [key, value] of Object.entries({ sourceAssetId: v.assetId, sourceVariantId: v.variantId, sourceInterval: "1d" })) q.set(key, value);
  const response = await request(handler, "/api/market/accuracy?" + q);
  assert.equal(response.status, 200); assert.deepEqual(response.body.data, result);
  assert.equal(builds, 6);
  assert.equal(tableState(store), before); assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
});

test("MA06 日月核对不读取幅度模型或关系说明，预测方向和日期与完整预测相同", async t => {
  const dates = Array.from({ length: 42 }, (_, i) => session(new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10)));
  const { store, variants } = setup(t, { dates, prices: dates.map((_, i) => 10 + i), now: dates.at(-1).endMs + 1 }), v = variants[0];
  const model = learnedForAccuracy(store, v), original = store.currentModel.bind(store), build = store.sampleBuilder;
  const full = predictMarket(model, simpleSample(v));
  const forbidden = () => { throw Error("方向核对不得计算幅度或关系说明"); };
  for (const key of ["magnitude", "featureInfo", "counts"]) Object.defineProperty(model, key, { get: forbidden });
  store.currentModel = (variant, interval, options) => options?.summaryOnly ? original(variant, interval, options) : model;
  store.sampleBuilder = (...args) => {
    const sample = build(...args);
    for (const f of sample.features) for (const key of ["text", "support", "status", "trace", "descriptor"]) Object.defineProperty(f, key, { get: forbidden });
    return sample;
  };
  const before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
  for (const interval of ["1d", "1M"]) {
    const from = Date.UTC(2020, 0, 1), to = Date.UTC(2020, 1, 12);
    const result = await store.accuracy(v.assetId, v.variantId, interval, from, to, v.assetId, v.variantId, "1d");
    const periods = store.modelSessions(v, { interval }).filter(p => Date.parse(p.day + "T00:00:00Z") >= from
      && Date.parse(p.day + "T00:00:00Z") < to && p.endMs <= store.now() && (interval !== "1M" || p.endMs <= to));
    assert.deepEqual(result.rows.map(r => [r.day, r.startMs, r.endMs]), periods.map(p => [p.day, p.startMs, p.endMs]));
    assert.ok(result.rows.some(r => r.actual));
    assert.ok(result.rows.filter(r => r.actual).every(r => r.direction === full.direction));
  }
  assert.equal(tableState(store), before); assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
});

test("MA02 未学习、零更新、失效、整合或错身份拒绝核对，不回退初始模型", async t => {
  const { store, variants } = setup(t), v = variants[0];
  let builds = 0; store.sampleBuilder = () => { builds++; throw Error("未学习不可构建预测"); };
  const args = [v.assetId, v.variantId, "1d", Date.UTC(2020, 0, 3), Date.UTC(2020, 0, 8)];
  await assert.rejects(store.accuracy(...args, ...args.slice(0, 3)), /尚无可用的已学习模型/);
  const base = learnedForAccuracy(store, v);
  for (const patch of [{ step: 0 }, { lastTrainedSession: null }, { status: "INVALID" }, { identity: "wrong" }, { status: "BUILDING", replaySources: [1] },
    { status: "STOPPED", resultComplete: true }, { status: "STOPPED", resultComplete: false, identity: "wrong" },
    { status: "STOPPED", resultComplete: false, replaySources: [1] }, { status: "STOPPED", resultComplete: false, step: 0 },
    { status: "STOPPED", resultComplete: false, lastTrainedSession: null }]) {
    store.saveModel({ ...base, ...patch }); await assert.rejects(store.accuracy(...args, ...args.slice(0, 3)), /尚无可用的已学习模型/);
  }
  store.saveModel({ ...base });
  // 完成模型缺行情的首期不调用构建器。
  const r = await store.accuracy(v.assetId, v.variantId, "1d", Date.UTC(2020, 0, 2), Date.UTC(2020, 0, 3), v.assetId, v.variantId, "1d");
  assert.equal(r.metrics.missing, 1); assert.equal(r.metrics.accuracy, null); assert.equal(builds, 0);
});

test("STOP01 停止后保留经验供日月预测、排盘、箭头和准确率只读使用，未完成档案不发布且新轮继承", async t => {
  const dates = Array.from({ length: 42 }, (_, i) => session(new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10)));
  const { store, variants } = setup(t, { dates, prices: dates.map((_, i) => 10 + i), now: dates.at(-1).endMs + 1, sampleBuilder: verificationSample });
  const v = variants[0], m = learnedForAccuracy(store, v), monthly = learnedForAccuracy(store, v, "1M"), from = Date.UTC(2020, 0, 1), to = Date.UTC(2020, 1, 12);
  const reference = new Map();
  for (const interval of ["1d", "1M"]) reference.set(interval, await store.accuracy(v.assetId, v.variantId, interval, from, to, v.assetId, v.variantId, interval));
  for (const model of [m, monthly]) store.saveModel({ ...model, status: "STOPPED", resultComplete: false });
  const period = store.sessions(v.assetId)[19];
  store.putPrediction(store.snapshot(v, m, { ...period, interval: "1d" }, verificationSample(v, period.startMs, period.endMs, period.day), store.now()));
  const before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
  for (const interval of ["1d", "1M"]) {
    const result = await store.accuracy(v.assetId, v.variantId, interval, from, to, v.assetId, v.variantId, interval);
    assert.equal(result.model.status, "STOPPED"); assert.equal(result.model.resultComplete, false);
    assert.deepEqual(result.rows, reference.get(interval).rows); assert.deepEqual(result.metrics, reference.get(interval).metrics);
    const forecast = store.forecastDate(v.assetId, v.variantId, interval, period.day);
    assert.equal(forecast.forecast.kind, "CURRENT"); assert.equal(forecast.forecast.result.direction, 1); assert.ok(forecast.panels.length);
    assert.ok(forecast.forecast.reason.includes("使用保留经验推演"));
    const verified = store.verification(v.assetId, v.variantId, interval, forecast.bar.startMs);
    assert.equal(verified.forecast.result.p, forecast.forecast.result.p);
  }
  const handler = createHandler({ store, enqueue() { throw Error("只读查看不得学习"); } }), items = [];
  for (const interval of ["1d", "1M"]) {
    const req = Readable.from([]); Object.assign(req, { url: "/api/market/directions?" + new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, interval, day: period.day }), method: "GET", headers: { host: "127.0.0.1:8788" } });
    await handler(req, { destroyed: false, headersSent: false, writeHead() { this.headersSent = true; }, write(line) { items.push(JSON.parse(line)); }, end() {} });
  }
  assert.equal(items.filter(item => item.key.startsWith("1d:")).length, 31);
  assert.equal(items.filter(item => item.key.startsWith("1M:")).length, 12);
  assert.equal(items.length, 43); assert.ok(items.every(item => item.direction === 1 && item.generation === ({ "1d": m, "1M": monthly })[item.key.split(":")[0]]?.generation));
  assert.equal(store.results(v.variantId, { allRows: true }).rows.length, 0);
  const next = store.startManualModel(v, Date.UTC(2020, 0, 20), Date.UTC(2020, 0, 21));
  assert.equal(next.model.status, "BUILDING"); assert.equal(next.model.resultComplete, false);
  assert.equal(next.model.step, m.step); assert.deepEqual(next.model.booster, m.booster); assert.deepEqual(next.model.counts, m.counts);
  assert.equal(tableState(store), before); assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
});

test("MA03 日月各用对应独立模型、整月边界、空范围及参数负路径", async t => {
  const dates = Array.from({ length: 42 }, (_, i) => session(new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10)));
  const { store, variants } = setup(t, { dates, prices: dates.map((_, i) => 10 + i), now: dates.at(-1).endMs + 1 }), v = variants[0];
  learnedForAccuracy(store, v); learnedForAccuracy(store, v, "1M", -.8);
  const from = Date.UTC(2020, 0, 1), to = Date.UTC(2020, 1, 12), before = tableState(store);
  const monthly = await store.accuracy(v.assetId, v.variantId, "1M", from, to, v.assetId, v.variantId, "1M");
  assert.equal(monthly.rows.length, 1); assert.equal(monthly.rows[0].direction, -1); assert.equal(monthly.metrics.accuracy, 0); assert.equal(monthly.model.generation, 2);
  assert.equal(monthly.rows[0].day, "2020-01-06"); assert.ok(monthly.rows.every(r => r.startMs >= from && r.endMs <= to));
  const daily = await store.accuracy(v.assetId, v.variantId, "1d", Date.UTC(2020, 0, 8), Date.UTC(2020, 0, 9), v.assetId, v.variantId, "1d");
  assert.equal(daily.rows[0].direction, 1); assert.equal(daily.metrics.accuracy, 1); assert.equal(daily.model.generation, 1);
  assert.equal((await store.accuracy(v.assetId, v.variantId, "1M", Date.UTC(2020, 0, 8), to, v.assetId, v.variantId, "1M")).rows.length, 0);
  for (const args of [[v.assetId, v.variantId, "1w", from, to], [v.assetId, v.variantId, "1d", null, to], [v.assetId, v.variantId, "1d", to, from], [v.assetId, v.variantId, "1d", from + 1, to], [v.assetId, "wrong", "1d", from, to]]) await assert.rejects(store.accuracy(...args, ...args.slice(0, 3)));
  assert.equal(tableState(store), before);
});

test("MA04 一轮固定启动模型，不随中途新提交权重改变，取消停止计算", async t => {
  const { store, variants } = setup(t), v = variants[0], m = learnedForAccuracy(store, v);
  let calls = 0;
  store.sampleBuilder = (...args) => { calls++; if (calls === 1) store.saveModel({ ...m, ...fixtureScore(v.gender, -.8), step: 13 }); return simpleSample(...args); };
  const args = [v.assetId, v.variantId, "1d", Date.UTC(2020, 0, 3), Date.UTC(2020, 0, 8)];
  const first = await store.accuracy(...args, ...args.slice(0, 3)); assert.ok(first.rows.every(r => r.direction === 1)); assert.equal(first.model.step, 12);
  const second = await store.accuracy(...args, ...args.slice(0, 3)); assert.ok(second.rows.every(r => r.direction === -1)); assert.equal(second.model.step, 13);
  const before = calls; assert.equal(await store.accuracy(...args, ...args.slice(0, 3), () => true), null); assert.equal(calls, before);
});

test("MA05 文件库只读核对线程、完整39期、HTTP负路径与取消", { timeout: 300000 }, async t => {
  const { createServer } = await import("node:http");
  const dir = mkdtempSync(join(tmpdir(), "accuracy-reader-")), path = join(dir, "market.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dates = Array.from({ length: 42 }, (_, i) => session(new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10)));
  const { store, variants } = setup(t, { path, dates, prices: dates.map((_, i) => i + 10), now: dates.at(-1).endMs + 1 });
  const v = variants[0], m = learnedForAccuracy(store, v);
  for (const period of store.sessions(v.assetId).slice(1, 40)) cacheSample(store, v, m, period);
  const before = tableState(store), server = createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const handler = createHandler({ store, origin, enqueue() { throw Error("核对禁止入队"); } });
  const q = new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, interval: "1d", from: Date.UTC(2020, 0, 2), to: Date.UTC(2020, 1, 10) });
  for (const [key, value] of Object.entries({ sourceAssetId: v.assetId, sourceVariantId: v.variantId, sourceInterval: "1d" })) q.set(key, value);
  const expected = store.sessions(v.assetId).slice(1, 40).map(period => ({ day: period.day, startMs: period.startMs, endMs: period.endMs,
    ...(({ direction, featureCount }) => ({ direction, featureCount }))(predict(m, buildPeriodMarketSample(v, period.startMs, period.endMs, period.day, "1d"), { explain: false })),
    actual: store.priceActual(v.assetId, period.startMs, "1d", v) }));
  const responsePromise = fetch(origin + "/api/market/accuracy?" + q);
  const start = performance.now(); assert.equal((await fetch(origin + "/market.html")).status, 200); assert.ok(performance.now() - start < 1500);
  const response = await responsePromise; assert.equal(response.status, 200);
  const result = (await response.json()).data; assert.equal(result.rows.length, 39); assert.deepEqual(result.rows, expected); assert.deepEqual(result.metrics, predictionMetrics(expected, { directionOnly: true })); assert.equal(result.model.step, 12);
  q.set("interval", "bad"); assert.equal((await fetch(origin + "/api/market/accuracy?" + q)).status, 400);
  q.set("interval", "1M"); const sharedMonth=await fetch(origin + "/api/market/accuracy?" + q); assert.equal(sharedMonth.status, 200); assert.equal((await sharedMonth.json()).data.model.generation,m.generation);
  q.set("interval", "1d"); const controller = new AbortController();
  const cancelled = fetch(origin + "/api/market/accuracy?" + q, { signal: controller.signal }); controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(tableState(store), before);
});

test("K03/K05/K06/K14 单根参数、未学习分支及失败均只读且不读取features", async t => {
  let calls = 0;
  const { store, variants } = setup(t, { sampleBuilder: (...args) => {
    calls++; const sample = verificationSample(...args); Object.defineProperty(sample, "features", { get() { throw Error("未学习不得预测"); } }); return sample;
  } });
  const v = variants[0], handler = createHandler({ store, enqueue() { throw Error("查看不得入队"); } });
  const before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
  const response = await request(handler, verifyPath(v, sessions[1].startMs));
  assert.equal(response.status, 200); assert.equal(response.body.data.forecast.kind, "UNTRAINED"); assert.equal(response.body.data.forecast.result, null); assert.equal(calls, 1);
  assert.equal(response.body.data.panels[0].panel.natalPillars.length, 4); assert.deepEqual(response.body.data.panels[0].panel.timePillars.map(p => p.stageKey), ["year", "month", "day"]);
  const params = new URLSearchParams(verifyPath(v, sessions[1].startMs).split("?")[1]);
  for (const key of ["assetId", "variantId", "interval", "startMs"]) {
    const p = new URLSearchParams(params); p.delete(key); assert.equal((await request(handler, "/api/market/verification?" + p)).status, 400, key);
  }
  for (const [key, value] of [["interval", "1w"], ["startMs", ""], ["startMs", "1.1"], ["startMs", "9007199254740992"], ["variantId", store.variants(BTC_ID)[0].variantId]]) {
    const p = new URLSearchParams(params); p.set(key, value); assert.equal((await request(handler, "/api/market/verification?" + p)).status, 400);
  }
  assert.equal((await request(handler, verifyPath(v, 1))).status, 404);
  for (const interval of ["1d", "1M", "1Y"]) for (const start of [Number.MAX_SAFE_INTEGER, Date.UTC(1599,11,31), Date.UTC(2312,0,1)]) {
    assert.equal((await request(handler, verifyPath(v, start, interval))).status, 400);
  }
  assert.equal(tableState(store), before); assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
  for (const status of ["BUILDING", "INVALID"]) { readyForView(store, v, "1d", status); const before = tableState(store); assert.equal(store.verification(v.assetId, v.variantId, "1d", sessions[1].startMs).forecast.kind, "UNTRAINED"); assert.equal(tableState(store), before); }
});

test("K03 本地合法日跨UTC年份时仍可核对，日界越界保持只读拒绝", async t => {
  const store = new MarketStore(":memory:", { now: () => Date.UTC(2312, 0, 4), sampleBuilder: verificationSample });
  t.after(() => store.close());
  const handler = createHandler({ store, enqueue() { throw Error("查看不得入队"); } });
  for (const [offset, timeZone, birthZone, hour] of [[480, "Etc/GMT-8", "Asia/Shanghai", 0], [-480, "Etc/GMT+8", "America/Los_Angeles", 20]]) {
    const a = { ...asset, assetId: `boundary-${offset}`, dayBoundary: { timeZone, openTime: `${String(hour).padStart(2, "0")}:00`, closeTime: `${String(hour).padStart(2, "0")}:00`, closeDayOffset: 1 } };
    const days = ["1599-12-31", "1600-01-01", "1600-01-02", "2311-12-31", "2312-01-01"];
    const dates = days.map(day => { const startMs = Date.parse(day + "T00:00:00Z") + hour * 3600000 - offset * 60000; return { startMs, endMs: startMs + DAY_MS }; });
    store.importData({ asset: a, birthRecords: ["registration", "listing"].map(kind => ({ ...birth(kind), birthDate: "1600-01-01", birthTime: "00:00", timeZone: birthZone })),
      sessions: dates, bars: dates.map(s => bar(s)) });
    const v = store.variants(a.assetId).find(v => v.gender === "female"), before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
    for (const [i, day] of days.entries()) {
      const valid = day >= "1600-01-01" && day < "2312-01-01", response = await request(handler, verifyPath(v, dates[i].startMs));
      assert.equal(response.status, valid ? 200 : 400, `${timeZone} ${day}`);
      if (valid) {
        assert.equal(response.body.data.forecast.kind, "UNTRAINED");
        assert.equal(response.body.data.bar.startMs, dates[i].startMs);
        assert.equal(response.body.data.panels[0].panel.timePillars.at(-1).stageKey, "day");
        assert.equal(store.forecastDate(a.assetId, v.variantId, "1d", day, { calendar: false }).forecast.kind, "UNTRAINED");
      } else assert.throws(() => store.forecastDate(a.assetId, v.variantId, "1d", day, { calendar: false }), { status: 400 });
    }
    assert.equal(tableState(store), before);
    assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
  }
});

test("K04/K05/K06 冻结涨而完成模型跌时日/月排盘只用完成模型，归档不变", t => {
  const {store,variants}=setup(t,{sampleBuilder:verificationSample}),v=variants[0],s=store.sessions(v.assetId)[1],m=readyForView(store,v),sample=verificationSample(v,s.startMs,s.endMs,s.day);
  store.saveModel({...m,generation:0,experienceVersion:1,learningScope:undefined,status:"INVALID",interval:"1d"});
  store.putPrediction({...store.snapshot(v,m,{...s,interval:"1d"},sample,123),generation:0,actual:{y:1,change:.1}});
  const current={...m,...fixtureScore(v.gender,-.8)};store.saveModel(current);
  const monthModel={...readyForView(store,v,"1M"),...fixtureScore(v.gender,-.8)};store.saveModel(monthModel);
  const before=tableState(store),archive=store.prediction(v,0,s.startMs);
  const response=store.verification(v.assetId,v.variantId,"1d",s.startMs);assert.equal(response.forecast.kind,"CURRENT");assert.equal(response.forecast.result.direction,-1);assert.equal(response.forecast.result.generation,current.generation);assert.ok(archive.direction>0);assert.deepEqual(store.prediction(v,0,s.startMs),archive);
  const month=monthlyBars(store.bars(v.assetId),store.sessions(v.assetId),store.now(),false,0)[0];const monthly=store.verification(v.assetId,v.variantId,"1M",month.startMs);assert.equal(monthly.forecast.kind,"CURRENT");assert.equal(monthly.forecast.result.direction,-1);assert.equal(tableState(store),before);
  store.saveModel({...current,status:"BUILDING",resultComplete:false});const unfinished=store.forecastDate(v.assetId,v.variantId,"1d",s.day);assert.equal(unfinished.forecast.kind,"UNTRAINED");assert.equal(unfinished.forecast.result,null);assert.equal(unfinished.panels.length,1);
  store.importData({asset,birthRecords:[{...birth("registration"),birthTime:null}],sessions:[],bars:[]});const pending=store.variants(v.assetId).find(v=>!v.ready);assert.equal(store.verification(pending.assetId,pending.variantId,"1d",s.startMs).forecast.kind,"UNAVAILABLE");
});

test("K07/K08 真实日界、立春柱与交运整月分段保持原口径", t => {
  const now = Date.UTC(2022, 0, 1), store = new MarketStore(":memory:", { now: () => now }); t.after(() => store.close());
  const dates = [Date.UTC(2021, 1, 3), Date.UTC(2021, 1, 4), Date.UTC(2018, 2, 6), Date.UTC(2018, 3, 5)].map(startMs => ({ startMs, endMs: startMs + DAY_MS }));
  store.importData({ asset: BITSTAMP_ASSET, birthRecords: [BTC_BIRTH], sessions: dates, bars: dates.map(s => bar(s, 10, "bitstamp")) });
  const v = store.variants(PUBLIC_BTC_ID).find(v => v.gender === "female");
  for (const [d, expected] of [[3, ["癸亥", "庚子", "己丑", "壬午"]], [4, ["癸亥", "辛丑", "庚寅", "癸未"]]]) {
    const r = store.verification(PUBLIC_BTC_ID, v.variantId, "1d", Date.UTC(2021, 1, d));
    assert.deepEqual(r.panels[0].panel.timePillars.map(p => p.ganZhi), expected); assert.deepEqual(r.panels[0].panel.natalPillars.map(p => p.ganZhi), ["戊子", "甲子", "戊申", "辛酉"]);
  }
  const r = store.verification(PUBLIC_BTC_ID, v.variantId, "1M", Date.UTC(2018, 2, 6));
  assert.equal(r.panels.length, 2); assert.deepEqual(r.panels.map(p => [p.from, p.to]), [[Date.UTC(2018, 2, 6), Date.UTC(2018, 2, 25)], [Date.UTC(2018, 2, 25), Date.UTC(2018, 3, 6)]]);
  assert.ok(r.panels.every(p => !p.panel.timePillars.some(t => ["day", "hour"].includes(t.stageKey)))); assert.equal(r.bar.complete, false); assert.equal(r.chartFeedback, null);
  const a = { ...asset, assetId: "day-boundary", dayBoundary: { timeZone: "Asia/Shanghai", openTime: "00:00", closeTime: "00:00", closeDayOffset: 1 } };
  const s = { startMs: Date.UTC(2021, 0, 14, 16), endMs: Date.UTC(2021, 0, 15, 16) };
  store.importData({ asset: a, birthRecords: [birth("registration")], sessions: [s], bars: [bar(s)] });
  const nv = store.variants(a.assetId).find(v => v.ready), day = store.verification(a.assetId, nv.variantId, "1d", s.startMs);
  assert.equal(day.bar.calendarDay, "2021-01-15"); assert.equal(day.panels[0].referenceMs, Date.UTC(2021, 0, 15));
});

test("K09/K13 导入删除、assets防绕行、旧任务失败及正常资料入库", async t => {
  const { store, variants, clock } = setup(t), engine = fixtureEngine(store), handler = createHandler({ store, enqueue: (type, body) => engine.enqueue(type, body) });
  const before = tableState(store), payload = { asset, birthRecords: [], bars: [], sessions: [] };
  assert.equal((await request(handler, "/api/market/import", { method: "POST", body: payload })).status, 404);
  for (const key of ["bars", "sessions"]) for (const value of [null, false, {}, "", [sessions[0]]]) {
    assert.equal((await request(handler, "/api/market/assets", { method: "POST", body: { ...payload, [key]: value } })).status, 400);
    assert.throws(() => engine.enqueue("assets", { ...payload, [key]: value }), /人工行情导入已移除/);
  }
  for (const type of ["import", "unknown"]) assert.throws(() => engine.enqueue(type, payload), /人工行情导入已移除/);
  assert.equal(tableState(store), before);
  const legacy = { id: "old-import", job: "import", type: "import", assetId: "fixture", phase: "APPLY", payload: { ...payload, bars: [bar(sessions[0], 99)] }, createdAt: clock.value, updatedAt: clock.value, day: "old-import" };
  store.saveJob(legacy); await learningStep(engine); assert.equal(engine.job("fixture", "import", "old-import").phase, "FAILED"); assert.match(engine.job("fixture", "import", "old-import").error, /人工行情导入已移除/); assert.equal(store.bar("fixture", sessions[0].startMs).close, 10);
  const response = await request(handler, "/api/market/assets", { method: "POST", body: payload }); assert.equal(response.status, 202); await learningStep(engine); assert.equal(store.variants("fixture").length, variants.length);
  const vendor = await request(handler, "/assets/lightweight-charts.standalone.production.js"); assert.equal(vendor.status, 200); assert.ok(vendor.headers["Content-Type"].startsWith("text/javascript")); assert.ok(vendor.body.includes("5.2.1"));
});


test("K14/K15 默认与WAL短只读快照、释放后计算、异常回滚", async t => {
  for (const journal of ["delete", "wal"]) {
    const dir = mkdtempSync(join(tmpdir(), "verification-snapshot-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "market.sqlite"), { store: writer, variants } = setup(t, { path, sampleBuilder: verificationSample });
    writer.db.exec(`PRAGMA journal_mode=${journal}; PRAGMA busy_timeout=0`);
    const reader = new MarketStore(path, { readOnly: true, identity: "offline", now: writer.now, sampleBuilder: verificationSample }); t.after(() => reader.close());
    const v = variants[0], s = sessions[1], oldName = writer.asset(v.assetId).name, oldClose = writer.bar(v.assetId, s.startMs).close;
    let committed = false, blocked = false, computed = false;
    const write = () => {
      writer.db.exec("BEGIN IMMEDIATE");
      try {
        writer.db.prepare("UPDATE assets SET data=json_set(data,'$.name','新版本') WHERE assetId=?").run(v.assetId);
        writer.db.prepare("UPDATE bars SET data=json_set(data,'$.close',10.5) WHERE assetId=? AND startMs=?").run(v.assetId, s.startMs);
        writer.db.exec("COMMIT"); committed = true;
      } catch (e) { writer.db.exec("ROLLBACK"); blocked = /locked|busy/i.test(e.message); if (!blocked) throw e; }
    };
    const originalAsset = reader.asset.bind(reader); let triggered = false;
    reader.asset = id => { const a = originalAsset(id); if (!triggered) { triggered = true; write(); } return a; };
    reader.sampleBuilder = (...args) => {
      reader.db.exec("BEGIN"); reader.db.exec("ROLLBACK"); // 若尚未COMMIT，此处必然失败。
      computed = true; return verificationSample(...args);
    };
    const changes = reader.db.prepare("SELECT total_changes() n").get().n;
    const response = reader.verification(v.assetId, v.variantId, "1d", s.startMs);
    assert.equal(response.asset.name, oldName); assert.equal(response.bar.close, oldClose); assert.equal(computed, true);
    assert.equal(committed, journal === "wal"); assert.equal(blocked, journal === "delete");
    if (!committed) write(); assert.equal(committed, true);
    const next = reader.verification(v.assetId, v.variantId, "1d", s.startMs); assert.equal(next.asset.name, "新版本"); assert.equal(next.bar.close, 10.5);
    const originalResults = reader.projectionContext; reader.projectionContext = () => { throw Error("受控读取失败"); };
    const handler = createHandler({ store: reader, enqueue() { throw Error("只读"); } });
    assert.equal((await request(handler, verifyPath(v, s.startMs))).status, 500);
    reader.projectionContext = originalResults;
    assert.equal((await request(handler, verifyPath(v, s.startMs))).status, 200);
    assert.equal(reader.db.prepare("SELECT total_changes() n").get().n, changes);
    assert.equal(reader.db.prepare("PRAGMA journal_mode").get().journal_mode, journal);
    assert.equal(reader.db.prepare("PRAGMA busy_timeout").get().timeout, 5000);
  }
});

test("FD01 无行情和未来日月均可只读推演，有行情保持原单根配对", t => {
  const { store, variants } = setup(t, { sampleBuilder: verificationSample }), v = variants[0];
  const daily = readyForView(store, v); store.saveModel({ ...daily, generation: 2, interval: "1M", identity: store.modelIdentity(v, "1M") });
  const before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
  for (const interval of ["1d", "1M"]) {
    const data = store.forecastDate(v.assetId, v.variantId, interval, "2027-01-15");
    assert.equal(data.bar, null); assert.equal(data.forecast.kind, "CURRENT"); assert.equal(data.forecast.result.direction, 1);
    assert.equal(data.calendar.sections[2].items.length, 12); assert.equal(data.calendar.sections[3].items.length, 31);
    assert.equal(data.target.referenceDay, "2027-01-15"); assert.equal(data.target.day, interval === "1M" ? "2027-01-06" : "2027-01-15");
    assert.ok(data.panels.every(p => !p.panel.timePillars.some(p => p.stageKey === "hour" || interval === "1M" && p.stageKey === "day")));
  }
  const data = store.forecastDate(v.assetId, v.variantId, "1d", "2020-01-03");
  assert.equal(data.bar.startMs, sessions[1].startMs);
  assert.equal(data.forecast.result.p, store.verification(v.assetId, v.variantId, "1d", sessions[1].startMs).forecast.result.p);
  assert.equal(tableState(store), before); assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
  for (const day of ["2027-02-30", "x", "2312-01-01", "1599-12-31"]) assert.throws(() => store.forecastDate(v.assetId, v.variantId, "1d", day));
  assert.throws(() => store.forecastDate(v.assetId, "other", "1d", "2027-01-15"));
});

test("FD02 未完成、失效、错身份和整合模型仅排盘，不回退旧完成或冻结方向", t => {
  const {store,variants}=setup(t,{sampleBuilder:verificationSample}),v=variants[0],m={...readyForView(store,v),step:10,lastTrainedSession:sessions[1].startMs};
  for(const patch of [{status:"BUILDING",resultComplete:false},{status:"READY",resultComplete:false},{status:"READY",replaySources:[1]},{status:"INVALID"},{identity:"wrong"}]){
    store.saveModel({...m,...patch});const before=tableState(store),view=store.forecastDate(v.assetId,v.variantId,"1d","2027-01-15");assert.equal(view.forecast.kind,"UNTRAINED");assert.equal(view.forecast.result,null);assert.equal(view.panels.length,1);assert.equal(tableState(store),before);
  }
});

test("FD03 流式方向与同日期结果相同，按所选周期返回31个流日，断开取消，全部只读", async t => {
  const { store, variants } = setup(t, { sampleBuilder: verificationSample }), v = variants[0];
  const daily = readyForView(store, v); store.saveModel({ ...daily, generation: 2, interval: "1M", identity: store.modelIdentity(v, "1M") });
  const handler = createHandler({ store, enqueue() { throw Error("禁止入队"); } });
  const path = "/api/market/directions?" + new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, day: "2027-01-15", interval: "1d" });
  const before = tableState(store), changes = store.db.prepare("SELECT total_changes() n").get().n;
  for (const cancel of [false, true]) {
    const req = Readable.from([]); Object.assign(req, { url: path, method: "GET", headers: { host: "127.0.0.1:8788" } });
    const items = []; let status;
    const res = { destroyed: false, headersSent: false, writeHead(s) { status = s; this.headersSent = true; }, write(line) { items.push(JSON.parse(line)); if (cancel && items.length === 3) this.destroyed = true; }, end() {} };
    await handler(req, res); assert.equal(status, 200); assert.equal(items.length, cancel ? 3 : 31);
    assert.ok(items.every(i => i.direction === 1)); assert.equal(new Set(items.map(i => i.key)).size, items.length);
  }
  assert.equal(tableState(store), before); assert.equal(store.db.prepare("SELECT total_changes() n").get().n, changes);
  const q = new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, day: "2027-01-15", interval: "1d" });
  assert.equal((await request(handler, "/api/market/forecast?" + q)).body.data.forecast.result.direction, 1);
});

test("FD04 文件库方向线程不阻塞HTTP，取消后结束且不写库", { timeout: 20000 }, async t => {
  const { createServer } = await import("node:http");
  const dir = mkdtempSync(join(tmpdir(), "date-directions-")), path = join(dir, "market.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, variants } = setup(t, { path, sampleBuilder: verificationSample }), v = variants[0];
  const m = readyForView(store, v); store.saveModel({ ...m, generation: 2, interval: "1M", identity: store.modelIdentity(v, "1M") });
  const reader = new MarketStore(path, { readOnly: true, identity: store.identity }); t.after(() => reader.close());
  let handler;
  const server = createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  handler = createHandler({ store: reader, origin, enqueue() { throw Error("只读线程禁止入队"); } });
  const before = tableState(store), controller = new AbortController();
  const q = new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, day: "2027-01-15", interval: "1M" });
  const response = await fetch(origin + "/api/market/directions?" + q, { signal: controller.signal });
  assert.equal(response.status, 200);
  const start = performance.now(), health = await fetch(origin + "/market.html");
  assert.equal(health.status, 200); assert.ok(performance.now() - start < 1500, "主线程静态页面未及时响应");
  const chunk = await response.body.getReader().read();
  const line = JSON.parse(new TextDecoder().decode(chunk.value).trim().split("\n")[0]);
  assert.ok(line.key.startsWith("1M:")); assert.equal(line.kind, "CURRENT"); assert.equal(line.direction, 0);
  controller.abort();
  await new Promise(setImmediate);
  assert.equal(tableState(store), before); assert.equal(reader.db.prepare("SELECT total_changes() n").get().n, 0);
});

test("PER-S01 默认学习/推演构建器为唯一应期入口，注入契约保持", () => {
  const store = new MarketStore(":memory:"), injected = new MarketStore(":memory:", { sampleBuilder: simpleSample });
  try { assert.strictEqual(store.sampleBuilder, buildPeriodMarketSample); assert.strictEqual(injected.sampleBuilder, simpleSample); }
  finally { store.close(); injected.close(); }
});


test("SPEED-S01 批量核验与原逐期实绩完全相同，读取整段历史不随期数重复", t => {
  const { store, variants } = setup(t), v = variants[0];
  const periods = store.modelSessions(v, { interval: "1d" }).slice(1, -1);
  const before = tableState(store), originalActual = MarketStore.prototype.actual.bind(store);
  const expected = new Map(periods.map(p => [p.startMs, originalActual(v.assetId, p.startMs, "1d", v)]));
  let sessionsRead = 0, barsRead = 0;
  const readSessions = store.sessions.bind(store), readBars = store.bars.bind(store);
  store.sessions = (...args) => { sessionsRead++; return readSessions(...args); };
  store.bars = (...args) => { barsRead++; return readBars(...args); };
  store.actual = (...args) => { const result = originalActual(...args); assert.deepEqual(result, expected.get(args[1])); return result; };
  store.validateTrainingSessions(v, "1d", periods, store.now());
  assert.equal(sessionsRead, 1); assert.equal(barsRead, 1); assert.equal(tableState(store), before);
});

test("SPEED-S02 文件库排盘线程返回原日月排盘，负路径、HTTP响应与取消保持只读", { timeout: 20000 }, async t => {
  const { createServer } = await import("node:http");
  const dir = mkdtempSync(join(tmpdir(), "forecast-reader-")), path = join(dir, "market.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, variants } = setup(t, { path }), v = variants[0], before = tableState(store);
  let handler; const server = createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  handler = createHandler({ store, origin, enqueue() { throw Error("查看不得入队"); } });
  const q = new URLSearchParams({ assetId: v.assetId, variantId: v.variantId, interval: "1d", day: "2020-01-08" });
  const pending = fetch(origin + "/api/market/forecast?" + q);
  const start = performance.now(); assert.equal((await fetch(origin + "/market.html")).status, 200); assert.ok(performance.now() - start < 1000);
  const response = await pending; assert.equal(response.status, 200);
  const data = (await response.json()).data; assert.equal(data.forecast.kind, "UNTRAINED");
  assert.deepEqual(data.panels[0].panel.timePillars.map(p => p.stageKey), ["luck", "year", "month", "day"]);
  q.set("interval", "bad"); assert.equal((await fetch(origin + "/api/market/forecast?" + q)).status, 400);
  q.set("interval", "1M"); const controller = new AbortController();
  const cancelled = fetch(origin + "/api/market/forecast?" + q, { signal: controller.signal }); controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(tableState(store), before);
});

function fileLearning(t, name, sampleBuilder=simpleSample) {
  const dir=mkdtempSync(join(tmpdir(),name)),path=join(dir,"market.sqlite"),now=Date.UTC(2020,1,2),start=Date.UTC(2020,0,1);
  const store=new MarketStore(path,{now:()=>now,identity:"file-shared",sampleBuilder});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const dates=Array.from({length:31},(_,i)=>({startMs:start+i*DAY_MS,endMs:start+(i+1)*DAY_MS}));
  store.importData({asset,birthRecords:[birth("listing")],sessions:dates,bars:dates.map((s,i)=>bar(s,100+i))});
  return {store,dir,path,now,start,v:store.variants(asset.assetId).find(v=>v.kind==="listing"&&v.gender==="female"),engine:fixtureEngine(store)};
}


test("SP-T17 真实文件库长读超过5秒，实际学习仍可提交且读快照不变",{timeout:20000},async t=>{
  const {store,v,engine,path,start}=fileLearning(t,"shared-wal-reader-");
  assert.equal(store.db.prepare("PRAGMA journal_mode").get().journal_mode,"wal");
  const reader=new DatabaseSync(path,{readOnly:true});t.after(()=>reader.close());reader.exec("BEGIN");const before=reader.prepare("SELECT COUNT(*) n FROM models").get().n;
  engine.enqueue("learn",manualPayload(v,start+14*DAY_MS,start+17*DAY_MS));await new Promise(resolve=>setTimeout(resolve,5100));
  const at=performance.now();await finishJobs(engine);assert.ok(performance.now()-at<5000);assert.equal(store.currentModel(v, "1d").step,3);
  assert.equal(reader.prepare("SELECT COUNT(*) n FROM models").get().n,before);reader.exec("COMMIT");assert.ok(reader.prepare("SELECT COUNT(*) n FROM models").get().n>before);
  assert.equal(store.db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
});

test("SP-T18 COMMIT及pending读冲突均保持已提交状态，扩展BUSY可重试、LOCKED不吞掉",async t=>{
  const {store,v,engine}=returnSetup(t);const job=engine.enqueue("learn",manualPayload(v,feedbackAt(20),feedbackAt(22)));await learningStep(engine);
  const pending=engine.pending;engine.pending=()=>{throw Object.assign(Error("busy snapshot"),{errcode:517});};assert.equal(await engine.runOne(),false);
  assert.equal(store.currentModel(v,"1d").step,2);assert.equal(store.savedJob(job.id),null);engine.pending=pending;
  const committing=engine.enqueue("learn",manualPayload(v,feedbackAt(22),feedbackAt(23)));await learningStep(engine);const before=tableState(store);
  const exec=store.db.exec.bind(store.db);let once=true;store.db.exec=sql=>{if(sql==="COMMIT"&&once){once=false;throw Object.assign(Error("commit busy"),{errcode:5});}return exec(sql);};
  assert.equal(await learningStep(engine),false);assert.equal(tableState(store),before);assert.equal(store.db.isTransaction,false);store.db.exec=exec;await finishJobs(engine);
  assert.equal(store.savedJob(committing.id),null);assert.equal(store.currentModel(v,"1d").step,3);
  const next=engine.enqueue("learn",manualPayload(v,feedbackAt(23),feedbackAt(24)));await learningStep(engine);const save=store.saveModel;let locked=true;
  store.saveModel=function(...args){if(locked){locked=false;throw Object.assign(Error("database table is locked"),{errcode:6});}return save.apply(this,args);};await learningStep(engine);store.saveModel=save;
  assert.equal(store.savedJob(next.id).phase,"FAILED");assert.match(store.savedJob(next.id).error,/table is locked/);
  assert.equal(store.currentModel(v,"1d").step,3);assert.equal(store.currentModel(v,"1d").status,"STOPPED");
});

test("SP-T18 真实写线程BUSY重试、提交失败收尾及后续任务保持可用",{timeout:40000},async t=>{
  const {store,dir,path,start,v}=fileLearning(t,"shared-pump-busy-");
  for(const nth of [1,2,"commit"]) {
    const root=join(dir,"copy-"+nth);cpSync(ROOT,root,{recursive:true,filter:p=>!p.split(/[\/]/).some(part=>[".git","node_modules","runtime"].includes(part))});
    symlinkSync(join(ROOT,"runtime"),join(root,"runtime"),"dir");
    const script=join(root,"scripts/market-server.mjs"),source=readFileSync(script,"utf8"),marker="  engine.pauseTrainingOnStart();";
    const injected=nth==="commit"?'\n  const originalCommit=store.commitComputedBatch.bind(store);let injectedCommit=true;store.commitComputedBatch=batch=>{if(injectedCommit){injectedCommit=false;throw Object.assign(Error("injected commit LOCKED"),{errcode:6});}return originalCommit(batch);};'
      :'\n  const originalPending=engine.pending.bind(engine);let injectedCalls=0;engine.pending=()=>{if(++injectedCalls==='+nth+')throw Object.assign(Error("injected pending BUSY"),{errcode:5});return originalPending();};';
    assert.ok(source.includes(marker));writeFileSync(script,source.replace(marker,marker+injected));
    const isolatedPath=join(dir,"isolated-"+nth+".sqlite"),isolated=new MarketStore(isolatedPath,{identity:"file-shared",now:store.now});t.after(()=>isolated.close());isolated.importData({asset:store.asset(v.assetId),birthRecords:[v.record],sessions:store.sessions(v.assetId),bars:store.bars(v.assetId)});
    const worker=new Worker(pathToFileURL(script),{workerData:{dbPath:isolatedPath,stateDir:dir,dataDir:join(dir,"csv-"+nth)}});t.after(()=>worker.terminate());
    const messages=[];worker.on("message",message=>messages.push(message));await new Promise((resolve,reject)=>{worker.on("message",m=>{if(m.ready)resolve();});worker.once("error",reject);});
    const reply=new Promise((resolve,reject)=>{worker.on("message",m=>{if(m.id===nth)resolve(m);});worker.once("error",reject);});
    worker.postMessage({id:nth,type:"enqueue",kind:"learn",payload:manualPayload(v,start+14*DAY_MS,start+15*DAY_MS)});const response=await reply;assert.ok(!response.error);
    const deadline=performance.now()+15000;while(isolated.savedJob(response.result.id)!=null&&performance.now()<deadline){
      if(nth==="commit"&&isolated.savedJob(response.result.id)?.phase==="FAILED")break;
      assert.notEqual(isolated.savedJob(response.result.id)?.phase,"FAILED");await new Promise(resolve=>setTimeout(resolve,100));
    }
    if(nth==="commit") {
      assert.match(isolated.savedJob(response.result.id).error,/injected commit LOCKED/);assert.equal(isolated.currentModel(v,"1d").status,"STOPPED");
      assert.equal(isolated.db.prepare("SELECT count(*) n FROM samples").get().n,0);assert.ok(worker.threadId>0);
      const nextReply=new Promise((resolve,reject)=>{worker.on("message",m=>{if(m.id==="next")resolve(m);});worker.once("error",reject);});
      worker.postMessage({id:"next",type:"enqueue",kind:"learn",payload:manualPayload(v,start+15*DAY_MS,start+16*DAY_MS)});const next=await nextReply;assert.ok(!next.error);
      const until=performance.now()+15000;while(isolated.savedJob(next.result.id)!=null&&performance.now()<until){assert.notEqual(isolated.savedJob(next.result.id)?.phase,"FAILED");await new Promise(resolve=>setTimeout(resolve,100));}
      assert.equal(isolated.savedJob(next.result.id),null);assert.equal(isolated.currentModel(v,"1d").status,"READY");assert.equal(isolated.currentModel(v,"1d").step,1);
    } else {
      assert.equal(isolated.savedJob(response.result.id),null);assert.ok(messages.some(m=>m.databaseWait));assert.equal(isolated.currentModel(v, "1d").step,1);assert.equal(isolated.modelSummary(v, "1d").experienceCount,1);
    }
    await worker.terminate();
  }
});

// 本方案的升级、输入一致性及重复请求反例；复用原SQLite/人工批次设施。
test('AC-T09/T12 同缓存/冷构建的核对、非UTC日K与方向一致，错period重建且只读', async t => {
  const {store,variants}=setup(t,{sampleBuilder:verificationSample}),v=variants[0],m=learnedForAccuracy(store,v,'1d',-.8),period=store.sessions(v.assetId)[1];
  cacheSample(store,v,m,period);const row=store.db.prepare('SELECT data FROM samples WHERE variantId=? AND generation=? AND startMs=?').get(v.variantId,m.generation,period.startMs);
  const bad=JSON.parse(gunzipSync(row.data));bad.period.endMs++;store.db.prepare('UPDATE samples SET data=? WHERE variantId=?').run(gzipSync(JSON.stringify(bad)),v.variantId);
  const before=tableState(store),changes=store.db.prepare('SELECT total_changes() n').get().n;
  const verify=store.verification(v.assetId,v.variantId,'1d',period.startMs),forecast=store.forecastDate(v.assetId,v.variantId,'1d',period.day),accuracy=await store.accuracy(v.assetId, v.variantId, '1d', Date.UTC(2020,0,3), Date.UTC(2020,0,4), v.assetId, v.variantId, '1d');
  for(const result of [forecast.forecast.result,accuracy.rows[0]]){assert.equal(result.direction,verify.forecast.result.direction);assert.equal(result.startMs,period.startMs);}
  assert.ok(Math.abs(forecast.forecast.result.p-verify.forecast.result.p)<=1e-12);assert.ok(Math.abs(forecast.forecast.result.z-verify.forecast.result.z)<=1e-12);
  const handler=createHandler({store,enqueue(){throw Error('只读');}}),items=[];
  const req=Readable.from([]);Object.assign(req,{url:'/api/market/directions?'+new URLSearchParams({assetId:v.assetId,variantId:v.variantId,day:period.day,interval:'1d'}),method:'GET',headers:{host:'127.0.0.1:8788'}});
  const res={destroyed:false,headersSent:false,writeHead(){this.headersSent=true;},write(line){items.push(JSON.parse(line));},end(){}};
  await handler(req,res);const arrow=items.find(r=>r.key==='1d:'+period.day);assert.equal(arrow.direction,-1);assert.equal(arrow.generation,m.generation);assert.equal(arrow.p,verify.forecast.result.p);assert.equal(arrow.z,verify.forecast.result.z);
  assert.equal(tableState(store),before);assert.equal(store.db.prepare('SELECT total_changes() n').get().n,changes);
});

test('AC-T11 内存方向流中途发布新代，有行情与未来分支仍固定旧完成模型', async t => {
  const {store,variants}=setup(t,{sampleBuilder:verificationSample}),v=variants[0],m=learnedForAccuracy(store,v),items=[];
  const handler=createHandler({store,enqueue(){throw Error('只读');}}),req=Readable.from([]);Object.assign(req,{url:'/api/market/directions?'+new URLSearchParams({assetId:v.assetId,variantId:v.variantId,day:'2020-01-03',interval:'1d'}),method:'GET',headers:{host:'127.0.0.1:8788'}});
  const res={destroyed:false,headersSent:false,writeHead(){this.headersSent=true;},write(line){items.push(JSON.parse(line));if(items.length===1){store.saveModel({...m,status:'INVALID'});store.saveModel({...m,generation:2,...fixtureScore(v.gender,-.8)});}},end(){}};
  await handler(req,res);assert.equal(store.currentModel(v, "1d").generation,2);assert.ok(items.every(r=>r.generation===m.generation));assert.equal(items.find(r=>r.key==='1d:2020-01-03').direction,1);assert.equal(items.find(r=>r.key==='1d:2020-01-31').direction,1);
});

test('AC-T11 真实只读方向线程跨新代仍固定同一模型，有行情分支不得重新取当前代',{timeout:30000},async t=>{
  const {store,v,path}=fileLearning(t,'acc-direction-reader-',verificationSample),m=learnedForAccuracy(store,v),periods=store.sessions(v.assetId);
  for(const period of [periods[14],periods[15]])cacheSample(store,v,m,period);
  const keys=['1d:2020-01-15','1d:2027-01-15','1d:2020-01-16'],worker=new Worker(new URL('../../scripts/market-server.mjs',import.meta.url),{workerData:{role:'directions',dbPath:path,identity:store.identity,now:store.now(),assetId:v.assetId,variantId:v.variantId,interval:'1d',keys}});t.after(()=>worker.terminate());
  const items=[];await new Promise((resolve,reject)=>{worker.on('message',item=>{items.push(item);if(items.length===1){store.saveModel({...m,status:'INVALID'});store.saveModel({...m,generation:2,...fixtureScore(v.gender,-.8)});}});worker.once('error',reject);worker.once('exit',code=>code?reject(Error('reader exit '+code)):resolve());});
  assert.equal(items.length,3);assert.ok(items.every(r=>r.generation===m.generation));assert.equal(items[0].direction,1);assert.equal(items[2].direction,1);assert.equal(store.currentModel(v, "1d").generation,2);
});

test('AC-T15 反馈准入时间更正保持原失效机制，不能以同身份继续累计', async t=>{
  const {store,variants}=setup(t),v=variants[0],engine=fixtureEngine(store);await learnRange(engine,v,Date.UTC(2020,0,3),Date.UTC(2020,0,4));
  store.importData({asset,birthRecords:[],sessions:[session('2020-01-04')],bars:[]});assert.equal(store.currentModel(v, "1d").status,'INVALID');assert.equal(store.currentModel(v, "1d").identity,store.modelIdentity(v, "1d"));
  const before=tableState(store);assert.throws(()=>store.startManualModel(v,Date.UTC(2020,0,3),Date.UTC(2020,0,4)),/相容有效/);assert.equal(tableState(store),before);
});

const lcId = n => `10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const learningNumbers = m => Object.fromEntries(['booster','featureKeys','counts','step','experienceByInterval','skippedAmplitude','magnitude'].map(k=>[k,m[k]]));

test('LC-T04/T05/T06/T09/T10/T34 A后暂停可预测、原游标继续、发布版本与实际计时',async t=>{
  const {store,v,engine,now}=returnSetup(t,{end:120});let clock=now;store.now=()=>clock;
  await learnRange(engine,v,feedbackAt(20),feedbackAt(22));
  const first=engine.enqueue('learn',{...manualPayload(v,feedbackAt(22),feedbackAt(100)),rounds:5,requestId:lcId(4)});
  clock+=100000;await engine.runOne();assert.equal(store.savedJob(first.id).executionStartedAt,clock);await engine.runOne();
  const a=store.savedJob(first.id),numbers=learningNumbers(store.currentModel(v, "1d"));assert.equal(a.learning[v.variantId].completedCount,32);
  clock+=10000;const confirmation=engine.learningControl({action:'pause', all: true });assert.equal(confirmation.models[0].predictionReady,true);assert.equal(confirmation.models[0].status,'PAUSED');assert(!('weights'in confirmation.models[0]));const paused=store.savedJob(first.id),m=store.currentModel(v, "1d"),revision=m.publicationRevision;
  assert.equal(paused.elapsedMs,10000);assert.equal(paused.runningSince,null);assert.equal(m.status,'PAUSED');assert.equal(m.resultComplete,false);assert.deepEqual(learningNumbers(m),numbers);
  const before=tableState(store),changes=store.db.prepare('SELECT total_changes() n').get().n;
  const forecast=store.forecastDate(v.assetId,v.variantId,'1d','2021-01-25',{calendar:false,panels:false});assert.equal(forecast.forecast.kind,'CURRENT');assert.equal(forecast.forecast.model.publicationRevision,revision);assert.equal(forecast.forecast.model.predictionReady,true);
  const accuracy=await store.accuracy(v.assetId, v.variantId, '1d', feedbackAt(20), feedbackAt(22), v.assetId, v.variantId, '1d');assert.equal(accuracy.model.publicationRevision,revision);assert.equal(accuracy.model.status,'PAUSED');
  const summary=store.modelSummary(v, "1d");assert(!('identity'in summary));assert(!('weights'in summary));assert(!('weights'in summary.magnitude));assert(!('counts'in summary.magnitude));
  const stored=JSON.parse(store.db.prepare('SELECT summary FROM models WHERE variantId=? AND generation=?').get(v.variantId,m.generation).summary);assert(!('predictionReady'in stored));assert(!('publicationReason'in stored));
  assert.equal(tableState(store),before);assert.equal(store.db.prepare('SELECT total_changes() n').get().n,changes);
  clock+=3600000;engine.learningControl({action:'resume', all: true });assert.deepEqual(store.savedJob(first.id).learning,paused.learning);assert.equal(store.currentModel(v, "1d").publicationRevision,revision);assert.equal(store.modelSummary(v, "1d").predictionReady,true);await engine.runOne();assert.equal(store.modelSummary(v,"1d").predictionReady,false);
  clock+=20000;engine.learningControl({action:'pause', all: true });assert.equal(store.savedJob(first.id).elapsedMs,30000);assert.equal(store.currentModel(v, "1d").publicationRevision,revision+1);
  engine.learningControl({action:'resume', all: true });while(store.savedJob(first.id))await engine.runOne();assert.equal(store.savedJob(first.id),null);
  const done=store.currentModel(v, "1d");assert.equal(done.step,80);assert.equal(done.status,'READY');assert.equal(done.resultComplete,true);
  engine.learningControl({action:'pause', all: true });assert.equal(store.currentModel(v, "1d").publicationRevision,done.publicationRevision);assert.equal(store.currentModel(v, "1d").status,'READY');
});

test('LC-T15 活动索引只加载活动记录，包含新队列并保留原优先级与行顺序',async t=>{
  const {store,v,engine}=returnSetup(t),job={assetId:v.assetId,day:'test',type:'learn',reason:'manual',startedAt:1,updatedAt:1,payload:{}};
  store.transaction(()=>{for(let i=0;i<10000;i++)store.saveJob({...job,job:'done-'+i,id:'done-'+i,phase:'DONE'});});
  for(const [id,phase,reason]of [['q','QUEUED','manual'],['legacy','TRAIN','legacy'],['wait','WAIT_CONFIG','manual']])store.saveJob({...job,id,job:id,phase,reason});
  const original=store.db.prepare.bind(store.db),queries=[];store.db.prepare=sql=>{queries.push(sql);return original(sql);};
  assert.deepEqual(engine.pending(),[]);assert.deepEqual(engine.runnableLearning().map(({job})=>job.id),['q']);assert.equal(engine.hasPending(),true);store.db.prepare=original;
  const selected=queries.filter(q=>q.includes('INDEXED BY market_active_jobs'));assert.equal(selected.length,2);
  for(const query of selected){const plan=store.db.prepare('EXPLAIN QUERY PLAN '+query).all();assert(plan.some(p=>p.detail.includes('market_active_jobs')));}
});

test('LC-T17/T18/T38 单次日月反馈窗口只读一次日历和必要行情，与原实绩全部字段相等',t=>{
  for(const {store,v,interval,at}of [(()=>{const a=returnSetup(t);return {...a,interval:'1d',at:feedbackAt(20)};})(),(()=>{const a=monthlySetup(t);return {...a,interval:'1M',at:Date.UTC(2021,1,4)};})()]){
    const expected=store.actual(v.assetId,at,interval,v),unit=store.targetUnits(v,[{interval,startMs:at}])[0];let sessionsReads=0,barsReads=0,calendarCalls=0;const sessions=store.sessions.bind(store),bars=store.bars.bind(store),calendar=store.modelSessions.bind(store);
    store.sessions=(...args)=>{sessionsReads++;return sessions(...args);};store.bars=(...args)=>{barsReads++;assert(args[1]!=null&&args[2]!=null);return bars(...args);};store.modelSessions=(...args)=>{calendarCalls++;return calendar(...args);};
    const snapshot=store.feedbackSnapshot(v,interval,[unit]);assert.deepEqual(store.actual(v.assetId,at,interval,v,snapshot),expected);assert.equal(sessionsReads,1);assert.equal(barsReads,1);assert.equal(calendarCalls,1);
    if(interval==='1d')assert.equal(snapshot.bars.size,13);else assert(snapshot.bars.size>300);
    const earliest=expected.benchmark.periods[0];assert(snapshot.bars.has(interval==='1d'?earliest.startMs-DAY_MS:snapshot.monthPrevious.get(earliest.startMs).startMs));
    store.sessions=sessions;store.bars=bars;store.modelSessions=calendar;
  }
});

test('LC-T16 一百份正规归档未变时正文零读取，幅度更正及旧格式按原规则处理',t=>{
  const {store,v}=returnSetup(t),unit=store.targetUnits(v,[{interval:'1d',startMs:feedbackAt(20)}])[0],actual=store.actual(v.assetId,unit.startMs,'1d',v);
  const base={...predict(newModel(),simpleSample(v)),variantId:v.variantId,interval:'1d',startMs:unit.startMs,endMs:unit.endMs,day:unit.day,createdAt:1,returnWindow:11,actual};
  for(let generation=1;generation<=100;generation++)store.putPrediction({...base,generation,...(generation%2?{revisedActual:actual}:{})});
  const prepare=store.db.prepare.bind(store.db);let bodies=0;store.db.prepare=sql=>{if(sql.startsWith('SELECT data FROM predictions WHERE'))bodies++;return prepare(sql);};
  store.updatePredictionFeedback(v,unit,actual);assert.equal(bodies,0);
  const revised={...actual,strength:actual.strength*1.01};store.updatePredictionFeedback(v,unit,revised);assert.equal(bodies,100);
  for(const row of store.db.prepare('SELECT summary,data FROM predictions').all()){const p=JSON.parse(gunzipSync(row.data));assert.equal(p.p,base.p);assert.equal(p.createdAt,1);assert.deepEqual(p.revisedActual,revised);assert.deepEqual(JSON.parse(row.summary).revisedActual,revised);}
  bodies=0;store.updatePredictionFeedback(v,unit,revised);assert.equal(bodies,0);
  const price=store.priceActual(v.assetId,unit.startMs,'1d',v);for(let generation=101;generation<=103;generation++)store.putPrediction({...base,generation,returnWindow:undefined,actual:price});
  let prices=0;const readPrice=store.priceActual.bind(store);store.priceActual=(...args)=>{prices++;return readPrice(...args);};store.updatePredictionFeedback(v,unit,revised);assert.equal(bodies,3);assert.equal(prices,1);store.db.prepare=prepare;
});

test('LC-T04/T09/T10 COMMIT忙后暂停不重复反馈，重启只结算最后持久化活动时间',async t=>{
  const {store,v,engine,now}=returnSetup(t);let clock=now;store.now=()=>clock;
  const job=engine.enqueue('learn',{...manualPayload(v,feedbackAt(20),feedbackAt(21)),rounds:2,requestId:lcId(8)});await engine.runOne();clock+=10000;
  const before=tableState(store),exec=store.db.exec.bind(store.db);let fail=true;
  store.db.exec=sql=>{if(sql==='COMMIT'&&fail){fail=false;throw Object.assign(Error('commit BUSY'),{errcode:5});}return exec(sql);};
  assert.equal(await engine.runOne(),false);store.db.exec=exec;assert.equal(tableState(store),before);
  clock+=3600000;engine.pauseTrainingOnStart();assert.equal(store.savedJob(job.id).elapsedMs,0);assert.equal(store.currentModel(v, "1d").step,0);assert.equal(engine.pending().length,0);
  const cursor=structuredClone(store.savedJob(job.id).learning);clock+=3600000;engine.learningControl({action:'resume', all: true });assert.deepEqual(store.savedJob(job.id).learning,cursor);
  await engine.runOne();await engine.runOne();assert.equal(store.savedJob(job.id),null);assert.equal(store.currentModel(v, "1d").step,1);assert.equal(store.currentModel(v, "1d").magnitude.step,1);assert.equal(store.savedJob(job.id),null);
});

test('LC-T13/T33 全部组合轮次冻结出生版本，排队后资料修订不能默默换组合开学',async t=>{
  const {store,variants}=setup(t),engine=fixtureEngine(store),payload={assetId:asset.assetId,variantId:'all',interval:'1d',from:Date.UTC(2020,0,3),to:Date.UTC(2020,0,4),rounds:2,requestId:lcId(9)};
  const job=engine.enqueue('learn',payload);engine.learningControl({action:'pause', all: true });
  store.importData({asset,birthRecords:[{...birth('listing'),birthTime:'11:00'}],sessions:[],bars:[]});const before=tableState(store);
  assert.throws(()=>engine.learningControl({action:'resume', all: true }),/组合已更正/);assert.equal(tableState(store),before);assert.equal(store.savedJob(job.id).phase,'PAUSED');
});

test('LC-T18/T38 非UTC股票跨周末的日月窗口包含最早前收，缺前收不改原基准结果',t=>{
  const now=Date.UTC(2021,4,1),store=new MarketStore(':memory:',{now:()=>now,identity:'nonutc-feedback-window',sampleBuilder:simpleSample});t.after(()=>store.close());
  const stock={...asset,assetId:'nonutc-window',dayBoundary:{timeZone:'Asia/Shanghai',openTime:'09:30',closeTime:'15:00',closeDayOffset:0}};
  const dates=Array.from({length:486},(_,i)=>Date.UTC(2020,0,1+i)).filter(at=>![0,6].includes(new Date(at).getUTCDay())).map(at=>({startMs:at+90*60000,endMs:at+7*3600000}));
  store.importData({asset:stock,birthRecords:[{...birth('listing'),timeZone:'Asia/Shanghai'}],sessions:dates,bars:dates.map((s,i)=>bar(s,100+i%17))});
  const v=store.variants(stock.assetId).find(v=>v.ready&&v.gender==='female');
  for(const interval of ['1d','1M']){
    const unit=store.modelSessions(v,{interval}).find(s=>s.day==='2021-02-08'||interval==='1M'&&s.day==='2021-02-04');assert(unit);
    const expected=store.actual(v.assetId,unit.startMs,interval,v),snapshot=store.feedbackSnapshot(v,interval,[unit]);assert(expected);assert.deepEqual(store.actual(v.assetId,unit.startMs,interval,v,snapshot),expected);
    assert([...snapshot.bars.keys()].every(at=>at%DAY_MS===90*60000));
    const first=expected.benchmark.periods[0],prior=interval==='1d'?snapshot.previous.get(first.startMs):snapshot.monthPrevious.get(first.startMs);assert(prior&&snapshot.bars.has(prior.startMs));
    store.db.prepare('DELETE FROM bars WHERE assetId=? AND startMs=?').run(v.assetId,prior.startMs);
    const missing=store.actual(v.assetId,unit.startMs,interval,v);assert.deepEqual(store.actual(v.assetId,unit.startMs,interval,v,store.feedbackSnapshot(v,interval,[unit])),missing);
  }
});

test('UI-T02/T03 存量完成清理不删其他任务，提交凭据重启后仍去重',async t=>{
  const {store,v,engine,path,start,now}=fileLearning(t,'ui-completed-cleanup-'),payload={...manualPayload(v,start+14*DAY_MS,start+15*DAY_MS),requestId:lcId(92)};
  const accepted=engine.enqueue('learn',payload);await learningStep(engine);const prepared=store.savedJob(accepted.id);await finishJobs(engine);
  const complete=store.currentModel(v, "1d"),numbers=learningNumbers(complete);store.saveModel(complete);
  const historical={...prepared,phase:'DONE'};store.db.prepare('INSERT INTO run_state VALUES(?,?,?,?)').run(historical.assetId,historical.job,historical.day,JSON.stringify(historical));
  const other={...prepared,type:'update',job:'keep-update',id:'keep-update',phase:'DONE'};store.saveJob(other);
  const identity=store.identity;store.close();store.close=()=>{};const next=new MarketStore(path,{identity,now:()=>now,sampleBuilder:simpleSample});t.after(()=>next.close());
  assert.equal(next.savedJob(accepted.id),null);assert.deepEqual(next.savedJob(other.id),other);assert.deepEqual(learningNumbers(next.currentModel(v, "1d")),numbers);
  const again=fixtureEngine(next).enqueue('learn',payload);assert.equal(again.alreadyAccepted,true);assert.deepEqual(again.groupJobs,[]);
  const frozen=tableState(next);next.close();next.close=()=>{};const read=new MarketStore(path,{identity,readOnly:true});t.after(()=>read.close());assert.equal(tableState(read),frozen);assert.equal(read.db.prepare('SELECT total_changes() n').get().n,0);
});

function crossAccuracyFixture(t) {
  const from = Date.UTC(2019, 0, 1), count = 800;
  const dates = Array.from({ length: count }, (_, i) => ({ startMs: from + i * DAY_MS + 34200000, endMs: from + i * DAY_MS + 57600000 }));
  const f = setup(t, { dates, prices: dates.map((_, i) => 100 + i + (i % 2 ? 3 : 0)), now: from + count * DAY_MS });
  const targetAsset = { ...asset, assetId: 'cross-target', name: '目标品种', dataSource: 'target-feed' };
  f.store.importData({ asset: targetAsset, birthRecords: [{ ...birth('listing'), birthTime: '11:00', timeZone: 'Asia/Shanghai' },
    { ...birth('registration'), birthTime: null }], sessions: dates,
    bars: dates.map((s, i) => ({ ...bar(s, 500 - i / 5 + (i % 2 ? 2 : 0)), source: targetAsset.dataSource })) });
  const source = f.variants[0], target = f.store.variants(targetAsset.assetId).find(v => v.kind === 'listing' && v.gender === 'female');
  const models = {};
  for (const [interval, score] of [['1d', .8], ['1M', -.6], ['1Y', .4]]) {
    const m = learnedForAccuracy(f.store, source, interval, score);
    Object.assign(m, fixtureScore('signal', score), { counts: { signal: 12 } });
    m.booster.trees[0].left.value = -score; f.store.saveModel(m); models[interval] = m;
  }
  const build = (v, startMs) => ({ features: [{ key: 'signal', family: 'relation',benefitSign:0, x: Number((Math.floor(startMs / DAY_MS) + (v.assetId === targetAsset.assetId ? 1 : 0)) % 2 === 0) }] });
  const calls = [];
  f.store.sampleBuilder = (...args) => { calls.push({ args, inTransaction: f.store.db.isTransaction }); return build(...args); };
  return { ...f, source, target, models, build, calls, range: [Date.UTC(2020, 1, 1), Date.UTC(2021, 2, 1)] };
}

test('CROSS-V02/V03 三周期九交叉、目标无模型、来源及输入可区别且只读', async t => {
  const f = crossAccuracyFixture(t), before = tableState(f.store), changes = f.store.db.prepare('SELECT total_changes() n').get().n;
  const current = f.store.currentModel.bind(f.store); let reads = 0;
  f.store.currentModel = (v, interval, options) => { assert.equal(v.variantId, f.source.variantId); reads++; return current(v, interval, options); };
  f.store.sample = () => { throw Error('核对禁止读取已存样本'); };
  for (const sourceInterval of ['1d', '1M', '1Y']) for (const interval of ['1d', '1M', '1Y']) {
    f.calls.length = 0; reads = 0;
    const result = await f.store.accuracy(f.target.assetId, f.target.variantId, interval, ...f.range, f.source.assetId, f.source.variantId, sourceInterval);
    assert.equal(reads, 1); assert.ok(result.rows.length > 0); assert.equal(result.assetId, f.target.assetId); assert.equal(result.variantId, f.target.variantId);
    assert.equal(result.dataSource, 'target-feed'); assert.equal(result.modelSource.assetId, f.source.assetId); assert.equal(result.modelSource.interval, sourceInterval);
    assert.equal(result.model.generation, f.models[sourceInterval].generation); assert.equal(result.model.lastTrainedSession, f.models[sourceInterval].lastTrainedSession);
    const expected = result.rows.map(r => ({ ...r, ...(({ direction, featureCount }) => ({ direction, featureCount }))(predict(f.models[sourceInterval], f.build(f.target, r.startMs), { explain: false })) }));
    assert.deepEqual(result.rows, expected); assert.deepEqual(result.metrics, predictionMetrics(expected, { directionOnly: true }));
    assert.equal(f.calls.length, result.rows.filter(r => r.actual).length);
    assert.ok(f.calls.every(c => !c.inTransaction && c.args[0].variantId === f.target.variantId && c.args[4] === interval));
    assert.ok(result.rows.some(r => predict(f.models[sourceInterval], f.build(f.source, r.startMs), { explain: false }).direction !== r.direction), '目标输入不能换成来源输入');
    const other = sourceInterval === '1M' ? '1d' : '1M';
    assert.ok(result.rows.some(r => predict(f.models[other], f.build(f.target, r.startMs), { explain: false }).direction !== r.direction), '模型必须来自明确选择');
  }
  for (const [sourceInterval, interval] of [['1d', '1M'], ['1M', '1Y'], ['1Y', '1d']]) {
    const result = await f.store.accuracy(f.source.assetId, f.source.variantId, interval, ...f.range, f.source.assetId, f.source.variantId, sourceInterval);
    assert.equal(result.modelSource.interval, sourceInterval); assert.ok(result.rows.length);
  }
  assert.equal(tableState(f.store), before); assert.equal(f.store.db.prepare('SELECT total_changes() n').get().n, changes);
});

test('CROSS-V04 来源参数、归属、周期及暂停停止资格明确校验', async t => {
  const f = crossAccuracyFixture(t), args = [f.target.assetId, f.target.variantId, '1d', ...f.range, f.source.assetId, f.source.variantId, '1d'];
  const before = tableState(f.store), changes = f.store.db.prepare('SELECT total_changes() n').get().n;
  for (const index of [0, 1, 5, 6, 7]) for (const value of [null, '', '   ']) { const input = [...args]; input[index] = value; await assert.rejects(f.store.accuracy(...input)); }
  for (const [index, value] of [[5, 'missing'], [6, f.target.variantId], [1, f.source.variantId], [2, '1w'], [7, '1w']]) {
    const input = [...args]; input[index] = value; await assert.rejects(f.store.accuracy(...input));
  }
  const incomplete = f.store.variants(f.target.assetId).find(v => !v.ready);
  assert.ok(incomplete);
  const incompleteTarget = [...args]; incompleteTarget[1] = incomplete.variantId;
  await assert.rejects(f.store.accuracy(...incompleteTarget), /资料待补/);
  const incompleteSource = [...args]; incompleteSource[5] = f.target.assetId; incompleteSource[6] = incomplete.variantId;
  await assert.rejects(f.store.accuracy(...incompleteSource), /资料待补/);
  assert.equal(tableState(f.store), before); assert.equal(f.store.db.prepare('SELECT total_changes() n').get().n, changes);
  for (const status of ['PAUSED', 'STOPPED']) {
    for (const sourceInterval of ['1d', '1M', '1Y']) {
      f.store.saveModel({ ...f.models[sourceInterval], status, resultComplete: false });
      for (const interval of ['1d', '1M', '1Y']) {
        const input = [...args]; input[2] = interval; input[7] = sourceInterval;
        const result = await f.store.accuracy(...input);
        assert.equal(result.model.status, status); assert.equal(result.model.predictionReady, true);
        assert.equal(result.modelSource.interval, sourceInterval); assert.equal(result.interval, interval);
      }
    }
  }
});

test('CROSS-V11 每次重建、相容缓存不读取、缺实绩不构建、空输入及错误不保存', async t => {
  const f = crossAccuracyFixture(t), v = f.source, m = f.models['1d'], period = f.store.sessions(v.assetId)[2];
  const unit = f.store.targetUnits(v, [{ interval: '1d', startMs: period.startMs }])[0];
  const saved = { features: [{ key: 'signal', family: 'relation',benefitSign:0, x: 1 }], period: { interval: '1d', startMs: unit.startMs, endMs: unit.endMs, day: unit.day, feedbackAt: unit.feedbackAt } };
  f.store.db.prepare('INSERT INTO samples(variantId,generation,interval,startMs,data,inputIdentity) VALUES(?,?,?,?,?,?)').run(v.variantId, m.generation, '1d', period.startMs, gzipSync(JSON.stringify(saved)), m.identity);
  assert.deepEqual(f.store.sample(v, m, period.startMs, { interval: '1d', unit }), saved);
  let count = 0; f.store.sampleBuilder = () => { count++; assert.equal(f.store.db.isTransaction, false); return { features: [{ key: 'signal', family: 'relation',benefitSign:0, x: 0 }] }; };
  f.store.sample = () => { throw Error('不得读取缓存'); };
  const from = Date.parse(period.day + 'T00:00:00Z'), args = [v.assetId, v.variantId, '1d', from, from + DAY_MS, v.assetId, v.variantId, '1d'];
  const before = tableState(f.store), changes = f.store.db.prepare('SELECT total_changes() n').get().n;
  for (let i = 0; i < 2; i++) { const result = await f.store.accuracy(...args); assert.equal(result.rows[0].direction, -1); }
  assert.equal(count, 2);
  f.store.sampleBuilder = () => ({ features: [] }); const empty = await f.store.accuracy(...args); assert.equal(empty.metrics.accuracy, null); assert.equal(empty.metrics.empty, 1);
  for (const bad of [null, {}, { features: null }, { features: 'invalid' }]) { f.store.sampleBuilder = () => bad; await assert.rejects(f.store.accuracy(...args), /命理输入缺少特征/); }
  f.store.sampleBuilder = () => { throw Error('真实构建失败'); }; await assert.rejects(f.store.accuracy(...args), /真实构建失败/);
  let checks = 0; assert.equal(await f.store.accuracy(...args, () => ++checks > 0), null);
  const first = f.store.sessions(v.assetId)[0], firstFrom = Date.parse(first.day + 'T00:00:00Z');
  const missing = await f.store.accuracy(v.assetId, v.variantId, '1d', firstFrom, firstFrom + DAY_MS, v.assetId, v.variantId, '1d');
  assert.equal(missing.metrics.missing, 1);
  assert.equal(tableState(f.store), before); assert.equal(f.store.db.prepare('SELECT total_changes() n').get().n, changes);
});

test('CROSS-V05 真实只读worker已进入期次后终止，连接退出且业务内容不变', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cross-cancel-')), path = join(dir, 'market.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, variants } = setup(t, { path }), v = variants[0]; learnedForAccuracy(store, v);
  const before = tableState(store), gate = new SharedArrayBuffer(4);
  const args = [v.assetId, v.variantId, '1d', Date.UTC(2020, 0, 3), Date.UTC(2020, 0, 8), v.assetId, v.variantId, '1d'];
  const worker = new Worker(`const {DatabaseSync}=require('node:sqlite');const {parentPort,workerData}=require('node:worker_threads');const exec=DatabaseSync.prototype.exec;let commits=0;DatabaseSync.prototype.exec=function(sql){const value=exec.call(this,sql);if(sql==='COMMIT'&&++commits===2){parentPort.postMessage({enteredPeriod:true});Atomics.wait(new Int32Array(workerData.gate),0,0);}return value;};import(workerData.module);`, {
    eval: true, workerData: { role: 'accuracy', dbPath: path, identity: store.identity, now: store.now(), args, gate, module: new URL('../../scripts/market-server.mjs', import.meta.url).href } });
  t.after(() => worker.terminate());
  await new Promise((resolve, reject) => { worker.once('error', reject); worker.once('message', value => value.enteredPeriod ? resolve() : reject(Error(JSON.stringify(value)))); });
  const exit = new Promise(resolve => worker.once('exit', resolve)); await worker.terminate(); assert.equal(await exit, 1);
  assert.equal(tableState(store), before);
  const reader = new MarketStore(path, { readOnly: true, identity: store.identity });
  try { assert.equal(tableState(reader), before); assert.equal(reader.db.prepare('SELECT total_changes() n').get().n, 0); } finally { reader.close(); }
});

// 实际历法、实际 worker、实际原生训练；行情标签只用于软件行为验收。
function seedCommon(store, interval) {
  const range = {
    "1d": [Date.UTC(2026, 8, 1), Date.UTC(2026, 9, 1), Date.UTC(2026, 10, 7)],
    "1M": [Date.UTC(2022, 0, 1), Date.UTC(2023, 7, 1), Date.UTC(2026, 10, 7)],
    "1Y": [Date.UTC(2009, 0, 1), Date.UTC(2010, 1, 1), Date.UTC(2026, 1, 9)]
  }[interval];
  const [start, from, to] = range, end = Date.UTC(2026, 10, 9), suffix = interval.toLowerCase();
  const sessions = Array.from({ length: (end - start) / DAY_MS }, (_, i) => ({ startMs: start + i * DAY_MS, endMs: start + (i + 1) * DAY_MS }));
  const records = [{ ...BTC_BIRTH, gender: "female" },
    { ...BTC_BIRTH, birthDate: "1976-04-01", birthTime: "10:00", timeZone: "America/Los_Angeles", timeBasis: "civil", solarTime: "zone-meridian", gender: "male" }];
  const groups = records.map((birthRecord, i) => {
    const symbol = ("LAB" + suffix + (i + 1)).toUpperCase();
    const source = { ...BITSTAMP_ASSET, assetId: "bitstamp-" + symbol.toLowerCase() + "usd", symbol, name: symbol };
    const download = { assetId: source.assetId, job: "update:fixture", day: "2026-11-10", type: "update", phase: "DONE", downloadVersion: 1, completedCoverage: { from: start, to: end } };
    store.importData({ asset: source, birthRecords: [birthRecord], sessions, bars: [] }, store.now(), download);
    const variant = store.variants(source.assetId).find(v => v.ready);
    const rows = store.trainingSessions(variant, interval, from, to).map(period => ({
      ...period, keys: new Map(projectCommonSample(buildPeriodMarketSample(variant, period.startMs, period.endMs, period.day, interval)).features.map(f => [f.key, f.benefitSign]))
    }));
    return { source, variant, birthRecord, rows };
  });
  const keys = [...new Set(groups[0].rows.flatMap(r => [...r.keys.keys()]))].sort();
  const key = keys.find(k => {
    const counts = groups.map(g => g.rows.filter(r => r.keys.has(k)).length);
    return counts.every((n, i) => n > 0 && n < groups[i].rows.length)
      && counts.reduce((a, b) => a + b) >= 5 && groups.reduce((n, g, i) => n + g.rows.length - counts[i], 0) >= 5;
  });
  assert.ok(key, interval + " 缺满足跨品种与叶子样本数的测试列");
  const sign = groups[0].rows.find(r => r.keys.has(key)).keys.get(key);
  for (const g of groups) {
    const boundary = new Map(g.rows.map((r, i) => [r.endMs - DAY_MS, { start: r.startMs, ret: ((sign !== -1) === r.keys.has(key) ? 1 : -1) * (i % 3 ? .025 : .01) }]));
    const closes = new Map();
    let close = 100;
    g.bars = sessions.map((s, i) => {
      const target = boundary.get(s.startMs), open = close;
      close = target ? closes.get(target.start - DAY_MS) * (1 + target.ret) : close * (i % 2 ? 1.003 : .998);
      closes.set(s.startMs, close);
      return { ...s, open, close, high: Math.max(open, close), low: Math.min(open, close), volume: 1, source: "bitstamp" };
    });
    store.importData({ asset: g.source, birthRecords: [], sessions: [], bars: g.bars });
  }
  const sources = groups.map(g => ({ assetId: g.source.assetId, variantId: g.variant.variantId }));
  return { from, to, interval, groups, sources, key, end };
}

async function driveCommon(engine, until, limit = 90_000) {
  const start = Date.now();
  while (!until()) {
    assert.ok(Date.now() - start < limit, JSON.stringify(engine.learningJobs().map(j => [j.id, j.phase, j.error, j.commonPlan?.prepared])));
    await engine.runOne();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function closeCommonWorkers(engine) {
  await Promise.all(engine.computeSlots.filter(slot => slot.worker).map(slot => new Promise(resolve => {
    slot.worker.once("exit", resolve); engine.retireSlot(slot);
  })));
}

for (const interval of ["1d", "1M", "1Y"]) test(`COMMON ${interval} 多组实际排盘与原生学习、成品隔离及同周期推演`, { timeout: 125_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "stock-common-regression-")), path = join(dir, "model.sqlite");
  const options = { now: () => Date.UTC(2026, 10, 12) }, uuid = n => "aaaaaaaa-aaaa-aaaa-aaaa-" + String(n).padStart(12, "0");
  let store = new MarketStore(path, options), engine = new MarketEngine(store);
  t.after(async () => { await closeCommonWorkers(engine); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const f = seedCommon(store, interval), payload = { modelScope: "common", interval, from: f.from, to: f.to, sources: f.sources, rounds: 2, requestId: uuid(1) };
  const call = () => createHandler({ store, enqueue: (type, body) => engine.enqueue(type, body) });
  const state = await request(call(), "/api/market/status");
  assert.equal(state.body.data.commonFeatureVersion, COMMON_FEATURE_VERSION);
  assert.deepEqual(Object.keys(state.body.data.commonModels), ["1d", "1M", "1Y"]);
  assert.equal((await request(call(), "/api/market/learn", { method: "POST", body: { ...payload, modelScope: "bad" } })).status, 400);
  assert.equal((await request(call(), "/api/market/learn", { method: "POST", body: { ...payload, sources: [f.sources[0], f.sources[0]] } })).status, 400);
  const reply = await request(call(), "/api/market/learn", { method: "POST", body: payload });
  assert.equal(reply.status, 202); assert.equal(reply.body.data.jobs[0].modelScope, "common");
  const id = reply.body.data.id;
  assert.equal(engine.enqueue("learn", { ...payload, sources: [...f.sources].reverse() }).id, id);
  assert.throws(() => engine.enqueue("learn", { ...payload, rounds: 3 }), { status: 409 });
  assert.throws(() => engine.enqueue("learn", { ...f.sources[0], interval, from: f.from, to: f.to, requestId: uuid(1) }), { status: 409 });
  assert.equal(store.common.projection(interval).summary.status, "UNTRAINED");
  const daily = interval === "1d";
  let oldModel, counts;
  const originalCounts = () => ["models", "samples", "predictions"].map(name => store.db.prepare("SELECT count(*) n FROM " + name).get().n);
  if (daily) {
    const source = f.groups[0], alias = { ...source.source, assetId: "label-of-same-market", dataAssetId: source.source.assetId };
    store.importData({ asset: alias, birthRecords: [{ ...source.birthRecord, kind: "registration" }], sessions: [], bars: [] });
    const aliasVariant = store.variants(alias.assetId).find(v => v.ready);
    assert.throws(() => engine.enqueue("learn", { ...payload, requestId: uuid(2),
      sources: [f.sources[0], { assetId: alias.assetId, variantId: aliasVariant.variantId }] }), /同一底层品种/);
    const queued = engine.enqueue("learn", { ...payload, requestId: uuid(2) });
    const dedicated = engine.enqueue("learn", { ...f.sources[0], interval, from: f.from, to: f.from + 2 * DAY_MS, requestId: uuid(3) });
    await engine.runOne();
    assert.equal(store.savedJob(queued.id).phase, "QUEUED");
    assert.equal(store.savedJob(dedicated.id).phase, "TRAIN");
    await driveCommon(engine, () => store.savedJob(id)?.commonPlan?.prepared >= LEARNING_BATCH_SIZE);
    engine.learningControl({ action: "pause", groupId: uuid(1) });
    const paused = store.savedJob(id).commonPlan;
    const checkpoint = store.db.prepare("SELECT count(*) n FROM common_work WHERE groupId=?").get(uuid(1)).n;
    assert.ok(checkpoint > 0 && paused.prepared < paused.total);
    await driveCommon(engine, () => store.savedJob(dedicated.id) === null);
    assert.equal(store.savedJob(queued.id).phase, "QUEUED");
    oldModel = store.currentModel(f.groups[0].variant, interval); counts = originalCounts();
    await closeCommonWorkers(engine); store.close();
    store = new MarketStore(path, options); engine = new MarketEngine(store); engine.pauseTrainingOnStart();
    assert.deepEqual(store.savedJob(id).commonPlan, paused);
    assert.equal(store.db.prepare("SELECT count(*) n FROM common_work WHERE groupId=?").get(uuid(1)).n, checkpoint);
    engine.learningControl({ action: "delete", groupId: uuid(2) });
    engine.learningControl({ action: "resume", groupId: uuid(1) });
    await engine.runOne();
    const writer = new DatabaseSync(path);
    try {
      const start = Date.now();
      while (!engine.computeSlots.some(slot => slot.result)) { assert.ok(Date.now() - start < 15000); await new Promise(r => setTimeout(r, 10)); }
      store.db.exec("PRAGMA busy_timeout=0"); writer.exec("BEGIN IMMEDIATE");
      assert.equal(await engine.runOne(), false); assert.equal(store.savedJob(id).commonPlan.prepared, paused.prepared);
      writer.exec("ROLLBACK"); store.db.exec("PRAGMA busy_timeout=5000");
    } finally { writer.close(); }
  }
  await driveCommon(engine, () => store.savedJob(id)?.commonPlan?.completedRounds === 1 || store.savedJob(id)?.phase === "FAILED");
  assert.equal(store.savedJob(id).phase, "TRAIN", store.savedJob(id).error);
  assert.equal(store.common.projection(interval).summary.generation, 0);
  const candidate = store.common.work(uuid(1), -1);
  assert.equal(candidate.completedRounds, 1);
  if (daily) {
    assert.equal(candidate.byGroup["crypto:" + f.groups[0].source.symbol].rows, f.groups[0].rows.length);
    assert.equal(candidate.byGroup["crypto:" + f.groups[1].source.symbol].rows, f.groups[1].rows.length);
    const combined = store.db.prepare("SELECT data FROM common_work WHERE groupId=? AND ordinal>=0").all(uuid(1)).map(r => JSON.parse(gunzipSync(r.data)));
    assert.equal(new Set(combined.filter(r => r.startMs === f.from).map(r => r.group)).size, 2);
    // 重启模拟中断：保留 TRAIN 持久状态，启动只暂停，不继续。
    await closeCommonWorkers(engine); store.close();
    store = new MarketStore(path, options); engine = new MarketEngine(store); engine.pauseTrainingOnStart();
    assert.equal(store.savedJob(id).phase, "PAUSED");
    assert.deepEqual(store.common.work(uuid(1), -1), candidate);
    const a = f.groups[0], prior = a.bars.at(-1);
    const extra = { ...prior, startMs: f.end, endMs: f.end + DAY_MS };
    store.importData({ asset: a.source, birthRecords: [], sessions: [extra], bars: [extra] }, store.now(),
      { assetId: a.source.assetId, job: "update:fixture", day: "2026-11-10", type: "update", phase: "DONE",
        downloadVersion: 1, completedCoverage: { from: a.bars[0].startMs, to: extra.endMs } });
    engine.learningControl({ action: "resume", groupId: uuid(1) });
  }
  await driveCommon(engine, () => !store.savedJob(id) || store.savedJob(id).phase === "FAILED");
  assert.equal(store.savedJob(id), null);
  const { model, summary } = store.common.projection(interval);
  assert.equal(summary.status, "READY"); assert.equal(summary.generation, 1);
  assert.equal(summary.step, 2 * Object.values(candidate.byGroup).reduce((n, g) => n + g.rows, 0));
  assert.ok(model.booster.trees.some(tree => tree.feature !== undefined));
  for (const tree of [...model.booster.trees, ...(model.magnitude?.trees || [])]) if (tree.feature !== undefined) {
    assert.equal(tree.left.feature, undefined); assert.equal(tree.right.feature, undefined);
  }
  assert.equal(store.db.prepare("SELECT count(*) n FROM common_work").get().n, 0);
  assert.equal(engine.enqueue("learn", payload).alreadyAccepted, true);
  assert.deepEqual(originalCounts(), daily ? counts : [0, 0, 0]);
  if (daily) assert.deepEqual(store.currentModel(f.groups[0].variant, interval), oldModel);

  const g = f.groups[1], tree = model.booster.trees.find(t => t.feature !== undefined);
  const covered = g.rows.find(r => r.keys.has(model.featureKeys[tree.feature]));
  assert.ok(covered);
  const data = store.forecastDate(g.source.assetId, g.variant.variantId, interval, covered.day, { modelScope: "common" });
  assert.equal(data.forecast.modelScope, "common"); assert.deepEqual(data.forecast.model, summary);
  assert.equal(data.forecast.kind, "CURRENT"); assert.ok(data.panels.length);
  assert.ok(data.forecast.result.contributions.every(c => !c.benefitSign || c.value * c.benefitSign >= 0));
  assert.equal(store.currentModel(g.variant, interval), null);
  const accuracy = await store.accuracy(g.source.assetId, g.variant.variantId, interval, f.from, f.to, null, null, interval, undefined, { modelScope: "common" });
  assert.deepEqual(accuracy.model, summary);
  assert.equal(accuracy.rows.length, g.rows.length);
  assert.equal(accuracy.metrics.eligible, accuracy.rows.length);
  assert.equal(accuracy.metrics.undirected, accuracy.rows.filter(r => r.direction === 0).length);

  if (daily) {
    const a = f.groups[1], retrain = engine.enqueue("learn", { ...payload, requestId: uuid(4) });
    await driveCommon(engine, () => store.savedJob(retrain.id).commonPlan?.prepared >= LEARNING_BATCH_SIZE);
    engine.learningControl({ action: "pause", groupId: uuid(4) });
    const original = a.bars.find(b => b.startMs === f.from), changed = { ...original, close: original.close * 1.07 };
    changed.high = Math.max(changed.high, changed.close);
    store.importData({ asset: a.source, birthRecords: [], sessions: [], bars: [changed] });
    engine.learningControl({ action: "resume", groupId: uuid(4) });
    assert.equal(store.savedJob(retrain.id).phase, "FAILED");
    assert.equal(store.db.prepare("SELECT count(*) n FROM common_work").get().n, 0);
    assert.deepEqual(store.common.projection(interval).summary, summary);
    const cancel = engine.enqueue("learn", { ...payload, requestId: uuid(5) });
    await engine.runOne(); engine.learningControl({ action: "delete", groupId: uuid(5) });
    await closeCommonWorkers(engine);
    assert.equal(store.savedJob(cancel.id), null); assert.deepEqual(store.common.projection(interval).summary, summary);
    assert.equal(store.db.prepare("SELECT count(*) n FROM common_work").get().n, 0);
  }
});

test("COMMON 原生程度列与方向列独立，权重按品种平衡", async t => {
  const store = new MarketStore(); t.after(() => store.close());
  const f = key => ({ key, modelKey: key, x: 1, family: key === "b" ? "timing-use" : "relation", group: "CURRENT",
    ...(key === "b" ? { nature: "USEFUL" } : {}), benefitSign: key === "b" ? 1 : 0, text: key, support: [] });
  const rows = ["x", "y"].flatMap((group, g) => Array.from({ length: g ? 24 : 16 }, (_, i) => ({
    group, startMs: i, availableAt: i + 1, y: i % 2, strength: i % 3 + 1, magnitude: i % 2,
    features: [i % 2 && f("b"), (i % 4) < 2 && f("a"), group === "x" && f("identity")].filter(Boolean)
  })));
  const task = { payload: { interval: "1d" }, commonPlan: { sources: [{ group: "x" }, { group: "y" }], completedRounds: 0 } };
  const native = store.trainer.train.bind(store.trainer);
  let packet;
  store.trainer.train = data => { packet = data; return native(data); };
  const candidate = await store.common.fit(task, rows, null);
  assert.deepEqual(candidate.model.featureKeys, ["a", "b"]);
  assert.ok(candidate.model.magnitude.trees.some(tree => tree.feature === 1));
  for (const [name, col] of [["strength", "strength"], ["magnitude", "magnitudeWeight"]]) {
    const total = a => a.reduce((sum, r) => sum + r[col], 0);
    assert.ok(Math.abs(total(packet.rows.slice(0, 16)) - total(packet.rows.slice(16))) < 1e-12, name);
  }
  const singleGroup = await store.common.fit(task, rows.map(r => r.group === "y" ? { ...r, magnitude: null } : r), null);
  assert.deepEqual(packet.magnitudeIndices, []); assert.equal(singleGroup.model.magnitude, null);
  const mask = await native({ ...packet, magnitudeIndices: [1], rows: packet.rows.map((r, i) => ({ ...r, magnitude: i % 2, magnitudeWeight: 1 })) });
  assert.ok(mask.magnitude.trees.some(tree => tree.feature === 1));
  assert.ok(mask.magnitude.trees.every(tree => tree.feature === undefined || tree.feature === 1));
});
