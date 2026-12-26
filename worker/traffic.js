// WorksHub 流量 Dashboard API：GET /api/traffic?days=28[&refresh=1]
// 一次過拉晒 Cloudflare Web Analytics、Google Analytics 4、Google Search Console，按網站 hostname 合併。
// 網站清單自動發現：Cloudflare 有開 Web Analytics 嘅網站、service account 睇到嘅 GA4 property 同 GSC property。
//
// Secrets（全部可選，缺咗邊個就跳過嗰個來源）：
//   CF_ACCOUNT_ID, CF_ANALYTICS_TOKEN  — Cloudflare API token，權限「Account Analytics: Read」
//   GOOGLE_SA_JSON                     — Google service account JSON 全文（GA4 + GSC 共用）
// Vars（可選）：
//   TRAFFIC_HIDE — 逗號分隔，唔想顯示嘅 hostname，或者冇網址嘅 GA4 property 名（加落 DEFAULT_HIDE 之上）

const CACHE_TTL = 3600; // 結果快取 1 小時
const DISCOVERY_TTL = 12 * 3600; // 網站清單快取 12 小時
const DAY = 86400000;

const json = (o, status = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

// ---------- 小工具 ----------
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => iso(new Date(Date.parse(s + "T00:00:00Z") + n * DAY));
const normHost = (h) => String(h || "").toLowerCase().trim().replace(/^https?:\/\//, "").replace(/[/:].*$/, "").replace(/^www\./, "");
// Cloudflare Pages 自動開嘅 Web Analytics 網站，host 係一條 regex，例如
// "(greetingz.pages.dev|greetingz.billionstudio.app)$"。拆開揀自訂網域，冇就用第一個。
const cfHost = (raw) => {
  const r = String(raw || "").trim();
  if (!/[|()$^\\]/.test(r)) return normHost(r);
  const hosts = r.replace(/[()^$\\]/g, "").split("|").map(normHost).filter(Boolean);
  return hosts.find((h) => !/\.(pages|workers)\.dev$/.test(h)) || hosts[0] || "";
};
// 顯示名稱（冇 GA4 property 名嘅網站會顯示 hostname）
const SITE_NAMES = { "greetingz.billionstudio.app": "Greetingz" };
// 預設唔顯示：webward.app 只係轉址去 webward.co.uk；「WorksHub Traffic」係冇網站嘅 GA4 property
const DEFAULT_HIDE = ["webward.app", "WorksHub Traffic"];
export function hiddenFilter(extra) {
  const raw = [...DEFAULT_HIDE, ...String(extra || "").split(",")].map((x) => x.trim()).filter(Boolean);
  const hosts = new Set(raw.map(normHost).filter(Boolean));
  const names = new Set(raw.map((x) => x.toLowerCase()));
  // 名稱只對冇網址嘅 GA4 property（host 係 "ga:<id>"）有效，費事誤收真網站
  return (s) => hosts.has(s.host) || (s.host.startsWith("ga:") && s.names.some((n) => names.has(String(n).trim().toLowerCase())));
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function eachDay(start, end) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

// 將日期範圍切成 ≤30 日一段（Cloudflare GraphQL 單次查詢有時間長度上限）
function chunks(start, end, size = 30) {
  const out = [];
  for (let s = start; s <= end; s = addDays(s, size)) {
    const e = addDays(s, size - 1);
    out.push([s, e < end ? e : end]);
  }
  return out;
}

async function cached(key, ttl, fresh, fn, ok = () => true) {
  const cache = caches.default;
  const req = new Request("https://workshub-cache.internal/" + key);
  if (!fresh) {
    const hit = await cache.match(req).catch(() => null);
    if (hit) return hit.json();
  }
  const val = await fn();
  if (!ok(val)) return val; // 有錯就唔快取，下次再試
  await cache.put(req, new Response(JSON.stringify(val), { headers: { "cache-control": "max-age=" + ttl } })).catch(() => {});
  return val;
}

// ---------- 來源分類（Cloudflare 只有 referrer，用 hostname 估） ----------
const SEARCH = /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.[a-z.]+|baidu\.com|ecosia\.org|yandex\.[a-z.]+|search\.brave\.com|startpage\.com|qwant\.com|naver\.com|so\.com|sogou\.com)$/;
const AI = /(^|\.)(chatgpt\.com|chat\.openai\.com|perplexity\.ai|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|poe\.com|you\.com|deepseek\.com|kagi\.com)$/;
const SOCIAL = /(^|\.)(facebook\.com|fb\.com|instagram\.com|threads\.(net|com)|t\.co|x\.com|twitter\.com|linkedin\.com|lnkd\.in|reddit\.com|youtube\.com|youtu\.be|tiktok\.com|pinterest\.[a-z.]+|xiaohongshu\.com|xhslink\.com|weibo\.com|whatsapp\.com|telegram\.org|t\.me|lihkg\.com|discord\.com)$/;

function channelOf(ref, self) {
  const h = normHost(ref);
  if (!h) return "Direct";
  if (h === self || h.endsWith("." + self)) return null; // 站內跳轉，唔計
  if (AI.test(h)) return "AI 助手";
  if (SEARCH.test(h)) return "Organic Search";
  if (SOCIAL.test(h)) return "Social";
  return "Referral";
}

// ---------- Cloudflare Web Analytics ----------
async function cfDiscover(env) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/rum/site_info/list?per_page=100`, {
    headers: { authorization: "Bearer " + env.CF_ANALYTICS_TOKEN },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.success) return { sites: [], error: "Cloudflare 網站清單：" + ((j.errors || [])[0]?.message || "HTTP " + r.status) };
  return {
    sites: (j.result || []).map((s) => ({ tag: s.site_tag, host: cfHost(s.host || s.ruleset?.zone_name || "") })).filter((s) => s.tag),
  };
}

async function cfGraphQL(env, query, variables) {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: "Bearer " + env.CF_ANALYTICS_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.errors && j.errors.length) throw new Error(j.errors[0].message);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return j.data?.viewer?.accounts?.[0] || {};
}

const CF_DAILY = `daily: rumPageloadEventsAdaptiveGroups(filter: $f, limit: 5000) { count sum { visits } dimensions { siteTag date } }`;
const CF_DETAIL = `
  refs: rumPageloadEventsAdaptiveGroups(filter: $f, limit: 3000, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { siteTag refererHost } }
  paths: rumPageloadEventsAdaptiveGroups(filter: $f, limit: 3000, orderBy: [count_DESC]) { count dimensions { siteTag requestPath } }
  countries: rumPageloadEventsAdaptiveGroups(filter: $f, limit: 3000, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { siteTag countryName } }`;

async function cfFetch(env, cfSites, cur, prev) {
  const tags = cfSites.map((s) => s.tag);
  const hostOf = Object.fromEntries(cfSites.map((s) => [s.tag, s.host]));
  const out = {}; // tag -> data
  const get = (tag) =>
    (out[tag] ||= { daily: {}, prevVisits: 0, prevViews: 0, refs: {}, channels: {}, paths: {}, countries: {} });

  const jobs = [];
  for (const [range, isCur] of [[cur, true], [prev, false]]) {
    for (const [s, e] of chunks(range[0], range[1])) {
      const q = `query($acc: string!, $f: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject) {
        viewer { accounts(filter: { accountTag: $acc }) { ${CF_DAILY} ${isCur ? CF_DETAIL : ""} } } }`;
      const f = { AND: [{ datetime_geq: s + "T00:00:00Z" }, { datetime_lt: addDays(e, 1) + "T00:00:00Z" }, { bot: 0 }] };
      if (tags.length) f.AND.push({ siteTag_in: tags });
      jobs.push(cfGraphQL(env, q, { acc: env.CF_ACCOUNT_ID, f }).then((d) => ({ d, isCur })));
    }
  }
  const results = await Promise.all(jobs);
  for (const { d, isCur } of results) {
    for (const r of d.daily || []) {
      const x = get(r.dimensions.siteTag), v = r.sum?.visits || 0;
      if (isCur) {
        const day = (x.daily[r.dimensions.date] ||= { visits: 0, views: 0 });
        day.visits += v; day.views += r.count || 0;
      } else { x.prevVisits += v; x.prevViews += r.count || 0; }
    }
    if (!isCur) continue;
    for (const r of d.refs || []) {
      const tag = r.dimensions.siteTag, x = get(tag), v = r.sum?.visits || 0;
      const ch = channelOf(r.dimensions.refererHost, hostOf[tag] || "");
      if (!ch) continue;
      x.channels[ch] = (x.channels[ch] || 0) + v;
      const h = normHost(r.dimensions.refererHost);
      if (h) x.refs[h] = (x.refs[h] || 0) + v;
    }
    for (const r of d.paths || []) { const x = get(r.dimensions.siteTag); x.paths[r.dimensions.requestPath] = (x.paths[r.dimensions.requestPath] || 0) + (r.count || 0); }
    for (const r of d.countries || []) { const x = get(r.dimensions.siteTag); const c = r.dimensions.countryName || "?"; x.countries[c] = (x.countries[c] || 0) + (r.sum?.visits || 0); }
  }

  const top = (o, n = 10) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, v }));
  const days = eachDay(cur[0], cur[1]);
  const res = {};
  for (const tag of Object.keys(out)) {
    const x = out[tag];
    const daily = days.map((d) => x.daily[d]?.visits || 0);
    res[tag] = {
      visits: daily.reduce((a, b) => a + b, 0),
      views: days.reduce((a, d) => a + (x.daily[d]?.views || 0), 0),
      prevVisits: x.prevVisits, prevViews: x.prevViews,
      daily,
      channels: top(x.channels, 10),
      refs: top(x.refs), paths: top(x.paths), countries: top(x.countries, 8),
    };
  }
  return res;
}

// ---------- Google：service account → access token ----------
const b64url = (buf) => {
  const bytes = buf instanceof Uint8Array ? buf : new TextEncoder().encode(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function googleToken(sa, scope) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: sa.client_email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + body)));
  const jwt = head + "." + body + "." + b64url(sig);
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + jwt,
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("Google 登入失敗：" + (j.error_description || j.error || "HTTP " + r.status));
  return j.access_token;
}

async function gFetch(token, url, body) {
  const r = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || "HTTP " + r.status);
  return j;
}

// GA4：搵 service account 睇到嘅 property，再由 web data stream 攞 hostname
async function gaDiscover(token) {
  const j = await gFetch(token, "https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200");
  const props = (j.accountSummaries || []).flatMap((a) => (a.propertySummaries || []).map((p) => ({ id: p.property.split("/")[1], name: p.displayName })));
  const withHosts = await Promise.all(props.map(async (p) => {
    try {
      const s = await gFetch(token, `https://analyticsadmin.googleapis.com/v1beta/properties/${p.id}/dataStreams`);
      const uri = (s.dataStreams || []).map((d) => d.webStreamData?.defaultUri).find(Boolean);
      return { ...p, host: normHost(uri || "") };
    } catch { return { ...p, host: "" }; }
  }));
  return withHosts;
}

async function gaFetch(token, id, cur, prev) {
  const dr = [{ startDate: cur[0], endDate: cur[1], name: "cur" }];
  const both = [...dr, { startDate: prev[0], endDate: prev[1], name: "prev" }];
  const j = await gFetch(token, `https://analyticsdata.googleapis.com/v1beta/properties/${id}:batchRunReports`, {
    requests: [
      { dateRanges: both, metrics: [{ name: "sessions" }, { name: "totalUsers" }, { name: "screenPageViews" }] },
      { dateRanges: dr, dimensions: [{ name: "sessionDefaultChannelGroup" }], metrics: [{ name: "sessions" }], orderBys: [{ metric: { metricName: "sessions" }, desc: true }], limit: 12 },
      { dateRanges: dr, dimensions: [{ name: "date" }], metrics: [{ name: "sessions" }], limit: 400 },
      { dateRanges: dr, dimensions: [{ name: "sessionSource" }, { name: "sessionMedium" }], metrics: [{ name: "sessions" }], orderBys: [{ metric: { metricName: "sessions" }, desc: true }], limit: 10 },
      { dateRanges: dr, dimensions: [{ name: "landingPage" }], metrics: [{ name: "sessions" }], orderBys: [{ metric: { metricName: "sessions" }, desc: true }], limit: 10 },
    ],
  });
  const [tot, ch, daily, src, land] = j.reports || [];
  const num = (r, i = 0) => +(r?.metricValues?.[i]?.value || 0);
  // 有兩個 dateRange 時，GA 會加一個 dateRange 維度喺最尾
  const totRows = tot?.rows || [];
  const pick = (name) => totRows.find((r) => (r.dimensionValues || []).some((d) => d.value === name));
  const c = pick("cur") || (totRows.length === 1 ? totRows[0] : null), p = pick("prev");
  const byDay = {};
  for (const r of daily?.rows || []) { const v = r.dimensionValues[0].value; byDay[`${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`] = num(r); }
  return {
    sessions: num(c), users: num(c, 1), views: num(c, 2),
    prevSessions: num(p), prevUsers: num(p, 1),
    daily: eachDay(cur[0], cur[1]).map((d) => byDay[d] || 0),
    channels: (ch?.rows || []).map((r) => ({ k: r.dimensionValues[0].value, v: num(r) })),
    sources: (src?.rows || []).map((r) => ({ k: r.dimensionValues[0].value + " / " + r.dimensionValues[1].value, v: num(r) })),
    pages: (land?.rows || []).map((r) => ({ k: r.dimensionValues[0].value || "/", v: num(r) })),
  };
}

// Search Console
async function gscDiscover(token) {
  const j = await gFetch(token, "https://www.googleapis.com/webmasters/v3/sites");
  return (j.siteEntry || []).filter((s) => s.permissionLevel !== "siteUnverifiedUser").map((s) => {
    const dom = s.siteUrl.startsWith("sc-domain:");
    return { url: s.siteUrl, domain: dom, host: normHost(dom ? s.siteUrl.slice(10) : s.siteUrl) };
  });
}

async function gscFetch(token, prop, host, cur, prev) {
  const base = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(prop.url)}/searchAnalytics/query`;
  // Domain property 包晒所有子網域，要用 page filter 揀返呢個 host
  const filt = prop.domain
    ? { dimensionFilterGroups: [{ filters: [{ dimension: "page", operator: "includingRegex", expression: `^https?://(www\\.)?${reEsc(host)}(/|$)` }] }] }
    : {};
  const [d, q, pg] = await Promise.all([
    gFetch(token, base, { startDate: prev[0], endDate: cur[1], dimensions: ["date"], rowLimit: 500, dataState: "all", ...filt }),
    gFetch(token, base, { startDate: cur[0], endDate: cur[1], dimensions: ["query"], rowLimit: 10, ...filt }),
    gFetch(token, base, { startDate: cur[0], endDate: cur[1], dimensions: ["page"], rowLimit: 10, ...filt }),
  ]);
  const byDay = {};
  let clicks = 0, impr = 0, posW = 0, pClicks = 0, pImpr = 0;
  for (const r of d.rows || []) {
    const day = r.keys[0];
    if (day >= cur[0]) { byDay[day] = r.clicks; clicks += r.clicks; impr += r.impressions; posW += r.position * r.impressions; }
    else if (day >= prev[0] && day <= prev[1]) { pClicks += r.clicks; pImpr += r.impressions; }
  }
  return {
    clicks, impressions: impr, ctr: impr ? clicks / impr : 0, position: impr ? posW / impr : 0,
    prevClicks: pClicks, prevImpressions: pImpr,
    daily: eachDay(cur[0], cur[1]).map((x) => byDay[x] || 0),
    queries: (q.rows || []).map((r) => ({ k: r.keys[0], v: r.clicks, i: r.impressions, p: r.position })),
    pages: (pg.rows || []).map((r) => ({ k: r.keys[0].replace(/^https?:\/\/[^/]+/, "") || "/", v: r.clicks, i: r.impressions })),
  };
}

// ---------- 主流程 ----------
async function build(env, days, fresh) {
  const end = addDays(iso(new Date()), -1); // 用到琴日為止，避免今日未完嘅數拉低
  const cur = [addDays(end, -(days - 1)), end];
  const prev = [addDays(cur[0], -days), addDays(cur[0], -1)];
  const errors = [];
  const sources = { cloudflare: false, ga4: false, gsc: false };
  const sites = {}; // host -> {...}
  const site = (h) => (sites[h] ||= { host: h, names: [] });

  const hasCF = env.CF_ACCOUNT_ID && env.CF_ANALYTICS_TOKEN;
  let sa = null;
  if (env.GOOGLE_SA_JSON) {
    try { sa = JSON.parse(env.GOOGLE_SA_JSON); } catch { errors.push("GOOGLE_SA_JSON 唔係有效 JSON"); }
  }

  const tasks = [];

  if (hasCF) {
    tasks.push((async () => {
      const disc = await cached("cf-sites", DISCOVERY_TTL, fresh, () => cfDiscover(env), (v) => !v.error);
      if (disc.error) errors.push(disc.error);
      const data = await cfFetch(env, disc.sites, cur, prev);
      sources.cloudflare = true;
      for (const tag of Object.keys(data)) {
        const h = disc.sites.find((s) => s.tag === tag)?.host || "cf:" + tag.slice(0, 8);
        site(h).cf = data[tag];
      }
            // 已登記但呢段時間冇 pageload 嘅網站都要顯示（0），唔好成個消失
      const zeros = eachDay(cur[0], cur[1]).map(() => 0);
      for (const s of disc.sites) {
        if (data[s.tag] || !s.host) continue;
        const x = site(s.host);
        x.cf ||= { visits: 0, views: 0, prevVisits: 0, prevViews: 0, daily: zeros, channels: [], refs: [], paths: [], countries: [] };
      }
    })().catch((e) => errors.push("Cloudflare：" + e.message)));
  }

  if (sa) {
    tasks.push((async () => {
      const token = await googleToken(sa, "https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly");
      const disc = await cached("g-sites:" + sa.client_email, DISCOVERY_TTL, fresh, async () => {
        const [ga, gsc] = await Promise.all([
          gaDiscover(token).catch((e) => ({ error: "GA4 property 清單：" + e.message })),
          gscDiscover(token).catch((e) => ({ error: "Search Console 網站清單：" + e.message })),
        ]);
        return { ga, gsc };
      }, (v) => Array.isArray(v.ga) && Array.isArray(v.gsc));

      const gaJobs = Array.isArray(disc.ga)
        ? disc.ga.map((p) => gaFetch(token, p.id, cur, prev)
          .then((d) => { sources.ga4 = true; const s = site(p.host || "ga:" + p.id); s.ga = { ...d, property: p.id }; s.names.push(p.name); })
          .catch((e) => errors.push(`GA4（${p.name}）：${e.message}`)))
        : (errors.push(disc.ga.error), []);
      await Promise.all(gaJobs);

      if (!Array.isArray(disc.gsc)) { errors.push(disc.gsc.error); return; }
      // 每個 host 揀最貼身嘅 GSC property：URL-prefix 完全對應 > Domain property
      const hosts = new Set([...Object.keys(sites), ...disc.gsc.filter((p) => !p.domain).map((p) => p.host)]);
      for (const p of disc.gsc) if (p.domain && ![...hosts].some((h) => h === p.host || h.endsWith("." + p.host))) hosts.add(p.host);
      await Promise.all([...hosts].map((h) => {
        const prop = disc.gsc.find((p) => !p.domain && p.host === h) ||
          disc.gsc.filter((p) => p.domain && (h === p.host || h.endsWith("." + p.host))).sort((a, b) => b.host.length - a.host.length)[0];
        if (!prop) return null;
        return gscFetch(token, prop, h, cur, prev)
          .then((d) => { sources.gsc = true; site(h).gsc = { ...d, property: prop.url }; })
          .catch((e) => errors.push(`Search Console（${h}）：${e.message}`));
      }));
    })().catch((e) => errors.push(e.message)));
  }

  await Promise.all(tasks);

  const hidden = hiddenFilter(env.TRAFFIC_HIDE);
  const list = Object.values(sites)
    .filter((s) => !hidden(s))
    .map((s) => ({ ...s, name: s.names[0] || SITE_NAMES[s.host] || s.host }))
    .sort((a, b) => (b.cf?.visits || b.ga?.sessions || 0) - (a.cf?.visits || a.ga?.sessions || 0));

  return {
    generated: new Date().toISOString(),
    range: { start: cur[0], end: cur[1], prevStart: prev[0], prevEnd: prev[1], days },
    configured: { cloudflare: !!hasCF, google: !!sa, serviceAccount: sa?.client_email || null },
    sources, errors, sites: list,
  };
}

export async function handleTraffic(req, env, url, ctx) {
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const days = [7, 28, 90].includes(+url.searchParams.get("days")) ? +url.searchParams.get("days") : 28;
  const fresh = url.searchParams.get("refresh") === "1";
  const cache = caches.default;
  const key = new Request(`https://workshub-cache.internal/traffic?days=${days}`);
  if (!fresh) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) return json(await hit.json(), 200, { "x-cache": "hit" });
  }
  const data = await build(env, days, fresh);
  // 有錯誤時只快取 5 分鐘，方便設定完即刻再試
  // 未接駁任何來源就唔快取，設定完即刻生效
  if (!data.configured.cloudflare && !data.configured.google) return json(data, 200, { "x-cache": "skip" });
  const ttl = data.errors.length ? 300 : CACHE_TTL;
  const put = cache.put(key, new Response(JSON.stringify(data), { headers: { "cache-control": "max-age=" + ttl } })).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
  return json(data, 200, { "x-cache": "miss" });
}
