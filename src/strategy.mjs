// Patient Odds Desk strategy rules (pure functions, unit-tested).
//
// Idea: prediction favorites carry a small favorite-longshot / insurance
// premium, but a basket held to binary resolution is negatively skewed:
// at price 0.94 one upset erases about fifteen wins. So the bot
//   * buys only liquid favorites (tight spread, real depth, real volume),
//   * sizes each name near 1% of equity with hard cluster caps so one
//     news theme (Cuba, Bitcoin price, Iran, ...) cannot sink the week,
//   * takes profit into strength before resolution (bid >= entry + 0.045
//     on the near-certain sleeve, +0.10 on the balanced sleeve) to turn
//     binary jumps into smoother daily splits for MPPM(gamma=10),
//   * cuts a position whose bid falls far below entry (thesis broken),
//   * redeploys freed cash into later expiries instead of sitting flat,
//   * brakes new entries as drawdown grows, and locks in once well ahead
//     late in the window.
// Every position is cash-paid, no leverage, prediction contracts only.

export const RACE_END_MS = Date.parse('2027-01-02T23:47:00Z');
export const START_EQUITY = 100000;

export const CONFIG = {
  totalExposureFrac: 0.18, // hard cap on open position cost / equity
  maxPositions: 18,
  maxNewPerTick: 4,
  sleeves: {
    // Near-certain theta: high price, resolves inside the window.
    theta: {
      minAsk: 0.9, maxAsk: 0.985, maxSpread: 0.016,
      minVolume24hr: 25000, minAskDepth2cUsd: 2500,
      perNameFrac: 0.012, sleeveFrac: 0.14,
      takeProfitMove: 0.045, stopMove: 0.14,
    },
    // Balanced favorites: more win/loss symmetry, sports and similar.
    balanced: {
      minAsk: 0.62, maxAsk: 0.899, maxSpread: 0.012,
      minVolume24hr: 15000, minAskDepth2cUsd: 2500,
      perNameFrac: 0.01, sleeveFrac: 0.08,
      takeProfitMove: 0.1, stopMove: 0.16,
    },
  },
  clusterFrac: 0.036, // max cost in one correlated theme
  minHoursToEnd: 3,
  maxDaysToEnd: 45, // venue lists only ~42 liquid markets; long-dated favorites mark at deadline
  // No fresh balanced risk in the last stretch; theta only, high price.
  lateAfterMs: Date.parse('2027-01-02T00:00:00Z'),
  lateMinAsk: 0.93,
  // Drawdown brakes on new entries (fraction of start equity).
  halveBelowEquity: 99400,
  stopBelowEquity: 98800,
  // Ahead late: stop balanced entries, keep only high-price theta.
  lockInEquity: 100600,
  lockInAfterMs: Date.parse('2027-01-01T00:00:00Z'),
  limitSlip: 0.004, // limit price = ask + this, never chase further
  exitBidFloor: 0.99, // sell any holding bid at/above this (dispute tail)
  staleOrderMinutes: 25,
  // Daily brakes (per UTC scoring split): stop opening new risk after a
  // bad day, and lock in after a good one. MPPM(gamma=10) punishes one
  // big down day far more than it rewards extra exposure.
  dayLossBrakeFrac: 0.0035,
  dayGainLockFrac: 0.0045,
};

const CLUSTER_KEYWORDS = [
  ['cuba', ['cuba', 'cuban', 'diaz-canel', 'daz-canel']],
  ['bitcoin', ['bitcoin', 'btc-']],
  ['ethereum', ['ethereum', 'eth-']],
  ['iran', ['iran', 'israel']],
  ['elon', ['elon', 'musk']],
  ['ai-model', ['best-ai-model', 'openai', 'google-have-the-best']],
  ['fed', ['fed-', 'federal-reserve']],
  ['ukraine', ['ukraine', 'russia']],
  ['taiwan', ['taiwan', 'china-invade']],
];

/** Correlated-theme key for a market slug; unique per market otherwise. */
export function clusterKey(slug) {
  const s = String(slug).toLowerCase();
  for (const [key, words] of CLUSTER_KEYWORDS) {
    if (words.some((w) => s.includes(w))) return key;
  }
  // Sports slugs look like nba-gsw-phx-2026-12-28: league is the cluster,
  // but different games are near-independent, so keep the matchup.
  return s.split('-').slice(0, 3).join('-');
}

/**
 * Classify one candidate contract side.
 * candidate: {slug, side, ask, bid, spread, volume24hr, askDepth2cUsd, endsAt}
 * Returns 'theta' | 'balanced' | null.
 */
export function classify(candidate, nowMs, config = CONFIG) {
  const { ask, spread, volume24hr, askDepth2cUsd, endsAt } = candidate;
  if (![ask, spread, volume24hr, askDepth2cUsd, endsAt].every(Number.isFinite)) return null;
  if (endsAt <= nowMs + config.minHoursToEnd * 3600000) return null;
  if (endsAt > nowMs + config.maxDaysToEnd * 86400000) return null; // too far out: mark noise, no theta
  for (const [name, s] of Object.entries(config.sleeves)) {
    if (ask < s.minAsk || ask > s.maxAsk) continue;
    if (spread > s.maxSpread) continue;
    if (volume24hr < s.minVolume24hr) continue;
    if (askDepth2cUsd < s.minAskDepth2cUsd) continue;
    if (nowMs >= config.lateAfterMs && (name !== 'theta' || ask < config.lateMinAsk)) return null;
    return name;
  }
  return null;
}

/** Entry size multiplier from the drawdown / lock-in brakes. */
export function brakeMultiplier(equity, nowMs, config = CONFIG) {
  if (equity < config.stopBelowEquity) return 0;
  if (equity < config.halveBelowEquity) return 0.5;
  return 1;
}

export function balancedAllowed(equity, nowMs, config = CONFIG) {
  if (nowMs >= config.lateAfterMs) return false;
  if (equity >= config.lockInEquity && nowMs >= config.lockInAfterMs) return false;
  return true;
}

/**
 * Plan new entries.
 * candidates: classified, sorted best-first by the caller.
 * open: [{symbol, slug, sleeve, costUsd}] current holdings + resting entries.
 * Returns [{candidate, sleeve, notionalUsd, limitPrice}] respecting caps.
 */
export function planEntries({ candidates, open, equity, nowMs, enteredSymbols, dayStartEquity, config = CONFIG }) {
  if (Number.isFinite(dayStartEquity) && dayStartEquity > 0) {
    if (equity <= dayStartEquity * (1 - config.dayLossBrakeFrac)) return [];
    if (equity >= dayStartEquity * (1 + config.dayGainLockFrac)) return [];
  }
  const mult = brakeMultiplier(equity, nowMs, config);
  if (mult === 0) return [];
  const totalCost = open.reduce((s, p) => s + p.costUsd, 0);
  const sleeveCost = { theta: 0, balanced: 0 };
  const clusterCost = new Map();
  for (const p of open) {
    if (sleeveCost[p.sleeve] !== undefined) sleeveCost[p.sleeve] += p.costUsd;
    const k = clusterKey(p.slug);
    clusterCost.set(k, (clusterCost.get(k) ?? 0) + p.costUsd);
  }
  const plan = [];
  let plannedCost = totalCost;
  for (const candidate of candidates) {
    if (plan.length >= config.maxNewPerTick) break;
    if (open.length + plan.length >= config.maxPositions) break;
    if (enteredSymbols.has(candidate.symbol)) continue;
    const sleeveName = classify(candidate, nowMs, config);
    if (!sleeveName) continue;
    if (sleeveName === 'balanced' && !balancedAllowed(equity, nowMs, config)) continue;
    const sleeve = config.sleeves[sleeveName];
    const notional = equity * sleeve.perNameFrac * mult;
    if (plannedCost + notional > equity * config.totalExposureFrac) continue;
    if (sleeveCost[sleeveName] + notional > equity * sleeve.sleeveFrac) continue;
    const cluster = clusterKey(candidate.slug);
    if ((clusterCost.get(cluster) ?? 0) + notional > equity * config.clusterFrac) continue;
    // Venue price increments vary (0.001 or 0.01): round the limit up to
    // the next valid step or the order is refused outright.
    const inc = candidate.priceIncrement || 0.001;
    const limitPrice = Math.min(0.995, Math.ceil((candidate.ask + config.limitSlip) / inc - 1e-9) * inc);
    plan.push({
      candidate,
      sleeve: sleeveName,
      notionalUsd: Math.round(notional * 100) / 100,
      limitPrice: Math.round(limitPrice * 1000) / 1000,
    });
    plannedCost += notional;
    sleeveCost[sleeveName] += notional;
    clusterCost.set(cluster, (clusterCost.get(cluster) ?? 0) + notional);
  }
  return plan;
}

/**
 * Exit decision for one holding.
 * holding: {entryPrice, sleeve}; book: {bid, ask} or null.
 * Returns 'take-profit' | 'stop' | 'near-certain' | null.
 */
export function exitDecision(holding, book, config = CONFIG) {
  if (!book || !Number.isFinite(book.bid)) return null;
  const sleeve = config.sleeves[holding.sleeve] ?? config.sleeves.theta;
  if (book.bid >= config.exitBidFloor) return 'near-certain';
  if (book.bid >= holding.entryPrice + sleeve.takeProfitMove) return 'take-profit';
  if (book.bid <= holding.entryPrice - sleeve.stopMove) return 'stop';
  return null;
}

/** Quantity for a limit buy: floor to 2 decimals, as an order string. */
export function qtyFor(notionalUsd, limitPrice) {
  const qty = Math.floor((notionalUsd / limitPrice) * 100) / 100;
  return qty.toFixed(2);
}
