import { BRANCH_RELATION_RULES } from "./constants.js";
import { RULE_REGISTRY } from "./knowledge.js?v=20260627-2";

export const PUBLIC_CASE_REQUIRED_FIELDS = ["name", "birth", "pillars", "events", "tags", "source"];
const STRUCTURE_FIELDS = new Set(["structures","structureTags","patterns","pattern","triggers","triggerTags","relations","branchRelations"]);

export function parsePublicCases(text) {
  const raw = JSON.parse(text);
  const items = Array.isArray(raw) ? raw : raw.cases;
  if (!Array.isArray(items)) throw new Error("案例数据必须是数组，或包含 cases 数组。");
  return items.map(normalizePublicCase);
}

export function normalizePublicCase(item, { rejectInvalid = true } = {}) {
  for (const field of PUBLIC_CASE_REQUIRED_FIELDS) {
    if (!item[field]) throw new Error(`案例缺少字段：${field}`);
  }
  if (!Array.isArray(item.pillars) || item.pillars.length !== 4) throw new Error("pillars 必须包含四柱。");
  const events = asArray(item.events);
  const tags = asArray(item.tags);
  if (!events.length) throw new Error("events 至少包含一项事件。");
  if (item.sourceDetail !== undefined && typeof item.sourceDetail !== "string") throw new Error("sourceDetail 必须是字符串。");
  validateOptionalBoolean(item, "sourceVerified");
  validateOptionalBoolean(item, "birthTimeVerified");
  validateOptionalBoolean(item, "eventsVerified");
  if (item.eventYears !== undefined && (!Array.isArray(item.eventYears) || !item.eventYears.every(isValidEventYear))) {
    throw new Error("eventYears 必须是 1000 至 9999 的整数数组。");
  }
  if (rejectInvalid && Object.hasOwn(item, "structure")) normalizeStructure(item);
  const normalized = {
    id: item.id || stableCaseId(item),
    name: String(item.name),
    category: item.category || "名人案例",
    birth: String(item.birth),
    pillars: item.pillars.map(String),
    events,
    tags,
    source: String(item.source),
    confidence: item.confidence || "待复核",
    notes: item.notes || "",
    sourceDetail: item.sourceDetail ? String(item.sourceDetail) : "",
    sourceVerified: item.sourceVerified === true,
    birthTimeVerified: item.birthTimeVerified === true,
    eventsVerified: item.eventsVerified === true,
    eventYears: item.eventYears ? [...item.eventYears] : [],
    structure: normalizeStructure(item.structure || item, rejectInvalid, Object.hasOwn(item, "structure"))
  };
  if (rejectInvalid && Object.keys(item).some(key => !Object.hasOwn(normalized, key) && !STRUCTURE_FIELDS.has(key))) throw new Error("结构化命理内容不符合当前范围。");
  return normalized;
}

export function matchPublicCases(analysisInput, cases, limit = 8) {
  const analysis = normalizeAnalysisInput(analysisInput);
  const tagSet = new Set(analysis.tags);
  return cases
    .map((item) => {
      const structureHits = getStructureHits(item.structure || {}, analysis.structure);
      const materialVerified = isCaseMaterialVerified(item);
      const referenceLevel = structureHits.length >= 3 && materialVerified ? "辅助校验" : "弱参考";
      return {
        ...item,
        score: item.tags.filter((tag) => tagSet.has(tag)).length,
        structureHits,
        structureScore: structureHits.length,
        materialVerified,
        referenceLevel,
        referenceReason: referenceLevel === "辅助校验"
          ? `结构命中${structureHits.join("、")}，资料核验字段完整，只用于校验分析方向。`
          : (structureHits.length < 3 ? "结构命中不足三项，只能作为弱参考。" : "资料核验字段不完整，只能作为弱参考。")
      };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.structureScore - a.structureScore || b.score - a.score || a.name.localeCompare(b.name, "zh-Hans-CN"))
    .slice(0, limit);
}

export function publicCaseStats(cases) {
  const categoryCounts = {};
  const tagCounts = {};
  for (const item of cases) {
    categoryCounts[item.category] = (categoryCounts[item.category] || 0) + 1;
    for (const tag of item.tags) tagCounts[tag] = (tagCounts[tag] || 0) + 1;
  }
  return {
    total: cases.length,
    categories: categoryCounts,
    tags: Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
  };
}

function stableCaseId(item) {
  return `${item.name}-${item.birth}-${item.pillars.join("")}`.replace(/\s+/g, "-");
}

function asArray(value) {
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function normalizeStructure(item, rejectInvalid = true, explicit = false) {
  if (rejectInvalid && explicit && (typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !STRUCTURE_FIELDS.has(key)))) throw new Error("结构化命理内容不符合当前范围。");
  const allowedRelations = new Set(["五行","天干五合","三刑","自刑",...BRANCH_RELATION_RULES.map(r => r.type)]);
  const allowedPatterns = new Set(RULE_REGISTRY.flatMap(r => r.variants || []).filter(r => r.when && r.conclusionLevel === "pattern").map(r => `${r.title.replace(new RegExp(`^${r.id}\\s*`),"")}格（滴天髓录本）`));
  const allowedTriggers = new Set(["财星","官杀","食伤","印星","比劫",...RULE_REGISTRY.filter(r => r.group === "T").map(r => r.title.replace(new RegExp(`^${r.id}\\s*`),"").split("／")[0])]);
  const values = {};
  for (const [key,alias,allowed] of [["structures","structureTags",new Set([...allowedRelations,...allowedPatterns,"月令"])],["patterns","pattern",allowedPatterns],["triggers","triggerTags",allowedTriggers],["relations","branchRelations",allowedRelations]]) {
    const primary = asOptionalArray(item[key]), secondary = (rejectInvalid || !item[key]) ? asOptionalArray(item[alias]) : [];
    if (rejectInvalid && [...primary,...secondary].some(value => !allowed.has(value))) throw new Error("结构化命理内容不符合当前范围。");
    values[key] = (item[key] ? primary : secondary).filter(value => allowed.has(value));
  }
  return values;
}

function normalizeAnalysisInput(input) {
  if (Array.isArray(input)) {
    return { tags: input, structure: emptyStructure() };
  }
  return {
    tags: input.tags || [],
    structure: {
      ...emptyStructure(input.tags || []),
      ...(input.structure || {})
    }
  };
}

function emptyStructure() {
  return { structures: [], pattern: "", triggers: [], relations: [] };
}

function getStructureHits(caseStructure, analysisStructure) {
  const hits = [];
  if (intersects(caseStructure.structures, analysisStructure.structures)) hits.push("命局结构");
  if (intersects(caseStructure.patterns, [analysisStructure.pattern])) hits.push("格局");
  if (intersects(caseStructure.triggers, analysisStructure.triggers)) hits.push("岁运触发");
  if (intersects(caseStructure.relations, analysisStructure.relations)) hits.push("关键地支关系");
  return hits;
}

function asOptionalArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function intersects(left = [], right = []) {
  const rightSet = new Set(Array.isArray(right) ? right : [right]);
  return (Array.isArray(left) ? left : [left]).some((item) => rightSet.has(item));
}

function validateOptionalBoolean(item, field) {
  if (item[field] !== undefined && typeof item[field] !== "boolean") throw new Error(`${field} 必须是布尔值。`);
}

function isValidEventYear(year) {
  return Number.isInteger(year) && year >= 1000 && year <= 9999;
}

export function isCaseMaterialVerified(item) {
  return Boolean(
    String(item.sourceDetail || "").trim()
    && item.sourceVerified === true
    && item.birthTimeVerified === true
    && item.eventsVerified === true
    && Array.isArray(item.eventYears)
    && item.eventYears.length === item.events.length
    && item.eventYears.every(isValidEventYear)
  );
}
