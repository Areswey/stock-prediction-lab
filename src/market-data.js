import { BIRTH_TIME_ZONES, fromInstant, resolveBirthClock } from "./calendar-time.js";

const DAY = 86400000;
const sources = {
  crypto: { source: "bitstamp", prefix: "bitstamp-", id: /^[a-z0-9]+$/, zone: "UTC", label: "Bitstamp" },
  us: { source: "alpaca-sip", prefix: "alpaca-", id: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i, zone: "America/New_York", label: "Alpaca" },
  cn: { source: "eastmoney", prefix: "eastmoney-", id: /^[01]\.\d{6}$/, zone: "Asia/Shanghai", label: "东方财富" }
};
const exchanges = new Set(["AMEX", "ARCA", "BATS", "NYSE", "NASDAQ", "NYSEARCA"]);
const mainlandMarkets = new Map([["沪A", "SSE"], ["科创板", "SSE"], ["深A", "SZSE"], ["京A", "BSE"]]);
const bitstamp = "https://www.bitstamp.net/api/v2";
const alpacaAssets = "https://paper-api.alpaca.markets/v2/assets";
const eastmoneySearch = "https://searchapi.eastmoney.com/api/suggest/get";
const eastmoneyBars = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const dates = new Map();
const dateText = day => new Date(day).toISOString().slice(0, 10);
const dateLabel = text => Date.parse(text + "T00:00:00Z");
const error = (message, status = 502, details = {}) => { throw Object.assign(new Error(message), { status, ...details }); };
const requireValue = (ok, message) => { if (!ok) error(message); };

export const US_BIRTH_TIME_ZONES = [-10, -9, -8, -7, -6, -5].flatMap(standard =>
  [standard, standard + 1].map(recorded => ({
    id: `US/UTC${recorded}/UTC${standard}`, offset: standard * 60, recordedOffset: recorded * 60
  })));

export function formatUtcOffset(offset) {
  const seconds = Math.round(Math.abs(offset) * 60);
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const remainder = String(seconds % 60).padStart(2, "0");
  return `${offset < 0 ? "-" : "+"}${hours}${seconds % 3600 ? `:${minutes}` : ""}${seconds % 60 ? `:${remainder}` : ""}`;
}

function utcOffsetMinutes(text) {
  const match = /^(?:UTC\s*)?([+-])(\d{1,2})(?::([0-5]\d))?$/i.exec(text.trim());
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3] || 0);
  const offset = match[1] === "-" ? -minutes : minutes;
  return offset >= -720 && offset <= 840 ? offset || 0 : null;
}

export function customBirthTimeZone(recorded, standard = "") {
  const recordedOffset = utcOffsetMinutes(recorded);
  const offset = standard.trim() ? utcOffsetMinutes(standard) : recordedOffset;
  if (recordedOffset === null || offset === null) return null;
  return { id: `UTC${formatUtcOffset(recordedOffset)}/UTC${formatUtcOffset(offset)}`, offset, recordedOffset, custom: true };
}

export function marketBirthTimeZone(id) {
  const known = BIRTH_TIME_ZONES.find(zone => zone.id === id) ?? US_BIRTH_TIME_ZONES.find(zone => zone.id === id);
  if (known || typeof id !== "string") return known;
  const parts = id.split("/");
  if (parts.length !== 2) return undefined;
  const custom = customBirthTimeZone(parts[0], parts[1]);
  return custom?.id === id ? custom : undefined;
}

export function resolveMarketBirthClock(date, time, zone, basis = "standard") {
  const profile = marketBirthTimeZone(zone);
  if (profile?.recordedOffset === undefined) return resolveBirthClock(date, time, zone, basis);
  if (basis !== "civil" && basis !== "standard") throw new Error("出生时间口径无效。");
  const local = resolveBirthClock(date, time, "UTC");
  const recordedOffset = basis === "civil" ? profile.recordedOffset : profile.offset;
  const standard = fromInstant(local.instantMs - recordedOffset * 60000, profile.offset);
  standard.birthClock = { ...local.birthClock, zone, basis, recordedOffset };
  return standard;
}

export function localDay(ms, zone) {
  if (!dates.has(zone)) dates.set(zone, new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }));
  const parts = dates.get(zone).formatToParts(new Date(ms));
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function validDownloadCategory(category) {
  return Object.hasOwn(sources, category);
}

export function downloadCategory(asset) {
  if (typeof asset?.assetId !== "string") return null;
  return Object.keys(sources).find(category => {
    const { source, prefix, id } = sources[category];
    return asset.dataSource === source && asset.type === (category === "crypto" ? "crypto" : "stock")
      && asset.assetId.startsWith(prefix) && id.test(asset.assetId.slice(prefix.length));
  }) ?? null;
}

export function downloadDayLimit(category, now = Date.now()) {
  return dateLabel(localDay(now - (category === "us" ? 15 * 60000 : 0), sources[category].zone));
}

export const alpacaConfigured = config => [config?.alpacaKeyId, config?.alpacaSecret].every(value => typeof value === "string" && Boolean(value.trim()));

function alpacaHeaders(config) {
  if (!alpacaConfigured(config)) error("请先配置 Alpaca 免费模拟账户密钥。", 401, { missingDataConfig: true });
  return { "APCA-API-KEY-ID": config.alpacaKeyId, "APCA-API-SECRET-KEY": config.alpacaSecret };
}

export function retryAfter(response, now) {
  const raw = response.headers?.get("Retry-After");
  const t = raw && /^\d+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw || "");
  return Number.isFinite(t) ? t : null;
}

async function sourceJson(fetchImpl, endpoint, params, label, now, headers) {
  const url = params ? endpoint + "?" + new URLSearchParams(params) : endpoint;
  let response;
  try { response = await fetchImpl(url, { signal: AbortSignal.timeout(20000), redirect: "error", ...(headers ? { headers } : {}) }); }
  catch { error(`${label}网络请求失败或超时。`); }
  if (response.status === 429) error(`${label}请求受限。`, 429, { notBefore: retryAfter(response, now) });
  if (!response.ok) {
    if (headers && [401, 403].includes(response.status)) error("Alpaca 密钥无效或账户没有所请求的历史 SIP 数据权限。", response.status);
    error(`${label}返回错误（${response.status}）。`);
  }
  try { return await response.json(); } catch { error(`${label}未返回有效的行情数据。`); }
}

function instrument(category, instrumentId, name, symbol, market, quoteCurrency, tradingStatus = "") {
  const { id, prefix, source } = sources[category];
  if (typeof instrumentId !== "string" || !id.test(instrumentId) || typeof name !== "string" || !name.trim()
      || typeof symbol !== "string" || !symbol.trim()) return null;
  const assetId = category === "crypto" && market === "BTC/USD" ? "btc-usd-bitstamp" : prefix + instrumentId;
  return { instrumentId, assetId, name, symbol, market, quoteCurrency, source, ...(tradingStatus ? { tradingStatus } : {}) };
}

async function bitstampInstruments(fetchImpl, now) {
  const [currencies, markets] = await Promise.all(["currencies", "markets"].map(path =>
    sourceJson(fetchImpl, `${bitstamp}/${path}/`, null, "Bitstamp", now)));
  requireValue(Array.isArray(currencies) && Array.isArray(markets), "Bitstamp币种或交易对目录无效。");
  const names = new Map(currencies.filter(c => c?.type === "crypto" && typeof c.currency === "string").map(c => [c.currency, c.name]));
  return markets.filter(m => m?.market_type === "SPOT" && names.has(m.base_currency) && typeof m.counter_currency === "string" && m.counter_currency)
    .map(m => instrument("crypto", m.market_symbol, names.get(m.base_currency), m.base_currency,
      `${m.base_currency}/${m.counter_currency}`, m.counter_currency, typeof m.trading === "string" ? m.trading : "")).filter(Boolean);
}

function alpacaInstrument(a) {
  if (a?.class !== "us_equity" || !exchanges.has(a.exchange) || !/^[A-Z0-9][A-Z0-9.-]{0,31}$/.test(a.symbol)) return null;
  return instrument("us", a.id, a.name, a.symbol, a.exchange, "USD");
}

async function cnInstruments(fetchImpl, query, now) {
  const payload = await sourceJson(fetchImpl, eastmoneySearch, { input: query, type: 14, count: 50 }, "东方财富", now);
  const table = payload?.QuotationCodeTable;
  requireValue(table && Object.hasOwn(table, "Data") && (Array.isArray(table.Data) || table.Data === null), "东方财富证券目录无效。");
  return (table.Data || []).flatMap(a => {
    const market = mainlandMarkets.get(a?.SecurityTypeName);
    if (!market || !/^\d{6}$/.test(a.Code) || a.QuoteID !== `${market === "SSE" ? 1 : 0}.${a.Code}`) return [];
    const result = instrument("cn", a.QuoteID, a.Name, a.Code, market, "CNY");
    return result ? [result] : [];
  });
}

export async function searchInstruments(fetchImpl, category, query, config, now) {
  if (!validDownloadCategory(category) || typeof query !== "string" || !query.trim() || query.trim().length > 100)
    error("请选择资产类别并输入1至100个字符的资产名称或代码。", 400);
  const q = query.trim().toLowerCase();
  let items;
  if (category === "crypto") items = await bitstampInstruments(fetchImpl, now);
  else if (category === "cn") items = await cnInstruments(fetchImpl, query.trim(), now);
  else {
    const data = await sourceJson(fetchImpl, alpacaAssets, { asset_class: "us_equity" }, "Alpaca", now, alpacaHeaders(config));
    requireValue(Array.isArray(data), "Alpaca美国上市证券目录无效。");
    items = data.map(alpacaInstrument).filter(Boolean);
  }
  const score = a => a.symbol.toLowerCase() === q ? 0 : a.name.toLowerCase() === q ? 1 : 2;
  const keys = ["name", "market", "symbol", "quoteCurrency"];
  const matches = items.filter(a => [a.symbol, a.name].some(text => text.toLowerCase().includes(q)));
  return [...new Map(matches.map(a => [a.instrumentId, a])).values()].sort((a, b) => {
    if (score(a) !== score(b)) return score(a) - score(b);
    for (const key of keys) {
      const order = a[key].localeCompare(b[key], "zh-CN");
      if (order) return order;
    }
    return 0;
  });
}

export async function resolveInstrument(fetchImpl, category, instrumentId, config, now) {
  if (!validDownloadCategory(category) || typeof instrumentId !== "string" || !sources[category].id.test(instrumentId))
    error("请选择已核实的资产。", 400);
  let result;
  if (category === "crypto") result = (await bitstampInstruments(fetchImpl, now)).find(a => a.instrumentId === instrumentId);
  else if (category === "cn") result = (await cnInstruments(fetchImpl, instrumentId.slice(2), now)).find(a => a.instrumentId === instrumentId);
  else {
    result = alpacaInstrument(await sourceJson(fetchImpl, `${alpacaAssets}/${encodeURIComponent(instrumentId)}`, null, "Alpaca", now, alpacaHeaders(config)));
    if (result?.instrumentId !== instrumentId) result = null;
  }
  if (!result) error("该来源未返回所选市场的资产，请重新检索。", 404);
  return result;
}

export function sourceAsset(category, item) {
  return { assetId: item.assetId, name: item.name, type: category === "crypto" ? "crypto" : "stock", symbol: item.symbol,
    market: category === "crypto" ? "" : item.market, chain: "", quoteCurrency: item.quoteCurrency, priceBasis: "unadjusted",
    dataSource: item.source, dayBoundary: { timeZone: sources[category].zone, openTime: "00:00", closeTime: "00:00", closeDayOffset: 1 } };
}

function sourceBar(day, source, zone, values) {
  const startMs = resolveBirthClock(dateText(day), "00:00", zone, "civil").instantMs;
  const endMs = resolveBirthClock(dateText(day + DAY), "00:00", zone, "civil").instantMs;
  const [open, high, low, close, volume] = values;
  return { startMs, endMs, open, high, low, close, volume, source };
}

export async function fetchAlpacaPage(fetchImpl, asset, config, { from, to, now, asof, token = null, baseline = false }) {
  const zone = sources.us.zone;
  const start = baseline ? Date.UTC(1970, 0, 1) : resolveBirthClock(dateText(from), "00:00", zone, "civil").instantMs;
  const end = resolveBirthClock(dateText(to), "00:00", zone, "civil").instantMs - 1;
  requireValue(end <= now - 15 * 60000, "Alpaca只提供延迟至少15分钟的历史 SIP 数据。");
  const params = { timeframe: "1Day", adjustment: "raw", feed: "sip", currency: "USD", sort: baseline ? "desc" : "asc",
    limit: baseline ? 1 : 10000, asof, start: new Date(start).toISOString(), end: new Date(end).toISOString(), ...(token ? { page_token: token } : {}) };
  const d = await sourceJson(fetchImpl, `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(asset.symbol)}/bars`,
    params, "Alpaca", now, alpacaHeaders(config));
  const bars = d?.bars === null ? [] : d?.bars;
  requireValue(d?.symbol === asset.symbol && Array.isArray(bars)
    && (d.next_page_token == null || typeof d.next_page_token === "string"), "Alpaca日K标的、数据或分页标识无效。");
  let previous = baseline ? Infinity : -Infinity;
  const rows = bars.map(r => {
    const instant = typeof r?.t === "string" ? Date.parse(r.t) : NaN;
    requireValue(Number.isSafeInteger(instant) && instant >= start && instant <= end
      && (baseline ? instant <= previous : instant >= previous), "Alpaca日K时间不在请求范围内或顺序错误。");
    previous = instant;
    const day = dateLabel(localDay(instant, zone));
    return sourceBar(day, asset.dataSource, zone, [r.o, r.h, r.l, r.c, r.v]);
  });
  return { rows, nextToken: d.next_page_token || null };
}

export async function fetchEastmoneyWindow(fetchImpl, asset, { from, to, now, baseline = false }) {
  const secid = asset.assetId.slice(sources.cn.prefix.length);
  const [market, code] = secid.split(".");
  const d = await sourceJson(fetchImpl, eastmoneyBars, { secid, klt: 101, fqt: 0, beg: baseline ? 0 : dateText(from).replaceAll("-", ""),
    end: dateText(to - DAY).replaceAll("-", ""), fields1: "f1,f2,f3,f4,f5,f6", fields2: "f51,f52,f53,f54,f55,f56,f57", lmt: 10000 }, "东方财富", now);
  requireValue(d?.rc === 0 && d.data?.code === code && String(d.data?.market) === market && Array.isArray(d.data.klines),
    "东方财富日K返回的代码、市场或数据结构不符。");
  const dated = d.data.klines.map(row => {
    const fields = typeof row === "string" ? row.split(",") : [];
    const day = dateLabel(fields[0]);
    requireValue(fields.length >= 7 && Number.isSafeInteger(day) && dateText(day) === fields[0]
      && (baseline || day >= from) && day < to, "东方财富日K日期不在请求范围内或格式无效。");
    return { day, fields };
  }).sort((a, b) => a.day - b.day);
  return (baseline ? dated.filter(r => r.day === dated.at(-1).day) : dated).map(({ day, fields }) => {
    const [open, close, high, low, lots] = fields.slice(1, 6).map(value => /^(?:\d+)(?:\.\d+)?$/.test(value) ? Number(value) : NaN);
    return sourceBar(day, asset.dataSource, sources.cn.zone, [open, high, low, close, lots * 100]);
  });
}
