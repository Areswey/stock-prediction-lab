export const MODEL_ALGORITHM = "lightgbm-v2";
export const LEARNING_BATCH_SIZE = 32;
export const featureIndex = feature => feature.modelKey || feature.key;

export const newModel = () => ({ algorithm: MODEL_ALGORITHM, featureKeys: [], featureInfo: {}, counts: {}, booster: null,
  magnitude: null, step: 0, lastProcessedSession: null, lastTrainedSession: null });

export function sigmoid(z) {
  if (!Number.isFinite(z)) throw new Error("模型数值无效。");
  return z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
}

function leafValue(tree, keys, input) {
  let node = tree;
  while (node.feature !== undefined) node = (input.get(keys[node.feature]) || 0) <= node.threshold ? node.left : node.right;
  return node.value;
}

/** 零输入起步，按共享键固定顺序加入该树实际使用的列。 */
function evaluate(head, keys, input, explain) {
  let z = 0, baseValue = 0;
  const values = new Map();
  for (const tree of head?.trees || []) {
    const active = new Map(), base = leafValue(tree,keys,active);
    baseValue += base;
    if (!explain) { z += leafValue(tree,keys,input); continue; }
    const used = new Set();
    const collect = node => {
      if (node.feature === undefined) return;
      const key = keys[node.feature];
      if (input.get(key) > 0) used.add(key);
      collect(node.left); collect(node.right);
    };
    collect(tree);
    let previous = base;
    for (const key of [...used].sort()) {
      active.set(key,input.get(key));
      const next = leafValue(tree,keys,active);
      values.set(key,(values.get(key) || 0)+(next-previous));
      previous = next;
    }
    z += previous;
  }
  if (!Number.isFinite(z) || !Number.isFinite(baseValue)) throw new Error("LightGBM预测数值无效。");
  return { z, baseValue, values };
}

/** 归类约束正负，幅度由原生森林学习；零基准与贡献合计等于原始得分。 */
export function predict(model, sample, { explain = true, requireEffect = false } = {}) {
  if (model.algorithm !== MODEL_ALGORITHM) throw new Error("LightGBM模型版本不相容，请重新学习。");
  const input = new Map();
  for (const f of sample.features) {
    if (!Number.isFinite(f.x) || f.x < 0 || ![-1,0,1].includes(f.benefitSign) || !featureIndex(f) || input.has(featureIndex(f))) throw new Error("命理模型输入或归类无效或重复。");
    input.set(featureIndex(f), f.x);
  }
  const evaluated = input.size ? evaluate(model.booster, model.featureKeys, input, explain) : { z: 0, baseValue: 0, values: new Map() };
  const contributions = explain ? sample.features.map(f => ({ ...f, present:true, value: evaluated.values.get(featureIndex(f)) || 0, trainedDays: model.counts[featureIndex(f)] || 0 })) : [];
  if (contributions.some(c => c.benefitSign && c.benefitSign*c.value < 0)) throw new Error("模型贡献与命理归类不一致。");
  contributions.sort((a, b) => Math.abs(b.value) - Math.abs(a.value) || (featureIndex(a) < featureIndex(b) ? -1 : 1));
  const covered = !requireEffect || Boolean(input.size && model.booster && hasEffect(evaluated));
  return { z: evaluated.z, p: sigmoid(evaluated.z), direction: covered && input.size && model.booster ? Math.sign(evaluated.z) : 0,
    baseValue: evaluated.baseValue, favorable: contributions.reduce((sum, c) => sum + Math.max(0, c.value), 0),
    unfavorable: contributions.reduce((sum, c) => sum + Math.max(0, -c.value), 0), contributions,
    algorithm: MODEL_ALGORITHM, step: model.step, lastProcessedSession: model.lastProcessedSession, lastTrainedSession: model.lastTrainedSession, featureCount: input.size,
    ...(requireEffect ? { covered } : {}) };
}

const hasEffect = ({ z, baseValue }) => Math.abs(z - baseValue) > 1e-12 * Math.max(1, Math.abs(z), Math.abs(baseValue));

export function predictMarket(model, sample, options) {
  const result = predict(model, sample, options);
  const magnitude = model.magnitude && sample.features.length ? evaluate(model.magnitude, model.featureKeys,
    new Map(sample.features.map(f => [featureIndex(f), f.x])), false) : null;
  const q = magnitude && (!options?.requireEffect || hasEffect(magnitude)) ? sigmoid(magnitude.z) : null;
  const magnitudeStatus = q === null ? (options?.requireEffect && model.magnitude ? "UNDETERMINED" : "UNTRAINED")
    : q === .5 ? "UNDETERMINED" : q > .5 ? "BIG" : "NORMAL";
  const predictionClass = !result.direction || !["BIG", "NORMAL"].includes(magnitudeStatus) ? null
    : (magnitudeStatus === "BIG" ? "BIG_" : "") + (result.direction > 0 ? "UP" : "DOWN");
  return { ...result, predictionClass, magnitudeStatus, magnitudeProbability: q };
}
