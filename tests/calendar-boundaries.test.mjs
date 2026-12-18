import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  ageAt, applyChinaTrueSolarTime, buildChart, buildTransit, buildTransitFromCurrent,
  fromInstant, getDayStemBranch, getLuckPeriods, getLuckPillar, getLuckPillars,
  instantOf, parseLocalDateTime, resolveBirthClock, solarTermDate
} from "../src/calendar.js";
import { buildAnalysis } from "../src/analysis.js";

const reference = JSON.parse(readFileSync(new URL("./fixtures/calendar-reference.json", import.meta.url), "utf8"));
const chartPillars = (date) => Object.values(buildChart(date).pillars).map((p) => p.ganZhi);
const stamp = (date) => date.toISOString().slice(0, 19).replace("T", " ");
const birth = parseLocalDateTime("2009-01-03", "18:15");
const natal = buildChart(birth);
const periods = getLuckPeriods(birth, "female", natal.pillars.year, natal.pillars.month);

test("四柱、顺逆、非整岁起运和交运时刻独立对照固定官方历法版本", () => {
  for (const item of reference.samples) {
    const date = parseLocalDateTime(item.date, item.time);
    const chart = buildChart(date);
    const first = getLuckPillars(date, item.gender ? "male" : "female", chart.pillars.year, chart.pillars.month)[0];
    assert.deepEqual(chartPillars(date), item.pillars);
    assert.equal(first.forward, item.forward);
    assert.deepEqual(Object.values(first.startAgeParts), item.startAge);
    assert.equal(stamp(first.startDate), item.start);
    assert.equal(first.ganZhi, item.firstLuck);
  }
});

test("2026年全部节气日期与香港天文台年历独立核对", () => {
  const days = [5,20,4,18,5,20,5,20,5,21,5,21,7,23,7,23,7,23,8,23,7,22,7,22];
  assert.deepEqual(days.map((_, index) => solarTermDate(2026, index).getDate()), days);
});

test("同一资料在UTC、上海和纽约电脑时区排盘、真太阳时及交运完全一致", () => {
  const moduleUrl = new URL("../src/calendar.js", import.meta.url).href;
  const source = `import * as c from ${JSON.stringify(moduleUrl)};
    const d=c.resolveBirthClock('1990-06-15','09:30','Asia/Shanghai','civil');
    const s=c.applyChinaTrueSolarTime(d,120.1551), n=c.buildChart(s);
    const t=c.buildTransitFromCurrent(s,'male',{luckNumber:1,year:1997,month:11,day:27,hour:20,minute:30,precision:'hour'});
    console.log(JSON.stringify({standard:d.toISOString(),solar:s.toISOString(),chart:Object.values(n.pillars).map(p=>p.ganZhi),luck:c.getLuckPillars(s,'male',n.pillars.year,n.pillars.month)[0].startDate.toISOString(),transit:[t.year.ganZhi,t.month.ganZhi,t.day.ganZhi,t.hour.ganZhi,t.luck?.ganZhi]}));`;
  const outputs = ["UTC", "Asia/Shanghai", "America/New_York"].map((TZ) => execFileSync(process.execPath, ["--input-type=module", "-e", source], { env: { ...process.env, TZ }, encoding: "utf8" }));
  assert.equal(outputs[0], outputs[1]);
  assert.equal(outputs[1], outputs[2]);
});

test("历史夏令时与已还原标准时间分开，不能重复扣一小时", () => {
  const civil = resolveBirthClock("1990-06-15", "09:30", "Asia/Shanghai", "civil");
  const standard = resolveBirthClock("1990-06-15", "08:30", "Asia/Shanghai", "standard");
  assert.equal(instantOf(civil), instantOf(standard));
  assert.equal(civil.birthClock.recordedOffset, 540);
  assert.equal(stamp(civil), "1990-06-15 08:30:00");
  assert.deepEqual(chartPillars(civil), reference.samples[1].pillars);
  assert.equal(chartPillars(resolveBirthClock("1990-06-15", "09:30", "Asia/Shanghai", "standard"))[3], "癸巳");
});

test("不同出生地法定时区能解析同一真实时刻，电脑时区不参与", () => {
  const china = resolveBirthClock("1990-06-15", "09:30", "Asia/Shanghai", "civil");
  const newYork = resolveBirthClock("1990-06-14", "20:30", "America/New_York", "civil");
  assert.equal(instantOf(china), instantOf(newYork));
  assert.equal(stamp(newYork), "1990-06-14 19:30:00");
});

test("夏令时空缺和重复时刻拒绝猜选，错误日期和地区明确报错", () => {
  assert.throws(() => resolveBirthClock("1990-04-15", "02:30", "Asia/Shanghai", "civil"), /空缺/);
  assert.throws(() => resolveBirthClock("1990-09-16", "01:30", "Asia/Shanghai", "civil"), /重复/);
  assert.throws(() => resolveBirthClock("2026-02-30", "08:00"), /有效/);
  assert.throws(() => resolveBirthClock("2026-02-01", "08:00", "unknown"), /地区/);
});

test("真太阳时保留跨时辰与跨日的合理变化，交运按真实时间间隔计算", () => {
  const standard = resolveBirthClock("1983-09-18", "16:58", "Asia/Shanghai", "standard");
  const solar = applyChinaTrueSolarTime(standard, 120.1551);
  assert.equal(buildChart(standard).pillars.hour.branch, "申");
  assert.equal(buildChart(solar).pillars.hour.branch, "酉");
  const midnight = resolveBirthClock("2026-02-01", "00:05");
  const previous = applyChinaTrueSolarTime(midnight, 73.5);
  assert.equal(previous.getDate(), 31);
  assert.notEqual(getDayStemBranch(previous).ganZhi, getDayStemBranch(midnight).ganZhi);
  const n = buildChart(standard);
  assert.equal(stamp(getLuckPillars(standard, "male", n.pillars.year, n.pillars.month)[0].startDate), stamp(getLuckPillars(solar, "male", n.pillars.year, n.pillars.month)[0].startDate));
});

test("童限覆盖出生起直至首次交运，交运时刻进入第一步且每步连续十年", () => {
  assert.equal(periods[0].luckNumber, 0);
  assert.equal(stamp(periods[0].startDate), "2009-01-03 18:15:00");
  assert.equal(stamp(periods[0].endDate), "2018-03-24 20:15:00");
  for (let i = 1; i < periods.length; i++) {
    assert.equal(instantOf(periods[i - 1].endDate), instantOf(periods[i].startDate));
  }
  const first = periods[1];
  const at = (delta) => getLuckPillar(birth, "female", natal.pillars.year, natal.pillars.month, fromInstant(instantOf(first.startDate) + delta));
  assert.equal(at(-1), null);
  assert.equal(at(0).luckNumber, 1);
  assert.equal(at(1).luckNumber, 1);
  assert.equal(getLuckPillar(birth, "female", natal.pillars.year, natal.pillars.month, first.endDate).luckNumber, 2);
  const futureBirth = resolveBirthClock("2200-12-31", "12:00");
  const futureNatal = buildChart(futureBirth);
  const final = getLuckPeriods(futureBirth, "male", futureNatal.pillars.year, futureNatal.pillars.month).at(-1);
  assert.doesNotThrow(() => buildTransit(final.startDate, futureBirth, "male"));
});

test("同一交运年份按具体时刻分别选择童限和大运，不按年份覆盖整年", () => {
  const point = (hour, minute) => buildTransitFromCurrent(birth, "female", { luckNumber: 0, year: 2018, month: 3, day: 24, hour, minute, precision: "hour" });
  assert.equal(point(20, 14).luck, null);
  assert.equal(point(20, 15).luck.luckNumber, 1);
  assert.equal(point(20, 16).luck.luckNumber, 1);
  const year = { year: 2018, month: 1, day: 1, hour: 0, precision: "year" };
  assert.equal(buildTransitFromCurrent(birth, "female", { ...year, luckNumber: 0 }).luck, null);
  assert.equal(buildTransitFromCurrent(birth, "female", { ...year, luckNumber: 1 }).luck.luckNumber, 1);
  const oldBirth = parseLocalDateTime("1983-09-18", "16:00");
  const crossing = { year: 1997, month: 1, day: 1, hour: 0, precision: "year" };
  assert.equal(buildTransitFromCurrent(oldBirth, "male", { ...crossing, luckNumber: 1 }).year.ganZhi, "丙子");
  assert.equal(buildTransitFromCurrent(oldBirth, "male", { ...crossing, luckNumber: 2 }).year.ganZhi, "丁丑");
});

test("起运前分析不伪造大运，不借第一步大运参与判断", () => {
  const transit = buildTransit(birth, birth, "female");
  const report = buildAnalysis(transit);
  assert.equal(transit.luck, null);
  assert.deepEqual(report.panel.timePillars.map((p) => p.stageKey), ["year", "month", "day", "hour"]);
  assert.ok(!report.professionalAnalysis.sections.some((section) => section.title === "大运"));
  assert.ok(!report.professionalAnalysis.sections.some((section) => section.professional.includes("大运2字")));
  assert.ok(report.professionalAnalysis.sections.at(-1).professional.includes("只纳入流年、流月、流日、流时"));
});

test("起运不足一岁保留月日，不再强制至少一岁", () => {
  const date = fromInstant(instantOf(solarTermDate(2026, 2)) + 60000);
  const n = buildChart(date);
  const first = getLuckPillars(date, "female", n.pillars.year, n.pillars.month)[0];
  assert.equal(first.forward, false);
  assert.equal(first.startAgeParts.years, 0);
  assert.ok(first.startAge < 1);
});

test("节气按真实交接时刻换年换月，不让真太阳时移动节气瞬间", () => {
  const at = instantOf(solarTermDate(2026, 2));
  const before = buildChart(fromInstant(at - 1000));
  const after = buildChart(fromInstant(at));
  assert.equal(before.pillars.year.ganZhi, "乙巳");
  assert.equal(before.pillars.month.ganZhi, "己丑");
  assert.equal(after.pillars.year.ganZhi, "丙午");
  assert.equal(after.pillars.month.ganZhi, "庚寅");
  const shifted = buildChart(applyChinaTrueSolarTime(fromInstant(at), 73.5));
  assert.equal(shifted.pillars.year.ganZhi, after.pillars.year.ganZhi);
  assert.equal(shifted.pillars.month.ganZhi, after.pillars.month.ganZhi);
});

test("沿用零点换日，周岁按生日而非年份差计算", () => {
  assert.equal(getDayStemBranch(parseLocalDateTime("2000-01-01", "23:59")).ganZhi, "戊午");
  assert.equal(getDayStemBranch(parseLocalDateTime("2000-01-02", "00:00")).ganZhi, "己未");
  assert.equal(ageAt(birth, parseLocalDateTime("2009-01-03", "18:15")), 0);
  assert.equal(ageAt(birth, parseLocalDateTime("2010-01-03", "18:14")), 0);
  assert.equal(ageAt(birth, parseLocalDateTime("2010-01-03", "18:15")), 1);
});
