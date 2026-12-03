// Cloudflare Worker: /api/collect 만 처리하고, 나머지 요청은 정적 파일(페이지·데이터)로 넘긴다.
// 브라우저는 지수 사이트에 직접 접속할 수 없으므로(보안 규칙), 이 코드가 대신 받아 JSON으로 돌려준다.
// 받은 값은 Cloudflare 저장소(KV)에 쌓는다. 반환 형식: { SCFI:[["2026-11-13",3572.33],...], SEAFI:[...], BAI:[...], errors:{...} }
const UA = "Mozilla/5.0 (compatible; freight-index-report)";

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

function parseSse(j, name) {
  if (j.status !== 1) throw new Error("응답 상태 이상: " + j.msg);
  const d = j.data, key = name.toUpperCase() + "_T";
  const item = (d.lineDataList || []).find((x) => x.dataItemTypeName === key);
  if (!item) throw new Error(key + " 행을 찾지 못함(응답 구조가 바뀐 듯)");
  const out = [];
  if (item.currentContent != null) out.push([d.currentDate, Number(item.currentContent)]);
  if (item.lastContent != null && d.lastDate) out.push([d.lastDate, Number(item.lastContent)]);
  if (!out.length) throw new Error(key + " 값이 비어 있음");
  return out;
}

function parseBai(j) {
  for (const g of j.results || [])
    for (const r of g.routes || [])
      if (r.code === "BAI00") return [[r.index_value.date, Number(r.index_value.price)]];
  throw new Error("BAI00 항목을 찾지 못함(응답 구조가 바뀐 듯)");
}

const JOBS = {
  SCFI: async () => parseSse(await getJson("https://en.sse.net.cn/currentIndex?indexName=scfi"), "scfi"),
  SEAFI: async () => parseSse(await getJson("https://en.sse.net.cn/currentIndex?indexName=seafi"), "seafi"),
  BAI: async () => parseBai(await getJson("https://api.tacindex.com/bai/?currency=USD")),
};

const CODES = ["BAI", "SCFI", "SEAFI"];
const jget = async (env, k, d) => { try { return JSON.parse((await env.HISTORY.get(k)) || d); } catch (e) { return JSON.parse(d); } };

async function fetchAll() {
  const out = { errors: {} };
  await Promise.all(
    Object.entries(JOBS).map(async ([k, fn]) => {
      try { out[k] = await fn(); } catch (e) { out.errors[k] = String(e.message || e); }
    })
  );
  return out;
}

// 새 날짜의 값만 저장소에 추가한다(이미 있는 날짜는 건드리지 않음). 쓰기 횟수를 아끼려 변화가 있을 때만 쓴다.
async function persist(env, data, source) {
  if (!env.HISTORY) return { added: 0, stored: false };
  const series = await jget(env, "series", "[]");
  const have = new Set(series.map((r) => r.code + "|" + r.date));
  const addedBy = {};
  for (const code of CODES)
    for (const [date, v] of data[code] || []) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(v) || have.has(code + "|" + date)) continue;
      series.push({ date, code, value: v }); have.add(code + "|" + date); addedBy[code] = (addedBy[code] || 0) + 1;
    }
  const added = Object.values(addedBy).reduce((a, b) => a + b, 0);
  if (added) await env.HISTORY.put("series", JSON.stringify(series));
  // 기록은 자동 실행이거나, 새 값이 생겼거나, 실패가 있을 때만 남긴다
  const bad = Object.keys(data.errors || {});
  if (source === "cron" || added || bad.length) {
    const log = await jget(env, "log", "[]"), at = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
    for (const code of CODES) {
      const err = data.errors && data.errors[code];
      log.push({ run_at: at, index_code: code, status: err ? "실패" : "정상", rows_added: addedBy[code] || 0, message: (err ? err : "") + (source === "cron" ? " (자동 실행)" : " (페이지 열림)") });
    }
    await env.HISTORY.put("log", JSON.stringify(log.slice(-60)));
  }
  return { added, stored: true };
}

async function collect(env) {
  const data = await fetchAll();
  const r = await persist(env, data, "page");
  return new Response(JSON.stringify({ ...data, saved: r }), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function history(env) {
  const body = env.HISTORY ? { series: await jget(env, "series", "[]"), log: await jget(env, "log", "[]") } : { series: [], log: [] };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

// ───────── 게시용 카드 (/api/cards, /api/card.svg) ─────────
const CARDS = [
  { code: "SCFI", sub: "Shanghai Containerized Freight Index (SSE)", meaning: "Global container freight trend, incl. finished-goods lanes", color: "#5BB3E5", src: "상하이항운교역소(SSE)", url: "https://en.sse.net.cn/indices/scfinew.jsp", freq: "W", dec: 2 },
  { code: "SEAFI", sub: "Southeast Asia Freight Index (SSE)", meaning: "Container freight on TP raw-material sourcing lanes", color: "#E07B00", src: "상하이항운교역소(SSE)", url: "https://en.sse.net.cn/indices/seafinew2.jsp", freq: "W", dec: 2 },
  { code: "BAI", sub: "Baltic Air Freight Index (TAC Index)", meaning: "Air freight rate trend", color: "#003766", src: "TAC Index", url: "https://dashboard.tacindex.com/detail?route=BAI00&routeType=basket", freq: "W", dec: 0 },
  { code: "RIR", sub: "US Retail Inventory-to-Sales Ratio (FRED)", meaning: "Reference: US retail demand indicator", color: "#7A7A7A", src: "FRED", url: "https://fred.stlouisfed.org/data/RETAILIRSA", freq: "M", dec: 2 },
];
const CORS = { "access-control-allow-origin": "*" };

function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const rows = []; let f = "", r = [], q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { r.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; r.push(f); f = ""; rows.push(r); r = []; }
    else f += c;
  }
  if (f || r.length) { r.push(f); rows.push(r); }
  return rows;
}

// 엑셀에서 옮긴 이력(정적 CSV)과 저장소(KV)에 쌓인 새 값을 합쳐 지수별 시계열을 만든다.
async function loadSeries(env, origin) {
  const by = {};
  const put = (code, date, v, flag) => { if (!Number.isFinite(v)) return; (by[code] = by[code] || new Map()).set(date, { date, v, flag: flag || "" }); };
  const res = await env.ASSETS.fetch(new Request(new URL("/data/index_values.csv", origin)));
  const rows = parseCsv(await res.text()), h = rows[0] || [];
  const ix = (n) => h.indexOf(n);
  for (const r of rows.slice(1)) if (r.length > 3) put(r[ix("index_code")], r[ix("date")], Number(r[ix("value")]), r[ix("flag")]);
  if (env.HISTORY) for (const r of await jget(env, "series", "[]")) if (!(by[r.code] && by[r.code].has(r.date))) put(r.code, r.date, Number(r.value), "");
  const out = {};
  for (const [c, m] of Object.entries(by)) out[c] = [...m.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  return out;
}

const DAYMS = 86400000, tms = (d) => Date.parse(d + "T00:00:00Z");
const pctOf = (a, b) => (b ? (a / b - 1) * 100 : null);
function nearest(arr, ms, tol) {
  let b = null;
  for (const p of arr) { const d = Math.abs(tms(p.date) - ms); if (d <= tol && (!b || d < Math.abs(tms(b.date) - ms))) b = p; }
  return b;
}

function buildCard(def, arr) {
  if (!arr || !arr.length) return { ...def, empty: true };
  const last = arr[arr.length - 1], i = arr.length - 1, W = def.freq === "W", prev = arr[i - 1];
  // 시작점은 항상 기준일의 1년 전: 그 날짜 이후 첫 값부터 그래프·최고/최저·1년 대비를 계산한다.
  const win = arr.filter((p) => tms(p.date) >= tms(last.date) - 365 * DAYMS), first = win[0];
  const pts = [];
  if (W) {
    pts.push(["prior week", prev ? pctOf(last.v, prev.v) : null]);
    const a4 = nearest(arr.slice(0, -1), tms(last.date) - 28 * DAYMS, 4 * DAYMS);
    pts.push(["4 weeks ago", a4 ? pctOf(last.v, a4.v) : null]);
  } else {
    pts.push(["prior month", prev ? pctOf(last.v, prev.v) : null], ["3 months ago", arr[i - 3] ? pctOf(last.v, arr[i - 3].v) : null]);
  }
  pts.push(["1 year ago", first && first !== last ? pctOf(last.v, first.v) : null]);
  const hi = win.reduce((a, b) => (b.v > a.v ? b : a)), lo = win.reduce((a, b) => (b.v < a.v ? b : a));
  const { color, code, sub, meaning, src, url, freq, dec } = def;
  return { code, sub, meaning, color, src, url, freq, dec, asof: last.date, value: last.v, chg: pts[0][1], deltas: pts.map(([l, p]) => ({ l, p })),
    start: { v: first.v, date: first.date }, span: "Past 1 year", hi: { v: hi.v, date: hi.date }, lo: { v: lo.v, date: lo.date }, spark: win.map((p) => p.v), dates: win.map((p) => p.date), flag: last.flag };
}

async function cards(env, url) {
  if (url.searchParams.get("fresh") === "1") { try { await persist(env, await fetchAll(), "page"); } catch (e) {} }
  const s = await loadSeries(env, url.origin);
  const body = { generated: new Date().toISOString(), cards: CARDS.map((d) => buildCard(d, s[d.code])) };
  return new Response(JSON.stringify(body), { headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-cache, max-age=0" } });
}

const xesc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const nf = (v, d) => Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const dirOf = (p) => (p == null ? "flat" : p > 0.005 ? "up" : p < -0.005 ? "down" : "flat");
const DCOL = { up: "#b3261e", down: "#1b5e9b", flat: "#66727f" };
const pctTxt = (p) => (p == null ? "-" : (p > 0.005 ? "▲ +" : p < -0.005 ? "▼ " : "– ") + p.toFixed(1) + "%");

// A4 세로(794x1123) 한 장짜리 게시용 이미지(영문). 게시판 <img>에 주소만 걸면 값이 바뀔 때마다 자동으로 새 그림이 나온다.
function reportSvg(cs) {
  const W = 794, H = 1123, NAVY = "#003766", FONT = "'Noto Sans KR','Malgun Gothic','Apple SD Gothic Neo',Arial,sans-serif";
  const core = cs.filter((c) => !c.empty && c.freq === "W"), asof = core.length ? core.map((c) => c.asof).sort().pop() : "";
  let g = `<rect width="${W}" height="${H}" fill="#f3f6fa"/><rect width="${W}" height="100" fill="${NAVY}"/>`;
  g += `<text x="32" y="50" font-size="30" font-weight="700" fill="#fff">Freight Index Weekly</text><text x="32" y="78" font-size="14" fill="#cfe2f3">by Business Supporting Team</text>`;
  g += `<rect x="${W - 222}" y="22" width="190" height="26" rx="4" fill="none" stroke="#9fc4e4"/><text x="${W - 127}" y="40" font-size="12" font-weight="700" text-anchor="middle" fill="#fff" letter-spacing="1">TP INTERNAL USE ONLY</text>`;
  g += `<text x="${W - 32}" y="78" font-size="13" text-anchor="end" fill="#cfe2f3">As of ${xesc(asof)}</text>`;
  const sec = (y, t) => `<rect x="28" y="${y}" width="5" height="18" fill="${NAVY}"/><text x="40" y="${y + 14}" font-size="14" font-weight="700" fill="${NAVY}">${t}</text>`;
  const card = (c, y, h, big) => {
    let o = `<rect x="28.5" y="${y}" width="737" height="${h}" rx="12" fill="#fff" stroke="#dfe5ec"/><rect x="28.5" y="${y}" width="8" height="${h}" rx="4" fill="${c.color}"/>`;
    o += `<text x="56" y="${y + 36}" font-size="22" font-weight="700" fill="#1c2733">${xesc(c.code)}</text><text x="140" y="${y + 35}" font-size="13.5" font-weight="700" fill="${NAVY}">${xesc(c.meaning)}</text><text x="56" y="${y + 55}" font-size="11" fill="#8a96a3">${xesc(c.sub)}</text>`;
    if (c.empty) return o + `<text x="56" y="${y + 110}" font-size="15" fill="#66727f">No data</text>`;
    const d = dirOf(c.chg), col = DCOL[d], by = y + (big ? 122 : 110);
    o += `<text x="56" y="${by}" font-size="${big ? 50 : 38}" font-weight="700" fill="${col}">${nf(c.value, c.dec)}</text>`;
    o += `<text x="56" y="${by + (big ? 26 : 22)}" font-size="${big ? 16 : 14}" font-weight="700" fill="${col}">${pctTxt(c.chg)} <tspan font-size="12" font-weight="400" fill="#66727f">vs ${xesc(c.deltas[0].l)}</tspan></text>`;
    if (big) o += `<text x="56" y="${by + 44}" font-size="11.5" fill="#8a96a3">${xesc(c.asof)}${c.flag === "확인필요" ? " (under review)" : ""}</text>`;
    else o += `<text x="56" y="${y + 70}" font-size="11" fill="#8a96a3">${xesc(c.asof)}${c.flag === "확인필요" ? " (under review)" : ""}</text>`;
    const sp = c.spark, x0 = 330, x1 = 738, y0 = y + (big ? 78 : 76), y1 = y + (big ? 134 : 112), mn = Math.min(...sp), mx = Math.max(...sp), rg = mx - mn || 1;
    const t0 = tms(c.dates[0]), t1 = tms(c.dates[c.dates.length - 1]) || t0 + 1, X = (d) => x0 + (x1 - x0) * ((tms(d) - t0) / (t1 - t0 || 1));
    o += `<text x="${x0}" y="${y + 66}" font-size="10.5" fill="#66727f">1Y ago · ${xesc(c.start.date)} (${nf(c.start.v, c.dec)})</text><text x="${x1}" y="${y + 66}" font-size="10.5" text-anchor="end" fill="#66727f">${xesc(c.asof)} (${nf(c.value, c.dec)})</text>`;
    o += `<line x1="${x0}" x2="${x1}" y1="${y1 + 8}" y2="${y1 + 8}" stroke="#d9e0e8"/>`;
    const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], st = new Date(t0);
    const ticks = [];
    for (let k = 0; k < 14; k++) {
      const dt = new Date(Date.UTC(st.getUTCFullYear(), st.getUTCMonth() + k, 1)), mm = dt.getUTCMonth();
      if (mm % 3 !== 0 || dt.getTime() < t0 + 14 * DAYMS || dt.getTime() > t1 - 14 * DAYMS) continue;
      const tx = x0 + (x1 - x0) * ((dt.getTime() - t0) / (t1 - t0));
      ticks.push([tx, dt.getTime()]);
      o += `<line x1="${tx.toFixed(1)}" x2="${tx.toFixed(1)}" y1="${y0 - 6}" y2="${y1 + 12}" stroke="#eef2f6"/><text x="${tx.toFixed(1)}" y="${y1 + 24}" font-size="10.5" text-anchor="middle" fill="#8a96a3">${MON[mm]} '${String(dt.getUTCFullYear()).slice(2)}</text>`;
    }
    if (sp.length > 1) {
      const pts = sp.map((v, i) => `${X(c.dates[i]).toFixed(1)},${(y1 - ((v - mn) / rg) * (y1 - y0)).toFixed(1)}`), lp = pts[pts.length - 1].split(",");
      o += `<polyline points="${pts.join(" ")}" fill="none" stroke="${c.color}" stroke-width="2.4" stroke-linejoin="round"/><circle cx="${lp[0]}" cy="${lp[1]}" r="4" fill="${c.color}"/><circle cx="${x0}" cy="${pts[0].split(",")[1]}" r="3" fill="#fff" stroke="${c.color}" stroke-width="1.6"/>`;
      for (const [tx, tm] of ticks) {
        let bi = 0;
        c.dates.forEach((d, i) => { if (Math.abs(tms(d) - tm) < Math.abs(tms(c.dates[bi]) - tm)) bi = i; });
        const py = y1 - ((sp[bi] - mn) / rg) * (y1 - y0);
        o += `<circle cx="${tx.toFixed(1)}" cy="${py.toFixed(1)}" r="3.2" fill="#fff" stroke="${c.color}" stroke-width="1.8"/><text x="${tx.toFixed(1)}" y="${(py - 7 < y + 78 ? py + 16 : py - 7).toFixed(1)}" font-size="10.5" font-weight="700" text-anchor="middle" fill="#1c2733" stroke="#fff" stroke-width="3" paint-order="stroke">${nf(sp[bi], c.dec)}</text>`;
      }
    }
    const items = [...c.deltas.map((x) => ["vs " + xesc(x.l), pctTxt(x.p), DCOL[dirOf(x.p)]]), ["1Y high", nf(c.hi.v, c.dec), "#1c2733"], ["1Y low", nf(c.lo.v, c.dec), "#1c2733"]];
    o += `<line x1="56" x2="738" y1="${y + h - 50}" y2="${y + h - 50}" stroke="#eef2f6"/>`;
    items.forEach(([l, v, k], i) => { const x = 56 + i * 137; o += `<text x="${x}" y="${y + h - 32}" font-size="11" fill="#8a96a3">${l}</text><text x="${x}" y="${y + h - 12}" font-size="15" font-weight="700" fill="${k}">${v}</text>`; });
    return o;
  };
  g += sec(116, "Key Freight Indices (weekly)");
  const m = cs.filter((c) => c.freq === "W"), r = cs.find((c) => c.freq === "M");
  m.forEach((c, i) => { g += card(c, 142 + i * 234, 222, true); });
  const ry = 142 + m.length * 234;
  if (r) { g += sec(ry - 4, "Reference (monthly)"); g += card(r, ry + 22, 190, false); }
  g += `<text x="32" y="${H - 52}" font-size="11" fill="#66727f">Sources: TAC Index (BAI), Shanghai Shipping Exchange (SCFI, SEAFI), FRED (RIR).</text>`;
  g += `<text x="32" y="${H - 36}" font-size="11" fill="#66727f">Change is vs the previous value: red ▲ up, blue ▼ down. Charts start 1 year before the as-of date.</text>`;
  g += `<text x="32" y="${H - 18}" font-size="11" fill="#66727f">by Business Supporting Team · TP INTERNAL USE ONLY</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="${FONT}">${g}</svg>`;
}

async function reportImage(env, url) {
  const s = await loadSeries(env, url.origin);
  return new Response(reportSvg(CARDS.map((d) => buildCard(d, s[d.code]))), { headers: { ...CORS, "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-cache, max-age=0" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/collect") return collect(env);
    if (url.pathname === "/api/history") return history(env);
    if (url.pathname === "/api/cards") return cards(env, url);
    if (url.pathname === "/api/report.svg") return reportImage(env, url);
    return env.ASSETS.fetch(request);
  },
  // 정해진 시각에 사람이 열지 않아도 자동으로 수집해 저장소에 쌓는다.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(fetchAll().then((d) => persist(env, d, "cron")));
  },
};
