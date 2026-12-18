import test from "node:test";
import assert from "node:assert/strict";
import { applyPeriodWeighting, summarizePeriodContributions, periodWeightFor } from "../src/market-period-weight.js";
import { buildMarketSample, DAY_MS, stableKey, newModel, predict, withReturnStrength } from "../src/market-model.js";

const feature = (key, positions = ["day"], x = 1) => ({ key, modelKey: key, x,
  descriptor: { roles: { participants: [{ layer: "natal", position: "hour", role: "hidden" },
    ...positions.map(position => ({ layer: "transit", position, role: "stem" }))] }, timing: { layers: [...positions].reverse() } },
  primaryParticipants: [{ layer: "natal", position: "hour", role: "hidden" }, ...positions.map(position => ({ layer: "transit", position, role: "stem" }))],
  support: [key], trace: { preserved: true } });
const raw = (features, interval = "1d") => ({ features, timing: { interval, granularity: interval === "1M" ? "month" : "day" }, rejected: [] });
const close = (actual, expected, tolerance = 1e-12) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

test("M01 单项、藏干与跨层复合关系唯一归组，按周期选择真实参与者", () => {
  const input = raw([feature("c", ["luck", "month", "day"]), feature("b", ["luck", "year"]) ]), before = stableKey(input);
  const output = applyPeriodWeighting(input, "1d", 0.8);
  assert.deepEqual(output.features.map(f => f.group), ["CURRENT", "BACKGROUND"]);
  assert.equal(stableKey(input), before);
  for (let i = 0; i < input.features.length; i++) for (const field of ["key", "modelKey", "descriptor", "support", "trace"])
    assert.deepEqual(output.features[i][field], input.features[i][field]);
  const monthly = applyPeriodWeighting(raw([feature("c", ["month"]), feature("b", ["year"])], "1M"), "1M", 0.7);
  assert.deepEqual(monthly.features.map(f => f.group), ["CURRENT", "BACKGROUND"]);
  assert.equal(periodWeightFor("btc-usd-bitstamp:onchain:female:r1", "1d"), null);
});

test("M01 非法参与者、层、精度、重复身份与时序不符必须失败", () => {
  const mutate = action => { const input = raw([feature("a")]); action(input); assert.throws(() => applyPeriodWeighting(input, "1d", .8)); };
  for (const action of [
    s => s.features[0].descriptor.roles.participants = [],
    s => s.features[0].descriptor.roles.participants[0].layer = "other",
    s => s.features[0].descriptor.roles.participants[0].position = "other",
    s => s.features[0].descriptor.roles.participants[0].role = "other",
    s => s.features[0].descriptor.roles.participants[1].position = "hour",
    s => s.features[0].descriptor.timing.layers = ["month"],
    s => s.features[0].descriptor.roles.participants = [{ layer: "natal", position: "day", role: "stem" }],
    s => s.features.push(structuredClone(s.features[0])),
    s => s.features.push({ ...feature("b"), modelKey: "a" }),
    s => delete s.features[0].modelKey,
    s => s.timing.interval = "1M", s => delete s.timing.granularity,
  ]) mutate(action);
  assert.throws(() => applyPeriodWeighting(raw([feature("a", ["day"])], "1M"), "1M", .8));
  for (const alpha of [0, .55, NaN, Infinity, "0.8"]) assert.throws(() => applyPeriodWeighting(raw([]), "1d", alpha));
  assert.throws(() => applyPeriodWeighting(raw([]), "1h", .8));
});

test("M01 周期仅接受两个明确字符串，不能读取继承属性绕过校验", () => {
  for (const interval of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
    const input = { features: [], timing: { interval, granularity: Object.prototype[interval] } };
    assert.throws(() => applyPeriodWeighting(input, interval, .8), /周期或比例无效/);
  }
});

test("M02 20组数量压力按精确公式核对，不能把概率误判为数量不变", () => {
  for (const alpha of [.5, .6, .7, .8, .9]) for (const count of [1, 10, 100, 1000]) {
    const input = raw([feature("current"), ...Array.from({ length: count }, (_, i) => feature(`b${i}`, ["year"]))]);
    const sample = applyPeriodWeighting(input, "1d", alpha);
    close(sample.features.reduce((sum, f) => sum + f.x ** 2, 0), 1);
    close(sample.features[0].x, alpha / Math.sqrt(alpha ** 2 + (1 - alpha) ** 2 / count));
  }
});

test("M03 保留正输入相对比，单组、全空、零输入与无应期边界不补造方向", () => {
  const sample = applyPeriodWeighting(raw([feature("a", ["day"], 2), feature("b", ["day"], 1), feature("c", ["year"], 8)]), "1d", .8);
  close(sample.features[0].x / sample.features[1].x, 2);
  close(sample.features[0].x / sample.features[2].x, .8 * 2 / 3 / .2);
  const only = applyPeriodWeighting(raw([feature("a", ["day"], 2), feature("z", ["day"], 0)]), "1d", .6);
  assert.equal(only.features.length, 1); close(only.features[0].x, 1);
  for (const input of [raw([]), raw([feature("b", ["year"])]), raw([feature("z", ["day"], 0), feature("b", ["year"])])]) {
    const before = stableKey(input), output = applyPeriodWeighting(input, "1d", .8);
    assert.equal(output.weighting.status, "NO_CURRENT_FEATURES"); assert.equal(output.features.length, 0);
    const p = predict(newModel(), output);
    assert.equal(p.direction, 0); assert.equal(p.p, .5);
    assert.equal(stableKey(input), before);
  }
});

test("M05 非有限／负输入失败，D100和零曝光不累计背景出现次数", () => {
  for (const x of [-1, NaN, Infinity, -Infinity, "1"]) assert.throws(() => applyPeriodWeighting(raw([feature("a", ["day"], x)]), "1d", .8));
  const output = applyPeriodWeighting(raw([feature("a"), feature("zero", ["day"], 0), feature("b", ["year"])]), "1d", 1);
  assert.deepEqual(output.features.map(f => f.key), ["a"]);
  assert.equal(output.features.some(f => f.modelKey === "b"), false);
  assert.throws(() => applyPeriodWeighting(output, "1d", 1), /重复/);
});

test("M04 真实交运月先合并曝光后加权，排盘、身份和两段保持", () => {
  const from = Date.parse("2018-03-06T00:00:00Z"), to = Date.parse("2018-04-06T00:00:00Z");
  const input = buildMarketSample({ birthDate: "2009-01-03", birthTime: "18:15", timeZone: "Asia/Shanghai", timeBasis: "standard", gender: "female" }, from, to, "2018-03-06", "1M");
  const before = stableKey(input), legacy = {...input,features:input.features.filter(f => f.primaryParticipants.some(n => n.layer === "transit"))};
  const output = applyPeriodWeighting(legacy, "1M", .8);
  assert.equal(input.timing.segments.length, 2); assert.deepEqual(output.timing, input.timing);
  assert.equal(stableKey(input), before); assert.deepEqual(output.features.map(f => f.key), legacy.features.map(f => f.key));
  for (const group of ["CURRENT", "BACKGROUND"]) {
    const selected = output.features.filter(f => f.group === group);
    if (selected.length > 1) close(selected[0].x / selected[1].x, selected[0].exposure / selected[1].exposure);
  }
});

test("M07纯汇总 正负及净贡献分别守恒，未知组或非法贡献拒绝", () => {
  const p = { z: 0, favorable: 3, unfavorable: 3,
    contributions: [{ group: "CURRENT", value: 2 }, { group: "CURRENT", value: -3 }, { group: "BACKGROUND", value: 1 }] };
  const groups = summarizePeriodContributions(p.contributions);
  close(groups.CURRENT.signed + groups.BACKGROUND.signed, p.z);
  close(groups.CURRENT.favorable + groups.BACKGROUND.favorable, p.favorable);
  close(groups.CURRENT.unfavorable + groups.BACKGROUND.unfavorable, p.unfavorable);
  assert.throws(() => summarizePeriodContributions([{ group: "other", value: 1 }]));
  assert.throws(() => summarizePeriodContributions([{ group: "CURRENT", value: NaN }]));
});

test("PER-M01 正式比例1只由实际主证主导，扫描日节点不提升背景", () => {
  const a = feature("a", ["day"], 2), b = feature("b", ["day"], 1), scanned = feature("scan", ["year", "day"], 1000);
  scanned.primaryParticipants = [{ layer: "transit", position: "year", role: "stem" }];
  const output = applyPeriodWeighting(raw([a, b, scanned]), "1d", 1);
  assert.deepEqual(output.features.map(f => f.key), ["a", "b"]);
  close(output.features[0].x, 2 / Math.sqrt(5)); close(output.features[1].x, 1 / Math.sqrt(5));
  const noAnchor = feature("empty"); noAnchor.primaryParticipants = [];
  assert.equal(applyPeriodWeighting(raw([noAnchor]), "1d", 1).weighting.status, "NO_CURRENT_FEATURES");
  const missing = feature("missing"); delete missing.primaryParticipants;
  assert.throws(() => applyPeriodWeighting(raw([missing]), "1d", 1), /主证/);
  const foreign = feature("foreign"); foreign.primaryParticipants = [{ layer: "transit", position: "month", role: "stem" }];
  assert.throws(() => applyPeriodWeighting(raw([foreign]), "1d", 1), /主证/);
});
