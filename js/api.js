/* ============================================================
   K-Delta — Real-Time Indian Market API & WebSocket Client
   Communicates directly with backend proxy (NSE/BSE real data)
   ============================================================ */

const API = (() => {
  const cache = new Map();
  const inFlightRequests = new Map();
  let ws = null;
  let wsReconnectTimer = null;
  let currentSubscribedSymbol = null;
  let currentSubscribedTimeframe = '1day';

  const tickCallbacks = new Set();
  const candleUpdateCallbacks = new Set();
  const candleClosedCallbacks = new Set();
  const connectionCallbacks = new Set();

  /**
   * Initialize and manage WebSocket connection
   */
  function initWebSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host || 'localhost:3000';
    const wsUrl = `${protocol}//${host}/ws`;

    try {
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        connectionCallbacks.forEach(cb => cb(true));
        if (currentSubscribedSymbol) {
          subscribeSymbol(currentSubscribedSymbol, currentSubscribedTimeframe);
        }
        const wl = typeof getWatchlist === 'function' ? getWatchlist() : [];
        if (Array.isArray(wl) && wl.length > 0) {
          subscribeWatchlistSymbols(wl);
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'tick') {
            tickCallbacks.forEach(cb => cb(msg.data));
          } else if (msg.type === 'candle_update') {
            candleUpdateCallbacks.forEach(cb => cb(msg));
          } else if (msg.type === 'candle_closed') {
            candleClosedCallbacks.forEach(cb => cb(msg));
          }
        } catch (err) {
          console.warn('WS parse error:', err);
        }
      };

      ws.onclose = () => {
        connectionCallbacks.forEach(cb => cb(false));
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = setTimeout(initWebSocket, 3000);
      };

      ws.onerror = (err) => {
        console.warn('WS error:', err);
        if (ws) ws.close();
      };
    } catch (e) {
      console.warn('WebSocket init error:', e);
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(initWebSocket, 4000);
    }
  }

  function subscribeSymbol(symbol, timeframe = '1day') {
    currentSubscribedSymbol = symbol;
    currentSubscribedTimeframe = timeframe;

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        action: 'subscribe',
        symbol,
        timeframe,
      }));
    }
  }

  function subscribeWatchlistSymbols(symbols) {
    if (!Array.isArray(symbols) || symbols.length === 0) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      symbols.forEach(sym => {
        if (sym) {
          ws.send(JSON.stringify({
            action: 'subscribe',
            symbol: sym,
            timeframe: '1day',
          }));
        }
      });
    }
  }

  function unsubscribeSymbol(symbol) {
    if (ws && ws.readyState === WebSocket.OPEN && symbol) {
      ws.send(JSON.stringify({
        action: 'unsubscribe',
        symbol,
      }));
    }
    if (currentSubscribedSymbol === symbol) {
      currentSubscribedSymbol = null;
    }
  }

  function onTick(callback) {
    tickCallbacks.add(callback);
    return () => tickCallbacks.delete(callback);
  }

  function onCandleUpdate(callback) {
    candleUpdateCallbacks.add(callback);
    return () => candleUpdateCallbacks.delete(callback);
  }

  function onCandleClosed(callback) {
    candleClosedCallbacks.add(callback);
    return () => candleClosedCallbacks.delete(callback);
  }

  function onConnectionChange(callback) {
    connectionCallbacks.add(callback);
    return () => connectionCallbacks.delete(callback);
  }

  // Auto connect WS on load
  if (typeof window !== 'undefined') {
    window.addEventListener('DOMContentLoaded', () => {
      initWebSocket();
    });
  }

  /**
   * Clear API Cache (in-memory Map and sessionStorage)
   */
  function clearCache(pattern) {
    if (!pattern) {
      cache.clear();
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i);
          if (k && k.startsWith('kdelta_cache_')) sessionStorage.removeItem(k);
        }
      } catch (e) {}
      return;
    }
    for (const key of cache.keys()) {
      if (key.includes(pattern)) cache.delete(key);
    }
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.includes(pattern)) sessionStorage.removeItem(k);
      }
    } catch (e) {}
  }

  /**
   * Internal fetch with multi-level caching (Memory + SessionStorage + In-Flight Deduplication)
   * Eliminates duplicate simultaneous network calls and provides instant page responsiveness
   */
  async function apiFetch(endpoint, params = {}, options = {}) {
    const queryString = new URLSearchParams(params).toString();
    const url = `${CONFIG.API_BASE}${endpoint}${queryString ? '?' + queryString : ''}`;
    const cacheKey = url;
    const isGet = !options.method || options.method === 'GET';

    const isRealTimeMarketReq = endpoint.includes('/api/quote') || 
                                endpoint.includes('/api/quotes') || 
                                endpoint.includes('/api/candles') || 
                                endpoint.includes('/api/market/indices') || 
                                endpoint.includes('/api/movers');

    const isDynamicUserReq = endpoint.includes('/api/watchlist') ||
                             endpoint.includes('/api/alerts') ||
                             endpoint.includes('/api/paper') ||
                             endpoint.includes('/api/auth');

    if (isGet && !isDynamicUserReq) {
      const open = typeof isMarketOpen === 'function' ? isMarketOpen() : false;
      const ttl = isRealTimeMarketReq ? (open ? 3000 : 25000) : 30000;
      // 1. Check in-memory Map cache
      const memCached = cache.get(cacheKey);
      if (memCached && (Date.now() - memCached.timestamp) < ttl) {
        return memCached.data;
      }

      // 2. Return in-flight promise if duplicate request is already pending
      if (inFlightRequests.has(cacheKey)) {
        return inFlightRequests.get(cacheKey);
      }

      // 3. Check sessionStorage if not a real-time market request
      if (!isRealTimeMarketReq) {
        try {
          const ssRaw = sessionStorage.getItem(`kdelta_cache_${cacheKey}`);
          if (ssRaw) {
            const ssCached = JSON.parse(ssRaw);
            const age = Date.now() - ssCached.timestamp;
            if (age < 60000) { // 60s session TTL
              cache.set(cacheKey, { data: ssCached.data, timestamp: ssCached.timestamp });
              if (age > 15000) {
                fetchFreshAndStore(url, options, cacheKey, false).catch(() => {});
              }
              return ssCached.data;
            }
          }
        } catch (e) {}
      }

      // Create deduplicated in-flight fetch promise
      const fetchPromise = (async () => {
        try {
          return await fetchFreshAndStore(url, options, cacheKey, true);
        } finally {
          inFlightRequests.delete(cacheKey);
        }
      })();

      inFlightRequests.set(cacheKey, fetchPromise);
      return await fetchPromise;
    }

    return await fetchFreshAndStore(url, options, cacheKey, !isDynamicUserReq && isGet);
  }

  async function fetchFreshAndStore(url, options, cacheKey, shouldCache = true) {
    const isGet = !options.method || options.method === 'GET';
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };

    const token = typeof getAuthToken === 'function' 
      ? getAuthToken() 
      : (localStorage.getItem('kdelta_token') || sessionStorage.getItem('kdelta_token'));
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const fetchOpts = { ...options, headers };
    const response = await fetch(url, fetchOpts);
    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));
      throw new Error(errBody.error || `API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    if (isGet && shouldCache) {
      const payload = { data, timestamp: Date.now() };
      cache.set(cacheKey, payload);
      try {
        sessionStorage.setItem(`kdelta_cache_${cacheKey}`, JSON.stringify(payload));
      } catch (e) {}
    } else if (!isGet) {
      // Invalidate relevant cache on mutating requests
      if (url.includes('/api/watchlist')) clearCache('/api/watchlist');
      if (url.includes('/api/alerts')) clearCache('/api/alerts');
      if (url.includes('/api/paper')) clearCache('/api/paper');
    }
    return data;
  }

  /**
   * Fetch market status from backend (calculated in IST Asia/Kolkata)
   */
  async function fetchMarketStatus() {
    try {
      return await apiFetch('/api/market/status');
    } catch (err) {
      console.error('fetchMarketStatus error:', err);
      return {
        isOpen: isMarketOpen(),
        statusText: isMarketOpen() ? 'NSE / BSE — Market Open' : 'NSE / BSE — Market Closed',
        exchange: 'NSE / BSE',
        currentTimeIST: formatISTTime(),
        tradingHours: '09:15 – 15:30 IST (Mon–Fri)',
      };
    }
  }

  /**
   * Fetch candlestick (OHLCV) data for an Indian symbol
   * @param {string} symbol - e.g. 'RELIANCE.NS', 'TCS.NS', '^NSEI'
   * @param {string} interval - e.g. '1min', '3min', '5min', '15min', '30min', '1h', '1day', '1week'
   * @param {number} outputsize - Number of candle data points
   */
  async function fetchCandles(symbol, interval = '1day', outputsize = 250) {
    try {
      const data = await apiFetch('/api/candles', {
        symbol,
        interval,
        outputsize,
      });

      if (!Array.isArray(data) || data.length === 0) {
        console.warn('No candle data returned for', symbol);
        return [];
      }

      return data;
    } catch (err) {
      console.error(`fetchCandles(${symbol}) error:`, err);
      return [];
    }
  }

  /**
   * Fetch real quote for an Indian symbol
   */
  async function fetchQuote(symbol) {
    try {
      const data = await apiFetch('/api/quote', { symbol });
      return data;
    } catch (err) {
      console.error(`fetchQuote(${symbol}) error:`, err);
      return {
        symbol,
        name: symbol,
        price: null,
        change: null,
        percentChange: null,
        volume: null,
        exchange: symbol.endsWith('.BO') ? 'BSE' : 'NSE',
        error: 'Data unavailable',
      };
    }
  }

  /**
   * Fetch multiple quotes in batch
   */
  async function fetchMultipleQuotes(symbols) {
    if (!symbols || symbols.length === 0) return [];
    try {
      const symbolStr = symbols.join(',');
      const data = await apiFetch('/api/quotes', { symbols: symbolStr });
      return Array.isArray(data) ? data : [data];
    } catch (err) {
      console.error('fetchMultipleQuotes error:', err);
      return [];
    }
  }

  /**
   * Fetch real Indian market indices (NIFTY 50, SENSEX, BANK NIFTY, NIFTY IT, INDIA VIX)
   */
  async function fetchMarketIndices() {
    try {
      const data = await apiFetch('/api/market/indices');
      return Array.isArray(data) ? data : [];
    } catch (err) {
      console.error('fetchMarketIndices error:', err);
      return [];
    }
  }

  /**
   * Fetch 9:00 AM Pre-Market Global, Benchmark & VIX Cues
   */
  async function fetchPreMarketCues() {
    try {
      const data = await apiFetch('/api/market/premarket');
      return data || { cues: [] };
    } catch (err) {
      console.warn('fetchPreMarketCues error:', err);
      return { cues: [] };
    }
  }

  /**
   * Fetch top market movers (real-time gainers & decliners across NSE)
   */
  async function fetchMovers() {
    try {
      return await apiFetch('/api/movers');
    } catch (err) {
      console.error('fetchMovers error:', err);
      return { gainers: [], losers: [], allMovers: [] };
    }
  }

  /**
   * Search Indian symbols (NSE/BSE)
   */
  async function searchSymbol(query) {
    const catalog = (typeof CONFIG !== 'undefined' && Array.isArray(CONFIG.INDIAN_SECURITIES_CATALOG))
      ? CONFIG.INDIAN_SECURITIES_CATALOG
      : [];

    const q = (query || '').trim();
    if (!q) {
      return catalog.slice(0, 8);
    }

    const qClean = q.toLowerCase();
    const localMatches = catalog.filter(s => {
      const symClean = s.symbol.replace('.NS', '').replace('.BO', '').replace('^', '').toLowerCase();
      return symClean.includes(qClean) || s.symbol.toLowerCase().includes(qClean) || (s.name && s.name.toLowerCase().includes(qClean));
    });

    try {
      const data = await apiFetch('/api/search', { q });
      if (Array.isArray(data) && data.length > 0) {
        const combined = [...localMatches];
        data.forEach(r => {
          if (!combined.some(c => c.symbol === r.symbol)) {
            combined.push(r);
          }
        });
        return combined;
      }
    } catch (err) {
      console.warn('searchSymbol API fallback to catalog matches:', err);
    }
    return localMatches;
  }

  /**
   * Watchlist API Methods (Authenticated with User Isolation)
   */
  async function fetchWatchlist() {
    try {
      clearCache('/api/watchlist');
      const data = await apiFetch('/api/watchlist');
      if (Array.isArray(data) && data.length > 0) {
        localStorage.setItem('kdelta_watchlist', JSON.stringify(data));
        return data;
      }
      return getWatchlist();
    } catch (err) {
      console.warn('fetchWatchlist error (using local storage):', err);
      return getWatchlist();
    }
  }

  async function syncWatchlist(symbols) {
    try {
      clearCache('/api/watchlist');
      const data = await apiFetch('/api/watchlist', {}, {
        method: 'POST',
        body: JSON.stringify({ symbols }),
      });
      if (Array.isArray(data)) {
        localStorage.setItem('kdelta_watchlist', JSON.stringify(data));
        return data;
      }
      return symbols;
    } catch (err) {
      console.warn('syncWatchlist error:', err);
      return symbols;
    }
  }

  async function addToWatchlistAPI(symbol) {
    try {
      clearCache('/api/watchlist');
      const data = await apiFetch('/api/watchlist', {}, {
        method: 'POST',
        body: JSON.stringify({ symbol }),
      });
      if (Array.isArray(data)) {
        localStorage.setItem('kdelta_watchlist', JSON.stringify(data));
        return data;
      }
    } catch (err) {
      console.warn('addToWatchlistAPI error:', err);
    }
    return addToWatchlist(symbol);
  }

  async function removeFromWatchlistAPI(symbol) {
    try {
      clearCache('/api/watchlist');
      const data = await apiFetch(`/api/watchlist/${encodeURIComponent(symbol)}`, {}, {
        method: 'DELETE',
      });
      if (Array.isArray(data)) {
        localStorage.setItem('kdelta_watchlist', JSON.stringify(data));
        return data;
      }
    } catch (err) {
      console.warn('removeFromWatchlistAPI error:', err);
    }
    return removeFromWatchlist(symbol);
  }

  /**
   * Fetch all quotes for the rolling ticker strip (indices only)
   */
  async function fetchRollingTickerQuotes() {
    try {
      const symbols = (CONFIG.ROLLING_TICKER_SYMBOLS || [
        '^NSEI', '^BSESN', '^NSEBANK', '^CNXIT', '^INDIAVIX',
        '^CNXAUTO', '^CNXFMCG', '^CNXPHARMA', '^CNXMETAL', '^CNXPSUBANK', '^CNXREALTY', '^CNXFIN'
      ]).filter(s => s.startsWith('^'));

      // Fetch only indices — high-speed single cached request
      const indices = await fetchMarketIndices().catch(() => []);
      const map = new Map();
      indices.forEach(idx => map.set(idx.symbol, idx));

      // Return ordered list of indices only
      const combined = [];
      for (const sym of symbols) {
        if (map.has(sym)) {
          combined.push(map.get(sym));
        }
      }
      return combined.length > 0 ? combined : indices;
    } catch (err) {
      console.warn('fetchRollingTickerQuotes error:', err);
      return [];
    }
  }

  // Public API
  return {
    clearCache,
    initWebSocket,
    subscribeSymbol,
    subscribeWatchlistSymbols,
    unsubscribeSymbol,
    onTick,
    onCandleUpdate,
    onCandleClosed,
    onConnectionChange,
    fetchMarketStatus,
    fetchCandles,
    fetchQuote,
    fetchMultipleQuotes,
    fetchMarketIndices,
    fetchPreMarketCues,
    fetchMovers,
    searchSymbol,
    fetchWatchlist,
    syncWatchlist,
    addToWatchlistAPI,
    removeFromWatchlistAPI,
    fetchRollingTickerQuotes,
  };
})();
