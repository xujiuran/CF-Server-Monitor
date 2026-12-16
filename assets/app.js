/* Nebula Ops — CF-Server-Monitor theme
 * Vanilla JS, no dependencies. Data: /api/config, /api/servers, /api/server, /api/history/all, /api/ws
 */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const CARRIERS = [
  { key: 'ct', color: '#22d3ee', fallback: '电信' },
  { key: 'cu', color: '#34d399', fallback: '联通' },
  { key: 'cm', color: '#fbbf24', fallback: '移动' },
  { key: 'bd', color: '#a78bfa', fallback: 'BGP' },
];

const state = {
  config: null,
  servers: [],
  stats: null,
  sysConfig: {},
  route: { view: 'home', id: null },
  filter: '',
  sparks: {},
  detail: { server: null, history: [], error: null },
  ws: null,
  wsTimeout: null,
  wsReconnect: null,
  wsPausedByTimeout: false,
  renderQueued: false,
  lastUpdated: null,
};

const API_BASE = (() => {
  const meta = document.querySelector('meta[name="apiBase"]');
  if (!meta || !meta.content) return '';
  const first = String(meta.content).split(',').map((s) => s.trim()).filter(Boolean)[0] || '';
  return first.replace(/\/+$/, '');
})();

function apiUrl(path) { return `${API_BASE}${path}`; }
function wsUrl(params) {
  const base = API_BASE || location.origin;
  const u = new URL(base);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/api/ws';
  u.search = '';
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  return u.toString();
}

async function getJson(path) {
  const res = await fetch(apiUrl(path), { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  return res.json();
}

/* ---------- formatting ---------- */
function fmtBytes(b, digits = 1) {
  const n = Number(b);
  if (!isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = Math.abs(n), i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${(n < 0 ? '-' : '')}${v.toFixed(v >= 100 ? 0 : digits)} ${units[i]}`;
}
function fmtSpeed(bps) { return bps == null || isNaN(bps) ? '—' : `${fmtBytes(bps)}/s`; }
function fmtPct(n, d = 1) { return n == null || isNaN(n) ? '—' : `${Number(n).toFixed(d)}%`; }
function fmtNum(n, d = 0) { return n == null || isNaN(n) ? '—' : Number(n).toFixed(d); }
function fmtUptime(bootTime) {
  const t = Number(bootTime);
  if (!isFinite(t) || t <= 0) return '—';
  const sec = Math.max(0, (Date.now() - t) / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  return `${m}分`;
}
function flagEmoji(cc) {
  const s = String(cc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(s)) return '🌐';
  return String.fromCodePoint(...[...s].map((c) => 0x1F1E6 + c.charCodeAt(0) - 65));
}
function carrierName(key) {
  const c = state.config || {};
  const map = { ct: c.custom_ct_name, cu: c.custom_cu_name, cm: c.custom_cm_name, bd: c.custom_bd_name };
  const f = CARRIERS.find((x) => x.key === key);
  return map[key] || (f ? f.fallback : key);
}
function isOnline(s) {
  const ts = Number(s && (s.last_updated || s.timestamp));
  return isFinite(ts) && ts > 0 && (Date.now() - ts) < 5 * 60 * 1000;
}

/* ---------- small svg helpers ---------- */
function sparkline(values, color = '#22d3ee') {
  const vals = (values || []).filter((v) => v != null && isFinite(v));
  if (vals.length < 2) {
    return '<svg viewBox="0 0 100 30" preserveAspectRatio="none"><line x1="0" y1="29" x2="100" y2="29" stroke="rgba(124,164,255,.2)" stroke-width="1"/></svg>';
  }
  const max = Math.max(...vals), min = Math.min(...vals, 0);
  const span = Math.max(max - min, 1e-6);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1) * 100).toFixed(2)},${(28 - (v - min) / span * 25).toFixed(2)}`).join(' ');
  return `<svg viewBox="0 0 100 30" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" opacity=".92"/></svg>`;
}

function ringSvg(pct, r = 27) {
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const off = c * (1 - p / 100);
  return `<svg class="ring" viewBox="0 0 68 68"><circle class="bg" cx="34" cy="34" r="${r}"/><circle class="fg" cx="34" cy="34" r="${r}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/></svg>`;
}

function lineChart(series, opts = {}) {
  const W = 620, H = 170, padL = 8, padR = 8, padT = 10, padB = 10;
  const lists = (series || []).map((s) => (s.values || []).map((v) => (v == null || !isFinite(v)) ? null : Number(v)));
  const n = Math.max(0, ...lists.map((l) => l.length));
  if (n < 2) return '<div class="chart" style="display:grid;place-items:center;color:var(--faint);font-size:12px">数据不足</div>';
  let max = opts.max;
  if (max == null) {
    max = 0;
    for (const l of lists) for (const v of l) if (v != null) max = Math.max(max, v);
    max = max || 1;
    max = max * 1.15;
  }
  const x = (i) => padL + (i / (n - 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - Math.max(0, Math.min(1, v / max))) * (H - padT - padB);
  const grid = [0.25, 0.5, 0.75].map((f) => `<line x1="${padL}" y1="${(padT + f * (H - padT - padB)).toFixed(1)}" x2="${W - padR}" y2="${(padT + f * (H - padT - padB)).toFixed(1)}" stroke="rgba(124,164,255,.12)" stroke-width="1"/>`).join('');
  let paths = '';
  for (const s of series) {
    const l = (s.values || []).map((v) => (v == null || !isFinite(v)) ? null : Number(v));
    let d = '', started = false, prevNull = true;
    for (let i = 0; i < n; i++) {
      const v = l[i];
      if (v == null) { prevNull = true; continue; }
      const px = x(i), py = y(v);
      if (!started || prevNull) { d += `M${px.toFixed(1)} ${py.toFixed(1)}`; started = true; }
      else d += `L${px.toFixed(1)} ${py.toFixed(1)}`;
      prevNull = false;
    }
    if (d) paths += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" opacity=".95"/>`;
  }
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${paths}</svg></div>`;
}

/* ---------- data loading ---------- */
async function loadConfig() {
  try { state.config = await getJson('/api/config'); } catch (e) { state.config = state.config || {}; }
  applyThemePreference();
  applyStatic();
}
async function loadServers() {
  const d = await getJson('/api/servers');
  state.servers = Array.isArray(d.servers) ? d.servers : [];
  state.stats = d.stats || null;
  state.sysConfig = d.sysConfig || {};
  state.regionStats = d.regionStats || {};
  state.lastUpdated = Date.now();
  await loadSparks();
}
async function loadSparks() {
  const jobs = state.servers.map(async (s) => {
    try {
      const rows = await getJson(`/api/history/all?id=${encodeURIComponent(s.id)}&hours=1`);
      if (Array.isArray(rows)) state.sparks[s.id] = rows;
    } catch (e) { /* ignore */ }
  });
  await Promise.allSettled(jobs);
}
async function loadDetail(id) {
  state.detail = { server: null, history: [], error: null };
  try {
    const [srv, hist] = await Promise.all([
      getJson(`/api/server?id=${encodeURIComponent(id)}`),
      getJson(`/api/history/all?id=${encodeURIComponent(id)}&hours=24`).catch(() => []),
    ]);
    state.detail.server = srv || null;
    state.detail.history = Array.isArray(hist) ? hist : [];
  } catch (e) {
    state.detail.error = e.message || '加载失败';
  }
}

/* ---------- websocket ---------- */
function closeWs() {
  if (state.wsReconnect) { clearTimeout(state.wsReconnect); state.wsReconnect = null; }
  if (state.wsTimeout) { clearTimeout(state.wsTimeout); state.wsTimeout = null; }
  if (state.ws) {
    const ws = state.ws; state.ws = null;
    try { ws.onclose = null; ws.onmessage = null; ws.onerror = null; ws.close(); } catch (e) { /* ignore */ }
  }
}
function connectWs() {
  closeWs();
  if (document.hidden) return;
  if (state.wsPausedByTimeout) return;
  if (state.route.view === 'detail' && !state.route.id) return;
  let url;
  if (state.route.view === 'detail') url = wsUrl({ subscribe: state.route.id });
  else url = wsUrl({ subscribe: 'all' });
  let ws;
  try { ws = new WebSocket(url); } catch (e) { return; }
  state.ws = ws;
  ws.onopen = () => {
    if (state.route.view !== 'detail') {
      try { ws.send(JSON.stringify({ type: 'subscribe', scope: 'all', ids: state.servers.map((s) => s.id) })); } catch (e) { /* ignore */ }
    }
    const mins = Number(state.config && state.config.frontend_ws_timeout_minutes) || 0;
    if (mins > 0) {
      state.wsTimeout = setTimeout(() => {
        state.wsPausedByTimeout = true;
        closeWs();
        showToast('实时连接已到时限，已断开', {
          action: '继续',
          onAction: () => { state.wsPausedByTimeout = false; connectWs(); },
        });
      }, mins * 60 * 1000);
    }
  };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type !== 'batchUpdate' || !Array.isArray(msg.updates)) return;
    let changed = false;
    for (const u of msg.updates) {
      const target = state.route.view === 'detail' && state.detail.server && state.detail.server.id === u.serverId
        ? state.detail.server
        : state.servers.find((s) => s.id === u.serverId);
      if (!target) continue;
      for (const s of (u.samples || [])) {
        const data = s.data || s.payload || s.metrics || {};
        Object.assign(target, data);
        const ts = Number(s.ts || data.last_updated || data.sample_timestamp);
        if (isFinite(ts) && ts > 0) target.last_updated = Math.max(Number(target.last_updated) || 0, ts);
        changed = true;
      }
    }
    if (changed) {
      state.lastUpdated = Date.now();
      scheduleRender();
    }
  };
  ws.onclose = () => {
    if (state.ws === ws) state.ws = null;
    if (state.wsPausedByTimeout || document.hidden) return;
    state.wsReconnect = setTimeout(() => { connectWs(); }, 4000);
  };
  ws.onerror = () => { /* onclose handles reconnect */ };
}

/* ---------- theme ---------- */
function applyThemePreference() {
  let pref = '';
  try { pref = localStorage.getItem('cfsm-theme') || ''; } catch (e) { /* ignore */ }
  if (!pref) {
    const p = state.config && state.config.preferred_theme;
    if (p === 'light') pref = 'light';
    else if (p === 'dark') pref = 'dark';
    else pref = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.dataset.theme = pref === 'light' ? 'light' : 'dark';
}
function toggleTheme() {
  const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const next = cur === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('cfsm-theme', next); } catch (e) { /* ignore */ }
}
function applyStatic() {
  const c = state.config || {};
  const title = c.site_title || 'Server Monitor';
  const h1 = $('#site-title'); if (h1) h1.textContent = title;
  document.title = title;
  const powered = $('#powered');
  if (powered && c.version) powered.title = `CF-Server-Monitor ${c.version}`;
}

/* ---------- toast ---------- */
let toastTimer = null;
function showToast(text, opts = {}) {
  const el = $('#toast');
  if (!el) return;
  el.innerHTML = `<span>${esc(text)}</span>` + (opts.action ? `<button type="button">${esc(opts.action)}</button>` : '');
  if (opts.action) {
    const btn = el.querySelector('button');
    if (btn) btn.onclick = () => { hideToast(); if (opts.onAction) opts.onAction(); };
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, opts.action ? 12000 : 2600);
}
function hideToast() {
  const el = $('#toast');
  if (el) el.classList.remove('show');
}

/* ---------- rendering ---------- */
function scheduleRender() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(() => {
    state.renderQueued = false;
    render();
  });
}

function render() {
  const app = $('#app');
  if (!app) return;
  if (state.route.view === 'detail') renderDetail(app);
  else renderHome(app);
  updateTopbar();
}

function updateTopbar() {
  const stats = state.stats || {};
  const pill = $('#online-pill');
  const text = $('#online-text');
  if (pill && text) {
    const online = Number(stats.online) || 0;
    const total = Number(stats.total) || state.servers.length;
    text.textContent = `${online}/${total} 在线`;
    pill.classList.toggle('warn', total > 0 && online < total && online > 0);
    pill.classList.toggle('bad', total > 0 && online === 0);
  }
  const note = $('#footer-note');
  if (note) {
    const t = state.lastUpdated ? new Date(state.lastUpdated) : null;
    note.textContent = t ? `数据更新于 ${t.toLocaleTimeString('zh-CN', { hour12: false })}` : '';
  }
}

function renderHome(app) {
  if (!state._homeShell) {
    app.innerHTML = `
      <section class="hero" id="hero"></section>
      <div class="toolbar">
        <div class="search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="search-input" type="search" placeholder="搜索服务器 / 区域 / 标签…" autocomplete="off" />
        </div>
        <div class="legend">
          ${CARRIERS.map((c) => `<span><i style="background:${c.color}"></i>${esc(carrierName(c.key))}</span>`).join('')}
        </div>
      </div>
      <div class="grid" id="grid"></div>
    `;
    state._homeShell = true;
    const input = $('#search-input');
    if (input) {
      input.value = state.filter;
      input.addEventListener('input', () => { state.filter = input.value; renderGrid(); });
    }
  }
  renderHero();
  renderGrid();
}

function renderHero() {
  const hero = $('#hero');
  if (!hero) return;
  const s = state.stats || {};
  const online = Number(s.online) || 0, total = Number(s.total) || state.servers.length;
  hero.innerHTML = `
    <div class="stat-card">
      <div class="accent green">●</div>
      <div class="stat-label">在线服务器</div>
      <div class="stat-value">${online}<small>/ ${total}</small></div>
      <div class="stat-sub">5 分钟内上报视为在线</div>
    </div>
    <div class="stat-card">
      <div class="accent cyan">↓</div>
      <div class="stat-label">实时入站</div>
      <div class="stat-value">${esc(fmtSpeed(s.globalSpeedIn))}</div>
      <div class="stat-sub">累计 ↓ ${esc(fmtBytes(s.globalNetRx))}</div>
    </div>
    <div class="stat-card">
      <div class="accent violet">↑</div>
      <div class="stat-label">实时出站</div>
      <div class="stat-value">${esc(fmtSpeed(s.globalSpeedOut))}</div>
      <div class="stat-sub">累计 ↑ ${esc(fmtBytes(s.globalNetTx))}</div>
    </div>
    <div class="stat-card">
      <div class="accent pink">∑</div>
      <div class="stat-label">区域分布</div>
      <div class="stat-value">${Object.keys(state.regionStats || {}).length}<small>个区域</small></div>
      <div class="stat-sub">${Object.entries(state.regionStats || {}).map(([k, v]) => `${esc(k)}×${v}`).join(' · ') || '—'}</div>
    </div>
  `;
}

function pingChips(s) {
  const chips = [];
  for (const c of CARRIERS) {
    const ping = s[`ping_${c.key}`];
    const loss = s[`loss_${c.key}`];
    const hasPing = ping !== false && ping != null && isFinite(Number(ping));
    const hasLoss = loss !== false && loss != null && isFinite(Number(loss));
    if (!hasPing && !hasLoss) continue;
    const lossNum = hasLoss ? Number(loss) : null;
    chips.push(`<span class="ping-chip"><i style="background:${c.color}"></i>${esc(carrierName(c.key))} <b>${hasPing ? Math.round(Number(ping)) + 'ms' : '—'}</b><span class="loss ${lossNum != null && lossNum > 0 ? 'bad' : ''}">${lossNum != null ? lossNum.toFixed(0) + '%' : ''}</span></span>`);
  }
  return chips.join('');
}

function serverCard(s) {
  const online = isOnline(s);
  const cpu = Number(s.cpu) || 0;
  const ramPct = (Number(s.ram_total) > 0) ? (Number(s.ram_used) / Number(s.ram_total) * 100) : 0;
  const diskPct = (Number(s.disk_total) > 0) ? (Number(s.disk_used) / Number(s.disk_total) * 100) : 0;
  const tags = String(s.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const rows = state.sparks[s.id] || [];
  const cpuSeries = rows.map((r) => Number(r.cpu)).filter((v) => isFinite(v));
  return `
    <article class="card ${online ? '' : 'offline'}" data-id="${esc(s.id)}">
      <div class="card-top">
        <div class="card-title">
          <div class="card-name"><span class="status-dot"></span><span class="flag">${flagEmoji(s.region)}</span>${esc(s.name)}</div>
          <div class="card-meta">
            ${s.server_group ? `<span class="tag">${esc(s.server_group)}</span>` : ''}
            ${s.region ? `<span>${esc(s.region)}</span>` : ''}
            ${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
          </div>
        </div>
        <div class="ring-wrap">
          ${ringSvg(cpu)}
          <div class="ring-center"><b>${Math.round(cpu)}%</b><span>CPU</span></div>
        </div>
      </div>
      <div class="card-stats">
        <div class="meter"><span class="m-label">RAM</span><span class="m-bar ram"><i style="width:${Math.min(100, ramPct).toFixed(1)}%"></i></span><span class="m-val">${esc(fmtBytes(Number(s.ram_used) * 1024 * 1024))} / ${esc(fmtBytes(Number(s.ram_total) * 1024 * 1024))}</span></div>
        <div class="meter"><span class="m-label">DISK</span><span class="m-bar disk"><i style="width:${Math.min(100, diskPct).toFixed(1)}%"></i></span><span class="m-val">${esc(fmtBytes(Number(s.disk_used) * 1024 * 1024))} / ${esc(fmtBytes(Number(s.disk_total) * 1024 * 1024))}</span></div>
      </div>
      <div class="card-net">
        <span class="down">↓ ${esc(fmtSpeed(s.net_in_speed))}</span>
        <span class="up">↑ ${esc(fmtSpeed(s.net_out_speed))}</span>
        <span>⏱ ${esc(fmtUptime(s.boot_time))}</span>
      </div>
      <div class="ping-row">${pingChips(s)}</div>
      <div class="spark">${sparkline(cpuSeries, '#22d3ee')}</div>
    </article>
  `;
}

function renderGrid() {
  const grid = $('#grid');
  if (!grid) return;
  const q = state.filter.trim().toLowerCase();
  const list = state.servers.filter((s) => {
    if (!q) return true;
    return [s.name, s.region, s.server_group, s.tags, s.os].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
  if (!list.length) {
    grid.innerHTML = `<div class="panel" style="grid-column:1/-1;text-align:center;color:var(--muted)">没有匹配的服务器</div>`;
    return;
  }
  grid.innerHTML = list.map(serverCard).join('');
}

function renderDetail(app) {
  const d = state.detail;
  if (d.error) {
    app.innerHTML = `<a class="back" href="#/">← 返回总览</a><div class="panel" style="text-align:center;color:var(--red)">${esc(d.error)}</div>`;
    return;
  }
  const s = d.server;
  if (!s) {
    app.innerHTML = `<a class="back" href="#/">← 返回总览</a><div class="panel" style="text-align:center;color:var(--muted)">加载中…</div>`;
    return;
  }
  const online = isOnline(s);
  const hist = d.history || [];
  const cpuSeries = hist.map((r) => Number(r.cpu)).filter((v) => isFinite(v));
  const ramSeries = hist.map((r) => (Number(r.ram_total) > 0 && r.ram_used != null) ? Number(r.ram_used) / Number(r.ram_total) * 100 : null);
  const baseSrv = state.servers.find((x) => x.id === s.id) || {};
  const pingArr = (Array.isArray(s.ping) && s.ping.length) ? s.ping : (Array.isArray(baseSrv.ping) ? baseSrv.ping : []);
  const lossArr = (Array.isArray(s.loss) && s.loss.length) ? s.loss : (Array.isArray(baseSrv.loss) ? baseSrv.loss : []);
  const pingSeries = CARRIERS.map((c) => ({ color: c.color, values: pingArr.map((p) => p[c.key] === false || p[c.key] == null ? null : Number(p[c.key])) }));
  const lossSeries = CARRIERS.map((c) => ({ color: c.color, values: lossArr.map((p) => p[c.key] === false || p[c.key] == null ? null : Number(p[c.key])) }));
  const disk = s.disk && typeof s.disk === 'object' ? s.disk : null;
  const tags = String(s.tags || '').split(',').map((t) => t.trim()).filter(Boolean);

  app.innerHTML = `
    <a class="back" href="#/">← 返回总览</a>
    <div class="detail-head">
      <div class="detail-title">
        <span style="font-size:24px">${flagEmoji(s.region)}</span>
        <h2>${esc(s.name)}</h2>
        <span class="badge">${online ? '● 在线' : '● 离线'}</span>
        ${s.server_group ? `<span class="badge">${esc(s.server_group)}</span>` : ''}
        ${tags.map((t) => `<span class="badge">${esc(t)}</span>`).join('')}
      </div>
      <div class="pill"><span class="dot" style="background:${online ? 'var(--green)' : 'var(--red)'}"></span>${online ? '运行中' : '离线'}</div>
    </div>
    <div class="detail-grid">
      <div class="mini"><div class="k">CPU</div><div class="v">${fmtPct(s.cpu)}</div></div>
      <div class="mini"><div class="k">内存</div><div class="v">${esc(fmtBytes(Number(s.ram_used) * 1024 * 1024))} <span style="font-size:12px;color:var(--muted)">/ ${esc(fmtBytes(Number(s.ram_total) * 1024 * 1024))}</span></div></div>
      <div class="mini"><div class="k">磁盘</div><div class="v">${esc(fmtBytes(Number(s.disk_used) * 1024 * 1024))} <span style="font-size:12px;color:var(--muted)">/ ${esc(fmtBytes(Number(s.disk_total) * 1024 * 1024))}</span></div></div>
      <div class="mini"><div class="k">运行时间</div><div class="v">${esc(fmtUptime(s.boot_time))}</div></div>
      <div class="mini"><div class="k">负载</div><div class="v" style="font-size:15px">${esc(s.load_avg || '—')}</div></div>
      <div class="mini"><div class="k">进程 / 连接</div><div class="v" style="font-size:15px">${esc(s.processes ?? '—')} / ${esc((Number(s.tcp_conn) || 0) + (Number(s.udp_conn) || 0))}</div></div>
      <div class="mini"><div class="k">实时入站</div><div class="v" style="font-size:15px;color:var(--cyan)">↓ ${esc(fmtSpeed(s.net_in_speed))}</div></div>
      <div class="mini"><div class="k">实时出站</div><div class="v" style="font-size:15px;color:var(--green)">↑ ${esc(fmtSpeed(s.net_out_speed))}</div></div>
    </div>

    <div class="panel">
      <h3>24 小时趋势 <span>CPU % / 内存 %</span></h3>
      <div class="chart-legend"><span><i style="background:#22d3ee"></i>CPU</span><span><i style="background:#a78bfa"></i>内存</span></div>
      ${lineChart([{ color: '#22d3ee', values: cpuSeries }, { color: '#a78bfa', values: ramSeries }], { max: 100 })}
    </div>

    <div class="panel">
      <h3>三网延迟 / 丢包（近 2 小时窗口） <span>${pingArr.length} 个采样点</span></h3>
      <div class="chart-legend">${CARRIERS.map((c) => `<span><i style="background:${c.color}"></i>${esc(carrierName(c.key))}</span>`).join('')}</div>
      ${pingArr.length ? lineChart(pingSeries) : '<div class="chart" style="display:grid;place-items:center;color:var(--faint);font-size:12px">暂无数据</div>'}
      <div class="chart-legend" style="margin-top:10px">${CARRIERS.map((c) => `<span><i style="background:${c.color}"></i>${esc(carrierName(c.key))} 丢包</span>`).join('')}</div>
      ${lossArr.length ? lineChart(lossSeries, { max: Math.max(100, ...lossArr.flatMap((p) => CARRIERS.map((c) => Number(p[c.key]) || 0))) }) : '<div class="chart" style="display:grid;place-items:center;color:var(--faint);font-size:12px">暂无数据</div>'}
    </div>

    ${disk ? `<div class="panel">
      <h3>磁盘 IO</h3>
      <div class="detail-grid" style="margin:0">
        <div class="mini"><div class="k">读</div><div class="v" style="font-size:15px">${esc(fmtSpeed(disk.read_bps))}</div></div>
        <div class="mini"><div class="k">写</div><div class="v" style="font-size:15px">${esc(fmtSpeed(disk.write_bps))}</div></div>
        <div class="mini"><div class="k">IOPS</div><div class="v" style="font-size:15px">${fmtNum(disk.read_iops, 0)} / ${fmtNum(disk.write_iops, 0)}</div></div>
        <div class="mini"><div class="k">延迟 / 占用</div><div class="v" style="font-size:15px">${fmtNum(disk.await_ms, 2)}ms / ${fmtPct(disk.util)}</div></div>
      </div>
    </div>` : ''}

    <div class="panel">
      <h3>系统信息</h3>
      <div class="info-grid">
        <div><span>操作系统</span><span>${esc(s.os || '—')}</span></div>
        <div><span>内核</span><span>${esc(s.kernel_version || '—')}</span></div>
        <div><span>架构</span><span>${esc(s.arch || '—')}</span></div>
        <div><span>CPU 核心</span><span>${esc(s.cpu_cores ?? '—')}</span></div>
        <div><span>CPU 信息</span><span>${esc(s.cpu_info || '—')}</span></div>
        <div><span>区域</span><span>${esc(s.region || '—')}</span></div>
        <div><span>IPv4 / IPv6</span><span>${s.ip_v4 ? '✓' : '—'} / ${s.ip_v6 ? '✓' : '—'}</span></div>
        <div><span>最后上报</span><span>${s.last_updated ? new Date(Number(s.last_updated)).toLocaleString('zh-CN', { hour12: false }) : '—'}</span></div>
      </div>
    </div>
  `;
}

/* ---------- routing ---------- */
function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  const m = h.match(/^server\/(.+)$/);
  if (m) return { view: 'detail', id: decodeURIComponent(m[1]) };
  return { view: 'home', id: null };
}
async function handleRouteChange() {
  const r = parseRoute();
  const changed = r.view !== state.route.view || r.id !== state.route.id;
  state.route = r;
  state.wsPausedByTimeout = false;
  closeWs();
  if (r.view === 'detail') {
    state._homeShell = false;
    const app = $('#app');
    if (app) app.innerHTML = `<a class="back" href="#/">← 返回总览</a><div class="panel" style="text-align:center;color:var(--muted)">加载中…</div>`;
    await loadDetail(r.id);
    render();
    connectWs();
  } else {
    state.detail = { server: null, history: [], error: null };
    if (changed || !state.servers.length) {
      try { await loadServers(); } catch (e) { /* ignore */ }
    }
    render();
    connectWs();
  }
}

/* ---------- boot ---------- */
async function boot() {
  // inject svg gradient defs for ring gauges
  document.body.insertAdjacentHTML('beforeend', `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs></svg>`);

  const themeBtn = $('#theme-toggle');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
  const clock = $('#clock');
  const tick = () => { if (clock) clock.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }); };
  tick(); setInterval(tick, 1000);

  try { await loadConfig(); } catch (e) { /* ignore */ }
  state.route = parseRoute();
  try { await loadServers(); } catch (e) { /* ignore */ }
  if (state.route.view === 'detail') {
    state._homeShell = false;
    const app = $('#app');
    if (app) app.innerHTML = `<a class="back" href="#/">← 返回总览</a><div class="panel" style="text-align:center;color:var(--muted)">加载中…</div>`;
    await loadDetail(state.route.id);
  }
  render();
  connectWs();

  window.addEventListener('hashchange', handleRouteChange);
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) {
      closeWs();
    } else {
      try { await loadConfig(); } catch (e) { /* ignore */ }
      if (state.route.view === 'detail') {
        await loadDetail(state.route.id);
        render();
      } else {
        try { await loadServers(); } catch (e) { /* ignore */ }
        render();
      }
      connectWs();
    }
  });
  // periodic fallback refresh (every 60s) in case WS is unavailable
  setInterval(async () => {
    if (document.hidden) return;
    try {
      if (state.route.view === 'detail') {
        const srv = await getJson(`/api/server?id=${encodeURIComponent(state.route.id)}`);
        if (srv) state.detail.server = srv;
      } else {
        await loadServers();
      }
      scheduleRender();
    } catch (e) { /* ignore */ }
  }, 60000);
}

boot().catch((e) => {
  const app = $('#app');
  if (app) app.innerHTML = `<div class="panel" style="text-align:center;color:var(--red)">初始化失败：${esc(e && e.message || e)}</div>`;
});
