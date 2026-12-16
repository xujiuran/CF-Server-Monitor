/* ==========================================================================
   AEGIS // ORBITAL TELEMETRY HUD — Standalone CF-Server-Monitor Theme
   Zero dependencies. API: /api/config, /api/servers, /api/server, /api/history/all, /api/ws
   ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const CARRIERS = [
  { key: 'ct', color: '#00f0ff', fallback: '电信' },
  { key: 'cu', color: '#00ffa3', fallback: '联通' },
  { key: 'cm', color: '#ffb800', fallback: '移动' },
  { key: 'bd', color: '#a78bfa', fallback: 'BGP' },
];

const API_BASE = (() => {
  const meta = document.querySelector('meta[name="apiBase"]');
  if (!meta || !meta.content) return '';
  const first = String(meta.content).split(',').map((s) => s.trim()).filter(Boolean)[0] || '';
  return first.replace(/\/+$/, '');
})();

const state = {
  config: null,
  servers: [],
  stats: null,
  regionStats: {},
  sysConfig: {},
  route: { view: 'home', id: null },
  viewMode: localStorage.getItem('aegis_view_mode') || 'grid',
  regionFilter: 'ALL',
  search: '',
  detail: { server: null, history: [], hours: 6, loading: false, error: null },
  worldFeatures: null,
  ws: null,
  wsConnected: false,
  wsReconnectTimer: null,
  lastSync: null,
};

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
  if (!res.ok) throw new Error(`HTTP ${res.status} (${path})`);
  return res.json();
}

/* ---------- Formatters ---------- */
function fmtBytes(b, digits = 1) {
  const n = Number(b);
  if (!isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = Math.abs(n), i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${n < 0 ? '-' : ''}${v.toFixed(v >= 100 ? 0 : digits)} ${units[i]}`;
}

function fmtMB(mb) {
  const n = Number(mb);
  if (!isFinite(n) || n < 0) return '—';
  return fmtBytes(n * 1024 * 1024, 1);
}

function fmtSpeed(bps) {
  const n = Number(bps);
  if (!isFinite(n)) return '0 B/s';
  return `${fmtBytes(n, 1)}/s`;
}

function fmtUptime(bootTime) {
  const t = Number(bootTime);
  if (!isFinite(t) || t <= 0) return '—';
  const sec = Math.max(0, (Date.now() - t) / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${String(h).padStart(2, '0')}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

function isOnline(s) {
  const ts = Number(s && (s.last_updated || s.timestamp));
  return isFinite(ts) && ts > 0 && (Date.now() - ts) < 5 * 60 * 1000;
}

function parseTrafficLimit(str) {
  if (!str) return 0;
  const m = String(str).trim().match(/^([\d.]+)\s*(B|KB|MB|GB|TB|PB)?$/i);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const unit = (m[2] || 'GB').toUpperCase();
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4, PB: 1024 ** 5 };
  return val * (mult[unit] || 1024 ** 3);
}

function monthlyTrafficBytes(s) {
  const rx = Number(s.net_rx_monthly) || 0;
  const tx = Number(s.net_tx_monthly) || 0;
  const mode = String(s.traffic_calc_type || 'total').toLowerCase();
  if (mode === 'tx' || mode === 'out') return tx;
  if (mode === 'rx' || mode === 'in') return rx;
  if (mode === 'max') return Math.max(rx, tx);
  return rx + tx;
}

function carrierName(key) {
  const c = state.config || {};
  const map = { ct: c.custom_ct_name, cu: c.custom_cu_name, cm: c.custom_cm_name, bd: c.custom_bd_name };
  const f = CARRIERS.find((x) => x.key === key);
  return map[key] || (f ? f.fallback : key);
}

function flagPath(region) {
  const cc = String(region || '').trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(cc)) return '';
  return `/flags/${cc}.svg`;
}

function osIconPath(os) {
  const s = String(os || '').toLowerCase();
  const map = [
    ['ubuntu', 'os-ubuntu.svg'],
    ['debian', 'os-debian.svg'],
    ['centos', 'os-centos.svg'],
    ['alpine', 'os-alpine.webp'],
    ['rocky', 'os-rocky.svg'],
    ['alma', 'os-alma.svg'],
    ['arch', 'os-arch.svg'],
    ['fedora', 'os-fedora.svg'],
    ['oracle', 'os-oracle.svg'],
    ['redhat', 'os-redhat.svg'],
    ['openwrt', 'os-openwrt.svg'],
    ['windows', 'os-windows.svg'],
    ['darwin', 'os-macos.svg'],
    ['mac', 'os-macos.svg'],
  ];
  for (const [kw, file] of map) {
    if (s.includes(kw)) return `/os-icons/${file}`;
  }
  return '/os-icons/os-unknown.svg';
}

function truthyFlag(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

/* ---------- SVG Visualizations ---------- */

// 240-degree Aerospace Cockpit Arc Gauge
function cockpitArc(pct, color = '#00f0ff') {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = 34;
  const cx = 46, cy = 44;
  const startDeg = 150;
  const sweepDeg = 240;
  const endDeg = startDeg + sweepDeg;
  const valDeg = startDeg + (sweepDeg * p) / 100;

  const pt = (deg, rad = r) => {
    const a = (deg * Math.PI) / 180;
    return [cx + rad * Math.cos(a), cy + rad * Math.sin(a)];
  };

  const arcPath = (d1, d2) => {
    const [x1, y1] = pt(d1);
    const [x2, y2] = pt(d2);
    const large = d2 - d1 > 180 ? 1 : 0;
    return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };

  // Calibrated tick marks around outer arc
  let ticks = '';
  for (let i = 0; i <= 12; i++) {
    const d = startDeg + (sweepDeg * i) / 12;
    const major = i % 3 === 0;
    const [x1, y1] = pt(d, r + 5);
    const [x2, y2] = pt(d, r + (major ? 9 : 7));
    ticks += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${major ? 'rgba(0,240,255,0.45)' : 'rgba(0,240,255,0.18)'}" stroke-width="${major ? 1.2 : 0.8}"/>`;
  }

  const activeColor = p >= 85 ? '#ff3b5c' : p >= 65 ? '#ffb800' : color;
  const valArc = p > 0.5 ? `<path d="${arcPath(startDeg, valDeg)}" fill="none" stroke="${activeColor}" stroke-width="5.5" stroke-linecap="butt" style="filter:drop-shadow(0 0 6px ${activeColor})"/>` : '';

  return `
    <svg viewBox="0 0 92 78">
      ${ticks}
      <path d="${arcPath(startDeg, endDeg)}" fill="none" stroke="rgba(0,240,255,0.13)" stroke-width="5.5" stroke-linecap="butt"/>
      ${valArc}
    </svg>
  `;
}

/* ---------- Geo Coordinate Resolver & Tactical World Map ---------- */
const CITY_COORDS = [
  ['phoenix', { lat: 33.45, lon: -112.07, city: 'PHOENIX' }],
  ['chuncheon', { lat: 37.88, lon: 127.73, city: 'CHUNCHEON' }],
  ['seoul', { lat: 37.57, lon: 126.98, city: 'SEOUL' }],
  ['tokyo', { lat: 35.68, lon: 139.69, city: 'TOKYO' }],
  ['osaka', { lat: 34.69, lon: 135.50, city: 'OSAKA' }],
  ['singapore', { lat: 1.35, lon: 103.82, city: 'SINGAPORE' }],
  ['hongkong', { lat: 22.32, lon: 114.17, city: 'HONG KONG' }],
  ['hong-kong', { lat: 22.32, lon: 114.17, city: 'HONG KONG' }],
  ['sanjose', { lat: 37.34, lon: -121.89, city: 'SAN JOSE' }],
  ['san-jose', { lat: 37.34, lon: -121.89, city: 'SAN JOSE' }],
  ['losangeles', { lat: 34.05, lon: -118.24, city: 'LOS ANGELES' }],
  ['la-', { lat: 34.05, lon: -118.24, city: 'LOS ANGELES' }],
  ['seattle', { lat: 47.61, lon: -122.33, city: 'SEATTLE' }],
  ['ashburn', { lat: 39.04, lon: -77.49, city: 'ASHBURN' }],
  ['newyork', { lat: 40.71, lon: -74.01, city: 'NEW YORK' }],
  ['dallas', { lat: 32.78, lon: -96.80, city: 'DALLAS' }],
  ['chicago', { lat: 41.88, lon: -87.63, city: 'CHICAGO' }],
  ['miami', { lat: 25.76, lon: -80.19, city: 'MIAMI' }],
  ['frankfurt', { lat: 50.11, lon: 8.68, city: 'FRANKFURT' }],
  ['london', { lat: 51.51, lon: -0.13, city: 'LONDON' }],
  ['amsterdam', { lat: 52.37, lon: 4.90, city: 'AMSTERDAM' }],
  ['paris', { lat: 48.86, lon: 2.35, city: 'PARIS' }],
  ['sydney', { lat: -33.87, lon: 151.21, city: 'SYDNEY' }],
  ['taipei', { lat: 25.03, lon: 121.57, city: 'TAIPEI' }],
  ['shanghai', { lat: 31.23, lon: 121.47, city: 'SHANGHAI' }],
  ['beijing', { lat: 39.90, lon: 116.41, city: 'BEIJING' }],
  ['shenzhen', { lat: 22.54, lon: 114.06, city: 'SHENZHEN' }],
  ['guangzhou', { lat: 23.13, lon: 113.26, city: 'GUANGZHOU' }],
];

const COUNTRY_COORDS = {
  US: { lat: 39.8, lon: -98.6, city: 'USA' },
  KR: { lat: 36.5, lon: 127.8, city: 'KOREA' },
  JP: { lat: 36.2, lon: 138.3, city: 'JAPAN' },
  SG: { lat: 1.35, lon: 103.82, city: 'SINGAPORE' },
  HK: { lat: 22.32, lon: 114.17, city: 'HONG KONG' },
  TW: { lat: 23.7, lon: 121.0, city: 'TAIWAN' },
  CN: { lat: 35.8, lon: 104.2, city: 'CHINA' },
  DE: { lat: 51.2, lon: 10.4, city: 'GERMANY' },
  GB: { lat: 54.0, lon: -2.0, city: 'UK' },
  UK: { lat: 54.0, lon: -2.0, city: 'UK' },
  FR: { lat: 46.2, lon: 2.2, city: 'FRANCE' },
  NL: { lat: 52.1, lon: 5.3, city: 'NETHERLANDS' },
  CA: { lat: 56.1, lon: -106.3, city: 'CANADA' },
  AU: { lat: -25.3, lon: 133.8, city: 'AUSTRALIA' },
  RU: { lat: 61.5, lon: 105.3, city: 'RUSSIA' },
  IN: { lat: 20.6, lon: 79.0, city: 'INDIA' },
  BR: { lat: -14.2, lon: -51.9, city: 'BRAZIL' },
  CH: { lat: 46.8, lon: 8.2, city: 'SWITZERLAND' },
  SE: { lat: 60.1, lon: 18.6, city: 'SWEDEN' },
  FI: { lat: 61.9, lon: 25.7, city: 'FINLAND' },
  PL: { lat: 51.9, lon: 19.1, city: 'POLAND' },
  VN: { lat: 14.1, lon: 108.3, city: 'VIETNAM' },
  TH: { lat: 15.9, lon: 101.0, city: 'THAILAND' },
  MY: { lat: 4.2, lon: 102.0, city: 'MALAYSIA' },
  ID: { lat: -0.8, lon: 113.9, city: 'INDONESIA' },
  AE: { lat: 23.4, lon: 53.8, city: 'UAE' },
};

function resolveServerGeo(s) {
  const name = String(s.name || '').toLowerCase();
  const region = String(s.region || '').trim().toUpperCase();
  for (const [kw, info] of CITY_COORDS) {
    if (name.includes(kw)) return { ...info, region: region || 'UNK' };
  }
  const fallback = COUNTRY_COORDS[region];
  if (fallback) return { ...fallback, region };
  return { lat: 20, lon: 0, city: region || 'NODE', region: region || 'UNK' };
}

function fmtCoord(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(1)}°${ns} ${Math.abs(lon).toFixed(1)}°${ew}`;
}

const MAP_W = 800;
const MAP_H = 340;

function projectGeo(lon, lat) {
  const x = ((lon + 172) / 356) * MAP_W;
  const clampedLat = Math.max(-56, Math.min(78, lat));
  const y = ((78 - clampedLat) / 134) * MAP_H;
  return [x, y];
}

function geoFeatureToPath(feature) {
  const geom = feature && feature.geometry;
  if (!geom || !geom.coordinates) return '';
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  let d = '';
  for (const poly of polys) {
    for (const ring of poly) {
      if (!ring || ring.length < 3) continue;
      // Skip Antarctica
      const avgLat = ring.reduce((acc, p) => acc + p[1], 0) / ring.length;
      if (avgLat < -60) continue;
      let seg = '';
      let prevLon = null;
      for (let i = 0; i < ring.length; i++) {
        const [lon, lat] = ring[i];
        const [x, y] = projectGeo(lon, lat);
        const jump = prevLon !== null && Math.abs(lon - prevLon) > 170;
        seg += `${i === 0 || jump ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        prevLon = lon;
      }
      d += seg + 'Z';
    }
  }
  return d;
}

async function loadWorldGeo() {
  try {
    const res = await fetch('/files/world.zh.json');
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !Array.isArray(data.features)) return;
    state.worldFeatures = data.features
      .map((f) => ({
        iso: String(f.properties?.iso_a2 || '').toUpperCase(),
        d: geoFeatureToPath(f),
      }))
      .filter((f) => f.d);
  } catch (_) {}
}

function buildWorldMapData(servers) {
  const clusters = new Map();
  const activeRegions = new Set();

  (servers || []).forEach((s) => {
    const geo = resolveServerGeo(s);
    activeRegions.add(geo.region);
    const key = `${geo.region}:${geo.city}`;
    if (!clusters.has(key)) {
      clusters.set(key, { ...geo, total: 0, online: 0, servers: [] });
    }
    const c = clusters.get(key);
    c.total += 1;
    if (isOnline(s)) c.online += 1;
    c.servers.push(s);
  });

  const list = Array.from(clusters.values());

  // Graticule lines
  let graticule = '';
  [-30, 0, 30, 60].forEach((lat) => {
    const [, y] = projectGeo(0, lat);
    graticule += `<line x1="0" y1="${y.toFixed(1)}" x2="${MAP_W}" y2="${y.toFixed(1)}" stroke="rgba(0,240,255,${lat === 0 ? 0.14 : 0.07})" stroke-width="0.8" stroke-dasharray="${lat === 0 ? '4 4' : '2 4'}"/>`;
  });
  [-120, -60, 0, 60, 120].forEach((lon) => {
    const [x] = projectGeo(lon, 0);
    graticule += `<line x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${MAP_H}" stroke="rgba(0,240,255,0.07)" stroke-width="0.8" stroke-dasharray="2 4"/>`;
  });

  // World landmass paths
  let landSvg = '';
  if (state.worldFeatures) {
    landSvg = state.worldFeatures.map((f) => {
      const isAct = activeRegions.has(f.iso);
      return `<path class="map-land ${isAct ? 'active-region' : ''}" data-map-region="${isAct ? esc(f.iso) : ''}" d="${f.d}"/>`;
    }).join('');
  }

  // Curved telemetry arcs between clusters
  let arcsSvg = '';
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const [x1, y1] = projectGeo(list[i].lon, list[i].lat);
      const [x2, y2] = projectGeo(list[j].lon, list[j].lat);
      const mx = (x1 + x2) / 2;
      const dist = Math.hypot(x2 - x1, y2 - y1);
      const my = Math.min(y1, y2) - Math.min(72, dist * 0.22);
      arcsSvg += `<path class="map-arc" d="M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}"/>`;
    }
  }

  // Pulsing coordinate beacons + HUD callout tags
  let beaconsSvg = '';
  list.forEach((c) => {
    const [x, y] = projectGeo(c.lon, c.lat);
    const allOnline = c.online > 0;
    const col = allOnline ? '#00ffa3' : '#ff3b5c';
    const flipLeft = x > MAP_W * 0.68;
    const dx = flipLeft ? -14 : 14;
    const dy = y < 60 ? 22 : -18;
    const tx = x + dx;
    const ty = y + dy;
    const anchor = flipLeft ? 'end' : 'start';
    const boxW = 128;
    const boxX = flipLeft ? tx - boxW - 4 : tx + 4;

    beaconsSvg += `
      <g class="map-beacon-group" data-map-region="${esc(c.region)}">
        <line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="${col}" stroke-width="1" opacity="0.75"/>
        <circle class="radar-node-pulse" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="none" stroke="${col}" stroke-width="1.2"/>
        <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.2" fill="${col}" style="filter:drop-shadow(0 0 7px ${col})"/>
        <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.6" fill="#02060e"/>
        <rect x="${boxX.toFixed(1)}" y="${(ty - 14).toFixed(1)}" width="${boxW}" height="28" rx="2" fill="rgba(4,12,26,0.88)" stroke="${col}" stroke-width="0.9" stroke-opacity="0.7"/>
        <text x="${(flipLeft ? tx - 10 : tx + 10).toFixed(1)}" y="${(ty - 2).toFixed(1)}" text-anchor="${anchor}" fill="#eaf6ff" font-family="Orbitron, JetBrains Mono, monospace" font-size="8.5" font-weight="700">${esc(c.region)} · ${esc(c.city)} ×${c.total}</text>
        <text x="${(flipLeft ? tx - 10 : tx + 10).toFixed(1)}" y="${(ty + 9.5).toFixed(1)}" text-anchor="${anchor}" fill="#00f0ff" font-family="JetBrains Mono, monospace" font-size="7.8">${fmtCoord(c.lat, c.lon)}</text>
      </g>
    `;
  });

  const svg = `
    <svg class="world-map-svg" viewBox="0 0 ${MAP_W} ${MAP_H}" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient id="scanBarGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#00f0ff" stop-opacity="0"/>
          <stop offset="50%" stop-color="#00f0ff" stop-opacity="0.14"/>
          <stop offset="100%" stop-color="#00f0ff" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${graticule}
      ${landSvg}
      <rect class="map-scan-bar" x="0" y="0" width="76" height="${MAP_H}" fill="url(#scanBarGrad)"/>
      ${arcsSvg}
      ${beaconsSvg}
    </svg>
  `;

  return { svg, clusters: list };
}

// Carrier Latency Sparkline SVG
function sparklineSvg(values, color) {
  const vals = (values || []).map((v) => (v == null || !isFinite(Number(v)) ? null : Number(v)));
  const clean = vals.filter((v) => v != null);
  if (clean.length < 2) {
    return `<svg viewBox="0 0 120 18" preserveAspectRatio="none"><line x1="0" y1="15" x2="120" y2="15" stroke="rgba(0,240,255,0.16)" stroke-width="1" stroke-dasharray="2 2"/></svg>`;
  }
  const max = Math.max(...clean, 1);
  const min = Math.min(...clean, 0);
  const span = Math.max(max - min, 1);
  const step = 120 / Math.max(vals.length - 1, 1);

  let d = '';
  let penDown = false;
  vals.forEach((v, i) => {
    if (v == null) { penDown = false; return; }
    const x = (i * step).toFixed(1);
    const y = (16 - ((v - min) / span) * 13).toFixed(1);
    d += `${penDown ? 'L' : 'M'}${x},${y} `;
    penDown = true;
  });

  return `<svg viewBox="0 0 120 18" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

// Full Detail Line Chart SVG
function detailChartSvg(seriesList, unit = '') {
  const W = 620, H = 170, padL = 42, padR = 12, padT = 12, padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const allVals = seriesList.flatMap((s) => s.values.filter((v) => v != null && isFinite(v)));
  if (allVals.length < 2) {
    return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-3)" font-family="JetBrains Mono" font-size="11">NO TELEMETRY SAMPLES</text></svg>`;
  }
  const max = Math.max(...allVals, 1);
  const min = Math.min(...allVals, 0);
  const span = Math.max(max - min, 0.01);

  let grid = '';
  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH * i) / 3;
    const val = max - (span * i) / 3;
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(0,240,255,0.1)" stroke-width="1"/>`;
    grid += `<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-family="JetBrains Mono" font-size="9">${val.toFixed(val >= 100 ? 0 : 1)}${esc(unit)}</text>`;
  }

  let paths = '';
  seriesList.forEach((s) => {
    const n = s.values.length;
    let d = '';
    let pen = false;
    s.values.forEach((v, i) => {
      if (v == null || !isFinite(v)) { pen = false; return; }
      const x = padL + (plotW * i) / Math.max(n - 1, 1);
      const y = padT + plotH - ((v - min) / span) * plotH;
      d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
      pen = true;
    });
    if (d) {
      paths += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round"/>`;
    }
  });

  return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}">${grid}${paths}</svg>`;
}

/* ---------- Render Home View ---------- */
function renderHome() {
  const app = $('#app');
  const allServers = state.servers || [];
  const onlineCount = allServers.filter(isOnline).length;
  const totalCount = allServers.length;
  const offlineCount = totalCount - onlineCount;
  const onlinePct = totalCount > 0 ? Math.round((onlineCount / totalCount) * 100) : 0;

  const stats = state.stats || {};
  const rxSpeed = Number(stats.globalSpeedIn) || allServers.reduce((a, s) => a + (Number(s.net_in_speed) || 0), 0);
  const txSpeed = Number(stats.globalSpeedOut) || allServers.reduce((a, s) => a + (Number(s.net_out_speed) || 0), 0);
  const rxTotal = Number(stats.globalNetRx) || allServers.reduce((a, s) => a + (Number(s.net_rx) || 0), 0);
  const txTotal = Number(stats.globalNetTx) || allServers.reduce((a, s) => a + (Number(s.net_tx) || 0), 0);
  const rxRatio = rxTotal + txTotal > 0 ? Math.round((rxTotal / (rxTotal + txTotal)) * 100) : 50;

  const totalCores = allServers.reduce((a, s) => a + (Number(s.cpu_cores) || 0), 0);
  const totalRamMb = allServers.reduce((a, s) => a + (Number(s.ram_total) || 0), 0);
  const usedRamMb = allServers.reduce((a, s) => a + (Number(s.ram_used) || 0), 0);
  const avgCpu = onlineCount > 0
    ? allServers.filter(isOnline).reduce((a, s) => a + (Number(s.cpu) || 0), 0) / onlineCount
    : 0;

  // Region filter counts
  const regionMap = {};
  allServers.forEach((s) => {
    const r = String(s.region || 'UNK').toUpperCase();
    regionMap[r] = (regionMap[r] || 0) + 1;
  });
  const regions = Object.entries(regionMap).sort((a, b) => b[1] - a[1]);

  // Apply search & region filter
  const q = state.search.trim().toLowerCase();
  const filtered = allServers.filter((s) => {
    if (state.regionFilter !== 'ALL' && String(s.region || 'UNK').toUpperCase() !== state.regionFilter) {
      return false;
    }
    if (!q) return true;
    const hay = `${s.name || ''} ${s.region || ''} ${s.server_group || ''} ${s.tags || ''} ${s.os || ''}`.toLowerCase();
    return hay.includes(q);
  });

  // Group servers
  const groups = new Map();
  filtered.forEach((s) => {
    const g = (s.server_group && String(s.server_group).trim()) || 'DEFAULT SECTOR';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  });

  const chipsHtml = [
    `<button class="region-chip ${state.regionFilter === 'ALL' ? 'active' : ''}" data-region="ALL">ALL NODES <span class="chip-count">${totalCount}</span></button>`,
    ...regions.map(([code, count]) => {
      const fp = flagPath(code);
      return `<button class="region-chip ${state.regionFilter === code ? 'active' : ''}" data-region="${esc(code)}">${fp ? `<img src="${fp}" alt="${esc(code)}"/>` : ''}${esc(code)} <span class="chip-count">${count}</span></button>`;
    })
  ].join('');

  let groupsHtml = '';
  if (filtered.length === 0) {
    groupsHtml = `<div class="hud-panel" style="text-align:center;padding:40px;font-family:var(--mono);color:var(--text-3);">NO MATCHING TELEMETRY NODES</div>`;
  } else if (state.viewMode === 'list') {
    groupsHtml = renderListView(filtered);
  } else {
    groups.forEach((list, groupName) => {
      groupsHtml += `
        <section class="group-block">
          <div class="group-title-bar">
            <span>// ${esc(groupName)}</span>
            <span class="group-count">${list.length} NODES</span>
          </div>
          <div class="node-grid">
            ${list.map((s, idx) => renderNodeCard(s, idx)).join('')}
          </div>
        </section>
      `;
    });
  }

  const worldMap = buildWorldMapData(allServers);

  app.innerHTML = `
    <section class="command-deck">
      <div class="hud-panel map-panel">
        <div class="panel-head">
          <span class="panel-label">GLOBAL TELEMETRY MAP // LIVE COORDINATES</span>
          <span class="panel-code">${worldMap.clusters.length} CLUSTERS · ${onlineCount}/${totalCount} ONLINE</span>
        </div>
        <div class="map-stage">
          ${worldMap.svg}
        </div>
        <div class="map-coord-footer">
          <div class="coord-pills">
            ${worldMap.clusters.map((c) => `
              <span class="coord-item" data-map-region="${esc(c.region)}">
                <span class="coord-dot ${c.online > 0 ? '' : 'offline'}"></span>
                <span>${esc(c.region)}·${esc(c.city)}</span>
                <span class="coord-deg">${fmtCoord(c.lat, c.lon)}</span>
              </span>
            `).join('')}
          </div>
          <span>HEALTH <strong style="color:var(--emerald)">${onlinePct}%</strong></span>
        </div>
      </div>

      <div class="telemetry-matrix">
        <div class="metric-module">
          <div class="mod-head">
            <span>FLEET STATUS</span>
            <span class="mod-tag">LIVE</span>
          </div>
          <div class="mod-primary">
            <span class="mod-big emerald">${String(onlineCount).padStart(2, '0')}</span>
            <span class="mod-sub">/ ${String(totalCount).padStart(2, '0')} ONLINE · ${offlineCount} OFFLINE</span>
          </div>
          <div class="hud-bar-track"><div class="hud-bar-fill" style="width:${onlinePct}%"></div></div>
        </div>

        <div class="metric-module">
          <div class="mod-head">
            <span>REALTIME THROUGHPUT</span>
            <span class="mod-tag">IO/SEC</span>
          </div>
          <div class="mod-split">
            <div>
              <div class="split-lbl">DOWNLINK ↓ RX</div>
              <div class="split-val rx">${fmtSpeed(rxSpeed)}</div>
            </div>
            <div>
              <div class="split-lbl">UPLINK ↑ TX</div>
              <div class="split-val tx">${fmtSpeed(txSpeed)}</div>
            </div>
          </div>
          <div class="hud-bar-track">
            <div class="hud-bar-fill rx-seg" style="width:${Math.min(100, Math.max(12, Math.round((rxSpeed / Math.max(rxSpeed + txSpeed, 1)) * 100)))}%"></div>
          </div>
        </div>

        <div class="metric-module">
          <div class="mod-head">
            <span>AGGREGATE TRAFFIC</span>
            <span class="mod-tag">TOTAL</span>
          </div>
          <div class="mod-split">
            <div>
              <div class="split-lbl">TOTAL ↓ RX</div>
              <div class="split-val rx">${fmtBytes(rxTotal)}</div>
            </div>
            <div>
              <div class="split-lbl">TOTAL ↑ TX</div>
              <div class="split-val tx">${fmtBytes(txTotal)}</div>
            </div>
          </div>
          <div class="hud-bar-track">
            <div class="hud-bar-fill rx-seg" style="width:${rxRatio}%"></div>
            <div class="hud-bar-fill tx-seg" style="width:${100 - rxRatio}%"></div>
          </div>
        </div>

        <div class="metric-module">
          <div class="mod-head">
            <span>COMPUTE MATRIX</span>
            <span class="mod-tag">${totalCores} vCPU</span>
          </div>
          <div class="mod-primary">
            <span class="mod-big cyan">${avgCpu.toFixed(1)}%</span>
            <span class="mod-sub">AVG CPU · RAM ${fmtMB(usedRamMb)} / ${fmtMB(totalRamMb)}</span>
          </div>
          <div class="hud-bar-track"><div class="hud-bar-fill" style="width:${Math.min(100, Math.round((usedRamMb / Math.max(totalRamMb, 1)) * 100))}%"></div></div>
        </div>
      </div>
    </section>

    <section class="region-rail">
      <div class="rail-chips">${chipsHtml}</div>
      <div class="rail-meta">SHOWING ${filtered.length} OF ${totalCount} TELEMETRY UNITS</div>
    </section>

    ${groupsHtml}
  `;

  // Bind region chips
  app.querySelectorAll('.region-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.regionFilter = btn.dataset.region;
      renderHome();
    });
  });

  // Bind map beacon / country / coord-pill click -> toggle region filter
  app.querySelectorAll('[data-map-region]').forEach((el) => {
    const r = el.dataset.mapRegion;
    if (!r) return;
    el.addEventListener('click', () => {
      state.regionFilter = state.regionFilter === r ? 'ALL' : r;
      renderHome();
    });
  });

  // Bind node click -> detail route
  app.querySelectorAll('[data-server-id]').forEach((el) => {
    el.addEventListener('click', () => {
      location.hash = `#/server/${encodeURIComponent(el.dataset.serverId)}`;
    });
  });
}

function renderNodeCard(s, idx) {
  const online = isOnline(s);
  const cpu = Math.max(0, Math.min(100, Number(s.cpu) || 0));
  const ramPct = s.ram_total > 0 ? (s.ram_used / s.ram_total) * 100 : 0;
  const diskPct = s.disk_total > 0 ? (s.disk_used / s.disk_total) * 100 : 0;
  const fp = flagPath(s.region);
  const osIcon = osIconPath(s.os);
  const hasV4 = truthyFlag(s.ip_v4);
  const hasV6 = truthyFlag(s.ip_v6);
  const ipTag = hasV4 && hasV6 ? 'IPv4/6' : hasV6 ? 'IPv6' : hasV4 ? 'IPv4' : '';

  // Monthly traffic
  const monthlyUsed = monthlyTrafficBytes(s);
  const limitBytes = parseTrafficLimit(s.traffic_limit);
  const quotaPct = limitBytes > 0 ? Math.min(100, (monthlyUsed / limitBytes) * 100) : 0;

  // Tri-carrier latency matrix
  let carriersHtml = '';
  const pingArr = Array.isArray(s.ping) ? s.ping : [];
  const lossArr = Array.isArray(s.loss) ? s.loss : [];
  const activeCarriers = CARRIERS.filter((c) => {
    const cur = s[`ping_${c.key}`];
    const hasHist = pingArr.some((p) => p && p[c.key] != null && p[c.key] > 0);
    return (cur != null && cur > 0) || hasHist;
  });

  if (activeCarriers.length > 0 && state.sysConfig?.show_three_net_details !== false) {
    carriersHtml = `
      <div class="carrier-matrix">
        ${activeCarriers.map((c) => {
          const vals = pingArr.map((p) => (p ? p[c.key] : null));
          const latestPing = Number(s[`ping_${c.key}`]) || vals.filter((v) => v != null).slice(-1)[0] || 0;
          const latestLoss = Number(s[`loss_${c.key}`]) || (lossArr.length ? Number(lossArr[lossArr.length - 1]?.[c.key]) || 0 : 0);
          const msCls = latestPing >= 240 ? 'bad' : latestPing >= 140 ? 'warn' : '';
          const lossCls = latestLoss >= 5 ? 'bad' : latestLoss >= 1 ? 'warn' : '';
          return `
            <div class="carrier-row">
              <span class="carrier-name">${esc(carrierName(c.key))}</span>
              <div class="carrier-spark">${sparklineSvg(vals, c.color)}</div>
              <span class="carrier-ms ${msCls}">${latestPing > 0 ? `${Math.round(latestPing)}ms` : '—'}</span>
              <span class="carrier-loss ${lossCls}">${latestLoss.toFixed(latestLoss > 0 && latestLoss < 1 ? 1 : 0)}%</span>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  return `
    <article class="node-card ${online ? '' : 'offline'}" data-server-id="${esc(s.id)}">
      <div class="node-head">
        <div class="node-id-group">
          ${fp ? `<img class="node-flag" src="${fp}" alt="${esc(s.region)}"/>` : ''}
          <img class="node-os" src="${osIcon}" alt="" onerror="this.style.display='none'"/>
          <div class="node-name-wrap">
            <div class="node-name">${esc(s.name)}</div>
            <div class="node-sub">UNIT-${String(idx + 1).padStart(2, '0')} · ${esc(s.arch || 'linux')} · UP ${fmtUptime(s.boot_time)}</div>
          </div>
        </div>
        <div class="node-badges">
          ${ipTag ? `<span class="ip-pill">${ipTag}</span>` : ''}
          <span class="status-pill ${online ? '' : 'offline'}"><span class="status-dot"></span>${online ? 'ONLINE' : 'OFFLINE'}</span>
        </div>
      </div>

      <div class="cockpit-gauges">
        <div class="arc-gauge">
          <div class="arc-wrap">
            ${cockpitArc(cpu, '#00f0ff')}
            <div class="arc-val">${Math.round(cpu)}%</div>
          </div>
          <div class="arc-label">CPU</div>
          <div class="arc-detail">${s.cpu_cores || 1} ${(Number(s.cpu_cores) || 1) === 1 ? 'Core' : 'Cores'}</div>
        </div>
        <div class="arc-gauge">
          <div class="arc-wrap">
            ${cockpitArc(ramPct, '#00ffa3')}
            <div class="arc-val">${Math.round(ramPct)}%</div>
          </div>
          <div class="arc-label">RAM</div>
          <div class="arc-detail">${fmtMB(s.ram_used)} / ${fmtMB(s.ram_total)}</div>
        </div>
        <div class="arc-gauge">
          <div class="arc-wrap">
            ${cockpitArc(diskPct, '#38bdf8')}
            <div class="arc-val">${Math.round(diskPct)}%</div>
          </div>
          <div class="arc-label">DISK</div>
          <div class="arc-detail">${fmtMB(s.disk_used)} / ${fmtMB(s.disk_total)}</div>
        </div>
      </div>

      <div class="node-telemetry-grid">
        <div class="tel-cell">
          <span class="tel-k">LIVE NETWORK</span>
          <span class="tel-v"><span class="up">↑ ${fmtSpeed(s.net_out_speed)}</span> · <span class="dn">↓ ${fmtSpeed(s.net_in_speed)}</span></span>
        </div>
        <div class="tel-cell">
          <span class="tel-k">LOAD AVERAGE</span>
          <span class="tel-v">${esc(s.load_avg || '0.00 0.00 0.00')}</span>
        </div>
        <div class="tel-cell">
          <span class="tel-k">TOTAL TRAFFIC</span>
          <span class="tel-v">↑ ${fmtBytes(s.net_tx)} · ↓ ${fmtBytes(s.net_rx)}</span>
        </div>
        <div class="tel-cell">
          <span class="tel-k">MONTHLY FLOW</span>
          <span class="tel-v">${limitBytes > 0 ? `${fmtBytes(monthlyUsed)} / ${fmtBytes(limitBytes, 0)}` : `↑ ${fmtBytes(s.net_tx_monthly)} · ↓ ${fmtBytes(s.net_rx_monthly)}`}</span>
        </div>
      </div>

      ${limitBytes > 0 ? `
        <div class="quota-row">
          <div class="quota-head"><span>QUOTA ALLOCATION</span><span>${quotaPct.toFixed(1)}%</span></div>
          <div class="quota-track"><div class="quota-fill" style="width:${quotaPct.toFixed(1)}%"></div></div>
        </div>
      ` : ''}

      ${carriersHtml}
    </article>
  `;
}

function renderListView(servers) {
  return `
    <div class="node-table-wrap">
      <table class="node-table">
        <thead>
          <tr>
            <th>NODE</th>
            <th>STATUS</th>
            <th>CPU</th>
            <th>RAM</th>
            <th>DISK</th>
            <th>LIVE NET</th>
            <th>LOAD</th>
            <th>UPTIME</th>
          </tr>
        </thead>
        <tbody>
          ${servers.map((s) => {
            const online = isOnline(s);
            const cpu = Math.round(Number(s.cpu) || 0);
            const ram = s.ram_total > 0 ? Math.round((s.ram_used / s.ram_total) * 100) : 0;
            const disk = s.disk_total > 0 ? Math.round((s.disk_used / s.disk_total) * 100) : 0;
            const fp = flagPath(s.region);
            return `
              <tr data-server-id="${esc(s.id)}">
                <td><div style="display:flex;align-items:center;gap:8px;">${fp ? `<img src="${fp}" style="width:18px;height:13px;border-radius:1px"/>` : ''}<strong>${esc(s.name)}</strong></div></td>
                <td><span class="status-pill ${online ? '' : 'offline'}"><span class="status-dot"></span>${online ? 'ONLINE' : 'OFFLINE'}</span></td>
                <td><div class="mini-bar"><div class="mini-bar-track"><div class="mini-bar-fill" style="width:${cpu}%"></div></div><span>${cpu}%</span></div></td>
                <td><div class="mini-bar"><div class="mini-bar-track"><div class="mini-bar-fill" style="width:${ram}%;background:var(--emerald)"></div></div><span>${ram}%</span></div></td>
                <td><div class="mini-bar"><div class="mini-bar-track"><div class="mini-bar-fill" style="width:${disk}%;background:var(--sky)"></div></div><span>${disk}%</span></div></td>
                <td><span style="color:var(--emerald)">↑ ${fmtSpeed(s.net_out_speed)}</span> / <span style="color:var(--sky)">↓ ${fmtSpeed(s.net_in_speed)}</span></td>
                <td>${esc(s.load_avg || '—')}</td>
                <td>${fmtUptime(s.boot_time)}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

/* ---------- Render Detail View ---------- */
async function loadDetail(id) {
  state.detail = { ...state.detail, loading: true, error: null };
  renderDetail();
  try {
    const [server, history] = await Promise.all([
      getJson(`/api/server?id=${encodeURIComponent(id)}`),
      getJson(`/api/history/all?id=${encodeURIComponent(id)}&hours=${state.detail.hours}`).catch(() => []),
    ]);
    state.detail = { ...state.detail, server, history: Array.isArray(history) ? history : [], loading: false };
  } catch (err) {
    state.detail = { ...state.detail, loading: false, error: err.message };
  }
  renderDetail();
}

function renderDetail() {
  const app = $('#app');
  const { server: s, history, hours, loading, error } = state.detail;

  if (loading && !s) {
    app.innerHTML = `<div class="boot-screen"><div class="boot-ring"></div><div class="boot-text">ACQUIRING NODE TELEMETRY...</div></div>`;
    return;
  }
  if (error || !s) {
    app.innerHTML = `
      <div class="detail-topbar"><button class="back-hud-btn" id="back-btn">← RETURN TO FLEET</button></div>
      <div class="hud-panel" style="padding:36px;text-align:center;color:var(--red);font-family:var(--mono);">${esc(error || 'NODE NOT FOUND')}</div>
    `;
    $('#back-btn')?.addEventListener('click', () => { location.hash = '#/'; });
    return;
  }

  const online = isOnline(s);
  const ramPct = s.ram_total > 0 ? ((s.ram_used / s.ram_total) * 100).toFixed(1) : '0.0';
  const cpuHist = history.map((r) => (r.cpu == null ? null : Number(r.cpu)));
  const ramHist = history.map((r) => (r.ram_used != null && s.ram_total > 0 ? (Number(r.ram_used) / s.ram_total) * 100 : null));
  const netInHist = history.map((r) => (r.net_in_speed == null ? null : Number(r.net_in_speed) / 1024));
  const netOutHist = history.map((r) => (r.net_out_speed == null ? null : Number(r.net_out_speed) / 1024));
  const pingCt = history.map((r) => (r.ping_ct == null ? null : Number(r.ping_ct)));
  const pingCu = history.map((r) => (r.ping_cu == null ? null : Number(r.ping_cu)));
  const pingCm = history.map((r) => (r.ping_cm == null ? null : Number(r.ping_cm)));

  app.innerHTML = `
    <div class="detail-topbar">
      <div style="display:flex;align-items:center;gap:14px;">
        <button class="back-hud-btn" id="back-btn">← RETURN TO FLEET</button>
        <div>
          <div style="font-family:var(--display);font-size:16px;font-weight:700;letter-spacing:0.08em;">${esc(s.name)}</div>
          <div style="font-family:var(--mono);font-size:11px;color:var(--text-3);">${esc(s.os || '')} · ${esc(s.kernel_version || '')}</div>
        </div>
        <span class="status-pill ${online ? '' : 'offline'}"><span class="status-dot"></span>${online ? 'ONLINE' : 'OFFLINE'}</span>
      </div>
      <div class="range-pills">
        ${[1, 6, 24].map((h) => `<button class="range-btn ${hours === h ? 'active' : ''}" data-hours="${h}">${h}H</button>`).join('')}
      </div>
    </div>

    <div class="spec-grid">
      <div class="spec-card"><div class="spec-k">CPU ARCHITECTURE</div><div class="spec-v">${esc(s.cpu_info || s.arch || '—')} × ${s.cpu_cores || 1}</div></div>
      <div class="spec-card"><div class="spec-k">MEMORY / DISK</div><div class="spec-v">${fmtMB(s.ram_used)} / ${fmtMB(s.ram_total)} · ${fmtMB(s.disk_total)}</div></div>
      <div class="spec-card"><div class="spec-k">UPTIME / LOAD</div><div class="spec-v">${fmtUptime(s.boot_time)} · ${esc(s.load_avg || '—')}</div></div>
      <div class="spec-card"><div class="spec-k">LIVE THROUGHPUT</div><div class="spec-v"><span style="color:var(--emerald)">↑ ${fmtSpeed(s.net_out_speed)}</span> · <span style="color:var(--sky)">↓ ${fmtSpeed(s.net_in_speed)}</span></div></div>
    </div>

    <div class="charts-grid">
      <div class="chart-panel">
        <div class="chart-head"><span class="chart-title">CPU TELEMETRY (%)</span><span class="chart-now">${(Number(s.cpu) || 0).toFixed(1)}%</span></div>
        ${detailChartSvg([{ color: '#00f0ff', values: cpuHist }], '%')}
      </div>
      <div class="chart-panel">
        <div class="chart-head"><span class="chart-title">MEMORY UTILIZATION (%)</span><span class="chart-now">${ramPct}%</span></div>
        ${detailChartSvg([{ color: '#00ffa3', values: ramHist }], '%')}
      </div>
      <div class="chart-panel">
        <div class="chart-head"><span class="chart-title">NETWORK I/O (KB/S)</span><span class="chart-now">↑ ${fmtSpeed(s.net_out_speed)} / ↓ ${fmtSpeed(s.net_in_speed)}</span></div>
        ${detailChartSvg([{ color: '#00ffa3', values: netOutHist }, { color: '#38bdf8', values: netInHist }], '')}
      </div>
      <div class="chart-panel">
        <div class="chart-head"><span class="chart-title">CARRIER LATENCY (MS)</span><span class="chart-now">${esc(carrierName('ct'))} ${Math.round(s.ping_ct || 0)}ms</span></div>
        ${detailChartSvg([{ color: '#00f0ff', values: pingCt }, { color: '#00ffa3', values: pingCu }, { color: '#ffb800', values: pingCm }], 'ms')}
      </div>
    </div>
  `;

  $('#back-btn')?.addEventListener('click', () => { location.hash = '#/'; });
  app.querySelectorAll('.range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.detail.hours = Number(btn.dataset.hours) || 6;
      loadDetail(s.id);
    });
  });
}

/* ---------- Routing, WebSocket & Clock ---------- */
function parseRoute() {
  const hash = location.hash || '#/';
  const m = hash.match(/^#\/server\/([^/?#]+)/);
  if (m) return { view: 'detail', id: decodeURIComponent(m[1]) };
  return { view: 'home', id: null };
}

function handleRoute() {
  state.route = parseRoute();
  if (state.route.view === 'detail' && state.route.id) {
    loadDetail(state.route.id);
  } else {
    renderHome();
  }
}

function setWsStatus(live) {
  state.wsConnected = live;
  const badge = $('#ws-status');
  const label = $('#ws-label');
  if (badge) badge.classList.toggle('offline', !live);
  if (label) label.textContent = live ? 'TELEMETRY LIVE' : 'POLLING SYNC';
}

function connectWs() {
  if (state.ws) { try { state.ws.close(); } catch (_) {} }
  try {
    const ws = new WebSocket(wsUrl({ subscribe: 'all' }));
    state.ws = ws;
    ws.onopen = () => setWsStatus(true);
    ws.onclose = () => {
      setWsStatus(false);
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = setTimeout(connectWs, 5000);
    };
    ws.onerror = () => setWsStatus(false);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && msg.type === 'metrics' && msg.serverId && msg.data) {
          const target = state.servers.find((x) => x.id === msg.serverId);
          if (target) {
            Object.assign(target, msg.data, { last_updated: Date.now() });
            state.lastSync = new Date();
            if (state.route.view === 'home') renderHome();
          }
        }
      } catch (_) {}
    };
  } catch (_) {
    setWsStatus(false);
  }
}

async function fetchServers() {
  const data = await getJson('/api/servers');
  state.servers = Array.isArray(data.servers) ? data.servers : [];
  state.stats = data.stats || null;
  state.regionStats = data.regionStats || {};
  state.sysConfig = data.sysConfig || {};
  state.lastSync = new Date();
  const syncEl = $('#footer-sync');
  if (syncEl) syncEl.textContent = `LAST SYNC ${state.lastSync.toTimeString().slice(0, 8)}`;
  if (state.route.view === 'home') renderHome();
}

function startClock() {
  const tick = () => {
    const el = $('#hud-clock');
    if (el) el.textContent = `${new Date().toTimeString().slice(0, 8)} LOCAL`;
  };
  tick();
  setInterval(tick, 1000);
}

function initControls() {
  $('#brand-home')?.addEventListener('click', () => { location.hash = '#/'; });

  $('#search-input')?.addEventListener('input', (e) => {
    state.search = e.target.value || '';
    if (state.route.view === 'home') renderHome();
  });

  const gridBtn = $('#view-grid-btn');
  const listBtn = $('#view-list-btn');
  const syncViewBtns = () => {
    gridBtn?.classList.toggle('active', state.viewMode === 'grid');
    listBtn?.classList.toggle('active', state.viewMode === 'list');
  };
  syncViewBtns();

  gridBtn?.addEventListener('click', () => {
    state.viewMode = 'grid';
    localStorage.setItem('aegis_view_mode', 'grid');
    syncViewBtns();
    if (state.route.view === 'home') renderHome();
  });

  listBtn?.addEventListener('click', () => {
    state.viewMode = 'list';
    localStorage.setItem('aegis_view_mode', 'list');
    syncViewBtns();
    if (state.route.view === 'home') renderHome();
  });

  const savedTheme = localStorage.getItem('aegis_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  $('#theme-toggle')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('aegis_theme', next);
  });
}

async function boot() {
  startClock();
  initControls();
  window.addEventListener('hashchange', handleRoute);

  try {
    state.config = await getJson('/api/config');
    if (state.config?.site_title) {
      document.title = state.config.site_title;
      const titleEl = $('#site-title');
      if (titleEl) titleEl.textContent = state.config.site_title;
    }
    if (state.config?.version) {
      const powered = $('#powered-link');
      if (powered) powered.textContent = `Powered by CF-Server-Monitor v${state.config.version}`;
    }
  } catch (_) {}

  await Promise.all([fetchServers(), loadWorldGeo()]);
  handleRoute();
  connectWs();
  setInterval(fetchServers, 30000);
}

boot();
