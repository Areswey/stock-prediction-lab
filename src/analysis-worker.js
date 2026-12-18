import { resolveBirthClock, applyChinaTrueSolarTime, buildTransitFromCurrent } from "./calendar.js?v=20260627-2";
import { buildAnalysis, projectProfessionalAnalysis } from "./analysis.js?v=20260627-2";

let natalKey = null, natalContext = null;
self.onmessage = ({ data: { record, current } }) => {
  try {
    let birth = resolveBirthClock(record.date, record.time, record.timeZone, record.timeBasis);
    if (record.trueSolar) birth = applyChinaTrueSolarTime(birth, record.longitude);
    const key = JSON.stringify(record);
    const report = buildAnalysis(buildTransitFromCurrent(birth, record.gender, current), {
      birth, gender: record.gender, natalContext: key === natalKey ? structuredClone(natalContext) : null
    });
    if (key !== natalKey) { natalKey = key; natalContext = structuredClone(report.summary.natalContext); }
    // 页面只消费这些字段；完整求值台账仍由共用论断原样生成。
    const { dayMaster, precision, pattern, tags, caseProjection, stageContexts } = report.summary;
    self.postMessage({ report: { panel: report.panel,
      summary: { dayMaster, precision, pattern, tags, caseProjection,
        stageContexts: stageContexts.map(({ pillar, scope }) => ({ pillar, scope: { analysisContext: { scopeId: scope.analysisContext.scopeId } } })) },
      professionalAnalysis: projectProfessionalAnalysis(report.professionalAnalysis) } });
  } catch (error) { self.postMessage({ error: error.message }); }
};
