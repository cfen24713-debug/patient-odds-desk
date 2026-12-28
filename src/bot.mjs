// Patient Odds Desk live bot: one idempotent tick per run.
//
//   CT_API_KEY=... RACE_COMMIT8=<submitted commit8> node src/bot.mjs --live --once
//   node src/bot.mjs --once            (dry run: prints the plan, no orders)
//
// A tick: cancel stale resting entries, exit holdings that hit
// take-profit / stop / near-certain rules, then open up to a few new
// diversified favorite positions. Every race order is tagged
// mf1.<commit8>.<n> with a monotonic counter persisted in the state file,
// so a repeated tick cannot reuse an id or double an entry (a symbol is
// entered at most once for the whole race).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PredictedClient } from './predicted.mjs';
import { fetchCandidates, fetchBooksBySymbol } from './market.mjs';
import { CONFIG, classify, exitDecision, planEntries, qtyFor } from './strategy.mjs';

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

function loadState(path) {
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  return { seq: 0, entered: {}, exited: {} };
}
function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export async function tick({ client, commit8, state, statePath, live, flatten = false, nowMs = Date.now() }) {
  const [account, posList, orderList, listed] = await Promise.all([
    client.account(),
    client.positions(),
    client.orders(),
    client.listedPredictionSymbols(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = (posList.items ?? []).filter((p) => Number(p.qty) > 0);
  const openOrders = (orderList.items ?? []).filter((o) => ['accepted', 'partially_filled'].includes(o.status));
  log(`equity=$${equity.toFixed(2)} positions=${positions.length} openOrders=${openOrders.length} listed=${listed.size} live=${live}${flatten ? ' FLATTEN' : ''}`);
  // Daily-brake anchor: previous UTC day's last seen equity approximates
  // the scoring split; first ever tick anchors at current equity.
  const today = new Date(nowMs).toISOString().slice(0, 10);
  if (state.dayAnchor?.date !== today) {
    const anchor = state.lastDate && state.lastDate < today && Number.isFinite(state.lastEquity)
      ? state.lastEquity : equity;
    state.dayAnchor = { date: today, equity: anchor };
  }
  state.lastDate = today;
  state.lastEquity = equity;
  log(`day anchor ${today} start=$${state.dayAnchor.equity.toFixed(2)} dayPnl=${((equity / state.dayAnchor.equity - 1) * 100).toFixed(3)}%`);

  // 1) Cancel stale resting entry orders (bind order excluded: it is the
  //    mf1:<nonce> BTC-USD order, never a race entry).
  for (const order of openOrders) {
    if (!String(order.client_order_id).startsWith(`mf1.${commit8}.`)) continue;
    const ageMin = (nowMs - Date.parse(order.accepted_at)) / 60000;
    if (ageMin > CONFIG.staleOrderMinutes && order.side === 'buy') {
      log(`cancel stale entry ${order.symbol} age=${ageMin.toFixed(0)}m filled=${order.filled_qty}/${order.qty}`);
      if (live) await client.cancelOrder(order.id).catch((e) => log(`cancel failed: ${e.message}`));
    }
  }

  // Holdings with strategy metadata (state record wins, API avg_cost backs up).
  const holdings = positions.map((p) => {
    const rec = state.entered[p.symbol] ?? {};
    return {
      symbol: p.symbol,
      slug: rec.slug ?? p.symbol.toLowerCase(),
      side: rec.side,
      token: rec.token,
      sleeve: rec.sleeve ?? 'theta',
      entryPrice: Number(p.avg_cost) || rec.entryPrice,
      qty: Number(p.qty),
      qtyText: String(p.qty),
      costUsd: Number(p.cost_basis) || rec.notionalUsd || 0,
      markPrice: Number(p.mark_price),
      priceIncrement: rec.priceIncrement || listed.get?.(p.symbol) || 0.001,
    };
  });

  // 2) Exits first: take profit / stop / near-certain, sell the whole holding.
  const books = await fetchBooksBySymbol(holdings);
  let exits = 0;
  for (const h of holdings) {
    const book = books.get(h.symbol) ?? (Number.isFinite(h.markPrice) ? { bid: h.markPrice, ask: h.markPrice } : null);
    const decision = flatten ? 'flatten' : exitDecision(h, book);
    log(`hold ${h.symbol} qty=${h.qtyText} entry=${h.entryPrice?.toFixed(3)} bid=${book?.bid?.toFixed(3)} mark=${h.markPrice?.toFixed(3)} ${decision ?? ''}`);
    if (!decision || state.exited[h.symbol]) continue;
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const order = {
      client_order_id: clientOrderId,
      symbol: h.symbol,
      asset_class: 'prediction',
      side: 'sell',
      type: 'limit',
      qty: h.qtyText,
      // Cross the spread by a hair so the exit actually fills; never
      // accept a price far below the visible bid.
      limit_price: Math.max(h.priceIncrement, Math.floor((book.bid - 0.005) / h.priceIncrement + 1e-9) * h.priceIncrement).toFixed(3),
      time_in_force: 'gtc',
    };
    log(`EXIT ${decision} sell ${h.qtyText} ${h.symbol} limit=${order.limit_price} id=${clientOrderId}`);
    if (live) {
      try {
        const accepted = await client.placeOrder(order);
        log(`  accepted status=${accepted.order?.status} filled=${accepted.order?.filled_qty} avg=${accepted.order?.avg_fill_price} fees=${accepted.order?.fees}`);
        state.exited[h.symbol] = { at: new Date(nowMs).toISOString(), decision, clientOrderId };
      } catch (e) { log(`  exit order failed: ${e.message}`); }
      saveState(statePath, state);
    }
    exits += 1;
  }

  // 3) New entries from liquid favorites, respecting every cap.
  const candidates = await fetchCandidates({ listedSymbols: listed });
  const classified = candidates.filter((c) => classify(c, nowMs));
  log(`candidates=${candidates.length} classified=${classified.length}`);
  for (const c of classified.slice(0, 12)) {
    log(`  cand ${classify(c, nowMs)} ask=${c.ask.toFixed(3)} spr=${c.spread.toFixed(3)} vol=$${Math.round(c.volume24hr)} depth=$${Math.round(c.askDepth2cUsd)} end=${new Date(c.endsAt).toISOString().slice(0, 16)} ${c.slug}`);
  }
  const restingBuys = openOrders
    .filter((o) => o.side === 'buy' && String(o.client_order_id).startsWith(`mf1.${commit8}.`))
    .map((o) => ({
      symbol: o.symbol,
      slug: state.entered[o.symbol]?.slug ?? o.symbol.toLowerCase(),
      sleeve: state.entered[o.symbol]?.sleeve ?? 'theta',
      costUsd: Number(o.qty) * Number(o.limit_price),
    }));
  const open = [...holdings, ...restingBuys.filter((r) => !holdings.some((h) => h.symbol === r.symbol))];
  const plan = flatten ? [] : planEntries({
    candidates: classified,
    open,
    equity,
    nowMs,
    enteredSymbols: new Set(Object.keys(state.entered)),
    dayStartEquity: state.dayAnchor.equity,
  });
  for (const step of plan) {
    const { candidate: c, sleeve, notionalUsd, limitPrice } = step;
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const order = {
      client_order_id: clientOrderId,
      symbol: c.symbol,
      asset_class: 'prediction',
      side: 'buy',
      type: 'limit',
      qty: qtyFor(notionalUsd, limitPrice),
      limit_price: limitPrice.toFixed(3),
      time_in_force: 'gtc',
    };
    log(`ENTER ${sleeve} buy $${notionalUsd} ${c.symbol} ask=${c.ask.toFixed(3)} limit=${order.limit_price} qty=${order.qty} id=${clientOrderId} (${c.slug})`);
    if (live) {
      try {
        const accepted = await client.placeOrder(order);
        log(`  accepted status=${accepted.order?.status} filled=${accepted.order?.filled_qty} avg=${accepted.order?.avg_fill_price} fees=${accepted.order?.fees}`);
        state.entered[c.symbol] = {
          slug: c.slug, side: c.side, token: c.token, sleeve,
          entryPrice: c.ask, notionalUsd, clientOrderId,
          priceIncrement: c.priceIncrement || 0.001,
          at: new Date(nowMs).toISOString(), endsAt: new Date(c.endsAt).toISOString(),
        };
      } catch (e) { log(`  entry order failed: ${e.message}`); }
      saveState(statePath, state);
    }
  }
  if (live) saveState(statePath, state);
  log(`tick done exits=${exits} entries=${plan.length}`);
  return { equity, exits, entries: plan.length, classified: classified.length };
}

async function main() {
  const live = process.argv.includes('--live');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const client = new PredictedClient({
    baseUrl: process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg',
    apiKey: process.env.CT_API_KEY,
  });
  const statePath = process.env.STATE_PATH || resolve('state.json');
  const state = loadState(statePath);
  await tick({ client, commit8, state, statePath, live, flatten: process.env.FLATTEN === '1' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
