/**
 * Hong Kong H-Plan Mortgage Engine (Actual Calendar Day-Count + HK WORKDAY Roll-Forward)
 * Pure ES module — shared between browser UI and Node.js verification/build scripts.
 */

export const MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

// Built-in official GovHK General Holidays 2025-2027 (extended automatically by 1823 API)
export const BUILTIN_HK_HOLIDAYS = [
  // 2025
  "2025-01-01", "2025-01-29", "2025-01-30", "2025-01-31", "2025-04-04",
  "2025-04-18", "2025-04-19", "2025-04-21", "2025-05-01", "2025-05-05",
  "2025-05-31", "2025-07-01", "2025-10-01", "2025-10-07", "2025-10-29",
  "2025-12-25", "2025-12-26",
  // 2026
  "2026-01-01", "2026-02-17", "2026-02-18", "2026-02-19", "2026-04-03",
  "2026-04-04", "2026-04-06", "2026-04-07", "2026-05-01", "2026-05-25",
  "2026-06-19", "2026-07-01", "2026-09-26", "2026-10-01", "2026-10-19",
  "2026-12-25", "2026-12-26",
  // 2027
  "2027-01-01", "2027-02-06", "2027-02-07", "2027-02-08", "2027-02-09",
  "2027-03-26", "2027-03-27", "2027-03-29", "2027-04-05", "2027-05-01",
  "2027-05-13", "2027-06-09", "2027-07-01", "2027-09-16", "2027-10-01",
  "2027-10-08", "2027-12-25", "2027-12-27",
];

export function parseISODate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function formatISO(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatDDMMMYY(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${String(d).padStart(2, "0")}-${MONTHS_SHORT[m - 1]}-${String(y).slice(-2)}`;
}

export function formatMMMYY(iso) {
  const [y, m] = iso.split("-").map(Number);
  return `${MONTHS_SHORT[m - 1]}-${String(y).slice(-2)}`;
}

export function addDaysUTC(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

export function addMonthsUTC(year, month1Based, offsetMonths, day) {
  const totalMonths = (year * 12 + (month1Based - 1)) + offsetMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonth0, Math.min(day, maxDay)));
}

export function diffDaysUTC(startDate, endDate) {
  return Math.round((endDate.getTime() - startDate.getTime()) / 86400000);
}

export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Equivalent to Excel WORKDAY(startDate, 1, holidaySet)
 */
export function nextWorkingDay(baseDate, holidaySet) {
  let d = addDaysUTC(baseDate, 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || holidaySet.has(formatISO(d))) {
    d = addDaysUTC(d, 1);
  }
  return d;
}

/**
 * Standard financial PMT(monthlyRate, nper, -pv)
 */
export function calcPMT(annualRate, remainingPeriods, principal) {
  if (remainingPeriods <= 0 || principal <= 0) return 0;
  const r = annualRate / 12;
  if (r === 0) return round2(principal / remainingPeriods);
  const factor = Math.pow(1 + r, remainingPeriods);
  return round2((principal * r * factor) / (factor - 1));
}

export function round2(v) {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/**
 * Lookup HKMA 1M HIBOR on exact fixingDate, or nearest prior business day within 4 days
 * (in case fixingDate was a bank-only typhoon/holiday).
 */
function lookupHiborForDate(fixingISO, hiborDaily) {
  if (!hiborDaily) return null;
  if (typeof hiborDaily[fixingISO] === "number") {
    return { rate: hiborDaily[fixingISO], date: fixingISO, source: "hkma" };
  }
  // Check up to 3 days earlier if exact date missing (e.g. typhoon T8)
  const base = parseISODate(fixingISO);
  for (let back = 1; back <= 3; back++) {
    const prevISO = formatISO(addDaysUTC(base, -back));
    if (typeof hiborDaily[prevISO] === "number") {
      return { rate: hiborDaily[prevISO], date: prevISO, source: "hkma" };
    }
  }
  return null;
}

/**
 * Build complete amortization schedule (up to totalYears * 12 periods).
 *
 * @param {object} config - Mortgage configuration
 * @param {object} hiborDaily - Map of { "YYYY-MM-DD": 0.035431 } from HKMA Open API
 * @param {string[]} holidaysList - List of "YYYY-MM-DD" HK public holidays
 * @param {object} [runtimeOverrides] - Optional interactive UI overrides { hibor: {period: rate}, cap: {period: rate}, prepay: {period: amount} }
 */
export function computeSchedule(config, hiborDaily = {}, holidaysList = [], runtimeOverrides = {}) {
  const principal = Number(config.principal);
  const totalYears = Number(config.years || 30);
  const totalPeriods = Math.round(totalYears * 12);
  const [startY, startM, startD] = config.drawdownDate.split("-").map(Number);
  const payDay = Number(config.paymentDay || startD || 6);
  const spread = Number(config.spread ?? 0.013);
  const initialCap = Number(config.initialCap ?? 0.0325);
  const dayCountBasis = config.dayCountBasis || 365; // 365 or "Actual"
  const holidaySet = new Set([...BUILTIN_HK_HOLIDAYS, ...holidaysList]);

  const manualHibor = { ...(config.hiborOverrides || {}), ...(runtimeOverrides.hibor || {}) };
  const manualCap = { ...(config.capOverrides || {}), ...(runtimeOverrides.cap || {}) };
  const prepayments = { ...(config.prepayments || {}), ...(runtimeOverrides.prepay || {}) };

  const rows = [];
  let prevHibor = Number(config.initialHibor ?? 0.0311845);
  let prevCap = initialCap;
  let prevEffRate = null;
  let prevPayment = null;
  let openingBalance = principal;
  let cumInterest = 0;
  let cumPrincipal = 0;

  for (let period = 1; period <= totalPeriods; period++) {
    // Fixed 6th -> next month 5th (matches Excel =EDATE(start,1)-1)
    const startDate = addMonthsUTC(startY, startM, period - 1, payDay);
    const nomRepayDate = addMonthsUTC(startY, startM, period, payDay);
    const endDate = addDaysUTC(nomRepayDate, -1);
    const days = diffDaysUTC(startDate, endDate) + 1;
    const daysInYear =
      dayCountBasis === "Actual" ? (isLeapYear(startDate.getUTCFullYear()) ? 366 : 365) : Number(dayCountBasis);

    // Actual payment date (rolls forward over weekends & HK public holidays)
    const paymentDate = nextWorkingDay(endDate, holidaySet);
    const rollDays = diffDaysUTC(nomRepayDate, paymentDate);

    // Fixing date for this period's HIBOR (rolls forward from startDate if weekend/holiday)
    const fixingDate = nextWorkingDay(addDaysUTC(startDate, -1), holidaySet);
    const fixingISO = formatISO(fixingDate);
    const monthLabelDate = addMonthsUTC(startY, startM, period, 1);

    // Determine HIBOR: Priority 1 = runtime UI override, 2 = HKMA live on fixingDate, 3 = config historical override, 4 = carry forward
    let hibor = prevHibor;
    let hiborSource = "projected";
    const rtH = runtimeOverrides.hibor?.[String(period)] ?? runtimeOverrides.hibor?.[period];
    const cfgH = config.hiborOverrides?.[String(period)] ?? config.hiborOverrides?.[period];
    const hkmaHit = lookupHiborForDate(fixingISO, hiborDaily);

    if (typeof rtH === "number" && !Number.isNaN(rtH)) {
      hibor = rtH;
      hiborSource = "manual";
    } else if (typeof cfgH === "number" && !Number.isNaN(cfgH)) {
      hibor = cfgH;
      hiborSource = "recorded";
    } else if (hkmaHit) {
      hibor = hkmaHit.rate;
      hiborSource = "hkma";
    }

    // Determine CAP
    const capOverride = manualCap[String(period)] ?? manualCap[period];
    const cap = typeof capOverride === "number" && !Number.isNaN(capOverride) ? capOverride : prevCap;
    const hasCapOverride = typeof capOverride === "number" && !Number.isNaN(capOverride);

    const hPlusSpread = hibor + spread;
    const effectiveRate = Math.min(hPlusSpread, cap);
    const isCapped = hPlusSpread >= cap - 1e-9;

    const remainingPeriods = totalPeriods - period + 1;
    const interest = openingBalance > 0 ? round2((openingBalance * effectiveRate * days) / daysInYear) : 0;

    let payment = 0;
    let rateChanged = false;
    let paymentDelta = 0;

    if (openingBalance <= 0) {
      payment = 0;
    } else if (period === 1) {
      payment = period === totalPeriods
        ? round2(openingBalance + interest)
        : Math.min(calcPMT(effectiveRate, totalPeriods, openingBalance), round2(openingBalance + interest));
    } else if (period === totalPeriods) {
      payment = round2(openingBalance + interest);
    } else {
      rateChanged = Math.abs(effectiveRate - prevEffRate) > 1e-9;
      const scheduled = rateChanged
        ? calcPMT(effectiveRate, remainingPeriods, openingBalance)
        : prevPayment;
      payment = Math.min(scheduled, round2(openingBalance + interest));
      if (rateChanged) {
        paymentDelta = round2(payment - prevPayment);
      }
    }

    const extraPrepayRaw = Number(prepayments[String(period)] ?? prepayments[period] ?? 0);
    const principalFromPayment = round2(payment - interest);
    const maxExtra = Math.max(0, round2(openingBalance - principalFromPayment));
    const extraPrepay = Math.min(Math.max(0, extraPrepayRaw), maxExtra);
    const totalPrincipalPaid = round2(principalFromPayment + extraPrepay);
    let endingBalance = round2(openingBalance - totalPrincipalPaid);
    if (Math.abs(endingBalance) < 0.005) endingBalance = 0;

    cumInterest = round2(cumInterest + interest);
    cumPrincipal = round2(cumPrincipal + totalPrincipalPaid);

    rows.push({
      period,
      monthLabel: formatMMMYY(formatISO(monthLabelDate)),
      startDate: formatISO(startDate),
      endDate: formatISO(endDate),
      fixingDate: fixingISO,
      paymentDate: formatISO(paymentDate),
      days,
      daysInYear,
      rollDays,
      hibor,
      hiborSource,
      hPlusSpread,
      cap,
      hasCapOverride,
      effectiveRate,
      isCapped,
      openingBalance,
      payment,
      interest,
      principalPaid: principalFromPayment,
      extraPrepay,
      endingBalance,
      cumInterest,
      cumPrincipal,
      rateChanged,
      paymentDelta,
    });

    prevHibor = hibor;
    prevCap = cap;
    prevEffRate = effectiveRate;
    prevPayment = payment;
    openingBalance = endingBalance;
  }

  const totalPaid = round2(rows.reduce((s, r) => s + r.payment + r.extraPrepay, 0));
  const totalInterest = round2(rows.reduce((s, r) => s + r.interest, 0));
  const activeRows = rows.filter((r) => r.payment > 0);
  const payoffDate = activeRows.length ? activeRows[activeRows.length - 1].paymentDate : null;

  return {
    rows,
    summary: {
      principal,
      totalYears,
      totalPeriods,
      totalPaid,
      totalInterest,
      interestToPrincipalRatio: principal > 0 ? totalInterest / principal : 0,
      payoffDate,
      initialPayment: rows[0]?.payment ?? 0,
      maxPayment: Math.max(...rows.map((r) => r.payment), 0),
    },
  };
}

/**
 * Determine which period is "current / next upcoming" relative to a reference ISO date (HKT today).
 */
export function findCurrentPeriodIndex(rows, todayISO) {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].paymentDate >= todayISO) {
      return i;
    }
  }
  return rows.length - 1;
}
