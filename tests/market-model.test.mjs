import { projectCommonSample } from "../scripts/market-common.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LightGBMTrainer } from "../src/lightgbm-trainer.js";
import { predictMarket, magnitudeLabel } from "../src/market-model.js";
import { annotatePillar, buildChart, buildTransit, fromInstant, getLuckPillars, resolveBirthClock, scanRelations } from "../src/calendar.js";
import { applyPeriodWeighting, summarizePeriodContributions } from "../src/market-period-weight.js";
import { renderBaziPanel, renderTimelineSection } from "../src/bazi-panel.js";
import { panelsFromTiming, forecastCalendar } from "../scripts/market-server.mjs";
import { buildAnalysis, buildDefaultEffects, evaluateSourceRules, periodRoleFor, buildJudgmentContext, buildProfessionalAnalysis, periodParticipantsFor } from "../src/analysis.js";
import { withReturnStrength, RETURN_WINDOW, baziMonths, DAY_MS, buildMarketSample, buildPeriodMarketSample, featuresFromReport, stableKey, newModel, predict, labelFromCloses, predictionMetrics, resolveMarketBirth, sigmoid, sharedModelKey, SHARED_FEATURE_VERSION, FEATURE_VERSION } from "../src/market-model.js";
import { renderDirection, keepPagePosition, renderPrediction, renderAccuracy, createMarketChart, chartDay, renderLearningStatus, predictionTitle, escapeHtml } from "../src/market.js";

test("SOLAR 出生地东经、西经和零经度修正排盘时钟并保留真实时刻", () => {
  const record = { birthDate: "2000-07-15", birthTime: "00:30", timeZone: "Asia/Shanghai", timeBasis: "civil", solarTime: "zone-meridian" };
  const estimated = resolveMarketBirth(record);
  for (const longitude of [106.7, -73.5, 0, -180, 180]) {
    const birth = resolveMarketBirth({ ...record, longitude });
    assert.equal(birth.instantMs, estimated.instantMs);
    assert.equal(birth.standardOffset, estimated.standardOffset);
    assert.ok(Math.abs(birth.getTime() - estimated.getTime() - (longitude - 120) * 4 * 60000) <= 1);
  }
  const actual = resolveMarketBirth({ ...record, longitude: 106.7 });
  assert.equal(actual.getUTCDate(), 14);
  assert.equal(estimated.getUTCDate(), 15);
  assert.notEqual(buildChart(actual).pillars.day.ganZhi, buildChart(estimated).pillars.day.ganZhi);
  assert.equal(resolveMarketBirth({ ...record, longitude: 120 }).getTime(), estimated.getTime());
});

const record = { birthDate: "2009-01-03", birthTime: "18:15", timeZone: "Asia/Shanghai", timeBasis: "standard" };
function structureReport(period = "one") {
  const birth = resolveBirthClock("1924-03-14","20:00","Asia/Shanghai","standard");
  const t = {...buildTransit(resolveBirthClock("1974-06-06","18:00","Asia/Shanghai","standard"),birth,"male"),precision:"year"};
  const report = buildAnalysis(t,{birth,gender:"male"}), oldActive = report.professionalAnalysis.activeScopeId;
  for (const stage of report.summary.stageContexts) {
    const ctx = stage.scope.analysisContext, old = ctx.scopeId, id = period+":"+stage.key;
    ctx.scopeId = id; ctx.timeRange.id = id;
    report.summary.judgmentContext.stages.find(s => s.scopeId === old).scopeId = id;
    report.professionalAnalysis.sections.filter(s => s.scopeId === old).forEach(s => {s.scopeId = id;});
    if (old === oldActive) report.professionalAnalysis.activeScopeId = id;
    for (const node of ctx.nodes) if (node.layer === "transit") node.period = period;
  }
  return report;
}
const feature = (key, x = 1) => ({ key, x, family: "relation",benefitSign:0, text: key, status: "结构存在", rank:"一般关系", support: [key], trace: {}, descriptor: {} });
const one = { features: [feature("a")] };

test("SIGN-M01 零基准分解固定键序、交互守恒及缺席为零，不修改原生树", () => {
  const keys=['z-good','a-bad','m-pending'];
  const trees=[{feature:0,threshold:.5,value:.2,left:{feature:1,threshold:.5,value:-.3,left:{value:-.2},right:{value:-.7}},
    right:{feature:1,threshold:.5,value:.8,left:{value:1},right:{value:.4}}},{feature:2,threshold:.5,value:.1,left:{value:.3},right:{value:-.1}},{value:.2}];
  const fs=[{...feature(keys[0]),benefitSign:1},{...feature(keys[1]),benefitSign:-1},feature(keys[2])];
  const model={...newModel(),featureKeys:keys,booster:{trees}}, frozen=stableKey(model);
  const native=input=>trees.reduce((sum,tree)=>{let n=tree;while(n.feature!==undefined)n=(input.get(keys[n.feature])||0)<=n.threshold?n.left:n.right;return sum+n.value;},0);
  for (const x of [0,.25,1]) for (const y of [0,1]) for (const w of [0,1]) {
    const features=fs.map((f,i)=>({...f,x:[x,y,w][i]})), p=predict(model,{features}), input=new Map(), base=native(input), expected=new Map();
    let prior=base;
    for (const f of [...features].filter(f=>f.x>0).sort((a,b)=>a.key<b.key?-1:1)) {input.set(f.key,f.x);const next=native(input);expected.set(f.key,next-prior);prior=next;}
    assert.ok(Math.abs(p.z-prior)<1e-12);assert.ok(Math.abs(p.baseValue-base)<1e-12);
    assert.ok(Math.abs(p.baseValue+p.contributions.reduce((s,c)=>s+c.value,0)-p.z)<1e-12);
    for(const c of p.contributions){assert.ok(Math.abs(c.value-(expected.get(c.key)||0))<1e-12);if(c.benefitSign)assert.ok(c.benefitSign*c.value>=0);}
    assert.deepEqual(predict(model,{features:[...features].reverse()}).contributions,p.contributions);
    assert.equal(predict(model,{features},{explain:false}).z,p.z);
  }
  const absent=predict(model,{features:[feature('unseen')]});assert.equal(absent.z,absent.baseValue);assert.equal(absent.contributions.length,1);
  assert.equal(stableKey(model),frozen);
  assert.throws(()=>predict({...newModel(),algorithm:'lightgbm-v1'},one),/不相容/);
  assert.throws(()=>predict(newModel(),{features:[{...feature('missing'),benefitSign:undefined}]}),/归类/);
  const counter={...newModel(),featureKeys:['good'],booster:{trees:[{feature:0,threshold:.5,value:.55,left:{value:.1},right:{value:1}}]}};
  const low=predict(counter,{features:[{...feature('good',.25),benefitSign:1}]});assert.equal(low.baseValue,.1);assert.equal(low.contributions[0].value,0);
});

test("SIGN-M02 分类拆段保留原曝光分母，分类变化不伪造进入或退出", async () => {
  const url=new URL('../src/market-model.js',import.meta.url);
  let source=readFileSync(url,'utf8').replace(/from (["'])(\.\/[^"']+)\1/g,(_m,_q,path)=>'from '+JSON.stringify(new URL(path,url).href));
  source=source.replace('export function featuresFromReport(report)', 'function originalFeaturesFromReport(report)');
  source+=`\nlet firstLuck;function featuresFromReport(report){const raw=originalFeaturesFromReport(report);const luck=report.panel.timePillars.find(p=>p.stageKey==='luck')?.ganZhi||'童限';firstLuck??=luck;for(const f of [raw.features.find(f=>f.trace.sourcePrecision==='natal'),raw.features.find(f=>f.group==='CURRENT'&&f.family==='relation'&&f.descriptor.roles.participants.every(n=>n.position!=='luck'))]){f.benefitSign=luck===firstLuck?1:-1;f.descriptor={...f.descriptor,benefitSign:f.benefitSign};f.key=stableKey(f.descriptor);}return raw;}\n`;
  const controlled=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const args=[{...record,gender:'female'},Date.UTC(2018,1,5),Date.UTC(2019,1,5),'2018-02-05','1Y'];
  const before=buildPeriodMarketSample(...args),after=controlled.buildPeriodMarketSample(...args);
  const group=sample=>{const result=new Map();for(const f of sample.features){const {benefitSign,...descriptor}=f.descriptor,key=stableKey(descriptor);result.set(key,(result.get(key)||0)+f.x);}return result;};
  const a=group(before),b=group(after);assert.deepEqual([...a.keys()].sort(),[...b.keys()].sort());for(const [key,x] of a)assert.ok(Math.abs(x-b.get(key))<1e-12);
  assert.equal(after.features.length,before.features.length+1);
  assert.deepEqual(after.timing.segments.map(s=>s.phases),before.timing.segments.map(s=>s.phases));
  assert.ok(after.features.reduce((sum,f)=>sum+f.x*f.x,0)<1);
});

test("SIGN-M03 原生协议拒绝缺失、错长、布尔及非法方向向量", async t => {
  const trainer=new LightGBMTrainer();t.after(()=>trainer.close());
  const data={featureCount:1,preferredIndices:[],rows:[{x:[[0,1]],y:1,strength:1,magnitude:null}]};
  for (const monotoneConstraints of [undefined,null,[],[0,0],[true],[2],[.5]]) await assert.rejects(trainer.train({...data,monotoneConstraints}),/方向约束无效/);
});

test("SIGN-M04 页面明确三类、零贡献与唯一基准，归类不混同正负合计", () => {
  const rows=[{...feature('<喜用&>'),benefitSign:1,value:.4,present:true,trainedDays:2},
    {...feature('损害'),benefitSign:-1,value:-.3,present:true,trainedDays:2},
    {...feature('证据未定'),benefitSign:0,value:0,present:true,trainedDays:0}];
  const html=renderPrediction({rows:[{contributions:rows,baseValue:.1,z:.2,p:sigmoid(.2),direction:1,favorable:.4,unfavorable:.3}]});
  for(const label of ['归类：有利','归类：不利','归类：待定','正贡献合计','负贡献合计','本期零贡献关系','未出现关系不另记单项贡献'])assert.ok(html.includes(label),label);
  assert.ok(html.includes('&lt;喜用&amp;&gt;'));assert.ok(!html.includes('<喜用&>'));
  assert.equal((html.match(/模型基准 /g)||[]).length,1);assert.ok(!html.includes('未出现关系的模型影响'));
});

test("SIGN-M05 反向标签压力不能学反归类，程度仍能独立学习反方向", async t => {
  const trainer=new LightGBMTrainer();t.after(()=>trainer.close());
  const features=[{...feature('a-good'),benefitSign:1},{...feature('b-bad'),benefitSign:-1},feature('c-pending')],rows=[];
  for(let a=0;a<3;a++)for(let b=0;b<3;b++)for(let c=0;c<2;c++)for(let n=0;n<5;n++)
    rows.push({x:[[0,a],[1,b],[2,c]],y:Number(a===0||b===2),strength:1,magnitude:Number(a===0)});
  let output;
  for(let round=0;round<5;round++)output=await trainer.train({featureCount:3,preferredIndices:[0],monotoneConstraints:[1,-1,0],rows,
    booster:output?.booster.modelString,magnitude:output?.magnitude.modelString});
  const model=JSON.parse(JSON.stringify({...newModel(),featureKeys:features.map(f=>f.key),booster:output.booster,magnitude:output.magnitude}));
  const forecast=(a,b,c)=>predictMarket(model,{features:features.map((f,i)=>({...f,x:[a,b,c][i]}))});
  for(let a=0;a<3;a++)for(let b=0;b<3;b++)for(let c=0;c<2;c++){
    const p=forecast(a,b,c);assert.ok(p.contributions.every(f=>!f.benefitSign||f.benefitSign*f.value>=0));
    if(a<2)assert.ok(forecast(a+1,b,c).z>=p.z);if(b<2)assert.ok(forecast(a,b+1,c).z<=p.z);
    assert.ok(Math.abs(p.baseValue+p.contributions.reduce((sum,f)=>sum+f.value,0)-p.z)<1e-10);
  }
  assert.ok(forecast(0,0,0).magnitudeProbability>forecast(2,0,0).magnitudeProbability);
});

test("LGB-M01 新模型为空、拒绝旧线性经验、非法输入和无输入不造方向", () => {
  assert.equal(predict(newModel(), one).p, .5);
  assert.equal(predict(newModel(), one).direction, 0);
  assert.throws(() => predict({ weights: { a: 1 } }, one), /LightGBM/);
  for (const x of [NaN, Infinity, -1, "1"]) assert.throws(() => predict(newModel(), { features: [feature("a", x)] }));
  assert.throws(() => predict(newModel(), { features: [feature("a"), feature("a")] }), /重复/);
  assert.equal(sigmoid(1000), 1); assert.equal(sigmoid(-1000), 0);
  for (const bad of [null, "10", 0, -1, NaN, Infinity]) assert.throws(() => labelFromCloses(bad, 10));
  assert.equal(labelFromCloses(11, 10).y, 1); assert.equal(labelFromCloses(9, 10).y, 0); assert.equal(labelFromCloses(10, 10).y, null);
});

test("LGB-M02 决策边界、未出现关系、基准和有利不利贡献严格守恒", () => {
  const model = { ...newModel(), featureKeys: ["a"], featureInfo: { a: { text: "测试关系", support: ["原关系"] } },
    counts: { a: 7 }, booster: { trees: [{ feature: 0, threshold: .5, value: .2, left: { value: -.4 }, right: { value: .8 } }, { value: .1 }] } };
  for (const [x, expected] of [[0, -.3], [.5, -.3], [.50000001, .9]]) {
    const result = predict(model, { features: [feature("a", x)] });
    assert.ok(Math.abs(result.z - expected) < 1e-14);
    assert.ok(Math.abs(result.baseValue + result.favorable - result.unfavorable - result.z) < 1e-14);
    assert.equal(result.contributions[0].trainedDays, 7);
  }
  const absent = predict(model, { features: [feature("other")] });
  assert.equal(absent.contributions.some(c => c.modelKey === "a"), false);
  assert.equal(absent.baseValue, absent.z);
  assert.equal(predict(model, { features: [] }).direction, 0);
  const frozen = stableKey(absent); model.booster.trees[0].left.value = -1;
  assert.equal(stableKey(absent), frozen);
});

test("LGB-M03 原生非线性训练、扩列续训、保存恢复及JS推演与官方预测一致", async t => {
  const trainer = new LightGBMTrainer(); t.after(() => trainer.close());
  const rows = Array.from({ length: 120 }, (_, i) => ({ x: [[0, i % 3]], y: Number(i % 3 !== 1), strength: i % 3 === 1 ? 2 : 1, magnitude: Number(i % 3 === 2) }));
  let output;
  for (let i = 0; i < 12; i++) output = await trainer.train({ monotoneConstraints:[0], preferredIndices: [], rows, featureCount: 1, booster: output?.booster.modelString, magnitude: output?.magnitude.modelString });
  const previous = output.booster.modelString;
  output = await trainer.train({ monotoneConstraints:[0,0], preferredIndices: [], rows: rows.map((r, i) => ({ ...r, x: [...r.x, [1, i % 2]] })), featureCount: 2,
    booster: output.booster.modelString, magnitude: output.magnitude.modelString });
  assert.equal(output.libraryVersion, "4.7.0"); assert.notEqual(output.booster.modelString, previous);
  assert.ok(output.booster.iterations > 1);
  const model = JSON.parse(JSON.stringify({ ...newModel(), featureKeys: ["a", "b"], featureInfo: {}, booster: output.booster, magnitude: output.magnitude }));
  const expected = JSON.parse(execFileSync(fileURLToPath(new URL("../runtime/lightgbm/bin/python", import.meta.url)), ["-c",
    "import sys,json,lightgbm as l,numpy as n;d=json.load(sys.stdin);x=n.array([[0.,0.],[1.,0.],[2.,0.]]);print(json.dumps([l.Booster(model_str=d[k]['modelString']).predict(x,raw_score=True).tolist() for k in ['booster','magnitude']]))"],
  { input: JSON.stringify(output), encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", DYLD_FALLBACK_LIBRARY_PATH: fileURLToPath(new URL("../runtime/lightgbm/lib", import.meta.url)) } }));
  const values = [0, 1, 2].map(x => predictMarket(model, { features: [feature("a", x)] }));
  values.forEach((p, i) => {
    assert.ok(Math.abs(p.z - expected[0][i]) < 1e-12);
    assert.ok(Math.abs(p.magnitudeProbability - sigmoid(expected[1][i])) < 1e-12);
    assert.ok(Math.abs(p.baseValue + p.contributions.reduce((sum, c) => sum + c.value, 0) - p.z) < 1e-12);
  });
  assert.deepEqual(values.map(p => p.direction), [1, -1, 1]);
});

test("LGB-M04 大小仍取前11同周期均幅、方向准确率合并四类", () => {
  const history = Array.from({ length: 11 }, () => ({ change: .02 }));
  for (const [change, expected] of [[.03, 1], [-.03, 1], [.02, 0], [-.02, 0]]) assert.equal(magnitudeLabel(withReturnStrength({ y: Number(change > 0), change }, history)), expected);
  const equal = withReturnStrength({ y: 1, change: .00005 }, history.map(p => ({ change: .00005 })));
  assert.equal(magnitudeLabel(equal), 0); assert.equal(magnitudeLabel({ ...equal, strength: 1 + 64 * Number.EPSILON }), 1);
  for (const direction of [-1, 1]) for (const magnitude of [-1, 1, 0]) {
    const m = { ...newModel(), booster: { trees: [{ value: direction }] }, magnitude: { trees: [{ value: magnitude }] } };
    const p = predictMarket(m, one);
    assert.equal(p.predictionClass, magnitude === 0 ? null : (magnitude > 0 ? "BIG_" : "") + (direction > 0 ? "UP" : "DOWN"));
    assert.equal(predictionMetrics([{ ...p, actual: { y: Number(direction > 0) } }]).accuracy, 1);
  }
});

// 只读排盘展示夹具；真实原生训练及预测一致性由LGB用例独立验证。
function modelFixture(sample, score = .8) {
  return { ...newModel(), step: 1, counts: Object.fromEntries(sample.features.map(f => [f.modelKey || f.key, 1])),
    booster: { iterations: 1, trees: [{ value: score }] } };
}

test("准入后多条合法关系联合保留，附带字段不影响输入身份", () => {
  const report=structureReport(),before=featuresFromReport(report);
  assert.ok(before.features.filter(f=>f.descriptor.family==="relation").length>1);
  const ctx=report.summary.stageContexts.at(-1).scope.analysisContext;
  for(const e of ctx.effects)e.unregistered={value:"UNKNOWN"};
  for(const e of report.summary.relationGraph.edges)e.unregistered={value:"extra"};
  const after=featuresFromReport(report);
  assert.deepEqual(after.features,before.features);
  assert.ok(after.features.filter(f=>f.family==="relation").every(f=>Object.keys(f.descriptor.context).join()==="monthBranch"));
  assert.deepEqual(Object.keys(after.background).sort(),["judgments","monthBranch"]);
  assert.ok(after.background.judgments.patterns.length);
});

test("价格与已有数学核对不冒充预测效果验收", () => {
  assert.deepEqual([labelFromCloses(110, 100), labelFromCloses(90, 100), labelFromCloses(100, 100)].map(v => v?.y ?? null), [1, 0, null]);
  assert.equal(1.5 ** 13, 194.6195068359375); assert.equal(1.5 ** 12, 129.746337890625);
  assert.equal((1 + .5) * (1 - .5), .75); assert.equal(1 / (.05 / 8), 160);
  assert.equal(Math.ceil(3.052065201864886 ** 2 / .01), 932);
  assert.equal(2 ** -10, .0009765625); assert.ok(2 ** -10 < .05 / 22);

});

test("T02/T03 BTC冻结北京时间与女性首运，男女使用独立真实大运", () => {
  const birth = resolveMarketBirth(record), chart = buildChart(birth);
  assert.equal(new Date(birth.instantMs).toISOString(), "2009-01-03T10:15:00.000Z");
  assert.deepEqual(Object.values(chart.pillars).map(p => p.ganZhi), ["戊子", "甲子", "戊申", "辛酉"]);
  const first = getLuckPillars(birth, "female", chart.pillars.year, chart.pillars.month)[0];
  assert.equal(first.ganZhi, "癸亥"); assert.equal(first.startDate.toISOString().slice(0, 16), "2018-03-24T20:15");
  const at = ms => buildTransit(fromInstant(ms, 480), birth, "female");
  assert.equal(at(Date.parse("2018-03-24T12:14:00Z")).luck, null);
  assert.equal(at(Date.parse("2018-03-24T12:15:00Z")).luck.ganZhi, "癸亥");
  assert.throws(() => resolveMarketBirth({ ...record, birthTime: null }));
  assert.throws(() => resolveMarketBirth({ ...record, timeZone: "Mars/Unknown" }));
  assert.throws(() => buildMarketSample({ ...record, gender: "female" }, birth.instantMs - 1));
});

test("T04 日K日期匹配标准时0点，男女原图不同且不混入流时", () => {
  const at = Date.parse("2026-10-28T00:00:00Z");
  const female = buildMarketSample({ ...record, gender: "female" }, at);
  const male = buildMarketSample({ ...record, gender: "male" }, at);
  for (const input of [female, male]) {
    assert.ok(input.features.length > 0);
    assert.equal(input.rejected.length, 0, "原报告中的合法节点/边操作数不得误删");
    assert.ok(!input.graph.nodes.some(n => n.layer === "transit" && n.position === "hour"));
    assert.ok(input.graph.nodes.some(n => n.layer === "transit" && n.position === "day"));
  }
  assert.notDeepEqual(female.features.map(f => f.key), male.features.map(f => f.key));
  const birth = resolveBirthClock(record.birthDate, record.birthTime, record.timeZone, record.timeBasis);
  assert.equal(buildTransit(fromInstant(female.timing.referenceMs, 480), birth, "female").referenceDate.getHours(), 0);
  assert.equal(female.timing.day, "2026-10-28");
});

test("T05 规范身份不含日期，换序和重复不改变输入", () => {
  const r = structureReport("2020-date"), a = featuresFromReport(r);
  const changed = structuredClone(r);
  changed.summary.relationGraph.nodes.reverse(); changed.summary.relationGraph.edges.reverse();
  const ctx = changed.summary.stageContexts[0].scope.analysisContext;
  ctx.effects = [...ctx.effects.reverse(), ...ctx.effects];
  assert.deepEqual(featuresFromReport(changed).features.map(f => [f.key, f.x]), a.features.map(f => [f.key, f.x]));
  const b = featuresFromReport(structureReport("2099-other-date"));
  assert.deepEqual(a.features.map(f => f.key), b.features.map(f => f.key));
  assert.ok(a.features.every(f => !f.key.includes("2020-date") && !f.key.includes("scopeId") && !f.key.includes('"period"')));
  assert.ok(a.features.filter(f => f.group === "CURRENT").every(f => f.descriptor.roles.participants.some(n => n.layer === "transit")));
  assert.ok(a.features.filter(f => f.descriptor.family === "relation").some(f => f.trace.ruleIds.length > 0));
  const group = a.features.filter(f => f.descriptor.family === "relation" && f.descriptor.relation.type === "三会");
  assert.ok(group.length); assert.ok(group.every(f => f.descriptor.roles.participants.length === 3));
  assert.ok(Math.abs(a.features.reduce((s, f) => s + f.x ** 2, 0) - 1) < 1e-12);
});

test("未登记、缺身份及未成立的效果不进入市场", () => {
  const r=structureReport(),ctx=r.summary.stageContexts.at(-1).scope.analysisContext,base=featuresFromReport(r);
  const source=ctx.effects.find(e=>e.relation==="十神角色"&&e.target.startsWith("transit:"));
  assert.ok(source);
  ctx.effects.push({...source,effectKey:"bad",roles:{target:"unknown-object"}});
  ctx.effects.push({...source,sourceId:"",effectKey:"empty"});
  ctx.effects.push({...source,structureOnly:false,ruleId:"UNREGISTERED",effectKey:"unregistered"});
  for(const status of ["UNRESOLVED","BLOCKED","NOT_APPLICABLE"])ctx.effects.push({...source,status});
  const after=featuresFromReport(r);
  assert.deepEqual(after.features,base.features);
  assert.deepEqual(after.rejected,[]);
  assert.ok(after.features.every(f=>!f.trace.effectKeys.some(k=>["bad","empty","unregistered"].includes(k))));
  assert.ok(after.features.every(f=>["relation","timing-use"].includes(f.family) && f.descriptor.family===f.family));
});

test("基础效果不重复造关系，共用当期行和真实参与者逐项入模", () => {
  const r=structureReport(),graph=r.summary.relationGraph,sample=featuresFromReport(r),current=r.summary.judgmentContext.stages.find(s=>s.scopeId===r.professionalAnalysis.activeScopeId).relations;
  assert.ok(current.length); assert.equal(sample.features.filter(f=>f.group==="CURRENT"&&f.family==="relation").length,current.length);
  for(const edge of current){
    const rows=sample.features.filter(f=>f.group==="CURRENT"&&f.family==="relation"&&f.trace.edgeIds.length===edge.edgeIds.length&&edge.edgeIds.every(id=>f.trace.edgeIds.includes(id)));
    assert.equal(rows.length,1); assert.equal(rows[0].rank,edge.role);
    assert.ok(rows[0].trace.ruleIds.length);
    assert.ok(rows[0].primaryParticipants.some(n=>n.layer==="transit"&&n.position===r.summary.precision));
    assert.ok(rows[0].trace.nodeIds.every(id=>graph.nodes.some(n=>n.id===id)));
  }
  const invalid = structuredClone(r);
  invalid.summary.judgmentContext.natal.useful[0].presentNodeIds.push("unknown-object");
  assert.throws(() => featuresFromReport(invalid), /实际参与对象缺失/);
});

test("T20 概率指标、无方向、平盘及零分母按冻结值手算", () => {
  const row = (p, direction, y) => ({ p, z: Math.log(p / (1 - p)), direction, featureCount: 1, actual: { y } });
  const r = predictionMetrics([row(.5, 0, 1), row(.8, 1, 0), row(.1, -1, null)]);
  assert.equal(r.eligible, 2); assert.equal(r.flat, 1); assert.equal(r.coverage, .5); assert.equal(r.accuracy, 0);
  assert.ok(Math.abs(r.brier - (.25 + .64) / 2) < 1e-15);
  assert.ok(Math.abs(r.logloss - (-Math.log(.5) - Math.log(.2)) / 2) < 1e-14);
  assert.equal(r.alwaysUpAccuracy, .5);
  assert.equal(r.alwaysUpCoverage, 1); assert.equal(predictionMetrics([]).alwaysUpCoverage, null);
  assert.equal(predictionMetrics([]).accuracy, null); assert.equal(predictionMetrics([row(.5, 0, 1)]).accuracy, null);
  const directionRows = [row(.5, 0, 1), row(.8, 1, 0), row(.1, -1, null), { direction: -1, featureCount: 1, actual: { y: 0 } },
    { direction: 0, featureCount: 0, actual: { y: 1 } }, { direction: 0, featureCount: 0, actual: null }];
  const expected = predictionMetrics(directionRows);
  for (const item of directionRows) for (const key of ["p", "z"]) Object.defineProperty(item, key, { get() { throw Error("方向准确率不得读取概率"); } });
  const directions = predictionMetrics(directionRows, { directionOnly: true });
  for (const [key, value] of Object.entries(directions)) assert.equal(value, expected[key], key);
  assert.equal(directions.accuracy, .5); assert.equal(directions.flat, 1); assert.equal(directions.missing, 1); assert.equal(directions.empty, 1);
  assert.deepEqual(Object.keys(directions).sort(), ["total", "eligible", "flat", "missing", "empty", "up", "down", "coverage", "accuracy"].sort());
  assert.equal(predictionMetrics([], { directionOnly: true }).accuracy, null);
});

test("T18/T19 页面实际渲染冻结数值、完整主次及纯文本转义", () => {
  const p = { ...predict(modelFixture(one), one), startMs: 0, endMs: 86400000, createdAt: 1, generation: 1 };
  p.contributions[0].text = '<img src=x onerror="oops()">'; p.contributions[0].support = ["甲&乙"];
  const html = renderPrediction({ rows: [p], variant: { ready: true }, model: { generation: 2 } });
  assert.equal(predictionTitle({rows:[p]}),"预测结果：涨");assert.doesNotMatch(html,/学习预测记录|旧版本预测|预测周期：|实际生成：/);
  assert.ok(!html.includes('<img src=x') && html.includes("&lt;img") && html.includes("甲&amp;乙"));
  assert.doesNotMatch(renderPrediction({ rows: [p], variant: { ready: true }, model: { generation: 1, status: "INVALID" } }),/保留的旧版本预测/);
  const analysis = {activeScopeId:"current",sections:[
    {title:"格局",conclusions:[{text:"正财格：取格已确认；成格条件未齐。"}]},
    {title:"喜忌",conclusions:[
      {text:"格局：正财为取格对象（原局藏于年支）。"},
      {text:"格局：食神为相助取用（原局藏于日支）。"},
      {text:"格局：食神为相助取用（原局藏于日支）。"},
      {text:"调候：丙为优先应取（原局未见）。"},
      {text:"调候：甲为辅助（原局明见）。"},
      {text:"从化：火为应取（备选方向；有取向分歧）。"},
      {text:"格局：印为忌神（原局明见）。"},
      {text:"格局：七杀为风险涉及（原局明见）。"}
    ]},
    {title:"流月",scopeId:"current",conclusions:[{kind:"timing-use",text:"流月丙申的逐字喜忌作用：天干丙：喜向，调候丙为喜用；地支申（本气庚）：喜向，格局食神为相神。",relations:[]}]}
  ]};
  const compact = renderPrediction({displayKind:"UNTRAINED",reason:"尚未学习",analysis});
  assert.ok(compact.startsWith("<p>格局："));
  assert.ok(compact.includes("<p>格局：正财格（成格条件未齐）-喜用：食神、丙、甲、火（备选、有分歧）；忌神：印（风险：七杀）</p><p>应期喜忌：天干丙：喜向，调候丙为喜用；地支申（本气庚）：喜向，格局食神为相神。</p>"));
  assert.doesNotMatch(compact,/本命格局|本命喜用|支持的命理关系|<details>|模型上涨概率/);
  const empty = renderPrediction({displayKind:"UNTRAINED",analysis:{sections:[]}});
  assert.equal(empty,"<p></p>");
  assert.equal(escapeHtml('"<&'), "&quot;&lt;&amp;");
  const page = readFileSync(new URL("../market.html", import.meta.url), "utf8");
  assert.ok(page.includes('src="./src/market.js"') && !page.includes('src="./src/app.js"'));
  assert.ok(page.includes('id="market-asset-form"') && !page.includes('id="market-file"') && !page.includes('id="market-example"'));
  assert.ok(page.includes('id="market-accuracy"') && !page.includes("market-comparison") && !page.includes("男女与出生方案对比"));
  const accuracy = renderAccuracy({ rows: [], metrics: predictionMetrics([]) });
  for (const text of ["无方向0", "无有效预测0", "平盘0", "待实绩0"]) assert.ok(accuracy.includes(text), text);
});

test("ACC01 已学习模型复核手算，平盘、无方向、缺实绩不冒充命中", () => {
  const row = (day, direction, y, featureCount = 1) => ({ day, evalFrom: "2021-01-01", direction, featureCount,
    p: .6, z: Math.log(.6 / .4), actual: y === undefined ? null : { y, change: y === null ? 0 : y === 1 ? .1 : -.1 } });
  const rows = [row("2021-01-02", 1, 1), row("2021-01-03", -1, 0), row("2021-01-04", 1, 0),
    row("2021-01-05", 0, 1), row("2021-01-06", -1, null), row("2021-01-07", 1), row("2021-01-08", 1, 0, 0)];
  const metrics = { ...predictionMetrics(rows), missingPredictions: 3 };
  const html = renderAccuracy({ interval: "1d", rows, metrics, model: { generation: 3, step: 12, lastTrainedSession: Date.UTC(2021, 1, 1) } });
  for (const text of ["准确率 66.67%", "已评价 3期", "正确 2期", "错误 1期", "无方向1", "平盘1", "待实绩1", "无有效预测1", "模型版本3", "已学习12次", "不代表当时预测"]) assert.ok(html.includes(text), text);
  assert.equal((html.match(/<td>正确<\/td>/g) || []).length, 2);
  assert.equal((html.match(/<td>错误<\/td>/g) || []).length, 1);
  assert.ok(html.includes("不触发学习") && !html.includes("原预测"));
  const injected = renderAccuracy({ rows: [row("<img src=x>", 1, 1)], metrics });
  assert.ok(injected.includes("&lt;img src=x&gt;") && !injected.includes("<img"));
});

test("ACC02 月K与空样本正确显示，核对不修改传入结果", () => {
  const rows = [{ day: "2021-01-06", evalFrom: "2021-01-01", endMs: Date.UTC(2021, 1, 4), direction: -1, featureCount: 1, p: .4, z: Math.log(.4 / .6), actual: { y: 0, change: -.1 }, actualRevised: true },
    { day: "2021-02-04", evalFrom: "2021-01-01", endMs: Date.UTC(2021, 2, 6), direction: -1, featureCount: 1, p: .4, z: Math.log(.4 / .6), actual: { y: 1, change: .1 } }];
  const input = { interval: "1M", rows, metrics: predictionMetrics(rows) }, before = JSON.stringify(input);
  const html = renderAccuracy(input);
  assert.ok(html.includes("月K") && html.includes("2021-01-06—2021-02-03") && html.includes("50.00%"));
  assert.equal(JSON.stringify(input), before);
  const empty = renderAccuracy({ interval: "1d", rows: [], metrics: predictionMetrics([]) });
  assert.ok(empty.includes("无可评价样本") && empty.includes("暂无已结束的核对期次") && !empty.includes("准确率 0.00%"));
  const flat = [{ ...rows[0], actual: { y: null, change: 0 } }];
  assert.ok(renderAccuracy({ interval: "1d", rows: flat, metrics: predictionMetrics(flat) }).includes("准确率 无可评价样本"));
});

test("ACC04 交叉核对明确标注两侧身份与来源周期，完整转义且不修改结果", () => {
  const input = { assetName: "目标<股票>", dataSource: "target&feed", variant: { kind: "listing", gender: "male" }, interval: "1Y", from: "2020-02-05", to: "2021-02-03",
    modelSource: { assetName: "来源<script>", dataSource: "source&feed", variant: { kind: "registration", gender: "female" }, interval: "1M" },
    model: { generation: 7, step: 24, lastTrainedSession: Date.UTC(2020, 0, 6) }, rows: [], metrics: predictionMetrics([]) };
  const before = JSON.stringify(input), html = renderAccuracy(input);
  for (const text of ["模型来源：来源&lt;script&gt;", "source&amp;feed", "公司注册 · 女命", "八字月模型", "预测目标：目标&lt;股票&gt;", "target&amp;feed", "公司上市 · 男命", "八字年K", "来源模型已学习24次", "最近有效更新日期", "不代表当时预测", "无可评价样本"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("本周期已学习") && !html.includes("有效训练截至") && !html.includes("<script>"));
  assert.equal(JSON.stringify(input), before);
});

test("ACC03 红框文字和对比模块删除，学习控制及关键状态保留", () => {
  const page = readFileSync(new URL("../market.html", import.meta.url), "utf8");
  const source = readFileSync(new URL("../src/market.js", import.meta.url), "utf8");
  for (const text of ["根据命理关系与已收盘涨跌反馈学习", "下载、刷新、每天8点更新", "涨跌方向决定修正方向", "项目内行情文件", "日K/月K行情", "男女与出生方案对比", "market-comparison"]) assert.ok(!page.includes(text), text);
  for (const text of ["renderComparison", "renderReturnFeedback", "returnStrengthText", "真实行情区间", "悬停：", "已保存："]) assert.ok(!source.includes(text), text);
  for (const id of ["market-learning-template", "market-learning-cards", "market-learning-add", "market-status", "market-chart-canvas", "market-accuracy"]) assert.ok(page.includes(`id="${id}"`), id);
  for (const attribute of ['data-learning-action="start"', "data-learning-time"]) assert.ok(page.includes(attribute), attribute);
  assert.doesNotMatch(page,/对应八字排盘|market-selection|排盘日期独立于K线范围/);
});

test("T01 格局喜用神优先的共用论断与页面受测散列，原取用条件和入口冻结", () => {
  const fixed = {"src/analysis.js":"a2a44be08c3bfd5a5833edacd8aa880c10ac18274e471970a7e6b37c3ad8bc98","src/knowledge.js":"549442c5c9d0313a8ef9980bf659c2e45e2342bb2fca5968bc68583a704cc385","src/app.js":"25b144f27b8b920542a4c39da884aad9451dd4671198d461a3cbd87cd891197c"};
  for (const [p, hash] of Object.entries(fixed)) assert.equal(createHash("sha256").update(readFileSync(new URL("../" + p, import.meta.url))).digest("hex"), hash, p);
  const index = readFileSync(new URL("../index.html", import.meta.url), "utf8")
    .replace('          <p><a href="./market.html">行情预测</a></p>\n', "")
    .replace(`    <script>
      let projectPage;
      addEventListener("pageshow", () => {
        if (location.protocol === "http:") projectPage = new EventSource("/api/project/open-page");
      });
      addEventListener("pagehide", () => projectPage?.close());
    </script>
`, "");
  assert.equal(createHash("sha256").update(index).digest("hex"), "a50ec61fe43f4b2e9dc94dc2dec8cc57f4c2742409ead557d9c8f1de687c6656");
});

test("T18 客户端表单、移除导入、新建默认男性及轮询只读（隔离DOM/假fetch）", async () => {
  const original = Object.fromEntries(["document", "window", "fetch", "FormData", "setInterval", "requestAnimationFrame", "cancelAnimationFrame"].map(k => [k, globalThis[k]]));
  const intervals = [], elements = new Map(), fields = {}, chartMock = chartFixture();
  const pendingVerifications = [], pendingAccuracies = [], lifecycle = {}; let deferVerification = false, deferAccuracy = false, accuracyError = null;
  const make = id => {
    const e = { id, value: "", textContent: "", disabled: false, listeners: {}, files: [], dataset: {}, children: [], parentElement: null,
      addEventListener(type, fn) { this.listeners[type] = fn; },
      setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; }, querySelectorAll() { return []; },
      append(child) { this.children.push(child); child.parentElement = this; },
      contains(child) { return this === child || this.children.some(node => node.contains(child)); },
      remove() { this.parentElement.children = this.parentElement.children.filter(node => node !== this); },
      closest(selector) { return selector === "[data-learning-action]" && this.dataset.learningAction ? this : null; }, focus() {},
      async fire(type, event = {}) {
        const input = { preventDefault() {}, target: this, ...event };
        await this.listeners[type]?.(input);
        if (this.parentElement) await this.parentElement.fire(type, input);
        await new Promise(setImmediate);
      } };
    let html = "";
    Object.defineProperty(e, "innerHTML", { get: () => html, set(value) {
      html = value;
      if (id === "market-data-instrument") e.options = [...value.matchAll(/<option value="([^"]*)"(?: data-asset-id="([^"]*)")?/g)]
        .map(([, value, assetId]) => ({ value, dataset: { assetId } }));
      if (["market-asset", "market-variant"].includes(id) || e.dataset.learningField === "asset" || e.dataset.learningField === "variant") {
        const options = [...value.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
        if (!options.includes(e.value)) e.value = options[0] || "";
      }
      if (id === "market-birth-inputs") {
        for (const [, key] of value.matchAll(/\bid="([^"]+)"/g)) elements.set(key, make(key));
        for (const key of Object.keys(fields).filter(k => /^(birthDate|birthTime|timeZone|timeBasis|birthSource)/.test(k))) delete fields[key];
        for (const m of value.matchAll(/<input\b[^>]*name="([^"]+)"[^>]*>/g)) {
          const child = make(m[1]); child.value = m[0].match(/value="([^"]*)"/)?.[1] || ""; fields[m[1]] = child;
        }
        for (const m of value.matchAll(/<select name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
          const child = make(m[1]); child.value = m[2].match(/<option value="([^"]+)"[^>]* selected/)?.[1] || m[2].match(/<option value="([^"]+)"/)?.[1] || ""; fields[m[1]] = child;
        }
      }
    } });
    if (id === "market-data-instrument") Object.defineProperty(e, "selectedOptions", { get: () => (e.options || []).filter(o => o.value === e.value) });
    return e;
  };
  const names = [...readFileSync(new URL("../market.html", import.meta.url), "utf8").matchAll(/\bname="([^"]+)"/g)].map(m => m[1]).filter(n => n !== "viewport");
  for (const name of names) fields[name] = make(name);
  const ids = [...readFileSync(new URL("../market.html", import.meta.url), "utf8").matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  for (const id of ids) elements.set(id, make(id));
  const page = readFileSync(new URL("../market.html", import.meta.url), "utf8");
  for (const match of page.matchAll(/<select\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const element = elements.get(match[1]);
    element.options = [...match[2].matchAll(/<option value="([^"]+)"/g)].map(([, value]) => ({ value }));
    element.value = element.options[0]?.value || "";
  }
  elements.get("market-learning-template").content = { firstElementChild: { cloneNode() {
    const card = make("learning-card"), nodes = new Map(), template = page.match(/<template id="market-learning-template">([\s\S]*?)<\/template>/)[1];
    for (const match of template.matchAll(/<[^>]*\bdata-learning-(field|action)="([^"]+)"[^>]*>|<[^>]*\bdata-learning-(title|time|notice|tasks|mode|common|choices|dedicated)\b[^>]*>/g)) {
      const kind = match[1] || match[3], value = match[2], node = make(kind + ":" + (value || ""));
      node.dataset["learning" + kind[0].toUpperCase() + kind.slice(1)] = value || "";
      if (kind === "field" && value === "scope") node.options = [{ value: "dedicated" }, { value: "common" }];
      nodes.set(value ? `[data-learning-${kind}="${value}"]` : `[data-learning-${kind}]`, node); card.append(node);
    }
    card.querySelector = selector => nodes.get(selector) || null; return card;
  } } };
  const learnField = name => elements.get("market-learning-cards").children.at(-1).querySelector(`[data-learning-field="${name}"]`);
  const learnAction = name => elements.get("market-learning-cards").children.at(-1).querySelector(`[data-learning-action="${name}"]`);
  const learnNode = name => elements.get("market-learning-cards").children.at(-1).querySelector(`[data-learning-${name}]`);
  fields.type.value = "stock";
  fields[Symbol.iterator] = function* () { yield* Object.values(this); };
  elements.get("market-asset-form").elements = fields;
  const btcRecord = { ...record, recordId: "btc", kind: "onchain", source: "用户指定" };
  const btc = { assetId: "btc-usd-cmc", name: "比特币", type: "crypto", symbol: "BTC", market: "", chain: "Bitcoin", quoteCurrency: "USD", priceBasis: "unadjusted", dataSource: "cmc", dayBoundary: { timeZone: "UTC", openTime: "00:00", closeTime: "00:00", closeDayOffset: 1 }, barCount: 0,
    variants: ["female", "male"].map(gender => ({ ...btcRecord, record: btcRecord, variantId: `btc-${gender}`, gender, ready: true, kind: "onchain", models: Object.fromEntries(["1d","1M","1Y"].map(interval => [interval,{interval,generation:3,step:12,status:"READY",resultComplete:true,experienceVersion:3,predictionReady:true,lastTrainedSession:Date.UTC(2021,0,11)}])) })) };
  btc.dataAssetId = "btc-data";
  const dataSource = { ...btc, assetId: "btc-data", variants: [] };
  delete dataSource.dataAssetId;
  const pendingDirections=[],pendingStatuses=[],pendingControls=[];let provideCalendar=false,deferStatus=false,deferControl=false;
  const assets = [btc], requests = []; let jobs = [], barsData = [], featureVersion = "market-bazi-shared-v6", learningVersion = 6, resultVersion = 8;
  globalThis.window = { scrollX: 0, scrollY: 500, scrollTo({ left, top }) { this.scrollX = left; this.scrollY = top; }, LightweightCharts: chartMock.library, addEventListener(type, fn) { lifecycle[type] = fn; }, removeEventListener(type) { delete lifecycle[type]; } };
  globalThis.document = { documentElement:{clientWidth:1320},querySelector:()=>({style:{setProperty(k,v){lifecycle.scale=v;}}}), getElementById: id => { assert.ok(elements.has(id), id); return elements.get(id); } };
  globalThis.FormData = class { constructor(f) { this.f = f; } get(k) { return this.f.elements[k]?.disabled ? null : this.f.elements[k]?.value ?? null; } };
  globalThis.setInterval = fn => { intervals.push(fn); return intervals.length; };
  const frames=new Map();let frameSequence=0;globalThis.requestAnimationFrame=fn=>{frames.set(++frameSequence,fn);return frameSequence;};globalThis.cancelAnimationFrame=id=>frames.delete(id);
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options }); const u = new URL(url, "http://127.0.0.1:8788"); let data;
    if(u.pathname.endsWith("/directions")){
      const interval=u.searchParams.get("interval"),entry={model:structuredClone(assets.flatMap(a=>a.variants).find(v=>v.variantId===u.searchParams.get("variantId")).models[interval])};
      if(interval!=="1d")return {ok:true,body:new ReadableStream({start(controller){controller.close();}})};
      return {ok:true,body:new ReadableStream({start(controller){entry.controller=controller;pendingDirections.push(entry);},cancel(){entry.cancelled=true;}})};
    }
    if (options?.method === "POST") {
      const p = JSON.parse(options.body);
      if (u.pathname.endsWith("/learning-control")) {
        const affected=new Set(jobs.filter(j=>j.type==="learn").map(j=>j.variantId));
        const models=assets.flatMap(a=>a.variants).filter(v=>affected.has(v.variantId)&&v.models["1d"]).map(v=>{const status=p.action==="resume"?"BUILDING":p.action==="delete"?"STOPPED":"PAUSED";Object.assign(v.models["1d"],{status,resultComplete:false,publicationRevision:(v.models["1d"].publicationRevision||0)+Number(p.action!=="resume"),predictionReady:p.action!=="resume"});return{variantId:v.variantId,interval:"1d",...v.models["1d"]};});
        if (p.action === "pause") jobs = jobs.map(j => j.type === "learn" && ["TRAIN", "QUEUED"].includes(j.phase) ? {...j,resumePhase:j.phase,phase:"PAUSED"} : j);
        if (p.action === "resume") jobs = jobs.map(j => j.type === "learn" && j.phase === "PAUSED" ? {...j,phase:j.resumePhase} : j);
        if (p.action === "delete") jobs = jobs.filter(j => j.type !== "learn");
        data = { affectedIds: [], deletedCount: 0, jobs: jobs.filter(j => j.type === "learn"), models };
      }
      else if (u.pathname.endsWith("/assets")) assets.push({ ...[dataSource].find(a => a.assetId === p.dataAssetId), assetId: p.assetId, dataAssetId: p.dataAssetId, name: p.name,
        variants: p.birthRecords.map(r => ({ ...r, record: { ...r, gender: p.gender }, variantId: `${p.assetId}-${r.kind}-${p.gender}`, gender: p.gender, ready: !!r.birthTime, models: {} })) });
      if (u.pathname.endsWith("/download")) {
        data = { id: "fake-download", type: "update", phase: "DONE", assetId: p.instrumentId.slice(6), from: p.from, to: p.to, updatedAt: requests.length };
        jobs = [data];
      } else if (!u.pathname.endsWith("/learning-control")) { data = { id: "fake-job", phase: "DONE", jobs: [] }; jobs = [{ ...data, assetId: p.assetId || p.asset.assetId, updatedAt: requests.length }]; }
    } else if (u.pathname.endsWith("/status")) data = { assets: assets.filter(a => a.dataAssetId), dataSources: [{...dataSource,barCount:btc.barCount}, ...assets.filter(a => !a.dataAssetId)], jobs, serviceVersion: "offline-current", featureVersion, learningVersion, resultVersion, modelAlgorithm: "lightgbm-v2", alpacaConfigured: false };
    else if (u.pathname.endsWith("/bars")) data = barsData;
    else if (u.pathname.endsWith("/accuracy")) {
      const q=u.searchParams,source=assets.find(a=>a.assetId===q.get("sourceAssetId")),variant=source.variants.find(v=>v.variantId===q.get("sourceVariantId"));
      data={assetId:q.get("assetId"),variantId:q.get("variantId"),assetName:"人工核对",rows:[],metrics:predictionMetrics([]),interval:q.get("interval"),
        from:new Date(Number(q.get("from"))).toISOString().slice(0,10),to:new Date(Number(q.get("to"))-DAY_MS).toISOString().slice(0,10),
        modelSource:{assetId:source.assetId,variantId:variant.variantId,interval:q.get("sourceInterval"),variant},model:variant.models[q.get("sourceInterval")]};
    }
    else if (u.pathname.endsWith("/forecast")) {
      const variant = assets.flatMap(a => a.variants).find(v => v.variantId === u.searchParams.get("variantId"));
      const asset = assets.find(a => a.variants.includes(variant)), day = u.searchParams.get("day"), interval = u.searchParams.get("interval");
      const bar = barsData.find(b => (interval === "1M" ? new Date(b.startMs).toISOString().slice(0, 10) : b.calendarDay) === day) || null;
      data = { asset, variant, interval, bar, target: { day, referenceDay: day, startMs: bar?.startMs ?? Date.parse(day), endMs: bar?.endMs ?? Date.parse(day) + DAY_MS }, panels: [], calendar: provideCalendar ? {key:"calendar-contract",sections:[{type:"day",title:"流日",items:[{top:"1.15",pillar:null,data:"",forecastKey:"1d:2027-01-15"}]}]} : null, forecast: { kind: variant.models?.[interval]?.status === "BUILDING" ? "UNTRAINED" : "UNAVAILABLE", result: null, reason: "出生资料待补 · " + day, model:variant.models?.[interval] }, chartFeedback: null };
    }
    else throw new Error("页面不应请求未使用的接口：" + url);
    data=structuredClone(data);
    if (u.pathname.endsWith("/status") && deferStatus) await new Promise(resolve => pendingStatuses.push(resolve));
    if (u.pathname.endsWith("/learning-control") && deferControl) await new Promise(resolve => pendingControls.push(resolve));
    if (u.pathname.endsWith("/forecast") && deferVerification) await new Promise(resolve => pendingVerifications.push({ resolve, data }));
    if (u.pathname.endsWith("/accuracy") && deferAccuracy) await new Promise(resolve => pendingAccuracies.push(resolve));
    const error = u.pathname.endsWith("/accuracy") ? accuracyError : null;
    return { ok: !error, json: async () => ({ ok: !error, data, error }) };
  };
  try {
    await import(`../src/market.js?offline-dom=1`); await new Promise(setImmediate);
    assert.ok(elements.get("market-bazi-panel").textContent.includes("出生资料待补"), "首次打开不等待历史预测归档也应完成排盘响应");
    assert.ok(!requests.some(r => r.url.includes("/results?")), "首次打开不读取页面未使用的完整预测归档");
    assert.equal(elements.get("market-variant").value, "btc-female");
    assert.equal(elements.get("market-from").value, "2021-01-01");
    assert.ok(!requests.some(r => r.options?.method === "POST"));
    assert.equal(lifecycle.scale,'1');globalThis.document.documentElement.clientWidth=660;lifecycle.resize();lifecycle.resize();assert.equal(frames.size,1);assert.equal(lifecycle.scale,'1');for(const fn of frames.values())fn();frames.clear();assert.equal(lifecycle.scale,'0.5');assert.equal(chartMock.calls.findLast(c=>c[0]==='options')[1].layout.fontSize,6);
    const toggler=learnAction("toggle"),list=learnNode("tasks"),requestCount=requests.length;
    await toggler.fire('click');assert.equal(list.hidden,true);assert.equal(toggler['aria-expanded'],'false');
    await intervals[0]();assert.equal(list.hidden,true);await toggler.fire('click');assert.equal(list.hidden,false);
    await toggler.fire('click');assert.equal(list.hidden,true);await toggler.fire('click');assert.equal(list.hidden,false);
    assert(requests.slice(requestCount).every(r=>r.url.endsWith('/status')),'折叠及resize不发学习/预测请求');

    const accuracyCalls = () => requests.filter(r => r.url.includes("/accuracy?")).length;
    assert.equal(accuracyCalls(), 0, "打开页面不自动核对");
    assert.equal(elements.get("market-accuracy").innerHTML, "");
    elements.get("market-accuracy-from").value = "2021-01-01"; elements.get("market-accuracy-to").value = "2021-01-10";
    await elements.get("market-accuracy-button").fire("click");
    assert.equal(accuracyCalls(), 1); assert.ok(elements.get("market-accuracy").innerHTML.includes("已学习12次"));
    let accuracyQuery = new URL(requests.findLast(r => r.url.includes("/accuracy?")).url, "http://local").searchParams;
    assert.equal(accuracyQuery.get("from"), String(Date.UTC(2021, 0, 1))); assert.equal(accuracyQuery.get("to"), String(Date.UTC(2021, 0, 11)));
    assert.equal(accuracyQuery.get("variantId"), "btc-female"); assert.equal(accuracyQuery.get("interval"), "1d");
    await intervals[0](); assert.equal(accuracyCalls(), 1, "轮询不重复核对");
    const mainPeriod = elements.get("market-period").value;
    elements.get("market-accuracy-period").value = "1M"; await elements.get("market-accuracy-period").fire("change");
    assert.equal(accuracyCalls(), 1); assert.equal(elements.get("market-accuracy").innerHTML, "");
    await elements.get("market-accuracy-button").fire("click");
    accuracyQuery = new URL(requests.findLast(r => r.url.includes("/accuracy?")).url, "http://local").searchParams;
    assert.equal(accuracyQuery.get("interval"), "1M"); assert.equal(elements.get("market-period").value, mainPeriod, "核对周期独立于图表周期");
    elements.get("market-accuracy-from").value = "2021-02-01";
    await elements.get("market-accuracy-button").fire("click"); assert.equal(accuracyCalls(), 2); assert.ok(elements.get("market-accuracy-status").textContent.includes("有效"));
    elements.get("market-accuracy-from").value = "2021-01-01"; deferAccuracy = true;
    const lateAccuracy = elements.get("market-accuracy-button").fire("click"); await new Promise(setImmediate);
    assert.equal(elements.get("market-accuracy-button").disabled, true);
    elements.get("market-accuracy-to").value = "2021-01-11"; await elements.get("market-accuracy-to").fire("change");
    pendingAccuracies.shift()(); await lateAccuracy;
    assert.equal(elements.get("market-accuracy").innerHTML, ""); assert.equal(elements.get("market-accuracy-button").disabled, false); deferAccuracy = false;
    accuracyError = "接口不存在。"; await elements.get("market-accuracy-button").fire("click");
    assert.ok(elements.get("market-accuracy-status").textContent.includes("重新启动项目")); assert.equal(elements.get("market-accuracy-button").disabled, false); accuracyError = null;
    // 模拟网络快照和旧请求晚回：新代开始/完成各刷新一次，逐B及其他组合不重绘。
    const verCount=()=>requests.filter(r=>r.url.includes("/forecast?")).length;
    deferVerification=true;const latePair=elements.get("market-refresh").fire("click");await new Promise(setImmediate);const oldPair=pendingVerifications.at(-1);
    deferAccuracy=true;const oldAccuracy=elements.get("market-accuracy-button").fire("click");await new Promise(setImmediate);
    btc.variants[0].models["1d"]={generation:4,step:12,status:"BUILDING",resultComplete:false,experienceVersion:2};deferVerification=false;
    const beforeStart=verCount();await intervals[0]();await new Promise(setImmediate);assert.equal(verCount(),beforeStart+1);
    oldPair.data.forecast={kind:"CURRENT",model:{generation:3,status:"READY",resultComplete:true},result:{direction:1,contributions:[]}};oldPair.resolve();pendingAccuracies.shift()();await latePair;await oldAccuracy;deferAccuracy=false;pendingVerifications.splice(pendingVerifications.indexOf(oldPair),1);
    assert.equal(elements.get("market-accuracy").innerHTML,"");assert.match(elements.get("market-result").innerHTML,/^<p>出生资料待补 · [^<]+<\/p>$/);assert.equal(elements.get("market-prediction-title").textContent,"预测结果：待学习");
    const beforeProgressOnly=verCount();btc.variants[0].models["1d"].step=13;await intervals[0]();assert.equal(verCount(),beforeProgressOnly);
    btc.variants[1].models["1d"]={generation:99,status:"READY",resultComplete:true};await intervals[0]();assert.equal(verCount(),beforeProgressOnly);
    btc.variants[0].models["1d"]={...btc.variants[0].models["1d"],status:"READY",resultComplete:true};await intervals[0]();await new Promise(setImmediate);assert.equal(verCount(),beforeProgressOnly+1);
    btc.variants[0].models["1d"]={...btc.variants[0].models["1d"],generation:5};await intervals[0]();await new Promise(setImmediate);assert.equal(verCount(),beforeProgressOnly+2,"零更新批也按新代刷新");
    // 方向逐行晚到也不能覆盖新代，模拟fetch忽略abort以核对显式响应守卫。
    const directionNode={dataset:{directionKey:"1d:2027-01-15"},innerHTML:""};elements.get("market-timeline").querySelectorAll=selector=>selector==="[data-direction-key]"?[directionNode]:[];
    provideCalendar=true;await elements.get("market-refresh").fire("click");await new Promise(setImmediate);assert.equal(pendingDirections.length,1);
    btc.variants[0].models["1d"]={...btc.variants[0].models["1d"],generation:6};await intervals[0]();await new Promise(setImmediate);assert.equal(pendingDirections.length,2);
    pendingDirections[0].controller.enqueue(new TextEncoder().encode(JSON.stringify({key:directionNode.dataset.directionKey,...pendingDirections[0].model,direction:1})+"\n"));await new Promise(setImmediate);assert.ok(!directionNode.innerHTML.includes("↑"));assert.equal(pendingDirections[0].cancelled,true);
    pendingDirections[1].controller.enqueue(new TextEncoder().encode(JSON.stringify({key:directionNode.dataset.directionKey,...pendingDirections[1].model,direction:-1})+"\n"));await new Promise(setImmediate);assert.ok(directionNode.innerHTML.includes("↓"));pendingDirections[1].controller.close();await new Promise(setImmediate);provideCalendar=false;
    // 同一代重新发布也必须拒绝旧方向流，普通进度不重排盘。
    btc.variants[0].models["1d"]={...btc.variants[0].models["1d"],status:"PAUSED",resultComplete:false,publicationRevision:1,predictionReady:true};
    await intervals[0]();await new Promise(setImmediate);const beforePublication=verCount();
    btc.variants[0].models["1d"].step++;await intervals[0]();assert.equal(verCount(),beforePublication);
    provideCalendar=true;await elements.get("market-refresh").fire("click");await new Promise(setImmediate);const oldPublication=pendingDirections.at(-1);
    btc.variants[0].models["1d"].publicationRevision=2;await intervals[0]();await new Promise(setImmediate);const newPublication=pendingDirections.at(-1);
    assert.notEqual(newPublication,oldPublication);assert.equal(newPublication.model.generation,oldPublication.model.generation);
    oldPublication.controller.enqueue(new TextEncoder().encode(JSON.stringify({key:directionNode.dataset.directionKey,...oldPublication.model,direction:1,predictionClass:"BIG_UP"})+"\n"));await new Promise(setImmediate);
    assert.equal(oldPublication.cancelled,true);assert.ok(!directionNode.innerHTML.includes("↑"));
    newPublication.controller.enqueue(new TextEncoder().encode(JSON.stringify({key:directionNode.dataset.directionKey,...newPublication.model,direction:-1,predictionClass:"BIG_DOWN"})+"\n"));await new Promise(setImmediate);
    assert.ok(directionNode.innerHTML.includes("大跌"));newPublication.controller.close();await new Promise(setImmediate);provideCalendar=false;
    assert.ok(learnField("variant").innerHTML.includes("女命") && !learnField("variant").innerHTML.includes("男命"));
    await learnAction("start").fire("click");
    const learning = JSON.parse(requests.findLast(r => r.url.endsWith("/learn")).options.body);
    assert.equal(learning.interval, "1d"); assert.equal(learning.assetId, "btc-usd-cmc"); assert.equal(learning.variantId, "btc-female"); assert.equal(learning.from, Date.UTC(2021, 0, 1));
    learnField("period").value = "1M"; await learnField("period").fire("input"); await learnAction("start").fire("click");
    assert.equal(JSON.parse(requests.findLast(r => r.url.endsWith("/learn")).options.body).interval, "1M");
    assert.equal(elements.get("market-period").value, mainPeriod, "学习设置不改变独立结果查看周期");
    await elements.get("market-learning-delete-all").fire("click");
    assert.deepEqual(JSON.parse(requests.findLast(r => r.url.endsWith("/learning-control")).options.body), { action: "delete", all: true });
    // 控制确认后立即恢复按钮；全页状态读延迟或旧快照晚到都不得阻塞/撤销切换。
    const baseRound={type:"learn",assetId:"btc-usd-cmc",variantId:"btc-female",interval:"1d",from:Date.UTC(2021,0,1),to:Date.UTC(2021,0,4),groupId:"control-group",roundCount:2,startedAt:1};
    jobs=[{...baseRound,id:"r1",roundNumber:1,phase:"TRAIN"},{...baseRound,id:"r2",roundNumber:2,phase:"QUEUED"}];
    await intervals[0]();deferStatus=true;deferControl=true;
    const oldStatus=intervals[0]();await new Promise(setImmediate);assert.equal(pendingStatuses.length,1);
    const pausedClick=learnAction("start").fire("click");await new Promise(setImmediate);
    assert.equal(learnAction("start").textContent,"正在暂停……");assert.equal(learnAction("start").disabled,true);
    pendingControls.shift()();await pausedClick;await new Promise(setImmediate);
    assert.equal(learnAction("start").textContent,"继续本组");assert.equal(learnAction("start").disabled,false);
    pendingStatuses.shift()();await oldStatus;await new Promise(setImmediate);
    assert.equal(learnAction("start").textContent,"继续本组","旧TRAIN快照不能覆盖暂停确认");
    const resumedClick=learnAction("start").fire("click");await new Promise(setImmediate);
    assert.equal(learnAction("start").textContent,"正在继续……");pendingControls.shift()();await resumedClick;await new Promise(setImmediate);
    assert.equal(learnAction("start").textContent,"暂停本组");assert.equal(learnAction("start").disabled,false);
    const secondPause=learnAction("start").fire("click");await new Promise(setImmediate);pendingControls.shift()();await secondPause;await new Promise(setImmediate);
    assert.equal(learnAction("start").textContent,"继续本组");
    deferStatus=false;deferControl=false;for(const resolve of pendingStatuses.splice(0))resolve();await new Promise(setImmediate);await new Promise(setImmediate);
    await elements.get("market-learning-delete-all").fire("click");await new Promise(setImmediate);assert.equal(jobs.filter(j=>j.type==="learn").length,0);
    jobs=[{...baseRound,id:'failed-round',phase:'FAILED',executionStartedAt:1,elapsedMs:100,error:'隔离学习失败'}];
    await intervals[0]();assert.match(elements.get('market-notice').textContent,/隔离学习失败/);assert.match(learnNode("time").textContent,/最近一轮：暂无/);assert.doesNotMatch(learnNode("tasks").innerHTML,/本次处理未完成/);
    elements.get('market-notice').textContent='后续通知';await intervals[0]();assert.equal(elements.get('market-notice').textContent,'后续通知');jobs=[];
    assert.equal(elements.get("market-data-instrument").value, "");
    assert.ok(elements.get("market-update").disabled);
    elements.get("market-data-instrument").value = "asset:btc-data";
    elements.get("market-data-from").value = "2021-01-01";
    await elements.get("market-data-instrument").fire("change");
    await elements.get("market-update").fire("click");
    const bounded = JSON.parse(requests.findLast(r => r.url.endsWith("/download")).options.body);
    assert.equal(bounded.instrumentId, "asset:btc-data"); assert.equal(bounded.from, Date.UTC(2021, 0, 1)); assert.ok(bounded.to > bounded.from);
    requests.length = 0;
    btc.barCount = 1; await intervals[0]();
    fields.assetChoice.value = ""; await fields.assetChoice.fire("change");
    elements.get("market-asset-form").dataset.assetId = "new-stock";
    for (const [k, value] of Object.entries({ dataAssetId: "btc-data", name: "新资产", type: "crypto", birthDateTime0: "1980-01-01T10:00", timeZone0: "UTC" })) fields[k].value = value;
    await elements.get("market-asset-form").fire("submit");
    const save = requests.find(r => r.url.endsWith("/assets") && r.options?.method === "POST"); assert.ok(save);
    assert.equal(JSON.parse(save.options.body).birthRecords.length, 2);
    assert.equal(JSON.parse(save.options.body).gender, "male");
    assert.equal(elements.get("market-asset").value, "new-stock");
    assert.ok(!elements.get("market-data-instrument").options.some(o => o.dataset.assetId === "new-stock"));
    assert.ok(!requests.some(r => r.url.endsWith("/download")));
    assert.ok(!elements.has("market-file") && !requests.some(r => r.url.endsWith("/import")));
    assert.ok(!elements.has("market-mode"));
    assert.ok(requests.every(r => !new URL(r.url, "http://local").searchParams.has("mode")));
    barsData = [{ startMs: Date.UTC(2021, 0, 1), endMs: Date.UTC(2021, 1, 1), open: 10, high: 12, low: 9, close: 11, volume: 1, dayCount: 1, complete: false }];
    elements.get("market-period").value = "1M"; await elements.get("market-period").fire("change");
    assert.ok(elements.has("market-chart-canvas") && !elements.get("market-chart").innerHTML.includes("<svg")); assert.equal(elements.get("market-download").disabled, false);
    await elements.get("market-download").fire("click");
    const exported = JSON.parse(requests.findLast(r => r.url.endsWith("/export")).options.body); assert.equal(exported.interval, "1M"); assert.equal(exported.assetId, "new-stock");
    // 真正的图表回调驱动选择；迟到A不得覆盖B，hover不请求排盘。
    elements.get("market-period").value = "1d";
    barsData = [3, 4].map(d => ({ startMs: Date.UTC(2021, 1, d), endMs: Date.UTC(2021, 1, d + 1), calendarDay: `2021-02-0${d}`, open: 10, high: 12, low: 9, close: 11, volume: 1 }));
    await elements.get("market-period").fire("change");
    const verifyCount = () => requests.filter(r => r.url.includes("forecast?")).length;
    const initialVerifies = verifyCount();
    const click = d => chartMock.events.click({ time: `2021-02-0${d}`, seriesData: new Map([[chartMock.series, {}]]) });
    click(4); await new Promise(setImmediate); assert.equal(verifyCount(), initialVerifies + 1, "独立排盘选择后，点击K线按该根重新配对");
    click(4); await new Promise(setImmediate); assert.equal(verifyCount(), initialVerifies + 1, "重复选同根只用当前配对");
    chartMock.events.hover({ time: "2021-02-03", seriesData: new Map([[chartMock.series, {}]]) }); await new Promise(setImmediate); assert.equal(verifyCount(), initialVerifies + 1);
    deferVerification = true; click(3); click(4); await new Promise(setImmediate);
    assert.equal(pendingVerifications.length, 2);
    pendingVerifications[1].resolve(); await new Promise(setImmediate);
    pendingVerifications[0].resolve(); await new Promise(setImmediate);
    assert.ok(elements.get("market-bazi-panel").textContent.includes("2021-02-04"));assert.equal(elements.get("market-prediction-title").textContent,"预测结果：不可用");
    deferVerification = false;
    const beforeRefresh = verifyCount(); await elements.get("market-refresh").fire("click"); assert.equal(verifyCount(), beforeRefresh + 1);
    assert.ok(!requests.some(r => r.url.includes("/results?")), "刷新和日期切换同样不依赖历史归档");
    const beforeProgress = verifyCount(); jobs = [{ id: "progress-only", assetId: "new-stock", phase: "TRAIN", updatedAt: 99 }];
    await intervals[0](); await new Promise(setImmediate); assert.equal(verifyCount(), beforeProgress, "任务进度不重算所选排盘");
    // 行情改版与旧响应不混版，失败不缓存，重新点击可恢复。
    deferVerification = true; click(3); await new Promise(setImmediate);
    const late = pendingVerifications.at(-1); late.data.bar = { ...late.data.bar, close: 11.5 }; late.resolve(); await new Promise(setImmediate);
    assert.ok(elements.get("market-notice").textContent.includes("行情已更新"));
    deferVerification = false; click(3); await new Promise(setImmediate); assert.ok(elements.get("market-bazi-panel").textContent.includes("2021-02-03"));
    const posts = requests.filter(r => r.options?.method === "POST").length;
    await intervals[0](); await new Promise(setImmediate);
    assert.equal(requests.filter(r => r.options?.method === "POST").length, posts);
    assert.ok(!elements.get("market-notice").textContent.includes("undefined"));
    // 原BTC仅列在行情来源中时，仍以原编号和链上出生资料恢复选择，不新建资产或搬迁学习记录。
    delete btc.dataAssetId;
    const publicBtc = { ...btc, assetId: "btc-usd-bitstamp", dataSource: "bitstamp",
      variants: btc.variants.map(v => ({ ...v, variantId: "public-" + v.variantId })) };
    assets.push(publicBtc, { ...dataSource, assetId: "bitstamp-unused", name: "仅行情", variants: [] });
    const preservedBtc = JSON.stringify([btc, publicBtc]);
    await intervals[0]();
    for (const id of [btc.assetId, publicBtc.assetId]) assert.ok(elements.get("market-asset").innerHTML.includes('value="' + id + '"'), "原BTC须恢复到已命名资产选择");
    assert.ok(!elements.get("market-asset").innerHTML.includes('value="bitstamp-unused"'), "未命名行情不能混入资产列表");
    elements.get("market-bazi-panel").textContent = "等待原BTC预测";
    elements.get("market-asset").value = publicBtc.assetId; await elements.get("market-asset").fire("change");
    assert.equal(elements.get("market-variant").value, "public-btc-female");
    assert.ok(elements.get("market-bazi-panel").textContent.includes("出生资料待补"), "原BTC必须实际走排盘预测入口");
    const btcForecast = new URL(requests.findLast(r => r.url.includes("forecast?")).url, "http://local").searchParams;
    assert.equal(btcForecast.get("assetId"), publicBtc.assetId); assert.equal(btcForecast.get("variantId"), "public-btc-female");
    assert.ok(elements.get("market-accuracy-model").innerHTML.includes("public-btc-female"));
    assert.ok(elements.get("market-accuracy-asset").innerHTML.includes("public-btc-female"));
    await elements.get("market-learning-add").fire("click");
    assert.equal(learnField("asset").value, publicBtc.assetId);
    assert.equal(learnField("variant").value, "public-btc-female");
    assert.ok(!learnField("variant").innerHTML.includes("男命"), "BTC原有男命学习限制保持");
    await intervals[0](); assert.equal(elements.get("market-asset").value, publicBtc.assetId);
    assert.equal(JSON.stringify([btc, publicBtc]), preservedBtc);
    assert.equal(requests.filter(r => r.options?.method === "POST").length, posts, "恢复选择不新建资产、不自动学习");
    learningVersion = undefined; await intervals[0](); await new Promise(setImmediate);
    await learnAction("start").fire("click");
    assert.equal(learnAction("start").disabled, true);
    assert.ok(elements.get("market-notice").textContent.includes("旧接口版本"));
    assert.equal(requests.filter(r => r.options?.method === "POST").length, posts);
    learningVersion = 6; resultVersion = undefined; await intervals[0](); await new Promise(setImmediate);
    await elements.get("market-refresh").fire("click");
    assert.ok(elements.get("market-notice").textContent.includes("旧接口版本"));
    assert.equal(requests.filter(r => r.options?.method === "POST").length, posts);
    resultVersion = 8; featureVersion = "old-calendar"; await intervals[0](); await new Promise(setImmediate);
    await learnAction("start").fire("click");
    assert.ok(elements.get("market-notice").textContent.includes("旧接口版本"));
    assert.equal(requests.filter(r => r.options?.method === "POST").length, posts);
    lifecycle.pagehide({ persisted: true }); assert.equal(chartMock.calls.filter(c => c[0] === "remove").length, 0, "浏览器缓存恢复仍使用原图表");
    lifecycle.pagehide({ persisted: false }); assert.equal(chartMock.calls.filter(c => c[0] === "remove").length, 1);
  } finally { for (const [k, value] of Object.entries(original)) if (value === undefined) delete globalThis[k]; else globalThis[k] = value; }
});


test("B01 十二节公历次日换月，立春至惊蛰与跨年/闰日只归属一次", () => {
  const from = Date.UTC(2021, 1, 1), to = Date.UTC(2021, 2, 10), periods = baziMonths(from, to);
  const spring = periods.find(p => p.jie === "立春");
  assert.equal(new Date(spring.exactJieMs).toISOString(), "2021-02-03T14:58:48.000Z");
  assert.equal(new Date(spring.startMs).toISOString(), "2021-02-04T00:00:00.000Z");
  assert.equal(new Date(spring.endMs).toISOString(), "2021-03-06T00:00:00.000Z");
  assert.equal(spring.ganZhi, "庚寅");
  for (const [a, b] of [[from, to], [Date.UTC(2023, 11, 1), Date.UTC(2024, 2, 15)]]) {
    const months = baziMonths(a, b);
    for (let at = a; at < b; at += DAY_MS) assert.equal(months.filter(p => p.startMs <= at && at < p.endMs).length, 1);
    assert.ok(months.every((p, i) => !i || months[i - 1].endMs === p.startMs));
  }
  const shifted = baziMonths(from, to, -480).find(p => p.jie === "立春");
  assert.equal(shifted.offsetMinutes, -480);
  assert.equal(baziMonths(Date.UTC(2021, 0, 1), Date.UTC(2021, 0, 10), 480).find(p => p.jie === "小寒").startMs, Date.UTC(2021, 0, 6));
  assert.equal(baziMonths(Date.UTC(2021, 0, 1), Date.UTC(2021, 0, 10), -480).find(p => p.jie === "小寒").startMs, Date.UTC(2021, 0, 5));
  assert.throws(() => baziMonths(to, from));
});

test("B02 当日原局岁运、应期条件进入实际学习输入，交节当日不提前换年换月", () => {
  const v = { ...record, gender: "female" }, before = buildMarketSample(v, Date.UTC(2021, 1, 3)), after = buildMarketSample(v, Date.UTC(2021, 1, 4));
  const pillar = (s, layer) => s.timing.transit.find(p => p.layer === layer)?.ganZhi;
  assert.deepEqual(before.timing.natal, ["戊子", "甲子", "戊申", "辛酉"]);
  assert.equal(pillar(before, "year"), "庚子"); assert.equal(pillar(before, "month"), "己丑");
  assert.equal(pillar(after, "year"), "辛丑"); assert.equal(pillar(after, "month"), "庚寅");
  assert.equal(pillar(after, "luck"), "癸亥"); assert.equal(pillar(after, "day"), "癸未");
  const current = after.features.filter(f => f.group === "CURRENT");
  assert.equal(after.timing.phases.entering + after.timing.phases.continuing, current.length);
  assert.equal(after.timing.phases.entering,current.length);
  assert.equal(after.timing.phases.continuing,0); assert.ok(after.timing.phases.exiting);
  assert.ok(after.features.every(f => f.descriptor.timing.sourceRules.length === 0));
  assert.ok(current.every(f => ["ENTERING", "CONTINUING"].includes(f.descriptor.timing.activation)));
  assert.ok(after.features.filter(f => f.group === "BACKGROUND").every(f => !Object.hasOwn(f.descriptor.timing,"activation")));
  assert.ok(after.features.every(f => !f.key.includes('"referenceMs"') && !f.key.includes('"validFrom"') && !f.key.includes('"effectKey"')));
  assert.ok(Math.abs(after.features.reduce((sum, f) => sum + f.x * f.x, 0) - 1) < 1e-12);
  const m = modelFixture(after);
  const entering = after.features.find(f => f.descriptor.timing.activation === "ENTERING");
  const changed = { ...entering, descriptor: { ...entering.descriptor, timing: { ...entering.descriptor.timing, activation: "CONTINUING" } } };
  assert.notEqual(stableKey(entering.descriptor), stableKey(changed.descriptor));
  const html = renderPrediction({ rows: [{ ...predict(m, after), baziTiming: after.timing, startMs: after.timing.startMs, endMs: after.timing.endMs,
    generation: 1, createdAt: 0 }], variant: { ready: true }, model: { generation: 1 } });
  assert.ok(!html.includes("对应八字、岁运与应期") && !html.includes("实际涨跌幅"));
  assert.ok(html.includes("模型上涨概率"));
});

test("B03 交运当天仍按当日0点取童限，次日进入真实大运；显式交易日期沿标准时匹配", () => {
  const v = { ...record, gender: "female" }, before = buildMarketSample(v, Date.UTC(2018, 2, 24)), after = buildMarketSample(v, Date.UTC(2018, 2, 25));
  assert.ok(!before.timing.transit.some(p => p.layer === "luck"));
  assert.equal(after.timing.transit.find(p => p.layer === "luck").ganZhi, "癸亥");
  const sameDay = buildMarketSample(v, Date.UTC(2018, 2, 25, 9), Date.UTC(2018, 2, 25, 16), "2018-03-25");
  assert.deepEqual(sameDay.features, after.features);
  assert.equal(sameDay.timing.endMs, Date.UTC(2018, 2, 25, 16));
  assert.throws(() => buildMarketSample(v, Date.UTC(2021, 0, 1), Date.UTC(2021, 0, 1)), /区间/);
});

test("P01 月学习匹配真实八字月和月应期，不带流日且不接受公历月起止", () => {
  const v = { ...record, gender: "female" }, from = Date.UTC(2021, 1, 4), to = Date.UTC(2021, 2, 6);
  const sample = buildMarketSample(v, from, to, "2021-02-04", "1M");
  assert.equal(sample.timing.interval, "1M"); assert.equal(sample.timing.granularity, "month"); assert.equal(sample.timing.segments.length, 1);
  assert.deepEqual(sample.timing.transit.map(p => [p.layer, p.ganZhi]), [["luck", "癸亥"], ["year", "辛丑"], ["month", "庚寅"]]);
  assert.ok(!sample.graph.nodes.some(n => n.layer === "transit" && ["day", "hour"].includes(n.position)));
  assert.ok(sample.features.filter(f => f.group === "CURRENT").every(f => f.descriptor.timing.granularity === "month"));
  assert.ok(sample.features.every(f => !f.descriptor.timing.layers.includes("day")));
  assert.ok(sample.features.every(f => f.descriptor.timing.sourceRules.length === 0));
  assert.ok(Math.abs(sample.features.reduce((sum, f) => sum + f.x ** 2, 0) - 1) < 1e-12);
  const model = modelFixture(sample);
  assert.equal(model.step, 1); assert.ok(Object.values(model.counts).every(n => n === 1));
  const html = renderPrediction({ rows: [{ ...predict(model, sample), interval: "1M", baziTiming: sample.timing, startMs: from, endMs: to, generation: 1, createdAt: 0 }], variant: { ready: true }, model: { generation: 1 } });
  assert.ok(!html.includes("预测周期：") && html.includes("当月进入应期") && !html.includes("流日："));
  assert.throws(() => buildMarketSample(v, Date.UTC(2021, 1, 1), Date.UTC(2021, 2, 1), "2021-02-01", "1M"), /完整八字月/);
  assert.throws(() => buildMarketSample(v, from, to, "2021-02-04", "1w"), /学习周期/);
});

test("P02 月内交运次日分段，童限和新大运按日数进入同一月样本而只反馈一次", () => {
  const from = Date.UTC(2018, 2, 6), to = Date.UTC(2018, 3, 6), change = Date.UTC(2018, 2, 25);
  const sample = buildMarketSample({ ...record, gender: "female" }, from, to, "2018-03-06", "1M");
  const parts = sample.timing.segments;
  assert.equal(parts.length, 2); assert.deepEqual(parts.map(p => [p.startMs, p.endMs]), [[from, change], [change, to]]);
  assert.ok(!parts[0].transit.some(p => p.layer === "luck")); assert.equal(parts[1].transit.find(p => p.layer === "luck").ganZhi, "癸亥");
  assert.ok(parts.every(p => !p.transit.some(p => p.layer === "day")));
  const newLuck = sample.features.filter(f => f.descriptor.roles.participants.some(n => n.layer === "transit" && n.position === "luck"));
  assert.ok(newLuck.length); assert.ok(newLuck.every(f => Math.abs(f.exposure - 12 / 31) < 1e-12));
  assert.ok(sample.features.every(f => f.exposure > 0 && f.exposure <= 1));
  assert.ok(Math.abs(sample.features.reduce((sum, f) => sum + f.x ** 2, 0) - 1) < 1e-12);
  const m = modelFixture(sample, -.8); assert.equal(m.step, 1); assert.ok(Object.values(m.counts).every(n => n === 1));
  const html = renderPrediction({ rows: [{ ...predict(m, sample), interval: "1M", baziTiming: sample.timing, startMs: from, endMs: to, generation: 1, createdAt: 0 }], variant: { ready: true }, model: { generation: 1 } });
  assert.ok(!html.includes("预测周期：") && !html.includes("流日："));
});

test("R01 前11期绝对均幅手算，涨跌同幅同强度，不作方向抵消或成交量加权", () => {
  const history = Array.from({ length: 11 }, (_, i) => ({ startMs: i, endMs: i + 1, change: i % 2 ? -.02 : .02 }));
  const up = withReturnStrength(labelFromCloses(106, 100), history), down = withReturnStrength(labelFromCloses(94, 100), history);
  assert.equal(RETURN_WINDOW, 11); assert.equal(up.benchmark.status, "READY"); assert.ok(Math.abs(up.benchmark.meanAbsChange - .02) < 1e-15);
  assert.ok(Math.abs(up.strength - 3) < 1e-12); assert.ok(Math.abs(down.strength - 3) < 1e-12);
  assert.ok(Math.abs(withReturnStrength(labelFromCloses(101, 100), history).strength - .5) < 1e-12);
  assert.deepEqual(withReturnStrength({ ...up, volume: 100 }, history).strength, withReturnStrength({ ...up, volume: 1 }, history).strength);
  assert.equal(withReturnStrength(up, history.slice(1)).strength, null);
  assert.equal(withReturnStrength(up, history.map((p, i) => i === 5 ? { ...p, change: null } : p)).benchmark.status, "MISSING_HISTORY");
  assert.equal(withReturnStrength(up, history.map(p => ({ ...p, change: 0 }))).benchmark.status, "ZERO_BASELINE");
  assert.throws(() => withReturnStrength(up, [...history, history[0]]));
  assert.throws(() => withReturnStrength(up, history.map(p => ({ ...p, change: Infinity }))));
  assert.throws(() => withReturnStrength({ ...up, change: Number.MAX_VALUE }, history));
});

test("A16/A17/A21 最近一轮单行展示实际进度、用时和累计计数，移除旧说明", () => {
  const variant={variantId:"v",models:{"1d":{integratedCount:120097,step:119979},"1M":{integratedCount:7,step:5}}},asset={assetId:"a",variants:[variant]};
  const job={id:"round15",type:"learn",assetId:"a",variantId:"v",phase:"TRAIN",roundNumber:15,roundCount:20,executionStartedAt:0,runningSince:0,elapsedMs:0,learning:{v:{completedCount:1169,totalCount:2861}}};
  const expected="最近一轮：第15／20轮，已处理1169/2861期，用时 00:14:58。日累计处理120097次，有效更新119979次。";
  assert.equal(renderLearningStatus(asset,"v",job,898000),expected);
  const paused={...job,phase:"PAUSED",runningSince:null,elapsedMs:898000};
  assert.equal(renderLearningStatus(asset,"v",paused,99999999),expected);
  assert.equal(renderLearningStatus(asset,"v"),"最近一轮：暂无。日累计处理120097次，有效更新119979次。");
  assert.equal(renderLearningStatus(null,"v"),"最近一轮：暂无。日累计处理0次，有效更新0次。");
  assert.equal(renderLearningStatus(asset,"v",null,0,"1M"),"最近一轮：暂无。八字月累计处理7次，有效更新5次。");
  assert.ok(renderLearningStatus(asset,"v",{...job,learning:null},0).includes("期数准备中"));
  const all={...asset,variants:[variant,{variantId:"v2",models:{"1d":{integratedCount:10,step:9}}}]},combined={...job,variantId:"all",learning:{...job.learning,v2:{completedCount:1,totalCount:3}}};
  const text=renderLearningStatus(all,"all",combined,898000);assert.ok(text.includes("已处理1170/2864期")&&text.includes("累计处理120107次，有效更新119988次"));
  const page=readFileSync(new URL('../market.html',import.meta.url),'utf8');assert.ok(!page.includes('market-learn-status'));
  assert.doesNotMatch(expected,/历史覆盖|最早日期|最后日期|幅度基准|本批|重学|历史重放/);
  const view=renderPrediction({displayKind:"CURRENT",model:{status:"STOPPED"},rows:[{...predict(newModel(),one),interval:"1d",generation:1}]});
  assert.doesNotMatch(view,/使用停止后保留的经验推演|训练完成模型推演|当前推演完成：|本周期最近处理日期：|本周期最近有效更新：/);
});

function chartFixture() {
  const calls = [], events = {}, series = { setData(data) { calls.push(["data", data]); } }, marker = { setMarkers(m) { calls.push(["markers", m]); }, detach() { calls.push(["detach"]); } };
  let visible = { from: "2021-02-03", to: "2021-02-04" };
  const chart = { applyOptions(options) { calls.push(["options",options]); }, addSeries(type, options) { calls.push(["series", options]); return series; },
    subscribeClick(fn) { events.click = fn; }, subscribeCrosshairMove(fn) { events.hover = fn; },
    unsubscribeClick(fn) { assert.equal(fn, events.click); calls.push(["unsubClick"]); }, unsubscribeCrosshairMove(fn) { assert.equal(fn, events.hover); calls.push(["unsubHover"]); },
    timeScale() { return { getVisibleRange: () => visible, setVisibleRange: r => { visible = r; calls.push(["range", r]); }, fitContent() { calls.push(["fit"]); } }; }, remove() { calls.push(["remove"]); } };
  const library = { CrosshairMode: { Normal: 0 }, CandlestickSeries: {}, createChart(canvas, options) { calls.push(["chart", options]); return chart; }, createSeriesMarkers() { return marker; } };
  return { library, calls, events, series };
}

test("K09—K11 v5时间映射、点击/悬停、视野、空数据和释放", () => {
  const f = chartFixture(), info = {}, status = {}, selected = [];
  const c = createMarketChart({ library: f.library, canvas: {}, info, status, onSelect: b => selected.push(b) });
  const bars = [3, 4].map(d => ({ startMs: Date.UTC(2021, 1, d), endMs: Date.UTC(2021, 1, d + 1), calendarDay: `2021-02-0${d}`, open: .00001, high: .00002, low: .000001, close: d === 3 ? .000015 : .000017, volume: 3 }));
  c.update(bars, "1d", "one"); c.select(bars[0]);
  assert.equal(f.calls.filter(x => x[0] === "chart").length, 1);
  assert.equal(f.calls.find(x => x[0] === "series")[1].priceFormat.formatter(.00001), "0.00001");
  assert.equal(chartDay({ year: 2021, month: 2, day: 4 }), "2021-02-04"); assert.equal(chartDay(1612396800), null);
  const event = { time: { year: 2021, month: 2, day: 4 }, seriesData: new Map([[f.series, {}]]) };
  f.events.hover(event); assert.equal(selected.length, 0); assert.ok(info.innerHTML.includes("收 0.000017"));
  assert.doesNotMatch(info.innerHTML, /悬停|已选日期|真实行情区间|实际涨跌幅|反馈强度|BTC/);
  f.events.click(event); assert.equal(selected[0], bars[1]);
  f.events.click({ time: "2021-02-04", seriesData: new Map() }); assert.equal(selected.length, 1);
  f.events.hover({}); assert.ok(info.innerHTML.includes("收 0.000015") && !info.innerHTML.includes("10.00%"));
  c.update(bars, "1d", "one"); assert.equal(f.calls.filter(x => x[0] === "data").length, 1);
  c.update([{ ...bars[0], volume: 4 }, bars[1]], "1d", "one"); assert.equal(f.calls.filter(x => x[0] === "range").length, 1);
  c.update([], "1d", "one"); assert.equal(info.innerHTML, ""); assert.deepEqual(f.calls.filter(x => x[0] === "markers").at(-1)[1], []);
  c.dispose(); assert.deepEqual(f.calls.slice(-4).map(x => x[0]), ["unsubClick", "unsubHover", "detach", "remove"]);
  const source = readFileSync(new URL("../src/market.js", import.meta.url), "utf8"), page = readFileSync(new URL("../market.html", import.meta.url), "utf8");
  for (const old of ["renderBars", "renderCandleChart", "market-bars", "market-file", "market-import-button", "market-template", "market-example", "<svg"]) assert.ok(!source.includes(old) && !page.includes(old), old);
  assert.ok(page.indexOf('id="market-bazi-panel"') < page.indexOf('id="market-result"') && page.indexOf('id="market-result"') < page.indexOf('id="market-chart"'));
  assert.equal(createHash("sha256").update(readFileSync(new URL("../assets/lightweight-charts.standalone.production.js", import.meta.url))).digest("hex"), "e21cc5caa0226ef30bd8549c50b9ef926615f2a4ee6b4e486353477a55f598cf");
});


test("K01/K02 共享完整命盘与原注解逐字段一致，日月精度和三槽保留", () => {
  const birth = resolveBirthClock(record.birthDate, record.birthTime, record.timeZone, record.timeBasis), at = Date.UTC(2021, 1, 4) - 480 * 60000;
  const transit = buildTransit(fromInstant(at, 480), birth, "female"); transit.precision = "day";
  const report = buildAnalysis(transit, { birth, gender: "female" });
  const timing = { interval: "1d", startMs: Date.UTC(2021, 1, 4), endMs: Date.UTC(2021, 1, 5), day: "2021-02-04", referenceMs: at, offsetMinutes: 480,
    natal: report.panel.natalPillars.map(p => p.ganZhi), transit: report.panel.timePillars.map(p => ({ layer: p.stageKey, label: p.label, ganZhi: p.ganZhi })) };
  const panel = panelsFromTiming(timing, "1d", timing, timing.day)[0].panel;
  const fields = p => Object.fromEntries(["ganZhi", "stem", "branch", "tenGod", "hidden", "stemElement", "branchElement"].map(k => [k, p[k]]));
  assert.deepEqual([...panel.natalPillars, ...panel.timePillars].map(fields), [...report.panel.natalPillars, ...report.panel.timePillars].map(fields));
  const html = renderBaziPanel(panel, { gender: "female", birthRecorded: birth.birthClock.recorded });
  assert.equal(html, renderBaziPanel(report.panel, { gender: "female", birthRecorded: birth.birthClock.recorded }));
  assert.ok(html.includes("元女") && html.includes("时柱") && html.includes("流日") && !html.includes("流时"));
  assert.equal((html.match(/class="hidden-slots"/g) || []).length, 16); assert.equal((html.match(/<tr>/g) || []).length, 6);
  assert.ok(renderBaziPanel(panel, { gender: "male", birthRecorded: birth.birthClock.recorded }).includes("元男"));
  const bad = structuredClone(panel); bad.natalPillars[0].tenGod = "<img>"; assert.ok(!renderBaziPanel(bad, { gender: "female", birthRecorded: birth.birthClock.recorded }).includes("<img>"));
  assert.equal(panelsFromTiming({ ...timing, transit: [...timing.transit, { layer: "hour", ganZhi: "甲子" }] }, "1d", timing, timing.day), null);
});


test("TN01 独立日期四组按钮全可选，完整十二月与公历整月，日月精度独立", () => {
  const v = { ...record, gender: "female" };
  const calendar = forecastCalendar(v, "2027-01-15", "1d");
  assert.deepEqual(calendar.sections.map(s => s.title), ["大运", "流年", "流月", "流日"]);
  assert.deepEqual(calendar.sections.map(s => s.items.find(i => i.active)?.pillar?.ganZhi), ["癸亥", "丙午", "辛丑", "甲午"]);
  assert.equal(calendar.sections[2].items.length, 12); assert.equal(calendar.sections[3].items.length, 31);
  for (const s of calendar.sections) {
    const html = renderTimelineSection(s.title, s.items, s.type);
    assert.doesNotMatch(html, /disabled/); assert.match(html, /data-market-day=/);
  }
  assert.match(calendar.sections[0].items.at(-1).data, /2108-/);
  const month = forecastCalendar(v, "2027-01-15", "1M");
  assert.equal(month.sections[3].items.filter(i => i.active).length, 0);
  assert.ok(month.sections[2].items.every(i => /data-market-interval="1M"/.test(i.data)));
  assert.ok(month.sections[3].items.every(i => /data-market-interval="1d"/.test(i.data)));
  for (const [day, length] of [["2024-02-15", 29], ["2023-02-15", 28], ["2027-04-15", 30]]) assert.equal(forecastCalendar(v, day).sections[3].items.length, length);
});

test("TN02 箭头严格按预测方向，未知与无主导不伪造涨跌，提示文本转义", () => {
  assert.match(renderDirection({ direction: 1 }), /class="up".*预测上涨.*↑/);
  assert.match(renderDirection({ direction: -1 }), /class="down".*预测下跌.*↓/);
  assert.match(renderDirection({ direction: 0 }), /无主导/);
  assert.match(renderDirection({ kind: "UNTRAINED" }), /待学习/);
  assert.match(renderDirection({ kind: "ERROR", reason: '<img onerror="x">' }), /计算失败/);
  assert.doesNotMatch(renderDirection({ kind: "ERROR", reason: '<img onerror="x">' }), /<img/);
  assert.doesNotMatch(renderDirection({ direction: null }), /↑|↓/);
  const item = forecastCalendar({ ...record, gender: "female" }, "2027-01-15").sections[2].items[0];
  assert.match(renderTimelineSection("流月", [item], "month"), /timeline-direction.*data-direction-key="1M:/);
});

test("TN03 视口在提交排盘时保持当时位置，不将点击绑定图表定位", () => {
  const calls = [], viewport = { scrollX: 7, scrollY: 1234, scrollTo: point => calls.push(point) };
  keepPagePosition(() => { viewport.scrollY = 200; }, viewport);
  assert.deepEqual(calls, [{ left: 7, top: 1234, behavior: "instant" }]);
  const source = readFileSync(new URL("../src/market.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /chart\?\.focus|scrollIntoView|marketTimelineSections/);
  assert.match(source, /aria-busy/); assert.match(source, /state\.directionAborts\.get\(interval\)\?\.abort/);
});

test("PER-I01 正式入口保留两组完整身份和原数值，不再组级加权", () => {
  const variant = { ...record, gender: "female" };
  for (const [interval, day, end] of [["1d", "2021-02-10", "2021-02-11"], ["1M", "2018-03-06", "2018-04-06"], ["1Y", "2018-02-05", "2019-02-05"]]) {
    const startMs = Date.parse(day + "T00:00:00Z"), endMs = Date.parse(end + "T00:00:00Z");
    const raw = buildMarketSample(variant, startMs, endMs, day, interval);
    const final = buildPeriodMarketSample(variant, startMs, endMs, day, interval);
    assert.ok(!Object.hasOwn(raw, "weighting")); assert.ok(!Object.hasOwn(final, "weighting"));
    const selected = raw.features;
    assert.deepEqual([...new Set(final.features.map(f => f.group))].sort(),["BACKGROUND","CURRENT"]);
    assert.deepEqual(final.features.map(f => f.key), selected.map(f => f.key));
    for (let i = 0; i < final.features.length; i++) {
      assert.deepEqual(final.features[i].descriptor, selected[i].descriptor);
      assert.deepEqual(final.features[i].trace, selected[i].trace);
      assert.equal(final.features[i].x, selected[i].x);
      assert.equal(final.features[i].group,periodRoleFor(raw.timing.granularity,final.features[i].primaryParticipants));
      assert.equal(final.features[i].modelKey,sharedModelKey(selected[i].descriptor,interval,selected[i].group));
      assert.ok(!Object.hasOwn(final.features[i].descriptor, "primaryParticipants"));
    }
    assert.deepEqual(final.timing, raw.timing); assert.deepEqual(final.graph, raw.graph);
    if (interval !== "1d") assert.equal(final.timing.segments.length, 2);
  }
});


test("SPEED-M01 已完成命理资料复用不受调用方修改污染，日期窗口独立", () => {
  const v = { ...record, gender: "female" }, start = Date.UTC(2026, 9, 30);
  const first = buildMarketSample(v, start), expected = JSON.stringify(first);
  first.graph.nodes[0].char = "改"; first.features[0].text = "改";
  first.features[0].primaryParticipants.length = 0;
  assert.equal(JSON.stringify(buildMarketSample(v, start)), expected);
  const next = buildMarketSample(v, start + DAY_MS);
  assert.equal(next.timing.day, "2026-10-31");
  assert.equal(next.timing.referenceMs - JSON.parse(expected).timing.referenceMs, DAY_MS);
  assert.equal(JSON.stringify(buildMarketSample(v, start)), expected);
});


test("SP-T01 共享索引只转换当前应期，真实身份/原描述/应期筛选保持", () => {
  const variant = { ...record, gender: "female" }, at = Date.UTC(2026, 10, 11);
  const raw = buildMarketSample(variant, at), before = structuredClone(raw);
  const feature = raw.features.find(f => f.descriptor.roles.participants.some(n => n.layer === "transit" && n.position === "day")
    && !f.descriptor.roles.participants.some(n => n.layer === "transit" && n.position === "month"));
  assert.ok(feature);
  const monthly = value => Array.isArray(value) ? value.map(monthly) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k, k === "position" && value.layer === "transit" && v === "day" ? "month" : monthly(v)])) : value;
  const counterpart = monthly(feature.descriptor); counterpart.timing.granularity = "month";
  counterpart.timing.layers = counterpart.timing.layers.map(x => x === "day" ? "month" : x);
  const key = sharedModelKey(feature.descriptor, "1d");
  assert.equal(key, sharedModelKey(counterpart, "1M")); assert.match(key, /^[a-f0-9]{64}$/);
  for (const modify of [d => { d.sourceVersion += "-other"; }, d => { d.hypothesisId += "-other"; }, d => { d.state = "BLOCKED"; },
    d => { d.roles.participants[0].tenGod = "不同十神"; }, d => { d.roles.participants[0].char = "不同干支"; },
    d => { d.roles.target = { ...d.roles.target, directed: !d.roles.target.directed }; }, d => { d.timing.activation = "DIFFERENT"; }]) {
    const different = structuredClone(feature.descriptor); modify(different); assert.notEqual(sharedModelKey(different, "1d"), key);
  }
  const natal = structuredClone(feature.descriptor); natal.roles.participants.push({ ...natal.roles.participants[0], layer: "natal", position: "day" });
  assert.notEqual(sharedModelKey(natal, "1d"), key);
  const auxiliary = structuredClone(feature.descriptor); auxiliary.roles.participants.push({ ...auxiliary.roles.participants[0], layer: "transit", position: "month" });
  assert.notEqual(sharedModelKey(auxiliary, "1d"), key);
  assert.deepEqual(raw, before);
  const formal = buildPeriodMarketSample(variant, at);
  for (const f of formal.features) {
    const source = raw.features.find(r => r.key === f.key); assert.ok(source);
    for (const field of ["key", "descriptor", "primaryParticipants", "text", "support", "trace", "timingStatus"]) assert.deepEqual(f[field], source[field]);
    assert.equal(f.modelKey, sharedModelKey(source.descriptor, "1d",source.group));
  }
  assert.equal(FEATURE_VERSION, "market-bazi-return-v9"); assert.equal(SHARED_FEATURE_VERSION, "market-bazi-shared-v6");
});

test("SP-T01/T02 真实BTC日月输入共享实际关系，原始诊断协议不变", () => {
  const variant = { ...record, gender: "female" };
  const day = buildPeriodMarketSample(variant, Date.UTC(2026,10,11));
  const month = buildPeriodMarketSample(variant, Date.UTC(2026,10,8), Date.UTC(2026,11,8), "2026-11-08", "1M");
  const monthKeys = new Set(month.features.map(f => f.modelKey));
  const shared = day.features.filter(f => monthKeys.has(f.modelKey));
  assert.ok(shared.length > 0);
  assert.ok(shared.filter(f => f.family === "relation").every(f => ["五行","天干五合","六合","六冲","三合","三会","相刑","三刑","自刑","六害","六破","十神角色"].includes(f.descriptor.relation.type))); assert.ok(shared.some(f => f.text.includes("己") && f.text.includes("大运")));
  const model = modelFixture({ features: [shared[0]] });
  const feature = month.features.find(f => f.modelKey === shared[0].modelKey);
  assert.equal(predict(model, { features: [feature] }).contributions[0].trainedDays, 1);
});

test("LC-T09/T10/T25/T27 最近一轮计时不受排队抢占，暂停不计时，大普通红绿箭头及设置安全显示", async () => {
  const {learningElapsed,latestLearningRound,renderLearningTasks}=await import('../src/market.js');
  const active={id:'one',type:'learn',phase:'TRAIN',executionStartedAt:100,runningSince:100,elapsedMs:2000,roundNumber:1,roundCount:5};
  const queued={id:'two',type:'learn',phase:'QUEUED',executionStartedAt:null,updatedAt:999999,elapsedMs:0};
  assert.equal(latestLearningRound([queued,active]).id,'one');assert.equal(learningElapsed(active,10100),12000);
  assert.equal(learningElapsed({...active,phase:'PAUSED',runningSince:null,elapsedMs:12000},999999),12000);
  assert.equal(learningElapsed({...active,runningSince:1000},100),2000);assert.equal(latestLearningRound([queued]),null);
  const html=renderLearningTasks([{...active,id:'<x>',assetId:'a',variantId:'v',from:Date.UTC(2021,0,1),to:Date.UTC(2021,0,3)}],[{assetId:'a',name:'<资产>',variants:[{variantId:'v',kind:'listing',gender:'female'}]}]);
  assert.ok(html.includes('&lt;资产&gt;')&&!html.includes('<资产>'));assert.ok(html.includes('第1／5轮'));assert.doesNotMatch(html,/checkbox|data-learning-select|data-learning-delete|<th>选择|<th>操作/);
  for(const [predictionClass,direction,text] of [['BIG_UP',1,'大涨'],['UP',1,'上涨'],['BIG_DOWN',-1,'大跌'],['DOWN',-1,'下跌']]){
    const arrow=renderDirection({predictionClass,direction});assert.ok(arrow.includes(`aria-label="预测${text}"`));assert.equal(arrow.includes(' big'),predictionClass.startsWith('BIG_'));assert.ok(arrow.includes(direction>0?'class="up':'class="down'));
  }
  const page=readFileSync(new URL('../market.html',import.meta.url),'utf8');assert.ok(page.indexOf('data-learning-field="to"')<page.indexOf('data-learning-field="rounds"'));assert.match(page,/\.big\{font-size:calc\(36px \* var\(--market-scale\)\)/);assert.match(page,/height:calc\(36px.*line-height:calc\(36px/);
});


test("LC-UI02 同毫秒跨组正序、运行置顶、已完成不显示且不受更新日期干扰",async()=>{
  const {renderLearningTasks}=await import('../src/market.js');
  const common={type:'learn',assetId:'fixture',variantId:'v',startedAt:100,from:Date.UTC(2021,0,1),to:Date.UTC(2021,0,2),roundCount:20};
  const rows=[{...common,groupId:'b',roundNumber:2,phase:'QUEUED',submissionOrder:6},{...common,groupId:'a',roundNumber:3,phase:'TRAIN',submissionOrder:3},{...common,groupId:'a',roundNumber:2,phase:'DONE',submissionOrder:2},{...common,groupId:'a',roundNumber:1,phase:'DONE',submissionOrder:1},{...common,groupId:'b',roundNumber:1,phase:'QUEUED',submissionOrder:5},{...common,groupId:'a',roundNumber:4,phase:'QUEUED',submissionOrder:4}];
  const original=structuredClone(rows);const html=renderLearningTasks(rows,[]);
  assert.deepEqual([...html.matchAll(/第(\d+)／20轮/g)].map(m=>+m[1]),[3,4,1,2]);assert.deepEqual(rows,original);
  const paused=rows.map(j=>j.phase==='TRAIN'?{...j,phase:'PAUSED',resumePhase:'TRAIN'}:j);assert.equal([...renderLearningTasks(paused,[]).matchAll(/第(\d+)／20轮/g)][0][1],'3');
  assert.doesNotMatch(html,/checkbox|data-learning-select|data-learning-delete/);
});

test('UI-T07 预测首行状态唯一，重复两段删除且原详情转义保留',()=>{
  for(const [predictionClass,name,direction]of [['BIG_UP','大涨',1],['UP','涨',1],['BIG_DOWN','大跌',-1],['DOWN','跌',-1]]){
    const result={displayKind:'CURRENT',rows:[{...predict(newModel(),one),direction,predictionClass,interval:'1d',generation:1}]};
    assert.equal(predictionTitle(result),'预测结果：'+name);assert.doesNotMatch(renderPrediction(result),/class="prediction/);
  }
  for(const [displayKind,name]of [['UNTRAINED','待学习'],['UNAVAILABLE','不可用'],['LOADING','计算中']]){
    const input={displayKind,reason:'原说明'};assert.equal(predictionTitle(input),'预测结果：'+name);assert.equal(renderPrediction(input),'<p>原说明</p>');
  }
  assert.equal(predictionTitle({rows:[{direction:0}]}),'预测结果：无主导');assert.equal(predictionTitle({}),'预测结果：请选择日期');
  assert.equal(predictionTitle({rows:[{direction:-1,magnitudeStatus:'UNTRAINED'}]}),'预测结果：跌');
});

function scopeMarketReport(date, time, target, precision) {
  const birth = resolveBirthClock(date, time, "Asia/Shanghai", "standard");
  const transit = buildTransit(resolveBirthClock(target, "18:00", "Asia/Shanghai", "standard"), birth, "male");
  transit.precision = precision;
  return buildAnalysis(transit, { birth, gender: "male" });
}


test("原局配对不借外年当主证，真实当期三会仍可进入", () => {
  for(const year of ["1973","1974"]){
    const report=scopeMarketReport("1924-03-14","20:00",year+"-06-06","year"),sample=featuresFromReport(report);
    assert.ok(sample.features.filter(f=>f.group==="CURRENT").every(f=>f.primaryParticipants.some(n=>n.layer==="transit")));
    if(year==="1974")assert.ok(sample.features.some(f=>f.descriptor.family==="relation"&&f.descriptor.relation.type==="三会"&&f.descriptor.roles.participants.some(n=>n.layer==="transit"&&n.position==="year")));
  }
});

test("重复原图证据不新增关系，不修改调用方报告", () => {
  const r=structureReport(),before=featuresFromReport(r),changed=structuredClone(r);
  changed.summary.relationGraph.edges.push(changed.summary.relationGraph.edges[0]);
  const frozen=JSON.stringify(changed);
  assert.deepEqual(featuresFromReport(changed).features,before.features);
  assert.equal(JSON.stringify(changed),frozen);
});

test("共用当期关系按两类入模，不伪造主证且原图只读", () => {
  const report=scopeMarketReport("1989-11-28","16:00","2035-06-06","hour"),ctx=report.summary.stageContexts.at(-1).scope.analysisContext;
  const before=JSON.stringify(report.summary.relationGraph),sample=featuresFromReport(report);
  assert.ok(sample.features.filter(f=>f.group==="CURRENT").every(f=>f.primaryParticipants.some(n=>n.layer==="transit"&&n.position==="hour")));
  assert.ok(sample.features.every(f=>["relation","timing-use"].includes(f.family)&&f.descriptor.family===f.family&&!f.key.includes("natalKey")));
  assert.ok(sample.background.judgments.patterns.length || sample.background.judgments.useful.length);
  assert.equal(JSON.stringify(report.summary.relationGraph),before);
});

test("无作用同类和同支内部藏干不进入共用应期关系、学习或贡献，其他真实边完整保留", () => {
  for (const precision of ["day", "month", "year"]) {
    const report = scopeMarketReport("2009-01-03", "18:15", "2027-01-06", precision);
    const ctx = report.summary.stageContexts.at(-1).scope.analysisContext, stage = report.summary.judgmentContext.stages.at(-1);
    const graph = JSON.stringify(ctx.relations), edges = new Map(ctx.relations.map(e => [e.id,e]));
    assert.ok(ctx.relations.some(e => e.type === "五行" && e.kind === "same"));
    assert.ok(ctx.relations.some(e => e.internal));
    const added = new Set(report.summary.stageContexts.at(-1).scope.analysisDiff.addedRelations);
    const expected = ctx.relations.filter(e => added.has(e.id) && !(e.type === "五行" && (e.kind === "same" || e.internal))
      && periodRoleFor(precision,periodParticipantsFor(ctx,{edgeIds:[e.id]})) === "CURRENT").map(e => e.id).sort();
    assert.deepEqual([...new Set(stage.relations.flatMap(r => r.edgeIds))].sort(),expected);
    const sample = featuresFromReport(report), model = modelFixture(sample), forecast = predict(model,sample);
    for (const row of [...stage.relations,...stage.useRelations,...sample.features.map(f => f.trace),...forecast.contributions.map(f => f.trace)]) {
      assert.ok(row.edgeIds.every(id => edges.get(id)?.kind !== "same" && !edges.get(id)?.internal));
    }
    assert.ok(sample.features.some(f => f.family === "relation"));
    assert.ok(Math.abs(sample.features.reduce((sum,f) => sum+f.x*f.x,0)-1)<1e-12);
    assert.ok(Math.abs(forecast.baseValue+forecast.contributions.reduce((sum,c) => sum+c.value,0)-forecast.z)<1e-12);
    assert.equal(JSON.stringify(ctx.relations),graph);
  }
});

test("没有对外作用边时不造普通贡献，已核喜忌到位仍独立入模", () => {
  const report = scopeMarketReport("1983-09-18", "16:00", "2030-06-23", "year");
  const ctx = report.summary.stageContexts.at(-1).scope.analysisContext;
  ctx.relations = ctx.relations.filter(e => e.type === "五行" && (e.kind === "same" || e.internal));
  const args = {natalContext:report.summary.natalContext,stageContexts:report.summary.stageContexts,natalJudgments:report.summary.natalJudgments};
  const shared = buildJudgmentContext(args);report.summary.judgmentContext = shared;
  report.professionalAnalysis = buildProfessionalAnalysis({...args,precision:"year",judgmentContext:shared});
  const stage = shared.stages.at(-1), sample = featuresFromReport(report);
  assert.equal(stage.relations.length,0);assert.ok(stage.useRelations.length);
  assert.ok(stage.useRelations.every(r => r.edgeIds.length === 0));
  const current = sample.features.filter(f => f.group === "CURRENT");
  assert.ok(current.length && current.every(f => f.family === "timing-use" && f.trace.edgeIds.length === 0));
  assert.ok(sample.features.some(f => f.group === "BACKGROUND" && f.family === "relation"));
});

function backgroundReport(date, precision) {
  const birth = resolveMarketBirth(record);
  return buildAnalysis({...buildTransit(resolveBirthClock(date,"18:00","Asia/Shanghai","standard"),birth,"female"),precision},{birth,gender:"female"});
}

test("BG-M01 三周期及未起运背景按原图和各源阶段完整准入，人物阶段保持", () => {
  for (const [date,precision,expected] of [
    ["2027-01-06","day",[37,0,159,1]],["2027-01-06","month",[57,0,102,1]],
    ["2027-01-06","year",[40,1,62,0]],["2010-03-10","day",[55,0,100,2]]
  ]) {
    const report = backgroundReport(date,precision), before = JSON.stringify(report), sample = featuresFromReport(report);
    const counts = ["CURRENT","BACKGROUND"].flatMap(group => ["relation","timing-use"].map(family => sample.features.filter(f => f.group === group && f.family === family).length));
    assert.deepEqual(counts,expected);
    assert.equal(JSON.stringify(report),before);
    assert.equal(report.summary.judgmentContext.natal.relations.length,35);
    assert.equal(new Set(sample.features.map(f => f.key)).size,sample.features.length);
    const contexts = [report.summary.natalContext,...report.summary.stageContexts.map(s => s.scope.analysisContext)];
    for (const ctx of contexts) {
      const stage = report.summary.judgmentContext.stages.find(s => s.scopeId === ctx.scopeId);
      const sourceRows = ctx.scopeId === "natal" ? report.summary.judgmentContext.natal.relations : stage.relations;
      const expectedEdges = ctx.scopeId === "natal" ? ctx.relations.filter(e => !(e.type === "五行" && (e.kind === "same" || e.internal))).map(e => e.id)
        : sourceRows.flatMap(r => r.edgeIds);
      const rows = sample.features.filter(f => f.family === "relation" && (ctx.timeRange.granularity === precision ? f.group === "CURRENT" : f.trace.sourceScopeId === ctx.scopeId));
      assert.deepEqual([...new Set(rows.flatMap(f => f.trace.edgeIds))].sort(),[...new Set(expectedEdges)].sort());
      for (const f of rows) {
        assert.ok(f.trace.nodeIds.every(id => ctx.nodes.some(n => n.id === id)));
        assert.equal(f.group,periodRoleFor(precision,f.primaryParticipants));
        assert.ok(!Object.hasOwn(f.descriptor,"group") && !f.key.includes("scopeId") && !f.key.includes("natalKey"));
      }
    }
    const natal = report.summary.natalContext;
    assert.ok(report.summary.judgmentContext.natal.relations.every(r => r.periodRole === "NATAL"
      && r.scopeEffectKeys.every(key => natal.effects.find(e => e.effectKey === key)?.category !== "natalJudgment")));
    assert.ok(sample.features.every(f => Math.abs(f.x - 1/Math.sqrt(sample.features.length)) < 1e-12));
    if (date === "2010-03-10") assert.ok(!report.summary.stageContexts.some(s => s.key === "luck"));
  }
});

test("BG-M02 背景相邻期及跨周期身份稳定，真实换运换字产生不同列", () => {
  const v = {...record,gender:"female"}, at = Date.UTC(2027,0,6);
  const bgKeys = s => s.features.filter(f => f.group === "BACKGROUND").map(f => [f.key,f.modelKey]).sort();
  const day = buildPeriodMarketSample(v,at), next = buildPeriodMarketSample(v,at+DAY_MS);
  assert.deepEqual(bgKeys(day),bgKeys(next));
  const monthly = date => {
    const start = Date.parse(date+"T00:00:00Z"), p = baziMonths(start,start+DAY_MS)[0];
    return buildPeriodMarketSample(v,p.startMs,p.endMs,new Date(p.startMs).toISOString().slice(0,10),"1M");
  };
  assert.deepEqual(bgKeys(monthly("2027-03-10")),bgKeys(monthly("2027-04-10")));
  const natalKeys = s => s.features.filter(f => f.trace.sourcePrecision === "natal").map(f => f.modelKey).sort();
  const year = buildPeriodMarketSample(v,Date.UTC(2018,1,5),Date.UTC(2019,1,5),"2018-02-05","1Y");
  assert.deepEqual(natalKeys(day),natalKeys(monthly("2027-03-10")));
  assert.deepEqual(natalKeys(day),natalKeys(year));
  const before = buildPeriodMarketSample(v,Date.UTC(2018,2,24)), after = buildPeriodMarketSample(v,Date.UTC(2018,2,25));
  assert.notDeepEqual(bgKeys(before),bgKeys(after));
  for (const f of day.features.filter(f => f.group === "BACKGROUND")) {
    assert.ok(!Object.hasOwn(f.descriptor.timing,"activation") && !Object.hasOwn(f,"timingStatus"));
    assert.equal(f.descriptor.timing.granularity,f.trace.sourcePrecision);
    assert.equal(sharedModelKey(f.descriptor,"1d","BACKGROUND"),sharedModelKey(f.descriptor,"1Y","BACKGROUND"));
  }
  const current = day.features.filter(f => f.group === "CURRENT");
  assert.equal(day.timing.phases.entering+day.timing.phases.continuing,current.length);
});

test("BG-M03 背景单组可预测、全空不造方向，缺证据与重复仍拒绝", () => {
  for (const precision of ["day","month","year"]) {
    const report = backgroundReport("2027-01-06",precision), active = report.summary.judgmentContext.stages.at(-1);
    active.relations=[];active.useRelations=[];
    const before = JSON.stringify(report), sample = featuresFromReport(report);
    assert.ok(sample.features.length && sample.features.every(f => f.group === "BACKGROUND"));
    assert.equal(predict(modelFixture(sample),sample).direction,1);assert.equal(JSON.stringify(report),before);
    report.summary.judgmentContext.natal.relations=[];
    for (const stage of report.summary.judgmentContext.stages) {stage.relations=[];stage.useRelations=[];}
    assert.deepEqual(featuresFromReport(report).features,[]);
    assert.equal(predict(modelFixture(sample),featuresFromReport(report)).direction,0);
  }
  for (const [mutate,error] of [
    [r => r.summary.judgmentContext.natal.relations[0].nodeIds.push("missing-node"),/对象缺失/],
    [r => r.summary.judgmentContext.natal.relations[0].edgeIds.push("missing-edge"),/证据缺失/],
    [r => r.summary.judgmentContext.natal.relations[0].scopeEffectKeys.push("missing-effect"),/效果缺失/],
    [r => r.summary.judgmentContext.natal.relations.push(structuredClone(r.summary.judgmentContext.natal.relations[0])),/身份重复/]
  ]) {
    const report = backgroundReport("2027-01-06","day");mutate(report);
    assert.throws(() => featuresFromReport(report),error);
  }
});

test("BG-M04 跨运月年按各段独立原关系清单手算背景曝光，原局不被重复累加", () => {
  const v = {...record,gender:"female"}, birth = resolveMarketBirth(v);
  for (const [interval,day,end] of [["1M","2018-03-06","2018-04-06"],["1Y","2018-02-05","2019-02-05"]]) {
    const startMs=Date.parse(day+"T00:00:00Z"),endMs=Date.parse(end+"T00:00:00Z");
    const sample = buildPeriodMarketSample(v,startMs,endMs,day,interval), expected = new Map();
    assert.equal(sample.timing.segments.length,2);
    for (const segment of sample.timing.segments) {
      const report = buildAnalysis({...buildTransit(fromInstant(segment.referenceMs,birth.standardOffset),birth,"female"),precision:sample.timing.granularity},{birth,gender:"female"});
      for (const f of featuresFromReport(report).features.filter(f => f.group === "BACKGROUND"))
        expected.set(f.key,(expected.get(f.key)||0)+(segment.endMs-segment.startMs)/(endMs-startMs));
    }
    const background = sample.features.filter(f => f.group === "BACKGROUND");
    assert.equal(background.length,expected.size);
    for (const f of background) {
      const {timing,...base}=f.descriptor, exposure=expected.get(stableKey(base));
      assert.ok(exposure>0);assert.ok(Math.abs(f.exposure-exposure)<1e-12);
      if (f.trace.sourcePrecision === "natal") assert.equal(f.exposure,1);
    }
    const norm = Math.sqrt([...expected.values()].reduce((sum,x) => sum+x*x,0)
      + sample.features.filter(f => f.group === "CURRENT").reduce((sum,f) => sum+f.exposure*f.exposure,0));
    assert.ok(sample.features.every(f => Math.abs(f.x-f.exposure/norm)<1e-12));
  }
});

test("BG-M05 正式入口承接原校验，允许纯原局与背景空组且不再二次归一化", async () => {
  const moduleUrl = new URL("../src/market-model.js",import.meta.url);
  // 仅在内存替换原始构建调用，生产入口不增加测试参数或开关。
  const source = readFileSync(moduleUrl,"utf8").replace(/from (["'])(\.\/[^"']+)\1/g,(_match,_quote,path) => "from "+JSON.stringify(new URL(path,moduleUrl).href))
    .replace("const raw = buildMarketSample(...args);","const raw = args[0];");
  const isolated = await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
  const raw = buildMarketSample({...record,gender:"female"},Date.UTC(2027,0,6));
  const background = {...raw,features:raw.features.filter(f => f.group === "BACKGROUND")};
  assert.equal(isolated.buildPeriodMarketSample(background).features.length,background.features.length);
  assert.deepEqual(isolated.buildPeriodMarketSample({...raw,features:[]}).features,[]);
  const mutate = action => {const bad=structuredClone(raw);action(bad);assert.throws(() => isolated.buildPeriodMarketSample(bad));};
  for (const x of [-1,NaN,Infinity,"1"]) mutate(s => {s.features[0].x=x;});
  for (const action of [
    s => {s.features[0].key="";},s => {s.features[0].descriptor.roles.participants=[];},
    s => {s.features[0].descriptor.roles.participants[0].layer="other";},
    s => {s.features[0].descriptor.roles.participants[0].role="other";},
    s => {s.features[0].descriptor.roles.participants[0].position="other";},
    s => {delete s.features[0].primaryParticipants;},
    s => {s.features[0].primaryParticipants=[{layer:"natal",position:"day",role:"stem",char:"missing"}];},
    s => {s.features[0].descriptor.timing.layers=["hour"];},
    s => {s.features[0].group=s.features[0].group==="CURRENT"?"BACKGROUND":"CURRENT";},
    s => {s.features.push(structuredClone(s.features[0]));},
    s => {s.features.push({...structuredClone(s.features[0]),key:"different-raw-key"});}
  ]) mutate(action);
  const current = {...raw,features:raw.features.filter(f => f.group === "CURRENT").slice(0,2).map((f,i) => ({...f,x:(i?1:2)/Math.sqrt(5),modelKey:sharedModelKey(f.descriptor,"1d")}))};
  const legacy = applyPeriodWeighting(current,"1d",1), actual = isolated.buildPeriodMarketSample(current);
  assert.deepEqual(actual.features.map(f => f.modelKey),legacy.features.map(f => f.modelKey));
  actual.features.forEach((f,i) => assert.ok(Math.abs(f.x-legacy.features[i].x)<1e-12));
});

test("BG-M06 原生两组训练、保存恢复、缺席关系与正负贡献守恒", async t => {
  const trainer = new LightGBMTrainer();t.after(() => trainer.close());
  const info = [ {...feature("current"),group:"CURRENT"}, {...feature("background"),group:"BACKGROUND",family:"timing-use",benefitSign:0,nature:"USEFUL"} ];
  const rows = Array.from({length:120},(_,i) => {const a=i%3,b=Math.floor(i/3)%2;return {x:[[0,a],[1,b]],y:Number(a+b>=2),strength:1,magnitude:Number(a===2)};});
  let output;
  for (let i=0;i<12;i++) output=await trainer.train({monotoneConstraints:[0,0],preferredIndices:[1],rows,featureCount:2,booster:output?.booster.modelString,magnitude:output?.magnitude.modelString});
  const model = JSON.parse(JSON.stringify({...newModel(),featureKeys:info.map(f => f.key),featureInfo:Object.fromEntries(info.map(f => [f.key,f])),
    counts:{current:120,background:120},booster:output.booster,magnitude:output.magnitude}));
  const matrices = [[0,0],[1,0],[1,1],[2,0],[2,1]];
  const native = JSON.parse(execFileSync(fileURLToPath(new URL("../runtime/lightgbm/bin/python",import.meta.url)),["-c",
    "import sys,json,lightgbm as l,numpy as n;d=json.load(sys.stdin);x=n.array(d['x'],dtype=float);print(json.dumps([l.Booster(model_str=d[k]['modelString']).predict(x,raw_score=True).tolist() for k in ['booster','magnitude']]))"],
    {input:JSON.stringify({...output,x:matrices}),encoding:"utf8",env:{...process.env,PYTHONDONTWRITEBYTECODE:"1",DYLD_FALLBACK_LIBRARY_PATH:fileURLToPath(new URL("../runtime/lightgbm/lib",import.meta.url))}}));
  const predictions = matrices.map(([a,b]) => predictMarket(model,{features:[{...info[0],x:a},...(b?[{...info[1],x:b}]:[])]}));
  predictions.forEach((p,i) => {
    const groups=summarizePeriodContributions(p.contributions);
    assert.ok(Math.abs(p.z-native[0][i])<1e-10);assert.ok(Math.abs(p.magnitudeProbability-sigmoid(native[1][i]))<1e-10);
    assert.ok(Math.abs(p.baseValue+groups.CURRENT.signed+groups.BACKGROUND.signed-p.z)<1e-10);
    assert.ok(Math.abs(groups.CURRENT.favorable+groups.BACKGROUND.favorable-p.favorable)<1e-10);
    assert.ok(Math.abs(groups.CURRENT.unfavorable+groups.BACKGROUND.unfavorable-p.unfavorable)<1e-10);
    assert.equal(p.direction,Math.sign(native[0][i]));
  });
  assert.notEqual(predictions[1].z,predictions[2].z);
  assert.ok(predictions.every(p => p.contributions.every(c => c.present)));
  assert.ok(predictions.some(p => p.contributions.some(c => c.value>0)));
});

test("BG-M07 纯原局完整复合只占一列，同字异柱的不同组合与两支刑分别保留", () => {
  for (const [date,time,expected] of [
    ["1968-12-20","08:00",[["三合",2]]],
    ["1968-09-20","20:00",[["三会",1]]],
    ["1968-02-20","10:00",[["相刑",5],["三刑",2]]]
  ]) {
    const birth=resolveBirthClock(date,time,"Asia/Shanghai","standard");
    const report=buildAnalysis({...buildTransit(resolveBirthClock("2027-01-06","18:00","Asia/Shanghai","standard"),birth,"female"),precision:"year"},{birth,gender:"female"});
    const sample=featuresFromReport(report),rows=report.summary.judgmentContext.natal.relations;
    for (const [type,count] of expected) {
      const edges=report.summary.natalContext.relations.filter(e => e.type===type),groups=new Set(edges.map(e => e.group));
      const features=sample.features.filter(f => f.trace.sourcePrecision==="natal" && f.family==="relation" && f.descriptor.relation.type===type);
      assert.equal(groups.size,count);assert.equal(features.length,count);
      for (const group of groups) {
        const ids=edges.filter(e => e.group===group).map(e => e.id).sort(),matches=rows.filter(r => r.edgeIds.some(id => ids.includes(id)));
        assert.equal(matches.length,1);assert.deepEqual([...matches[0].edgeIds].sort(),ids);
        assert.equal(features.filter(f => f.trace.edgeIds.some(id => ids.includes(id))).length,1);
        if (type!=="相刑") assert.equal(ids.length,3);
      }
    }
  }
});

test("COMMON 输入只保留相对作用；施受、利弊、状态、本气或趋向不混列", () => {
  const branch = (char, position = "day") => ({ char, role: "branch", layer: "transit", position });
  const timing = (dayMaster, char, overrides = {}) => {
    const actor = branch(char);
    return { x: .4, key: "dedicated", modelKey: "dedicated", family: "timing-use", nature: "USEFUL", group: "CURRENT", benefitSign: 1,
      descriptor: { dayMaster, timing: { activation: "ENTERING" }, roles: { target: actor } },
      primaryParticipants: [actor], trace: { timingRanges: [{ startMs: 1, endMs: 2, referenceMs: 0 }] }, ...overrides };
  };
  const a = timing("甲", "子"), b = timing("丙", "卯"), c = timing("丙", "寅");
  const project = (...features) => projectCommonSample({ features }).features;
  const key = f => project(f)[0].key;
  assert.equal(key(a), key(b));
  assert.notEqual(key(a), key(c));
  assert.notEqual(key(a), key({ ...a, benefitSign: -1 }));
  assert.notEqual(key(a), key({ ...a, descriptor: { ...a.descriptor, timing: { activation: "CONTINUING" } } }));
  assert.equal(project({ ...a, primaryParticipants: [{ ...a.primaryParticipants[0], layer: "natal" }] }).length, 0);
  const merged = project(a, { ...b, trace: { timingRanges: [{ startMs: 2, endMs: 3, referenceMs: 1 }] } });
  assert.equal(merged.length, 1); assert.equal(merged[0].x, 1);
  assert.equal(merged[0].trace.timingRanges.length, 2);
  assert.deepEqual(Object.keys(merged[0]).sort(), ["benefitSign", "family", "group", "key", "modelKey", "nature", "status", "support", "text", "trace", "x"]);
  assert.match(merged[0].text, /正印/); assert.doesNotMatch(JSON.stringify(merged), /甲|丙|子|卯|dedicated/);

  const n = branch("丑", "month"), m = branch("子");
  const relation = (directed, participants, element = "土", state = "PRESENT") => ({ ...a, family: "relation",
    descriptor: { dayMaster: "甲", timing: { activation: "ENTERING" }, state, roles: { edges: [{ type: "六合", directed, participants, element }] },
      judgment: { basis: [{ formation: "TRUE", status: "EFFECTIVE" }] } } });
  assert.equal(key(relation(false, [n, m])), key(relation(false, [m, n])));
  assert.notEqual(key(relation(true, [n, m])), key(relation(true, [m, n])));
  assert.notEqual(key(relation(false, [n, m])), key(relation(false, [n, m], "木")));
  assert.notEqual(key(relation(false, [n, m])), key(relation(false, [n, m], "土", "OTHER")));
});

test("COMMON 推演分离方向和程度；相抵、无列或只剩基础分均未覆盖", () => {
  const stump = (feature, a, b) => ({ feature, threshold: .5, value: 0, left: { value: a }, right: { value: b } });
  const model = { ...newModel(), featureKeys: ["x", "y", "unused"], counts: {},
    booster: { trees: [stump(0, 1, 2), stump(1, 1, 0)] }, magnitude: { trees: [stump(1, .1, .2)] } };
  const sample = (...keys) => ({ features: keys.map(key => ({ key, x: 1, benefitSign: key === "x" ? 1 : key === "y" ? -1 : 0 })) });
  for (const s of [sample(), sample("unused"), sample("x", "y")]) {
    for (const explain of [true, false]) {
      const p = predict(model, s, { requireEffect: true, explain });
      assert.equal(p.direction, 0); assert.equal(p.covered, false);
    }
  }
  assert.equal(predict(model, sample("unused")).direction, 1);
  const p = predictMarket(model, sample("x"), { requireEffect: true });
  assert.equal(p.direction, 1); assert.equal(p.z, 3); assert.equal(p.covered, true);
  assert.equal(p.magnitudeStatus, "UNDETERMINED"); assert.equal(p.magnitudeProbability, null); assert.equal(p.predictionClass, null);
  const rows = [
    { actual: { y: 1 }, direction: 1, featureCount: 1 }, { actual: { y: 1 }, direction: 0, featureCount: 0 },
    { actual: { y: 0 }, direction: null, featureCount: 0 }, { actual: { y: null }, direction: 0, featureCount: 1 },
    { actual: null, direction: 0, featureCount: 1 }
  ];
  const metrics = predictionMetrics(rows, { directionOnly: true, common: true });
  assert.equal(metrics.eligible, 3); assert.equal(metrics.undirected, 2); assert.equal(metrics.coverage, 1 / 3);
  assert.equal(metrics.accuracy, 1); assert.equal(metrics.flat, 1); assert.equal(metrics.missing, 1);
});
