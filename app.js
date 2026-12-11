import { decryptPayload } from "./crypto.js";
import {
  computeSchedule,
  calcPMT,
  findCurrentPeriodIndex,
  formatDDMMMYY,
  round2,
} from "./mortgage.js";

const SESSION_PW_KEY = "hk_mortgage_vault_pw_v1";
const LOCAL_OVERRIDES_KEY = "hk_mortgage_local_overrides_v1";

const state = {
  payload: null, // Decrypted { config, hiborDaily, holidays, meta }
  localConfigPatch: {},
  localOverrides: { hibor: {}, cap: {}, prepay: {} },
  schedule: null,
  currentIdx: 0,
  chartMode: "hibor",
  tableFilter: "recent",
  tableSearch: "",
};

// Formatters
const fmtHKD = (n) =>
  `HK$${Number(n || 0).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const fmtNum = (n) =>
  Number(n || 0).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const fmtPct = (n, dec = 3) => `${(Number(n || 0) * 100).toFixed(dec)}%`;

function getTodayHKTISO() {
  const now = new Date();
  const hkt = new Date(now.getTime() + 8 * 3600 * 1000);
  return hkt.toISOString().slice(0, 10);
}

function loadLocalOverrides() {
  try {
    const raw = localStorage.getItem(LOCAL_OVERRIDES_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed.overrides) state.localOverrides = parsed.overrides;
    if (parsed.configPatch) state.localConfigPatch = parsed.configPatch;
  } catch {
    // ignore corrupt storage
  }
}

function saveLocalOverrides() {
  try {
    localStorage.setItem(
      LOCAL_OVERRIDES_KEY,
      JSON.stringify({
        overrides: state.localOverrides,
        configPatch: state.localConfigPatch,
      })
    );
  } catch {
    // ignore quota errors
  }
}

function hasAnyLocalEdits() {
  return (
    Object.keys(state.localOverrides.hibor || {}).length > 0 ||
    Object.keys(state.localOverrides.cap || {}).length > 0 ||
    Object.keys(state.localOverrides.prepay || {}).length > 0 ||
    Object.keys(state.localConfigPatch || {}).length > 0
  );
}

function getEffectiveConfig() {
  return {
    ...state.payload.config,
    ...state.localConfigPatch,
  };
}

function buildExportableConfigJSON() {
  const base = getEffectiveConfig();
  const merged = {
    principal: base.principal,
    years: base.years,
    drawdownDate: base.drawdownDate,
    paymentDay: base.paymentDay,
    spread: base.spread,
    initialHibor: base.initialHibor,
    initialCap: base.initialCap,
    dayCountBasis: base.dayCountBasis,
    hiborOverrides: { ...(base.hiborOverrides || {}), ...(state.localOverrides.hibor || {}) },
    capOverrides: { ...(base.capOverrides || {}), ...(state.localOverrides.cap || {}) },
    prepayments: { ...(base.prepayments || {}), ...(state.localOverrides.prepay || {}) },
  };
  return JSON.stringify(merged, null, 2);
}

// ============ AUTH & INIT ============
let cachedEnvelope = null;

async function fetchEnvelope() {
  if (cachedEnvelope) return cachedEnvelope;
  const resp = await fetch(`data.enc.json?t=${Date.now()}`, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`無法載入加密數據檔 data.enc.json (HTTP ${resp.status})`);
  }
  cachedEnvelope = await resp.json();
  return cachedEnvelope;
}

async function unlockWithPassword(password, remember) {
  const errEl = document.getElementById("unlock-error");
  const btnEl = document.getElementById("unlock-btn");
  errEl.hidden = true;
  btnEl.disabled = true;
  btnEl.textContent = "正在解密驗證…";

  try {
    const envelope = await fetchEnvelope();
    const decrypted = await decryptPayload(envelope, password);
    state.payload = decrypted;
    if (remember) {
      sessionStorage.setItem(SESSION_PW_KEY, password);
    } else {
      sessionStorage.removeItem(SESSION_PW_KEY);
    }
    loadLocalOverrides();
    document.getElementById("lock-screen").hidden = true;
    document.getElementById("app-shell").hidden = false;
    recomputeAndRender(true);
  } catch (err) {
    sessionStorage.removeItem(SESSION_PW_KEY);
    errEl.textContent = err.message || "密碼不正確或檔案損毀";
    errEl.hidden = false;
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = "解鎖並載入按揭資料";
  }
}

function lockVault() {
  sessionStorage.removeItem(SESSION_PW_KEY);
  state.payload = null;
  state.schedule = null;
  document.getElementById("vault-password").value = "";
  document.getElementById("app-shell").hidden = true;
  document.getElementById("lock-screen").hidden = false;
  document.getElementById("vault-password").focus();
}

// ============ COMPUTE & RENDER ============
function recomputeAndRender(initSimulator = false) {
  const cfg = getEffectiveConfig();
  state.schedule = computeSchedule(
    cfg,
    state.payload.hiborDaily || {},
    state.payload.holidays || [],
    state.localOverrides
  );
  const todayISO = getTodayHKTISO();
  state.currentIdx = findCurrentPeriodIndex(state.schedule.rows, todayISO);

  renderHeader();
  renderKPIs();
  renderRateChangeAlert();
  if (initSimulator) {
    populateSimulatorControls();
  }
  updateSimulatorOutput();
  renderChart();
  renderTable();
  document.getElementById("btn-reset-overrides").hidden = !hasAnyLocalEdits();
}

function renderHeader() {
  const meta = state.payload.meta || {};
  const hiborEl = document.getElementById("hdr-latest-hibor");
  if (typeof meta.latestHiborRate === "number") {
    hiborEl.textContent = `${fmtPct(meta.latestHiborRate, 5)} (${meta.latestHiborDate || "—"})`;
  } else {
    hiborEl.textContent = "—";
  }
  const updEl = document.getElementById("hdr-updated-at");
  if (meta.updatedAtHKT) {
    updEl.textContent = meta.updatedAtHKT;
  } else if (meta.updatedAt) {
    updEl.textContent = meta.updatedAt.replace("T", " ").slice(0, 16) + " UTC";
  } else {
    updEl.textContent = "本地預覽";
  }
}

function renderKPIs() {
  const { rows, summary } = state.schedule;
  const curRow = rows[state.currentIdx] || rows[0];
  const prevRow = state.currentIdx > 0 ? rows[state.currentIdx - 1] : null;
  const paidBal = prevRow ? prevRow.endingBalance : summary.principal;
  const paidPrincipal = round2(summary.principal - paidBal);
  const paidPct = summary.principal > 0 ? (paidPrincipal / summary.principal) * 100 : 0;
  const remainingPeriods = summary.totalPeriods - state.currentIdx;

  // KPI 1: Next payment
  document.getElementById("kpi-next-month").textContent = `第 ${curRow.period} 期 ${curRow.monthLabel}`;
  document.getElementById("kpi-next-payment").textContent = fmtHKD(curRow.payment);
  const rollTxt = curRow.rollDays > 0 ? `（順延 +${curRow.rollDays}日）` : "";
  document.getElementById("kpi-next-detail").textContent =
    `扣數日 ${formatDDMMMYY(curRow.paymentDate)}${rollTxt} · 實計 ${curRow.days} 日息 ${fmtHKD(curRow.interest)}`;

  // KPI 2: Effective Rate
  const effEl = document.getElementById("kpi-eff-rate");
  effEl.textContent = fmtPct(curRow.effectiveRate, 3);
  effEl.classList.toggle("rate-below-cap", !curRow.isCapped);
  const breakEvenHibor = Math.max(0, curRow.cap - getEffectiveConfig().spread);
  document.getElementById("kpi-rate-detail").textContent = curRow.isCapped
    ? `觸及封頂 CAP ${fmtPct(curRow.cap, 3)}（H+1.3% = ${fmtPct(curRow.hPlusSpread, 3)}；H 跌穿 ${fmtPct(breakEvenHibor, 3)} 先會減息）`
    : `低於封頂！行 H+1.3% = ${fmtPct(curRow.hPlusSpread, 3)}（CAP ${fmtPct(curRow.cap, 3)}）`;

  // KPI 3: Remaining Balance
  document.getElementById("kpi-balance").textContent = fmtHKD(paidBal);
  document.getElementById("kpi-progress-bar").style.width = `${Math.min(100, Math.max(0, paidPct)).toFixed(2)}%`;
  document.getElementById("kpi-balance-sub").textContent =
    `已償還本金 ${fmtHKD(paidPrincipal)}（${paidPct.toFixed(1)}%）· 原借 ${fmtHKD(summary.principal)}`;

  // KPI 4: Total Interest & Payoff
  document.getElementById("kpi-total-interest").textContent = fmtHKD(summary.totalInterest);
  document.getElementById("kpi-tenor-sub").textContent =
    `尚餘 ${remainingPeriods} 期 · 預計供滿 ${summary.payoffDate ? formatDDMMMYY(summary.payoffDate) : "—"}`;
}

function renderRateChangeAlert() {
  const banner = document.getElementById("rate-change-banner");
  const { rows } = state.schedule;
  // Look for next rate change within upcoming 6 periods
  const upcoming = rows
    .slice(state.currentIdx, state.currentIdx + 6)
    .find((r) => r.rateChanged);

  if (!upcoming) {
    banner.hidden = true;
    return;
  }
  const prev = rows[upcoming.period - 2];
  const sign = upcoming.paymentDelta >= 0 ? "+" : "";
  document.getElementById("alert-title").textContent =
    `第 ${upcoming.period} 期（${upcoming.monthLabel}）將轉息至 ${fmtPct(upcoming.effectiveRate, 3)}`;
  document.getElementById("alert-body").textContent =
    `由 ${formatDDMMMYY(upcoming.paymentDate)} 扣數起，每月供款由 ${fmtHKD(prev.payment)} 調整為 ${fmtHKD(upcoming.payment)}（每月 ${sign}${fmtNum(upcoming.paymentDelta)} HKD；當期 ${upcoming.days} 日息 ${fmtHKD(upcoming.interest)}）。`;
  banner.dataset.period = String(upcoming.period);
  banner.hidden = false;
}

// ============ SIMULATOR ============
function populateSimulatorControls() {
  const sel = document.getElementById("sim-period");
  const { rows } = state.schedule;
  sel.innerHTML = "";
  const defaultPeriod = Math.min(rows.length, state.currentIdx + 2); // e.g., next month after current
  // Prefer Period 15 if it's upcoming or has a CAP change
  const upcomingChange = rows.slice(state.currentIdx, state.currentIdx + 6).find((r) => r.rateChanged);
  const pickPeriod = upcomingChange ? upcomingChange.period : defaultPeriod;

  const maxShow = Math.min(rows.length, Math.max(60, pickPeriod + 24));
  for (let i = 0; i < maxShow; i++) {
    const r = rows[i];
    const opt = document.createElement("option");
    opt.value = String(r.period);
    opt.textContent = `第 ${r.period} 期 · ${r.monthLabel}（扣數 ${formatDDMMMYY(r.paymentDate)}）`;
    if (r.period === pickPeriod) opt.selected = true;
    sel.appendChild(opt);
  }
  syncSimInputsFromSelectedPeriod();
}

function syncSimInputsFromSelectedPeriod() {
  const period = Number(document.getElementById("sim-period").value) || 1;
  const row = state.schedule.rows[period - 1];
  if (!row) return;
  document.getElementById("sim-hibor").value = (row.hibor * 100).toFixed(5);
  document.getElementById("sim-cap").value = (row.cap * 100).toFixed(3);
  document.getElementById("sim-prepay").value = row.extraPrepay || 0;
  highlightMatchingCapPill(row.cap * 100);
}

function highlightMatchingCapPill(capPct) {
  document.querySelectorAll(".pill-btn").forEach((btn) => {
    const v = Number(btn.dataset.cap);
    btn.classList.toggle("active", Math.abs(v - capPct) < 0.0005);
  });
}

function updateSimulatorOutput() {
  const period = Number(document.getElementById("sim-period").value) || 1;
  const row = state.schedule.rows[period - 1];
  if (!row) return;
  const prevRow = period > 1 ? state.schedule.rows[period - 2] : row;
  const cfg = getEffectiveConfig();
  const simHibor = (Number(document.getElementById("sim-hibor").value) || 0) / 100;
  const simCap = (Number(document.getElementById("sim-cap").value) || 0) / 100;
  const simPrepay = Math.max(0, Number(document.getElementById("sim-prepay").value) || 0);

  const effRate = Math.min(simHibor + cfg.spread, simCap);
  const openingBal = Math.max(0, round2(row.openingBalance - simPrepay));
  const remPeriods = cfg.years * 12 - period + 1;
  const newPmt =
    Math.abs(effRate - prevRow.effectiveRate) < 1e-8 && simPrepay === 0 && period > 1
      ? prevRow.payment
      : calcPMT(effRate, remPeriods, openingBal);
  const delta = round2(newPmt - prevRow.payment);
  const denom = cfg.dayCountBasis === "Actual" ? 365 : Number(cfg.dayCountBasis);

  const int31 = round2((openingBal * effRate * 31) / denom);
  const int30 = round2((openingBal * effRate * 30) / denom);
  const int28 = round2((openingBal * effRate * 28) / denom);

  document.getElementById("sim-out-bal").textContent = fmtHKD(openingBal);
  document.getElementById("sim-out-eff").textContent =
    `${fmtPct(effRate, 3)} ${simHibor + cfg.spread >= simCap - 1e-9 ? "(CAP)" : "(H+1.3%)"}`;
  document.getElementById("sim-out-pmt").textContent = fmtHKD(newPmt);

  const deltaEl = document.getElementById("sim-out-delta");
  if (Math.abs(delta) < 0.01) {
    deltaEl.textContent = "與上期相同 (0.00)";
    deltaEl.className = "delta-badge delta-flat mono";
  } else if (delta > 0) {
    deltaEl.textContent = `每月多 +${fmtNum(delta)}`;
    deltaEl.className = "delta-badge delta-up mono";
  } else {
    deltaEl.textContent = `每月少 ${fmtNum(delta)}`;
    deltaEl.className = "delta-badge delta-down mono";
  }

  document.getElementById("sim-out-daily").textContent =
    `${fmtNum(int31)} / ${fmtNum(int30)} / ${fmtNum(int28)}`;
}

// ============ SVG CHARTS ============
function renderChart() {
  const container = document.getElementById("chart-container");
  const legend = document.getElementById("chart-legend");
  const caption = document.getElementById("chart-caption");

  if (state.chartMode === "hibor") {
    caption.textContent = "各期 1M HIBOR、H+1.3% 與封頂息 CAP 走勢（近期 20 期）";
    renderHiborChart(container, legend);
  } else {
    caption.textContent = "全期每月利息與償還本金變化（按實際日數計算）";
    renderAmortChart(container, legend);
  }
}

function renderHiborChart(container, legend) {
  const rows = state.schedule.rows.slice(0, Math.min(20, state.schedule.rows.length));
  const W = 620;
  const H = 265;
  const pad = { top: 20, right: 24, bottom: 38, left: 48 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const allVals = rows.flatMap((r) => [r.hibor * 100, r.hPlusSpread * 100, r.cap * 100]);
  const minY = Math.max(0, Math.floor((Math.min(...allVals) - 0.3) * 2) / 2);
  const maxY = Math.ceil((Math.max(...allVals) + 0.3) * 2) / 2;

  const x = (i) => pad.left + (i / Math.max(1, rows.length - 1)) * innerW;
  const y = (v) => pad.top + innerH - ((v - minY) / Math.max(0.1, maxY - minY)) * innerH;

  const pathFor = (fn) =>
    rows.map((r, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(fn(r)).toFixed(1)}`).join(" ");

  const gridSteps = 5;
  let gridSvg = "";
  for (let s = 0; s <= gridSteps; s++) {
    const val = minY + ((maxY - minY) * s) / gridSteps;
    const yy = y(val).toFixed(1);
    gridSvg += `<line x1="${pad.left}" y1="${yy}" x2="${W - pad.right}" y2="${yy}" stroke="#e4e7ec" stroke-dasharray="3,3" />`;
    gridSvg += `<text x="${pad.left - 8}" y="${Number(yy) + 4}" text-anchor="end" font-size="10.5" fill="#667085" font-family="JetBrains Mono, monospace">${val.toFixed(1)}%</text>`;
  }

  let xLabels = "";
  rows.forEach((r, i) => {
    if (i % 3 === 0 || i === rows.length - 1) {
      xLabels += `<text x="${x(i).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="10.5" fill="#667085">${r.monthLabel}</text>`;
    }
  });

  const capDots = rows
    .map(
      (r, i) =>
        `<circle cx="${x(i).toFixed(1)}" cy="${y(r.hibor * 100).toFixed(1)}" r="${r.hiborSource === "projected" ? 2.2 : 3.4}" fill="${r.hiborSource === "projected" ? "#98a2b3" : "#12344d"}"><title>${r.monthLabel} HIBOR: ${fmtPct(r.hibor, 5)} | H+1.3%: ${fmtPct(r.hPlusSpread, 3)} | CAP: ${fmtPct(r.cap, 3)}</title></circle>`
    )
    .join("");

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="HIBOR 與封頂息走勢圖">
      ${gridSvg}
      ${xLabels}
      <path d="${pathFor((r) => r.hPlusSpread * 100)}" fill="none" stroke="#98a2b3" stroke-width="1.8" stroke-dasharray="5,4" />
      <path d="${pathFor((r) => r.cap * 100)}" fill="none" stroke="#b42318" stroke-width="2.2" />
      <path d="${pathFor((r) => r.hibor * 100)}" fill="none" stroke="#12344d" stroke-width="2.3" />
      ${capDots}
    </svg>
  `;

  legend.innerHTML = `
    <span class="legend-item"><span class="legend-swatch" style="background:#12344d"></span>1M HIBOR（實點為實錄／HKMA）</span>
    <span class="legend-item"><span class="legend-swatch" style="background:#98a2b3"></span>H + 1.30%</span>
    <span class="legend-item"><span class="legend-swatch" style="background:#b42318"></span>封頂息 CAP</span>
  `;
}

function renderAmortChart(container, legend) {
  const rows = state.schedule.rows;
  // Sample every 3 months for clean crisp curve
  const sampled = rows.filter((_, i) => i % 3 === 0 || i === rows.length - 1);
  const W = 620;
  const H = 265;
  const pad = { top: 20, right: 24, bottom: 38, left: 58 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const maxVal = Math.max(...sampled.map((r) => Math.max(r.interest, r.principalPaid)), 1000);
  const maxY = Math.ceil(maxVal / 2000) * 2000;

  const x = (i) => pad.left + (i / Math.max(1, sampled.length - 1)) * innerW;
  const y = (v) => pad.top + innerH - (v / maxY) * innerH;

  const pathFor = (fn) =>
    sampled.map((r, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(fn(r)).toFixed(1)}`).join(" ");

  let gridSvg = "";
  for (let s = 0; s <= 4; s++) {
    const val = (maxY * s) / 4;
    const yy = y(val).toFixed(1);
    gridSvg += `<line x1="${pad.left}" y1="${yy}" x2="${W - pad.right}" y2="${yy}" stroke="#e4e7ec" stroke-dasharray="3,3" />`;
    gridSvg += `<text x="${pad.left - 8}" y="${Number(yy) + 4}" text-anchor="end" font-size="10.5" fill="#667085" font-family="JetBrains Mono, monospace">${Math.round(val).toLocaleString()}</text>`;
  }

  let xLabels = "";
  for (let yr = 0; yr <= state.schedule.summary.totalYears; yr += 5) {
    const idx = Math.min(sampled.length - 1, Math.round((yr / state.schedule.summary.totalYears) * (sampled.length - 1)));
    xLabels += `<text x="${x(idx).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="10.5" fill="#667085">第 ${yr} 年</text>`;
  }

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="全期本金與利息走勢圖">
      ${gridSvg}
      ${xLabels}
      <path d="${pathFor((r) => r.interest)}" fill="none" stroke="#b42318" stroke-width="2.2" />
      <path d="${pathFor((r) => r.principalPaid)}" fill="none" stroke="#0d7a5f" stroke-width="2.2" />
    </svg>
  `;

  legend.innerHTML = `
    <span class="legend-item"><span class="legend-swatch" style="background:#b42318"></span>每月利息支出 (HKD)</span>
    <span class="legend-item"><span class="legend-swatch" style="background:#0d7a5f"></span>每月償還本金 (HKD)</span>
  `;
}

// ============ AMORTIZATION TABLE ============
function renderTable() {
  const tbody = document.getElementById("schedule-tbody");
  const { rows } = state.schedule;
  const query = state.tableSearch.trim().toLowerCase();

  const filtered = rows.filter((r, idx) => {
    if (query) {
      const hay = `${r.period} ${r.monthLabel} ${r.startDate} ${r.paymentDate}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (state.tableFilter === "recent") {
      const start = Math.max(0, state.currentIdx - 14);
      const end = Math.min(rows.length, start + 28);
      return idx >= start && idx < end;
    }
    if (state.tableFilter === "recorded") {
      return r.hiborSource !== "projected";
    }
    if (state.tableFilter === "changes") {
      return r.rateChanged || r.hasCapOverride || r.period === 1 || r.period === rows.length;
    }
    return true;
  });

  const frag = document.createDocumentFragment();
  for (const r of filtered) {
    const tr = document.createElement("tr");
    tr.dataset.period = String(r.period);
    if (r.period - 1 === state.currentIdx) tr.classList.add("row-current");
    else if (r.rateChanged) tr.classList.add("row-rate-change");

    const tags = [];
    if (r.period - 1 === state.currentIdx) tags.push(`<span class="tag tag-current">下期</span>`);
    if (r.hiborSource === "hkma") tags.push(`<span class="tag tag-hkma">HKMA自動</span>`);
    if (r.rollDays > 0) tags.push(`<span class="tag tag-roll">順延+${r.rollDays}日</span>`);
    if (r.rateChanged) {
      const cls = r.paymentDelta >= 0 ? "tag-hike" : "tag-cut";
      const sgn = r.paymentDelta >= 0 ? "+" : "";
      tags.push(`<span class="tag ${cls} mono">轉息 ${sgn}${fmtNum(r.paymentDelta)}</span>`);
    }
    if (r.extraPrepay > 0) {
      tags.push(`<span class="tag tag-cut">提還 ${Math.round(r.extraPrepay / 10000)}萬</span>`);
    }

    const hOverridden = state.localOverrides.hibor?.[String(r.period)] !== undefined;
    const cOverridden = state.localOverrides.cap?.[String(r.period)] !== undefined || r.hasCapOverride;

    tr.innerHTML = `
      <td class="col-center mono">${r.period}</td>
      <td class="col-center"><strong>${r.monthLabel}</strong></td>
      <td class="col-center mono">${formatDDMMMYY(r.startDate)}</td>
      <td class="col-center mono">${formatDDMMMYY(r.endDate)}</td>
      <td class="col-center mono">${r.days}</td>
      <td class="col-center mono"><strong>${formatDDMMMYY(r.paymentDate)}</strong></td>
      <td class="col-right">
        <input class="inline-edit-input ${hOverridden ? "is-overridden" : ""}" type="number" step="0.00001"
          data-edit="hibor" data-period="${r.period}" value="${(r.hibor * 100).toFixed(5)}" aria-label="第 ${r.period} 期 HIBOR" />
      </td>
      <td class="col-right mono">${fmtPct(r.hPlusSpread, 3)}</td>
      <td class="col-right">
        <input class="inline-edit-input ${cOverridden ? "is-overridden" : ""}" type="number" step="0.005"
          data-edit="cap" data-period="${r.period}" value="${(r.cap * 100).toFixed(3)}" aria-label="第 ${r.period} 期 CAP" />
      </td>
      <td class="col-right mono ${r.isCapped ? "" : "rate-below-cap"}">${fmtPct(r.effectiveRate, 3)}</td>
      <td class="col-right mono"><strong>${fmtNum(r.payment)}</strong></td>
      <td class="col-right mono">${fmtNum(r.interest)}</td>
      <td class="col-right mono">${fmtNum(r.principalPaid)}</td>
      <td class="col-right mono"><strong>${fmtNum(r.endingBalance)}</strong></td>
      <td class="col-center">${tags.join(" ")}</td>
    `;
    frag.appendChild(tr);
  }
  tbody.innerHTML = "";
  tbody.appendChild(frag);
}

// ============ EXPORT CSV (UTF-8 BOM FOR EXCEL) ============
function exportScheduleCSV() {
  const headers = [
    "No", "Month", "Start Date", "End Date", "No. of days", "Days in year",
    "Payment Date", "Fixing Date", "1M HIBOR (%)", "HIBOR Source", "H+1.3% (%)",
    "CAP (%)", "Effective Rate (%)", "Opening Balance (HKD)", "Monthly Payment (HKD)",
    "Daily Interest (HKD)", "Principal Paid (HKD)", "Extra Prepayment (HKD)",
    "Ending Balance (HKD)", "Cumulative Interest (HKD)",
  ];
  const lines = [headers.join(",")];
  for (const r of state.schedule.rows) {
    lines.push([
      r.period,
      r.monthLabel,
      r.startDate,
      r.endDate,
      r.days,
      r.daysInYear,
      r.paymentDate,
      r.fixingDate,
      (r.hibor * 100).toFixed(5),
      r.hiborSource,
      (r.hPlusSpread * 100).toFixed(5),
      (r.cap * 100).toFixed(3),
      (r.effectiveRate * 100).toFixed(4),
      r.openingBalance.toFixed(2),
      r.payment.toFixed(2),
      r.interest.toFixed(2),
      r.principalPaid.toFixed(2),
      r.extraPrepay.toFixed(2),
      r.endingBalance.toFixed(2),
      r.cumInterest.toFixed(2),
    ].join(","));
  }
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `HK_Mortgage_Schedule_${getTodayHKTISO()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============ CONFIG MODAL ============
function openConfigModal() {
  const cfg = getEffectiveConfig();
  document.getElementById("cfg-principal").value = cfg.principal;
  document.getElementById("cfg-years").value = cfg.years;
  document.getElementById("cfg-drawdown").value = cfg.drawdownDate;
  document.getElementById("cfg-basis").value = String(cfg.dayCountBasis);
  document.getElementById("cfg-spread").value = (cfg.spread * 100).toFixed(2);
  document.getElementById("cfg-init-cap").value = (cfg.initialCap * 100).toFixed(3);
  document.getElementById("cfg-json-output").value = buildExportableConfigJSON();
  document.getElementById("copy-status").textContent = "";
  document.getElementById("config-modal").showModal();
}

// ============ EVENT WIRING ============
document.getElementById("unlock-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const pw = document.getElementById("vault-password").value;
  const rem = document.getElementById("remember-session").checked;
  if (!pw) return;
  unlockWithPassword(pw, rem);
});

document.getElementById("toggle-pw-vis").addEventListener("click", () => {
  const inp = document.getElementById("vault-password");
  const btn = document.getElementById("toggle-pw-vis");
  const isPw = inp.type === "password";
  inp.type = isPw ? "text" : "password";
  btn.textContent = isPw ? "隱藏" : "顯示";
});

document.getElementById("btn-lock").addEventListener("click", lockVault);
document.getElementById("btn-export-csv").addEventListener("click", exportScheduleCSV);
document.getElementById("btn-open-config").addEventListener("click", openConfigModal);
document.getElementById("btn-close-config").addEventListener("click", () => {
  document.getElementById("config-modal").close();
});

document.getElementById("btn-save-local-cfg").addEventListener("click", () => {
  const basisRaw = document.getElementById("cfg-basis").value;
  state.localConfigPatch = {
    principal: Number(document.getElementById("cfg-principal").value),
    years: Number(document.getElementById("cfg-years").value),
    drawdownDate: document.getElementById("cfg-drawdown").value,
    dayCountBasis: basisRaw === "Actual" ? "Actual" : Number(basisRaw),
    spread: Number(document.getElementById("cfg-spread").value) / 100,
    initialCap: Number(document.getElementById("cfg-init-cap").value) / 100,
  };
  saveLocalOverrides();
  recomputeAndRender(true);
  document.getElementById("cfg-json-output").value = buildExportableConfigJSON();
  document.getElementById("copy-status").textContent = "✓ 已即時套用到本機預覽";
});

document.getElementById("btn-copy-json").addEventListener("click", async () => {
  const txt = document.getElementById("cfg-json-output").value;
  await navigator.clipboard.writeText(txt);
  document.getElementById("copy-status").textContent = "✓ 已複製 JSON，可貼入 GitHub Secret";
});

// Simulator events
document.getElementById("sim-period").addEventListener("change", () => {
  syncSimInputsFromSelectedPeriod();
  updateSimulatorOutput();
});

["sim-hibor", "sim-cap", "sim-prepay"].forEach((id) => {
  document.getElementById(id).addEventListener("input", () => {
    if (id === "sim-cap") highlightMatchingCapPill(Number(document.getElementById("sim-cap").value));
    updateSimulatorOutput();
  });
});

document.querySelectorAll(".pill-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("sim-cap").value = Number(btn.dataset.cap).toFixed(3);
    highlightMatchingCapPill(Number(btn.dataset.cap));
    updateSimulatorOutput();
  });
});

document.getElementById("btn-apply-sim").addEventListener("click", () => {
  const period = String(document.getElementById("sim-period").value);
  const simHibor = Number(document.getElementById("sim-hibor").value) / 100;
  const simCap = Number(document.getElementById("sim-cap").value) / 100;
  const simPrepay = Math.max(0, Number(document.getElementById("sim-prepay").value) || 0);
  if (!Number.isNaN(simHibor)) state.localOverrides.hibor[period] = simHibor;
  if (!Number.isNaN(simCap)) state.localOverrides.cap[period] = simCap;
  if (simPrepay > 0) state.localOverrides.prepay[period] = simPrepay;
  else delete state.localOverrides.prepay[period];
  saveLocalOverrides();
  recomputeAndRender(false);
});

// Jump from rate-change alert banner
document.getElementById("btn-jump-change").addEventListener("click", () => {
  const period = document.getElementById("rate-change-banner").dataset.period;
  state.tableFilter = "all";
  document.querySelectorAll("#table-filter-group .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.filter === "all");
  });
  renderTable();
  const rowEl = document.querySelector(`#schedule-tbody tr[data-period="${period}"]`);
  if (rowEl) rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
});

// Chart mode tabs
document.querySelectorAll("[data-chart]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.chartMode = btn.dataset.chart;
    document.querySelectorAll("[data-chart]").forEach((b) => {
      const active = b.dataset.chart === state.chartMode;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    renderChart();
  });
});

// Table filter & search
document.querySelectorAll("#table-filter-group .seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.tableFilter = btn.dataset.filter;
    document.querySelectorAll("#table-filter-group .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === state.tableFilter);
    });
    renderTable();
  });
});

document.getElementById("table-search").addEventListener("input", (e) => {
  state.tableSearch = e.target.value;
  renderTable();
});

// Inline table edit delegation
document.getElementById("schedule-tbody").addEventListener("change", (e) => {
  const input = e.target.closest(".inline-edit-input");
  if (!input) return;
  const period = String(input.dataset.period);
  const type = input.dataset.edit;
  const val = Number(input.value);
  if (Number.isNaN(val) || val < 0) return;
  if (type === "hibor") state.localOverrides.hibor[period] = val / 100;
  if (type === "cap") state.localOverrides.cap[period] = val / 100;
  saveLocalOverrides();
  recomputeAndRender(false);
});

document.getElementById("btn-reset-overrides").addEventListener("click", () => {
  state.localOverrides = { hibor: {}, cap: {}, prepay: {} };
  state.localConfigPatch = {};
  localStorage.removeItem(LOCAL_OVERRIDES_KEY);
  recomputeAndRender(true);
});

// Auto-unlock if password stored in current tab's sessionStorage
(async function bootstrap() {
  const savedPw = sessionStorage.getItem(SESSION_PW_KEY);
  if (savedPw) {
    await unlockWithPassword(savedPw, true);
  }
})();
