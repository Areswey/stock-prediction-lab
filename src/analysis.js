import { HIDDEN_STEMS, MONTH_JIE, STEM_COMBINES, STEMS, STEM_ELEMENTS, GENERATES, CONTROLS } from "./constants.js?v=20260627-2";
import { annotatePillar, getTenGod, branchRelationDetails, relationSummary, scanBranchRelations, scanRelations, solarTermDate } from "./calendar.js?v=20260627-2";
import { instantOf, wallDate } from "./calendar-time.js";
import { matchCases } from "./cases.js?v=20260627-2";
import { REGULATING_DETAILS, REGULATING_ENTRIES, RULE_REGISTRY, THEORY_LIBRARY, RULE_BENEFIT } from "./knowledge.js?v=20260627-2";
const usesPeriod = ctx => ctx.scopeId !== "natal" && ["luck","year","month","day","hour"].includes(ctx.timeRange?.granularity);
const lookupIndexes = new WeakMap(), activePeriodIndexes = new WeakMap(), emptyItems = [];
const PRECISION_ORDER = ["luck", "year", "month", "day", "hour"];
const PRECISION_LABELS = { luck: "大运", year: "流年", month: "流月", day: "流日", hour: "流时" };
const NATAL_POSITIONS = ["year", "month", "day", "hour"];
const NATAL_LABELS = ["年柱", "月柱", "日柱", "时柱"];
const GODS = ["比肩", "劫财", "食神", "伤官", "偏财", "正财", "七杀", "正官", "偏印", "正印"];
const GOD_GROUPS = {财:["正财","偏财"],印:["正印","偏印"],官杀:["正官","七杀"],比劫:["比肩","劫财"],食伤:["食神","伤官"]};
const NATIVE_PATTERN_NAMES = {"K12-DTS-HUA1":"甲己化土","K12-DTS-HUA3":"戊癸化火"};
const truth = (value) => value === true || value === "TRUE" ? "TRUE" : value === false || value === "FALSE" ? "FALSE" : "UNKNOWN";
const unique = (items) => [...new Set(items.filter(Boolean))];
const compareKey = (a, b) => a === b ? 0 : a < b ? -1 : 1;
const branchId = (rule, hypothesisId = rule.hypothesisId || "default") => `${rule.sourceId}|${rule.sourceVersion}|${rule.ruleSet || rule.parentId || rule.id}|${hypothesisId}`;
const allRuleRecords = [...RULE_REGISTRY,...REGULATING_ENTRIES,...REGULATING_DETAILS].flatMap(r => [r,...(r.variants || [])]);
const rulesById = new Map(allRuleRecords.map(r => [r.id,r]));
const ruleRecords = () => allRuleRecords;
const localRule = id => rulesById.get(id);
const stable = (value) => {
  if (Array.isArray(value)) return value.map(item => { const normalized = stable(item); return { value: normalized, key: JSON.stringify(normalized) }; })
    .sort((a, b) => a.value === undefined ? b.value === undefined ? 0 : 1 : b.value === undefined ? -1 : a.key.localeCompare(b.key)).map(item => item.value);
  return value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().filter(k => !["evaluationId", "scopeId", "label"].includes(k)).map(k => [k, stable(value[k])])) : value;
};
const nodePositionKey = (n) => n ? `${n.layer === "natal" ? NATAL_POSITIONS.indexOf(n.position) : 4 + PRECISION_ORDER.indexOf(n.position)}:${n.role === "stem" ? 0 : n.role === "branch" ? 1 : 2}:${n.hiddenIndex ?? 0}:${n.id}` : "";
let activeDiffKeys = null;

function lookupIndex(items, field) {
  const cached = lookupIndexes.get(items);
  if (cached?.field === field && cached.items.length === items.length
    && items.every((item, i) => item === cached.items[i] && item[field] === cached.keys[i])) return cached.index;
  const index = new Map();
  for (const item of items) index.set(item[field], item);
  lookupIndexes.set(items, { field, items: items.slice(), keys: items.map(item => item[field]), index });
  return index;
}

function periodIndexes(ctx) {
  return { nodes: lookupIndex(ctx.nodes, "id"), edges: lookupIndex(relationEvidence(ctx), "id"),
    effects: lookupIndex(ctx.effects || emptyItems, "effectKey") };
}

export function withPeriodIndexes(ctx, read) {
  if (activePeriodIndexes.has(ctx)) return read();
  activePeriodIndexes.set(ctx, periodIndexes(ctx));
  try { return read(); } finally { activePeriodIndexes.delete(ctx); }
}

export function periodRoleFor(granularity, participants) {
  if (!["natal", "luck", "year", "month", "day", "hour"].includes(granularity)) throw new Error("应期判断范围无效。");
  if (granularity === "natal") return "NATAL";
  return participants.some(n => n.layer === "transit" && n.position === granularity) ? "CURRENT" : "BACKGROUND";
}

export function periodParticipantsFor(ctx, { nodeIds = [], edgeIds = [], effectKeys = [] } = {}) {
  const { nodes, edges, effects } = activePeriodIndexes.get(ctx) || periodIndexes(ctx);
  const result = new Map(), visited = new Set();
  const add = id => { if (nodes.has(id)) result.set(id, nodes.get(id)); };
  const edge = id => { const e = edges.get(id); if (e) for (const n of [e.from, e.to, ...(e.participants || []), ...(e.hiddenIds || [])]) add(n); };
  const reference = id => { add(id); edge(id); };
  const effect = key => {
    if (visited.has(key)) return;
    visited.add(key);
    const e = effects.get(key);
    if (!e) return;
    for (const id of Object.values(e.roles || {})) add(id);
    reference(e.target);
    for (const f of e.support?.facts || []) { for (const id of f.nodeIds || []) add(id); for (const id of f.edgeIds || []) edge(id); }
  };
  nodeIds.forEach(add); edgeIds.forEach(edge); effectKeys.forEach(effect);
  return [...result.values()].sort((a, b) => compareKey(a.id, b.id));
}

export function evaluateCondition(condition, facts = {}, results = {}) {
  if (!condition || typeof condition !== "object") return "UNKNOWN";
  if (Array.isArray(condition.all) || Array.isArray(condition.any)) {
    const isAll = Array.isArray(condition.all);
    const values = (isAll ? condition.all : condition.any).map((item) => evaluateCondition(item, facts, results));
    if (values.includes(isAll ? "FALSE" : "TRUE")) return isAll ? "FALSE" : "TRUE";
    return values.includes("UNKNOWN") ? "UNKNOWN" : isAll ? "TRUE" : "FALSE";
  }
  if (condition.not) {
    const v = evaluateCondition(condition.not, facts, results);
    return v === "UNKNOWN" ? v : v === "TRUE" ? "FALSE" : "TRUE";
  }
  const present = (values, value) => {
    if (!values) return "UNKNOWN";
    const hit = values.has ? values.has(value) : values.includes(value);
    return hit ? "TRUE" : facts.scanComplete === false ? "UNKNOWN" : "FALSE";
  };
  switch (condition.kind) {
    case "always": return "TRUE";
    case "never": return "FALSE";
    case "flag": return truth(facts.flags?.[condition.id]);
    case "rule": return truth(results[condition.id]);
    case "day_stem": return facts.dayStem ? truth(facts.dayStem === condition.char) : "UNKNOWN";
    case "month_branch": return facts.monthBranch ? truth(facts.monthBranch === condition.char) : "UNKNOWN";
    case "gender": return facts.gender ? truth(facts.gender === condition.value) : "UNKNOWN";
    case "stem_present": return present(facts.stems, condition.char);
    case "branch_present": return present(facts.branches, condition.char);
    case "hidden_present": return present(facts.hidden, condition.char);
    case "relation_present": return present(facts.relationTypes, condition.type);
    default: return "UNKNOWN";
  }
}

export function evaluateRuleGraph(rules, facts = {}) {
  const ids = rules.map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new Error("求值实例编号重复");
  let results = Object.fromEntries(ids.map((id) => [id, "UNKNOWN"]));
  for (;;) {
    const next = { ...results };
    let changed = false;
    for (const rule of rules) {
      if (results[rule.id] !== "UNKNOWN") continue;
      const value = evaluateCondition(rule.when, rule.facts || facts, results);
      if (value !== "UNKNOWN") { next[rule.id] = value; changed = true; }
    }
    results = next;
    if (!changed) return results;
  }
}

function relationNodeIds(edge) {
  return unique([edge.from, edge.to, ...(edge.participants || []), ...(edge.hiddenIds || [])]);
}

function scopeRelations(ctx, nodes) {
  const actual = new Set(ctx.nodes.map(n => n.id)), allowed = new Set(nodes.map(n => n.id));
  const valid = ctx.relations.filter(e => relationNodeIds(e).every(id => actual.has(id)));
  if (allowed.size === actual.size && [...actual].every(id => allowed.has(id))) return valid.length === ctx.relations.length ? ctx.relations : valid;
  const inside = e => relationNodeIds(e).every(id => allowed.has(id));
  if (ctx.scanComplete === false) return valid.filter(inside);
  return [...valid.filter(e => e.family !== "地支" && inside(e)), ...scanBranchRelations(nodes)];
}

function scopedSupport(support, currentIds, scopedRelations = []) {
  const missing = new Set(unique(support.facts.flatMap(f => f.edgeIds)).filter(id => !currentIds.has(id)));
  const proof = missing.size ? [...new Map([...scopedRelations, ...(support.relations || [])].filter(e => missing.has(e.id)).map(e => [e.id, e])).values()] : [];
  if (proof.length) support.relations = proof;
  else delete support.relations;
  return support;
}

export function relationEvidence(ctx) {
  const relations = ctx.relations || emptyItems, byId = new Map(relations.map(e => [e.id, e]));
  const originalSize = byId.size;
  for (const effect of ctx.effects || []) for (const edge of effect.support?.relations || []) if (!byId.has(edge.id)) byId.set(edge.id, edge);
  return originalSize === relations.length && byId.size === originalSize ? relations : [...byId.values()];
}

function supportFact(conditionId, kind, nodeIds, edgeIds = []) {
  return { conditionId, kind, nodeIds: unique(nodeIds), edgeIds: unique(edgeIds) };
}

function natalEntries(pillars) { return pillars.map((pillar, i) => ({ pillar, layer: "natal", position: NATAL_POSITIONS[i], label: NATAL_LABELS[i] })); }

function nodeText(node) { return `${node.label}${node.role === "hidden" ? "藏" : ""}${node.char}${node.tenGod || ""}`; }

function factSet(ctx, natalOnly = false) {
  const nodes = natalOnly ? ctx.nodes.filter((n) => n.layer === "natal") : ctx.nodes;
  const complete = ctx.scanComplete !== false && ctx.natalPillars?.length === 4
    && NATAL_POSITIONS.every((p,i) => ["stem","branch"].every(role => nodes.some(n => n.id === `natal:${p}:${role}`))
      && HIDDEN_STEMS[ctx.natalPillars[i].branch]?.every(char => nodes.some(n => n.layer === "natal" && n.position === p && n.role === "hidden" && n.char === char)))
    && nodes.filter(n => n.role === "stem").every(n => {
      const branch = nodes.find(v => v.role === "branch" && v.pillarKey === n.pillarKey);
      return branch && HIDDEN_STEMS[branch.char]?.every(char => nodes.some(v => v.owner === branch.id && v.char === char));
    });
  return { dayStem: ctx.dayMaster, monthBranch: ctx.natalPillars[1].branch, gender: ctx.gender,
    stems: new Set(nodes.filter((n) => n.role === "stem" && n.id !== "natal:day:stem").map((n) => n.char)),
    hidden: new Set(nodes.filter((n) => n.role === "hidden").map((n) => n.char)),
    branches: new Set(nodes.filter((n) => n.role === "branch").map((n) => n.char)),
    relationTypes: new Set(ctx.relations.map((e) => e.type)), scanComplete: complete, flags: {} };
}


function sourceGraph(ctx, allowed, graphViews) {
  const key = allowed.map(n => n.id).join("\0");
  let graph = graphViews?.get(key);
  if (!graph) {
    const relations = scopeRelations(ctx, allowed);
    graph = { nodes: allowed, relations };
    graph.context = { ...ctx, nodes: graph.nodes, relations };
    graphViews?.set(key, graph);
  }
  return graph;
}

// NJ-20261105：仅本轮本命条款使用；旧来源事实及基础关系保持原义。
function natalJudgmentFacts(ctx, ordinary) {
  const nodes = ctx.nodes.filter(n => n.layer === "natal"), hidden = nodes.filter(n => n.role === "hidden");
  const stems = nodes.filter(n => n.role === "stem"), resources = nodes.filter(n => n.role !== "branch" && n.id !== "natal:day:stem");
  const branches = nodes.filter(n => n.role === "branch"), byId = new Map(nodes.map(n => [n.id,n]));
  const month = byId.get("natal:month:branch"), monthMain = hidden.find(n => n.owner === month?.id && n.hiddenIndex === 0);
  const day = byId.get("natal:day:stem"), groups = GOD_GROUPS;
  const is = (n,g) => g === "日主" ? n.id === day?.id : STEMS.includes(g) ? n.char === g : (groups[g] || [g]).includes(n.tenGod);
  const of = (g, source = resources) => source.filter(n => is(n,g));
  const edges = ctx.relations.filter(e => e.type === "五行"), edgeMap = new Map(edges.map(e => [`${e.from}|${e.to}|${e.kind}`,e]));
  const link = (a,b,k) => edgeMap.get(`${a.id}|${b.id}|${k}`) || (k === "same" ? edgeMap.get(`${b.id}|${a.id}|same`) : null);
  const full = ctx.relations.filter(e => ["三合","三会"].includes(e.type) && e.complete);
  const fullFor = e => full.filter(v => v.element === e);
  const rootMap = ordinary ? {甲:"亥寅卯",乙:"寅卯",丙:"寅巳午",丁:"巳午",戊:"寅巳午",己:"巳午",庚:"巳申酉",辛:"申酉",壬:"申亥子",癸:"亥子"}
    : Object.fromEntries(STEMS.map(c => [c,{木:"亥寅卯",火:"寅巳午",土:"寅巳午",金:"巳申酉",水:"申亥子"}[STEM_ELEMENTS[c]]]));
  const roots = c => hidden.filter(n => n.element === STEM_ELEMENTS[c]);
  const heavy = (r,c) => r.hiddenIndex === 0 || rootMap[c].includes(byId.get(r.owner)?.char);
  const monthHelps = e => monthMain?.element === e && !coldRoot(monthMain) || GENERATES[monthMain?.element] === e;
  const exposed = e => stems.filter(n => n.id !== day?.id && n.element === e);
  const rawRooted = e => exposed(e).some(n => roots(n.char).length);
  const cold = day?.element === "土" && !resources.some(n => n.element === "火") && !branches.some(n => "戌未".includes(n.char))
    && rawRooted("金") && rawRooted("水") && edges.some(e => e.kind === "generate" && byId.get(e.from)?.element === "土" && byId.get(e.to)?.element === "金")
    && edges.some(e => e.kind === "generate" && byId.get(e.from)?.element === "金" && byId.get(e.to)?.element === "水");
  const coldRoot = r => cold && r.element === "土" && "辰丑".includes(byId.get(r.owner)?.char);
  const clashes = ctx.relations.filter(e => e.type === "六冲");
  const directClash = r => clashes.filter(e => [e.from,e.to].includes(r.owner)).filter(e => {
    const other = byId.get(e.from === r.owner ? e.to : e.from), primary = hidden.find(n => n.owner === other?.id && n.hiddenIndex === 0);
    return primary && (primary.element === monthMain?.element || fullFor(primary.element).length)
      && hidden.some(n => n.owner === other.id && (n.hiddenIndex === 0 || n.element === monthMain?.element || fullFor(n.element).length) && link(n,r,"control"));
  });
  const lostCache = new Map();
  const lost = r => {
    if (lostCache.has(r.id)) return lostCache.get(r.id);
    const damaged = coldRoot(r) || directClash(r).some(e => !stems.some(n => n.id !== day?.id && n.pillarKey !== r.pillarKey
      && ![e.from,e.to].includes(`natal:${n.position}:branch`) && (n.element === r.element || GENERATES[n.element] === r.element)
      && roots(n.char).some(v => heavy(v,n.char) && !coldRoot(v) && !directClash(v).length)));
    lostCache.set(r.id,damaged); return damaged;
  };
  const liveRoots = c => roots(c).filter(r => !lost(r));
  const strongRoots = c => liveRoots(c).filter(r => heavy(r,c));
  const vigorCache = new Map();
  const vigorous = e => {
    if (!vigorCache.has(e)) vigorCache.set(e,monthMain?.element === e && !coldRoot(monthMain) || fullFor(e).length > 0
      || exposed(e).some(n => new Set(strongRoots(n.char).map(r => r.position)).size >= 2));
    return vigorCache.get(e);
  };
  const elementsFor = g => STEMS.filter(c => is({char:c,id:"",tenGod:getTenGod(day.char,c)},g)).map(c => STEM_ELEMENTS[c]);
  const initialStems = stems.filter(n => n.id !== day?.id && (strongRoots(n.char).length > 0 || monthHelps(n.element) && liveRoots(n.char).length > 0));
  const poweredStems = new Set(stems.filter(n => n.id !== day?.id && (initialStems.includes(n) || liveRoots(n.char).length > 0 && initialStems.some(s => link(s,n,"generate")))).map(n => n.id));
  const power = n => n.id === day?.id ? strongRoots(n.char).length > 0 : n.role === "stem" ? poweredStems.has(n.id)
    : !lost(n) && (n.position === "month" && n.hiddenIndex === 0 || vigorous(n.element) || exposed(n.element).some(s => s.char === n.char && poweredStems.has(s.id)));
  const powerful = g => of(g).filter(power), visible = g => of(g,stems.filter(n => n.id !== day?.id));
  const groupVigorous = g => unique(elementsFor(g)).some(vigorous);
  const protectedPath = (a,b) => {
    if (a.role !== "stem" || b.role !== "stem") return [];
    const pa = NATAL_POSITIONS.indexOf(a.position), pb = NATAL_POSITIONS.indexOf(b.position);
    return stems.filter(n => NATAL_POSITIONS.indexOf(n.position) > Math.min(pa,pb) && NATAL_POSITIONS.indexOf(n.position) < Math.max(pa,pb)
      && strongRoots(n.char).length).flatMap(n => {
      const forward = [link(a,n,"generate"),link(n,b,"generate")], protect = [link(b,n,"generate"),link(n,a,"control")];
      return forward.every(Boolean) ? forward : protect.every(Boolean) ? protect : [];
    });
  };
  const actions = (a,b) => powerful(a).flatMap(from => of(b,b === "日主" ? [day] : resources).flatMap(to => {
    if (from.id === to.id) return [];
    const k = from.element === to.element ? "same" : GENERATES[from.element] === to.element ? "generate" : CONTROLS[from.element] === to.element ? "control" : null;
    const e = k && link(from,to,k); return e && !(k === "control" && protectedPath(from,to).length) ? [e] : [];
  }));
  const combined = ctx.relations.filter(e => e.type === "天干五合");
  const combinations = n => combined.filter(e => [e.from,e.to].includes(n.id));
  const pairEdges = pair => pair.includes(day.char) ? combinations(day).filter(e => pair.includes(byId.get(e.from === day.id ? e.to : e.from)?.char)) : [];
  const exclusive = pair => pairEdges(pair).filter(e => {
    const other = byId.get(e.from === day.id ? e.to : e.from);
    return combinations(day).length === 1 && combinations(other).length === 1 && ["month","hour"].includes(other.position);
  });
  const monthGroups = full.filter(e => e.participants.includes(month?.id));
  const monthExposed = hidden.filter(n => n.owner === month?.id && visible(n.tenGod).some(s => s.char === n.char));
  const lu = {甲:"寅",乙:"卯",丙:"巳",丁:"午",戊:"巳",己:"午",庚:"申",辛:"酉",壬:"亥",癸:"子"}[day.char] === month?.char;
  const blade = {甲:"卯",丙:"午",戊:"午",庚:"酉",壬:"子"}[day.char] === month?.char;
  const jie = !lu && !blade && monthMain?.tenGod === "劫财";
  const supports = powerful("印").filter(n => n.role === "stem").concat(powerful("比劫").filter(n => n.role === "stem"));
  const changesTrend = strongRoots(day.char).length > 0 || supports.length > 0 || full.some(e => ["印","比劫"].some(g => elementsFor(g).includes(e.element)));
  const weakRoot = r => lost(r) || !heavy(r,day.char) && !monthHelps(day.element) && !supports.length && monthMain?.element !== day.element;
  const rootsDay = roots(day.char), trueFollow = rootsDay.length === 0 && !of("印").length && !of("比劫").length;
  const falseFollow = rootsDay.length >= 1 && rootsDay.length <= 2 && rootsDay.every(weakRoot) && !changesTrend;
  const trend = g => {
    if (g === "食伤") return is(monthMain,"食伤") && (visible("食伤").some(power) || full.some(e => elementsFor("食伤").includes(e.element))) && actions("食伤","财").length > 0;
    if (changesTrend) return false;
    const multiple = ["食伤","财","官杀"].every(k => visible(k).some(power)) && actions("食伤","财").length > 0 && actions("财","官杀").length > 0;
    const finance = !multiple && (is(monthMain,"财") || coldRoot(monthMain)) && visible("财").some(power)
      && (groupVigorous("财") || elementsFor("财").some(monthHelps) || coldRoot(monthMain)) && !groupVigorous("官杀")
      && (!powerful("食伤").length || actions("食伤","财").length);
    const officer = !multiple && is(monthMain,"官杀") && visible("官杀").some(power) && !groupVigorous("食伤")
      && (!powerful("财").length || actions("财","官杀").length);
    if (g === "财") return Boolean(finance);
    if (g === "官杀") return Boolean(officer);
    if (g === "食财官") return multiple;
    throw new Error(`未登记的从势事实：${g}`);
  };
  const monthDamage = ctx.relations.filter(e => ["六冲","相刑","三刑","自刑","六害","六破"].includes(e.type) && relationNodeIds(e).includes(month.id));
  const remedies = monthDamage.map(d => ctx.relations.filter(e => (e.type === "六合" || ["三合","三会"].includes(e.type) && e.complete)
    && relationNodeIds(e).some(id => relationNodeIds(d).includes(id))));
  const resultCache = new Map();
  const read = id => {
    if (resultCache.has(id)) return resultCache.get(id);
    const [kind,...args] = id.split(":"), arg = args.join(":"); let value, witnesses = [], proof = [], factKind = "地支配置";
    const present = ns => { witnesses = ns; value = ns.length > 0; };
    if (kind === "字存在") { present(resources.filter(n => n.char === arg)); factKind = "用字"; }
    else if (kind === "明透") { present(visible(arg)); factKind = "明干"; }
    else if (kind === "暗藏") { present(of(arg,hidden)); factKind = "藏干"; }
    else if (kind === "有力") {
      const actual = powerful(arg); value = actual.length > 0;
      witnesses = actual.flatMap(n => [n,...liveRoots(n.char)]);
      proof = actual.filter(n => n.role === "stem" && !initialStems.includes(n)).flatMap(n => initialStems.map(s => link(s,n,"generate")).filter(Boolean));
      factKind = "有力资源";
    }
    else if (kind === "旺势") {
      const element = unique(elementsFor(arg)).find(vigorous); value = Boolean(element);
      if (element && monthMain.element === element && !coldRoot(monthMain)) { witnesses = [month,monthMain]; factKind = "月令"; }
      else if (element && fullFor(element).length) { proof = fullFor(element).slice(0,1); factKind = "实际会聚"; }
      else if (element) {
        const exposedRoot = exposed(element).find(n => new Set(strongRoots(n.char).map(r => r.position)).size >= 2);
        witnesses = [exposedRoot,...[...new Map(strongRoots(exposedRoot.char).map(r => [r.position,r])).values()].slice(0,2)]; factKind = "根气";
      } else { witnesses = [month,monthMain]; factKind = "完整扫描"; }
    }
    else if (kind === "会局") { proof = fullFor(arg); value = proof.length > 0; }
    else if (kind === "根轻" || kind === "根重") {
      witnesses = of(arg).flatMap(n => liveRoots(n.char)); value = witnesses.length > 0 && (kind === "根重" ? of(arg).some(n => strongRoots(n.char).length) : !groupVigorous(arg) && of(arg).every(n => liveRoots(n.char).every(r => !heavy(r,n.char)))); factKind = "根气";
    } else if (kind === "作用") {
      const [a,b] = arg.split(">"); proof = actions(a,b); value = proof.length > 0;
      if (!value) proof = of(a).flatMap(from => of(b,b === "日主" ? [day] : resources).flatMap(to => {
        const controlled = link(from,to,"control"), protectedBy = controlled && protectedPath(from,to);
        return protectedBy?.length ? [controlled,...protectedBy] : [];
      }));
      factKind = value ? "实际作用" : proof.length ? "保护通关" : "完整扫描";
    }
    else if (kind === "月令本气") { present(is(monthMain,arg) ? [month,monthMain] : []); if (!value) witnesses = [month,monthMain]; factKind = "月令"; }
    else if (kind === "月令藏透") { witnesses = monthExposed.filter(n => is(n,arg)).flatMap(n => [month,n,...visible(arg).filter(s => s.char === n.char)]); value = witnesses.length > 0; if (!value) witnesses = [month,monthMain]; factKind = "藏透"; }
    else if (kind === "月令无藏透") { value = !monthExposed.length; witnesses = value ? [month,monthMain] : monthExposed; factKind = value ? "完整扫描" : "藏透"; }
    else if (kind === "月令会气") {
      proof = monthGroups; value = !arg ? proof.length > 0 : monthGroups.some(e => hidden.some(n => e.participants.includes(n.owner) && n.element === e.element && is(n,arg)));
      witnesses = value ? [] : [month,monthMain];
    } else if (["建禄","阳刃","月劫","专门禄刃","比劫月令别取"].includes(kind)) {
      value = kind === "建禄" ? lu : kind === "阳刃" ? blade : kind === "月劫" ? jie : kind === "专门禄刃" ? lu || blade || jie
        : is(monthMain,"比劫") && !lu && !blade && !jie && !monthExposed.length && !monthGroups.length;
      witnesses = [day,month,monthMain]; factKind = "月令";
    } else if (kind === "身强" || kind === "身弱") {
      value = kind === "身强" ? strongRoots(day.char).length > 0 && (monthHelps(day.element) || vigorous(day.element) || powerful("印").some(n => n.role === "stem")) : strongRoots(day.char).length === 0;
      witnesses = [...rootsDay,...supports]; factKind = "根气";
    } else if (kind === "日主得令") { value = monthMain?.element === day.element && !coldRoot(monthMain); witnesses = [day,month,monthMain]; factKind = "月令"; }
    else if (kind === "真从门槛" || kind === "假从门槛") { value = kind === "真从门槛" ? trueFollow : falseFollow; witnesses = [...rootsDay,...of("印"),...of("比劫")]; factKind = witnesses.length ? "根气" : "完整扫描"; }
    else if (kind === "趋势") { value = trend(arg); witnesses = [monthMain,...visible(arg === "食财官" ? "财" : arg),...rootsDay,...supports]; proof = arg === "财" || arg === "食伤" ? actions("食伤","财") : arg === "官杀" ? actions("财","官杀") : [...actions("食伤","财"),...actions("财","官杀")]; factKind = "气势"; }
    else if (kind === "比印顺势") { value = resources.filter(power).every(n => ["比劫","印","食伤"].some(g => is(n,g))) && !powerful("财").length && !powerful("官杀").length; witnesses = resources.filter(power); factKind = "气势"; }
    else if (kind === "比印重叠") { value = ["印","比劫"].every(g => new Set(of(g).map(n => n.position)).size >= 2 && powerful(g).length > 0 && of(g).some(n => liveRoots(n.char).length)) && actions("印","日主").length > 0; witnesses = [...of("印"),...of("比劫")]; proof = actions("印","日主"); factKind = "气势"; }
    else if (kind === "明藏无财官") { value = !of("财").length && !of("官杀").length; witnesses = [...of("财"),...of("官杀")]; factKind = value ? "完整扫描" : "有字"; }
    else if (kind === "财印位置安适") { proof = visible("财").flatMap(a => visible("印").flatMap(b => protectedPath(a,b))); value = proof.length > 0; witnesses = [...visible("财"),...visible("印")]; factKind = "位置先后"; }
    else if (kind === "合去") {
      const target = visible(arg); proof = target.flatMap(n => combinations(n).filter(e => {
        const other = byId.get(e.from === n.id ? e.to : e.from);
        return Math.abs(NATAL_POSITIONS.indexOf(n.position)-NATAL_POSITIONS.indexOf(other.position)) === 1 && combinations(n).length === 1 && combinations(other).length === 1;
      })); value = target.length > 0 && target.every(n => proof.some(e => [e.from,e.to].includes(n.id))); witnesses = target; factKind = "实际五合";
    } else if (kind === "月支受损" || kind === "月支解损") { proof = kind === "月支受损" ? monthDamage : remedies.flat(); value = kind === "月支受损" ? monthDamage.length > 0 : monthDamage.length > 0 && remedies.every(r => r.length); witnesses = [month]; }
    else if (kind === "金水伤官") { value = day.element === "金" && monthMain?.element === "水"; witnesses = [day,monthMain]; }
    else if (kind === "日主有合" || kind === "日主独合") { proof = kind === "日主有合" ? pairEdges(arg) : exclusive(arg); value = proof.length > 0; factKind = "实际五合"; }
    else if (["化神有势","化神有余","化神不足","化神受制","化土阴寒"].includes(kind)) {
      const e = arg || "土", targets = resources.filter(n => n.element === e), rooted = hidden.some(n => n.element === e && !lost(n));
      const formedForce = rooted && (exposed(e).some(power) || monthMain?.element === e || fullFor(e).length > 0);
      const opposite = stems.filter(n => n.id !== day.id && power(n) && CONTROLS[n.element] === e);
      const damage = opposite.flatMap(n => targets.map(t => link(n,t,"control")).filter(Boolean));
      const mothers = stems.filter(n => n.id !== day.id && GENERATES[n.element] === e && power(n));
      const drains = resources.filter(n => n.element === GENERATES[e] && power(n));
      const excess = formedForce && vigorous(e) && mothers.length > 0 && !damage.length;
      const coldTransform = e === "土" && "丑辰".includes(month.char) && !resources.some(n => n.element === "火" && power(n)) && ["水","金"].every(element => resources.some(n => n.element === element && power(n)));
      value = kind === "化神有势" ? formedForce : kind === "化神受制" ? damage.length > 0 : kind === "化神有余"
        ? excess
        : kind === "化神不足" ? formedForce && !excess && (!(monthMain?.element === e || fullFor(e).length) || drains.length > 0 || coldTransform)
        : coldTransform;
      const supply = mothers.flatMap(n => targets.map(t => link(n,t,"generate")).filter(Boolean));
      const drain = targets.flatMap(t => drains.map(n => link(t,n,"generate")).filter(Boolean));
      const actors = kind === "化神受制" ? opposite : kind === "化神有余" ? [...mothers,...opposite]
        : kind === "化神不足" ? [...mothers,...drains,...opposite,...(coldTransform ? resources.filter(n => "金水".includes(n.element) && power(n)) : [])]
        : kind === "化土阴寒" ? resources.filter(n => "金水火".includes(n.element) && power(n)) : [];
      witnesses = [...targets,...actors.flatMap(n => [n,...liveRoots(n.char)]),month,monthMain];
      proof = [...fullFor(e),...damage,...unique(actors.filter(n => n.role === "hidden").map(n => n.element)).flatMap(fullFor),...(kind === "化神有余" || kind === "化神不足" ? supply : []),...(kind === "化神不足" ? drain : [])];
      factKind = "化神配置";
    } else if (kind === "化神有瑕" || kind === "日主不能自立") {
      const element = STEM_COMBINES.find(p => p[0]+p[1] === arg)?.[2];
      const independentRoots = day.element === element ? [] : rootsDay, others = resources.filter(n => n.element !== element && ["印","比劫"].some(g => is(n,g)) && power(n));
      value = kind === "化神有瑕" ? independentRoots.length > 0 || others.length > 0 || !exclusive(arg).length || read("化神不足:"+element).value === "TRUE"
        : !independentRoots.some(r => !lost(r) && heavy(r,day.char)) && !others.some(n => n.role === "stem");
      witnesses = [...independentRoots,...others]; factKind = "根气";
      if (kind === "化神有瑕" && !independentRoots.length && !others.length && exclusive(arg).length) {
        const deficit = read("化神不足:"+element);
        witnesses.push(...deficit.facts.flatMap(f => f.nodeIds).map(id => byId.get(id)).filter(Boolean));
        proof = deficit.facts.flatMap(f => f.edgeIds).map(id => ctx.relations.find(e => e.id === id)).filter(Boolean);
        factKind = "化神配置";
      }
    } else if (kind === "节段") {
      const bounds = {谷雨后:["辰",6,7,8],夏至后:["午",10,11,12],秋分后:["酉",16,17,18],大暑前:["未",12,13,14],大暑后:["未",12,13,14],大寒前:["丑",0,1,2],大寒后:["丑",0,1,2],白露当刻:["酉",16,17,18]};
      if (!bounds[arg]) throw new Error(`未登记节段：${arg}`);
      const [branch,lo,mid,hi] = bounds[arg], t = ctx.birth && instantOf(ctx.birth), y = ctx.birth?.getFullYear();
      value = month.char !== branch ? false : !Number.isFinite(t) ? null : arg === "白露当刻" ? t === instantOf(solarTermDate(y,lo))
        : t >= instantOf(solarTermDate(y,lo)) && t < instantOf(solarTermDate(y,hi)) && (arg.endsWith("前") ? t < instantOf(solarTermDate(y,mid)) : t >= instantOf(solarTermDate(y,mid)));
      witnesses = [day,month]; factKind = "节段";
    } else throw new Error(`本轮事实未登记：NJ:${id}`);
    const facts = [supportFact("NJ:"+id,factKind,unique([...witnesses.filter(Boolean).flatMap(n => [n.owner,n.id]),...proof.flatMap(relationNodeIds)]),proof.map(e => e.id))];
    const result = {value:value == null ? "UNKNOWN" : value ? "TRUE" : "FALSE",facts}; resultCache.set(id,result); return result;
  };
  return read;
}

function sourceFacts(ctx, rule, roles = {}, relation = null, graphViews = null) {
  const graph = sourceGraph(ctx, dynamicNodes(ctx, rule), graphViews);
  ctx = graph.context;
  const facts = factSet(ctx), f = facts.flags, original = ctx.nodes.filter(n => n.layer === "natal");
  const stems = original.filter(n => n.role === "stem" && n.position !== "day").sort((a,b) => nodePositionKey(a).localeCompare(nodePositionKey(b)));
  facts.flagEvidence = {}; facts.flagSupports = {};
  const used = new Set([...conditionFlagIds(rule.when), ...(rule.blocks || []).flatMap(conditionFlagIds), ...(rule.category === "natalJudgment" ? [...conditionFlagIds(rule.candidateWhen), ...(rule.judgment?.factReads || []).map(id => "NJ:"+id)] : [])]);
  const set = (id, present, support = []) => {
    f[id] = present ? "TRUE" : facts.scanComplete ? "FALSE" : "UNKNOWN";
    if (present) {
      facts.flagSupports[id] = { facts: support, effectKeys: [] };
      facts.flagEvidence[id] = unique(support.flatMap(p => [...p.nodeIds, ...p.edgeIds]));
    }
  };
  const nodeFacts = (id, nodes) => nodes.map(n => supportFact(id, n.role === "stem" ? "明干" : n.role === "hidden" ? "藏干" : "地支配置", [n.owner,n.id]));
  const dayCombinations = ctx.relations.filter(e => e.type === "天干五合" && [e.from,e.to].includes("natal:day:stem"));
  const combinesDay = n => dayCombinations.some(e => [e.from,e.to].includes(n.id));
  if (used.has("月时唯一己合日主")) {
    const other = stems.find(n => n.char === "己" && ["month","hour"].includes(n.position) && combinesDay(n));
    const present = stems.filter(n => n.char === "己").length === 1 && Boolean(other);
    const edge = other && dayCombinations.find(e => [e.from,e.to].includes(other.id));
    set("月时唯一己合日主", facts.scanComplete ? present : false, edge ? [supportFact("月时唯一己合日主","实际五合",["natal:day:stem",other.id],[edge.id])] : []);
  }
  if (used.has("日主独合3")) {
    const partner = "戊癸".replace(ctx.dayMaster,"");
    const other = stems.find(n => n.char === partner && combinesDay(n));
    const present = "戊癸".includes(ctx.dayMaster) && partner.length === 1 && stems.filter(n => n.char === partner).length === 1 && !stems.some(n => n.char === ctx.dayMaster) && Boolean(other);
    const edge = other && dayCombinations.find(e => [e.from,e.to].includes(other.id));
    set("日主独合3", facts.scanComplete ? present : false, edge ? [supportFact("日主独合3","实际五合",["natal:day:stem",other.id],[edge.id])] : []);
  }
  for (const [id,element] of Object.entries({完整火局:"火",完整金局:"金",完整木局:"木"})) {
    if (!used.has(id)) continue;
    const edge = ctx.relations.filter(e => ["三合","三会"].includes(e.type) && e.complete && e.element === element).sort((a,b) => a.id.localeCompare(b.id))[0];
    set(id,Boolean(edge),edge ? [supportFact(id,"实际会聚",edge.participants,[edge.id])] : []);
  }
  for (const [id,first,second,distance] of [["丙辛隔位","丙","辛",2]]) {
    if (!used.has(id)) continue;
    const a = stems.find(n => n.char === first && stems.some(v => v.char === second && (distance === 1 ? Math.abs(NATAL_POSITIONS.indexOf(n.position)-NATAL_POSITIONS.indexOf(v.position)) === 1 : Math.abs(NATAL_POSITIONS.indexOf(n.position)-NATAL_POSITIONS.indexOf(v.position)) >= 2)));
    const b = a && stems.find(n => n.char === second && (distance === 1 ? Math.abs(NATAL_POSITIONS.indexOf(a.position)-NATAL_POSITIONS.indexOf(n.position)) === 1 : Math.abs(NATAL_POSITIONS.indexOf(a.position)-NATAL_POSITIONS.indexOf(n.position)) >= 2));
    set(id,Boolean(a && b),a && b ? nodeFacts(id,[a,b]) : []);
  }
  const boundaries = {白露后秋分前:[16,17],秋分后寒露前:[17,18]};
  for (const [id,[lo,hi]] of Object.entries(boundaries)) {
    if (!used.has(id)) continue;
    if (!ctx.birth) { f[id] = "UNKNOWN"; continue; }
    const year = ctx.birth.getFullYear(), t = instantOf(ctx.birth);
    set(id,t > instantOf(solarTermDate(year,lo)) && t < instantOf(solarTermDate(year,hi)),
      [supportFact(id,"月令",["natal:day:stem","natal:month:branch"])]);
  }
  if (rule.basicPremise) {
    const {predicate} = rule.basicPremise;
    const matches = (n,spec) => n.role !== "branch" && (!spec.id || n.id === spec.id) && (!spec.role || n.role === spec.role) && (!spec.position || n.position === spec.position) && (!spec.chars || spec.chars.includes(n.char));
    const paths = [rule.basicPremise,...(rule.basicPremise.also || [])].map(({from,to,kind}) => {
      const sources = ctx.nodes.filter(n => n.id !== "natal:day:stem" && matches(n,from)), targets = ctx.nodes.filter(n => matches(n,to));
      return ctx.relations.filter(e => e.type === "五行" && e.kind === kind && (sources.some(n => n.id === e.from) && targets.some(n => n.id === e.to) || kind === "same" && sources.some(n => n.id === e.to) && targets.some(n => n.id === e.from)));
    });
    set(predicate,paths.every(links => links.length),paths.flat().map(e => supportFact(predicate,"实际作用",[e.from,e.to],[e.id])));
  }
  if (rule.category === "natalJudgment") {
    facts.flagCounterSupports = {};
    graph.natalFactReaders ||= new Map();
    const ordinary = rule.sourceId === "子平真诠";
    for (const id of used) {
      if (!id.startsWith("NJ:")) continue;
      if (!facts.scanComplete) { f[id] = "UNKNOWN"; continue; }
      if (!graph.natalFactReaders.has(ordinary)) graph.natalFactReaders.set(ordinary,natalJudgmentFacts(ctx,ordinary));
      const read = graph.natalFactReaders.get(ordinary)(id.slice(3));
      f[id] = read.value;
      if (read.value === "TRUE") {
        facts.flagSupports[id] = {facts:read.facts,effectKeys:[]};
        facts.flagEvidence[id] = unique(read.facts.flatMap(p => [...p.nodeIds,...p.edgeIds]));
      } else if (read.value === "FALSE") facts.flagCounterSupports[id] = {facts:read.facts,effectKeys:[]};
    }
  }
  facts.pathEvidence = unique(Object.values(facts.flagSupports).flatMap(p => p.facts.flatMap(f => f.edgeIds)));
  facts.scopedRelations = ctx.relations;
  return facts;
}

function roleCandidates(ctx, spec, rule = null, role = null) {
  if (!spec || typeof spec !== "object") return [];
  const allowDay = rule?.category === "natalJudgment" && role === "target" && spec.layer === "natal" && spec.position === "day" && spec.nodeRole === "stem";
  let nodes = dynamicNodes(ctx, rule || {}).filter((n) => (n.id !== "natal:day:stem" || allowDay) && (!spec.layer || n.layer === spec.layer) && (!spec.position || n.position === spec.position) && (spec.nodeRole ? n.role === spec.nodeRole : n.role !== "branch") && (!spec.gods || spec.gods.includes(n.tenGod)) && (!spec.chars || spec.chars.includes(n.char)));
  if (spec.place === "month") {
    const hidden = ctx.natalPillars[1].hidden.filter((h) => !spec.gods || spec.gods.includes(h.tenGod));
    nodes = nodes.filter((n) => n.layer === "natal" && hidden.some((h) => h.stem === n.char) && (n.role === "stem" || n.position === "month"));
    const visibleChars = new Set(nodes.filter((n) => n.role === "stem").map((n) => n.char));
    nodes = nodes.filter((n) => n.role === "stem" || !visibleChars.has(n.char));
  } else if (spec.place === "stem") nodes = nodes.filter((n) => n.role === "stem");
  return nodes;
}

function dynamicNodes(ctx, rule) {
  if (rule.scopePolicy === "natal") return ctx.nodes.filter(n => n.layer === "natal");
  return ctx.nodes.filter(n => n.layer === "natal" || rule.scopePolicy === "luck" && n.position === "luck" || rule.scopePolicy === "year" && n.position === "year");
}

export function buildSourceInstances(ctx, selectedRules = null) {
  const variants = (selectedRules || ruleRecords()).filter(r => r.when && r.enabled !== false && !(r.category === "natalJudgment" && ctx.scopeId !== "natal")).flatMap(r => {
    const reused = r.reuseWhen && localRule(r.reuseWhen);
    if (r.reuseWhen && !reused) throw new Error(`复用条件未登记：${r.reuseWhen}`);
    const rule = reused ? {...r,when:reused.when,...(reused.basicPremise ? {basicPremise:reused.basicPremise} : {})} : r;
    return rule.category === "natalJudgment" && rule.hypotheses ? rule.hypotheses.map(hypothesisId => ({...rule,hypothesisId})) : [rule];
  });
  const instances = [], graphViews = new Map();
  for (const rule of variants) {
    let bindings = [{}];
    for (const [role,spec] of Object.entries(rule.roles || {}).filter(([,spec]) => spec && typeof spec === "object")) {
      const candidates = roleCandidates(ctx,spec,rule,role);
      bindings = bindings.flatMap(binding => (candidates.length ? candidates : [null]).filter(n => !n || !Object.values(binding).some(v => v?.id === n.id)).map(node => ({...binding,[role]:node})));
    }
    for (const roles of bindings) {
      const facts = sourceFacts(ctx,rule,roles,null,graphViews);
      const candidate = evaluateCondition(rule.candidateWhen || rule.when,facts);
      if (candidate === "FALSE") continue;
      const traced = [];
      const trace = c => {
        if (!c || evaluateCondition(c,facts) === "FALSE") return;
        const source = dynamicNodes(ctx,rule);
        if (c.kind === "stem_present") traced.push(...source.filter(n => n.role === "stem" && n.id !== "natal:day:stem" && n.char === c.char).map(n => n.id));
        if (c.kind === "hidden_present") traced.push(...source.filter(n => n.role === "hidden" && n.char === c.char).map(n => n.id));
        if (c.kind === "branch_present") traced.push(...source.filter(n => n.role === "branch" && n.char === c.char).map(n => n.id));
        if (c.kind === "flag" && facts.flagEvidence[c.id]) traced.push(...facts.flagEvidence[c.id]);
        if (c.kind === "day_stem") traced.push("natal:day:stem");
        if (c.kind === "month_branch") traced.push("natal:month:branch");
        for (const child of c.all || c.any || []) trace(child);
        if (c.not) trace(c.not);
      };
      trace(rule.when);
      if (!traced.length && !Object.values(roles).some(n => n?.id)) traced.push(...dynamicNodes(ctx,rule).map(n => n.id));
      const operands = unique([...Object.values(roles).map(n => n?.id),...traced]).sort();
      const target = roles.target?.id || (rule.target?.startsWith("natal:") ? rule.target : "natal:day:stem");
      const roleKey = Object.entries(roles).filter(([,node]) => node?.id).map(([role,node]) => `${role}:${node.id}`).sort().join("+");
      const key = `${rule.sourceId}|${rule.sourceVersion}|${rule.id}|${rule.hypothesisId || "default"}|${operands.join("+")}|${roleKey}|${target}`;
      const gates = [];
      for (const [role] of Object.entries(rule.roles || {}).filter(([,spec]) => spec && typeof spec === "object")) {
        facts.flags[`绑定角色:${role}`] = !roles[role] && facts.scanComplete === false ? "UNKNOWN" : Boolean(roles[role]);
        gates.push({kind:"flag",id:`绑定角色:${role}`});
      }
      const when = rule.category === "natalJudgment" ? {all:[rule.candidateWhen,rule.when,...gates]} : gates.length ? {all:[rule.when,...gates]} : rule.when;
      instances.push({rule,ruleId:rule.id,sourceId:rule.sourceId,sourceVersion:rule.sourceVersion,hypothesisId:rule.hypothesisId || "default",branchId:branchId(rule),
        effectKey:key,evaluationId:`${ctx.scopeId}|${key}`,target,roles,operands,facts,when,candidate});
    }
  }
  return instances;
}

function matchingInstances(condition, instance, instances) {
  return instances.filter(i => i.ruleId === condition.id && i.sourceId === instance.sourceId && i.sourceVersion === instance.sourceVersion
    && i.hypothesisId === instance.hypothesisId && (instance.rule.category !== "natalJudgment" || (i.rule.ruleSet || i.rule.parentId || i.ruleId) === (instance.rule.ruleSet || instance.rule.parentId || instance.ruleId) && i.target === instance.target)
    && Object.entries(condition.roles || {target:"target"}).every(([theirs,ours]) => i.roles[theirs]?.id && i.roles[theirs]?.id === instance.roles[ours]?.id));
}

function bindDependencies(condition, instance, instances) {
  if (!condition) return condition;
  if (condition.kind === "rule") {
    const related = matchingInstances(condition,instance,instances);
    return related.length ? { any: related.map((i) => ({ kind: "rule", id: `${i.evaluationId}:${condition.slot || "effective"}` })) } : { kind: "flag", id: `缺依赖:${condition.id}` };
  }
  if (condition.all) return { all: condition.all.map((c) => bindDependencies(c, instance, instances)) };
  if (condition.any) return { any: condition.any.map((c) => bindDependencies(c, instance, instances)) };
  if (condition.not) return { not: bindDependencies(condition.not, instance, instances) };
  return condition;
}

function dependencyIds(condition) {
  if (!condition) return [];
  return unique([condition.kind === "rule" ? condition.id : null, ...(condition.all || condition.any || []).flatMap(dependencyIds), ...(condition.not ? dependencyIds(condition.not) : [])]);
}

function conditionFlagIds(condition) {
  if (!condition) return [];
  return unique([condition.kind === "flag" ? condition.id : null, ...(condition.all || condition.any || []).flatMap(conditionFlagIds), ...(condition.not ? conditionFlagIds(condition.not) : [])]);
}

function unknownConditions(c, facts, results) {
  if (evaluateCondition(c, facts, results) !== "UNKNOWN") return [];
  if (c.all || c.any) return unique((c.all || c.any).flatMap((child) => unknownConditions(child, facts, results)));
  if (c.not) return unknownConditions(c.not, facts, results);
  return [c.kind === "flag" ? c.id : c.kind === "gender" ? "命主性别" : c.kind === "rule" ? `同源依赖${c.id.split("|")[2] || c.id}` : c.kind];
}

function conditionSupport(c, instance, instances, results, ctx, desired = "TRUE", visiting = new Set()) {
  const empty = () => ({ facts: [], effectKeys: [] });
  if (!c || evaluateCondition(bindDependencies(c, instance, instances), instance.facts, results) !== desired) return empty();
  if (c.not) return conditionSupport(c.not, instance, instances, results, ctx, desired === "TRUE" ? "FALSE" : "TRUE", visiting);
  if (c.all || c.any) {
    const allRequired = Boolean(c.all) === (desired === "TRUE");
    const children = allRequired ? c.all || c.any : [(c.all || c.any).find((v) => evaluateCondition(bindDependencies(v, instance, instances), instance.facts, results) === desired)];
    const items = children.map((v) => conditionSupport(v, instance, instances, results, ctx, desired, visiting));
    return { facts: items.flatMap((v) => v.facts), effectKeys: unique(items.flatMap((v) => v.effectKeys)) };
  }
  if (instance.rule.category === "natalJudgment" && c.kind === "rule") {
    const slot = c.slot || "effective", related = matchingInstances(c,instance,instances).sort((a,b) => compareKey(a.effectKey,b.effectKey));
    const selected = desired === "TRUE" ? related.filter(i => results[`${i.evaluationId}:${slot}`] === "TRUE").slice(0,1) : related;
    const parts = selected.map(i => {
      const key = `${i.evaluationId}:${slot}:${desired}`;
      if (visiting.has(key)) return {facts:[],effectKeys:[]};
      const next = new Set(visiting); next.add(key);
      const body = slot === "formation" ? i.when : slot === "blocked" ? {any:i.rule.blocks || []} : {all:[i.when,{not:{any:i.rule.blocks || []}}]};
      const proof = conditionSupport(body,i,instances,results,ctx,desired,next);
      return {facts:proof.facts,effectKeys:unique([i.effectKey,...proof.effectKeys])};
    });
    return {facts:parts.flatMap(p => p.facts),effectKeys:unique(parts.flatMap(p => p.effectKeys))};
  }
  if (instance.rule.category === "natalJudgment" && !["flag","rule","always"].includes(c.kind)) {
    const allowed = dynamicNodes(ctx,instance.rule);
    const candidates = c.kind === "day_stem" ? allowed.filter(n => n.id === "natal:day:stem") : c.kind === "month_branch" ? allowed.filter(n => n.id === "natal:month:branch")
      : ["stem_present","hidden_present","branch_present"].includes(c.kind) ? allowed.filter(n => n.role === {stem_present:"stem",hidden_present:"hidden",branch_present:"branch"}[c.kind] && n.id !== "natal:day:stem" && (desired === "FALSE" || n.char === c.char)) : [];
    const witness = desired === "FALSE" && ["stem_present","hidden_present","branch_present"].includes(c.kind) ? [] : candidates;
    return {facts:[supportFact(`condition:${c.kind}:${c.char || c.value || c.type || ""}`,witness.length ? c.kind === "month_branch" || c.kind === "day_stem" ? "月令" : "用字" : "完整扫描",witness.flatMap(n => [n.owner,n.id]))],effectKeys:[]};
  }
  if (desired === "FALSE") return c.kind === "flag" && instance.facts.flagCounterSupports?.[c.id] || empty();
  if (c.kind === "rule") {
    const related = instances.filter((i) => i.ruleId === c.id && i.sourceId === instance.sourceId && i.sourceVersion === instance.sourceVersion && i.hypothesisId === instance.hypothesisId
      && Object.entries(c.roles || { target: "target" }).every(([theirs, ours]) => i.roles[theirs]?.id && i.roles[theirs]?.id === instance.roles[ours]?.id)
      && results[`${i.evaluationId}:${c.slot || "effective"}`] === "TRUE").sort((a, b) => a.effectKey.localeCompare(b.effectKey));
    return { facts: [], effectKeys: related[0] ? [related[0].effectKey] : [] };
  }
  if (c.kind === "flag") {
    if (instance.facts.flagSupports?.[c.id]) return instance.facts.flagSupports[c.id];
    const ids = instance.facts.flagEvidence?.[c.id] || [];

    return empty();
  }
  const allowed = dynamicNodes(ctx, instance.rule);
  let nodes = [];
  if (c.kind === "month_branch") return { facts: [supportFact("月支配置", "月令", ["natal:day:stem", "natal:month:branch"])], effectKeys: [] };
  if (c.kind === "stem_present") nodes = allowed.filter((n) => n.role === "stem" && n.id !== "natal:day:stem" && n.char === c.char);
  if (c.kind === "hidden_present") nodes = allowed.filter((n) => n.role === "hidden" && n.char === c.char);
  if (c.kind === "branch_present") nodes = allowed.filter((n) => n.role === "branch" && n.char === c.char);
  const witness = nodes.sort((a, b) => NATAL_POSITIONS.indexOf(a.position) - NATAL_POSITIONS.indexOf(b.position) || a.id.localeCompare(b.id))[0];
  return witness ? { facts: [supportFact(`${c.kind}:${c.char}`, witness.role === "stem" ? "明干" : witness.role === "hidden" ? "藏干" : "地支配置", witness.owner ? [witness.owner, witness.id] : [witness.id])], effectKeys: [] } : empty();
}

function natalConditionResults(instance) {
  const values = {scanComplete:instance.facts.scanComplete};
  const read = c => {
    if (!c) return;
    if (c.kind && !["flag","rule"].includes(c.kind)) values[`condition:${c.kind}${c.char || c.value || c.type ? ":"+(c.char || c.value || c.type) : ""}`] = evaluateCondition(c,instance.facts);
    for (const child of c.all || c.any || []) read(child);
    if (c.not) read(c.not);
  };
  read(instance.when); for (const c of instance.rule.blocks || []) read(c); return values;
}

export function evaluateSourceRules(ctx, selectedRules = null) {
  const instances = buildSourceInstances(ctx, selectedRules), relationIds = new Set(ctx.relations.map(e => e.id));
  const graph = instances.flatMap((i) => [
    { id: `${i.evaluationId}:formation`, when: bindDependencies(i.when, i, instances), facts: i.facts },
    { id: `${i.evaluationId}:blocked`, when: bindDependencies({ any: i.rule.blocks || [] }, i, instances), facts: i.facts },
    { id: `${i.evaluationId}:effective`, when: { all: [{ kind: "rule", id: `${i.evaluationId}:formation` }, { not: { kind: "rule", id: `${i.evaluationId}:blocked` } }] }, facts: i.facts }
  ]);
  const results = evaluateRuleGraph(graph);
  return instances.map((i) => {
    const formation = results[`${i.evaluationId}:formation`], blocked = results[`${i.evaluationId}:blocked`];
    const status = formation === "FALSE" || (formation === "TRUE" && i.rule.explicitlyInapplicable) ? "NOT_APPLICABLE" : formation === "UNKNOWN" ? "UNRESOLVED" : blocked === "TRUE" ? "BLOCKED" : blocked === "UNKNOWN" && i.rule.kind !== "base" ? "UNRESOLVED" : "EFFECTIVE";
    const conditions = graph.find((g) => g.id === `${i.evaluationId}:formation`).when;
    let missing = unique([...unknownConditions(conditions, i.facts, results), ...(blocked === "UNKNOWN" ? unknownConditions(graph.find((g) => g.id === `${i.evaluationId}:blocked`).when, i.facts, results) : [])]);
    const natal = i.rule.category === "natalJudgment";
    const premiseSupport = natal && status === "UNRESOLVED" ? {facts:[],effectKeys:[]} : conditionSupport(natal ? i.when : status === "BLOCKED" ? {any:i.rule.blocks || []} : i.when,i,instances,results,ctx,natal && formation === "FALSE" ? "FALSE" : "TRUE");
    const counterSupport = status === "EFFECTIVE" || natal && status === "BLOCKED" ? conditionSupport({any:i.rule.blocks || []},i,instances,results,ctx,status === "BLOCKED" ? "TRUE" : "FALSE") : {facts:[],effectKeys:[]};
    const observations = natal && status !== "UNRESOLVED" ? (i.rule.judgment?.factReads || []).flatMap(id => (i.facts.flagSupports["NJ:"+id] || i.facts.flagCounterSupports?.["NJ:"+id])?.facts.map(f => ({...f,kind:"观察："+f.kind})) || []) : [];
    const support = { facts: [...premiseSupport.facts,...counterSupport.facts,...observations], effectKeys: unique([...premiseSupport.effectKeys,...counterSupport.effectKeys]) };
    scopedSupport(support, relationIds, i.facts.scopedRelations);
    return { effectKey: i.effectKey, evaluationId: i.evaluationId, ruleId: i.ruleId, ruleIds: natal ? unique([i.ruleId,i.rule.reuseWhen,...support.effectKeys.map(key => instances.find(v => v.effectKey === key)?.ruleId)]) : unique([i.ruleId, ...dependencyIds(i.rule.when)]), sourceId: i.sourceId, sourceVersion: i.sourceVersion,
      branchId: i.branchId, hypothesisId: i.hypothesisId, ruleSet: i.rule.ruleSet || i.rule.parentId || i.ruleId, sourceKind: i.rule.sourceKind,
      kind: i.rule.kind, candidateStatus: !natal && i.rule.candidateWhen?.kind === "always" && formation === "FALSE" ? "EXCLUDED" : i.candidate === "TRUE" ? "CANDIDATE" : i.candidate === "FALSE" ? "EXCLUDED" : "UNRESOLVED", formation, applicability: natal ? i.candidate : "TRUE", status, degree: i.rule.degree || null, target: i.target,
      operands: i.operands, roles: { ...Object.fromEntries(Object.entries(i.roles).map(([k, n]) => [k, n?.id || null])) }, evidence: unique([i.edge?.id, ...i.operands, ...(i.facts.pathEvidence || []), ...support.facts.flatMap((p) => [...p.nodeIds,...p.edgeIds])]), support,
      counterConditions: { value: blocked, conditions: i.rule.blocks }, missing, conditionResults: Object.assign(natal ? natalConditionResults(i) : {},Object.fromEntries(unique([...conditionFlagIds(i.when), ...(i.rule.blocks || []).flatMap(conditionFlagIds), ...conditionFlagIds(i.rule.candidateWhen),...(natal ? (i.rule.judgment?.factReads || []).map(id => "NJ:"+id) : [])]).map((id) => [id, truth(i.facts.flags[id])]))),
      completeness: missing.length ? "RULE_INCOMPLETE" : "EFFECT_READY", category: i.rule.category || i.rule.procedure || "sourceFacts",
      patternPhase: i.rule.patternPhase || null,
      ...(i.facts.stage ? { stage: i.facts.stage, timeRange: i.facts.stage.timeRange } : {}),
      localReference: i.rule.localReference };
  });
}

export function basicRuleIds(edge, graph) {
  if (edge.type === "五行") {
    const ids = edge.kind === "generate" ? ["F01","F02"] : edge.kind === "control" ? ["F03","F04"] : ["F05"];
    const a = graph.nodes.find(n => n.id === edge.from), b = graph.nodes.find(n => n.id === edge.to);
    if (a.role === "stem" && b.role === "stem" && edge.kind !== "same") ids.push(edge.kind === "generate" ? "G13" : "G12");
    return ids;
  }
  if (edge.type === "天干五合") return [`G0${STEM_COMBINES.findIndex(p => p.includes(edge.fromChar) && p.includes(edge.toChar)) + 1}`];
  const byId = new Map(graph.nodes.map(n => [n.id,n])), chars = [byId.get(edge.from)?.char,byId.get(edge.to)?.char];
  const pairId = (list,offset) => {const index = list.findIndex(pair => chars.every(c => pair.includes(c))); return index < 0 ? null : `D${String(index + offset).padStart(2,"0")}`;};
  if (edge.type === "六合") return [pairId(["子丑","寅亥","卯戌","辰酉","巳申","午未"],1)];
  if (edge.type === "六冲") return [pairId(["子午","丑未","寅申","卯酉","辰戌","巳亥"],7)];
  if (edge.type === "六害") return [pairId(["子未","丑午","寅巳","卯辰","申亥","酉戌"],22)];
  if (edge.type === "六破") return [pairId(["子酉","丑辰","寅亥","卯午","巳申","未戌"],28)];
  if (edge.type === "三合") return [{水:"D14",木:"D15",火:"D16",金:"D17"}[edge.element]];
  if (edge.type === "三会") return [{木:"D18",火:"D19",金:"D20",水:"D21"}[edge.element]];
  if (["相刑","三刑"].includes(edge.type)) return [chars.every(c => "寅巳申".includes(c)) ? "D34" : chars.every(c => "丑未戌".includes(c)) ? "D35" : "D36"];
  if (edge.type === "自刑") return ["D37"];
  return [];
}

export function buildDefaultEffects(graph, scopeId = "natal") {
  const effects = [];
  const seen = new Set();
  const push = (key, ruleIds, target, evidence, extra = {}) => effects.push({ effectKey: `PROJECT_DEFAULT|v1.14|${unique(ruleIds).join("+")}|default|${key}|${target}`, evaluationId: `${scopeId}|${key}`, sourceId: "PROJECT_DEFAULT", sourceVersion: "v1.14", ruleSet: "PROJECT_DEFAULT", hypothesisId: "default", branchId: "PROJECT_DEFAULT|v1.14|基础|default", kind: "base", category: "structure", formation: "TRUE", status: "EFFECTIVE", applicability: "TRUE", completeness: "STRUCTURE_READY", ruleIds: unique(ruleIds), ruleId: ruleIds[0], target, evidence, operands: unique(evidence.flatMap((id) => { const edge = graph.edges.find((e) => e.id === id); return edge ? [edge.from, edge.to, ...(edge.participants || []), ...(edge.hiddenIds || [])] : graph.nodes.some((n) => n.id === id) ? [id] : []; })), missing: [], structureOnly: true, ...extra });
  for (const edge of graph.edges) {
    const key = edge.group || edge.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const evidence = graph.edges.filter((e) => (e.group || e.id) === key).map((e) => e.id);
    push(key, basicRuleIds(edge, graph), edge.id, evidence, { relation: edge.type });
  }
  for (const node of graph.nodes.filter((n) => n.role !== "branch" && n.tenGod && n.id !== "natal:day:stem")) push(`十神:${node.id}`, [`T${String(GODS.indexOf(node.tenGod) + 1).padStart(2, "0")}`, ...(node.role === "hidden" ? ["C01", "C05"] : [])], node.id, [node.id], { relation: "十神角色" });
  return effects;
}

function buildRegulatingEntry(ctx) {
  const rule = REGULATING_ENTRIES.find((r) => r.dayStem === ctx.dayMaster && r.monthBranch === ctx.natalPillars[1].branch);
  if (!rule) return null;
  const nodes = ctx.nodes.filter((n) => n.id !== "natal:day:stem" && n.role !== "branch");
  return { ...rule, presentResources: unique([...rule.resources].filter((c) => nodes.some((n) => n.char === c))), missingResources: unique([...rule.resources].filter((c) => !nodes.some((n) => n.char === c))),
    exposedResources: nodes.filter((n) => n.role === "stem" && rule.resources.includes(n.char)).map((n) => n.id), hiddenResources: nodes.filter((n) => n.role === "hidden" && rule.resources.includes(n.char)).map((n) => n.id), entryStatus: "入口已查得" };
}

export function classifyBranches(ctx) {
  const byBranch = new Map();
  for (const effect of ctx.effects.filter(e => e.kind !== "base")) {
    if (!byBranch.has(effect.branchId)) byBranch.set(effect.branchId,{id:effect.branchId,sourceId:effect.sourceId,sourceVersion:effect.sourceVersion,ruleSet:effect.ruleSet,hypothesisId:effect.hypothesisId,effects:[],status:"UNRESOLVED",patternName:"",structures:[]});
    byBranch.get(effect.branchId).effects.push(effect);
  }
  for (const branch of byBranch.values()) {
    const natal = branch.effects.some(e => e.category === "natalJudgment");
    const patternEffects = branch.effects.filter(e => natal ? e.category === "natalJudgment" && e.patternPhase : e.category === "patternFacts");
    branch.targetResults = unique(patternEffects.map(e => e.target)).map(target => {
      const effects = patternEffects.filter(e => e.target === target);
      const formed = effects.some(e => e.status === "EFFECTIVE" && e.patternPhase === "FORMED");
      const damaged = effects.some(e => e.status === "EFFECTIVE" && e.patternPhase === "DAMAGED");
      const rescued = effects.some(e => e.status === "EFFECTIVE" && e.patternPhase === "RESCUED");
      const unknownDamage = effects.some(e => e.status === "UNRESOLVED" && e.patternPhase === "DAMAGED");
      return {target,patternResult:damaged ? rescued ? "MIXED" : "DAMAGED" : formed && !unknownDamage ? "FORMED"
          : natal && effects.some(e => e.patternPhase === "FORMED") && effects.every(e => e.applicability === "TRUE" && e.status !== "UNRESOLVED")
            && effects.filter(e => e.patternPhase === "FORMED").every(e => e.formation === "FALSE" || e.status === "BLOCKED") ? "NOT_FORMED" : "UNRESOLVED",
        ruleIds:unique(effects.flatMap(e => e.ruleIds)),effectKeys:effects.map(e => e.effectKey),missing:unique(effects.flatMap(e => e.missing))};
    });
    const states = unique(branch.targetResults.map(t => t.patternResult));
    branch.patternResult = states.length === 1 ? states[0] : states.includes("UNRESOLVED") ? "UNRESOLVED" : states.length ? "MIXED" : "UNRESOLVED";
    const actual = branch.effects.filter(e => e.formation !== "FALSE");
    branch.status = actual.some(e => e.status === "EFFECTIVE") ? "ACTIVE" : actual.length ? "UNRESOLVED" : "REJECTED";
    branch.missing = unique(branch.effects.flatMap(e => e.missing));
    branch.ruleIds = unique(branch.effects.flatMap(e => e.ruleIds));
    const native = branch.effects.filter(e => NATIVE_PATTERN_NAMES[e.ruleId] && e.status === "EFFECTIVE" && e.formation === "TRUE");
    if (native.length) {
      branch.status = "ACTIVE"; branch.patternResult = "FORMED";
      branch.patternName = unique(native.map(e => `${NATIVE_PATTERN_NAMES[e.ruleId]}格（滴天髓录本）`)).join("／");
    }
  }
  return [...byBranch.values()];
}

export function targetPatternResult(ctx, effect) {
  const branch = ctx.branches.find(b => b.id === effect.branchId && b.sourceId === effect.sourceId && b.sourceVersion === effect.sourceVersion && b.ruleSet === effect.ruleSet && b.hypothesisId === effect.hypothesisId);
  if (!branch) return null;
  if (branch.targetResults?.length) return branch.targetResults.find(r => r.target === effect.target)?.patternResult || null;
  const own = branch.effects.find(e => e.effectKey === effect.effectKey && e.ruleId === effect.ruleId && e.target === effect.target);
  return own && NATIVE_PATTERN_NAMES[own.ruleId] && own.status === "EFFECTIVE" && own.formation === "TRUE" ? "FORMED" : null;
}

export function diffAnalysisContexts(previous, current) {
  const representation = row => {
    if (activeDiffKeys?.has(row)) return activeDiffKeys.get(row);
    const key = JSON.stringify(stable(row)); activeDiffKeys?.set(row, key); return key;
  };
  const compare = (before = [], after = [], key = (r) => r.id) => {
    const bm = new Map(before.map((r) => [key(r), r])), am = new Map(after.map((r) => [key(r), r]));
    return { added: [...am.keys()].filter((k) => !bm.has(k)), removed: [...bm.keys()].filter((k) => !am.has(k)), changed: [...am.keys()].filter((k) => bm.has(k) && representation(bm.get(k)) !== representation(am.get(k))) };
  };
  const n = compare(previous?.nodes, current.nodes), r = compare(previous?.relations, current.relations), e = compare(current.scopeId !== "natal" ? previous?.effects?.filter(e => e.category !== "natalJudgment") : previous?.effects, current.scopeId !== "natal" ? current.effects.filter(e => e.category !== "natalJudgment") : current.effects, (v) => v.effectKey);
  return { addedNodes: n.added, removedNodes: n.removed, changedNodes: n.changed, addedRelations: r.added, removedRelations: r.removed, changedRelations: r.changed,
    addedEffects: e.added, removedEffects: e.removed, changedEffects: e.changed };
}

function buildContext({graph,natalPillars,dayMaster,gender,birth,scopeId = "natal",timeRange = {id:"natal",granularity:"natal",validFrom:null,validTo:null}}) {
  const ctx = {scopeId,timeRange,nodes:graph.nodes,relations:graph.edges,natalPillars,dayMaster,gender,birth,
    effects:[],branches:[]};
  ctx.regulatingEntry = buildRegulatingEntry(ctx);
  ctx.effects.push(...evaluateSourceRules(ctx));
  ctx.branches = classifyBranches(ctx);
  ctx.effects.push(...buildDefaultEffects(graph,scopeId));
  return ctx;
}

export function buildNatalContext({ natalPillars, dayMaster, gender, birth } = {}) {
  if (!Array.isArray(natalPillars) || natalPillars.length !== 4 || !STEMS.includes(dayMaster)) throw new Error("原局须有固定年、月、日、时四柱和日主");
  if (natalPillars[2].stem !== dayMaster) throw new Error("日主与日柱天干不一致");
  const graph = scanRelations(natalEntries(natalPillars));
  return buildContext({ graph, natalPillars, dayMaster, gender: ["male", "female"].includes(gender) ? gender : undefined, birth });
}

const effectiveJudgment = e => e.status === "EFFECTIVE" && e.formation === "TRUE" && e.counterConditions?.value === "FALSE" && e.applicability === "TRUE";
const positiveUseful = row => ["相神","喜用","辅助"].includes(row.role) && row.status === "EFFECTIVE";
const negativeUseful = row => ["忌神","风险"].includes(row.role) && row.status === "EFFECTIVE";
function usefulChars(row, dayMaster) {
  return row.objectType === "天干" ? [row.object] : row.objectType === "五行" ? STEMS.filter(c => STEM_ELEMENTS[c] === row.object)
    : STEMS.filter(c => (GOD_GROUPS[row.object] || [row.object]).includes(getTenGod(dayMaster,c)));
}
function compatibleUseful(a,b) {
  return ["perspective","sourceId","sourceVersion","ruleSet","hypothesisId","target"].every(k => a[k] === b[k]) && (!a.choiceKey || !b.choiceKey || a.choiceKey === b.choiceKey);
}
function usefulOpponents(row, rows, dayMaster, char = null) {
  const chars = char ? [char] : usefulChars(row,dayMaster);
  return rows.filter(other => other !== row && other.target === row.target && (positiveUseful(row) && negativeUseful(other) || negativeUseful(row) && positiveUseful(other))
    && !(row.perspective === "格局" && other.perspective === "格局" && row.sourceId === other.sourceId && row.sourceVersion === other.sourceVersion && row.ruleSet === other.ruleSet && row.hypothesisId !== other.hypothesisId)
    && chars.some(c => usefulChars(other,dayMaster).includes(c)));
}
function buildNatalJudgments(ctx) {
  const patterns = [], useful = [], notes = [], effects = ctx.effects.filter(e => e.kind !== "base");
  const metadata = e => localRule(e.ruleId)?.judgment;
  for (const branch of ctx.branches) {
    const branchEffects = effects.filter(e => e.branchId === branch.id && e.sourceId === branch.sourceId && e.sourceVersion === branch.sourceVersion && e.ruleSet === branch.ruleSet && e.hypothesisId === branch.hypothesisId);
    const native = branchEffects.filter(e => NATIVE_PATTERN_NAMES[e.ruleId] && effectiveJudgment(e) && e.target === "natal:day:stem" && targetPatternResult(ctx,e) === "FORMED");
    if (native.length) patterns.push({kind:"化格",name:branch.patternName,sourceId:branch.sourceId,sourceVersion:branch.sourceVersion,ruleSet:branch.ruleSet,hypothesisId:branch.hypothesisId,
      target:native[0].target,selectionStatus:null,patternResult:"FORMED",ruleIds:unique(native.flatMap(e => e.ruleIds)),effectKeys:native.map(e => e.effectKey),missing:[],conflicts:[]});
    const rows = branchEffects.filter(e => e.category === "natalJudgment" && e.target === "natal:day:stem" && e.roles.target === e.target && metadata(e)?.kind && (e.patternPhase || localRule(e.ruleId).conclusionLevel === "selection"));
    if (!rows.length) continue;
    for (const target of unique(rows.map(e => e.target))) {
      const own = rows.filter(e => e.target === target), selection = own.filter(e => localRule(e.ruleId).conclusionLevel === "selection"), forms = own.filter(e => e.patternPhase === "FORMED");
      const selected = selection.filter(effectiveJudgment), formed = forms.filter(effectiveJudgment), meta = metadata(formed[0] || selected[0] || forms[0] || own[0]);
      let result = targetPatternResult(ctx,own[0]) || "UNRESOLVED", name = meta.name;
      if (meta.kind === "普通取格") name = unique(selected.map(e => metadata(e).selectedGod ? metadata(e).selectedGod+"格" : metadata(e).name)).join("／") || name;
      if (meta.truthByRoots && formed.length) {
        const e = formed[0]; if (e.conditionResults["NJ:真从门槛"] === "TRUE") name = "真从·"+name;
        else if (e.conditionResults["NJ:假从门槛"] === "TRUE") name = "假从·"+name;
      }
      const probe = own.find(e => metadata(e)?.legacyFormation), legacy = probe && effects.find(e => e.ruleId === metadata(probe).legacyFormation && e.target === "natal:day:stem" && effectiveJudgment(e) && targetPatternResult(ctx,e) === "FORMED");
      if (legacy && !formed.length && !own.some(e => e.patternPhase === "DAMAGED" && effectiveJudgment(e))) continue;
      patterns.push({kind:meta.kind,name,sourceId:branch.sourceId,sourceVersion:branch.sourceVersion,ruleSet:branch.ruleSet,hypothesisId:branch.hypothesisId,target,
        selectionStatus:selection.length ? selected.length ? "TRUE" : selection.every(e => e.applicability === "TRUE" && ["NOT_APPLICABLE","BLOCKED"].includes(e.status)) ? "FALSE" : "UNKNOWN" : null,
        patternResult:result,ruleIds:unique(own.flatMap(e => e.ruleIds)),effectKeys:own.map(e => e.effectKey),missing:unique(own.flatMap(e => e.missing)),conflicts:[]});
    }
  }
  const pairOf = p => p.ruleIds.map(id => localRule(id)?.judgment?.pair || (NATIVE_PATTERN_NAMES[id] ? NATIVE_PATTERN_NAMES[id].slice(0,2) : null)).find(Boolean);
  const truthOf = p => p.ruleIds.map(id => {const e = effects.find(e => e.ruleId === id && p.effectKeys.includes(e.effectKey) && effectiveJudgment(e));return e && (NATIVE_PATTERN_NAMES[id] ? "真化" : localRule(id)?.judgment?.transformType);}).find(Boolean);
  for (const p of patterns.filter(p => p.kind === "化格")) {
    const others = patterns.filter(q => q !== p && q.kind === "化格" && pairOf(p) && pairOf(q) === pairOf(p) && q.target === p.target
      && (p.patternResult === "FORMED" && q.patternResult === "FORMED" && truthOf(p) !== truthOf(q) || p.patternResult === "FORMED" && q.patternResult === "DAMAGED" || p.patternResult === "DAMAGED" && q.patternResult === "FORMED"));
    p.conflicts = unique(others.flatMap(q => q.ruleIds));
  }
  const overridden = new Set(effects.filter(e => e.category === "natalJudgment" && ["EFFECTIVE","UNRESOLVED"].includes(e.status)).flatMap(e => metadata(e)?.overrides || []));
  const append = (e,objects,perspective,extraEffects = []) => {
    if (e.target !== "natal:day:stem") return;
    for (const object of objects) {
      const ruleIds = unique([e,...extraEffects].flatMap(e => e.ruleIds)), effectKeys = unique([e,...extraEffects].map(e => e.effectKey));
      const row = {perspective,sourceId:e.sourceId,sourceVersion:e.sourceVersion,ruleSet:e.ruleSet,hypothesisId:e.hypothesisId,target:e.target,
        objectType:object.objectType,object:object.object,role:object.role,priority:object.priority ?? null,choiceKey:object.choiceKey || null,status:e.status,ruleIds,effectKeys,
        presentNodeIds:[],missing:e.missing.slice(),conflicts:unique(patterns.filter(p => p.effectKeys.some(k => effectKeys.includes(k))).flatMap(p => p.conflicts))};
      row.presentNodeIds = ctx.nodes.filter(n => n.layer === "natal" && n.role !== "branch" && n.id !== "natal:day:stem" && usefulChars(row,ctx.dayMaster).includes(n.char)).map(n => n.id);
      useful.push(row);
    }
  };
  const facts = factSet(ctx,true);
  for (const e of effects) {
    const r = localRule(e.ruleId); if (!r || !["EFFECTIVE","UNRESOLVED"].includes(e.status) || overridden.has(e.ruleId)) continue;
    if (e.category === "natalJudgment") {
      const meta = r.judgment; append(e,meta.objects,meta.perspective);
      if (meta.transformUse && effectiveJudgment(e)) {
        const same = effects.filter(v => v.branchId === e.branchId && v.target === e.target && v.patternPhase === "FORMED" && effectiveJudgment(v));
        const native = meta.legacyFormation && effects.find(v => v.ruleId === meta.legacyFormation && v.target === "natal:day:stem" && effectiveJudgment(v) && targetPatternResult(ctx,v) === "FORMED");
        const qualified = [...same,...(native ? [native] : [])];
        if (qualified.length) for (const [phase,objects] of Object.entries(meta.transformUse)) {
          const flag = phase === "阴寒" ? "NJ:化土阴寒" : `NJ:化神${phase}:${meta.transformElement}`;
          if (e.conditionResults[flag] === "TRUE") append(e,objects,"从化",qualified);
        }
      }
    } else if (r.sourceId === "穷通宝鉴" && effectiveJudgment(e)) {
      const candidates = (r.bridge?.readings || []).filter(reading => evaluateCondition(reading.when,{...facts,flags:e.conditionResults}) === "TRUE");
      // 这三条的两透分支优先已在E2逐项冻结；其余命中分支互斥。
      const prioritized = ["H02-QT-甲-丑-R01","H02-QT-戊-子-R01","H02-QT-辛-亥-R01"].includes(r.id) && candidates.includes(r.bridge.readings[0]);
      if (!prioritized && candidates.length > 1) throw new Error(`细则分支互斥条件失效：${r.id}`);
      const reading = prioritized ? r.bridge.readings[0] : candidates[0], stems = reading?.usefulStems || r.bridge?.usefulStems || [];
      const isRisk = ["H02-QT-甲-酉-R01","H02-QT-丙-午-R01","H02-QT-戊-寅-R02","H02-QT-戊-卯-R01","H02-QT-己-酉-R01"].includes(r.id);
      notes.push({text:reading?.text || r.bridge?.plainPositive || r.result,role:isRisk ? "风险" : stems.length ? "取用条件" : "说明",ruleIds:e.ruleIds,effectKeys:[e.effectKey]});
      append(e,stems.map(object => ({object,objectType:"天干",role:"喜用",priority:null})),"调候");
    }
  }
  for (const row of useful) row.conflicts = unique([...row.conflicts,...usefulOpponents(row,useful,ctx.dayMaster).flatMap(r => r.ruleIds)]);
  return {patterns,useful,notes};
}

function projectPattern(ctx, judgments) {
  const formed = judgments.patterns.filter(p => p.patternResult === "FORMED" && !p.conflicts.length && (p.kind !== "普通取格" || p.selectionStatus === "TRUE"));
  const names = unique(formed.map(p => p.name));
  return {name:names.join("／") || "尚无已核成格结果",basis:"按原有来源、目标及当次成立状态分别核对。",specialPatterns:unique(formed.filter(p => p.kind !== "普通取格").map(p => p.name)),
    mainSupport:{kind:names.length ? "RULE_CONFIRMED" : "UNRESOLVED",ruleIds:unique(formed.flatMap(p => p.ruleIds)),nodeIds:unique(formed.flatMap(p => p.effectKeys).flatMap(key => ctx.effects.find(e => e.effectKey === key && effectiveJudgment(e))?.support.facts.flatMap(f => f.nodeIds) || []))}};
}

function timePeriod(transit, key) {
  const pillar = transit[key];
  if (key === "luck") return { id: `luck:${instantOf(pillar.startDate)}:${instantOf(pillar.endDate)}`, granularity: key, validFrom: instantOf(pillar.startDate), validTo: instantOf(pillar.endDate) };
  const date = transit.referenceDate;
  if (!date) return { id: `${key}:${pillar.stem}${pillar.branch}:时间范围未提供`, granularity: key, validFrom: null, validTo: null };
  const t = instantOf(date), y = date.getFullYear();
  let start, end;
  if (key === "year") {
    const year = t < instantOf(solarTermDate(y, 2)) ? y - 1 : y;
    start = instantOf(solarTermDate(year, 2)); end = instantOf(solarTermDate(year + 1, 2));
  } else if (key === "month") {
    const terms = [];
    for (const year of [y - 1, y, y + 1]) for (const term of MONTH_JIE) terms.push(instantOf(solarTermDate(year, term.term)));
    terms.sort((a, b) => a - b); start = terms.filter((v) => v <= t).pop(); end = terms.find((v) => v > t);
  } else {
    const offset = date.offsetMinutes ?? date.standardOffset ?? 480;
    const h = date.getHours();
    const startHour = key === "day" ? 0 : h === 0 ? 0 : h % 2 === 0 ? h - 1 : h;
    const width = key === "day" ? 24 : startHour === 0 || startHour === 23 ? 1 : 2;
    start = wallDate(y, date.getMonth() + 1, date.getDate(), startHour).getTime() - offset * 60000;
    end = start + width * 3600000;
  }
  return { id: `${key}:${start}:${end}`, granularity: key, validFrom: start, validTo: end };
}

function branchProjection(ctx) {
  return {pattern:ctx.branches.filter(b => b.effects.some(e => localRule(e.ruleId)?.conclusionLevel === "pattern")),
    useful:ctx.branches.filter(b => b.patternName && b.patternResult === "FORMED").map(b => ({id:b.id,sourceId:b.sourceId,sourceVersion:b.sourceVersion,status:b.status,target:b.patternName,missing:b.missing,ruleIds:b.ruleIds})),
    regulating:ctx.branches.filter(b => b.sourceId === "穷通宝鉴").map(b => ({...b,entryStatus:ctx.regulatingEntry ? "入口已查得" : "未取得",
      resourceStatus:ctx.regulatingEntry?.presentResources.length ? "资源已出现" : "资源未出现",effectStatus:b.effects.some(e => e.status === "EFFECTIVE") ? "已核对应条件" : b.effects.length && b.effects.every(e => e.status === "NOT_APPLICABLE") ? "所选条件不成立" : "未决"}))};
}

function reportNodeText(node, ctx) {
  if (!node) return "该条指定对象";
  const position = node.layer === "natal" ? NATAL_LABELS[NATAL_POSITIONS.indexOf(node.position)]?.replace("柱", "") : node.label;
  if (node.role === "hidden") {
    const owner = ctx.nodes.find((n) => n.id === node.owner);
    return `${position}支${owner?.char || ""}中${node.char}`;
  }
  return node.role === "stem" ? `${position}干${node.char}` : node.role === "branch" ? `${position}支${node.char}` : `${node.label}${node.char}`;
}

function relationsFromFacts(facts, ctx) {
  const rows = [], byId = new Map(ctx.nodes.map((n) => [n.id, n])), edges = lookupIndex(relationEvidence(ctx), "id");
  const conditionOrder = new Map();
  for (const fact of facts) if (!conditionOrder.has(fact.conditionId)) conditionOrder.set(fact.conditionId, conditionOrder.size);
  const position = (id) => nodePositionKey(byId.get(id)) || id;
  facts = [...facts].sort((a, b) => conditionOrder.get(a.conditionId) - conditionOrder.get(b.conditionId) || compareKey(a.nodeIds.map(position).join("|"),b.nodeIds.map(position).join("|")) || compareKey(a.edgeIds.join("|"),b.edgeIds.join("|")));
  const label = (n) => `${reportNodeText(n, ctx)}${n.tenGod ? `（${n.tenGod}）` : ""}`;
  const add = (fact, text, edge = null, nodes = fact.nodeIds) => {
    if (!nodes.length || nodes.some((id) => !byId.has(id))) return;
    const directed = edge ? edge.directed !== false : false;
    const key = JSON.stringify([ctx.scopeId, edge?.type || fact.kind, directed ? nodes : [...nodes].sort(), edge?.group || ""]);
    rows.push({ key, kind: edge?.type || fact.kind, nodeIds: [...nodes], edgeIds: edge ? [edge.id] : [], text });
  };
  for (const fact of facts) {
    if (!fact.nodeIds.length || fact.nodeIds.some((id) => !byId.has(id))) continue;
    const nodes = fact.nodeIds.map((id) => byId.get(id));
    for (const id of fact.edgeIds) {
      const edge = edges.get(id);
      if (!edge) continue;
      const from = byId.get(edge.from), to = byId.get(edge.to);
      if (!from || !to) continue;
      if (edge.type === "五行") add(fact, edge.kind === "same" ? `${label(from)}与${label(to)}同类` : `${label(from)}${edge.kind === "generate" ? "生" : "克"}${label(to)}`, edge, [edge.from, edge.to]);
      else {
        const ids = unique(edge.participants || [edge.from, edge.to]);
        add(fact, `${ids.map((key) => byId.get(key)).filter(Boolean).map((n) => reportNodeText(n, ctx)).join("、")}${["三合", "三会"].includes(edge.type) ? `${edge.type}配对` : edge.type}`, edge, ids);
      }
    }
    if (fact.edgeIds.length) continue;
    if (fact.kind === "月令") {
      const day = byId.get("natal:day:stem"), month = nodes.find((n) => n.id === "natal:month:branch");
      if (day && month) add(fact, `日干${day.char}${day.element}临${month.char}月`, null, [day.id, month.id]);
      const hidden = nodes.find((n) => n.role === "hidden");
      if (hidden) add({ ...fact, kind: "藏干" }, `${reportNodeText(byId.get(hidden.owner), ctx)}藏${hidden.char}${hidden.tenGod ? `（${hidden.tenGod}）` : ""}`, null, [hidden.owner, hidden.id]);
    } else if (fact.kind === "明干") {
      const n = nodes.find((v) => v.role === "stem");
      if (n) add(fact, `${n.char}${n.element}明见于${n.layer === "natal" ? NATAL_LABELS[NATAL_POSITIONS.indexOf(n.position)].replace("柱", "干") : n.label}`, null, [n.id]);
    } else if (fact.kind === "藏干") {
      const n = nodes.find((v) => v.role === "hidden");
      if (n) add(fact, `${reportNodeText(byId.get(n.owner), ctx)}藏${n.char}${n.tenGod ? `（${n.tenGod}）` : ""}`, null, [n.owner, n.id]);
    } else if (fact.kind === "藏透") {
      for (const h of nodes.filter((n) => n.role === "hidden")) for (const stem of nodes.filter((n) => n.role === "stem" && n.char === h.char)) {
        add(fact, `${reportNodeText(byId.get(h.owner), ctx)}藏${h.char}；${h.char}透于${reportNodeText(stem, ctx).slice(0, -1)}`, null, [h.owner, h.id, stem.id]);
      }
    } else if (["地支配置","位置先后"].includes(fact.kind) && nodes.length) add(fact, nodes.map((n) => reportNodeText(n, ctx)).join("、"));
  }
  const merged = new Map();
  for (const row of rows) {
    const before = merged.get(row.key);
    merged.set(row.key, before ? {...row,nodeIds:unique([...before.nodeIds,...row.nodeIds]),edgeIds:unique([...before.edgeIds,...row.edgeIds])} : row);
  }
  return [...merged.values()];
}

function conclusionRecord(ctx,text,{status = "参考判断",effects = [],basisEffects = [],facts = [],ruleIds = [],primaryEvidence = {}} = {}) {
  const sourceFacts = [...facts,...effects.flatMap(e => e.support?.facts || [])];
  const role = usesPeriod(ctx) ? periodRoleFor(ctx.timeRange.granularity,periodParticipantsFor(ctx,primaryEvidence)) : null;
  return {id:JSON.stringify([ctx.scopeId,[...effects,...basisEffects].map(e => e.effectKey),ruleIds,text]),text,status,ruleIds:unique([...ruleIds,...effects.flatMap(e => e.ruleIds),...basisEffects.flatMap(e => e.ruleIds)]),
    effectKeys:unique([...effects,...basisEffects].map(e => e.effectKey)),timeRange:ctx.timeRange,relations:relationsFromFacts(sourceFacts,ctx),...(role ? {periodRole:role} : {})};
}

function resourceText(entry, prefix) {
  if (!entry) return `${prefix}调候入口未取得`;
  const present = entry.presentResources.length ? `${prefix}有${entry.presentResources.join("、")}` : `${prefix}未见所列用字`;
  const absent = entry.missingResources.length ? `还缺${entry.missingResources.join("、")}` : "所列用字均已出现";
  return `${prefix}${entry.dayStem}日${entry.monthBranch}月，所列用字为${entry.resources}；${present}，${absent}`;
}

function timingUsefulSupport(resources, ctx, judgments, natalContext) {
  const patternConflicts = new Set(judgments.patterns.flatMap(p => p.conflicts)), effects = new Map(natalContext.effects.map(e => [e.effectKey,e]));
  const dominant = ctx.nodes.filter(n => n.layer === "transit" && n.position === ctx.timeRange.granularity && ["stem","branch"].includes(n.role));
  let disputed = false;
  const references = [];
  const raw = dominant.map(node => {
    const char = node.role === "stem" ? node.char : HIDDEN_STEMS[node.char]?.[0], candidates = resources.get(char) || [];
    const negative = judgments.useful.filter(row => negativeUseful(row) && usefulChars(row,natalContext.dayMaster).includes(char));
    const opposedRows = [];
    const rows = candidates.filter(row => {
      const opposed = row.conflicts.some(id => patternConflicts.has(id)) || usefulOpponents(row,judgments.useful,natalContext.dayMaster,char).length > 0;
      if (opposed) {disputed = true; opposedRows.push(row);} return !opposed;
    });
    if (negative.length || opposedRows.length) references.push({nodeIds:[node.id,...ctx.nodes.filter(n => n.owner === node.id && n.hiddenIndex === 0).map(n => n.id)],
      effects:unique([...negative,...opposedRows].flatMap(row => row.effectKeys).map(key => effects.get(key))),rows:unique([...negative,...opposedRows])});
    const main = node.role === "stem" ? node : ctx.nodes.find(n => n.owner === node.id && n.role === "hidden" && n.hiddenIndex === 0);
    if (!main || main.char !== char) throw new Error("共用喜忌判断的地支本气节点缺失。");
    return {node,rows,actorId:node.id,matchNodeIds:unique([node.id,main.id]),matchedChar:char,opposedRows,negativeRows:negative};
  });
  const pairs = raw.length === 2 ? raw[0].rows.flatMap(a => raw[1].rows.filter(b => compatibleUseful(a,b)).map(b => [a,b])) : [];
  const matches = raw.flatMap((item,index) => {
    const rows = pairs.length ? unique(pairs.map(pair => pair[index])) : item.rows;
    return rows.length ? [{nodeIds:[item.node.id,...ctx.nodes.filter(n => n.owner === item.node.id && n.hiddenIndex === 0).map(n => n.id)],effects:unique(rows.flatMap(row => row.effectKeys).map(key => effects.get(key))),rows}] : [];
  });
  const level = !resources.size ? "UNDETERMINED" : pairs.length ? "DOUBLE" : matches.length === 1 ? "SINGLE" : matches.length > 1 ? "SEPARATE" : "NONE";
  const text = {UNDETERMINED:"喜用支持强弱保留未定",DOUBLE:"应期两字均对应同一口径和兼容条件的已核取用，喜用同向支持明显增强",
    SINGLE:"应期一字对应已核取用，具有单字喜用支持",SEPARATE:"应期两字分别有单字依据，来源或条件不同，分项参考",NONE:"尚未取得当期两字的明确喜用同向支持"}[level];
  return {matches,references,pairs,level,disputed,characters:raw.map(({actorId,matchNodeIds,matchedChar,rows,opposedRows,negativeRows}) =>
    ({actorId,matchNodeIds,matchedChar,positiveRows:rows,opposedRows,negativeRows})),
    text:text+(disputed ? "；存在取向分歧，未作无条件同向增强" : "")+(references.length ? "；当期忌向或分歧另作主要风险依据" : "")};
}

function timingUseRelations(timing, ctx, relations, natalContext) {
  const nodes = lookupIndex(ctx.nodes,"id"), edges = lookupIndex(relationEvidence(ctx),"id"), effects = lookupIndex(natalContext.effects,"effectKey");
  const node = id => {const value = nodes.get(id);if (!value) throw new Error("共用喜忌作用的实际参与对象缺失。");return value;};
  const edge = id => {const value = edges.get(id);if (!value) throw new Error("共用喜忌作用的实际作用证据缺失。");return value;};
  const result = [];
  for (const character of timing.characters) {
    const actor = node(character.actorId), own = new Set(character.matchNodeIds);
    character.matchNodeIds.forEach(node);
    const periodRole = periodRoleFor(ctx.timeRange.granularity,periodParticipantsFor(ctx,{nodeIds:character.matchNodeIds}));
    if (periodRole !== "CURRENT") throw new Error("共用喜忌作用缺少真实当期主体。");
    for (const [nature,rows] of [["USEFUL",[...character.positiveRows.map(r => ({...r,opposed:false})),...character.opposedRows.map(r => ({...r,opposed:true}))]],
      ["ADVERSE",character.negativeRows.map(r => ({...r,opposed:false}))]]) {
      if (!rows.length) continue;
      const basisRows = [...new Map(rows.map(r => [JSON.stringify(stable(r)),r])).entries()].sort(([a],[b]) => compareKey(a,b)).map(([,r]) => r);
      for (const row of basisRows) {
        row.presentNodeIds.forEach(node);
        for (const key of row.effectKeys) if (!effects.has(key)) throw new Error("共用喜忌作用的来源效果缺失。");
      }
      const actions = relations.filter(row => {
        const ids = unique(row.edgeIds.flatMap(id => relationNodeIds(edge(id))));
        return ids.some(id => own.has(id)) && ids.every(id => own.has(id) || node(id).layer === "natal");
      });
      const edgeIds = unique(actions.flatMap(r => r.edgeIds)), nodeIds = unique([...character.matchNodeIds,...actions.flatMap(r => r.nodeIds),...edgeIds.flatMap(id => relationNodeIds(edge(id)))]);
      nodeIds.forEach(node);
      const basisText = basisRows.map(r => {
        const present = r.presentNodeIds.map(node), visible = present.filter(n => n.role === "stem"), hidden = present.filter(n => n.role === "hidden");
        const found = visible.length ? `该取用对象原局明见于${unique(visible.map(n => reportNodeText(n,natalContext))).join("、")}`
          : hidden.length ? `该取用对象原局藏于${unique(hidden.map(n => reportNodeText(n,natalContext))).join("、")}` : "该取用对象原局未见，本期到位";
        return `${r.object}为${r.role}（${r.perspective}；《${r.sourceId}》；${found}${r.priority == null ? "" : `；原取用次序${r.priority}`}${r.choiceKey ? "；备选方向" : ""}${r.opposed ? "；该来源有分歧" : ""}）`;
      });
      const label = `${PRECISION_LABELS[ctx.timeRange.granularity]}${actor.role === "stem" ? `天干${actor.char}` : `地支${actor.char}（本气${character.matchedChar}）`}`;
      const text = `${label}的${nature === "USEFUL" ? "喜向" : "忌向"}应期作用：${unique(basisText).join("；")}。${basisRows.some(r => r.opposed) ? "部分来源有分歧，不作无条件喜用。" : ""}`
        + (actions.length ? `实际原局作用：${unique(actions.map(r => r.text)).join("；")}。` : "本期出现／到位，未关联实际原局作用边。");
      result.push({key:JSON.stringify([ctx.scopeId,actor.id,nature]),nature,actorId:actor.id,matchNodeIds:character.matchNodeIds.slice(),
        glyphChar:actor.char,matchedChar:character.matchedChar,basisRows,nodeIds,edgeIds,text,status:"参考判断",role:"主要关系",periodRole});
    }
  }
  return result.sort((a,b) => compareKey(a.key,b.key));
}

function judgmentRelationGroups(natalContext, adopted, relations, timingSupport, judgments) {
  if (!adopted.length) return [{ role: "一般关系", relations, effects: [], matches:relations.map(relation => ({relation,effects:[]})) }];
  const bindings = adopted.map(effect => {
    if (effect.category !== "natalJudgment") return {effect,nodes:new Set(periodParticipantsFor(natalContext,{effectKeys:[effect.effectKey]}).map(n => n.id))};
    const facts = (effect.support?.facts || []).filter(f => f.kind !== "完整扫描" && f.kind !== "节段" && !f.kind.startsWith("观察：") && !(f.kind === "月令" && !f.nodeIds.some(id => natalContext.nodes.find(n => n.id === id)?.role === "hidden")));
    const actionNodes = new Set(facts.flatMap(f => f.edgeIds).flatMap(id => {const e = relationEvidence(natalContext).find(e => e.id === id);return e ? relationNodeIds(e) : [];}));
    const objectNodes = judgments.useful.filter(r => r.status === "EFFECTIVE" && r.effectKeys.includes(effect.effectKey)).flatMap(r => r.presentNodeIds);
    return {effect,nodes:new Set(unique([...facts.flatMap(f => f.nodeIds).filter(id => id !== "natal:day:stem" || actionNodes.has(id)),...actionNodes,...objectNodes]))};
  });
  const matches = relations.map(relation => {
    const ids = relationNodeIds(relation), effects = [...bindings.filter(binding => ids.some(id => binding.nodes.has(id))).map(binding => binding.effect),
      ...[...timingSupport.matches,...timingSupport.references].filter(match => match.nodeIds.some(id => ids.includes(id))).flatMap(match => match.effects)];
    return {relation,effects};
  });
  const main = matches.filter(item => item.effects.length), supplementary = matches.filter(item => !item.effects.length), groups = [];
  if (main.length) groups.push({ role: "主要关系", relations: main.map(item => item.relation),
    effects: [...new Map(main.flatMap(item => item.effects).map(effect => [effect.effectKey,effect])).values()],matches:main });
  if (supplementary.length || !main.length) groups.push({ role: "补充关系", relations: supplementary.map(item => item.relation), effects: [],matches:supplementary });
  return groups;
}

const isJudgmentRelation = e => !(e.type === "五行" && (e.kind === "same" || e.internal));

function sharedRelationProjector(ctx) {
  const edges = new Map(relationEvidence(ctx).map(e => [e.id,e])), scopeByEdge = new Map();
  for (const effect of ctx.effects.filter(e => e.kind !== "base" && (ctx.scopeId !== "natal" || e.category !== "natalJudgment"))) {
    const refs = unique([effect.target,...(effect.operands || []),...(effect.evidence || []),...(effect.support?.facts || []).flatMap(f => f.edgeIds)]);
    for (const id of refs.filter(id => edges.has(id))) {
      const key = edges.get(id).group || id;
      if (!scopeByEdge.has(key)) scopeByEdge.set(key,new Map());
      scopeByEdge.get(key).set(effect.effectKey,effect);
    }
  }
  return (relations,role,status,matches) => relations.map(relation => {
    const own = matches.filter(item => relation.edgeIds.includes(item.relation.id)).flatMap(item => item.effects);
    const scope = relation.edgeIds.flatMap(id => [...(scopeByEdge.get(edges.get(id)?.group || id)?.values() || [])]);
    const baseRuleIds = unique(relation.edgeIds.flatMap(id => basicRuleIds(edges.get(id),{nodes:ctx.nodes})));
    return {...relation,role,status,baseRuleIds,
      periodRole:ctx.scopeId === "natal" ? "NATAL" : usesPeriod(ctx) ? periodRoleFor(ctx.timeRange.granularity,periodParticipantsFor(ctx,{edgeIds:relation.edgeIds})) : null,
      ruleIds:unique([...baseRuleIds,...own.flatMap(e => e.ruleIds)]),
      basisEffectKeys:unique(own.map(e => e.effectKey)),scopeEffectKeys:unique(scope.map(e => e.effectKey))};
  });
}

function positiveWhenFlags(condition, positive = true, result = new Set()) {
  if (!condition) return result;
  if (condition.kind === "flag" && positive) result.add(condition.id);
  for (const child of condition.all || condition.any || []) positiveWhenFlags(child,positive,result);
  if (condition.not) positiveWhenFlags(condition.not,!positive,result);
  return result;
}

// 只为既有清单附类，不重新求值、扩展关系或按依赖编号分摊利弊。
function classifyRelationBenefits(relations, useRelations, ctx, natalContext, natal) {
  const natalEffects = lookupIndex(natalContext.effects,"effectKey"), scopeEffects = lookupIndex(ctx.effects,"effectKey");
  const edges = new Map([...relationEvidence(natalContext),...relationEvidence(ctx)].map(e => [e.id,e]));
  const conflicts = new Set([...natal.patterns,...natal.useful].filter(r => r.conflicts.length).flatMap(r => r.effectKeys));
  const group = id => { const e = edges.get(id); if (!e) throw new Error("归类的实际作用证据缺失。"); return e.group || e.id; };
  const proofs = new Map();
  const proof = e => {
    if (proofs.has(e)) return proofs.get(e);
    if (!Object.hasOwn(RULE_BENEFIT,e.ruleId)) throw new Error("归类来源规则未登记。");
    const sign = RULE_BENEFIT[e.ruleId], flags = positiveWhenFlags(localRule(e.ruleId)?.when);
    const facts = !sign || ["BLOCKED","NOT_APPLICABLE"].includes(e.status) ? [] : (e.support?.facts || []).filter(f =>
      flags.has(f.conditionId) && e.conditionResults[f.conditionId] === "TRUE" && ["实际作用","实际五合"].includes(f.kind) && f.edgeIds.length)
      .map(f => ({...f,groups:unique(f.edgeIds.map(group))})).filter(f => f.groups.length === 1);
    const result = {sign,facts,uncertain:!effectiveJudgment(e) || conflicts.has(e.effectKey)};
    proofs.set(e,result); return result;
  };
  relations = relations.map(row => {
    const groups = unique(row.edgeIds.map(group)), candidates = new Map(), signs = new Set(), evidence = [];
    for (const [keys,index] of [[row.basisEffectKeys,natalEffects],[row.scopeEffectKeys,scopeEffects]]) for (const key of keys) {
      const e = index.get(key); if (!e) throw new Error("归类的来源效果缺失。");
      if (!candidates.has(key)) candidates.set(key,e);
    }
    let uncertain = false;
    if (groups.length === 1) for (const e of candidates.values()) {
      const p = proof(e), matched = p.facts.filter(f => f.groups[0] === groups[0]);
      if (!matched.length) continue;
      uncertain ||= p.uncertain;
      if (!p.uncertain) signs.add(p.sign);
      evidence.push(...matched.map(f => ({effectKey:e.effectKey,ruleId:e.ruleId,conditionId:f.conditionId,edgeIds:f.edgeIds.slice()})));
    }
    const benefitSign = !uncertain && signs.size === 1 ? [...signs][0] : 0;
    return {...row,benefitSign,benefitBasis:{reason:benefitSign ? "已核直接作用" : uncertain || signs.size > 1 ? "来源未决或冲突" : "未取得直接利弊证据",
      effects:[...new Map(evidence.map(e => [JSON.stringify(e),e])).values()]}};
  });
  useRelations = useRelations.map(row => {
    const confirmed = row.basisRows.length > 0 && row.basisRows.every(r => r.status === "EFFECTIVE" && !r.opposed && !r.conflicts.length
      && r.effectKeys.length > 0 && r.effectKeys.every(key => effectiveJudgment(natalEffects.get(key))))
      && !useRelations.some(other => other.actorId === row.actorId && other.nature !== row.nature);
    return {...row,benefitSign:confirmed ? row.nature === "USEFUL" ? 1 : -1 : 0,
      benefitBasis:{reason:confirmed ? "已核喜忌实际到位" : "喜忌来源未决或冲突",nodeIds:row.matchNodeIds.slice(),
        effectKeys:unique(row.basisRows.flatMap(r => r.effectKeys))}};
  });
  return {relations,useRelations};
}

export function buildJudgmentContext({natalContext,stageContexts,natalJudgments = null}) {
  const judgments = natalJudgments || buildNatalJudgments(natalContext), effective = natalContext.effects.filter(effectiveJudgment);
  const selected = judgments.patterns.filter(p => p.kind === "普通取格" && p.selectionStatus === "TRUE"), formed = judgments.patterns.filter(p => p.patternResult === "FORMED" && !p.conflicts.length);
  const usedKeys = new Set([...selected,...formed].flatMap(p => p.effectKeys).concat(judgments.useful.filter(r => r.status === "EFFECTIVE").flatMap(r => r.effectKeys),judgments.notes.filter(n => n.role === "风险").flatMap(n => n.effectKeys)));
  const adopted = effective.filter(e => usedKeys.has(e.effectKey)), byKey = new Map(natalContext.effects.map(e => [e.effectKey,e]));
  const resources = new Map();
  for (const row of judgments.useful.filter(positiveUseful)) for (const char of usefulChars(row,natalContext.dayMaster)) resources.set(char,[...(resources.get(char) || []),row]);
  const failedFollow = judgments.patterns.filter(p => p.kind === "从格" && p.patternResult === "NOT_FORMED" && p.effectKeys.some(k => Object.entries(byKey.get(k)?.conditionResults || {}).some(([id,v]) => id.startsWith("NJ:趋势:") && v === "TRUE")));
  const patterns = judgments.patterns.filter(p => selected.includes(p) || formed.includes(p)
    || p.kind !== "普通取格" && (p.patternResult === "FORMED" || p.patternResult === "DAMAGED" || p.kind === "化格" && p.selectionStatus === "TRUE")
    || !formed.some(p => p.kind === "从格") && failedFollow.includes(p));
  const useful = judgments.useful.filter(r => ["EFFECTIVE","UNRESOLVED"].includes(r.status));
  const refs = new Set([...patterns,...useful,...judgments.notes].flatMap(r => r.effectKeys).concat(adopted.map(e => e.effectKey)));
  const natal = {patterns,useful,notes:judgments.notes,adoptedEffectKeys:adopted.map(e => e.effectKey),effects:natalContext.effects.filter(e => refs.has(e.effectKey))}, stages = [];
  const projectNatal = sharedRelationProjector(natalContext);
  natal.relations = judgmentRelationGroups(natalContext,adopted,natalContext.relations.filter(isJudgmentRelation),{matches:[],references:[]},judgments)
    .flatMap(({role,relations,matches}) => projectNatal(relationsFromFacts(relations.map(e => supportFact(e.type,e.type,relationNodeIds(e),[e.id])),natalContext),role,"参考判断",matches));
  natal.relations = [...new Map(natal.relations.map(r => [r.key,r])).values()];
  natal.relations = classifyRelationBenefits(natal.relations,[],natalContext,natalContext,natal).relations;
  for (const stage of stageContexts) {
    const ctx = stage.scope.analysisContext, ids = new Set(stage.scope.analysisDiff.addedRelations);
    // 同五行属性及同一地支内部藏干不单列为应期作用；原图仍供本命判断使用。
    const current = ctx.relations.filter(e => ids.has(e.id) && isJudgmentRelation(e)
      && (!usesPeriod(ctx) || periodRoleFor(ctx.timeRange.granularity,periodParticipantsFor(ctx,{edgeIds:[e.id]})) === "CURRENT"));
    const timingSupport = timingUsefulSupport(resources,ctx,judgments,natalContext);
    const projectRelations = sharedRelationProjector(ctx), sharedRows = [];
    const conclusions = judgmentRelationGroups(natalContext,adopted,current,timingSupport,judgments).map(({role,relations,effects,matches},index) => {
      const use = role === "主要关系" ? "先采用与原局已核取格、格局、取用或风险直接相关的实际配对作为主要依据" : role === "补充关系" ? relations.length ? "将其余实际配对作为补充参考" : "未取得与原局主要依据直接相关的新增配对" : "先保留格局与喜用神未定，再记录实际配对";
      const lead = index === 0 ? `${stage.title}${stage.pillar.ganZhi}的天干、地支为本层主导；${timingSupport.text}。` : "";
      const text = `${lead}${stage.title}${stage.pillar.ganZhi}，本层组合${use}；配对的利弊仍按原有条款和真实时层核对。`;
      const record = conclusionRecord(ctx,text,{basisEffects:effects,facts:relations.map(e => supportFact(e.type,e.type,relationNodeIds(e),[e.id])),ruleIds:unique(relations.flatMap(e => basicRuleIds(e,{nodes:ctx.nodes}))),primaryEvidence:{edgeIds:relations.map(e => e.id)}});
      sharedRows.push(...projectRelations(record.relations,role,record.status,matches));
      record.relations = record.relations.map(relation => ({...relation,role}));
      return record;
    });
    const project = rows => rows.map(({nodeIds,rows,effects}) => ({nodeIds,rows,effectKeys:unique(effects.map(e => e.effectKey))}));
    const relations = [...new Map(sharedRows.map(r => [r.key,r])).values()];
    const classified = classifyRelationBenefits(relations,timingUseRelations(timingSupport,ctx,relations,natalContext),ctx,natalContext,natal);
    stages.push({scopeId:ctx.scopeId,precision:ctx.timeRange?.granularity,conclusions,...classified,
      timing:{level:timingSupport.level,disputed:timingSupport.disputed,matches:project(timingSupport.matches),references:project(timingSupport.references),pairs:timingSupport.pairs,characters:timingSupport.characters}});
  }
  return {natal,stages};
}

export function buildProfessionalAnalysis({natalContext,stageContexts,pattern,precision,natalJudgments = null,judgmentContext = null}) {
  const judgments = natalJudgments || buildNatalJudgments(natalContext);
  const shared = judgmentContext || buildJudgmentContext({natalContext,stageContexts,natalJudgments:judgments});
  const effective = shared.natal.effects.filter(effectiveJudgment), byKey = new Map(shared.natal.effects.map(e => [e.effectKey,e]));
  pattern ||= projectPattern(natalContext,judgments);
  const selected = shared.natal.patterns.filter(p => p.kind === "普通取格" && p.selectionStatus === "TRUE"), formed = shared.natal.patterns.filter(p => p.patternResult === "FORMED" && !p.conflicts.length);
  const adopted = shared.natal.adoptedEffectKeys.map(key => byKey.get(key));
  const evidenceFor = rows => effective.filter(e => rows.some(r => r.effectKeys.includes(e.effectKey)));
  const lines = [];
  for (const name of unique(selected.map(p => p.name))) {
    const own = selected.filter(p => p.name === name), hasFormed = own.some(p => p.patternResult === "FORMED"), damaged = own.some(p => ["DAMAGED","MIXED"].includes(p.patternResult));
    lines.push(`${name}：取格已确认；${hasFormed ? damaged ? "已有成格依据，另有受损条件" : "已有成格依据" : damaged ? "存在受损条件" : own.every(p => p.patternResult === "NOT_FORMED") ? "成格条件未齐" : "成败证据不足"}。`);
  }
  for (const p of judgments.patterns.filter(p => p.kind !== "普通取格" && (p.patternResult === "FORMED" || p.patternResult === "DAMAGED" || p.kind === "化格" && p.selectionStatus === "TRUE"))) {
    const suffix = p.conflicts.length ? "来源判定有分歧，暂不合并采用" : p.patternResult === "FORMED" ? "已核成立" : p.patternResult === "DAMAGED" ? "合化受阻" : p.patternResult === "NOT_FORMED" ? "仅合，未满足化格条件" : "合化证据不足";
    lines.push(`${p.name.replace("（滴天髓录本）","")}：${suffix}。`);
  }
  const failedFollow = judgments.patterns.filter(p => p.kind === "从格" && p.patternResult === "NOT_FORMED" && p.effectKeys.some(k => Object.entries(byKey.get(k)?.conditionResults || {}).some(([id,v]) => id.startsWith("NJ:趋势:") && v === "TRUE")));
  if (failedFollow.length && !formed.some(p => p.kind === "从格")) {
    const roots = natalContext.nodes.filter(n => n.layer === "natal" && n.role === "hidden" && n.element === STEM_ELEMENTS[natalContext.dayMaster]);
    lines.push(`从格：未满足本轮真／假从门槛${roots.length > 2 ? `，原局有${roots.length}处实根，超过假从上限` : "，根气或帮扶条件不符"}。`);
  }
  const mainHidden = natalContext.nodes.find(n => n.owner === "natal:month:branch" && n.hiddenIndex === 0), monthText = `日主${natalContext.dayMaster}，出生月令为${natalContext.natalPillars[1].branch}月，本气${mainHidden?.char || "未取得"}${mainHidden?.tenGod || ""}。`;
  const patternText = unique(lines).join("\n") || "尚无已核成格结果；实际取格仍待核准。";
  const patternEffects = evidenceFor([...selected,...formed,...judgments.patterns.filter(p => p.kind === "化格" && p.selectionStatus === "TRUE")]);
  const patternRecord = conclusionRecord(natalContext,patternText,{status:selected.length ? "取格已确认" : formed.length ? "已核成立" : "暂不能确定",effects:patternEffects});
  const usefulRows = judgments.useful.filter(r => r.status === "EFFECTIVE"), groups = new Map();
  for (const row of usefulRows) {
    const label = [row.perspective,row.objectType,row.object,row.role].join("|");
    if (!groups.has(label)) groups.set(label,[]); groups.get(label).push(row);
  }
  const regulating = [...groups.values()].map(rows => {
    const r = rows[0], visible = r.presentNodeIds.map(id => natalContext.nodes.find(n => n.id === id)).filter(n => n?.role === "stem"), hidden = r.presentNodeIds.map(id => natalContext.nodes.find(n => n.id === id)).filter(n => n?.role === "hidden");
    const found = visible.length ? `原局明见于${unique(visible.map(n => reportNodeText(n,natalContext))).join("、")}` : hidden.length ? `原局藏于${unique(hidden.map(n => reportNodeText(n,natalContext))).join("、")}` : "原局未见";
    const role = {取格用神:"取格对象",相神:"相助取用",喜用:"应取",辅助:"辅助",忌神:"忌神",风险:"风险涉及"}[r.role];
    const priorities = unique(rows.map(r => r.priority).filter(p => p != null)), priority = priorities.length === 1 ? priorities[0] : null;
    const order = priority === 1 ? "优先" : priority === 2 ? "其次" : priority === 3 ? "再次" : "";
    const alternatives = rows.every(r => r.choiceKey) ? "备选方向；" : rows.some(r => r.choiceKey) ? "另有备选条件；" : "";
    const sameOrder = !priorities.length && ["相神","喜用"].includes(r.role) && judgments.useful.some(other => other.object !== r.object && other.status === "EFFECTIVE" && other.priority == null && rows.some(row => compatibleUseful(row,other)) && positiveUseful(other));
    const orderNote = priorities.length > 1 ? "；主次按具体条件分项" : sameOrder ? "；共同取向，主次未明" : "";
    const conflict = rows.some(r => r.conflicts.length) ? r.objectType === "天干" ? "；有取向分歧或受制，不作无条件增强" : "；部分用字有取向分歧，须按具体字分项核对" : "";
    const text = `${r.perspective}：${r.object}为${order}${role}（${alternatives}${found}${orderNote}${conflict}）。`;
    return conclusionRecord(natalContext,text,{status:r.role === "风险" || r.role === "忌神" ? "已核风险" : "已核取向",effects:evidenceFor(rows)});
  });
  for (const note of judgments.notes) regulating.push(conclusionRecord(natalContext,`${note.role}：${note.text}。`,{status:note.role === "风险" ? "已核风险" : "已核条款",effects:note.effectKeys.map(k => byKey.get(k)).filter(Boolean)}));
  const pending = judgments.useful.filter(r => r.status === "UNRESOLVED");
  if (pending.length) regulating.push(conclusionRecord(natalContext,`部分取用条件尚不明确：${unique(pending.flatMap(r => r.missing).map(id => /节段|白露|秋分/.test(id) ? "出生时刻不足，无法确定对应节段" : id === "命主性别" ? "命主性别未提供" : "原局资料不足，相关作用尚不能核对")).join("、") || "所需资料不足"}。`,{status:"暂不能确定"}));
  if (!regulating.length) regulating.push(conclusionRecord(natalContext,"当前条件尚未形成已核取用结果。",{status:"暂不能确定"}));
  const mainText = `${monthText}${adopted.length ? "先采用已核取格、格局及各口径取用和风险作为主要判断依据，其他关系用于补充。" : "格局与喜用神尚未确立，先保留未定，其他配对不代替成格或取用结论。"}${judgments.patterns.some(p => p.conflicts.length) || usefulRows.some(r => r.conflicts.length) ? "取向分歧分项保留，不合成无条件同向结论。" : ""}`;
  const main = conclusionRecord(natalContext,mainText,{effects:adopted,facts:[supportFact("月令","月令",["natal:day:stem","natal:month:branch"])]});
  const sourceIds = unique(natalContext.effects.filter(e => e.kind !== "base").flatMap(e => e.ruleIds));
  const sections = [
    {title:"格局",ruleIds:patternRecord.ruleIds,conclusions:[patternRecord],professional:patternText,plain:patternText},
    {title:"喜忌",ruleIds:unique(regulating.flatMap(c => c.ruleIds)),conclusions:regulating,professional:resourceText(natalContext.regulatingEntry,"原局")+"\n"+regulating.map(c => c.text).join("\n"),plain:regulating.map(c => c.text).join("\n")},
    {title:"命局",ruleIds:main.ruleIds,conclusions:[main],professional:mainText,plain:mainText},
    {title:"来源分支",ruleIds:sourceIds,professional:"按原有来源、条件与当次状态分别记录。",plain:"来源条件分别核对。"}
  ];
  for (const stage of stageContexts) {
    const ctx = stage.scope.analysisContext, current = shared.stages.find(s => s.scopeId === ctx.scopeId);
    const descriptions = current.timing.characters.map(character => {
      const actor = ctx.nodes.find(n => n.id === character.actorId), rows = current.useRelations.filter(r => r.actorId === character.actorId);
      const label = actor.role === "stem" ? `天干${actor.char}` : `地支${actor.char}（本气${character.matchedChar}）`;
      return `${label}：${rows.length ? rows.map(r => `${r.nature === "USEFUL" ? "喜向" : "忌向"}，${unique(r.basisRows.map(b => `${b.perspective}${b.object}为${b.role}${b.opposed ? "（有来源分歧）" : ""}`)).join("、")}`).join("；") : "本字未命中已核喜用／忌向"}`;
    });
    const timingText = `${stage.title}${stage.pillar.ganZhi}的逐字喜忌作用：${descriptions.join("；")}。${shared.natal.useful.some(r => r.status === "UNRESOLVED") ? "部分取用仍未确定，未命中不代表没有喜忌。" : ""}`;
    const timingConclusion = {...conclusionRecord(ctx,timingText,{primaryEvidence:{nodeIds:current.timing.characters.flatMap(c => c.matchNodeIds)}}),
      kind:"timing-use",relations:current.useRelations};
    const conclusions = [...current.conclusions,timingConclusion];
    const text = conclusions.map(c => c.text).join("\n");
    sections.push({title:stage.title,scopeId:ctx.scopeId,ruleIds:unique(current.conclusions.flatMap(c => c.ruleIds)),conclusions,professional:text,plain:text});
  }
  sections.push({title:"总结",ruleIds:[],professional:`本次精度${PRECISION_LABELS[precision]}，只纳入${stageContexts.map(s => s.title).join("、") || "原局"}。`,plain:`本次只分析${stageContexts.map(s => s.title).join("、") || "原局"}，其他未选年份没有被一并分析。`});
  const activeScopeId = PRECISION_ORDER.includes(precision) ? stageContexts.find(s => s.key === precision)?.scope.analysisContext.scopeId : null;
  return {title:"专业分析",sections,...(activeScopeId ? {activeScopeId} : {})};
}

/** 页面与行情只投影同一份结论，内部判断及证据台账不出此边界。 */
export function projectProfessionalAnalysis(analysis) {
  return {...analysis,sections:analysis.sections.map(({title,scopeId,conclusions}) => ({title,scopeId,
    conclusions:conclusions?.map(({text,status,relations,kind}) => ({text,status,...(kind === "timing-use" ? {kind} : {}),relations:relations.map(({text,role,periodRole}) => ({text,role,periodRole}))}))}))};
}

export function selectCaseProjection({ branches = [], triggers = [], relations = [] }) {
  let eligible = branches.filter((b) => b.status === "ACTIVE" && b.patternName && b.patternResult === "FORMED");
  const project = (b) => ({ branchId: b.id, sourceIds: [b.sourceId], structures: (b.structures || []).filter((v) => !["未决", "来源分歧"].includes(v)), pattern: b.patternName, triggers: unique(triggers).sort(),
    relations: unique(relations).sort(), missing: [] });
  const empty = (reason) => ({ branchId: null, sourceIds: [], structures: [], pattern: "", triggers: unique(triggers).sort(), relations: unique(relations).sort(), missing: [reason] });
  if (!eligible.length) return empty("无资格与格名均已核实的单一来源分支");
  const projections = eligible.map(project);
  const signature = (p) => JSON.stringify(stable({ structures: p.structures, pattern: p.pattern, triggers: p.triggers, relations: p.relations }));
  if (new Set(projections.map(signature)).size > 1) return empty("多个来源的四项投影不同，不拼接或投票");
  return { ...projections[0], sourceIds: unique(eligible.map((b) => b.sourceId)), sourceBranchIds: eligible.map((b) => b.id) };
}

function chooseTheories(analysis) {
  const ids = unique(analysis.sections.flatMap(s => s.ruleIds));
  return ids.map((id) => {
    const theory = THEORY_LIBRARY.find((r) => r.id === id);
    if (!theory) throw new Error(`正文引用未定义：${id}`);
    return { ...theory };
  });
}

export function buildAnalysis(transit,{gender,birth,natalContext:preparedNatal = null} = {}) {
  const previousDiffKeys = activeDiffKeys;
  activeDiffKeys = new WeakMap();
  try {
    if (!transit?.natal?.pillars) throw new Error("缺原局四柱");
    const dayMaster = transit.natal.dayMaster;
    const natalPillars = NATAL_POSITIONS.map((key,i) => ({...annotatePillar(transit.natal.pillars[key],dayMaster),natalLabel:NATAL_LABELS[i]}));
    const precision = transit.precision || "hour", max = PRECISION_ORDER.indexOf(precision);
    if (max < 0) throw new Error("时间精度不属于现有五种精度");
    const natalContext = preparedNatal || buildNatalContext({natalPillars,dayMaster,gender,birth});
    if (preparedNatal) {natalContext.birth = birth; natalContext.natalPillars = natalPillars;}
    gender = natalContext.gender;
    const natalJudgments = buildNatalJudgments(natalContext);
    const pattern = projectPattern(natalContext,natalJudgments);
    natalContext.pattern = pattern;
    const timePillars = [], stageContexts = [], transitEntries = [], periods = [];
    let previous = natalContext;
    for (const key of PRECISION_ORDER.slice(0,max+1)) {
      if (key === "luck" && !transit.luck) continue;
      if (!transit[key]) throw new Error(`缺少${PRECISION_LABELS[key]}时间对象`);
      if (key === "luck" && (!transit[key].startDate || !transit[key].endDate)) throw new Error("缺少真实交运起止时刻");
      const period = timePeriod(transit,key); periods.push(period);
      const validPeriods = periods.filter(p => Number.isFinite(p.validFrom) && Number.isFinite(p.validTo));
      const commonPeriod = validPeriods.length === periods.length ? {...period,validFrom:Math.max(...validPeriods.map(p => p.validFrom)),validTo:Math.min(...validPeriods.map(p => p.validTo))} : {...period,validFrom:null,validTo:null};
      commonPeriod.id = `${period.id}|共时:${commonPeriod.validFrom}:${commonPeriod.validTo}`;
      const pillar = {...annotatePillar(transit[key],dayMaster),stageKey:key,period:period.id};
      timePillars.push(pillar); transitEntries.push({pillar,layer:"transit",position:key,period:period.id,label:PRECISION_LABELS[key]});
      const graph = scanRelations([...natalEntries(natalPillars),...transitEntries]);
      const ctx = buildContext({graph,natalPillars,dayMaster,gender,birth,scopeId:period.id,timeRange:commonPeriod});
      const branches = branchProjection(ctx), difference = diffAnalysisContexts(previous,ctx);
      stageContexts.push({key,title:PRECISION_LABELS[key],pillar,combination:{text:[...natalPillars,...timePillars].map(p => p.ganZhi).join("、")},
        cumulativeRelations:branchRelationDetails([...natalPillars,...timePillars].map(p => p.branch),graph),
        trigger:{descriptions:[nodeText(ctx.nodes.find(n => n.layer === "transit" && n.position === key && n.role === "stem"))],relations:difference.addedRelations},
        scope:{analysisContext:ctx,analysisDiff:difference,patternState:{status:"分源结果",branches:branches.pattern},useful:{branchResults:branches.useful},regulating:{branchResults:branches.regulating}}});
      previous = ctx;
    }
    const final = previous, relationGraph = {nodes:final.nodes,edges:final.relations}, branchResults = branchProjection(final);
    const triggerMap = {正财:"财星",偏财:"财星",正官:"官杀",七杀:"官杀",食神:"食伤",伤官:"食伤",正印:"印星",偏印:"印星",比肩:"比劫",劫财:"比劫"};
    const triggers = unique(timePillars.flatMap(p => [p.tenGod,...p.hidden.map(h => h.tenGod)].map(g => triggerMap[g])));
    const branchRelations = branchRelationDetails([...natalPillars,...timePillars].map(p => p.branch),relationGraph);
    const caseProjection = selectCaseProjection({branches:final.branches,triggers,relations:unique(branchRelations.map(r => r.type))});
    const tags = unique([...caseProjection.structures,caseProjection.pattern,...caseProjection.triggers,...caseProjection.relations]);
    const judgmentContext = buildJudgmentContext({natalContext,stageContexts,natalJudgments});
    const professionalAnalysis = buildProfessionalAnalysis({natalContext,stageContexts,pattern,precision,natalJudgments,judgmentContext});
    return {panel:{natalPillars,timePillars},summary:{dayMaster,precision,pattern,natalJudgments,judgmentContext,patternState:{status:"分源结果",branchResults:branchResults.pattern},
      useful:{branchResults:branchResults.useful,note:"依来源目标记录"},regulating:{branchResults:branchResults.regulating,note:"入口、资源、细则和成效分开"},
      branchResults,balance:transit.natal.elementBalance,relations:relationSummary([...natalPillars,...timePillars],relationGraph),branchRelations,relationGraph,
      natalContext,stageContexts,natalRegulating:branchProjection(natalContext).regulating,
      regulatingEntry:natalContext.regulatingEntry,caseProjection,caseStructure:caseProjection,tags,
      registryCoverage:{base:RULE_REGISTRY.length,regulatingEntries:REGULATING_ENTRIES.length,regulatingDetails:REGULATING_DETAILS.length,
        sourceVariants:ruleRecords().filter(r => r.parentId).length,evaluatedInstances:final.effects.length}},
      professionalAnalysis,theories:chooseTheories(professionalAnalysis),cases:matchCases({tags,structure:caseProjection})};
  } finally {activeDiffKeys = previousDiffKeys;}
}
