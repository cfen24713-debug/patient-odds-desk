// Minimal predicted.gg API client (Node 22+, stdlib only).
// The API key comes from the environment and is never logged or committed.

export class PredictedClient {
  constructor({ baseUrl = 'https://api.predicted.gg', apiKey } = {}) {
    if (!apiKey) throw new Error('CT_API_KEY is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async json(path, init = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(30000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
    return body ? JSON.parse(body) : {};
  }

  account() { return this.json('/v1/account'); }
  positions() { return this.json('/v1/positions'); }
  orders() { return this.json('/v1/orders'); }
  placeOrder(order) {
    return this.json('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  }
  cancelOrder(id) {
    return this.json(`/v1/orders/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** Open prediction instruments: Map symbol -> price increment. */
  async listedPredictionSymbols() {
    const symbols = new Map();
    let cursor = '';
    do {
      const page = await this.json(
        `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      for (const i of page.items ?? []) {
        if (i.tradable && !i.close_only) symbols.set(i.symbol, Number(i.price_increment) || 0.001);
      }
      cursor = page.has_more ? page.next_cursor : '';
    } while (cursor);
    return symbols;
  }

  window(handle, fromIso, toIso) {
    return this.json(
      `/v1/agents/${encodeURIComponent(handle)}/window?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&class=prediction`,
    );
  }
}
