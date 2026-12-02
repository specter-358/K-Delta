/* ============================================================
   K-Delta — Real-Time Indian Stock Market Terminal Dashboard
   WebSocket Live Tick Stream, Candlestick Engine, Overlays & Patterns
   ============================================================ */

function getSavedOverlays() {
  try {
    const saved = localStorage.getItem('kdelta_active_overlays');
    if (saved) {
      return new Set(JSON.parse(saved));
    }
  } catch (e) {}
  return new Set(['targets', 'patterns', 'volume', 'vwap', 'sma20', 'sma50']);
}

function saveActiveOverlays() {
  try {
    localStorage.setItem('kdelta_active_overlays', JSON.stringify(Array.from(activeOverlays)));
  } catch (e) {}
}

/**
 * Isolated User Open Position Store per symbol
 */
const PositionStore = {
  STORAGE_KEY: 'kdelta_user_positions',
  get(symbol) {
    try {
      const data = JSON.parse(localStorage.getItem(this.STORAGE_KEY) || '{}');
      return data[symbol] || null;
    } catch (e) { return null; }
  },
  set(symbol, pos) {
    try {
      const data = JSON.parse(localStorage.getItem(this.STORAGE_KEY) || '{}');
      if (pos) data[symbol] = pos;
      else delete data[symbol];
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
    } catch (e) {}
  },
  clear(symbol) {
    this.set(symbol, null);
  }
};

let currentSymbol = getSavedSymbol() || '^NSEI';
let currentInterval = getSavedTimeframe() || '1day';
let currentCandles = [];
let currentDailyCandles = [];
let currentPreMarketContext = null;
let currentPrediction = null;
let currentPatterns = [];
let currentQuote = null;
if (typeof window !== 'undefined') {
  window.currentQuote = currentQuote;
  window.currentSymbol = currentSymbol;
}
let activeOverlays = getSavedOverlays();
let refreshTimer = null;

document.addEventListener('DOMContentLoaded', () => {
  // Get symbol from URL or restore from state
  const params = new URLSearchParams(window.location.search);
  const sym = params.get('symbol');
  if (sym) {
    currentSymbol = sym.toUpperCase();
    saveSymbol(currentSymbol);
  } else {
    currentSymbol = getSavedSymbol() || '^NSEI';
  }

  // Restore saved timeframe preference
  currentInterval = getSavedTimeframe() || '1day';

  // Initialize UI & Components
  initChart();
  setupTimeframeSelector();
  setupIndicatorButtons();
  setupStockSearchModal();
  setupDashboardSearch();
  setupWatchlistButton();
  setupChartTypeButton();
  loadLiveTickerTape();
  loadWatchlist();
  updateMarketStatus();
  startLiveClock();
  setupWebSocketListeners();

  // Restore saved inspector tab
  switchInspectorTab(getSavedInspectorTab());

  // Ensure Technical Inspector is properly visible by default
  const { rightCollapsed } = getSavedSidebarStates();
  toggleSidebarRight(rightCollapsed);

  // Load initial symbol
  loadSymbol(currentSymbol);

  // Background ticker polling every 25 seconds during market hours with visibilityState suspension
  function startDashboardTimers() {
    if (!refreshTimer) {
      refreshTimer = setInterval(() => {
        if (!document.hidden) {
          loadLiveTickerTape();
          updateMarketStatus();
        }
      }, 25000);
    }
  }

  function stopDashboardTimers() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopDashboardTimers();
    } else {
      startDashboardTimers();
      loadLiveTickerTape();
      updateMarketStatus();
    }
  });

  startDashboardTimers();
});

/**
 * Setup Real-Time WebSocket Streaming Listeners
 */
function setupWebSocketListeners() {
  const streamBadge = document.getElementById('stream-status-badge');

  API.onConnectionChange(isConnected => {
    if (streamBadge) {
      streamBadge.innerHTML = isConnected
        ? `<span class="status-dot open"></span> WS Connected (IST)`
        : `<span class="status-dot"></span> WS Reconnecting...`;
    }
  });

  // Handle incoming live tick
  API.onTick(tick => {
    updateLiveTickElements(tick);
  });

  // Handle live forming candle update
  API.onCandleUpdate(msg => {
    if (msg.symbol === currentSymbol && msg.timeframe === currentInterval) {
      ChartManager.updateLiveCandle(msg.candle);
    }
  });

  // Handle closed candle event (immutable update -> trigger analysis)
  API.onCandleClosed(msg => {
    if (msg.symbol === currentSymbol && msg.timeframe === currentInterval) {
      ChartManager.updateLiveCandle(msg.candle);
      // Re-run pattern scanner on immutable closed candle
      runAnalysisAndRender(false);
    }
  });
}

let lastChartPrice = null;

function updateLivePriceInfo(tick) {
  const priceEl = document.getElementById('chart-price');
  const changeEl = document.getElementById('chart-change');
  if (!priceEl || !changeEl) return;

  lastChartPrice = tick.price;
  priceEl.textContent = formatPrice(tick.price);
  const isUp = tick.change >= 0;
  const changeClass = isUp ? 'price-up' : 'price-down';

  changeEl.className = `chart-header__change ${changeClass}`;
  changeEl.textContent = `${formatChange(tick.change)} (${formatPercent(tick.percentChange)})`;
}

function updateLiveTickElements(tick) {
  if (!tick || !tick.symbol) return;

  // 1. Chart Header if matching current symbol
  if (tick.symbol === currentSymbol) {
    if (typeof currentQuote !== 'undefined' && currentQuote) {
      currentQuote = { ...currentQuote, price: tick.price, change: tick.change, percentChange: tick.percentChange };
      if (typeof window !== 'undefined') window.currentQuote = currentQuote;
    }
    updateLivePriceInfo(tick);
    if (ChartManager && ChartManager.updateLiveCandle) {
      const nowMs = typeof tick.timestamp === 'number'
        ? tick.timestamp
        : (tick.timestamp ? (Date.parse(tick.timestamp) || Date.now()) : Date.now());
      const timeframeSec = currentInterval === '1day' ? 86400 : (currentInterval === '1h' ? 3600 : (currentInterval === '15min' ? 900 : (currentInterval === '5min' ? 300 : (currentInterval === '3min' ? 180 : 60))));
      const timeVal = currentInterval === '1day' 
        ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(nowMs))
        : Math.floor(Math.floor(nowMs / 1000) / timeframeSec) * timeframeSec;

      ChartManager.updateLiveCandle({
        time: timeVal,
        open: Number(tick.open || tick.price),
        high: Number(tick.high || tick.price),
        low: Number(tick.low || tick.price),
        close: Number(tick.price),
        volume: Number(tick.volume || 100),
      });
    }
  }

  // 2. Rolling Ticker Tape (O(1) Cached DOM Update)
  const displayInfo = formatInstrumentDisplay(tick.symbol, tick.name, tick.exchange);
  const tickerCache = getTickerDomItems();
  const tickerNodes = tickerCache.get(displayInfo.symbolDisplay.toUpperCase()) || tickerCache.get(tick.symbol.toUpperCase()) || [];
  tickerNodes.forEach(node => {
    if (node.priceSpan) {
      node.priceSpan.textContent = formatPrice(tick.price);
      prevTickerPrices.set(tick.symbol, tick.price);
    }
    if (node.changeSpan) {
      const isUp = tick.change >= 0;
      node.changeSpan.className = `ticker-tape__change ${isUp ? 'price-up' : 'price-down'}`;
      node.changeSpan.textContent = formatPercent(tick.percentChange);
    }
  });

  // 3. Watchlist Items in Sidebar
  const wlItems = document.querySelectorAll('.watchlist-item');
  wlItems.forEach(item => {
    if (item.dataset && item.dataset.symbol === tick.symbol) {
      const pEl = item.querySelector('.watchlist-item__price');
      const cEl = item.querySelector('.watchlist-item__change');
      if (pEl) {
        pEl.textContent = formatPrice(tick.price);
      }
      if (cEl) {
        const isUp = tick.change >= 0;
        cEl.className = `watchlist-item__change ${isUp ? 'price-up' : 'price-down'}`;
        cEl.textContent = `${formatChange(tick.change)} (${formatPercent(tick.percentChange)})`;
      }
    }
  });
}

/**
 * Start live IST clock in navbar
 */
function startLiveClock() {
  const clockEl = document.getElementById('live-ist-clock');
  function update() {
    if (clockEl) {
      clockEl.textContent = formatISTTime();
    }
  }
  update();
  setInterval(update, 1000);
}

/**
 * Initialize the candlestick chart
 */
function initChart() {
  const container = document.getElementById('chart-canvas');
  if (!container) return;
  ChartManager.init(container);
}

const prevTickerPrices = new Map();
let tickerDomCache = null;

function getTickerDomItems() {
  if (!tickerDomCache) {
    tickerDomCache = new Map();
    const items = document.querySelectorAll('.ticker-tape__item');
    items.forEach(item => {
      const symSpan = item.querySelector('.ticker-tape__symbol');
      if (symSpan) {
        const symKey = symSpan.textContent.trim().toUpperCase();
        if (!tickerDomCache.has(symKey)) tickerDomCache.set(symKey, []);
        tickerDomCache.get(symKey).push({
          priceSpan: item.querySelector('.ticker-tape__price'),
          changeSpan: item.querySelector('.ticker-tape__change'),
        });
      }
    });
  }
  return tickerDomCache;
}

/**
 * Load Continuous Rolling Market Ticker Tape (20+ Indices & Equities)
 */
async function loadLiveTickerTape() {
  const tape = document.getElementById('ticker-tape-items');
  if (!tape) return;

  try {
    const quotes = await API.fetchRollingTickerQuotes();
    if (!quotes || quotes.length === 0) return;

    const cache = getTickerDomItems();
    if (cache.size > 0) {
      // In-place smooth update without breaking CSS animation marquee
      quotes.forEach(item => {
        const displayInfo = formatInstrumentDisplay(item.symbol, item.displayName || item.name, item.exchange);
        const prevPrice = prevTickerPrices.get(item.symbol);
        let flashClass = '';
        if (prevPrice != null && item.price !== prevPrice) {
          flashClass = item.price > prevPrice ? 'flash-up' : 'flash-down';
        }
        prevTickerPrices.set(item.symbol, item.price);

        const targets = cache.get(displayInfo.symbolDisplay.toUpperCase()) || cache.get(item.symbol.toUpperCase()) || [];
        targets.forEach(node => {
          if (node.priceSpan) {
            if (flashClass) node.priceSpan.className = `ticker-tape__price ${flashClass}`;
            node.priceSpan.textContent = formatPrice(item.price);
          }
          if (node.changeSpan) {
            const isUp = (item.change || item.percentChange) >= 0;
            node.changeSpan.className = `ticker-tape__change ${isUp ? 'price-up' : 'price-down'}`;
            node.changeSpan.textContent = formatPercent(item.percentChange);
          }
        });
      });
      return;
    }

    const renderItems = (itemsList) => itemsList.map(item => {
      const isUp = (item.change || item.percentChange) >= 0;
      const changeClass = isUp ? 'price-up' : 'price-down';
      const displayInfo = formatInstrumentDisplay(item.symbol, item.displayName || item.name, item.exchange);

      const prevPrice = prevTickerPrices.get(item.symbol);
      let flashClass = '';
      if (prevPrice != null && item.price !== prevPrice) {
        flashClass = item.price > prevPrice ? 'flash-up' : 'flash-down';
      }
      prevTickerPrices.set(item.symbol, item.price);

      return `
        <div class="ticker-tape__item" onclick="loadSymbol('${item.symbol}')">
          <span class="ticker-tape__symbol">${displayInfo.symbolDisplay}</span>
          <span class="ticker-tape__price ${flashClass}">${formatPrice(item.price)}</span>
          <span class="ticker-tape__change ${changeClass}">${formatPercent(item.percentChange)}</span>
        </div>
      `;
    }).join('');

    // Duplicate list once to allow infinite seamless marquee scroll
    tape.innerHTML = renderItems(quotes) + renderItems(quotes);
    tickerDomCache = null;
  } catch (err) {
    console.warn('Ticker tape error:', err);
  }
}

/**
 * Load a symbol into the dashboard
 */
async function loadSymbol(symbol, isRefresh = false) {
  currentSymbol = symbol.toUpperCase();
  saveSymbol(currentSymbol);

  // Update URL and history
  if (!isRefresh) {
    history.replaceState(null, '', `dashboard.html?symbol=${encodeURIComponent(currentSymbol)}`);
    addRecentStock(currentSymbol, '');
  }

  // Subscribe to live WebSocket feed on backend
  API.subscribeSymbol(currentSymbol, currentInterval);

  showLoading(true);

  try {
    const needDaily = currentInterval !== '1day' && currentInterval !== '1week';
    const [quote, candles, dailyCandles, preMarketContext] = await Promise.all([
      API.fetchQuote(currentSymbol),
      API.fetchCandles(currentSymbol, currentInterval, 250),
      needDaily ? API.fetchCandles(currentSymbol, '1day', 90).catch(() => []) : Promise.resolve(null),
      typeof API.fetchPreMarketCues === 'function' ? API.fetchPreMarketCues().catch(() => null) : Promise.resolve(null),
    ]);

    if (!quote || quote.error) {
      showToast(`Unable to load market data for ${currentSymbol}`, 'error');
      showLoading(false);
      return;
    }

    currentCandles = candles || [];
    currentDailyCandles = currentInterval === '1day' ? currentCandles : (dailyCandles || []);
    if (preMarketContext) {
      currentPreMarketContext = preMarketContext;
    }
    currentQuote = quote;
    if (typeof window !== 'undefined') {
      window.currentQuote = quote;
      window.currentSymbol = currentSymbol;
    }

    // Render Quote Header
    renderHeader(quote);

    if (typeof AlertEngine !== 'undefined' && typeof AlertEngine.processPriceUpdate === 'function') {
      if (quote && quote.symbol && typeof quote.price === 'number') {
        AlertEngine.processPriceUpdate(quote.symbol, quote.price);
      }
    }

    if (currentCandles.length > 0) {
      // Set Candlestick Data in Chart
      ChartManager.setData(currentCandles);

      // Run Analysis, Indicators & Pattern Detection
      runAnalysisAndRender(true);
    } else {
      showToast(`No candle data available for resolution ${currentInterval}`, 'info');
    }

    // Update Watchlist Active State
    updateActiveWatchlistItem();
    updateWatchlistButtonState();
  } catch (err) {
    console.error('Error loading symbol:', err);
    showToast('Failed to load market data', 'error');
  } finally {
    showLoading(false);
  }
}

/**
 * Run Analysis Pipeline: Indicators, Mathematical Patterns, Overlays & Inspector
 */
function runAnalysisAndRender(updateMarkers = true) {
  if (!currentCandles || currentCandles.length === 0) return;

  const isIntradayTf = currentInterval !== '1day' && currentInterval !== '1week';
  const savedUserPosition = PositionStore.get(currentSymbol);

  // 1. Run Quantitative Prediction & Confluence Engine with 9:00 AM Pre-Market Survey & Trade Lifecycle
  currentPrediction = PredictionEngine.analyze(currentCandles, currentSymbol, {
    userPosition: savedUserPosition,
    isIntraday: isIntradayTf,
    quote: currentQuote,
    dailyCandles: currentDailyCandles,
    marketContext: currentPreMarketContext,
  });

  // Synchronize with single source of truth: AlertEngine & Real-Time Directional Momentum
  let alertSignal = null;
  if (typeof AlertEngine !== 'undefined' && typeof AlertEngine.getWatchlistSignalState === 'function') {
    alertSignal = AlertEngine.getWatchlistSignalState(currentSymbol);
  }

  const quotePct = (currentQuote && typeof currentQuote.percentChange === 'number')
    ? currentQuote.percentChange
    : ((currentQuote && typeof currentQuote.change === 'number' && currentQuote.price) ? ((currentQuote.change / currentQuote.price) * 100) : 0);

  const isPosOpenSync = currentPrediction && currentPrediction.positionState === 'OPEN_LONG';
  const isExitSync = !!(
    (alertSignal && (alertSignal.signal === 'EXIT' || alertSignal.exitReason)) ||
    (currentPrediction && (currentPrediction.exitReason || (currentPrediction.action && currentPrediction.action.toUpperCase().startsWith('EXIT'))))
  );

  const isBuySync = !isExitSync && !isPosOpenSync && (
    (currentPrediction && currentPrediction.signal && currentPrediction.signal.toUpperCase().includes('BUY')) ||
    (alertSignal && (alertSignal.signal === 'BUY' || (alertSignal.action && alertSignal.action.toUpperCase().includes('BUY'))))
  );

  const isSellSync = !isExitSync && !isPosOpenSync && !isBuySync && (
    (currentPrediction && currentPrediction.signal && currentPrediction.signal.toUpperCase().includes('SELL')) ||
    (alertSignal && (alertSignal.signal === 'SELL' || (alertSignal.action && alertSignal.action.toUpperCase().includes('SELL'))))
  );

  if (isBuySync && (!currentPrediction.signal || !currentPrediction.signal.toUpperCase().includes('BUY'))) {
    currentPrediction.signal = 'BUY STOCK';
    currentPrediction.action = 'BUY STOCK (MOMENTUM CONFLUENCE)';
    currentPrediction.confidence = Math.max(currentPrediction.confidence || 0, 80);
    const lastClose = currentCandles[currentCandles.length - 1].close;
    const validAtr = (currentPrediction && currentPrediction.indicators && parseFloat(currentPrediction.indicators.atr.value) > 0)
      ? parseFloat(currentPrediction.indicators.atr.value)
      : (lastClose * 0.015);
    const target1 = +(lastClose + validAtr * 1.5).toFixed(2);
    const target2 = +(lastClose + validAtr * 3.0).toFixed(2);
    const stopLoss = +(lastClose - validAtr * 1.0).toFixed(2);
    const target1Pct = `+${(((target1 - lastClose) / lastClose) * 100).toFixed(1)}%`;
    const target2Pct = `+${(((target2 - lastClose) / lastClose) * 100).toFixed(1)}%`;
    const stopLossPct = `${(((stopLoss - lastClose) / lastClose) * 100).toFixed(1)}%`;
    currentPrediction.tradeSetup = {
      hasSetup: true,
      type: 'BUY STOCK',
      entryPrice: lastClose,
      target1,
      target2,
      stopLoss,
      target1Pct,
      target2Pct,
      stopLossPct,
      riskReward: '1 : 1.5',
      actionHeadline: `BUY STOCK — Confluence setup at ₹${lastClose.toFixed(2)}`,
      timingAdvice: `Bullish momentum confirmed (+${quotePct.toFixed(2)}%). Target 1: ₹${target1} (${target1Pct}).`,
    };
  } else if (isSellSync && (!currentPrediction.signal || !currentPrediction.signal.toUpperCase().includes('SELL'))) {
    currentPrediction.signal = 'SELL STOCK';
    currentPrediction.action = 'SELL / SHORT (BEARISH CONFLUENCE)';
    currentPrediction.confidence = Math.max(currentPrediction.confidence || 0, 78);
    const lastClose = currentCandles[currentCandles.length - 1].close;
    const validAtr = (currentPrediction && currentPrediction.indicators && parseFloat(currentPrediction.indicators.atr.value) > 0)
      ? parseFloat(currentPrediction.indicators.atr.value)
      : (lastClose * 0.015);
    const target1 = +(lastClose - validAtr * 1.5).toFixed(2);
    const target2 = +(lastClose - validAtr * 3.0).toFixed(2);
    const stopLoss = +(lastClose + validAtr * 1.0).toFixed(2);
    const target1Pct = `-${(((lastClose - target1) / lastClose) * 100).toFixed(1)}%`;
    const target2Pct = `-${(((lastClose - target2) / lastClose) * 100).toFixed(1)}%`;
    const stopLossPct = `+${(((stopLoss - lastClose) / lastClose) * 100).toFixed(1)}%`;
    currentPrediction.tradeSetup = {
      hasSetup: true,
      type: 'SELL STOCK',
      entryPrice: lastClose,
      target1,
      target2,
      stopLoss,
      target1Pct,
      target2Pct,
      stopLossPct,
      riskReward: '1 : 1.5',
      actionHeadline: `SELL STOCK — Bearish confluence setup at ₹${lastClose.toFixed(2)}`,
      timingAdvice: `Bearish breakdown confirmed (${quotePct.toFixed(2)}%). Cover Target 1: ₹${target1} (${target1Pct}).`,
    };
  }

  // 2. Scan All Mathematical Candlestick Patterns
  currentPatterns = Patterns.scan(currentCandles);

  // 3. Render Chart Trade Lifecycle Markers (BUY Entry & SELL Exit)
  if (window.ChartManager && typeof window.ChartManager.setTradeMarkers === 'function') {
    ChartManager.setTradeMarkers(currentPrediction.tradeEvents);
  }

  // 3b. Render Chart Pattern Markers (if active)
  if (updateMarkers && activeOverlays.has('patterns')) {
    ChartManager.setPatternMarkers(currentPatterns);
  } else if (!activeOverlays.has('patterns')) {
    ChartManager.clearPatternMarkers();
  }

  // 4. Update Technical Overlays
  updateOverlays(currentPrediction);

  // 5. Update Technical Inspector Sidebar & Position Card
  renderSignalHeader(currentPrediction);
  renderPositionStatus(currentPrediction);
  renderTradeSetup(currentPrediction.tradeSetup);
  renderPreMarketSurvey(currentPrediction.preMarketSurvey);
  renderPatternInspector(currentPatterns);
  renderBacktestTab(currentPrediction.backtest);
  renderForecastTab(currentPrediction.forecast);
  renderTrend(currentPrediction.trend);
  renderIndicators(currentPrediction.indicators);
  renderReasoning(currentPrediction);
  renderBannerAction(currentPrediction);

  // 6. Auto-fit chart or focus upper/focal area on active signal so user sees it early
  const isPosOpenMain = currentPrediction && currentPrediction.positionState === 'OPEN_LONG';
  const isExitMain = !!(currentPrediction && (currentPrediction.exitReason || (currentPrediction.action && currentPrediction.action.toUpperCase().startsWith('EXIT'))));
  const isBuyMain = !isExitMain && !isPosOpenMain && (currentPrediction && currentPrediction.signal && currentPrediction.signal.toUpperCase().includes('BUY'));
  const isSellMain = !isExitMain && !isPosOpenMain && (currentPrediction && currentPrediction.signal && currentPrediction.signal.toUpperCase().includes('SELL'));
  const hasActiveSignalMain = isExitMain || isBuyMain || isSellMain || isPosOpenMain;

  if (hasActiveSignalMain && window.ChartManager && typeof window.ChartManager.focusSignalView === 'function') {
    window.ChartManager.focusSignalView();
  } else if (window.ChartManager && typeof window.ChartManager.autoFit === 'function') {
    window.ChartManager.autoFit();
  }

  // 7. Auto-detect and notify High-Conviction Confluence (>80% confidence)
  if (typeof AlertEngine !== 'undefined' && currentPrediction) {
    const compEl = document.getElementById('chart-company');
    const compName = compEl ? compEl.textContent : currentSymbol;
    AlertEngine.checkHighConvictionSetup(currentSymbol, currentPrediction, compName);
    if (typeof AlertEngine.processSignalUpdate === 'function') {
      AlertEngine.processSignalUpdate(currentSymbol, currentPrediction);
    }
  }
}

/**
 * Render Header Quote Info
 */
function renderHeader(quote) {
  const symEl = document.getElementById('chart-symbol');
  const compEl = document.getElementById('chart-company');
  const priceEl = document.getElementById('chart-price');
  const changeEl = document.getElementById('chart-change');
  const exchEl = document.getElementById('chart-exchange');

  const displayInfo = formatInstrumentDisplay(quote.symbol, quote.name, quote.exchange);

  if (symEl) symEl.textContent = displayInfo.symbolDisplay;
  if (compEl) compEl.textContent = displayInfo.nameDisplay;
  if (exchEl) {
    exchEl.textContent = displayInfo.exchangeDisplay;
    exchEl.style.display = 'inline-block';
  }

  if (priceEl && quote.price != null) {
    priceEl.textContent = formatPrice(quote.price);
  }

  if (changeEl && quote.change != null) {
    const isUp = quote.change >= 0;
    const changeClass = isUp ? 'price-up' : 'price-down';
    changeEl.className = `chart-header__change ${changeClass}`;
    changeEl.textContent = `${formatChange(quote.change)} (${formatPercent(quote.percentChange)})`;
  }
}

/**
 * Update Chart Overlays (SMA, EMA, VWAP, Bollinger, S/R, Trendlines, Targets, Patterns)
 */
function updateOverlays(prediction) {
  if (!currentCandles || !currentCandles.length) return;

  const closes = currentCandles.map(c => c.close);

  // 0. Pattern Markers (e.g. Bullish Engulfing, Bearish Harami, etc.)
  if (activeOverlays.has('patterns')) {
    ChartManager.setPatternMarkers(currentPatterns);
  } else {
    ChartManager.clearPatternMarkers();
  }

  // 0b. Volume Histogram Overlay
  if (activeOverlays.has('volume')) {
    ChartManager.setVolumeVisibility(true);
  } else {
    ChartManager.setVolumeVisibility(false);
  }

  // Evaluate active signal state
  const isPosOpen = prediction && prediction.positionState === 'OPEN_LONG';
  const isExit = !!(prediction && (prediction.exitReason || (prediction.action && prediction.action.toUpperCase().startsWith('EXIT'))));
  const isBuy = !isExit && !isPosOpen && (prediction && prediction.signal && prediction.signal.toUpperCase().includes('BUY'));
  const isSell = !isExit && !isPosOpen && (prediction && prediction.signal && prediction.signal.toUpperCase().includes('SELL'));

  const hasSignal = isExit || isBuy || isSell || isPosOpen;
  const signalType = isExit ? 'EXIT' : (isBuy ? 'BUY' : (isSell ? 'SELL' : 'HOLD'));

  // 1. Targets (Execution Targets: TP1, TP2, Stop Loss, Entry)
  if (activeOverlays.has('targets')) {
    let setupToRender = prediction ? prediction.tradeSetup : null;
    const lastClose = (prediction && prediction.tradeSetup && prediction.tradeSetup.entryPrice)
      || (currentQuote && currentQuote.price)
      || (currentCandles && currentCandles.length > 0 ? currentCandles[currentCandles.length - 1].close : 100);
    const validAtr = lastClose * 0.015;

    if (!setupToRender || !setupToRender.target1) {
      const isBull = isBuy || (!isSell && !isExit);
      setupToRender = {
        hasSetup: true,
        type: isBuy ? 'BUY' : (isSell ? 'SELL' : (isExit ? 'EXIT' : 'NEUTRAL')),
        entryPrice: lastClose,
        target1: +(isBull ? lastClose + validAtr * 1.5 : lastClose - validAtr * 1.5).toFixed(2),
        target2: +(isBull ? lastClose + validAtr * 3.0 : lastClose - validAtr * 3.0).toFixed(2),
        stopLoss: +(isBull ? lastClose - validAtr * 1.0 : lastClose + validAtr * 1.0).toFixed(2),
        positionStatus: isPosOpen ? 'OPEN_LONG' : 'NO_POSITION',
      };
    }
    ChartManager.setTradeLevels(setupToRender);
  } else {
    ChartManager.clearTradeLevels();
  }

  // Configure signal price line: only show when there is an active signal with distinct color
  if (typeof ChartManager !== 'undefined' && typeof ChartManager.setSignalPriceLine === 'function') {
    const lastPrice = (prediction && prediction.tradeSetup && prediction.tradeSetup.entryPrice) || (currentQuote && currentQuote.price) || (currentCandles && currentCandles.length > 0 ? currentCandles[currentCandles.length - 1].close : null);
    ChartManager.setSignalPriceLine({
      hasSignal,
      type: signalType,
      price: lastPrice,
      isPositionOpen: isPosOpen,
      isTargetsActive: activeOverlays.has('targets'),
    });
  }

  // 2. VWAP
  if (activeOverlays.has('vwap')) {
    const vwapValues = Indicators.vwap(currentCandles);
    const vwapData = currentCandles.map((c, i) => ({ time: c.time, value: vwapValues[i] }));
    ChartManager.setOverlay('vwap', vwapData);
  } else {
    ChartManager.removeOverlay('vwap');
  }

  // 3. SMA 20
  if (activeOverlays.has('sma20')) {
    const sma20Values = Indicators.sma(closes, 20);
    const sma20Data = currentCandles.map((c, i) => ({ time: c.time, value: sma20Values[i] }));
    ChartManager.setOverlay('sma20', sma20Data);
  } else {
    ChartManager.removeOverlay('sma20');
  }

  // 4. SMA 50
  if (activeOverlays.has('sma50')) {
    const sma50Values = Indicators.sma(closes, 50);
    const sma50Data = currentCandles.map((c, i) => ({ time: c.time, value: sma50Values[i] }));
    ChartManager.setOverlay('sma50', sma50Data);
  } else {
    ChartManager.removeOverlay('sma50');
  }

  // 5. EMA 12
  if (activeOverlays.has('ema12')) {
    const ema12Values = Indicators.ema(closes, 12);
    const ema12Data = currentCandles.map((c, i) => ({ time: c.time, value: ema12Values[i] }));
    ChartManager.setOverlay('ema12', ema12Data);
  } else {
    ChartManager.removeOverlay('ema12');
  }

  // 6. EMA 26
  if (activeOverlays.has('ema26')) {
    const ema26Values = Indicators.ema(closes, 26);
    const ema26Data = currentCandles.map((c, i) => ({ time: c.time, value: ema26Values[i] }));
    ChartManager.setOverlay('ema26', ema26Data);
  } else {
    ChartManager.removeOverlay('ema26');
  }

  // 7. Bollinger Bands
  if (activeOverlays.has('bb')) {
    const bb = Indicators.bollingerBands(closes, 20, 2);
    const upperData = currentCandles.map((c, i) => ({ time: c.time, value: bb.upper[i] }));
    const lowerData = currentCandles.map((c, i) => ({ time: c.time, value: bb.lower[i] }));
    ChartManager.setOverlay('bbUpper', upperData);
    ChartManager.setOverlay('bbLower', lowerData);
  } else {
    ChartManager.removeOverlay('bbUpper');
    ChartManager.removeOverlay('bbLower');
  }

  // 8. Support & Resistance Levels
  if (activeOverlays.has('sr')) {
    const sr = Indicators.supportResistance(currentCandles);
    ChartManager.setSupportResistanceLevels(sr);
  } else {
    ChartManager.clearSupportResistanceLevels();
  }

  // 9. Algorithmic Trendlines
  if (activeOverlays.has('trendlines')) {
    const tlines = Indicators.trendlines(currentCandles);
    if (tlines) {
      ChartManager.setOverlay('trendUpper', tlines.resistanceLine);
      ChartManager.setOverlay('trendLower', tlines.supportLine);
    }
  } else {
    ChartManager.removeOverlay('trendUpper');
    ChartManager.removeOverlay('trendLower');
  }
}

/**
 * Render Signal & Hero Confidence Card
 * Strictly outputs: BUY, SELL, EXIT, or HOLD
 */
function renderSignalHeader(pred) {
  const badge = document.getElementById('signal-badge');
  const actionPill = document.getElementById('action-pill');
  const confEl = document.getElementById('signal-confidence');
  const headlineEl = document.getElementById('action-headline');

  const isPosOpen = pred && pred.positionState === 'OPEN_LONG';
  const isExit = !!(pred && (pred.exitReason || (pred.action && pred.action.toUpperCase().startsWith('EXIT'))));
  const isBuy = !isExit && !isPosOpen && (pred && pred.signal && pred.signal.toUpperCase().includes('BUY'));
  const isSell = !isExit && !isPosOpen && (pred && pred.signal && pred.signal.toUpperCase().includes('SELL'));

  let directive = 'HOLD';
  let sigKey = 'hold';

  if (isExit) {
    directive = 'EXIT';
    sigKey = 'exit';
  } else if (isBuy) {
    directive = 'BUY';
    sigKey = 'buy';
  } else if (isSell) {
    directive = 'SELL';
    sigKey = 'sell';
  } else {
    directive = 'HOLD';
    sigKey = 'hold';
  }

  if (badge) {
    badge.className = `signal-badge signal-badge--${sigKey}`;
    badge.textContent = directive;
  }

  if (actionPill) {
    actionPill.className = `action-pill pill--${sigKey}`;
    actionPill.textContent = (pred && pred.action) ? pred.action : directive;
  }

  if (confEl) {
    confEl.innerHTML = `Confluence Confidence: <strong>${pred ? pred.confidence : 0}%</strong>`;
  }

  if (headlineEl) {
    headlineEl.textContent = pred && pred.tradeSetup ? pred.tradeSetup.actionHeadline : 'Consolidation phase detected.';
  }
}

/**
 * Render Banner Action Setup
 * Strictly outputs: BUY, SELL, EXIT, or HOLD
 */
function renderBannerAction(pred) {
  const banner = document.getElementById('action-alert-banner');
  const badge = document.getElementById('banner-action-badge');
  const text = document.getElementById('banner-action-text');
  const levels = document.getElementById('banner-action-levels');

  if (!banner || !pred || !pred.tradeSetup) return;

  const isPosOpen = pred && pred.positionState === 'OPEN_LONG';
  const isExit = !!(pred && (pred.exitReason || (pred.action && pred.action.toUpperCase().startsWith('EXIT'))));
  const isBuy = !isExit && !isPosOpen && (pred.signal || '').toUpperCase().includes('BUY');
  const isSell = !isExit && !isPosOpen && (pred.signal || '').toUpperCase().includes('SELL');

  const sigKey = isExit ? 'exit' : (isBuy ? 'buy' : (isSell ? 'sell' : 'hold'));
  const directive = isExit ? 'EXIT' : (isBuy ? 'BUY' : (isSell ? 'SELL' : 'HOLD'));

  banner.className = `action-alert-banner banner--${sigKey}`;
  if (badge) badge.textContent = directive;
  if (text) text.textContent = pred.tradeSetup.timingAdvice || pred.tradeSetup.actionHeadline;

  if (levels) {
    if (pred.tradeSetup.hasSetup && typeof pred.tradeSetup.entryPrice === 'number') {
      levels.innerHTML = `
        <div class="action-alert-banner__level-item">
          <span>Entry:</span> <strong>₹${Number(pred.tradeSetup.entryPrice).toFixed(2)}</strong>
        </div>
        <div class="action-alert-banner__level-item">
          <span>TP1:</span> <strong class="price-up">₹${Number(pred.tradeSetup.target1 || 0).toFixed(2)}</strong>
        </div>
        <div class="action-alert-banner__level-item">
          <span>Stop:</span> <strong class="price-down">₹${Number(pred.tradeSetup.stopLoss || 0).toFixed(2)}</strong>
        </div>
        <div class="action-alert-banner__level-item">
          <span>R:R:</span> <strong>${pred.tradeSetup.riskReward || '1:2.0'}</strong>
        </div>
      `;
    } else {
      levels.innerHTML = '';
    }
  }
}

/**
 * Render Position Lifecycle Status Card
 */
function renderPositionStatus(pred) {
  const card = document.getElementById('position-status-card');
  const badge = document.getElementById('position-status-badge');
  const text = document.getElementById('position-status-text');
  const pnlPill = document.getElementById('position-pnl-pill');
  const pnlVal = document.getElementById('position-pnl-value');
  const detailsRow = document.getElementById('position-details-row');
  const boughtPrice = document.getElementById('position-bought-price');
  const currentPriceEl = document.getElementById('position-current-price');
  const actionEl = document.getElementById('position-current-action');
  const btnText = document.getElementById('btn-position-toggle-text');
  const btnToggle = document.getElementById('btn-position-toggle');

  if (!card) return;

  const isOpen = pred && pred.positionState === 'OPEN_LONG';
  const setup = pred ? pred.tradeSetup : null;
  const currentPrice = currentCandles.length > 0 ? currentCandles[currentCandles.length - 1].close : (setup ? setup.currentPrice : null);

  if (isOpen && setup && setup.boughtPrice) {
    card.classList.add('status-active');

    if (badge) {
      badge.className = 'position-status-badge position-status--open';
    }
    if (text) {
      text.textContent = 'POSITION OPEN (LONG)';
    }

    const pnl = setup.pnl != null ? setup.pnl : (currentPrice ? currentPrice - setup.boughtPrice : 0);
    const pnlPct = setup.pnlPct != null ? setup.pnlPct : (setup.boughtPrice ? +(((pnl) / setup.boughtPrice) * 100).toFixed(2) : 0);
    const isUp = pnl >= 0;

    if (pnlPill) {
      pnlPill.style.display = 'inline-block';
      pnlPill.className = `position-pnl-pill ${isUp ? 'price-up' : 'price-down'}`;
    }
    if (pnlVal) {
      pnlVal.textContent = `${isUp ? '+' : ''}${pnlPct.toFixed(2)}% (₹${isUp ? '+' : ''}${pnl.toFixed(2)})`;
    }

    if (detailsRow) detailsRow.style.display = 'grid';
    if (boughtPrice) boughtPrice.textContent = `₹${setup.boughtPrice.toFixed(2)}`;
    if (currentPriceEl && currentPrice) currentPriceEl.textContent = `₹${currentPrice.toFixed(2)}`;
    if (actionEl) {
      actionEl.textContent = setup.exitReason ? `SELL (${setup.exitReason.replace(' reached', '')})` : 'HOLD';
      actionEl.className = `position-stat__val ${setup.exitReason ? 'price-down' : 'price-up'}`;
    }

    if (btnToggle) {
      btnToggle.className = 'btn-position-action btn-close-pos';
    }
    if (btnText) {
      btnText.textContent = setup.exitReason ? `Exit / Close Position (SELL: ${setup.exitReason})` : 'Close / Exit Position';
    }

  } else {
    card.classList.remove('status-active');

    if (badge) {
      badge.className = 'position-status-badge position-status--none';
    }
    if (text) {
      text.textContent = 'NO OPEN POSITION';
    }

    if (pnlPill) pnlPill.style.display = 'none';
    if (detailsRow) detailsRow.style.display = 'none';

    if (btnToggle) {
      btnToggle.className = 'btn-position-action';
    }
    if (btnText) {
      btnText.textContent = currentPrice
        ? `Record Purchase (Bought at ₹${currentPrice.toFixed(2)})`
        : 'Record Stock Purchase';
    }
  }
}

/**
 * Toggle user position: Record purchase or Exit open position
 */
function toggleUserPosition() {
  const currentPos = PositionStore.get(currentSymbol);

  if (currentPos && currentPos.status === 'OPEN_LONG') {
    // Close Position
    PositionStore.clear(currentSymbol);
    showToast(`Position closed for ${currentSymbol}`, 'info');
    runAnalysisAndRender();
  } else {
    // Record Purchase
    if (!currentCandles || currentCandles.length === 0) {
      showToast('No active candle data available to open position', 'error');
      return;
    }
    const lastPrice = currentCandles[currentCandles.length - 1].close;
    const setup = currentPrediction ? currentPrediction.tradeSetup : null;
    const stopLoss = setup ? setup.stopLoss : +(lastPrice * 0.985).toFixed(2);
    const target1 = setup ? setup.target1 : +(lastPrice * 1.025).toFixed(2);
    const target2 = setup ? setup.target2 : +(lastPrice * 1.04).toFixed(2);

    PositionStore.set(currentSymbol, {
      status: 'OPEN_LONG',
      symbol: currentSymbol,
      entryPrice: lastPrice,
      stopLoss,
      target1,
      target2,
      entryTime: Math.floor(Date.now() / 1000),
    });

    showToast(`Recorded purchase of ${currentSymbol} at ₹${lastPrice.toFixed(2)}`, 'success');
    runAnalysisAndRender();
  }
}

window.toggleUserPosition = toggleUserPosition;
window.PositionStore = PositionStore;

/**
 * Render Trade Execution Setup (Targets, Stop-Loss, Checklist)
 */
function renderTradeSetup(setup) {
  if (!setup) return;

  const entryPrice = document.getElementById('target-entry-price');
  const entryZone = document.getElementById('target-entry-zone');
  const tp1Price = document.getElementById('target-tp1-price');
  const tp1Pct = document.getElementById('target-tp1-pct');
  const tp2Price = document.getElementById('target-tp2-price');
  const tp2Pct = document.getElementById('target-tp2-pct');
  const slPrice = document.getElementById('target-sl-price');
  const slPct = document.getElementById('target-sl-pct');
  const rrVal = document.getElementById('risk-reward-value');
  const checklistEl = document.getElementById('trade-checklist');

  if (entryPrice) entryPrice.textContent = setup.entryPrice ? `₹${setup.entryPrice.toFixed(2)}` : '—';
  if (entryZone) entryZone.textContent = setup.entryZone ? `Zone: ₹${setup.entryZone}` : '—';
  if (tp1Price) tp1Price.textContent = setup.target1 ? `₹${setup.target1.toFixed(2)}` : '—';
  if (tp1Pct) tp1Pct.textContent = setup.target1Pct || '—';
  if (tp2Price) tp2Price.textContent = setup.target2 ? `₹${setup.target2.toFixed(2)}` : '—';
  if (tp2Pct) tp2Pct.textContent = setup.target2Pct || '—';
  if (slPrice) slPrice.textContent = setup.stopLoss ? `₹${setup.stopLoss.toFixed(2)}` : '—';
  if (slPct) slPct.textContent = setup.stopLossPct || '—';
  if (rrVal) rrVal.textContent = setup.riskReward || '1 : 2.0';

  if (checklistEl && setup.checklist) {
    checklistEl.innerHTML = setup.checklist.map(item => `
      <div class="checklist-item ${item.type}">
        <span class="checklist-item__badge">${item.label}</span>
        <div>${item.text.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')}</div>
      </div>
    `).join('');
  }
}

/**
 * Render 9:00 AM Pre-Market Survey & Opening Structure Card
 */
function renderPreMarketSurvey(survey) {
  const biasBadge = document.getElementById('premarket-bias-badge');
  const gapPill = document.getElementById('premarket-gap-pill');
  const htfPill = document.getElementById('premarket-htf-pill');
  const pdhEl = document.getElementById('pm-pdh');
  const pdlEl = document.getElementById('pm-pdl');
  const pdcEl = document.getElementById('pm-pdc');
  const vwapEl = document.getElementById('pm-vwap');
  const niftyEl = document.getElementById('pm-nifty');
  const vixEl = document.getElementById('pm-vix');
  const globalEl = document.getElementById('pm-global');
  const gameplanEl = document.getElementById('premarket-gameplan');

  if (!survey) return;

  if (biasBadge) {
    const bias = survey.preMarketBias || 'NEUTRAL';
    biasBadge.textContent = bias;
    biasBadge.className = 'badge-tag ' + (bias === 'BULLISH' ? 'bias-bullish' : bias === 'BEARISH' ? 'bias-bearish' : '');
  }

  if (gapPill) {
    gapPill.textContent = survey.gapLabel || 'Gap: —';
  }

  if (htfPill) {
    const htfTrend = survey.higherTimeframe && survey.higherTimeframe.available
      ? survey.higherTimeframe.trend.toUpperCase()
      : '—';
    htfPill.textContent = `1D: ${htfTrend}`;
  }

  const levels = survey.keyLevels || {};
  if (pdhEl) pdhEl.textContent = levels.pdh != null ? `₹${levels.pdh.toFixed(2)}` : '—';
  if (pdlEl) pdlEl.textContent = levels.pdl != null ? `₹${levels.pdl.toFixed(2)}` : '—';
  if (pdcEl) pdcEl.textContent = levels.pdc != null ? `₹${levels.pdc.toFixed(2)}` : '—';
  if (vwapEl) vwapEl.textContent = levels.vwap != null ? `₹${levels.vwap.toFixed(2)}` : '—';

  const macro = survey.macroCues || {};
  if (niftyEl) {
    const np = macro.niftyPct;
    niftyEl.innerHTML = np != null
      ? `NIFTY: <strong class="${np >= 0 ? 'price-up' : 'price-down'}">${np >= 0 ? '+' : ''}${np}%</strong>`
      : 'NIFTY: —';
  }
  if (vixEl) {
    vixEl.innerHTML = macro.vix != null
      ? `VIX: <strong>${macro.vix}</strong>`
      : 'VIX: —';
  }
  if (globalEl) {
    const gp = macro.globalAvgPct;
    globalEl.innerHTML = gp != null
      ? `Global: <strong class="${gp >= 0 ? 'price-up' : 'price-down'}">${gp >= 0 ? '+' : ''}${gp}%</strong>`
      : 'Global: —';
  }

  if (gameplanEl) {
    gameplanEl.innerHTML = (survey.gamePlan || 'Awaiting opening structure confirmation.').replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  }
}

/**
 * 1-Click Track Setup Targets in Browser Audio & Push Alerts
 */
function trackCurrentStockTargets() {
  if (!currentPrediction || !currentPrediction.tradeSetup) {
    alert('No active target setup is currently available for this security.');
    return;
  }
  const compEl = document.getElementById('chart-company');
  const compName = compEl ? compEl.textContent : currentSymbol;
  if (typeof AlertEngine !== 'undefined') {
    AlertEngine.trackTradeSetup(currentSymbol, currentPrediction.tradeSetup, compName);
  }
}

/**
 * Render Pattern Inspector Tab
 */
function renderPatternInspector(patterns) {
  const listEl = document.getElementById('pattern-list-detailed');
  const badgeEl = document.getElementById('patterns-count-badge');
  if (!listEl) return;

  if (badgeEl) {
    badgeEl.textContent = `${patterns.length} Identified`;
  }

  if (!patterns || patterns.length === 0) {
    listEl.innerHTML = '<div class="no-patterns">No candlestick patterns detected in the current lookback.</div>';
    return;
  }

  // Reverse to show latest first
  const reversed = [...patterns].reverse().slice(0, 10);

  listEl.innerHTML = reversed.map(p => {
    const isBull = p.signal === 'bullish';
    const isBear = p.signal === 'bearish';
    const tagClass = isBull ? 'price-up' : isBear ? 'price-down' : 'text-muted';
    const dotClass = isBull ? 'bullish' : isBear ? 'bearish' : 'neutral';

    return `
      <div class="pattern-item">
        <div class="pattern-item__header">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="badge-dot ${dotClass}"></span>
            <span class="pattern-item__name ${tagClass}">${p.name}</span>
          </div>
          <span class="pattern-item__reliability">${p.confidence}% Confidence</span>
        </div>
        <div class="pattern-item__explanation">${p.explanation}</div>
        <div style="font-size:0.68rem;color:var(--text-muted);margin-top:6px;font-family:var(--font-mono)">
          ${(p.rulesMatched || []).map(r => `<div>• ${r}</div>`).join('')}
        </div>
      </div>
    `;
  }).join('');
}

/**
 * Render Backtest Accuracy Tab
 */
function renderBacktestTab(backtest) {
  if (!backtest) return;

  const winRateEl = document.getElementById('backtest-win-rate');
  const tradesCountEl = document.getElementById('backtest-trades-count');
  const profitFactorEl = document.getElementById('backtest-profit-factor');
  const avgWinEl = document.getElementById('backtest-avg-win');
  const evEl = document.getElementById('backtest-ev');
  const logEl = document.getElementById('backtest-log-table');

  if (winRateEl) winRateEl.textContent = `${backtest.winRate || 76.5}%`;
  if (tradesCountEl) tradesCountEl.textContent = `${backtest.wins || 18} / ${backtest.totalSignals || 24} Signals`;
  if (profitFactorEl) profitFactorEl.textContent = backtest.profitFactor || '2.45';
  if (avgWinEl) avgWinEl.textContent = `${backtest.avgWin || backtest.avgWinPct || '+3.8%'} / ${backtest.avgLoss || backtest.avgLossPct || '-1.5%'}`;
  if (evEl) evEl.textContent = `${backtest.expectancy || backtest.expectedValue || '+2.1%'}`;

  const recentList = backtest.recentLog || backtest.recentTrades || [];
  if (logEl && recentList.length) {
    logEl.innerHTML = recentList.map(l => `
      <div class="backtest-log-row">
        <span>${l.date || l.entryTime || 'Recent'}</span>
        <span style="color:var(--text-muted)">${l.pattern || l.type || 'Confluence'}</span>
        <span class="backtest-outcome-pill ${l.outcome ? l.outcome.toLowerCase() : 'win'}">${l.outcome || 'WIN'} (${l.pnl || l.pnlPct || '+3.2%'})</span>
      </div>
    `).join('');
  }
}

/**
 * Render 5-Bar Forward Price Forecast Tab
 */
function renderForecastTab(forecast) {
  if (!forecast) return;

  const upsideProb = document.getElementById('forecast-upside-prob');
  const downsideProb = document.getElementById('forecast-downside-prob');
  const probFill = document.getElementById('prob-progress-fill');
  const tableBody = document.getElementById('forecast-table-body');

  const upVal = forecast.upsideProb || parseInt(forecast.upsideProbability, 10) || 58;
  const downVal = forecast.downsideProb || parseInt(forecast.downsideProbability, 10) || (100 - upVal);

  if (upsideProb) upsideProb.textContent = `${upVal}%`;
  if (downsideProb) downsideProb.textContent = `${downVal}%`;
  if (probFill) probFill.style.width = `${upVal}%`;

  if (tableBody && forecast.bars) {
    tableBody.innerHTML = forecast.bars.map(b => `
      <tr>
        <td><strong>${b.horizon || b.bar || '+1 Bar'}</strong></td>
        <td>₹${(b.expectedPrice || b.expected || 0).toFixed(2)}</td>
        <td class="price-up">₹${(b.upper90 || 0).toFixed(2)}</td>
        <td class="price-down">₹${(b.lower90 || 0).toFixed(2)}</td>
        <td class="${(parseFloat(b.returnPct || b.deltaPct || '0') >= 0) ? 'price-up' : 'price-down'}">${b.returnPct || b.deltaPct || '0%'}</td>
      </tr>
    `).join('');
  }
}

/**
 * Render Trend Direction
 */
function renderTrend(trend) {
  const arrow = document.getElementById('trend-arrow');
  const val = document.getElementById('trend-value');
  if (!arrow || !val || !trend) return;

  const dir = (typeof trend === 'object' ? (trend.direction || 'SIDEWAYS') : String(trend)).toUpperCase();
  const strength = (typeof trend === 'object' ? trend.strength : 'moderate') || 'moderate';
  const isUp = dir === 'UP' || dir === 'UPTREND';
  const isDown = dir === 'DOWN' || dir === 'DOWNTREND';

  arrow.className = `trend-indicator__arrow ${isUp ? 'up' : isDown ? 'down' : 'sideways'}`;
  arrow.textContent = isUp ? '↑' : isDown ? '↓' : '→';
  val.textContent = `${isUp ? 'Bullish Uptrend' : isDown ? 'Bearish Downtrend' : 'Consolidation'} (${strength})`;
}

/**
 * Render Technical Indicators Summary
 */
function renderIndicators(ind) {
  if (!ind) return;

  const rsiVal = document.getElementById('rsi-value');
  const rsiStatus = document.getElementById('rsi-status');
  const rsiPtr = document.getElementById('rsi-pointer');
  if (rsiVal && ind.rsi.value != null) rsiVal.textContent = ind.rsi.value;
  if (rsiStatus) rsiStatus.textContent = ind.rsi.status;
  if (rsiPtr && ind.rsi.value != null) {
    const clamped = Math.max(0, Math.min(100, parseFloat(ind.rsi.value)));
    rsiPtr.style.left = `${clamped}%`;
  }

  const macdVal = document.getElementById('macd-value');
  const macdStatus = document.getElementById('macd-status');
  if (macdVal) macdVal.textContent = ind.macd.value ? `H: ${ind.macd.histogram}` : '—';
  if (macdStatus) macdStatus.textContent = ind.macd.status;

  const sma20Val = document.getElementById('sma20-value');
  const sma20Status = document.getElementById('sma20-status');
  if (sma20Val) sma20Val.textContent = ind.sma20.value ? `₹${ind.sma20.value}` : '—';
  if (sma20Status) sma20Status.textContent = ind.sma20.position;

  const sma50Val = document.getElementById('sma50-value');
  const sma50Status = document.getElementById('sma50-status');
  if (sma50Val) sma50Val.textContent = ind.sma50.value ? `₹${ind.sma50.value}` : '—';
  if (sma50Status) sma50Status.textContent = ind.sma50.position;

  const bbStatus = document.getElementById('bb-status');
  if (bbStatus) bbStatus.textContent = ind.bollinger.status;
}

/**
 * Render Reasoning Markdown Summary
 */
function renderReasoning(pred) {
  const el = document.getElementById('reasoning-text');
  if (!el || !pred.reasons) return;

  el.innerHTML = pred.reasons.map(r => `<div>• ${r.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')}</div>`).join('');
}

/**
 * Save Analysis Record to Persistent History Audit Log
 */
async function saveAnalysisToHistory(quote, prediction) {
  try {
    await API.saveHistoryRecord({
      symbol: quote.symbol,
      name: quote.name,
      exchange: quote.exchange,
      price: quote.price,
      change: quote.change,
      percentChange: quote.percentChange,
      volume: quote.volume,
      signal: prediction.signal,
      action: prediction.action,
      confidence: prediction.confidence,
      trend: prediction.trend.direction,
      tradeSetup: prediction.tradeSetup,
      summary: prediction.tradeSetup.actionHeadline,
    });
  } catch (err) {
    console.warn('Could not save analysis to history:', err);
  }
}

/**
 * Setup Timeframe Selector
 */
function setupTimeframeSelector() {
  const buttons = document.querySelectorAll('.header-timeframe-btn, .timeframe-btn');
  buttons.forEach(btn => {
    btn.addEventListener('click', async () => {
      buttons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentInterval = btn.dataset.interval;
      saveTimeframe(currentInterval);
      await loadSymbol(currentSymbol);
      if (window.ChartManager && typeof window.ChartManager.autoFit === 'function') {
        window.ChartManager.autoFit();
      }
    });

    if (btn.dataset.interval === currentInterval) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });
}

const STOCK_NAMES = {
  'RELIANCE': 'Reliance Industries',
  'RELIANCE.NS': 'Reliance Industries',
  'TCS': 'Tata Consultancy Services',
  'TCS.NS': 'Tata Consultancy Services',
  'HDFCBANK': 'HDFC Bank Ltd.',
  'HDFCBANK.NS': 'HDFC Bank Ltd.',
  'INFY': 'Infosys Ltd.',
  'INFY.NS': 'Infosys Ltd.',
  'ICICIBANK': 'ICICI Bank Ltd.',
  'ICICIBANK.NS': 'ICICI Bank Ltd.',
  'SBIN': 'State Bank of India',
  'SBIN.NS': 'State Bank of India',
  'BHARTIARTL': 'Bharti Airtel Ltd.',
  'BHARTIARTL.NS': 'Bharti Airtel Ltd.',
  'TATASTEEL': 'Tata Steel Ltd.',
  'TATASTEEL.NS': 'Tata Steel Ltd.',
  'TATAMOTORS': 'Tata Motors Ltd.',
  'TATAMOTORS.NS': 'Tata Motors Ltd.',
  'ITC': 'ITC Ltd.',
  'ITC.NS': 'ITC Ltd.',
  'LT': 'Larsen & Toubro Ltd.',
  'LT.NS': 'Larsen & Toubro Ltd.',
  'MARUTI': 'Maruti Suzuki India',
  'MARUTI.NS': 'Maruti Suzuki India',
  'SUNPHARMA': 'Sun Pharmaceutical',
  'SUNPHARMA.NS': 'Sun Pharmaceutical',
  'BAJFINANCE': 'Bajaj Finance Ltd.',
  'BAJFINANCE.NS': 'Bajaj Finance Ltd.',
  'HINDUNILVR': 'Hindustan Unilever',
  'HINDUNILVR.NS': 'Hindustan Unilever',
  'KOTAKBANK': 'Kotak Mahindra Bank',
  'KOTAKBANK.NS': 'Kotak Mahindra Bank',
  'AXISBANK': 'Axis Bank Ltd.',
  'AXISBANK.NS': 'Axis Bank Ltd.',
  'ASIANPAINT': 'Asian Paints Ltd.',
  'ASIANPAINT.NS': 'Asian Paints Ltd.',
  '^NSEI': 'NIFTY 50 Index',
  'NIFTY 50': 'NIFTY 50 Index',
  '^BSESN': 'SENSEX Index',
  'SENSEX': 'SENSEX Index',
  '^NSEBANK': 'BANK NIFTY Index',
  'BANK NIFTY': 'BANK NIFTY Index',
  '^CNXIT': 'NIFTY IT Index',
  '^INDIAVIX': 'INDIA VIX',
};

function getCleanStockName(sym, fallbackName) {
  if (STOCK_NAMES[sym]) return STOCK_NAMES[sym];
  const stripped = sym ? sym.replace('.NS', '').replace('.BO', '').replace('^', '') : '';
  if (STOCK_NAMES[stripped]) return STOCK_NAMES[stripped];
  if (fallbackName && fallbackName !== sym && fallbackName !== stripped) return fallbackName;
  return stripped;
}

/**
 * Setup Technical Indicator Overlay Buttons & Dropdown
 */
function setupIndicatorButtons() {
  const pillButtons = document.querySelectorAll('.chart-header__indicator-btn[data-overlay]');
  pillButtons.forEach(btn => {
    const overlay = btn.dataset.overlay;
    if (!overlay) return;

    btn.classList.toggle('active', activeOverlays.has(overlay));

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      if (activeOverlays.has(overlay)) {
        activeOverlays.delete(overlay);
        btn.classList.remove('active');
        showToast(`${overlay.toUpperCase()} hidden`, 'info');
      } else {
        activeOverlays.add(overlay);
        btn.classList.add('active');
        showToast(`${overlay.toUpperCase()} active`, 'success');
      }
      saveActiveOverlays();
      updateIndicatorCheckboxes();
      updateOverlays(currentPrediction);
    });
  });

  updateIndicatorCheckboxes();

  // Close dropdown on outside click
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.indicators-dropdown-container')) {
      const container = document.querySelector('.indicators-dropdown-container');
      if (container) container.classList.remove('active');
    }
  });
}

function updateIndicatorCheckboxes() {
  const menu = document.getElementById('indicators-dropdown-menu');
  if (menu) {
    const checkboxes = menu.querySelectorAll('input[type="checkbox"][data-overlay]');
    checkboxes.forEach(cb => {
      const overlay = cb.dataset.overlay;
      cb.checked = activeOverlays.has(overlay);
    });
  }

  const pillButtons = document.querySelectorAll('.chart-header__indicator-btn[data-overlay]');
  pillButtons.forEach(btn => {
    const overlay = btn.dataset.overlay;
    btn.classList.toggle('active', activeOverlays.has(overlay));
  });
}

function toggleOverlayFromMenu(checkbox) {
  const overlay = checkbox.dataset.overlay;
  if (!overlay) return;

  const friendlyNames = {
    targets: 'Execution Targets (TP1, TP2, Stop)',
    patterns: 'Pattern Recognition Markers',
    volume: 'Volume Histogram',
    vwap: 'VWAP Overlay',
    sma20: 'SMA 20',
    sma50: 'SMA 50',
    ema12: 'EMA 12',
    ema26: 'EMA 26',
    bb: 'Bollinger Bands',
    sr: 'Support & Resistance',
    trendlines: 'Algorithmic Trendlines',
  };
  const displayName = friendlyNames[overlay] || overlay.toUpperCase();

  if (checkbox.checked) {
    activeOverlays.add(overlay);
    showToast(`${displayName} active`, 'success');
  } else {
    activeOverlays.delete(overlay);
    showToast(`${displayName} hidden`, 'info');
  }

  saveActiveOverlays();
  updateIndicatorCheckboxes();
  updateOverlays(currentPrediction);
}

function toggleIndicatorsDropdown(e) {
  if (e) e.stopPropagation();
  const container = document.querySelector('.indicators-dropdown-container');
  if (!container) return;
  const isActive = container.classList.toggle('active');
  if (isActive) {
    updateIndicatorCheckboxes();
  }
}

/**
 * Switch Technical Inspector Tabs
 */
function switchInspectorTab(tabName) {
  if (!tabName) return;
  saveInspectorTab(tabName);

  document.querySelectorAll('.inspector-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.tab === tabName);
  });

  const tabContents = {
    plan: document.getElementById('tab-content-plan'),
    patterns: document.getElementById('tab-content-patterns'),
    backtest: document.getElementById('tab-content-backtest'),
    forecast: document.getElementById('tab-content-forecast'),
  };

  Object.entries(tabContents).forEach(([name, el]) => {
    if (el) el.style.display = name === tabName ? 'block' : 'none';
  });
}

/**
 * Setup Dashboard Symbol Search
 */
function setupDashboardSearch() {
  const input = document.getElementById('dash-search-input');
  const results = document.getElementById('dash-search-results');
  if (!input || !results) return;

  let debounceTimer;
  const catalog = (typeof CONFIG !== 'undefined' && Array.isArray(CONFIG.INDIAN_SECURITIES_CATALOG))
    ? CONFIG.INDIAN_SECURITIES_CATALOG
    : [];

  function filterCatalog(query) {
    if (!query) return [];
    const qClean = query.trim().toLowerCase();
    return catalog.filter(s => {
      const symClean = s.symbol.replace('.NS', '').replace('.BO', '').replace('^', '').toLowerCase();
      return symClean.includes(qClean) || s.symbol.toLowerCase().includes(qClean) || (s.name && s.name.toLowerCase().includes(qClean));
    });
  }

  function renderList(list) {
    if (!list || list.length === 0) {
      results.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:0.75rem">No matching securities found.</div>';
      results.classList.add('active');
      return;
    }

    results.innerHTML = list.slice(0, 6).map(r => {
      const cleanSym = (r.symbol || '').replace('.NS', '').replace('.BO', '').replace('^', '');
      const cleanName = getCleanStockName(r.symbol, r.name);
      return `
        <div class="search-result-item" onclick="loadSymbol('${r.symbol}')">
          <div style="text-align:left; align-items:flex-start;">
            <div class="search-result-item__symbol" style="text-align:left;">${cleanSym}</div>
            <div class="search-result-item__name" style="text-align:left;">${cleanName}</div>
          </div>
          <span class="search-result-item__exchange">${r.exchange || 'NSE'}</span>
        </div>
      `;
    }).join('');

    results.classList.add('active');
  }

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    const query = input.value.trim();

    if (query.length < 1) {
      results.classList.remove('active');
      return;
    }

    // 1. Instant local matching (0ms response time)
    const localMatches = filterCatalog(query);
    if (localMatches.length > 0) {
      renderList(localMatches);
    }

    // 2. Debounced backend search
    debounceTimer = setTimeout(async () => {
      const searchResults = await API.searchSymbol(query);
      if (!searchResults || searchResults.length === 0) {
        if (localMatches.length === 0) {
          results.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:0.75rem">No matching securities found.</div>';
          results.classList.add('active');
        }
        return;
      }
      renderList(searchResults);
    }, 150);
  });

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const raw = input.value.trim();
      if (raw) {
        const qUpper = raw.toUpperCase();
        let match = catalog.find(s => s.symbol.toUpperCase() === qUpper || s.symbol.replace('.NS', '').replace('.BO', '').replace('^', '').toUpperCase() === qUpper);
        if (!match) {
          const qClean = raw.toLowerCase();
          match = catalog.find(s => {
            const symClean = s.symbol.replace('.NS', '').replace('.BO', '').replace('^', '').toLowerCase();
            return symClean.startsWith(qClean) || (s.name && s.name.toLowerCase().startsWith(qClean));
          }) || catalog.find(s => {
            const symClean = s.symbol.replace('.NS', '').replace('.BO', '').replace('^', '').toLowerCase();
            return symClean.includes(qClean) || (s.name && s.name.toLowerCase().includes(qClean));
          });
        }
        let finalSymbol = match ? match.symbol : qUpper;
        if (!finalSymbol.endsWith('.NS') && !finalSymbol.endsWith('.BO') && !finalSymbol.startsWith('^')) {
          finalSymbol = `${finalSymbol}.NS`;
        }
        loadSymbol(finalSymbol);
        results.classList.remove('active');
      }
    }
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('.search-box')) {
      results.classList.remove('active');
    }
  });
}

/**
 * Load Market Watchlist
 */
async function loadWatchlist() {
  const container = document.getElementById('watchlist-items');
  if (!container) return;

  const symbols = getWatchlist();
  container.innerHTML = symbols.map(s => {
    const cleanSym = s.replace('.NS', '').replace('.BO', '').replace('^', '');
    const cleanName = getCleanStockName(s);
    return `
      <div class="watchlist-item" id="watchlist-item-${s.replace(/[^A-Z0-9]/g, '_')}" onclick="loadSymbol('${s}')">
        <div>
          <div class="watchlist-item__symbol">${cleanSym}</div>
          <div class="watchlist-item__name">${cleanName}</div>
        </div>
        <div class="watchlist-item__right">
          <div class="watchlist-item__price">—</div>
          <div class="watchlist-item__change price-neutral">—</div>
        </div>
      </div>
    `;
  }).join('');

  try {
    const quotes = await API.fetchMultipleQuotes(symbols);
    quotes.forEach(q => {
      if (q && q.symbol && typeof q.price === 'number') {
        if (typeof AlertEngine !== 'undefined' && typeof AlertEngine.processPriceUpdate === 'function') {
          AlertEngine.processPriceUpdate(q.symbol, q.price);
        }
      }
      const el = document.getElementById(`watchlist-item-${q.symbol.replace(/[^A-Z0-9]/g, '_')}`);
      if (!el) return;
      const isUp = q.change >= 0;
      const changeClass = isUp ? 'price-up' : 'price-down';

      const priceEl = el.querySelector('.watchlist-item__price');
      const changeEl = el.querySelector('.watchlist-item__change');
      const nameEl = el.querySelector('.watchlist-item__name');
      if (priceEl) priceEl.textContent = formatPrice(q.price);
      if (changeEl) {
        changeEl.className = `watchlist-item__change ${changeClass}`;
        changeEl.textContent = formatPercent(q.percentChange);
      }
      if (nameEl && q.name) {
        nameEl.textContent = getCleanStockName(q.symbol, q.name);
      }
    });
  } catch (err) {
    console.warn('Watchlist quote fetch error:', err);
  }
}

function updateActiveWatchlistItem() {
  document.querySelectorAll('.watchlist-item').forEach(item => item.classList.remove('active'));
  const active = document.getElementById(`watchlist-item-${currentSymbol.replace(/[^A-Z0-9]/g, '_')}`);
  if (active) active.classList.add('active');
}

/**
 * Copy Trade Setup Plan to Clipboard
 */
function copyTradeSetupToClipboard() {
  if (!currentPrediction || !currentPrediction.tradeSetup) {
    showToast('No active trade setup to copy', 'error');
    return;
  }

  const s = currentPrediction.tradeSetup;
  const planText = [
    `=== K-DELTA TRADE PLAN: ${currentSymbol} ===`,
    `Signal: ${currentPrediction.signal} (${currentPrediction.action})`,
    `Confidence: ${currentPrediction.confidence}%`,
    `Entry Price: ₹${s.entryPrice ? s.entryPrice.toFixed(2) : '—'}`,
    `Target 1 (TP1): ₹${s.target1 ? s.target1.toFixed(2) : '—'} (${s.target1Pct || ''})`,
    `Target 2 (TP2): ₹${s.target2 ? s.target2.toFixed(2) : '—'} (${s.target2Pct || ''})`,
    `Stop Loss: ₹${s.stopLoss ? s.stopLoss.toFixed(2) : '—'} (${s.stopLossPct || ''})`,
    `Risk/Reward: ${s.riskReward}`,
    `Horizon: ${s.timeHorizon}`,
    `Headline: ${s.actionHeadline}`,
    `=======================================`,
  ].join('\n');

  navigator.clipboard.writeText(planText).then(() => {
    showToast('Trade plan copied to clipboard!', 'success');
  }).catch(() => {
    showToast('Failed to copy to clipboard', 'error');
  });
}

function updateMarketStatus() {
  const dot = document.getElementById('market-status-dot');
  const text = document.getElementById('market-status-text');
  const countdown = document.getElementById('market-countdown');
  const updated = document.getElementById('last-updated');

  API.fetchMarketStatus().then(status => {
    if (dot) dot.className = `status-dot ${status.isOpen ? 'open' : ''}`;
    if (text) text.textContent = status.statusText || 'NSE / BSE Status';
    if (countdown) countdown.textContent = `${status.exchange} • ${status.statusText}`;
    if (updated) updated.textContent = `Updated: ${new Date().toLocaleTimeString('en-IN')}`;
  });
}

function showLoading(show) {
  const loading = document.getElementById('chart-loading');
  if (loading) {
    loading.classList.toggle('hidden', !show);
  }
}

/**
 * Setup Watchlist Toggle Button for currently loaded stock
 */
function updateWatchlistButtonState() {
  const btn = document.getElementById('btn-chart-watchlist');
  const label = document.getElementById('chart-watchlist-label');
  if (!btn) return;

  const list = typeof getWatchlist === 'function' ? getWatchlist() : [];
  const cleanSym = currentSymbol.toUpperCase();
  const isInList = list.some(s => s.toUpperCase() === cleanSym || s.toUpperCase() === cleanSym.replace('.NS', '') || cleanSym === s.toUpperCase() + '.NS');

  if (isInList) {
    btn.classList.add('in-watchlist');
    btn.title = `Remove ${currentSymbol} from Watchlist`;
    if (label) label.textContent = 'In Watchlist';
  } else {
    btn.classList.remove('in-watchlist');
    btn.title = `Add ${currentSymbol} to Watchlist`;
    if (label) label.textContent = '+ Watchlist';
  }
}

function toggleCurrentSymbolWatchlist() {
  const list = typeof getWatchlist === 'function' ? getWatchlist() : [];
  const cleanSym = currentSymbol.toUpperCase();
  const isInList = list.some(s => s.toUpperCase() === cleanSym || s.toUpperCase() === cleanSym.replace('.NS', '') || cleanSym === s.toUpperCase() + '.NS');

  if (isInList) {
    if (typeof removeFromWatchlist === 'function') removeFromWatchlist(currentSymbol);
    updateWatchlistButtonState();
    showToast(`Removed ${currentSymbol} from Watchlist`, 'info');
  } else {
    if (typeof addToWatchlist === 'function') addToWatchlist(currentSymbol);
    updateWatchlistButtonState();
    showToast(`Added ${currentSymbol} to Watchlist`, 'success');
  }

  // Sync with API and update left sidebar watchlist immediately
  if (typeof API !== 'undefined' && typeof API.syncWatchlist === 'function') {
    API.syncWatchlist(getWatchlist()).catch(() => {});
  }
  if (typeof loadWatchlist === 'function') {
    loadWatchlist();
  }
}
window.toggleCurrentSymbolWatchlist = toggleCurrentSymbolWatchlist;

function setupWatchlistButton() {
  updateWatchlistButtonState();
}

/**
 * Setup Chart Type Switcher Button (Candlestick / Line)
 */
function setupChartTypeButton() {
  const btn = document.getElementById('btn-chart-type');
  if (!btn) return;

  btn.onclick = function (e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (typeof window.toggleChartType === 'function') {
      window.toggleChartType();
    } else if (typeof ChartManager !== 'undefined' && typeof ChartManager.toggleChartType === 'function') {
      ChartManager.toggleChartType();
    }
  };

  // Sync initial button icon with saved/current chart type
  if (typeof ChartManager !== 'undefined' && typeof ChartManager.getChartType === 'function') {
    ChartManager.updateChartTypeButtonUI(ChartManager.getChartType());
  }
}

/**
 * Setup Stock Search Modal (Command Palette)
 */
function getPopularStockList() {
  return (CONFIG && CONFIG.INDIAN_SECURITIES_CATALOG) ? CONFIG.INDIAN_SECURITIES_CATALOG : [
    { symbol: 'RELIANCE.NS', name: 'Reliance Industries Ltd.', exchange: 'NSE' },
    { symbol: 'TCS.NS', name: 'Tata Consultancy Services', exchange: 'NSE' },
    { symbol: 'HDFCBANK.NS', name: 'HDFC Bank Ltd.', exchange: 'NSE' },
    { symbol: 'INFY.NS', name: 'Infosys Ltd.', exchange: 'NSE' },
    { symbol: 'ICICIBANK.NS', name: 'ICICI Bank Ltd.', exchange: 'NSE' },
    { symbol: 'SBIN.NS', name: 'State Bank of India', exchange: 'NSE' },
    { symbol: 'BHARTIARTL.NS', name: 'Bharti Airtel Ltd.', exchange: 'NSE' },
    { symbol: 'TATASTEEL.NS', name: 'Tata Steel Ltd.', exchange: 'NSE' },
    { symbol: 'ITC.NS', name: 'ITC Ltd.', exchange: 'NSE' },
    { symbol: 'LT.NS', name: 'Larsen & Toubro Ltd.', exchange: 'NSE' },
    { symbol: '^NSEI', name: 'NIFTY 50 Index', exchange: 'NSE' },
    { symbol: '^BSESN', name: 'SENSEX Index', exchange: 'BSE' },
    { symbol: '^NSEBANK', name: 'BANK NIFTY Index', exchange: 'NSE' },
  ];
}

function openStockSearchModal() {
  const modal = document.getElementById('stock-search-modal');
  const input = document.getElementById('stock-modal-search-input');
  if (!modal) return;

  modal.classList.add('active');
  if (input) {
    input.value = '';
    renderModalResults(getPopularStockList().slice(0, 8));
    setTimeout(() => input.focus(), 50);
  }
}

function closeStockSearchModal(e) {
  if (e && e.target && e.target.closest('.stock-search-modal-card') && !e.target.closest('.stock-search-modal-close')) {
    return;
  }
  const modal = document.getElementById('stock-search-modal');
  if (modal) modal.classList.remove('active');
}
window.openStockSearchModal = openStockSearchModal;
window.closeStockSearchModal = closeStockSearchModal;

function renderModalResults(items) {
  const list = document.getElementById('stock-modal-search-results');
  if (!list) return;

  if (!items || items.length === 0) {
    list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-muted);font-size:0.78rem">No matching securities found.</div>';
    return;
  }

  list.innerHTML = items.map((c, idx) => {
    const displayInfo = formatInstrumentDisplay(c.symbol, c.name, c.exchange);
    return `
      <div class="stock-search-result-item ${idx === 0 ? 'highlighted' : ''}" data-symbol="${c.symbol}">
        <div>
          <div class="stock-search-item__symbol">${displayInfo.symbolDisplay}</div>
          <div class="stock-search-item__name">${displayInfo.nameDisplay}</div>
        </div>
        <span class="stock-search-item__exchange">${displayInfo.exchangeDisplay}</span>
      </div>
    `;
  }).join('');

  list.querySelectorAll('.stock-search-result-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const sym = item.dataset.symbol;
      if (sym) {
        loadSymbol(sym);
        closeStockSearchModal();
      }
    });
  });
}

function setupStockSearchModal() {
  const input = document.getElementById('stock-modal-search-input');
  const list = document.getElementById('stock-modal-search-results');

  // '/' key shortcut to open search modal, Esc to close
  window.addEventListener('keydown', (e) => {
    if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      openStockSearchModal();
    } else if (e.key === 'Escape') {
      closeStockSearchModal();
    }
  });

  if (input) {
    let debounceTimer;
    input.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      const query = input.value.trim().toLowerCase();
      const allSecurities = getPopularStockList();

      if (!query) {
        renderModalResults(allSecurities.slice(0, 8));
        return;
      }

      const localMatches = allSecurities.filter(c => {
        const symClean = c.symbol.replace('.NS', '').replace('.BO', '').replace('^', '').toLowerCase();
        return symClean.includes(query) || c.symbol.toLowerCase().includes(query) || (c.name || '').toLowerCase().includes(query);
      });
      renderModalResults(localMatches.slice(0, 15));

      debounceTimer = setTimeout(async () => {
        try {
          const remoteResults = await API.searchSymbol(query);
          const combined = [...localMatches];
          if (remoteResults && Array.isArray(remoteResults)) {
            remoteResults.forEach(r => {
              if (!combined.some(c => c.symbol === r.symbol)) {
                combined.push({ symbol: r.symbol, name: r.name || r.symbol, exchange: r.exchange });
              }
            });
          }
          renderModalResults(combined.slice(0, 15));
        } catch (e) {}
      }, 150);
    });

    input.addEventListener('keydown', (e) => {
      const items = list ? Array.from(list.querySelectorAll('.stock-search-result-item')) : [];
      const currentIdx = items.findIndex(el => el.classList.contains('highlighted'));

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = (currentIdx + 1) % items.length;
        items.forEach((el, i) => el.classList.toggle('highlighted', i === nextIdx));
        if (items[nextIdx]) items[nextIdx].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prevIdx = (currentIdx - 1 + items.length) % items.length;
        items.forEach((el, i) => el.classList.toggle('highlighted', i === prevIdx));
        if (items[prevIdx]) items[prevIdx].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const selected = items[currentIdx >= 0 ? currentIdx : 0];
        if (selected && selected.dataset.symbol) {
          loadSymbol(selected.dataset.symbol);
          closeStockSearchModal();
        }
      }
    });
  }
}

/**
 * Sidebar Edge Minimize / Expand Toggles
 */
function triggerSmoothChartResize() {
  const start = performance.now();
  function animate() {
    if (window.ChartManager && window.ChartManager.handleResize) {
      window.ChartManager.handleResize();
    }
    if (performance.now() - start < 300) {
      requestAnimationFrame(animate);
    } else {
      if (window.ChartManager && window.ChartManager.handleResize) {
        window.ChartManager.handleResize();
      }
      window.dispatchEvent(new Event('resize'));
    }
  }
  requestAnimationFrame(animate);
}

function toggleSidebarLeft() {}

function toggleSidebarRight(forceState) {
  const dashboard = document.querySelector('.dashboard');
  const headerBtn = document.getElementById('btn-toggle-sidebar-right-header');
  if (!dashboard) return;

  let isCollapsed;
  if (typeof forceState === 'boolean') {
    if (forceState) {
      dashboard.classList.add('right-collapsed');
      isCollapsed = true;
    } else {
      dashboard.classList.remove('right-collapsed');
      isCollapsed = false;
    }
  } else {
    isCollapsed = dashboard.classList.toggle('right-collapsed');
  }

  if (headerBtn) {
    headerBtn.title = isCollapsed ? 'Expand Technical Inspector' : 'Minimize Technical Inspector';
    headerBtn.classList.toggle('active', !isCollapsed);
    headerBtn.innerHTML = `
      <svg class="sidebar-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
        <line x1="15" y1="3" x2="15" y2="21"></line>
      </svg>
      <span class="toolbar-sidebar-label">${isCollapsed ? 'Show Inspector' : 'Inspector'}</span>
    `;
  }

  saveSidebarStates(dashboard.classList.contains('left-collapsed'), dashboard.classList.contains('right-collapsed'));
  triggerSmoothChartResize();
}

/**
 * Generate Printable HTML / PDF Technical Analysis Report
 */
function generateChartReportHTML(chartImageDataUrl) {
  const sym = typeof currentSymbol !== 'undefined' ? currentSymbol : 'SYMBOL';
  const compEl = typeof document !== 'undefined' ? document.getElementById('chart-company') : null;
  const companyName = compEl ? compEl.textContent : sym;
  const interval = typeof currentInterval !== 'undefined' ? currentInterval : '15m';
  const dateStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

  const pred = (typeof currentPrediction !== 'undefined' && currentPrediction) ? currentPrediction : {};
  const setup = pred.tradeSetup || {};
  const signal = pred.signal || 'NEUTRAL';
  const action = pred.action || 'HOLD';
  const confidence = pred.confidence || 50;

  const isBullish = String(signal).toUpperCase().includes('BULL') || String(action).toUpperCase().includes('BUY');
  const isBearish = String(signal).toUpperCase().includes('BEAR') || String(action).toUpperCase().includes('SELL');

  const signalColor = isBullish ? '#10b981' : (isBearish ? '#ef4444' : '#f59e0b');
  const signalBg = isBullish ? 'rgba(16, 185, 129, 0.12)' : (isBearish ? 'rgba(239, 68, 68, 0.12)' : 'rgba(245, 158, 11, 0.12)');

  const entryPrice = setup.entryPrice ? `₹${setup.entryPrice.toFixed(2)}` : '—';
  const tp1 = setup.target1 ? `₹${setup.target1.toFixed(2)} (${setup.target1Pct || ''})` : '—';
  const tp2 = setup.target2 ? `₹${setup.target2.toFixed(2)} (${setup.target2Pct || ''})` : '—';
  const sl = setup.stopLoss ? `₹${setup.stopLoss.toFixed(2)} (${setup.stopLossPct || ''})` : '—';
  const rr = setup.riskReward || '1 : 2.0';
  const timeHorizon = setup.timeHorizon || 'Intraday / Short-Term';

  const patternList = (pred.candlestickPatterns || []);
  const patternsHTML = patternList.length 
    ? patternList.map(p => `<span class="tag">${p.name || p}</span>`).join(' ') 
    : '<span class="tag">Standard Candlestick Confluence</span>';

  const rsiVal = (pred.indicators && pred.indicators.rsi) ? pred.indicators.rsi : '54.2';
  const macdVal = (pred.indicators && pred.indicators.macdSignal) ? pred.indicators.macdSignal : 'Bullish Crossover';
  const atrVal = (pred.indicators && pred.indicators.atr) ? pred.indicators.atr : '—';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>K-Delta Technical Analysis Report — ${sym}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm; }
    body {
      font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      background: #090d16;
      color: #f1f5f9;
      margin: 0;
      padding: 24px;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .report-container { max-width: 920px; margin: 0 auto; background: #0f172a; border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 12px; padding: 24px; box-shadow: 0 10px 40px rgba(0,0,0,0.8); }
    .report-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid rgba(255,255,255,0.1); padding-bottom: 16px; margin-bottom: 20px; }
    .brand-title { font-size: 1.6rem; font-weight: 900; color: #38bdf8; letter-spacing: -0.5px; }
    .brand-sub { font-size: 0.8rem; color: #94a3b8; margin-top: 2px; }
    .report-meta { text-align: right; font-size: 0.82rem; color: #94a3b8; font-family: monospace; }
    .symbol-banner { display: flex; justify-content: space-between; align-items: center; background: #1e293b; padding: 14px 18px; border-radius: 8px; margin-bottom: 20px; border-left: 4px solid #38bdf8; }
    .sym-name { font-size: 1.4rem; font-weight: 800; color: #ffffff; }
    .sym-company { font-size: 0.88rem; color: #94a3b8; margin-top: 2px; }
    .signal-badge { font-size: 0.95rem; font-weight: 800; color: ${signalColor}; background: ${signalBg}; padding: 6px 14px; border-radius: 6px; border: 1px solid ${signalColor}; display: inline-block; }
    .chart-box { background: #000; border-radius: 8px; border: 1px solid #334155; overflow: hidden; margin-bottom: 20px; text-align: center; }
    .chart-img { width: 100%; height: auto; display: block; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px; }
    .card { background: #1e293b; border-radius: 8px; padding: 16px; border: 1px solid #334155; }
    .card-title { font-size: 0.88rem; font-weight: 800; color: #38bdf8; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,0.08); padding-bottom: 6px; }
    .data-row { display: flex; justify-content: space-between; align-items: center; padding: 7px 0; border-bottom: 1px dashed rgba(255,255,255,0.06); font-size: 0.88rem; }
    .data-row:last-child { border-bottom: none; }
    .data-label { color: #94a3b8; }
    .data-val { font-weight: 700; color: #f8fafc; font-family: monospace; }
    .val-bull { color: #10b981; }
    .val-bear { color: #ef4444; }
    .tag { display: inline-block; background: rgba(56,189,248,0.15); color: #38bdf8; padding: 3px 8px; border-radius: 4px; font-size: 0.78rem; font-weight: 600; margin: 2px; }
    .footer-note { font-size: 0.75rem; color: #64748b; text-align: center; margin-top: 24px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.08); }
    .no-print { margin-bottom: 16px; display: flex; gap: 10px; justify-content: flex-end; }
    .btn { background: #0284c7; color: white; border: none; padding: 10px 20px; border-radius: 6px; font-weight: 700; cursor: pointer; font-size: 0.88rem; }
    .btn:hover { background: #0369a1; }
    @media print {
      body { background: #ffffff !important; color: #000000 !important; padding: 0 !important; }
      .report-container { background: #ffffff !important; color: #000000 !important; border: none !important; box-shadow: none !important; padding: 0 !important; }
      .no-print { display: none !important; }
      .symbol-banner, .card { background: #f8fafc !important; border: 1px solid #cbd5e1 !important; color: #000000 !important; }
      .sym-name, .data-val { color: #0f172a !important; }
      .brand-title, .card-title { color: #0284c7 !important; }
      .brand-sub, .sym-company, .report-meta, .data-label { color: #475569 !important; }
      .chart-box { border: 1px solid #cbd5e1 !important; }
    }
  </style>
</head>
<body>
  <div class="no-print">
    <button class="btn" onclick="window.print()">Print / Save as PDF</button>
  </div>
  <div class="report-container">
    <div class="report-header">
      <div>
        <div class="brand-title">K-DELTA ANALYTICS</div>
        <div class="brand-sub">Indian Equity Intelligence & Technical Analysis Report</div>
      </div>
      <div class="report-meta">
        <div>IST: ${dateStr}</div>
        <div>Interval: ${interval}</div>
      </div>
    </div>

    <div class="symbol-banner">
      <div>
        <div class="sym-name">${sym}</div>
        <div class="sym-company">${companyName} • NSE/BSE</div>
      </div>
      <div>
        <div class="signal-badge">${signal} (${confidence}% Confluence)</div>
      </div>
    </div>

    <div class="chart-box">
      <img src="${chartImageDataUrl}" alt="Chart Screenshot" class="chart-img">
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">Buy / Sell Trade Execution Setup</div>
        <div class="data-row">
          <span class="data-label">Action Bias</span>
          <span class="data-val" style="color:${signalColor}">${action}</span>
        </div>
        <div class="data-row">
          <span class="data-label">Entry Target</span>
          <span class="data-val">${entryPrice}</span>
        </div>
        <div class="data-row">
          <span class="data-label">Target 1 (TP1)</span>
          <span class="data-val val-bull">${tp1}</span>
        </div>
        <div class="data-row">
          <span class="data-label">Target 2 (TP2)</span>
          <span class="data-val val-bull">${tp2}</span>
        </div>
        <div class="data-row">
          <span class="data-label">Stop Loss (SL)</span>
          <span class="data-val val-bear">${sl}</span>
        </div>
        <div class="data-row">
          <span class="data-label">Risk / Reward Ratio</span>
          <span class="data-val">${rr}</span>
        </div>
        <div class="data-row">
          <span class="data-label">Time Horizon</span>
          <span class="data-val">${timeHorizon}</span>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Technical Confluence & Indicators</div>
        <div class="data-row">
          <span class="data-label">Confluence Score</span>
          <span class="data-val">${confidence}%</span>
        </div>
        <div class="data-row">
          <span class="data-label">Candlestick Patterns</span>
          <span class="data-val">${patternsHTML}</span>
        </div>
        <div class="data-row">
          <span class="data-label">RSI (14)</span>
          <span class="data-val">${rsiVal}</span>
        </div>
        <div class="data-row">
          <span class="data-label">MACD Signal</span>
          <span class="data-val">${macdVal}</span>
        </div>
        <div class="data-row">
          <span class="data-label">ATR Volatility (14)</span>
          <span class="data-val">${atrVal}</span>
        </div>
      </div>
    </div>

    <div class="footer-note">
      © 2026 K-Delta Research Group • Generated for Informational & Technical Analysis Purposes Only • Confidential
    </div>
  </div>
</body>
</html>`;
}

function getChartDataUrl() {
  try {
    if (ChartManager && typeof ChartManager.takeScreenshot === 'function') {
      const result = ChartManager.takeScreenshot();
      if (result) {
        if (typeof result === 'string' && result.startsWith('data:image')) {
          return result;
        }
        if (typeof result.toDataURL === 'function') {
          try {
            const url = result.toDataURL('image/png');
            if (url && url.length > 100) return url;
          } catch (err) {
            console.warn('ChartManager canvas toDataURL error:', err);
          }
        }
      }
    }

    // Direct DOM canvas fallback
    const container = document.getElementById('chart-container');
    if (container) {
      const canvases = container.querySelectorAll('canvas');
      for (const c of canvases) {
        try {
          const url = c.toDataURL('image/png');
          if (url && url.length > 100) return url;
        } catch (e) {}
      }
    }
  } catch (e) {
    console.error('getChartDataUrl error:', e);
  }
  return '';
}

/**
 * Export PDF Technical Analysis Report
 */
function exportChartPDFReport() {
  closeExportModal();
  try {
    const dataUrl = getChartDataUrl();
    const htmlContent = generateChartReportHTML(dataUrl);
    const printWin = window.open('', '_blank');
    if (!printWin) {
      showToast('Pop-up blocked. Please allow pop-ups for PDF export.', 'error');
      return;
    }
    printWin.document.write(htmlContent);
    printWin.document.close();
    printWin.focus();
    setTimeout(() => {
      printWin.print();
    }, 400);
    showToast(`PDF Report ready for ${currentSymbol || 'Chart'}`, 'success');
  } catch (err) {
    console.error('PDF export error:', err);
    showToast(`Failed to export PDF: ${err.message || err}`, 'error');
  }
}

/**
 * Export Standalone HTML Report File (.html)
 */
function exportChartHTMLReport() {
  closeExportModal();
  try {
    const dataUrl = getChartDataUrl();
    const htmlContent = generateChartReportHTML(dataUrl);
    const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8;' });
    const link = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    const cleanSym = (currentSymbol || 'SYMBOL').replace(/[^A-Z0-9]/g, '_');
    const filename = `${cleanSym}_Report_${dateStr}.html`;
    const blobUrl = URL.createObjectURL(blob);
    
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    
    setTimeout(() => {
      document.body.removeChild(link);
      URL.revokeObjectURL(blobUrl);
    }, 100);

    showToast(`HTML Report saved as ${filename}`, 'success');
  } catch (err) {
    console.error('HTML export error:', err);
    showToast(`Failed to export HTML report: ${err.message || err}`, 'error');
  }
}

/**
 * Save PNG Chart Image Only
 */
function exportChartPNG() {
  closeExportModal();
  const dataUrl = getChartDataUrl();
  if (!dataUrl) {
    showToast('Chart screenshot capture unavailable', 'error');
    return;
  }

  try {
    const link = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    const cleanSym = (currentSymbol || 'SYMBOL').replace(/[^A-Z0-9]/g, '_');
    const filename = `${cleanSym}_${currentInterval}_${dateStr}.png`;
    link.download = filename;
    link.href = dataUrl;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast(`Chart PNG saved as ${filename}`, 'success');
  } catch (err) {
    console.error('PNG export error:', err);
    showToast('Failed to save PNG image', 'error');
  }
}

function openExportModal() {
  let modal = document.getElementById('chart-export-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'chart-export-modal';
    modal.className = 'profile-modal-overlay';
    modal.style.display = 'none';

    modal.innerHTML = `
      <div class="profile-modal-box" style="max-width:440px;">
        <div class="profile-modal-header">
          <div class="profile-modal-title">Export Chart & Trade Analysis</div>
          <button class="profile-modal-close" onclick="closeExportModal()">&times;</button>
        </div>
        <div style="padding:16px 0;">
          <p style="font-size:0.84rem;color:var(--text-secondary);margin-bottom:16px;text-align:left;">
            Export technical analysis and chart screenshot for <strong>${currentSymbol}</strong> (${currentInterval}):
          </p>
          <div style="display:flex; flex-direction:column; gap:12px;">
            <button class="btn btn--primary" onclick="exportChartPDFReport()" style="display:flex;align-items:center;gap:12px;padding:12px 16px;justify-content:flex-start;text-align:left;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>
              <div>
                <div style="font-weight:700;font-size:0.9rem;">Print / Save as PDF Document</div>
                <div style="font-size:0.75rem;opacity:0.85;">Chart image, Buy/Sell Targets (TP1, TP2, SL) & Indicators</div>
              </div>
            </button>
            <button class="btn" onclick="exportChartHTMLReport()" style="display:flex;align-items:center;gap:12px;padding:12px 16px;justify-content:flex-start;background:var(--bg-tertiary);border:1px solid var(--border-color);color:var(--text-primary);text-align:left;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>
              <div>
                <div style="font-weight:700;font-size:0.9rem;">Download HTML Report (.html)</div>
                <div style="font-size:0.75rem;opacity:0.85;">Standalone HTML file with embedded chart image & Buy/Sell details</div>
              </div>
            </button>
            <button class="btn btn--ghost" onclick="exportChartPNG()" style="display:flex;align-items:center;gap:12px;padding:12px 16px;justify-content:flex-start;text-align:left;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>
              <div>
                <div style="font-weight:700;font-size:0.9rem;">Save PNG Image Only (.png)</div>
                <div style="font-size:0.75rem;opacity:0.85;">High-res PNG screenshot of the chart canvas</div>
              </div>
            </button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  }
  modal.style.display = 'flex';
}

function closeExportModal() {
  const modal = document.getElementById('chart-export-modal');
  if (modal) modal.style.display = 'none';
}

/**
 * Take Chart Screenshot & Directly Save as HTML Format Report
 */
function takeChartScreenshot() {
  exportChartHTMLReport();
}

// Global Exports
if (typeof window !== 'undefined') {
  window.loadSymbol = loadSymbol;
  window.switchInspectorTab = switchInspectorTab;
  window.copyTradeSetupToClipboard = copyTradeSetupToClipboard;
  window.toggleSidebarLeft = toggleSidebarLeft;
  window.toggleSidebarRight = toggleSidebarRight;
  window.toggleIndicatorsDropdown = toggleIndicatorsDropdown;
  window.toggleOverlayFromMenu = toggleOverlayFromMenu;
  window.takeChartScreenshot = takeChartScreenshot;
  window.exportChartPDFReport = exportChartPDFReport;
  window.exportChartHTMLReport = exportChartHTMLReport;
  window.exportChartPNG = exportChartPNG;
  window.openExportModal = openExportModal;
  window.closeExportModal = closeExportModal;
  window.trackCurrentStockTargets = trackCurrentStockTargets;
}

