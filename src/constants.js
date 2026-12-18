export const STEMS = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
export const BRANCHES = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥"];
export const STEM_ELEMENTS = {
  甲: "木", 乙: "木", 丙: "火", 丁: "火", 戊: "土",
  己: "土", 庚: "金", 辛: "金", 壬: "水", 癸: "水"
};
export const BRANCH_ELEMENTS = {
  子: "水", 丑: "土", 寅: "木", 卯: "木", 辰: "土", 巳: "火",
  午: "火", 未: "土", 申: "金", 酉: "金", 戌: "土", 亥: "水"
};
export const HIDDEN_STEMS = {
  子: ["癸"], 丑: ["己", "癸", "辛"], 寅: ["甲", "丙", "戊"], 卯: ["乙"],
  辰: ["戊", "乙", "癸"], 巳: ["丙", "戊", "庚"], 午: ["丁", "己"],
  未: ["己", "丁", "乙"], 申: ["庚", "壬", "戊"], 酉: ["辛"],
  戌: ["戊", "辛", "丁"], 亥: ["壬", "甲"]
};
export const GENERATES = { 木: "火", 火: "土", 土: "金", 金: "水", 水: "木" };
export const CONTROLS = { 木: "土", 土: "水", 水: "火", 火: "金", 金: "木" };
export const SOLAR_TERMS = [
  "小寒", "大寒", "立春", "雨水", "惊蛰", "春分", "清明", "谷雨",
  "立夏", "小满", "芒种", "夏至", "小暑", "大暑", "立秋", "处暑",
  "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至"
];
export const MONTH_JIE = [
  { term: 22, order: 10, branch: "子" },
  { term: 0, order: 11, branch: "丑" },
  { term: 2, order: 0, branch: "寅" },
  { term: 4, order: 1, branch: "卯" },
  { term: 6, order: 2, branch: "辰" },
  { term: 8, order: 3, branch: "巳" },
  { term: 10, order: 4, branch: "午" },
  { term: 12, order: 5, branch: "未" },
  { term: 14, order: 6, branch: "申" },
  { term: 16, order: 7, branch: "酉" },
  { term: 18, order: 8, branch: "戌" },
  { term: 20, order: 9, branch: "亥" }
];

export const BRANCH_RELATION_PRIORITY = [
  { type: "三会", rank: 1, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" },
  { type: "三合", rank: 2, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" },
  { type: "六合", rank: 3, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" },
  { type: "六冲", rank: 7, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" },
  { type: "六害", rank: 8, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" },
  { type: "六破", rank: 9, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" },
  { type: "相刑", rank: 10, rule: "仅说明对应支的组合结构，作用及生活领域须按来源条件另核。" }
];
export const BRANCH_RELATION_RULES = [
  { type: "三会", branches: ["寅", "卯", "辰"], element: "木", display: "寅卯辰", require: "all" },
  { type: "三会", branches: ["巳", "午", "未"], element: "火", display: "巳午未", require: "all" },
  { type: "三会", branches: ["申", "酉", "戌"], element: "金", display: "申酉戌", require: "all" },
  { type: "三会", branches: ["亥", "子", "丑"], element: "水", display: "亥子丑", require: "all" },
  { type: "三合", branches: ["寅", "午", "戌"], element: "火", display: "寅午戌", require: "all" },
  { type: "三合", branches: ["亥", "卯", "未"], element: "木", display: "亥卯未", require: "all" },
  { type: "三合", branches: ["申", "子", "辰"], element: "水", display: "申子辰", require: "all" },
  { type: "三合", branches: ["巳", "酉", "丑"], element: "金", display: "巳酉丑", require: "all" },
  { type: "六合", branches: ["寅", "亥"], element: "木", display: "寅亥", require: "all" },
  { type: "六合", branches: ["卯", "戌"], element: "火", display: "卯戌", require: "all" },
  { type: "六合", branches: ["辰", "酉"], element: "金", display: "辰酉", require: "all" },
  { type: "六合", branches: ["巳", "申"], element: "水", display: "巳申", require: "all" },
  { type: "六合", branches: ["午", "未"], element: "土", display: "午未", require: "all" },
  { type: "六合", branches: ["子", "丑"], element: "土", display: "子丑", require: "all" },
  { type: "六冲", branches: ["寅", "申"], display: "寅申", require: "all" },
  { type: "六冲", branches: ["卯", "酉"], display: "卯酉", require: "all" },
  { type: "六冲", branches: ["辰", "戌"], display: "辰戌", require: "all" },
  { type: "六冲", branches: ["巳", "亥"], display: "巳亥", require: "all" },
  { type: "六冲", branches: ["子", "午"], display: "子午", require: "all" },
  { type: "六冲", branches: ["丑", "未"], display: "丑未", require: "all" },
  { type: "六害", branches: ["寅", "巳"], display: "寅巳", require: "all" },
  { type: "六害", branches: ["卯", "辰"], display: "卯辰", require: "all" },
  { type: "六害", branches: ["申", "亥"], display: "申亥", require: "all" },
  { type: "六害", branches: ["酉", "戌"], display: "酉戌", require: "all" },
  { type: "六害", branches: ["子", "未"], display: "子未", require: "all" },
  { type: "六害", branches: ["丑", "午"], display: "丑午", require: "all" },
  { type: "六破", branches: ["寅", "亥"], display: "寅亥", require: "all" },
  { type: "六破", branches: ["卯", "午"], display: "卯午", require: "all" },
  { type: "六破", branches: ["辰", "丑"], display: "辰丑", require: "all" },
  { type: "六破", branches: ["巳", "申"], display: "巳申", require: "all" },
  { type: "六破", branches: ["子", "酉"], display: "子酉", require: "all" },
  { type: "六破", branches: ["未", "戌"], display: "未戌", require: "all" },
  { type: "相刑", branches: ["寅", "巳", "申"], display: "寅巳申", note: "无恩", require: "any2" },
  { type: "相刑", branches: ["丑", "戌", "未"], display: "丑戌未", note: "恃势", require: "any2" },
  { type: "相刑", branches: ["子", "卯"], display: "子卯", note: "无礼", require: "all" },
  { type: "相刑", branches: ["辰"], display: "辰辰", require: "repeat2" },
  { type: "相刑", branches: ["午"], display: "午午", require: "repeat2" },
  { type: "相刑", branches: ["酉"], display: "酉酉", require: "repeat2" },
  { type: "相刑", branches: ["亥"], display: "亥亥", require: "repeat2" }
];

export const STEM_COMBINES = [
  ["甲", "己", "土"], ["乙", "庚", "金"], ["丙", "辛", "水"], ["丁", "壬", "木"], ["戊", "癸", "火"]
];

