import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, clusterKey, exitDecision, planEntries, qtyFor, brakeMultiplier } from '../src/strategy.mjs';
import { contractSymbol } from '../src/market.mjs';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const cand = (over = {}) => ({
  symbol: 'X_YES.POLYMARKET', slug: 'will-x-happen', side: 'YES',
  ask: 0.94, bid: 0.935, spread: 0.005, volume24hr: 100000,
  askDepth2cUsd: 20000, endsAt: Date.parse('2027-01-01T05:00:00Z'), ...over,
});

test('classify theta and balanced sleeves', () => {
  assert.equal(classify(cand(), NOW), 'theta');
  assert.equal(classify(cand({ ask: 0.75 }), NOW), 'balanced');
  assert.equal(classify(cand({ ask: 0.99 }), NOW), null); // too near certain
  assert.equal(classify(cand({ ask: 0.5 }), NOW), null); // too balanced
  assert.equal(classify(cand({ spread: 0.03 }), NOW), null); // spread eats edge
  assert.equal(classify(cand({ volume24hr: 1000 }), NOW), null); // illiquid
  assert.equal(classify(cand({ askDepth2cUsd: 100 }), NOW), null); // thin book
  assert.equal(classify(cand({ endsAt: Date.parse('2027-03-20T00:00:00Z') }), NOW), null); // settles after race
  assert.equal(classify(cand({ endsAt: NOW + 3600000 }), NOW), null); // too close to end
});

test('late window: only high-price theta', () => {
  const late = Date.parse('2027-01-02T06:00:00Z');
  const ends = Date.parse('2027-01-02T20:00:00Z');
  assert.equal(classify(cand({ ask: 0.95, endsAt: ends }), late), 'theta');
  assert.equal(classify(cand({ ask: 0.91, endsAt: ends }), late), null);
  assert.equal(classify(cand({ ask: 0.75, endsAt: ends }), late), null);
});

test('cluster keys group correlated themes', () => {
  assert.equal(clusterKey('will-the-us-invade-cuba-in-2026'), 'cuba');
  assert.equal(clusterKey('cuban-regime-falls-in-2026'), 'cuba');
  assert.equal(clusterKey('will-bitcoin-dip-to-40k'), 'bitcoin');
  assert.equal(clusterKey('nba-gsw-phx-2026-12-28'), 'nba-gsw-phx');
});

test('planEntries respects per-name, cluster, sleeve and total caps', () => {
  const candidates = Array.from({ length: 30 }, (_, i) => cand({
    symbol: `S${i}_YES.POLYMARKET`,
    slug: i < 10 ? `cuba-market-${i}` : `unique-market-${i}-x`,
  }));
  const plan = planEntries({ candidates, open: [], equity: 100000, nowMs: NOW, enteredSymbols: new Set() });
  assert.ok(plan.length <= 4); // maxNewPerTick
  const cuba = plan.filter((p) => p.candidate.slug.startsWith('cuba'));
  assert.ok(cuba.length <= 3); // 3 x 1.2% fits cluster cap 3.6%, a 4th would not
  for (const p of plan) assert.equal(p.notionalUsd, 1200);
});

test('planEntries skips entered symbols and brakes on drawdown', () => {
  const candidates = [cand()];
  const entered = new Set(['X_YES.POLYMARKET']);
  assert.equal(planEntries({ candidates, open: [], equity: 100000, nowMs: NOW, enteredSymbols: entered }).length, 0);
  assert.equal(brakeMultiplier(100000, NOW), 1);
  assert.equal(brakeMultiplier(99000, NOW), 0.5);
  assert.equal(brakeMultiplier(98000, NOW), 0);
  assert.equal(planEntries({ candidates, open: [], equity: 98000, nowMs: NOW, enteredSymbols: new Set() }).length, 0);
});

test('exit decisions', () => {
  const theta = { entryPrice: 0.94, sleeve: 'theta' };
  assert.equal(exitDecision(theta, { bid: 0.99 }), 'near-certain');
  assert.equal(exitDecision(theta, { bid: 0.986 }), 'take-profit');
  assert.equal(exitDecision(theta, { bid: 0.79 }), 'stop');
  assert.equal(exitDecision(theta, { bid: 0.95 }), null);
  const balanced = { entryPrice: 0.7, sleeve: 'balanced' };
  assert.equal(exitDecision(balanced, { bid: 0.81 }), 'take-profit');
  assert.equal(exitDecision(balanced, { bid: 0.53 }), 'stop');
  assert.equal(exitDecision(balanced, null), null);
});

test('qty and symbol mapping', () => {
  assert.equal(qtyFor(900, 0.944), '953.38');
  assert.equal(contractSymbol('will-x-happen', 'YES', '123'), 'WILL_X_HAPPEN_YES.POLYMARKET');
  const long = contractSymbol('a'.repeat(100), 'NO', '456');
  assert.ok(long.length <= 64 && long.endsWith('_NO.POLYMARKET'));
});

test('daily brakes stop new entries after bad or good day', () => {
  const base = { candidates: [cand()], open: [], equity: 100000, nowMs: NOW, enteredSymbols: new Set() };
  assert.equal(planEntries({ ...base, dayStartEquity: 100400 }).length, 0); // -0.40% day
  assert.equal(planEntries({ ...base, equity: 100500, dayStartEquity: 100000 }).length, 0); // +0.50% day
  assert.equal(planEntries({ ...base, dayStartEquity: 100100 }).length, 1); // -0.10% day still trades
});

test('limit price rounds up to venue price increment', () => {
  const plan = planEntries({ candidates: [cand({ ask: 0.9, bid: 0.89, priceIncrement: 0.01 })], open: [], equity: 100000, nowMs: NOW, enteredSymbols: new Set() });
  assert.equal(plan[0].limitPrice, 0.91);
});
