// Public market data: Polymarket Gamma (market list) + CLOB books.
// predicted.gg serves no quotes by design; the starter kit documents this
// public source. No keys needed. Read-only.
import { createHash } from 'node:crypto';

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

export async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/**
 * predicted.gg's symbol for one side of a Polymarket market, built from the
 * slug the way the venue builds it (documented in the starter kit).
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Most-traded active markets, up to `pages` Gamma pages of 100. */
export async function fetchMarkets(pages = 6) {
  const rows = [];
  for (let offset = 0; offset < pages * 100; offset += 100) {
    const page = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of page) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      rows.push({
        slug: m.slug,
        question: String(m.question ?? ''),
        endsAt: Date.parse(m.endDate),
        volume24hr: Number(m.volume24hr) || 0,
        liquidity: Number(m.liquidityNum ?? m.liquidity) || 0,
        tokens,
      });
    }
    if (page.length < 100) break;
  }
  return rows;
}

/** Best bid/ask plus ask depth within 2 cents of mid, per token. */
export async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => ({ price: Number(l.price), size: Number(l.size) })).filter((l) => l.price > 0 && l.size > 0);
      const asks = (doc.asks ?? []).map((l) => ({ price: Number(l.price), size: Number(l.size) })).filter((l) => l.price > 0 && l.size > 0);
      if (!bids.length || !asks.length) continue;
      const bid = bids.reduce((a, b) => (b.price > a.price ? b : a));
      const ask = asks.reduce((a, b) => (b.price < a.price ? b : a));
      const mid = (bid.price + ask.price) / 2;
      books.set(doc.asset_id, {
        bid: bid.price,
        ask: ask.price,
        mid,
        spread: ask.price - bid.price,
        askDepth2cUsd: asks.filter((l) => l.price - mid <= 0.02).reduce((s, l) => s + l.price * l.size, 0),
        bidDepth2cUsd: bids.filter((l) => mid - l.price <= 0.02).reduce((s, l) => s + l.price * l.size, 0),
      });
    }
  }
  return books;
}

/**
 * Candidate contract sides from the public markets, best liquidity first.
 * Only sides whose predicted.gg symbol is in `listedSymbols` are kept when
 * that set is provided, so the bot never orders an unlisted contract.
 */
export async function fetchCandidates({ listedSymbols = null, pages = 6 } = {}) {
  const markets = await fetchMarkets(pages);
  const books = await fetchBooks(markets.flatMap((m) => m.tokens));
  const candidates = [];
  for (const m of markets) {
    for (const [i, side] of ['YES', 'NO'].entries()) {
      const book = books.get(m.tokens[i]);
      if (!book) continue;
      const symbol = contractSymbol(m.slug, side, m.tokens[i]);
      if (listedSymbols && !listedSymbols.has(symbol)) continue;
      candidates.push({
        symbol,
        slug: m.slug,
        side,
        token: m.tokens[i],
        question: m.question,
        endsAt: m.endsAt,
        volume24hr: m.volume24hr,
        liquidity: m.liquidity,
        priceIncrement: listedSymbols?.get?.(symbol) ?? 0.001,
        ...book,
      });
    }
  }
  candidates.sort((a, b) => b.volume24hr - a.volume24hr);
  return candidates;
}

/** Book lookup for symbols we already hold (token known from entry record). */
export async function fetchBooksBySymbol(holdings) {
  const books = await fetchBooks(holdings.map((h) => h.token).filter(Boolean));
  const out = new Map();
  for (const h of holdings) {
    if (h.token && books.has(h.token)) out.set(h.symbol, books.get(h.token));
  }
  return out;
}
