import { periodRoleFor } from "./analysis.js";

const RATIOS = new Set([0.5, 0.6, 0.7, 0.8, 0.9, 1]);

// 仅在两个周期通过锁定的最终检验后登记，阶段A不启用任何生产组合。
const PERIOD_WEIGHTS = [];

export function periodWeightFor(variantId, interval) {
  return PERIOD_WEIGHTS.find(row => row.variantId === variantId && row.interval === interval) || null;
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}

/** 对原整日／整月输入唯一归组；不改写特征身份、排盘或原对象。 */
export function applyPeriodWeighting(rawSample, interval, currentWeight) {
  const position = interval === "1d" ? "day" : interval === "1M" ? "month" : interval === "1Y" ? "year" : null;
  check(position && RATIOS.has(currentWeight), "应期周期或比例无效。");
  check(rawSample && !Object.hasOwn(rawSample, "weighting"), "样本已经加权，禁止重复处理。");
  check(rawSample.timing?.interval === interval && rawSample.timing?.granularity === position,
    "原样本周期与应期周期不一致。");
  check(Array.isArray(rawSample.features), "缺少原特征集合。");
  const keys = new Set(), modelKeys = new Set(), totals = { CURRENT: 0, BACKGROUND: 0 };
  const grouped = rawSample.features.map(feature => {
    const participants = feature.descriptor?.roles?.participants;
    check(typeof feature.key === "string" && feature.key && typeof feature.modelKey === "string" && feature.modelKey,
      "特征身份缺失。");
    check(!keys.has(feature.key) && !modelKeys.has(feature.modelKey), "特征身份重复。");
    keys.add(feature.key); modelKeys.add(feature.modelKey);
    check(Number.isFinite(feature.x) && feature.x >= 0, "原特征输入须为有限非负数。");
    check(Array.isArray(participants) && participants.length, "关系参与者缺失。");
    for (const node of participants) {
      check(node && ["natal", "transit"].includes(node.layer) && ["stem", "branch", "hidden"].includes(node.role),
        "关系参与者层或角色无效。");
      const permitted = node.layer === "natal" ? ["year", "month", "day", "hour"]
        : interval === "1Y" ? ["luck", "year"] : interval === "1M" ? ["luck", "year", "month"] : ["luck", "year", "month", "day"];
      check(permitted.includes(node.position), "关系参与者位置超出当前精度。");
    }
    const layers = [...new Set(participants.filter(n => n.layer === "transit").map(n => n.position))].sort();
    const declared = feature.descriptor?.timing?.layers;
    check(layers.length && Array.isArray(declared)
      && JSON.stringify(layers) === JSON.stringify([...new Set(declared)].sort()), "关系岁运层与参与者不一致。");
    check(Array.isArray(feature.primaryParticipants), "缺少实际主证参与者。");
    const fields = ["layer", "position", "role", "hiddenIndex", "char", "element", "tenGod"];
    check(feature.primaryParticipants.every(n => n && participants.some(p => fields.every(k => (p[k] ?? null) === (n[k] ?? null)))), "主证参与者不属于原关系。");
    const group = periodRoleFor(position, feature.primaryParticipants);
    totals[group] += feature.x;
    check(Number.isFinite(totals[group]), "组内输入总和无效。");
    return { ...feature, group };
  });
  const weighting = { version: "period-mean-v1", interval, currentWeight,
    status: totals.CURRENT > 0 ? "READY" : "NO_CURRENT_FEATURES" };
  if (!totals.CURRENT) return { ...rawSample, features: [], weighting };
  const positive = grouped.filter(f => f.x > 0 && (f.group === "CURRENT" || currentWeight < 1))
    .map(f => ({ ...f, x: (f.group === "CURRENT" ? currentWeight : 1 - currentWeight) * f.x / totals[f.group] }));
  const norm = Math.sqrt(positive.reduce((sum, f) => sum + f.x ** 2, 0));
  check(Number.isFinite(norm) && norm > 0, "应期统一尺度无效。");
  return { ...rawSample, features: positive.map(f => ({ ...f, x: f.x / norm })), weighting };
}

/** 汇总原predict的实际贡献；名义输入比例不代表实际贡献比例。 */
export function summarizePeriodContributions(contributions) {
  const result = Object.fromEntries(["CURRENT", "BACKGROUND"].map(group => [group,
    { signed: 0, favorable: 0, unfavorable: 0 }]));
  for (const contribution of contributions) {
    check(Object.hasOwn(result, contribution.group) && Number.isFinite(contribution.value), "分组贡献无效。");
    const group = result[contribution.group];
    group.signed += contribution.value;
    group.favorable += Math.max(contribution.value, 0);
    group.unfavorable += Math.max(-contribution.value, 0);
    check(Object.values(group).every(Number.isFinite), "分组贡献总和无效。");
  }
  return result;
}
