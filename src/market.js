import { renderBaziPanel, renderTimelineSection } from "./bazi-panel.js";
import { applyChinaTrueSolarTime } from "./calendar.js";
import { BIRTH_TIME_ZONES, resolveBirthClock } from "./calendar-time.js";
import { US_BIRTH_TIME_ZONES, customBirthTimeZone, formatUtcOffset, marketBirthTimeZone,
  resolveMarketBirthClock, downloadCategory, downloadDayLimit } from "./market-data.js";

export const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const stamp = ms => ms == null ? "暂无" : new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
const number = value => value == null ? "暂无" : Number(value).toLocaleString("zh-CN", { maximumFractionDigits: 8 });
const percent = v => v == null ? "无可评价样本" : `${(v * 100).toFixed(2)}%`;
const genderName = v => `${({ registration: "公司注册", listing: "公司上市", onchain: "链上出生" })[v.kind]} · ${v.gender === "female" ? "女命" : "男命"}`;
const reloadMessage = "后台仍是旧接口版本，请双击本项目《一键启动.command》后刷新页面，再开始学习。";
const periods = ["1d", "1M", "1Y"];
const periodName = interval => ({ "1d": "日", "1M": "八字月", "1Y": "八字年" })[interval];
const commonName = interval => "共用" + periodName(interval) + "模型";
const commonScope = value => value?.modelScope === "common";
const builtinBtc = id => ["btc-usd-cmc", "btc-usd-bitstamp"].includes(id);
const analysisAsset = asset => Boolean(asset?.dataAssetId || builtinBtc(asset?.assetId));
const phaseName = s => ({ LOCAL: "准备获取行情", FETCH: "更新行情", BUILD: "停止旧自动任务", TRAIN: "学习中", QUEUED: "排队等待", PAUSED: "学习已暂停", EXPORT: "保存CSV到项目", APPLY: "保存资料", WAIT_CONFIG: "待配置数据源密钥", WAIT_PUBLICATION: "等待昨日日K发布", WAIT_DATA: "待补行情", FAILED: "本次处理未完成", DONE: "本次处理完成" })[s] || s;

/** 最近实际执行轮的进度、用时与已提交累计计数。 */
export function renderLearningStatus(asset, variantId, job = null, now = Date.now(), interval = job?.interval || "1d", commonModel) {
  const variants = (asset?.variants || []).filter(v => variantId === "all" ? !job?.learning || Object.hasOwn(job.learning, v.variantId) : v.variantId === variantId);
  const processed = variants.reduce((sum, v) => sum + (v.models?.[interval]?.integratedCount || 0), 0);
  const updates = variants.reduce((sum, v) => sum + (v.models?.[interval]?.step || 0), 0);
  const common = commonModel !== undefined;
  const total = common ? commonName(interval) + " · 研究：" + (commonModel?.predictionReady ? `第${commonModel.generation}版，已学习${commonModel.step}次。`
    : commonModel?.status === "INVALID" ? "已失效。" : "待学习。") : `${periodName(interval)}累计处理${processed}次，有效更新${updates}次。`;
  if (!job) return "最近一轮：暂无。" + total;
  const plans = Object.values(job.learning || {});
  const progress = common ? job.learningStage === "fit" ? `已完成${job.completedRounds}轮，已准备${job.prepared}期`
    : job.total ? `已准备${job.prepared}/${job.total}期` : "期数准备中"
    : plans.length ? `已处理${plans.reduce((sum, p) => sum + (p.completedCount || 0), 0)}/${plans.reduce((sum, p) => sum + (p.totalCount || 0), 0)}期` : "期数准备中";
  const seconds = Math.floor(learningElapsed(job, now) / 1000), duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
  return `最近一轮：第${job.roundNumber || 1}／${job.roundCount || 1}轮，${progress}，用时 ${duration}${job.timerIncomplete ? "（升级前用时未记录）" : ""}。` + total;
}

export function learningElapsed(job, now = Date.now()) {
  return (job?.elapsedMs || 0) + (job?.phase === "TRAIN" && job.runningSince != null ? Math.max(0, now - job.runningSince) : 0);
}
export function latestLearningRound(jobs) {
  const rounds = jobs.filter(j => j.type === "learn");
  return rounds.filter(j => j.executionStartedAt != null).sort((a, b) => b.executionStartedAt - a.executionStartedAt)[0]
    || rounds.find(j => j.timerIncomplete && j.learning) || null;
}
export function renderLearningTasks(jobs, assets) {
  const priority = j => j.phase === "TRAIN" || j.phase === "PAUSED" && j.resumePhase === "TRAIN" ? 0 : 1;
  const rounds = jobs.filter(j => j.type === "learn" && ["TRAIN", "QUEUED", "PAUSED"].includes(j.phase)).sort((a, b) => priority(a) - priority(b) || a.startedAt - b.startedAt || a.submissionOrder - b.submissionOrder || (a.groupId === b.groupId ? a.roundNumber - b.roundNumber : 0));
  if (!rounds.length) return "<p>暂无学习任务。</p>";
  const date = ms => ms == null ? "尚无" : new Date(ms).toISOString().slice(0, 10);
  return `<p>执行${rounds.filter(j => j.phase === "TRAIN").length}轮 · 排队${rounds.filter(j => j.phase === "QUEUED").length}轮 · 暂停${rounds.filter(j => j.phase === "PAUSED").length}轮</p><table><thead><tr><th>品种／组合</th><th>周期／范围</th><th>轮次</th><th>状态</th></tr></thead><tbody>${rounds.map(j => {
    const asset = assets.find(a => a.assetId === j.assetId), variant = asset?.variants.find(v => v.variantId === j.variantId);
    const source = commonScope(j) ? commonName(j.interval) + " · 研究<br />" + j.sources.map(s => {
      const a = assets.find(a => a.assetId === s.assetId), v = a?.variants.find(v => v.variantId === s.variantId);
      return escapeHtml((a?.name || s.assetId) + " · " + (v ? genderName(v) : s.variantId));
    }).join("<br />") : escapeHtml(asset?.name || j.assetId) + "<br />" + escapeHtml(j.variantId === "all" ? "全部有效组合" : variant ? genderName(variant) : j.variantId);
    return `<tr><td>${source}</td><td>${periodName(j.interval)}：${date(j.from)}—${date(j.to == null ? null : j.to - 86400000)}</td><td>第${j.roundNumber || 1}／${j.roundCount || 1}轮</td><td>${escapeHtml(phaseName(j.phase))}${j.migrationNote ? "<br />" + escapeHtml(j.migrationNote) : ""}</td></tr>`;
  }).join("")}</tbody></table>`;
}
const predictionName = p => ({ BIG_UP: "大涨", UP: "涨", BIG_DOWN: "大跌", DOWN: "跌" })[p.predictionClass]
  || (p.direction ? p.direction > 0 ? "涨" : "跌" : "无主导");
export function predictionTitle(result) {
  const status = { UNTRAINED: "待学习", UNAVAILABLE: "不可用", LOADING: "计算中" }[result.displayKind];
  return "预测结果：" + (status || (result.rows?.length ? predictionName(result.rows.at(-1)) : "请选择日期"));
}

function relationItem(c, common = false) {
  const family = c.family === "timing-use" ? "喜忌应期作用" : "其他命理关系";
  const benefit = ({1:"有利","-1":"不利",0:"待定"})[c.benefitSign];
  const direction = c.value > 0 ? "此关系在当前样本中偏向上涨" : c.value < 0 ? "此关系在当前样本中偏向下跌"
    : c.trainedDays > 0 ? "已有学习记录，本次贡献为0" : "尚无学习记录，本次贡献为0";
  return `<li>${common ? "" : "<strong>" + escapeHtml(c.rank) + "</strong>｜"}${family}：${escapeHtml(c.text)}<p class="muted">归类：${escapeHtml(benefit)} · ${escapeHtml(c.status)}${c.timingStatus ? " · " + escapeHtml(c.timingStatus) : ""} · ${direction} · 贡献${number(c.value)} · ${`本周期有效学习${c.trainedDays}次`}${c.ranges?.length ? " · 作用段：" + c.ranges.map(r => escapeHtml(new Date(r.startMs).toISOString().slice(0,10) + "—" + new Date(r.endMs).toISOString().slice(0,10))).join("、") : ""}</p>${common ? "" : `<details><summary>支持的命理关系</summary><ul>${c.support.map(s => `<li>${escapeHtml(s)}</li>`).join("")}</ul></details>`}</li>`;
}

export function renderPrediction(result) {
  const kind = result.displayKind || "FROZEN", common = commonScope(result);
  const sections = result.analysis?.sections || [], active = sections.find(s => s.scopeId === result.analysis?.activeScopeId);
  const patterns = (sections.find(s => s.title === "格局")?.conclusions || []).flatMap(c => c.text.split("\n")).map(line => {
    const [name, detail] = line.replace(/。$/, "").split("：");
    const state = detail?.replace(/^取格已确认；/, "");
    return state && !["已核成立", "已有成格依据"].includes(state) ? `${name}（${state}）` : name;
  });
  // 只压缩共用结论的既有显示格式，不重新判格或匹配喜忌。
  const usefulConclusions = sections.find(s => s.title === "喜忌")?.conclusions || [];
  const uses = usefulConclusions.flatMap(c => {
    const match = c.text.match(/^[^：]+：(.+?)为(?:优先|其次|再次)?(相助取用|应取|辅助|忌神|风险涉及)（/);
    return match ? [{ object: match[1], role: match[2], note: [c.text.includes("另有备选条件") ? "含备选" : c.text.includes("备选方向") ? "备选" : "", c.text.includes("分歧") ? "有分歧" : ""].filter(Boolean).join("、") }] : [];
  });
  const names = roles => [...new Set(uses.filter(r => roles.includes(r.role)).map(r => r.object + (r.note ? `（${r.note}）` : "")))].join("、");
  const risks = names(["风险涉及"]);
  const timing = (active?.conclusions || []).filter(c => c.kind === "timing-use").map(c => c.text.replace(/^.*?的逐字喜忌作用：/, "")).join("；");
  const analysis = sections.length ? `<p>格局：${escapeHtml([...new Set(patterns)].join("；") || "未确定")}-喜用：${escapeHtml(names(["相助取用", "应取", "辅助"]) || "未确定")}；忌神：${escapeHtml(names(["忌神"]) || "未确定")}${risks ? `（风险：${escapeHtml(risks)}）` : ""}${uses.length && usefulConclusions.some(c => c.status === "暂不能确定") ? "；部分取用未定" : ""}</p><p>应期喜忌：${escapeHtml(timing || "未确定")}</p>` : "";
  const preferredCount = (active?.conclusions || []).filter(c => c.kind === "timing-use").reduce((sum,c) => sum+c.relations.length,0);
  const ordinaryCount = (active?.conclusions || []).filter(c => c.kind !== "timing-use").reduce((sum,c) => sum+c.relations.length,0);
  const currentCount = active ? `<p>当前选段命理关系${preferredCount+ordinaryCount}项：喜忌应期作用${preferredCount}项，其他命理关系${ordinaryCount}项。</p>` : "";
  if (["UNTRAINED", "UNAVAILABLE", "LOADING"].includes(kind)) return analysis + `<p>${escapeHtml(result.reason || "")}</p>` + currentCount;
  const p = result.rows.at(-1);
  if (!p) return analysis + `<p>${escapeHtml(result.reason || "")}</p>` + currentCount;
  const current = p.contributions.filter(c => c.present === true);
  const sides = [["上涨", current.filter(c => c.value > 0)], ["下跌", current.filter(c => c.value < 0)]];
  const roles = rows => (common ? "" : ["主要关系","补充关系","一般关系"].map(role => `${role}${rows.filter(c => c.rank === role).length}项，贡献${number(rows.filter(c => c.rank === role).reduce((sum,c) => sum+c.value,0))}`).join(" · ") + "<br />") + [["喜忌应期作用",true],["其他命理关系",false]].map(([name,preferred]) => {
      const subset = rows.filter(c => (c.family === "timing-use") === preferred);
      return `${name}${subset.length}项，贡献${number(subset.reduce((sum,c) => sum+c.value,0))}`;
    }).join(" · ");
  return `${analysis}${currentCount}
    ${common ? `<p>${escapeHtml(result.reason)}${p.magnitudeStatus === "UNDETERMINED" ? " 程度待定。" : ""}</p>` : ""}
    <p>正贡献合计 ${number(p.favorable)} · 负贡献合计 ${number(p.unfavorable)} · 模型基准 ${number(p.baseValue)} · 模型上涨概率 ${percent(p.p)}</p>
    <p>${common ? "整期学习贡献：相同的共用作用合计一次。" : "整期学习贡献：下列项数为学习特征项数；命理主次按各项作用段原判断保留。未出现关系不另记单项贡献，已包含在模型基准中。"}</p>
    <div class="sides">${sides.map(([name, rows]) => `<article><h3>${name}贡献（共${rows.length}项）</h3><ul>${rows.slice(0, 3).map(c => relationItem(c, common)).join("") || "<li>暂无非零贡献</li>"}</ul>${rows.length > 3 ? `<details><summary>展开其余${rows.length - 3}项（合计贡献${number(rows.slice(3).reduce((sum, c) => sum + c.value, 0))}）</summary><ul>${rows.slice(3).map(c => relationItem(c, common)).join("")}</ul></details>` : ""}<p class="muted">${roles(rows)}</p></article>`).join("")}</div>
    ${current.some(c => c.value === 0) ? `<details><summary>本期零贡献关系</summary><ul>${current.filter(c => c.value === 0).map(c => relationItem(c, common)).join("")}</ul></details>` : ""}
    `;
}


export function renderAccuracy(result) {
  const m = result.metrics || {}, rows = result.rows || [];
  const source = result.modelSource, common = commonScope(source);
  const interval = result.interval || "1d";
  const evaluated = Math.round((m.eligible || 0) * (m.coverage || 0));
  const correct = Math.round(evaluated * (m.accuracy || 0));
  const outcome = r => common && r.reason ? escapeHtml(r.reason) : !r.actual ? "待实绩" : r.actual.y === null ? "平盘，不计" : !r.featureCount ? "无有效预测" : r.direction === 0 ? "无方向，不计" : Number(r.direction > 0) === r.actual.y ? "正确" : "错误";
  return `<div class="metric-row"><span>准确率 ${percent(m.accuracy)}</span><span>已评价 ${evaluated}期</span><span>正确 ${correct}期</span><span>错误 ${evaluated - correct}期</span>${common ? `<span>覆盖率 ${percent(m.coverage)}</span><span>未出方向 ${m.undirected}期</span>` : ""}</div>
    <p class="muted">模型来源：${common ? escapeHtml(source.assetName) + " · 研究" : `${escapeHtml(source?.assetName)} · ${escapeHtml(source?.dataSource)} · ${source?.variant ? escapeHtml(genderName(source.variant)) : ""} · ${periodName(source?.interval) || "暂无"}模型`}<br />预测目标：${escapeHtml(result.assetName)} · ${escapeHtml(result.dataSource)} · ${result.variant ? escapeHtml(genderName(result.variant)) : ""} · ${periodName(interval)}K · ${escapeHtml(result.from)}—${escapeHtml(result.to)}<br />模型版本${result.model?.generation ?? "暂无"} · 来源模型已学习${result.model?.step ?? 0}次 · 最近有效更新日期：${stamp(result.model?.lastTrainedSession)}。当前已学习模型复核，含已学历史，不代表当时预测；不触发学习。</p>
    ${!rows.length ? "<p>所选范围暂无已结束的核对期次。</p>" : ""}
    <details><summary>逐期核对（${rows.length}期）</summary>
      <p class="muted">无方向${(m.eligible || 0) - evaluated} · 平盘${m.flat || 0} · 待实绩${m.missing || 0} · 无有效预测${m.empty || 0}；以上不计准确率。</p>
      <div class="accuracy-rows"><table><thead><tr><th>日期</th><th>模型预测</th><th>实际涨跌</th><th>结果</th></tr></thead><tbody>${rows.map(r => `<tr><td>${escapeHtml(r.day)}${interval !== "1d" ? "—" + new Date(r.endMs - 1).toISOString().slice(0, 10) : ""}</td><td>${r.direction > 0 ? "上涨" : r.direction < 0 ? "下跌" : "无方向"}</td><td>${!r.actual ? "待实绩" : `${r.actual.y === null ? "平盘" : r.actual.y === 1 ? "上涨" : "下跌"}（${percent(r.actual.change)}）`}</td><td>${outcome(r)}</td></tr>`).join("") || '<tr><td colspan="4">暂无记录</td></tr>'}</tbody></table></div>
    </details>`;
}

/** 框架时间只表示公历日期，行情窗口始终保留原毫秒。 */
export function chartDay(time) {
  if (typeof time === "string" && /^\d{4}-\d{2}-\d{2}$/.test(time)) return time;
  if (time && typeof time === "object" && [time.year, time.month, time.day].every(Number.isInteger)) return [String(time.year).padStart(4, "0"), String(time.month).padStart(2, "0"), String(time.day).padStart(2, "0")].join("-");
  return null;
}
const barDay = (bar, interval) => interval !== "1d" ? new Date(bar.startMs).toISOString().slice(0, 10) : bar.calendarDay;
const barIdentity = b => JSON.stringify([b.calendarDay || null, b.startMs, b.endMs, b.open, b.high, b.low, b.close, b.volume, b.complete ?? null, b.dayCount ?? null]);

export function createMarketChart({ library, canvas, info, status, onSelect }) {
  let chart = library.createChart(canvas, {
    autoSize: true, layout: { background: { color: "#141416" }, textColor: "#d9d9dc" },
    grid: { vertLines: { color: "#252529" }, horzLines: { color: "#252529" } },
    rightPriceScale: { borderColor: "#343438", scaleMargins: { top: .11, bottom: .04 } },
    timeScale: { borderColor: "#343438", timeVisible: false, secondsVisible: false },
    crosshair: { mode: library.CrosshairMode.Normal, vertLine: { labelBackgroundColor: "#d0d0d0" } },
    localization: { locale: "zh-CN", timeFormatter: chartDay },
  });
  let series = chart.addSeries(library.CandlestickSeries, { upColor: "#26a69a", downColor: "#ef5350", wickUpColor: "#26a69a", wickDownColor: "#ef5350", borderVisible: false, priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "custom", formatter: number, minMove: 1e-8 } });
  let marker = library.createSeriesMarkers(series, []), bars = new Map(), selected = null, interval = "1d", signature = null, view = null;
  function hud(bar) {
    if (!bar) { info.innerHTML = ""; return; }
    info.innerHTML = `<p>开 ${number(bar.open)} · 高 ${number(bar.high)} · 低 ${number(bar.low)} · 收 ${number(bar.close)} · 成交量 ${number(bar.volume)}</p>`;
  }
  const eventBar = event => event?.seriesData?.has(series) ? bars.get(chartDay(event.time)) : null;
  const click = event => { const bar = eventBar(event); if (bar) onSelect(bar); };
  const hover = event => hud(eventBar(event) || selected);
  chart.subscribeClick(click); chart.subscribeCrosshairMove(hover);
  return {
    scaleText(scale) { chart.applyOptions({ layout: { fontSize: 12 * scale } }); },
    update(next, nextInterval, nextView) {
      const changedView = view !== nextView, nextSignature = JSON.stringify(next);
      interval = nextInterval;
      if (!changedView && signature === nextSignature) return;
      const range = !changedView && bars.size ? chart.timeScale().getVisibleRange() : null;
      bars = new Map(next.map(b => [barDay(b, interval), b]));
      const data = [...bars].sort(([a], [b]) => a.localeCompare(b)).map(([time, b]) => ({ time, open: b.open, high: b.high, low: b.low, close: b.close }));
      series.setData(data); signature = nextSignature; view = nextView;
      if (!data.length) { selected = null; marker.setMarkers([]); hud(null); status.textContent = "所选范围暂无已下载行情。"; return; }
      status.textContent = "点击K线锁定上方排盘；移动十字光标只查看行情。";
      const from = range && chartDay(range.from), to = range && chartDay(range.to);
      if (from && to && to >= data[0].time && from <= data.at(-1).time) chart.timeScale().setVisibleRange({ from: from > data[0].time ? from : data[0].time, to: to < data.at(-1).time ? to : data.at(-1).time });
      else chart.timeScale().fitContent();
    },
    select(bar) {
      selected = bar;
      marker.setMarkers(bar ? [{ time: barDay(bar, interval), position: "aboveBar", color: "#e4bc72", shape: "arrowDown", text: "已选 " + barDay(bar, interval) }] : []); hud(bar);
    },
    dispose() { chart.unsubscribeClick(click); chart.unsubscribeCrosshairMove(hover); marker.detach(); marker = null; chart.remove(); chart = null; series = null; bars.clear(); },
  };
}

export function renderDirection(item) {
  if (!item) return '<span>待计算</span>';
  if (item.direction) {
    const big = ["BIG_UP", "BIG_DOWN"].includes(item.predictionClass), name = big ? item.direction > 0 ? "大涨" : "大跌" : item.direction > 0 ? "上涨" : "下跌";
    return `<span class="${item.direction > 0 ? "up" : "down"}${big ? " big" : ""}" title="预测${name}" aria-label="预测${name}">${item.direction > 0 ? "↑" : "↓"}</span>`;
  }
  return '<span title="' + escapeHtml(item.reason || '') + '">' + (item.direction === 0 ? '无主导' : item.kind === 'UNTRAINED' ? '待学习' : item.kind === 'ERROR' ? '计算失败' : '不可推演') + '</span>';
}

export function keepPagePosition(render, viewport = window) {
  const x = viewport.scrollX, y = viewport.scrollY;
  render(); viewport.scrollTo({ left: x, top: y, behavior: "instant" });
}

function startPage() {
  const el = id => document.getElementById(id), form = el("market-asset-form");
  const state = { assets: [], dataSources: [], previewSource: null, signature: "", request: 0, preferred: null, busy: false, bars: [], jobs: [], calendarReady: false, verificationRequest: 0, verificationAbort: null, serviceVersion: null, view: null, pair: null, segmentFrom: null, appliedRange: null, chart: null, resultSignature: null, context: null, selection: null, directionKeys: new Map(), directionAborts: new Map(), directions: new Map(), learningCards: [], learningInitialized: false };
  const version = m => JSON.stringify([m?.generation ?? null, m?.status ?? null, m?.resultComplete ?? null, m?.publicationRevision ?? 0, m?.predictionReady ?? false]);
  const predictionScope = () => el("market-model-scope").value;
  const selectedModel = (interval = state.selection?.interval || el("market-period").value) => predictionScope() === "common" ? state.commonModels?.[interval]
    : analysisAsset(current()) ? current().variants.find(v => v.variantId === el("market-variant").value)?.models?.[interval] ?? null : null;
  const displayKey = (interval = state.selection?.interval || el("market-period").value) => JSON.stringify([state.serviceVersion, predictionScope(), current()?.assetId, el("market-variant").value, interval, version(selectedModel(interval))]);
  const matchesModel = (key, model, interval, scope = "dedicated") => scope === predictionScope() && key === displayKey(interval) && version(model) === version(selectedModel(interval));
  const accuracySelection = id => {
    if (!el(id).value) return null;
    const value = JSON.parse(el(id).value);
    if (id === "market-accuracy-model" && commonScope(value)) return value;
    const [assetId, variantId, interval] = value, asset = state.assets.find(a => a.assetId === assetId);
    return { asset, variant: asset?.variants.find(v => v.variantId === variantId), interval };
  };
  const accuracyModel = source => commonScope(source) ? state.commonModels?.[source.interval] : source?.variant?.models?.[source.interval];
  const accuracySourceReady = source => Boolean((commonScope(source) ? state.commonReady : source?.variant?.ready)
    && accuracyModel(source)?.predictionReady === true && accuracyModel(source).lastTrainedSession != null);
  const accuracyKey = () => {
    const source = accuracySelection("market-accuracy-model"), target = accuracySelection("market-accuracy-asset");
    const { variants, ...asset } = target?.asset || {}, { models, ...variant } = target?.variant || {};
    const updates = state.jobs.filter(j => j.assetId === (target?.asset?.dataAssetId || target?.asset?.assetId) && j.type === "update")
      .map(j => [j.id, j.phase, j.updatedAt ?? null, j.completedDataAt ?? null]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    return JSON.stringify([state.serviceVersion, el("market-accuracy-model").value, el("market-accuracy-asset").value,
      version(accuracyModel(source)), accuracySourceReady(source), asset, variant, updates,
      el("market-accuracy-period").value, el("market-accuracy-from").value, el("market-accuracy-to").value]);
  };
  const modelKeys = () => ({ prediction: displayKey(), accuracy: accuracyKey(), directions: Object.fromEntries(periods.map(i => [i, displayKey(i)])) });
  let accuracyAbort = null, accuracyBackendReady = false, accuracyInitialized = false, dedicatedAccuracyPeriod = null, deletingAllLearning = false, cleaningLearning = false, learningRevision = 0;
  function syncAccuracyPeriod() {
    const source = accuracySelection("market-accuracy-model"), field = el("market-accuracy-period");
    if (commonScope(source)) {
      dedicatedAccuracyPeriod ??= field.value;
      field.value = source.interval; field.disabled = true;
    } else {
      if (dedicatedAccuracyPeriod !== null) field.value = dedicatedAccuracyPeriod;
      dedicatedAccuracyPeriod = null; field.disabled = false;
    }
  }
  const applyMarketScale = () => {
    const scale = document.documentElement.clientWidth / 1320;
    document.querySelector(".shell.market").style.setProperty("--market-scale", String(scale));
    state.chart?.scaleText(scale);
  };
  let scaleFrame = null;
  const resizeMarketScale = () => {
    if (scaleFrame !== null) cancelAnimationFrame(scaleFrame);
    scaleFrame = requestAnimationFrame(() => { scaleFrame = null; applyMarketScale(); });
  };
  applyMarketScale(); window.addEventListener("resize", resizeMarketScale);
  function showPrediction(result) {
    const title = el("market-prediction-title"), p = result.rows?.at(-1);
    title.textContent = predictionTitle(result);
    title.className = p?.direction > 0 ? "up" : p?.direction < 0 ? "down" : "";
    el("market-result").innerHTML = renderPrediction(result);
    if (result.displayKind === "UNAVAILABLE" && result.reason) notify(result.reason);
  }
  function accuracyButton() {
    el("market-accuracy-button").disabled = !accuracyBackendReady || !accuracySourceReady(accuracySelection("market-accuracy-model"))
      || !accuracySelection("market-accuracy-asset")?.variant?.ready || Boolean(accuracyAbort);
  }
  function accuracyOptions() {
    const sources = [], targets = [];
    for (const asset of state.assets) for (const variant of asset.variants) {
      const label = `${asset.name} · ${asset.dataSource} · ${genderName(variant)}`;
      targets.push({ value: JSON.stringify([asset.assetId, variant.variantId]), label: label + (variant.ready ? "" : "（资料待补）"), disabled: !variant.ready });
      for (const interval of periods) {
        const model = variant.models?.[interval]; if (!model) continue;
        const ready = accuracySourceReady({ variant, interval });
        const status = !variant.ready ? "资料待补" : ({ BUILDING: "学习中", INVALID: "已失效", PAUSED: "已暂停", STOPPED: "已停止", READY: "暂不可用" })[model.status] || "暂不可用";
        sources.push({ value: JSON.stringify([asset.assetId, variant.variantId, interval]), label: `${asset.name} · ${periodName(interval)}模型 · ${asset.dataSource} · ${genderName(variant)}${ready ? "" : `（${status}）`}`, disabled: !ready });
      }
    }
    if (state.commonReady) for (const interval of periods) {
      const model = state.commonModels[interval];
      sources.push({ value: JSON.stringify({ modelScope: "common", interval }), disabled: !model.predictionReady,
        label: commonName(interval) + " · 研究" + (model.predictionReady ? "" : model.status === "INVALID" ? "（已失效）" : "（待学习）") });
    }
    for (const [id, placeholder, choices] of [["market-accuracy-model", "请选择可用模型", sources], ["market-accuracy-asset", "请选择预测品种", targets]]) {
      const node = el(id), previous = node.value;
      const html = `<option value="">${placeholder}</option>` + choices.map(c => `<option value="${escapeHtml(c.value)}"${c.disabled ? " disabled" : ""}>${escapeHtml(c.label)}</option>`).join("");
      if (node.innerHTML !== html) node.innerHTML = html;
      node.value = choices.some(c => c.value === previous) ? previous : "";
    }
    const asset = current(), variant = asset?.variants.find(v => v.variantId === el("market-variant").value);
    if (!accuracyInitialized && analysisAsset(asset) && variant) {
      accuracyInitialized = true;
      if (variant.ready) el("market-accuracy-asset").value = JSON.stringify([asset.assetId, variant.variantId]);
      const value = JSON.stringify([asset.assetId, variant.variantId, el("market-accuracy-period").value]);
      if (sources.some(c => c.value === value && !c.disabled)) el("market-accuracy-model").value = value;
    }
    syncAccuracyPeriod(); accuracyButton();
  }
  function resetAccuracy() {
    accuracyAbort?.abort(); accuracyAbort = null;
    accuracyButton();
    el("market-accuracy").innerHTML = "";
    el("market-accuracy-status").textContent = "请选择范围，点击开始核对。";
  }
  function clearDirections(interval) {
    state.directionAborts.get(interval)?.abort(); state.directionAborts.delete(interval); state.directionKeys.delete(interval);
    for (const key of state.directions.keys()) if (key.startsWith(interval + ":")) state.directions.delete(key);
  }
  function invalidateModel(previous) {
    if (!state.signature) return false;
    if (previous.accuracy !== accuracyKey()) resetAccuracy();
    for (const interval of periods) if (previous.directions[interval] !== displayKey(interval)) clearDirections(interval);
    paintDirections();
    if (previous.prediction === displayKey()) { if (state.pair) void loadDirections(state.pair.data); return false; }
    ++state.verificationRequest; state.verificationAbort?.abort(); state.pair = null;
    showPrediction({ displayKind: "LOADING" }); return true;
  }
  async function runAccuracy() {
    if (accuracyAbort) return;
    resetAccuracy();
    const from = el("market-accuracy-from").value, to = el("market-accuracy-to").value;
    if (!from || !to || from > to) { el("market-accuracy-status").textContent = "请选择有效的核对起止日期。"; return; }
    if (!accuracyBackendReady) { el("market-accuracy-status").textContent = reloadMessage; return; }
    const source = accuracySelection("market-accuracy-model"), target = accuracySelection("market-accuracy-asset");
    if (!accuracySourceReady(source) || !target?.variant?.ready) { el("market-accuracy-status").textContent = "请选择可用模型及资料齐全的预测品种。"; return; }
    const controller = new AbortController(); accuracyAbort = controller;
    const interval = el("market-accuracy-period").value, contextKey = accuracyKey(), sourceVersion = version(accuracyModel(source));
    const common = commonScope(source), sourceIds = common ? null : [source.asset.assetId, source.variant.variantId, source.interval];
    const targetIds = [target.asset.assetId, target.variant.variantId, interval];
    const p = new URLSearchParams({ assetId: targetIds[0], variantId: targetIds[1], interval, sourceInterval: source.interval,
      ...(common ? { modelScope: "common" } : { sourceAssetId: sourceIds[0], sourceVariantId: sourceIds[1] }),
      from: Date.parse(from + "T00:00:00Z"), to: Date.parse(to + "T00:00:00Z") + 86400000 });
    accuracyButton();
    el("market-accuracy-status").textContent = "正在使用已学习模型核对……";
    try {
      const response = await fetch(`/api/market/accuracy?${p}`, { signal: controller.signal });
      const value = await response.json();
      if (accuracyAbort !== controller || controller.signal.aborted) return;
      if (contextKey !== accuracyKey()) { resetAccuracy(); return; }
      if (!response.ok || !value.ok) throw new Error(value.error === "接口不存在。" ? "后台尚未加载准确率核对，请重新启动项目并刷新页面。" : value.error || "准确率核对未完成。");
      const data = value.data;
      if (!data?.modelSource) throw new Error("后台尚未加载交叉核对，请重新启动项目并刷新页面。");
      const sameSource = common ? commonScope(data.modelSource) && data.modelSource.interval === source.interval
        : !commonScope(data.modelSource) && [data.modelSource.assetId, data.modelSource.variantId, data.modelSource.interval].every((v, i) => v === sourceIds[i]);
      if (![data.assetId, data.variantId, data.interval].every((v, i) => v === targetIds[i])
        || !sameSource
        || data.from !== from || data.to !== to || version(data.model) !== sourceVersion) throw new Error("核对结果与所选模型、品种或日期不一致，请重新核对。");
      el("market-accuracy").innerHTML = renderAccuracy(value.data);
      el("market-accuracy-status").textContent = "核对完成。";
    } catch (error) {
      if (accuracyAbort !== controller || controller.signal.aborted) return;
      if (contextKey !== accuracyKey()) { resetAccuracy(); return; }
      el("market-accuracy-status").textContent = error.message;
    }
    finally { if (accuracyAbort === controller) { accuracyAbort = null; accuracyButton(); } }
  }
  const notify = text => { el("market-notice").textContent = text; };
  const current = () => state.previewSource ? state.dataSources.find(a => a.assetId === state.previewSource)
    : state.assets.find(a => a.assetId === el("market-asset").value);
  const api = async (route, body, signal) => {
    if (route !== "status" && !state.calendarReady) throw new Error(reloadMessage);
    const r = await fetch(`/api/market/${route}`, { ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), signal });
    const value = await r.json(); if (!r.ok || !value.ok) throw new Error(value.error || "请求未完成。"); return value.data;
  };
  const download = { ready: false, results: [], search: 0, markup: "", submitting: false, active: null, chartRevision: 0 };
  const dateText = ms => new Date(ms).toISOString().slice(0, 10);
  const downloadNote = text => { el("market-data-notice").textContent = text; };
  const dataCategory = () => el("market-data-category").value;
  const assetLastDay = (asset, interval) => {
    const category = interval === "1d" && downloadCategory(asset?.dataAssetId ? { ...asset, assetId: asset.dataAssetId } : asset);
    return category ? dateText(downloadDayLimit(category) - 86400000) : lastDay;
  };
  function renderDownloadOptions() {
    const category = dataCategory(), select = el("market-data-instrument");
    const existing = state.dataSources.filter(a => builtinBtc(a.assetId) ? category === "crypto" : downloadCategory(a) === category);
    const ids = new Set(existing.map(a => a.assetId));
    const option = (value, a, market) => {
      const text = [a.name, a.symbol, market, a.quoteCurrency, a.source || a.dataSource, a.tradingStatus].filter(Boolean).join(" · ");
      return `<option value="${escapeHtml(value)}" data-asset-id="${escapeHtml(a.assetId)}">${escapeHtml(text)}</option>`;
    };
    const group = (label, options) => options.length ? `<optgroup label="${label}">${options.join("")}</optgroup>` : "";
    const markup = '<option value="">请选择一条行情</option>'
      + group("已下载行情", existing.map(a => option("asset:" + a.assetId, a, a.type === "crypto" ? a.symbol + "/" + a.quoteCurrency : a.market)))
      + group("新检索结果", download.results.filter(a => !ids.has(a.assetId)).map(a => option(a.instrumentId, a, a.market)));
    if (markup !== download.markup) {
      const selected = select.selectedOptions[0]?.dataset.assetId;
      select.innerHTML = markup; download.markup = markup;
      select.value = Array.from(select.options).find(o => selected && o.dataset.assetId === selected)?.value || "";
    }
    el("market-update").disabled = !download.ready || !select.value || download.submitting || Boolean(download.active);
  }
  function updateDownloadProgress() {
    const active = download.active, job = active && state.jobs.find(j => j.id === active.id);
    if (!job) return null;
    const range = job.count ? `，${dateText(job.firstDataDay)}至${dateText(job.lastDataDay)}共${job.count}根` : "";
    const baseline = job.baselineDay != null ? `。前收基准 ${dateText(job.baselineDay)}` : "";
    const result = { complete: "下载完成", leading: "已取得源可用历史，前部无源记录", empty: "所选范围无可用日K" }[job.downloadResult] || phaseName(job.phase);
    downloadNote(result + range + baseline + (job.error ? "。 " + job.error : "") + (job.notBefore > Date.now() ? " 可重试时间 " + stamp(job.notBefore) : ""));
    if (["LOCAL", "FETCH"].includes(job.phase)) return null;
    download.active = null;
    return job.phase === "DONE" && active.chartRevision === download.chartRevision ? job : null;
  }
  function syncDownloadCategory(initial = false) {
    const category = dataCategory(), last = dateText(downloadDayLimit(category) - 86400000), end = el("market-data-to");
    end.max = last;
    if (initial || end.value > last) end.value = last;
    el("market-data-name").placeholder = { crypto: "Ethereum／ETH", us: "Apple／AAPL", cn: "贵州茅台／600519" }[category];
    el("market-data-source").textContent = {
      crypto: " 来源为 Bitstamp 公开行情。选择原 CMC 资产时仍使用 CMC 历史权限密钥。",
      us: " 来源为 Alpaca 历史 SIP 日K，需要免费模拟账户密钥。",
      cn: " 来源为东方财富公开行情，价格采用不复权口径。"
    }[category];
    el("market-data-config").hidden = category !== "us";
  }
  function resetDownloadSearch() {
    ++download.search; download.results = [];
    el("market-data-instrument").value = "";
    if (!download.active) downloadNote("");
    renderDownloadOptions();
  }
  const query = () => {
    const p = new URLSearchParams({ variantId: el("market-variant").value, interval: el("market-period").value || "1d" });
    if (state.appliedRange?.from) p.set("from", Date.parse(state.appliedRange.from + "T00:00:00Z"));
    if (state.appliedRange?.to) p.set("to", Date.parse(state.appliedRange.to + "T00:00:00Z") + 86400000);
    return p;
  };
  const barsQuery = () => new URLSearchParams({ assetId: current().assetId, variantId: el("market-variant").value, interval: el("market-period").value || "1d",
    ...Object.fromEntries([...query()].filter(([k]) => ["from", "to"].includes(k))) });
  function clearPair(message) {
    keepPagePosition(() => {
      showPrediction({ displayKind: "UNAVAILABLE", reason: message });
      el("market-bazi-panel").textContent = message;
      el("market-segments").innerHTML = "";
      el("market-timeline").innerHTML = "";
    });
  }
  function paintDirections() {
    for (const node of el("market-timeline").querySelectorAll("[data-direction-key]")) {
      node.innerHTML = renderDirection(state.directions.get(node.dataset.directionKey));
    }
  }
  async function loadDirections(data) {
    if (!data.calendar || predictionScope() === "common" && !state.commonReady) return;
    await Promise.all(periods.map(interval => loadPeriodDirections(data, interval)));
  }
  async function loadPeriodDirections(data, interval) {
    const keys = [...new Set(data.calendar.sections.flatMap(s => s.items).map(i => i.forecastKey).filter(k => k?.startsWith(interval + ":")))];
    const modelKey = displayKey(interval), key = JSON.stringify([modelKey, keys]);
    if (key === state.directionKeys.get(interval)) { paintDirections(); return; }
    clearDirections(interval);
    const controller = new AbortController(); state.directionAborts.set(interval, controller); state.directionKeys.set(interval, key); paintDirections();
    const p = new URLSearchParams({ assetId: data.asset.assetId, variantId: data.variant.variantId, day: data.target.referenceDay, interval });
    if (predictionScope() === "common") p.set("modelScope", "common");
    try {
      const response = await fetch(`/api/market/directions?${p}`, { signal: controller.signal });
      if (!response.ok) throw new Error("按钮预测读取失败，请点击查看结果重试。");
      const reader = response.body.getReader(), decoder = new TextDecoder(); let pending = "";
      for (;;) {
        const { value, done } = await reader.read(); pending += decoder.decode(value, { stream: !done });
        const lines = pending.split("\n"); pending = lines.pop();
        if (key !== state.directionKeys.get(interval)) { await reader.cancel(); return; }
        for (const line of lines) if (line.trim()) {
          const item = JSON.parse(line);
          if (!item.key.startsWith(interval + ":") || !keys.includes(item.key) || !matchesModel(modelKey, item, interval, item.modelScope) || item.modelScope === "common" && (item.interval !== interval || item.assetId !== data.asset.assetId || item.variantId !== data.variant.variantId)) { clearDirections(interval); await reader.cancel(); return; }
          state.directions.set(item.key, item);
        }
        paintDirections(); if (done) break;
      }
      for (const item of keys) if (!state.directions.has(item)) state.directions.set(item, { kind: "ERROR", reason: "此日期预测未完成，请点击查看结果重试。" });
      paintDirections();
    } catch (error) {
      if (controller.signal.aborted || key !== state.directionKeys.get(interval)) return;
      for (const item of keys) if (!state.directions.has(item)) state.directions.set(item, { kind: "ERROR", reason: error.message });
      paintDirections(); state.directionKeys.delete(interval);
    }
  }
  function syncChart(data) {
    const bar = data.bar && data.interval === el("market-period").value && state.bars.find(b => barIdentity(b) === barIdentity(data.bar));
    state.chart?.select(bar || null);
  }
  function showPair(data, segmentFrom = null) {
    const at = Date.parse(data.target.referenceDay + "T00:00:00Z");
    let index = data.panels.findIndex(p => p.from === segmentFrom);
    if (index < 0) index = Math.max(0, data.panels.findIndex(p => p.from <= at && p.to > at));
    state.segmentFrom = data.panels[index]?.from ?? null;
    keepPagePosition(() => {
      el("market-segments").innerHTML = data.panels.length > 1 ? data.panels.map((p, i) => `<button type="button" data-segment="${i}" aria-pressed="${i === index}">${new Date(p.from).toISOString().slice(0, 10)}—${new Date(p.to).toISOString().slice(0, 10)} · ${escapeHtml(p.panel.timePillars.find(t => t.stageKey === "luck")?.ganZhi || "童限（未交运）")}</button>`).join("") : "";
      const point = data.panels[index];
      if (point) {
        const r = data.variant.record, birth = resolveMarketBirthClock(r.birthDate, r.birthTime, r.timeZone, r.timeBasis).birthClock.recorded;
        el("market-bazi-panel").innerHTML = '<p class="muted">' + escapeHtml(birthClockText(r)) + "</p>"
          + (!point.panel.timePillars.some(p => p.stageKey === "luck") ? "<p>童限（未交运）</p>" : "") + renderBaziPanel(point.panel, { gender: data.variant.gender, birthRecorded: birth });
      } else el("market-bazi-panel").textContent = data.forecast.reason;
      el("market-timeline").innerHTML = (data.calendar?.sections || []).map(s => renderTimelineSection(s.title, s.items, s.type)).join("");
      for (const row of el("market-timeline").querySelectorAll(".timeline-scroll")) {
        const active = row.querySelector(".active");
        if (active) row.scrollLeft = active.offsetLeft - row.offsetLeft - (row.clientWidth - active.clientWidth) / 2;
      }
      showPrediction({ interval: data.interval, rows: data.forecast.result ? [data.forecast.result] : [], variant: data.variant, model: data.forecast.model, modelScope: data.forecast.modelScope, displayKind: data.forecast.kind, reason: data.forecast.reason, analysis: point?.analysis });
      syncChart(data); paintDirections();
    });
    el("market-bazi-panel").removeAttribute("aria-busy");
    loadDirections(data);
  }
  async function selectDate(day, interval, { bar = null, force = false, segmentFrom = null } = {}) {
    const view = state.context, selection = { day, interval }, request = ++state.verificationRequest;
    state.selection = selection;
    const modelKey = displayKey(interval);
    state.verificationAbort?.abort();
    if (predictionScope() === "common" && !state.commonReady) return clearPair("后台未加载共用模型功能。");
    if (!force && state.pair?.view === view && state.pair.modelKey === modelKey && state.pair.data.target.referenceDay === day && state.pair.data.interval === interval) { showPair(state.pair.data, segmentFrom); return; }
    state.pair = null;
    showPrediction({ displayKind: "LOADING", interval });
    const controller = new AbortController(); state.verificationAbort = controller;
    el("market-bazi-panel").setAttribute("aria-busy", "true");
    const p = new URLSearchParams({ assetId: current().assetId, variantId: el("market-variant").value, interval, day });
    if (predictionScope() === "common") p.set("modelScope", "common");
    try {
      const data = await api(`forecast?${p}`, undefined, controller.signal);
      if (request !== state.verificationRequest || view !== state.context) return;
      if (data.interval !== interval || data.asset.assetId !== current()?.assetId || data.variant.variantId !== el("market-variant").value
        || data.target.referenceDay !== day || !matchesModel(modelKey, data.forecast.model, interval, data.forecast.modelScope)) { el("market-bazi-panel").removeAttribute("aria-busy"); return; }
      if (bar && (!data.bar || barIdentity(bar) !== barIdentity(data.bar))) throw new Error("行情已更新，请点击查看结果。");
      state.pair = { view, data, modelKey }; showPair(data, segmentFrom);
    } catch (error) {
      if (controller.signal.aborted || request !== state.verificationRequest || view !== state.context) return;
      el("market-bazi-panel").removeAttribute("aria-busy");
      clearPair(error.message.includes("接口不存在") ? "后台尚未加载独立日期预测，请重新双击一键启动并刷新页面。" : error.message);
    }
  }
  function selectBar(bar) {
    if (!analysisAsset(current())) return;
    return selectDate(barDay(bar, el("market-period").value), el("market-period").value, { bar });
  }
  async function results(force = false) {
    const asset = current(); if (!asset) return;
    const p = query(), interval = p.get("interval"), context = `${asset.assetId}:${p.get("variantId")}`;
    const view = asset.assetId + ":" + p.toString(), changedView = state.view !== view;
    if (state.context !== context) {
      state.context = context; state.selection = null; state.pair = null; ++state.verificationRequest;
      state.verificationAbort?.abort();
      for (const interval of periods) clearDirections(interval);
    }
    state.view = view;
    el("market-download").disabled = true;
    const request = ++state.request;
    try {
      const bars = await api(`bars?${barsQuery()}`);
      if (request !== state.request || view !== state.view) return;
      state.bars = bars; el("market-download").disabled = !bars.length;
      keepPagePosition(() => {
        state.chart?.update(bars, interval, view);
      });
      if (!analysisAsset(asset)) { clearPair("请命名并保存资产后查看排盘和预测。"); return; }
      const { models, ...variant } = asset.variants.find(v => v.variantId === p.get("variantId"));
      const signature = JSON.stringify([bars, state.selection?.interval || interval, version(models?.[state.selection?.interval || interval]), variant]), changed = signature !== state.resultSignature;
      state.resultSignature = signature;
      if (!state.selection) {
        if (bars.length) await selectBar(bars.at(-1));
        else {
          const r = variant.record;
          const offset = variant.ready ? resolveMarketBirthClock(r.birthDate, r.birthTime, r.timeZone, r.timeBasis).standardOffset : 480;
          await selectDate(new Date(Date.now() + offset * 60000).toISOString().slice(0, 10), interval);
        }
      } else if (force || changed) await selectDate(state.selection.day, state.selection.interval, { force: true, segmentFrom: state.segmentFrom });
      else if (changedView && state.pair) syncChart(state.pair.data);
    } catch (error) {
      if (request !== state.request || view !== state.view) return;
      notify(error.message);
      if (!state.selection) await selectDate(new Date().toISOString().slice(0, 10), interval);
    }
  }
  function variants() {
    const asset = current(), previous = el("market-variant").value;
    const choices = analysisAsset(asset) ? asset.variants : [];
    el("market-variant").innerHTML = choices.map(v => `<option value="${escapeHtml(v.variantId)}">${escapeHtml(genderName(v))}${v.ready ? "" : "（待补）"}</option>`).join("");
    el("market-variant").value = choices.some(v => v.variantId === previous)
      ? previous : (choices.find(v => v.ready) || choices[0])?.variantId || "";
    el("market-from").min = asset?.coverage ? new Date(asset.coverage.from + 86400000).toISOString().slice(0, 10) : "1600-01-01";
    el("market-to").max = assetLastDay(asset, el("market-period").value);
  }
  const unfinishedLearning = () => state.jobs.filter(j => j.type === "learn" && ["TRAIN", "QUEUED", "PAUSED"].includes(j.phase));
  const learningFields = ["scope", "asset", "variant", "period", "from", "to", "rounds"];
  const learningField = (card, field) => card.element.querySelector('[data-learning-field="' + field + '"]');
  const learningNode = (card, name) => card.element.querySelector('[data-learning-' + name + ']');
  const groupLearning = card => unfinishedLearning().filter(j => j.groupId === card.groupId);
  const learningSettings = card => ({ ...Object.fromEntries(learningFields.map(k => [k, learningField(card, k).value])),
    sources: [...learningNode(card, "choices").querySelectorAll("input:checked")].map(input => JSON.parse(input.value)) });
  const jobSettings = job => ({ scope: job.modelScope || "dedicated", sources: job.sources || [], asset: job.assetId, variant: job.variantId,
    period: job.interval, from: dateText(job.from), to: dateText(job.to - 86400000), rounds: String(job.roundCount || 1) });
  const defaultLearningSettings = () => ({ scope: "dedicated", sources: [], asset: analysisAsset(current()) ? current().assetId : state.assets[0]?.assetId, variant: "",
    period: "1d", from: "2021-01-01", to: lastDay, rounds: "1" });
  const sourceValue = ({ assetId, variantId }) => JSON.stringify({ assetId, variantId });
  function renderCommonChoices(card) {
    const choices = new Map();
    for (const a of state.assets) {
      const data = state.dataSources.find(x => x.assetId === (a.dataAssetId || a.assetId)), btc = builtinBtc(data?.assetId);
      const category = btc ? "crypto" : downloadCategory(data);
      if (!category || !a.barCount) continue;
      for (const v of a.variants) if (v.ready && (!btc || v.gender === "female")) {
        const value = sourceValue({ assetId: a.assetId, variantId: v.variantId });
        choices.set(value, { group: category + ":" + data.symbol.toUpperCase(), text: [a.name, a.symbol, a.dataSource, genderName(v)].join(" · ") });
      }
    }
    const selected = new Set(card.settings.sources.map(sourceValue));
    for (const s of card.settings.sources) if (!choices.has(sourceValue(s))) {
      choices.set(sourceValue(s), { group: "", text: (state.assets.find(a => a.assetId === s.assetId)?.name || s.assetId) + "（原组合不可用）" });
    }
    const node = learningNode(card, "choices");
    const markup = [...choices].map(([value, row]) => `<label><input type="checkbox" data-learning-field="source" data-group="${escapeHtml(row.group)}" value="${escapeHtml(value)}" />${escapeHtml(row.text)}</label>`).join("")
      || "<p>暂无行情和出生资料齐全的品种。</p>";
    if (node.dataset.options !== markup) { node.innerHTML = markup; node.dataset.options = markup; }
    for (const input of node.querySelectorAll("input")) input.checked = selected.has(input.value);
  }
  function addLearningCard(settings = defaultLearningSettings(), groupId = null) {
    const element = el("market-learning-template").content.firstElementChild.cloneNode(true);
    const card = { element, settings: { ...settings }, groupId, action: null, request: null };
    state.learningCards.push(card); el("market-learning-cards").append(element);
    return card;
  }
  function learningClock() {
    for (const card of state.learningCards) {
      const jobs = groupLearning(card), task = jobs[0];
      const asset = state.assets.find(a => a.assetId === card.settings.asset);
      const interval = task?.interval || card.settings.period, common = card.settings.scope === "common";
      learningNode(card, "time").textContent = renderLearningStatus(asset, card.settings.variant, latestLearningRound(jobs) || (common ? task : null), Date.now(), interval,
        common ? state.commonModels?.[interval] ?? null : undefined);
    }
  }
  function learningStatus() {
    const pending = deletingAllLearning || state.learningCards.some(card => card.action);
    for (const card of state.learningCards) {
      const asset = state.assets.find(a => a.assetId === card.settings.asset), jobs = groupLearning(card);
      const locked = jobs.length > 0, running = jobs.some(j => ["TRAIN", "QUEUED"].includes(j.phase)), busy = deletingAllLearning || Boolean(card.action);
      const button = card.element.querySelector('[data-learning-action="start"]');
      button.textContent = card.action ? ({ pause: "正在暂停……", resume: "正在继续……", delete: "正在删除……", start: "正在提交……" })[card.action] : running ? "暂停本组" : locked ? "继续本组" : "开始学习";
      const common = card.settings.scope === "common";
      const sourceInputs = [...learningNode(card, "choices").querySelectorAll("input")], selected = sourceInputs.filter(x => x.checked);
      const groups = new Set(selected.map(x => x.dataset.group));
      const sourcesReady = selected.length >= 2 && groups.size === selected.length && !groups.has("");
      button.disabled = busy || !state.calendarReady || (common && !state.commonReady)
        || (!locked && !(common ? sourcesReady : asset?.variants.some(v => v.ready && (!builtinBtc(asset.assetId) || v.gender === "female"))));
      for (const field of learningFields) learningField(card, field).disabled = locked || busy;
      for (const input of sourceInputs) input.disabled = locked || busy || !state.commonReady || (!input.checked && groups.has(input.dataset.group));
      const remove = card.element.querySelector('[data-learning-action="delete"]');
      remove.textContent = card.groupId ? "删除本组全部轮次" : "删除此任务";
      remove.disabled = busy;
      learningNode(card, "tasks").innerHTML = renderLearningTasks(jobs, state.assets);
    }
    el("market-learning-add").disabled = deletingAllLearning || !state.calendarReady;
    el("market-learning-delete-all").disabled = pending || !state.jobs.some(j => j.type === "learn");
    el("market-learning-cleanup").disabled = pending || !state.calendarReady;
    el("market-learning-cleanup").textContent = cleaningLearning ? "正在删除冗余……" : "删除冗余";
    learningClock();
  }
  function learningOptions() {
    const unfinished = unfinishedLearning().sort((a,b) => a.submissionOrder - b.submissionOrder || a.startedAt - b.startedAt);
    for (const card of state.learningCards) {
      const job = groupLearning(card)[0];
      if (job) card.settings = jobSettings(job);
      else if (card.groupId && !card.action) {
        const failed = state.jobs.find(j => j.type === "learn" && j.groupId === card.groupId && j.phase === "FAILED");
        if (failed) learningNode(card, "notice").textContent = failed.error || "学习任务未完成。";
        card.groupId = null;
      }
    }
    for (const job of unfinished) if (!state.learningCards.some(card => card.groupId === job.groupId)) {
      const card = state.learningCards.find(c => c.request?.requestId === job.groupId);
      if (card) { card.groupId = job.groupId; card.request = null; }
      else addLearningCard(jobSettings(job), job.groupId);
    }
    if (!state.learningInitialized) {
      state.learningInitialized = true;
      if (!state.learningCards.length) addLearningCard();
    }
    for (const [index, card] of state.learningCards.entries()) {
      learningNode(card, "title").textContent = "学习任务 " + (index + 1);
      const settings = card.settings, assetInput = learningField(card, "asset"), variantInput = learningField(card, "variant");
      const mode = learningField(card, "scope"), common = settings.scope === "common";
      mode.value = settings.scope; mode.options[1].disabled = !state.commonReady;
      learningNode(card, "mode").hidden = !state.commonReady && !common;
      for (const label of card.element.querySelectorAll("[data-learning-dedicated]")) label.hidden = common;
      learningNode(card, "common").hidden = !common;
      if (common) renderCommonChoices(card);
      const assetOptions = state.assets.map(a => '<option value="' + escapeHtml(a.assetId) + '">' + escapeHtml(a.name) + " · " + escapeHtml(a.dataSource) + "</option>").join("");
      if (assetInput.innerHTML !== assetOptions) assetInput.innerHTML = assetOptions;
      settings.asset = state.assets.some(a => a.assetId === settings.asset) ? settings.asset
        : analysisAsset(current()) ? current().assetId : state.assets[0]?.assetId;
      assetInput.value = settings.asset;
      const asset = state.assets.find(a => a.assetId === settings.asset);
      const choices = (asset?.variants || []).filter(v => !builtinBtc(asset.assetId) || v.gender === "female");
      const variantOptions = (settings.variant === "all" && card.groupId ? '<option value="all">全部有效组合</option>' : "") + choices.map(v => '<option value="' + escapeHtml(v.variantId) + '"' + (v.ready ? "" : " disabled") + ">" + escapeHtml(genderName(v)) + (v.ready ? "" : "（资料待补）") + "</option>").join("");
      if (variantInput.innerHTML !== variantOptions) variantInput.innerHTML = variantOptions;
      if (!(settings.variant === "all" && card.groupId) && !choices.some(v => v.variantId === settings.variant && v.ready)) settings.variant = choices.find(v => v.ready)?.variantId || "";
      variantInput.value = settings.variant;
      for (const field of ["period", "from", "to", "rounds"]) if (learningField(card, field).value !== settings[field]) learningField(card, field).value = settings[field];
      const selectedAssets = common ? settings.sources.map(s => state.assets.find(a => a.assetId === s.assetId)).filter(Boolean) : [asset];
      const minima = selectedAssets.map(a => a?.coverage ? dateText(a.coverage.from + 86400000) : "1600-01-01").sort();
      const maxima = selectedAssets.map(a => assetLastDay(a, settings.period)).sort();
      learningField(card, "from").min = minima.at(-1) || "1600-01-01";
      learningField(card, "to").max = maxima[0] || lastDay;
    }
    learningStatus();
  }
  function removeLearningCard(card) {
    card.element.remove(); state.learningCards = state.learningCards.filter(c => c !== card);
    if (!state.learningCards.length) addLearningCard();
  }
  async function learningOperation(action, card = null) {
    if (deletingAllLearning || (card ? card.action : state.learningCards.some(c => c.action))) return;
    const groupId = card?.groupId;
    if (card) card.action = action; else deletingAllLearning = true;
    ++learningRevision; learningStatus();
    const message = text => { if (card) learningNode(card, "notice").textContent = text; else notify(text); };
    message(action === "pause" ? "正在暂停……" : action === "resume" ? "正在继续……" : "正在删除学习任务……");
    try {
      const result = await api("learning-control", { action, ...(card ? { groupId } : { all: true }) });
      state.jobs = [...state.jobs.filter(j => j.type !== "learn" || card && j.groupId !== groupId), ...result.jobs.filter(j => !card || j.groupId === groupId)];
      const previousKey = modelKeys();
      for (const metadata of result.models) for (const asset of state.assets) {
        const variant = asset.variants.find(v => v.variantId === metadata.variantId);
        if (!variant) continue;
        const model = variant.models?.[metadata.interval];
        if (model?.generation === metadata.generation) Object.assign(model, metadata);
      }
      invalidateModel(previousKey);
      if (action === "delete") {
        if (card) removeLearningCard(card);
        else for (const target of [...state.learningCards]) if (target.groupId) removeLearningCard(target);
      }
      const common = card?.settings.scope === "common";
      message(action === "pause" ? (common ? "共用学习已暂停，已发布共用模型保留。" : "学习已暂停，已提交经验可正常使用。")
        : action === "resume" ? "已继续原学习任务。"
        : common ? "本任务候选已删除，已发布共用模型保留。" : "已删除" + result.deletedCount + "条学习任务，已学经验保留。");
    } catch (error) { message(error.message); }
    finally {
      ++learningRevision;
      if (card) card.action = null; else deletingAllLearning = false;
      learningOptions(); void status(true, false);
    }
  }
  async function cleanupLearning() {
    if(deletingAllLearning||state.learningCards.some(card=>card.action))return;
    deletingAllLearning=true;cleaningLearning=true;++learningRevision;learningStatus();notify("正在删除冗余……");
    try {
      const result=await api("learning-control",{action:"cleanup",all:true});
      notify(`已删除${result.predictions}份历史预测档案、${result.models}份旧模型、${result.samples}条冗余样本；保留${result.retainedModels}份最新模型，已学经验保持。`);
    } catch(error) { notify(error.message); }
    finally { ++learningRevision;deletingAllLearning=false;cleaningLearning=false;learningOptions();void status(true,false); }
  }
  async function startLearning(card) {
    if (card.action || deletingAllLearning) return;
    const jobs = groupLearning(card);
    if (jobs.some(j => ["TRAIN", "QUEUED"].includes(j.phase))) return learningOperation("pause", card);
    if (jobs.some(j => j.phase === "PAUSED")) return learningOperation("resume", card);
    const message = text => { learningNode(card, "notice").textContent = text; };
    const settings = learningSettings(card);
    if (!settings.from || !settings.to) { message("请选择学习起止日期。"); return; }
    const rounds = Number(settings.rounds);
    if (!Number.isSafeInteger(rounds) || rounds <= 0) { message("学习轮数必须为正整数。"); return; }
    const common = settings.scope === "common";
    if (common && (!state.commonReady || settings.sources.length < 2)) { message("请选择至少两个独立品种的出生组合。"); return; }
    const payload = { interval: settings.period || "1d",
      ...(common ? { modelScope: "common", sources: settings.sources } : { assetId: settings.asset, variantId: settings.variant }),
      from: Date.parse(settings.from + "T00:00:00Z"), to: Date.parse(settings.to + "T00:00:00Z") + 86400000, rounds };
    const identity = JSON.stringify(payload);
    if (!card.request || card.request.settings !== identity) card.request = { settings: identity, requestId: crypto.randomUUID() };
    ++learningRevision; card.action = "start"; learningStatus(); message("正在提交学习任务……");
    try {
      const result = await api("learn", { ...payload, requestId: card.request.requestId }); card.request = null;
      if (result.jobs?.length) {
        card.groupId = result.jobs[0].groupId;
      }
      state.jobs = [...new Map([...state.jobs, ...result.jobs].map(j => [j.id, j])).values()];
      message(result.alreadyAccepted ? "该请求已处理，未新增学习任务。"
        : common ? `已提交${rounds}轮共用学习，当前共用模型在完成后才更新。` : "已提交" + rounds + "轮学习，各轮使用相同设置。");
    } catch (error) { message(error.message); }
    finally { ++learningRevision; card.action = null; learningOptions(); void status(true, false); }
  }
  const birthKinds = ["registration", "listing"];
  const legacyUsZones = new Set(["America/New_York", "America/Los_Angeles"]);
  const usBirthKey = offset => `US:${offset}`;
  const usBirthGroup = key => US_BIRTH_TIME_ZONES.filter(zone => usBirthKey(zone.recordedOffset) === key);
  const usBirthOffsets = [...new Set(US_BIRTH_TIME_ZONES.map(zone => zone.recordedOffset))].sort((a, b) => a - b);
  const usBirthLabel = offset => `美国 UTC${formatUtcOffset(offset)}`;
  const customUtcChoice = "custom-utc";
  const birthZones = [
    ...BIRTH_TIME_ZONES.filter(zone => !legacyUsZones.has(zone.id)),
    ...usBirthOffsets.map(offset => ({ id: usBirthKey(offset), label: usBirthLabel(offset) })),
    { id: customUtcChoice, label: "自定义 UTC" }
  ];
  const birthOption = (id, label, selected) =>
    `<option value="${escapeHtml(id)}"${id === selected ? " selected" : ""}>${escapeHtml(label)}</option>`;
  const standardBirthOptions = (group, selected) => '<option value="">请选择</option>'
    + group.map(zone => birthOption(String(zone.offset), usBirthLabel(zone.offset), selected)).join("");
  const legacyBirthSelections = [];
  let savingAsset = null;
  const assetMessage = text => { el("market-asset-notice").textContent = text; };
  function birthClockText(record) {
    if (!record.birthDate || !record.birthTime) return "出生时间待补。";
    const birth = resolveMarketBirthClock(record.birthDate, record.birthTime, record.timeZone, record.timeBasis);
    const solar = record.solarTime === "zone-meridian"
      ? applyChinaTrueSolarTime(birth, record.longitude ?? birth.standardOffset / 4) : birth;
    const text = date => date.toISOString().slice(0, 19).replace("T", " ");
    return `记录时间 ${text(birth.birthClock.recorded)} · 排盘时间 ${text(solar)}`
      + (record.solarTime === "zone-meridian" ? `（真太阳时${record.longitude === undefined ? "，按时区估算" : ""}）` : "（标准时间）");
  }
  function updateBirthClocks() {
    for (let i = 0; i < birthKinds.length; i++) {
      const output = el("market-birth-clock-" + i);
      try {
        output.textContent = birthClockText({ ...birthRecord(birthKinds[i], i), timeBasis: "civil", solarTime: "zone-meridian" });
      } catch (error) { output.textContent = error.message; }
    }
  }
  function birthInputs(records = []) {
    el("market-birth-inputs").innerHTML = birthKinds.map((kind, i) => {
      const r = records.find(r => r.kind === kind) || {};
      const value = r.birthDate && r.birthTime ? `${r.birthDate}T${r.birthTime}` : "";
      const profile = marketBirthTimeZone(r.timeZone), legacy = legacyUsZones.has(r.timeZone);
      const custom = profile?.custom === true;
      const recordedOffset = legacy && value
        ? resolveBirthClock(r.birthDate, r.birthTime, r.timeZone, r.timeBasis).birthClock.recordedOffset
        : profile?.recordedOffset ?? (legacy ? profile.offset : null);
      const group = recordedOffset === null || custom ? [] : usBirthGroup(usBirthKey(recordedOffset));
      const selectable = group.some(zone => zone.offset === profile.offset);
      const selected = custom ? customUtcChoice : selectable ? usBirthKey(recordedOffset) : r.timeZone || "Asia/Shanghai";
      const standard = selectable ? String(profile.offset) : "";
      const ambiguous = selectable && group.length > 1;
      const customStandard = custom && profile.offset !== recordedOffset ? formatUtcOffset(profile.offset) : "";
      legacyBirthSelections[i] = legacy ? { record: r, value, selected, standard, recordedOffset } : null;
      const options = birthZones.map(zone => birthOption(zone.id, zone.id === "UTC" ? "UTC（UTC+00:00）" : zone.label, selected));
      if (legacy && !selectable) options.push(birthOption(r.timeZone, usBirthLabel(recordedOffset), selected));
      return `<fieldset data-kind="${kind}">
        <legend>${kind === "registration" ? "公司注册" : "公司上市"}</legend>
        <div class="form-grid">
          <label>出生时间<input name="birthDateTime${i}" type="datetime-local" min="1600-01-01T00:00" max="2200-12-31T23:59" value="${escapeHtml(value)}" /></label>
          <label>出生时区<select name="timeZone${i}">${options.join("")}</select></label>
          <label>出生地经度<input name="birthLongitude${i}" type="number" min="-180" max="180" step="any" placeholder="东经为正，西经为负" value="${escapeHtml(r.longitude ?? "")}" /></label>
          <label${ambiguous ? "" : " hidden"}>标准时区<select name="standardTimeZone${i}"${ambiguous ? " required" : " disabled"}>${standardBirthOptions(group, standard)}</select></label>
          <label${custom ? "" : " hidden"}>UTC 偏移<input name="utcOffset${i}" type="text" placeholder="+2 或 +5:30" value="${custom ? formatUtcOffset(recordedOffset) : ""}"${custom ? " required" : " disabled"} /></label>
          <label${custom ? "" : " hidden"}>标准时 UTC 偏移（选填）<input name="standardUtcOffset${i}" type="text" placeholder="夏令时填写" value="${customStandard}"${custom ? "" : " disabled"} /></label>
        </div>
        <p id="market-birth-clock-${i}" class="muted"></p>
      </fieldset>`;
    }).join("");
    updateBirthClocks();
  }
  function dataAssetOptions() {
    const select = form.elements.dataAssetId, previous = select.value;
    const options = '<option value="">请选择已下载的K线数据</option>' + state.dataSources.filter(a => a.barCount > 0)
      .map(a => `<option value="${escapeHtml(a.assetId)}">${escapeHtml(a.name)} · ${escapeHtml(a.symbol)} · ${escapeHtml(a.dataSource)} · ${a.barCount}根日K</option>`).join("");
    if (select.innerHTML !== options) { select.innerHTML = options; select.value = previous; }
  }
  function assetNameOptions() {
    const select = form.elements.assetChoice, previous = select.value;
    const options = '<option value="">新建</option>' + state.assets.filter(asset => asset.dataAssetId === form.elements.dataAssetId.value)
      .map(asset => birthOption(asset.assetId, asset.name, previous)).join("");
    if (select.innerHTML !== options) { select.innerHTML = options; select.value = previous; }
  }
  function fillForm(asset = null, dataId = null) {
    const linked = Boolean(asset?.dataAssetId);
    form.dataset.assetId = linked ? asset.assetId : crypto.randomUUID();
    dataAssetOptions();
    form.elements.dataAssetId.value = asset?.dataAssetId || dataId || "";
    assetNameOptions();
    form.elements.assetChoice.value = linked ? asset.assetId : "";
    form.elements.name.value = linked ? asset.name : "";
    form.elements.type.value = asset?.type || state.dataSources.find(source => source.assetId === form.elements.dataAssetId.value)?.type || "stock";
    form.elements.gender.value = linked ? asset.variants[0]?.record.gender || "male" : "male";
    el("market-asset-delete").disabled = !linked || Boolean(savingAsset);
    birthInputs(linked ? asset.variants.filter(v => v.gender === form.elements.gender.value).map(v => v.record) : []);
  }
  function birthRecord(kind, i) {
    const value = form.elements[`birthDateTime${i}`].value;
    const [birthDate, birthTime] = value.split("T");
    let timeZone = form.elements[`timeZone${i}`].value;
    const group = usBirthGroup(timeZone), legacy = legacyBirthSelections[i];
    if (timeZone === customUtcChoice) {
      const profile = customBirthTimeZone(form.elements[`utcOffset${i}`].value, form.elements[`standardUtcOffset${i}`].value);
      if (!profile) throw new Error("请填写 UTC-12 至 UTC+14 的偏移，例如 +2 或 +5:30。");
      timeZone = profile.id;
    } else if (group.length) {
      const chosen = group.length === 1 ? group[0]
        : group.find(zone => String(zone.offset) === form.elements[`standardTimeZone${i}`].value);
      if (!chosen) throw new Error("请选择标准时区。");
      timeZone = legacy?.selected === timeZone && legacy.value === value && legacy.standard === String(chosen.offset)
        ? legacy.record.timeZone : chosen.id;
    } else if (legacy?.record.timeZone === timeZone && value && value !== legacy.value) {
      const offset = resolveBirthClock(birthDate, birthTime, timeZone, legacy.record.timeBasis).birthClock.recordedOffset;
      if (offset !== legacy.recordedOffset) throw new Error("出生日期的 UTC 偏移已变化，请重新选择出生时区。");
    }
    const longitude = form.elements[`birthLongitude${i}`].value.trim();
    if (longitude && (!Number.isFinite(Number(longitude)) || Number(longitude) < -180 || Number(longitude) > 180)) {
      throw new Error("出生地经度须为 -180° 至 180°，东经为正，西经为负。");
    }
    return { kind, birthDate: birthDate || null, birthTime: birthTime || null, timeZone,
      ...(longitude === "" ? {} : { longitude: Number(longitude) }) };
  }
  function formPayload() {
    return { assetId: form.dataset.assetId, dataAssetId: form.elements.dataAssetId.value,
      name: form.elements.name.value.trim(), type: form.elements.type.value, gender: form.elements.gender.value,
      birthRecords: birthKinds.map(birthRecord) };
  }
  async function status(force = false, waitForView = true) {
    if (state.busy) { if (force) { await state.statusFlight; return status(true, waitForView); } return; }
    state.busy = true;
    let finished, refreshView = null; state.statusFlight = new Promise(resolve => { finished = resolve; });
    const revision = learningRevision;
    try {
      const data = await api("status"), previous = el("market-asset").value;
      if (revision !== learningRevision) return;
      state.calendarReady = Boolean(data.serviceVersion) && Array.isArray(data.dataSources) && data.featureVersion === "market-bazi-shared-v6" && data.modelAlgorithm === "lightgbm-v2" && data.learningVersion === 6 && data.resultVersion === 8;
      if (!data.serviceVersion) throw new Error("后台仍是旧版本，请重新双击本项目的一键启动，再刷新页面。");
      if (!state.calendarReady) { learningStatus(); throw new Error(reloadMessage); }
      accuracyBackendReady = true;
      const assets = [...data.assets, ...data.dataSources.filter(asset => builtinBtc(asset.assetId))];
      const signature = JSON.stringify([data.serviceVersion, data.dataSources, assets.map(({ variants, ...asset }) => ({ ...asset, variants: variants.map(({ models, ...variant }) => ({ ...variant,
        models: Object.fromEntries(Object.entries(models || {}).map(([interval, m]) => [interval, m && { generation: m.generation, status: m.status, resultComplete: m.resultComplete, publicationRevision: m.publicationRevision, predictionReady: m.predictionReady }])) })) })),
        data.jobs.filter(j => j.type === "update" && j.phase === "DONE").map(j => [j.id, j.completedDataAt])]);
      const previousKey = modelKeys();
      const knownFailures = new Set(state.jobs.filter(j => j.type === "learn" && j.phase === "FAILED").map(j => j.id));
      const failed = state.serviceVersion && data.jobs.find(j => j.type === "learn" && j.phase === "FAILED" && !knownFailures.has(j.id));
      state.assets = assets; state.dataSources = data.dataSources; state.jobs = data.jobs; state.serviceVersion = data.serviceVersion;
      if (savingAsset) {
        const job = state.jobs.find(job => job.id === savingAsset.id);
        if (job && ["DONE", "FAILED"].includes(job.phase)) {
          const saved = state.assets.find(asset => asset.assetId === savingAsset.assetId);
          const sameForm = form.dataset.assetId === savingAsset.assetId;
          savingAsset = null; el("market-asset-save").disabled = false;
          if (job.phase === "DONE" && saved) {
            state.preferred = saved.assetId; state.previewSource = null;
            if (sameForm) fillForm(saved);
            assetMessage("已保存「" + saved.name + "」。");
          } else assetMessage(job.error || "资产保存失败。");
        }
      }
      state.commonReady = data.commonFeatureVersion === "market-common-v1" && periods.every(i => Boolean(data.commonModels?.[i]));
      state.commonModels = state.commonReady ? data.commonModels : null;
      el("market-model-scope-label").hidden = !state.commonReady && predictionScope() !== "common";
      el("market-model-scope").options[1].disabled = !state.commonReady;
      download.ready = typeof data.alpacaConfigured === "boolean";
      el("market-data-configured").textContent = data.alpacaConfigured ? "已配置" : "未配置";
      const downloaded = updateDownloadProgress();
      renderDownloadOptions();
      dataAssetOptions();
      assetNameOptions();
      if (downloaded) {
        state.previewSource = downloaded.assetId; state.preferred = null;
        fillForm(null, downloaded.assetId);
        el("market-period").value = "1d";
        el("market-from").value = dateText(downloaded.from);
        el("market-to").value = dateText(downloaded.to - 86400000);
        state.appliedRange = { from: el("market-from").value, to: el("market-to").value };
        state.selection = null;
      }
      if (failed) notify(failed.error || "学习任务未完成。");
      if (signature !== state.signature || force || downloaded) {
        el("market-asset").innerHTML = '<option value="">请选择已命名资产</option>'
          + assets.map(a => `<option value="${escapeHtml(a.assetId)}">${escapeHtml(a.name)} · ${escapeHtml(a.quoteCurrency)} · ${escapeHtml(a.dataSource)}</option>`).join("");
        el("market-asset").value = state.previewSource ? "" : assets.some(a => a.assetId === state.preferred)
          ? state.preferred : assets.some(a => a.assetId === previous) ? previous : assets[0]?.assetId || "";
        if (state.preferred === el("market-asset").value) state.preferred = null;
        variants();
      }
      accuracyOptions();
      const modelChanged = invalidateModel(previousKey);
      if (signature === state.signature && !force && !downloaded) {
        learningOptions();
        if (modelChanged) refreshView = () => results(true);
      } else {
        state.signature = signature;
        learningOptions();
        const a = current();
        el("market-status").innerHTML = `<p>行情：${a?.barCount || 0}根已收盘日K · 数据截至 ${stamp(a?.dataThrough)} · 来源 ${escapeHtml(a?.dataSource)} · ${escapeHtml(a?.dataState || "")}${a?.coverage ? ` · ${a.coverage.complete ? `${new Date(a.coverage.from + 86400000).getUTCFullYear()}年至今日期完整` : `缺${a.coverage.missingCount}日（含前收基准）`}` : ""}</p>`;
        learningStatus();
        if (!form.dataset.assetId) fillForm(a?.dataAssetId ? a : null, state.dataSources.find(source => source.barCount > 0)?.assetId);
        refreshView = () => results(modelChanged);
      }
    } catch (error) { if (revision === learningRevision) { accuracyBackendReady = false; accuracyButton(); notify(error.message); } }
    finally { state.busy = false; finished(); }
    if (refreshView) { const result = refreshView(); if (waitForView) await result; }
  }
  const safely = fn => async event => { event?.preventDefault(); try { await fn(event); } catch (e) { notify(e.message); } };
  el("market-accuracy-button").addEventListener("click", runAccuracy);
  el("market-accuracy-model").addEventListener("change", () => { syncAccuracyPeriod(); resetAccuracy(); });
  for (const id of ["market-accuracy-asset", "market-accuracy-period", "market-accuracy-from", "market-accuracy-to"]) el(id).addEventListener("change", resetAccuracy);
  el("market-model-scope").addEventListener("change", safely(async () => {
    ++state.verificationRequest; state.verificationAbort?.abort(); state.pair = null;
    for (const interval of periods) clearDirections(interval);
    paintDirections();
    if (state.selection) await selectDate(state.selection.day, state.selection.interval, { force: true, segmentFrom: state.segmentFrom });
  }));
  el("market-asset").addEventListener("change", safely(async () => {
    ++download.chartRevision; state.previewSource = null; variants();
    fillForm(current()); assetMessage(""); await results(); await status(true);
  }));
  el("market-variant").addEventListener("change", safely(() => { ++download.chartRevision; return results(); }));
  el("market-period").addEventListener("change", safely(async () => {
    ++download.chartRevision;
    const interval = el("market-period").value;
    el("market-to").max = assetLastDay(current(), interval);
    if (state.selection) state.selection = { ...state.selection, interval };
    ++state.verificationRequest; state.verificationAbort?.abort(); state.pair = null;
    showPrediction({ displayKind: "LOADING", interval });
    await results(true);
  }));
  for (const id of ["market-from", "market-to"]) el(id).addEventListener("input", () => { ++download.chartRevision; });
  el("market-refresh").addEventListener("click", safely(() => {
    ++download.chartRevision; state.appliedRange = { from: el("market-from").value, to: el("market-to").value }; return results(true);
  }));
  el("market-data-category").addEventListener("change", () => { syncDownloadCategory(); resetDownloadSearch(); });
  el("market-data-name").addEventListener("input", resetDownloadSearch);
  el("market-data-instrument").addEventListener("change", renderDownloadOptions);
  el("market-data-search").addEventListener("submit", async event => {
    event.preventDefault();
    resetDownloadSearch();
    const ticket = download.search, q = el("market-data-name").value.trim();
    if (!q) { downloadNote("请输入资产名称或代码。"); return; }
    if (!download.ready) { downloadNote(reloadMessage); return; }
    downloadNote("正在检索资产……");
    try {
      const matches = await api("asset-search?" + new URLSearchParams({ category: dataCategory(), q }));
      if (ticket !== download.search) return;
      download.results = matches; renderDownloadOptions();
      downloadNote(matches.length ? `找到${matches.length}条匹配，请选定资产。` : "未找到匹配资产，请检查名称或代码。");
    } catch (error) { if (ticket === download.search) downloadNote(error.message); }
  });
  el("market-data-keys").addEventListener("submit", async event => {
    event.preventDefault();
    const keys = event.currentTarget, button = keys.querySelector("button");
    button.disabled = true;
    try {
      const result = await api("data-config", Object.fromEntries(new FormData(keys)));
      keys.reset();
      el("market-data-configured").textContent = result.alpacaConfigured ? "已配置" : "未配置";
      downloadNote("已保存 Alpaca 密钥，可检索美股。");
    } catch (error) { downloadNote(error.message); }
    finally { button.disabled = false; }
  });
  el("market-update").addEventListener("click", async () => {
    if (download.submitting || download.active) return;
    const instrumentId = el("market-data-instrument").value;
    const from = Date.parse(el("market-data-from").value + "T00:00:00Z"), to = Date.parse(el("market-data-to").value + "T00:00:00Z") + 86400000;
    if (!instrumentId || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
      downloadNote("请选择一条行情和有效的下载起止日期。"); return;
    }
    const chartRevision = download.chartRevision;
    download.submitting = true; renderDownloadOptions(); downloadNote("正在提交下载……");
    try {
      const job = await api("download", { category: dataCategory(), instrumentId, from, to });
      download.active = { id: job.id, chartRevision };
      downloadNote(phaseName(job.phase));
      await status(true, false);
    } catch (error) { downloadNote(error.message); }
    finally { download.submitting = false; renderDownloadOptions(); }
  });
  el("market-download").addEventListener("click", safely(async () => {
    if (!state.bars.length) throw new Error("请先获取所选范围的行情。");
    const p = barsQuery(); await api("export", { assetId: current().assetId, interval: p.get("interval"), variantId: p.get("variantId"), from: Number(p.get("from")), to: Number(p.get("to")) });
    notify("已提交保存，文件会写入本项目data/market目录；不会启动学习。"); await status(true);
  }));
  el("market-learning-cards").addEventListener("input", event => {
    const field = event.target.dataset.learningField;
    const card = state.learningCards.find(c => c.element.contains(event.target));
    if (!field || !card || card.groupId || card.action) return;
    card.settings = learningSettings(card);
    if (["asset", "scope", "source"].includes(field) || field === "period" && card.settings.scope === "common") learningOptions(); else learningStatus();
  });
  el("market-learning-add").addEventListener("click", () => {
    const card = addLearningCard(); learningOptions(); learningField(card, "asset").focus();
  });
  el("market-learning-cards").addEventListener("click", event => {
    const button = event.target.closest("[data-learning-action]");
    const card = state.learningCards.find(c => c.element.contains(button));
    if (!button || !card) return;
    const action = button.dataset.learningAction;
    if (action === "start") void startLearning(card);
    if (action === "delete") {
      if (card.groupId) void learningOperation("delete", card);
      else { removeLearningCard(card); learningOptions(); }
    }
    if (action === "toggle") {
      const list = learningNode(card, "tasks"); list.hidden = !list.hidden;
      button.setAttribute("aria-expanded", String(!list.hidden)); button.textContent = list.hidden ? "展开轮次" : "收起轮次";
    }
  });
  el("market-learning-delete-all").addEventListener("click", () => learningOperation("delete"));
  el("market-learning-cleanup").addEventListener("click", cleanupLearning);
  form.elements.dataAssetId.addEventListener("change", safely(async () => {
    const dataId = form.elements.dataAssetId.value;
    fillForm(null, dataId); assetMessage("");
    state.previewSource = dataId; el("market-asset").value = ""; variants(); await results(true);
  }));
  form.elements.assetChoice.addEventListener("change", safely(async () => {
    const asset = state.assets.find(asset => asset.assetId === form.elements.assetChoice.value);
    const dataId = form.elements.dataAssetId.value;
    fillForm(asset, dataId); assetMessage("");
    state.previewSource = asset ? null : dataId;
    el("market-asset").value = asset?.assetId || ""; variants(); await results(true);
  }));
  form.addEventListener("change", event => {
    const index = /^timeZone([01])$/.exec(event.target.name)?.[1];
    if (index === undefined) { updateBirthClocks(); return; }
    const group = usBirthGroup(event.target.value), field = form.elements[`standardTimeZone${index}`];
    field.innerHTML = standardBirthOptions(group, "");
    field.required = group.length > 1;
    field.disabled = field.parentElement.hidden = !field.required;
    const custom = event.target.value === customUtcChoice;
    const recorded = form.elements[`utcOffset${index}`], standard = form.elements[`standardUtcOffset${index}`];
    recorded.required = custom;
    for (const input of [recorded, standard]) input.disabled = input.parentElement.hidden = !custom;
    updateBirthClocks();
  });
  form.addEventListener("input", updateBirthClocks);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (savingAsset) return;
    el("market-asset-save").disabled = true; assetMessage("正在保存……");
    try {
      const payload = formPayload(), job = await api("assets", payload);
      savingAsset = { id: job.id, assetId: payload.assetId };
      await status(true);
    } catch (error) { assetMessage(error.message); notify(error.message); }
    finally { el("market-asset-save").disabled = Boolean(savingAsset); }
  });
  el("market-asset-delete").addEventListener("click", async () => {
    if (savingAsset || !form.elements.assetChoice.value) return;
    el("market-asset-delete").disabled = true; assetMessage("正在删除……");
    try {
      await api("assets/delete", { assetId: form.elements.assetChoice.value });
      const source = form.elements.dataAssetId.value;
      state.previewSource = source; state.preferred = null;
      await status(true); fillForm(null, source);
      assetMessage("已删除资产，历史学习记录保留。");
    } catch (error) { assetMessage(error.message); }
    finally { el("market-asset-delete").disabled = !form.elements.assetChoice.value; }
  });
  const lastDay = new Date(Math.floor(Date.now() / 86400000) * 86400000 - 86400000).toISOString().slice(0, 10);
  el("market-accuracy-period").value = "1d";
  el("market-accuracy-from").value = "2021-01-01";
  el("market-accuracy-to").value = lastDay; el("market-accuracy-to").max = lastDay;
  el("market-from").value = "2021-01-01"; el("market-to").value = lastDay; el("market-to").max = lastDay;
  state.appliedRange = { from: el("market-from").value, to: el("market-to").value };
  syncDownloadCategory(true);
  el("market-timeline").addEventListener("click", event => {
    const button = event.target.closest("[data-market-day]");
    if (button) { ++download.chartRevision; selectDate(button.dataset.marketDay, button.dataset.marketInterval); }
  });
  el("market-segments").addEventListener("click", event => {
    const button = event.target.closest("[data-segment]");
    if (button && state.pair) showPair(state.pair.data, state.pair.data.panels[Number(button.dataset.segment)]?.from);
  });
  try { state.chart = createMarketChart({ library: window.LightweightCharts, canvas: el("market-chart-canvas"), info: el("market-chart-info"), status: el("market-chart-status"),
    onSelect: bar => { ++download.chartRevision; selectBar(bar); } }); applyMarketScale(); }
  catch { el("market-chart-status").textContent = "K线图框架不可用，请刷新页面。"; clearPair("K线图框架不可用，请刷新页面。"); }
  window.addEventListener("pagehide", event => { if (event.persisted) return; window.removeEventListener("resize", resizeMarketScale); if (scaleFrame !== null) cancelAnimationFrame(scaleFrame); ++state.verificationRequest; state.verificationAbort?.abort(); accuracyAbort?.abort(); for (const interval of periods) clearDirections(interval); state.chart?.dispose(); state.chart = null; clearInterval(learningTimer); clearInterval(statusTimer); });
  const statusTimer = setInterval(() => status(), 5000), learningTimer = setInterval(learningClock, 1000);
  status(true);
}
if (typeof document !== "undefined") startPage();
