'use strict';
/**
 * Statistical demand models (pure functions, no I/O).
 * Each model: { name, minHistory, fit(series, opts) -> { forecast(h) -> number[] } }
 * series: { y: number[] daily demand, promo: (0|1)[], dow: number[] (0=Sun) }
 */

const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const clip0 = (x) => (x < 0 || !Number.isFinite(x) ? 0 : x);
function sd(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(sum(a.map((x) => (x - m) ** 2)) / (a.length - 1));
}

const sma = (window) => ({
  name: `SMA_${window}`,
  label: `Simple moving average (${window} days)`,
  minHistory: Math.min(window, 7),
  fit({ y }) { const level = mean(y.slice(-window)); return { forecast: (h) => Array(h).fill(level), level }; },
});

const wma = (window) => ({
  name: `WMA_${window}`,
  label: `Weighted moving average (${window} days, linear weights)`,
  minHistory: window,
  fit({ y }) {
    const w = y.slice(-window);
    const weights = w.map((_, i) => i + 1);
    const level = sum(w.map((v, i) => v * weights[i])) / sum(weights);
    return { forecast: (h) => Array(h).fill(level), level };
  },
});

/** Simple exponential smoothing; alpha chosen by one-step-ahead SSE on the fitting data. */
const ses = {
  name: 'SES',
  label: 'Exponential smoothing (alpha optimised)',
  minHistory: 14,
  fit({ y }) {
    let best = null;
    for (const alpha of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.7]) {
      let l = mean(y.slice(0, 7)); let sse = 0;
      for (let t = 7; t < y.length; t++) { sse += (y[t] - l) ** 2; l = alpha * y[t] + (1 - alpha) * l; }
      if (!best || sse < best.sse) best = { alpha, sse, l };
    }
    return { forecast: (h) => Array(h).fill(clip0(best.l)), level: best.l, params: { alpha: best.alpha } };
  },
};

/** Holt's linear trend with damping (phi = 0.9) so long horizons do not explode. */
const holt = {
  name: 'HOLT_DAMPED',
  label: 'Trend-adjusted exponential smoothing (damped Holt)',
  minHistory: 28,
  fit({ y }) {
    const phi = 0.9;
    let best = null;
    for (const a of [0.1, 0.2, 0.3, 0.5]) {
      for (const b of [0.01, 0.05, 0.1, 0.2]) {
        let l = mean(y.slice(0, 7)); let tr = (mean(y.slice(7, 14)) - l) / 7; let sse = 0;
        for (let t = 14; t < y.length; t++) {
          const f = l + phi * tr; sse += (y[t] - f) ** 2;
          const nl = a * y[t] + (1 - a) * (l + phi * tr);
          tr = b * (nl - l) + (1 - b) * phi * tr; l = nl;
        }
        if (!best || sse < best.sse) best = { a, b, l, tr, sse };
      }
    }
    return {
      forecast: (h) => { const out = []; let damp = 0; for (let i = 1; i <= h; i++) { damp += phi ** i; out.push(clip0(best.l + damp * best.tr)); } return out; },
      level: best.l, trendPerDay: best.tr, params: { alpha: best.a, beta: best.b, phi },
    };
  },
};

/** Additive Holt-Winters with weekly seasonality (period 7). */
const holtWinters = {
  name: 'HOLT_WINTERS_WEEKLY',
  label: 'Seasonal exponential smoothing (weekly Holt-Winters)',
  minHistory: 56,
  fit({ y }) {
    const m = 7;
    let best = null;
    const init = () => {
      const l0 = mean(y.slice(0, m * 2));
      const s = Array(m).fill(0).map((_, i) => mean([y[i], y[i + m]]) - l0);
      return { l: l0, tr: (mean(y.slice(m, 2 * m)) - mean(y.slice(0, m))) / m, s };
    };
    for (const a of [0.1, 0.2, 0.4]) {
      for (const g of [0.05, 0.1, 0.3]) {
        let { l, tr, s } = init(); s = [...s]; let sse = 0; const b = 0.02;
        for (let t = 2 * m; t < y.length; t++) {
          const si = s[t % m]; const f = l + tr + si; sse += (y[t] - f) ** 2;
          const nl = a * (y[t] - si) + (1 - a) * (l + tr);
          tr = b * (nl - l) + (1 - b) * tr;
          s[t % m] = g * (y[t] - nl) + (1 - g) * si; l = nl;
        }
        if (!best || sse < best.sse) best = { a, g, l, tr, s: [...s], sse, n: y.length };
      }
    }
    return {
      forecast: (h) => { const out = []; let damp = 0; for (let i = 0; i < h; i++) { damp += 0.9 ** (i + 1); out.push(clip0(best.l + damp * best.tr + best.s[(best.n + i) % m])); } return out; },
      level: best.l, trendPerDay: best.tr, seasonal: best.s, params: { alpha: best.a, gamma: best.g },
    };
  },
};

/** OLS regression: demand ~ trend + day-of-week + promotion flag. Used when promo/weekday effects exist. */
function solve(A, b) {
  const n = A.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-9) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
const regression = {
  name: 'REGRESSION_DOW_PROMO',
  label: 'Regression (trend + weekday + promotion)',
  minHistory: 56,
  fit({ y, dow, promo }) {
    const promoDays = sum(promo);
    const usePromo = promoDays >= 3 && promoDays < y.length - 3;
    const row = (t, d, p) => [1, t / 30, ...[1, 2, 3, 4, 5, 6].map((k) => (d === k ? 1 : 0)), ...(usePromo ? [p] : [])];
    const X = y.map((_, t) => row(t, dow[t], promo[t]));
    const k = X[0].length;
    const XtX = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => sum(X.map((r) => r[i] * r[j])) + (i === j ? 1e-6 : 0)));
    const Xty = Array.from({ length: k }, (_, i) => sum(X.map((r, t) => r[i] * y[t])));
    const beta = solve(XtX, Xty);
    if (!beta) return sma(28).fit({ y });
    const n = y.length; const lastDow = dow[n - 1];
    return {
      forecast: (h) => Array.from({ length: h }, (_, i) => clip0(sum(row(n + i, (lastDow + 1 + i) % 7, 0).map((v, j) => v * beta[j])))),
      level: sum(row(n, (lastDow + 1) % 7, 0).map((v, j) => v * beta[j])),
      trendPerDay: beta[1] / 30, promoEffect: usePromo ? beta[beta.length - 1] : null, params: { beta: beta.map((b) => Math.round(b * 1000) / 1000) },
    };
  },
};

/** Croston's method with Syntetos-Boylan bias correction, for intermittent demand. */
const croston = {
  name: 'CROSTON_SBA',
  label: "Croston's method (SBA) for intermittent demand",
  minHistory: 28,
  fit({ y }) {
    const alpha = 0.1;
    let z = null; let p = null; let q = 1;
    for (const v of y) {
      if (v > 0) { if (z === null) { z = v; p = q; } else { z = alpha * v + (1 - alpha) * z; p = alpha * q + (1 - alpha) * p; } q = 1; } else q++;
    }
    const rate = z === null ? 0 : (1 - alpha / 2) * (z / p);
    return { forecast: (h) => Array(h).fill(rate), level: rate, params: { alpha, size: z, interval: p } };
  },
};

const ALL = [sma(7), sma(28), wma(14), ses, holt, holtWinters, regression, croston];
const BASELINE = 'SMA_28';

module.exports = { ALL, BASELINE, mean, sd, sum, clip0 };
