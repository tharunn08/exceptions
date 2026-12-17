'use strict';
/**
 * Product-level forecasting with chronological (rolling-origin) backtesting.
 * Model choice is driven by measured backtest error, never by assumed accuracy.
 */
const M = require('./models');

const FOLDS = 4; const FOLD_H = 7; // 4 × 7-day rolling origins = last 28 days held out step by step
const Z80 = 1.2816;

function metrics(errors, actuals) {
  if (!errors.length) return null;
  const abs = errors.map(Math.abs);
  const sa = M.sum(actuals);
  return {
    mae: M.mean(abs),
    rmse: Math.sqrt(M.mean(errors.map((e) => e * e))),
    wape: sa > 0 ? M.sum(abs) / sa : null, // undefined when there was no demand in the test windows
    bias: M.mean(errors), // forecast − actual: positive = over-forecasting
    points: errors.length,
  };
}

function eligibleModels(n, zeroShare) {
  return M.ALL.filter((m) => n >= m.minHistory + FOLDS * FOLD_H)
    .filter((m) => (m.name === 'CROSTON_SBA' ? zeroShare >= 0.35 : true));
}

function backtest(series, model) {
  const n = series.y.length; const errors = []; const actuals = [];
  for (let f = FOLDS; f >= 1; f--) {
    const cut = n - f * FOLD_H;
    const train = { y: series.y.slice(0, cut), dow: series.dow.slice(0, cut), promo: series.promo.slice(0, cut) };
    const fc = model.fit(train).forecast(FOLD_H);
    for (let i = 0; i < FOLD_H; i++) { errors.push(fc[i] - series.y[cut + i]); actuals.push(series.y[cut + i]); }
  }
  return { ...metrics(errors, actuals), errors };
}

/**
 * @param series { y, dow, promo, dates } — demand per day (censored stockout days already imputed)
 * @param ctx { historyDays, upliftByDay: number[] (multiplier per future day), categoryEstimate, imputedDays }
 */
function forecastProduct(series, ctx) {
  const n = series.y.length;
  const H = 90;
  const nonZero = series.y.filter((v) => v > 0).length;
  const zeroShare = n ? 1 - nonZero / n : 1;
  const drivers = [];
  let sufficiency; let method; let label; let base; let evals = []; let fit = null; let residualSd = null;

  if (ctx.historyDays === 0 || nonZero === 0) {
    sufficiency = 'NONE';
    const est = ctx.categoryEstimate || 0;
    base = Array(H).fill(est);
    method = 'CATEGORY_ESTIMATE'; label = 'Similar-product (category) estimate — no sales history';
    drivers.push(est > 0 ? `No sales history yet: using the median daily demand of similar products in the same category (${est.toFixed(2)}/day).` : 'No sales history and no comparable products: demand cannot be estimated.');
  } else if (n < 35 || ctx.historyDays < 35) {
    sufficiency = 'LIMITED';
    const own = M.mean(series.y.slice(-Math.min(14, n)));
    const w = Math.min(1, ctx.historyDays / 35);
    const est = ctx.categoryEstimate != null ? w * own + (1 - w) * ctx.categoryEstimate : own;
    base = Array(H).fill(est);
    method = 'BLENDED_NEW_PRODUCT'; label = 'Recent average blended with category estimate (limited history)';
    drivers.push(`Only ${ctx.historyDays} days of history: ${Math.round(w * 100)}% own recent average, ${Math.round((1 - w) * 100)}% category estimate.`);
  } else {
    sufficiency = 'SUFFICIENT';
    const models = eligibleModels(n, zeroShare);
    evals = models.map((m) => ({ model: m, ...backtest(series, m) }));
    const score = (e) => (e.wape != null ? e.wape : e.mae);
    evals.sort((a, b) => score(a) - score(b));
    const best = evals[0];
    fit = best.model.fit(series);
    base = fit.forecast(H);
    method = best.model.name; label = best.model.label;
    residualSd = M.sd(best.errors);
    const baseline = evals.find((e) => e.model.name === M.BASELINE);
    if (baseline && baseline !== best && best.mae != null) {
      const imp = baseline.mae > 0 ? (1 - best.mae / baseline.mae) * 100 : 0;
      drivers.push(`Selected by backtest: MAE ${best.mae.toFixed(2)} vs ${baseline.mae.toFixed(2)} for the 28-day moving-average baseline (${imp >= 0 ? `${imp.toFixed(0)}% lower error` : `${(-imp).toFixed(0)}% higher error`}) over ${best.points} held-out days.`);
    } else drivers.push(`The moving-average baseline had the lowest backtest error (MAE ${best.mae.toFixed(2)}), so it is used.`);
    if (zeroShare >= 0.35) drivers.push(`Intermittent demand: no sales on ${Math.round(zeroShare * 100)}% of days.`);
  }

  // Configured promotions / festivals apply on top of the statistical baseline
  const daily = base.map((v, i) => M.clip0(v * (ctx.upliftByDay ? ctx.upliftByDay[i] || 1 : 1)));
  const upliftDays = ctx.upliftByDay ? ctx.upliftByDay.filter((u) => u > 1).length : 0;
  if (upliftDays) drivers.push(`Admin-configured promotion/festival uplift applied on ${upliftDays} of the next 90 days.`);

  const last28 = series.y.slice(-28); const prev28 = series.y.slice(-56, -28);
  const avgDaily = M.mean(last28.length ? last28 : series.y);
  if (prev28.length === 28 && M.mean(prev28) > 0) {
    const ch = (M.mean(last28) / M.mean(prev28) - 1) * 100;
    if (Math.abs(ch) >= 10) drivers.push(`Demand ${ch > 0 ? 'grew' : 'declined'} ${Math.abs(ch).toFixed(0)}% versus the previous 28 days.`);
  }
  if (n >= 56) {
    const byDow = Array(7).fill(0).map((_, d) => M.mean(series.y.filter((_, i) => series.dow[i] === d)));
    const overall = M.mean(byDow);
    const peak = byDow.indexOf(Math.max(...byDow));
    if (overall > 0 && byDow[peak] / overall >= 1.2) drivers.push(`Weekly pattern: ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][peak]} sells ${Math.round((byDow[peak] / overall - 1) * 100)}% above the weekly average.`);
  }
  if (fit && fit.promoEffect != null && Math.abs(fit.promoEffect) > 0.1) drivers.push(`Past promotions added about ${fit.promoEffect.toFixed(1)} units/day.`);
  if (ctx.imputedDays) drivers.push(`${ctx.imputedDays} stock-out day(s) in history were excluded so lost sales do not look like low demand.`);

  // Weekly coefficient of variation (for XYZ and safety stock)
  const weeks = [];
  for (let i = n % 7; i + 7 <= n; i += 7) weeks.push(M.sum(series.y.slice(i, i + 7)));
  const cv = weeks.length >= 4 && M.mean(weeks) > 0 ? M.sd(weeks) / M.mean(weeks) : null;

  const h = (k) => M.sum(daily.slice(0, k));
  // 80% interval from backtest residuals (normal approximation, independence assumed) — only with enough residuals
  const interval = (k) => (residualSd != null && evals[0] && evals[0].points >= 21 ? [Math.max(0, h(k) - Z80 * residualSd * Math.sqrt(k)), h(k) + Z80 * residualSd * Math.sqrt(k)] : [null, null]);
  const [h7l, h7u] = interval(7); const [h30l, h30u] = interval(30);
  return {
    method, label, sufficiency, avgDaily, forecastDaily: M.mean(daily.slice(0, 7)), sdDaily: residualSd != null ? residualSd : M.sd(last28),
    trendPerWeek: fit && fit.trendPerDay != null ? fit.trendPerDay * 7 : null, cv,
    h7: h(7), h14: h(14), h30: h(30), h60: h(60), h90: ctx.historyDays >= 90 ? h(90) : null,
    h7Low: h7l, h7High: h7u, h30Low: h30l, h30High: h30u,
    daily, drivers,
    evaluations: evals.map((e) => ({ method: e.model.name, label: e.model.label, mae: e.mae, rmse: e.rmse, wape: e.wape, bias: e.bias, points: e.points, selected: e === evals[0], baseline: e.model.name === M.BASELINE })),
  };
}

module.exports = { forecastProduct, metrics };
