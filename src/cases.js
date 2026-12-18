import { isCaseMaterialVerified } from "./publicCases.js?v=20260627-2";

export const CASE_LIBRARY = [
  {
    id: "case-qianlong",
    name: "乾隆通行命例",
    source: "清代帝王公开生辰与传统命理通行命例",
    birth: "1711-09-25 23:00",
    pillars: ["辛卯", "丁酉", "庚午", "丙子"],
    events: ["早年承继帝位", "长期掌权", "晚年权势仍重"],
    tags: ["官杀", "火制金", "权力"],
    structure: {
      structures: [],
      patterns: [],
      triggers: ["官杀"],
      relations: ["六冲"]
    },
  },
  {
    id: "case-mao",
    name: "近现代人物通行命例",
    source: "公开生日与传统命理通行命例",
    birth: "1893-12-26 07:00",
    pillars: ["癸巳", "甲子", "丁酉", "甲辰"],
    events: ["青年阶段多变动", "中年后影响力扩大", "长期处于强竞争环境"],
    tags: ["印星", "官杀", "竞争"],
    structure: {
      structures: [],
      patterns: [],
      triggers: ["印星", "官杀"],
      relations: []
    },
  },
  {
    id: "case-business",
    name: "商业发展案例",
    source: "可核验公开创业经历整理样例",
    birth: "1955-10-28 21:15",
    pillars: ["乙未", "丙戌", "癸亥", "癸亥"],
    events: ["青年阶段进入技术商业领域", "财富影响扩大"],
    tags: ["财星", "食伤", "技术", "财富"],
    structure: {
      structures: [],
      patterns: [],
      triggers: ["财星", "食伤"],
      relations: []
    },
  }
];

export function matchCases(analysisInput) {
  const analysis = normalizeAnalysisInput(analysisInput);
  return CASE_LIBRARY
    .map((item) => attachCaseScore(item, analysis))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.structureScore - a.structureScore || b.score - a.score)
    .slice(0, 3);
}

function attachCaseScore(item, analysis) {
  const score = item.tags.filter((tag) => analysis.tags.includes(tag)).length;
  const structureHits = getStructureHits(item.structure || {}, analysis.structure);
  const materialVerified = isCaseMaterialVerified(item);
  const referenceLevel = structureHits.length >= 3 && materialVerified ? "辅助校验" : "弱参考";
  const referenceReason = referenceLevel === "辅助校验"
    ? `结构命中${structureHits.join("、")}，只用于校验分析方向，不能替代命局推导。`
    : (structureHits.length < 3
      ? "当前结构命中不足三项，只能作为弱参考，不能替代命局推导。"
      : "当前案例资料核验字段不完整，只能作为弱参考，不能替代命局推导。");
  return {
    ...item,
    score,
    structureHits,
    structureScore: structureHits.length,
    materialVerified,
    referenceLevel,
    referenceReason
  };
}

function getStructureHits(caseStructure, analysisStructure) {
  const hits = [];
  if (intersects(caseStructure.structures, analysisStructure.structures)) hits.push("命局结构");
  if (intersects(caseStructure.patterns, [analysisStructure.pattern])) hits.push("格局");
  if (intersects(caseStructure.triggers, analysisStructure.triggers)) hits.push("岁运触发");
  if (intersects(caseStructure.relations, analysisStructure.relations)) hits.push("关键地支关系");
  return hits;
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

function intersects(left = [], right = []) {
  const rightSet = new Set(Array.isArray(right) ? right : [right]);
  return (Array.isArray(left) ? left : [left]).some((item) => rightSet.has(item));
}
