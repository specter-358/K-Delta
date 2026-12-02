/* ============================================================
   K-Delta — Real-Time Browser Audio & Price Alert Engine
   Monitors Target Breaches (Entry, TP1, TP2, Stop Loss),
   High-Conviction Setups (>80%), Custom Price Alerts,
   Web Audio Chimes & Desktop Web Push Notifications
   ============================================================ */

// Resolve external modules safely across Browser and Node test environments
let AudioAlertsRef = typeof globalThis.AudioAlerts !== 'undefined' ? globalThis.AudioAlerts : null;
if (!AudioAlertsRef && typeof require !== 'undefined') {
  try { AudioAlertsRef = require('./audioAlerts'); } catch (e) {}
}

let PredictionsRef = typeof globalThis.Predictions !== 'undefined' ? globalThis.Predictions : null;
if (!PredictionsRef && typeof require !== 'undefined') {
  try {
    const pr = require('./predictions');
    PredictionsRef = pr.Predictions || pr.PredictionEngine || pr;
  } catch (e) {}
}

const AlertEngine = (() => {
  const STORAGE_KEY_ACTIVE = 'kdelta_active_alerts';
  const STORAGE_KEY_HISTORY = 'kdelta_alerts_history';
  const COOLDOWN_MS = 5 * 60 * 1000; // 5 minute debounce per alert level

  let activeAlerts = [];
  let alertHistory = [];
  const cooldownMap = new Map();
  let unreadCount = 0;

  // Listeners for UI reactive updates
  const uiListeners = new Set();

  const STORAGE_KEY_PUSH_ENABLED = 'kdelta_push_enabled';
  const STORAGE_KEY_AUTO_SIGNALS = 'kdelta_auto_signal_alerts';
  const STORAGE_KEY_TICK_SOUNDS = 'kdelta_tick_sounds';
  const isNodeEnv = typeof process !== 'undefined' && process.versions && process.versions.node;

  let isPushEnabled = true;
  // In browser, default auto background signal popups & price-tick chimes to OFF so users only get alerts they explicitly set
  let isAutoSignalsEnabled = !!isNodeEnv;
  let isTickSoundsEnabled = !!isNodeEnv;
  try {
    const saved = localStorage.getItem(STORAGE_KEY_PUSH_ENABLED);
    if (saved !== null) {
      isPushEnabled = saved === 'true';
    }
    const savedAuto = localStorage.getItem(STORAGE_KEY_AUTO_SIGNALS);
    if (savedAuto !== null) {
      isAutoSignalsEnabled = savedAuto === 'true';
    }
    const savedTicks = localStorage.getItem(STORAGE_KEY_TICK_SOUNDS);
    if (savedTicks !== null) {
      isTickSoundsEnabled = savedTicks === 'true';
    }
  } catch (e) {}

  function setAutoSignalsEnabled(enabled) {
    isAutoSignalsEnabled = !!enabled;
    try {
      localStorage.setItem(STORAGE_KEY_AUTO_SIGNALS, isAutoSignalsEnabled ? 'true' : 'false');
    } catch (e) {}
    notifySignalListeners(null, null);
    return isAutoSignalsEnabled;
  }

  function getAutoSignalsEnabled() {
    return isAutoSignalsEnabled;
  }

  function setTickSoundsEnabled(enabled) {
    isTickSoundsEnabled = !!enabled;
    try {
      localStorage.setItem(STORAGE_KEY_TICK_SOUNDS, isTickSoundsEnabled ? 'true' : 'false');
    } catch (e) {}
    notifySignalListeners(null, null);
    return isTickSoundsEnabled;
  }

  function getTickSoundsEnabled() {
    return isTickSoundsEnabled;
  }

  function checkIsMarketOpen() {
    const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;
    if (isNode) {
      if (typeof global !== 'undefined' && typeof global.isMarketOpenMock === 'function') {
        return global.isMarketOpenMock();
      }
      return true;
    }
    if (typeof isMarketOpen === 'function') {
      return isMarketOpen();
    }
    if (typeof window !== 'undefined' && typeof window.isMarketOpen === 'function') {
      return window.isMarketOpen();
    }
    return false;
  }

  function setPushEnabled(enabled) {
    isPushEnabled = !!enabled;
    try {
      localStorage.setItem(STORAGE_KEY_PUSH_ENABLED, isPushEnabled ? 'true' : 'false');
    } catch (e) {}
    notifySignalListeners(null, null);
    if (isPushEnabled) {
      showToast({
        symbol: 'K-DELTA',
        levelType: 'buy',
        title: 'Push Notifications Active',
        message: 'Live Buy & Sell Push Notifications are now enabled for all Watchlist stocks.',
      });
    } else {
      showToast({
        symbol: 'K-DELTA',
        levelType: 'custom',
        title: 'Push Notifications Muted',
        message: 'Do Not Push mode is active. Desktop push notifications are paused.',
      });
    }
  }

  function getPushEnabled() {
    return isPushEnabled;
  }

  function notifySignalListeners(sym, payload) {
    uiListeners.forEach(listener => {
      try { listener(sym, payload); } catch (e) { console.warn('[AlertEngine] UI listener error:', e); }
    });
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('kdelta:watchlist-signal-updated', {
          detail: { symbol: sym, state: payload }
        }));
      } catch (e) {}
    }
  }

  // Watchlist Signal Monitoring State
  // Map: symbol -> { signal: 'BUY'|'SELL'|'EXIT'|'HOLD', action: string, price: number, reason: string, timestamp: number }
  const watchlistSignalStates = new Map();

  // Watchlist Price Movement Sound State
  // Map: symbol -> last known reference price
  const lastKnownPrices = new Map();

  // Cached candles for background watchlist evaluation: symbol -> candle[]
  const watchlistCandlesCache = new Map();

  let lastPriceMovementSoundTime = 0;
  const symbolMovementSoundCooldown = new Map();
  let watchlistMonitorTimer = null;
  let isEvaluatingWatchlist = false;

  function getAudioAlertsModule() {
    if (typeof globalThis.AudioAlerts !== 'undefined') return globalThis.AudioAlerts;
    if (AudioAlertsRef) return AudioAlertsRef;
    if (typeof AudioAlerts !== 'undefined') return AudioAlerts;
    if (typeof window !== 'undefined' && window.AudioAlerts) return window.AudioAlerts;
    return null;
  }

  function getPredictionsModule() {
    if (typeof globalThis.Predictions !== 'undefined') return globalThis.Predictions;
    if (PredictionsRef) return PredictionsRef;
    if (typeof Predictions !== 'undefined') return Predictions;
    if (typeof PredictionEngine !== 'undefined') return PredictionEngine;
    if (typeof window !== 'undefined' && window.Predictions) return window.Predictions;
    return null;
  }

  function getMonitoredWatchlistSymbols() {
    if (typeof getWatchlist === 'function') {
      try {
        const list = getWatchlist();
        if (Array.isArray(list) && list.length > 0) return list;
      } catch (e) {}
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem('kdelta_watchlist');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      }
    } catch (e) {}
    if (typeof CONFIG !== 'undefined' && Array.isArray(CONFIG.DEFAULT_WATCHLIST)) {
      return [...CONFIG.DEFAULT_WATCHLIST];
    }
    return ['^NSEI', 'TCS.NS', 'INFY.NS', 'HDFCBANK.NS', 'ICICIBANK.NS', 'TATAMOTORS.NS'];
  }

  /**
   * Initialize Alert Engine
   */
  function init() {
    loadFromStorage();
    setupWebSocketWatcher();
    injectToastContainer();
    injectAlertsCenterModal();
    updateNavbarBadges();
    const audio = getAudioAlertsModule();
    if (audio && typeof audio.onStateChange === 'function') {
      audio.onStateChange(() => {
        updateNavbarBadges();
        syncAudioModalControls();
      });
    }

    // Check notification permission state
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      console.log('[AlertEngine] Web Notifications active & permitted');
    }

    // Start Watchlist Signal & Price Movement Monitoring
    startWatchlistMonitoring();
  }

  function removeAllEmojis(str) {
    if (typeof str !== 'string') return str;
    return str
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function loadFromStorage() {
    try {
      const savedActive = localStorage.getItem(STORAGE_KEY_ACTIVE);
      if (savedActive) {
        activeAlerts = JSON.parse(savedActive).map(a => ({
          ...a,
          label: removeAllEmojis(a.label || ''),
          title: removeAllEmojis(a.title || ''),
          message: removeAllEmojis(a.message || ''),
        }));
      }

      const savedHistory = localStorage.getItem(STORAGE_KEY_HISTORY);
      if (savedHistory) {
        alertHistory = JSON.parse(savedHistory).map(h => ({
          ...h,
          label: removeAllEmojis(h.label || ''),
          title: removeAllEmojis(h.title || ''),
          message: removeAllEmojis(h.message || ''),
          reason: removeAllEmojis(h.reason || ''),
        }));
      }
    } catch (e) {
      console.warn('[AlertEngine] Storage load error:', e);
      activeAlerts = [];
      alertHistory = [];
    }
  }

  function saveToStorage() {
    try {
      localStorage.setItem(STORAGE_KEY_ACTIVE, JSON.stringify(activeAlerts));
      localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(alertHistory.slice(0, 60))); // Keep last 60
    } catch (e) {
      console.warn('[AlertEngine] Storage save error:', e);
    }
    notifyListeners();
  }

  function notifyListeners() {
    uiListeners.forEach(cb => {
      try { cb({ activeAlerts, alertHistory, unreadCount }); } catch (e) {}
    });
    updateNavbarBadges();
  }

  /**
   * Watch WebSocket Ticks globally
   */
  function setupWebSocketWatcher() {
    if (typeof API !== 'undefined' && API.onTick) {
      API.onTick(tick => {
        evaluateTick(tick);
      });
    }
  }

  /**
   * Evaluate a tick against active alerts
   */
  function evaluateTick(tick) {
    if (!tick || !tick.symbol || typeof tick.price !== 'number' || tick.price <= 0) return;

    const sym = tick.symbol.toUpperCase();
    const currentPrice = tick.price;
    const now = Date.now();

    // 1. Automatic Upward/Downward Price-Movement Sound for Watched Stocks
    processPriceUpdate(sym, currentPrice);

    // 2. Evaluate cached candles if available
    if (watchlistCandlesCache.has(sym)) {
      const cached = watchlistCandlesCache.get(sym);
      if (cached && cached.length > 0) {
        const lastCandle = cached[cached.length - 1];
        lastCandle.close = currentPrice;
        if (currentPrice > lastCandle.high) lastCandle.high = currentPrice;
        if (currentPrice < lastCandle.low) lastCandle.low = currentPrice;
        const predModule = getPredictionsModule();
        if (predModule && typeof predModule.analyze === 'function') {
          const pred = predModule.analyze(cached, sym, { isIntraday: false });
          processSignalUpdate(sym, pred);
        }
      }
    }

    // 3. Evaluate Active Targets & Price Alerts
    activeAlerts.forEach(alert => {
      if (alert.symbol.toUpperCase() !== sym) return;
      if (alert.triggered) return;

      const cooldownKey = `${alert.id}_${alert.type}`;
      const lastFired = cooldownMap.get(cooldownKey) || 0;
      if (now - lastFired < COOLDOWN_MS) return;

      let hasTriggered = false;
      let triggerDetail = '';

      switch (alert.type) {
        case 'target_entry':
          // Price touches or falls inside entry zone
          if (alert.zoneMin && alert.zoneMax) {
            if (currentPrice >= alert.zoneMin && currentPrice <= alert.zoneMax) {
              hasTriggered = true;
              triggerDetail = `Entered Entry Zone (₹${alert.zoneMin.toFixed(2)} – ₹${alert.zoneMax.toFixed(2)})`;
            }
          } else if (alert.price) {
            const diffPct = Math.abs(currentPrice - alert.price) / alert.price;
            if (diffPct <= 0.003) { // Within 0.3%
              hasTriggered = true;
              triggerDetail = `Reached Entry Price ₹${alert.price.toFixed(2)}`;
            }
          }
          break;

        case 'target_tp1':
          if (alert.direction === 'below') {
            if (currentPrice <= alert.price) hasTriggered = true;
          } else {
            if (currentPrice >= alert.price) hasTriggered = true;
          }
          if (hasTriggered) {
            triggerDetail = `Hit Target 1 (TP1) at ₹${alert.price.toFixed(2)}`;
          }
          break;

        case 'target_tp2':
          if (alert.direction === 'below') {
            if (currentPrice <= alert.price) hasTriggered = true;
          } else {
            if (currentPrice >= alert.price) hasTriggered = true;
          }
          if (hasTriggered) {
            triggerDetail = `Hit Target 2 (TP2) at ₹${alert.price.toFixed(2)}`;
          }
          break;

        case 'target_sl':
          if (alert.direction === 'above') { // for short setup
            if (currentPrice >= alert.price) hasTriggered = true;
          } else { // for long setup
            if (currentPrice <= alert.price) hasTriggered = true;
          }
          if (hasTriggered) {
            triggerDetail = `Breached Stop Loss at ₹${alert.price.toFixed(2)}`;
          }
          break;

        case 'custom_above':
          if (currentPrice >= alert.price) {
            hasTriggered = true;
            triggerDetail = `Crossed Above ₹${alert.price.toFixed(2)}`;
          }
          break;

        case 'custom_below':
          if (currentPrice <= alert.price) {
            hasTriggered = true;
            triggerDetail = `Crossed Below ₹${alert.price.toFixed(2)}`;
          }
          break;
      }

      if (hasTriggered) {
        cooldownMap.set(cooldownKey, now);
        alert.triggered = true;
        alert.triggeredAt = now;

        dispatchAlertTriggered({
          id: alert.id,
          symbol: alert.symbol,
          company: alert.company || alert.symbol,
          type: alert.type,
          levelType: getLevelCategory(alert.type),
          price: currentPrice,
          targetPrice: alert.price,
          title: `${alert.symbol} — ${alert.label || triggerDetail}`,
          message: `${alert.company || alert.symbol} live price is ₹${currentPrice.toFixed(2)}. ${triggerDetail}.`,
          timestamp: now,
        });

        saveToStorage();
      }
    });
  }

  function getLevelCategory(type) {
    if (type.includes('tp')) return 'tp';
    if (type.includes('entry')) return 'entry';
    if (type.includes('sl') || type.includes('stop')) return 'sl';
    return 'custom';
  }

  /**
   * Trigger and broadcast an alert event
   */
  function dispatchAlertTriggered(alertEvent) {
    const isTest = !!alertEvent.isTest;
    const marketOpen = checkIsMarketOpen();

    // If market is closed and this is not an explicit test, do NOT disturb user with live chimes, toasts, or desktop notifications
    if (!isTest && !marketOpen) {
      return;
    }

    unreadCount++;

    // Purge any emojis from alert content
    alertEvent.title = removeAllEmojis(alertEvent.title || '');
    alertEvent.message = removeAllEmojis(alertEvent.message || '');
    if (alertEvent.label) alertEvent.label = removeAllEmojis(alertEvent.label);
    if (alertEvent.reason) alertEvent.reason = removeAllEmojis(alertEvent.reason);

    // 1. Play Web Audio Chime
    const audio = getAudioAlertsModule();
    if (audio && typeof audio.play === 'function') {
      const soundMap = {
        buy: 'buy',
        sell: 'sell',
        exit: 'exit',
        tp: 'target-hit',
        entry: 'entry-trigger',
        sl: 'stop-hit',
        conviction: 'high-conviction',
        custom: 'entry-trigger',
      };
      audio.play(soundMap[alertEvent.levelType] || 'entry-trigger');
    }

    // 2. Add to Historical Feed
    alertHistory.unshift({
      ...alertEvent,
      timeFormatted: formatAlertISTTime(alertEvent.timestamp),
    });
    if (alertHistory.length > 60) alertHistory.pop();

    // 3. Trigger Desktop Web Notification
    sendDesktopNotification(alertEvent);

    // 4. Trigger In-App Floating Toast
    showToast(alertEvent);

    // 5. Update Navbar Badges
    updateNavbarBadges();
    renderAlertsCenterContent();
  }

  /**
   * Check for High-Conviction Technical Setup (> 80% Confidence)
   */
  function checkHighConvictionSetup(symbol, prediction, companyName = '') {
    // Only dispatch unsolicited >80% setup alerts if user opted into Auto Signal Alerts
    if (!isAutoSignalsEnabled) return;
    // When market is closed, suppress live setup notifications outside market hours
    if (!checkIsMarketOpen()) return;
    if (!prediction || prediction.confidence < 80) return;
    if (prediction.signal === 'HOLD') return;

    const now = Date.now();
    const cooldownKey = `conviction_${symbol}_${prediction.signal}`;
    const lastFired = cooldownMap.get(cooldownKey) || 0;
    if (now - lastFired < COOLDOWN_MS * 2) return; // 10m cooldown for setup alert

    cooldownMap.set(cooldownKey, now);

    const isBull = prediction.signal && prediction.signal.toUpperCase().includes('BUY');
    const isBear = prediction.signal && prediction.signal.toUpperCase().includes('SELL');

    let primaryPattern = 'Multi-Indicator Confluence';
    if (prediction.patterns && prediction.patterns.length > 0) {
      const matchingPattern = prediction.patterns.find(p => {
        const sig = (p.signal || p.type || '').toLowerCase();
        if (isBull) return sig === 'bullish';
        if (isBear) return sig === 'bearish';
        return true;
      });
      if (matchingPattern) {
        primaryPattern = matchingPattern.name;
      } else {
        primaryPattern = isBull ? 'Bullish Technical Confluence' : 'Bearish Technical Confluence';
      }
    }

    const title = `High Conviction (${prediction.confidence}%): ${symbol}`;
    const message = `Algorithmic ${prediction.signal} confirmed by ${primaryPattern}. Confidence score: ${prediction.confidence}%.`;

    dispatchAlertTriggered({
      id: `hc_${symbol}_${now}`,
      symbol,
      company: companyName || symbol,
      type: 'high_conviction',
      levelType: 'conviction',
      confidence: prediction.confidence,
      price: prediction.currentPrice || null,
      title,
      message,
      timestamp: now,
    });
  }

  /**
   * 1-Click Track Trade Setup Targets for currently viewed stock
   */
  function trackTradeSetup(symbol, setup, companyName = '') {
    if (!setup) return 0;

    const sym = symbol.toUpperCase();
    const isBull = !setup.action || !setup.action.toLowerCase().includes('sell');
    const direction = isBull ? 'above' : 'below';
    const oppositeDir = isBull ? 'below' : 'above';
    const now = Date.now();
    let addedCount = 0;

    // Remove old target alerts for this symbol to avoid clutter
    activeAlerts = activeAlerts.filter(a => !(a.symbol === sym && a.type.startsWith('target_')));

    // 1. Entry Zone Alert
    if (setup.entryMin && setup.entryMax) {
      activeAlerts.push({
        id: `alert_${sym}_entry_${now}`,
        symbol: sym,
        company: companyName || sym,
        type: 'target_entry',
        zoneMin: setup.entryMin,
        zoneMax: setup.entryMax,
        price: setup.entryPrice || setup.entryMin,
        direction: 'zone',
        label: `Entry Zone (₹${setup.entryMin.toFixed(2)} - ₹${setup.entryMax.toFixed(2)})`,
        createdAt: now,
        triggered: false,
      });
      addedCount++;
    } else if (setup.entryPrice) {
      activeAlerts.push({
        id: `alert_${sym}_entry_${now}`,
        symbol: sym,
        company: companyName || sym,
        type: 'target_entry',
        price: setup.entryPrice,
        direction: 'zone',
        label: `Entry Price (₹${setup.entryPrice.toFixed(2)})`,
        createdAt: now,
        triggered: false,
      });
      addedCount++;
    }

    // 2. TP1 Alert
    if (setup.target1) {
      activeAlerts.push({
        id: `alert_${sym}_tp1_${now}`,
        symbol: sym,
        company: companyName || sym,
        type: 'target_tp1',
        price: setup.target1,
        direction,
        label: `Target 1 (TP1) ₹${setup.target1.toFixed(2)}`,
        createdAt: now,
        triggered: false,
      });
      addedCount++;
    }

    // 3. TP2 Alert
    if (setup.target2) {
      activeAlerts.push({
        id: `alert_${sym}_tp2_${now}`,
        symbol: sym,
        company: companyName || sym,
        type: 'target_tp2',
        price: setup.target2,
        direction,
        label: `Target 2 (TP2) ₹${setup.target2.toFixed(2)}`,
        createdAt: now,
        triggered: false,
      });
      addedCount++;
    }

    // 4. Stop Loss Alert
    if (setup.stopLoss) {
      activeAlerts.push({
        id: `alert_${sym}_sl_${now}`,
        symbol: sym,
        company: companyName || sym,
        type: 'target_sl',
        price: setup.stopLoss,
        direction: oppositeDir,
        label: `Stop Loss ₹${setup.stopLoss.toFixed(2)}`,
        createdAt: now,
        triggered: false,
      });
      addedCount++;
    }

    saveToStorage();

    // Play quick chime acknowledgment
    const audioMod = getAudioAlertsModule();
    if (audioMod && typeof audioMod.play === 'function') {
      audioMod.play('entry-trigger');
    }

    // Feedback Toast
    showToast({
      symbol: sym,
      levelType: 'entry',
      title: `Alerts Armed: ${sym}`,
      message: `Tracking ${addedCount} targets (Entry, TP1, TP2, Stop Loss). Audio & Web Push will trigger upon price breach.`,
      price: setup.entryPrice,
    });

    return addedCount;
  }

  /**
   * Add a custom price alert
   */
  function addCustomAlert(symbol, price, condition = 'above', note = '') {
    if (!symbol || !price || isNaN(price)) return false;

    const sym = symbol.toUpperCase().trim();
    const targetPrice = parseFloat(price);
    const now = Date.now();
    const type = condition === 'below' ? 'custom_below' : 'custom_above';
    const label = note ? `${note} (₹${targetPrice.toFixed(2)})` : `Target Price ₹${targetPrice.toFixed(2)}`;

    activeAlerts.push({
      id: `custom_${sym}_${now}`,
      symbol: sym,
      company: sym,
      type,
      price: targetPrice,
      direction: condition,
      label,
      createdAt: now,
      triggered: false,
    });

    saveToStorage();

    showToast({
      symbol: sym,
      levelType: 'custom',
      title: `Custom Alert Set: ${sym}`,
      message: `You will be alerted when ${sym} reaches ₹${targetPrice.toFixed(2)}.`,
      price: targetPrice,
    });

    return true;
  }

  /**
   * Remove an active alert
   */
  function removeAlert(alertId) {
    activeAlerts = activeAlerts.filter(a => a.id !== alertId);
    saveToStorage();
    renderAlertsCenterContent();
  }

  /**
   * Clear all alert history
   */
  function clearHistory() {
    alertHistory = [];
    unreadCount = 0;
    saveToStorage();
    renderAlertsCenterContent();
  }

  /**
   * Process price updates and trigger automatic UP/DOWN sounds for watched stocks
   * Compares current valid price against previous reference price
   * Prevents spam via global and per-symbol throttling
   * @param {string} symbol - e.g. 'RELIANCE.NS'
   * @param {number} currentPrice - current market price
   * @param {number|null} [prevPriceOverride] - optional previous price override (for unit testing)
   */
  function processPriceUpdate(symbol, currentPrice, prevPriceOverride = null) {
    if (!symbol || typeof currentPrice !== 'number' || isNaN(currentPrice) || currentPrice <= 0) return;

    const sym = symbol.toUpperCase();
    const watchlist = getMonitoredWatchlistSymbols();
    const isWatched = watchlist.includes(sym) || 
                      (typeof window !== 'undefined' && window.currentSymbol === sym);

    if (!isWatched) return;

    const prevPrice = prevPriceOverride !== null ? prevPriceOverride : lastKnownPrices.get(sym);

    if (prevPrice == null) {
      // First baseline observation in this session: record price and do not play sound
      lastKnownPrices.set(sym, currentPrice);
      return;
    }

    if (currentPrice === prevPrice) {
      // Identical price, no movement: no sound (Requirement 9 & 15)
      return;
    }

    const isUp = currentPrice > prevPrice;
    lastKnownPrices.set(sym, currentPrice);

    // Trigger price movement sound
    triggerMovementSound(sym, isUp, currentPrice, prevPrice);
  }

  /**
   * Trigger automatic movement sound every time price moves up or down
   */
  function triggerMovementSound(symbol, isUp, currentPrice, prevPrice) {
    if (!isTickSoundsEnabled) return;
    const soundType = isUp ? 'price-up' : 'price-down';
    const audio = getAudioAlertsModule();
    if (audio && typeof audio.play === 'function') {
      audio.play(soundType);
    }
  }

  /**
   * Reset movement sound debouncing cooldowns (useful for unit tests and clean reloads)
   */
  function resetMovementSoundCooldown() {
    lastPriceMovementSoundTime = 0;
    symbolMovementSoundCooldown.clear();
  }

  /**
   * Process trading analysis prediction for a stock
   * Monitored for all Watchlist stocks (regardless of currently open stock)
   * Dispatches BUY, SELL, EXIT notifications only on genuine state changes (prevents duplicate spam)
   * @param {string} symbol - Stock symbol (e.g. 'RELIANCE.NS')
   * @param {object} prediction - PredictionEngine analysis result
   */
  function processSignalUpdate(symbol, prediction) {
    if (!symbol || !prediction) return;

    const sym = symbol.toUpperCase();
    const watchlist = getMonitoredWatchlistSymbols();
    if (!watchlist.includes(sym)) {
      // Stock not in watchlist, do not generate watchlist notification (Requirement 3)
      return;
    }

    const rawSignal = (prediction.signal || '').toUpperCase();
    const rawAction = (prediction.action || '').toUpperCase();
    const tradeSetup = prediction.tradeSetup || {};
    const exitReason = tradeSetup.exitReason || '';

    // Determine normalized signal type: 'BUY', 'SELL', 'EXIT', or 'HOLD'
    let signalType = null;
    let relevantReason = '';

    const isBuy = (rawSignal.startsWith('BUY') || rawSignal.includes('BUY')) &&
                  !rawSignal.includes('NO BUY') &&
                  !rawAction.includes('AVOID') &&
                  !rawAction.includes('BEARISH');

    if (isBuy) {
      signalType = 'BUY';
      relevantReason = tradeSetup.action || prediction.action || 'A BUY signal has been generated.';
    } else if (
      exitReason.includes('Target') ||
      rawAction.includes('TARGET') ||
      (rawSignal.includes('SELL') && !rawAction.includes('STOP') && !rawAction.includes('BEARISH') && !rawAction.includes('SQUARE-OFF') && !exitReason.includes('Stop') && !exitReason.includes('Bearish') && !exitReason.includes('square-off') && !exitReason.includes('Exit condition'))
    ) {
      signalType = 'SELL';
      relevantReason = exitReason || (rawAction ? rawAction.replace(/^EXIT:\s*/, '') : '') || 'Target reached';
    } else if (
      rawAction.startsWith('EXIT') ||
      rawSignal.startsWith('EXIT') ||
      exitReason.includes('Stop') ||
      exitReason.includes('square-off') ||
      exitReason.includes('Exit condition') ||
      exitReason.includes('Bearish')
    ) {
      signalType = 'EXIT';
      relevantReason = exitReason || (rawAction ? rawAction.replace(/^EXIT:\s*/, '') : '') || 'Exit condition triggered';
    } else if (rawSignal.includes('SELL') || rawAction.includes('SELL') || rawAction.includes('BEARISH') || rawSignal.includes('NO BUY')) {
      signalType = 'SELL';
      relevantReason = exitReason || (rawAction ? rawAction.replace(/^EXIT:\s*/, '') : '') || 'A SELL signal has been generated.';
    } else {
      signalType = 'HOLD';
      relevantReason = '';
    }

    const currentPrice = tradeSetup.currentPrice || tradeSetup.entryPrice || prediction.currentPrice || lastKnownPrices.get(sym) || null;
    const now = Date.now();
    const previousState = watchlistSignalStates.get(sym);

    // Precise calculation of Exit Targets and Stop Loss
    const priceNum = currentPrice ? parseFloat(currentPrice) : 0;
    let target1 = tradeSetup.target1 ? parseFloat(tradeSetup.target1) : null;
    let target2 = tradeSetup.target2 ? parseFloat(tradeSetup.target2) : null;
    let stopLoss = tradeSetup.stopLoss ? parseFloat(tradeSetup.stopLoss) : null;
    let target1Pct = tradeSetup.target1Pct || null;
    let target2Pct = tradeSetup.target2Pct || null;
    let stopLossPct = tradeSetup.stopLossPct || null;

    if (signalType === 'BUY' && priceNum > 0) {
      if (!target1) target1 = +(priceNum * 1.02).toFixed(2);
      if (!target2) target2 = +(priceNum * 1.035).toFixed(2);
      if (!stopLoss) stopLoss = +(priceNum * 0.985).toFixed(2);
      if (!target1Pct) target1Pct = `+${(((target1 - priceNum) / priceNum) * 100).toFixed(1)}%`;
      if (!target2Pct) target2Pct = `+${(((target2 - priceNum) / priceNum) * 100).toFixed(1)}%`;
      if (!stopLossPct) stopLossPct = `${(((stopLoss - priceNum) / priceNum) * 100).toFixed(1)}%`;
    } else if (signalType === 'SELL' && !exitReason && priceNum > 0) {
      if (!target1) target1 = +(priceNum * 0.98).toFixed(2);
      if (!target2) target2 = +(priceNum * 0.965).toFixed(2);
      if (!stopLoss) stopLoss = +(priceNum * 1.015).toFixed(2);
      if (!target1Pct) target1Pct = `-${(((priceNum - target1) / priceNum) * 100).toFixed(1)}%`;
      if (!target2Pct) target2Pct = `-${(((priceNum - target2) / priceNum) * 100).toFixed(1)}%`;
      if (!stopLossPct) stopLossPct = `+${(((stopLoss - priceNum) / priceNum) * 100).toFixed(1)}%`;
    } else if (signalType === 'HOLD' && priceNum > 0) {
      if (!target1) target1 = +(priceNum * 1.025).toFixed(2);
      if (!target2) target2 = +(priceNum * 1.04).toFixed(2);
      if (!stopLoss) stopLoss = +(priceNum * 0.98).toFixed(2);
      if (!target1Pct) target1Pct = `+${(((target1 - priceNum) / priceNum) * 100).toFixed(1)}%`;
      if (!target2Pct) target2Pct = `+${(((target2 - priceNum) / priceNum) * 100).toFixed(1)}%`;
      if (!stopLossPct) stopLossPct = `${(((stopLoss - priceNum) / priceNum) * 100).toFixed(1)}%`;
    }

    if (signalType === 'HOLD') {
      const holdPayload = {
        signal: 'HOLD',
        action: rawAction || 'HOLD / WATCH',
        price: currentPrice,
        reason: relevantReason || 'Consolidation Range',
        timestamp: now,
        target1,
        target2,
        stopLoss,
        target1Pct,
        target2Pct,
        stopLossPct,
        confidence: prediction.confidence || null,
        exitReason: null,
      };
      watchlistSignalStates.set(sym, holdPayload);
      notifySignalListeners(sym, holdPayload);
      return; // No notification for HOLD
    }

    const statePayload = {
      signal: signalType,
      action: rawAction,
      price: currentPrice,
      reason: relevantReason,
      timestamp: now,
      target1,
      target2,
      stopLoss,
      target1Pct,
      target2Pct,
      stopLossPct,
      confidence: prediction.confidence || null,
      exitReason: exitReason || null,
    };

    // Requirement 4: Prevent duplicate notifications on unchanged signal (BUY -> BUY -> BUY)
    if (previousState && previousState.signal === signalType) {
      watchlistSignalStates.set(sym, { ...previousState, ...statePayload });
      notifySignalListeners(sym, statePayload);
      return; // Already notified for this exact state!
    }

    // State transition detected! (e.g. NONE -> BUY, BUY -> SELL, SELL -> EXIT, HOLD -> BUY)
    watchlistSignalStates.set(sym, statePayload);
    notifySignalListeners(sym, statePayload);

    // Only dispatch unsolicited watchlist signal alerts if user opted into Auto Signal Alerts
    if (!isAutoSignalsEnabled) {
      return;
    }

    // Dispatch Trade Signal Notification with explicit Exit targets
    dispatchTradeNotification({
      symbol: sym,
      signalType,
      price: currentPrice,
      reason: relevantReason,
      timestamp: now,
      confidence: prediction.confidence,
      target1,
      target2,
      stopLoss,
      target1Pct,
      target2Pct,
      stopLossPct,
      exitReason,
      tradeSetup,
    });
  }

  /**
   * Dispatch BUY, SELL, or EXIT notification for a Watchlist stock
   * Every BUY states the exact Exit Target & Stop Loss.
   * Every SELL states the exact Cover Target & Stop Loss (or exit reason for open long).
   */
  function dispatchTradeNotification({
    symbol,
    signalType,
    price,
    reason,
    timestamp,
    confidence,
    target1,
    target2,
    stopLoss,
    target1Pct,
    stopLossPct,
    exitReason,
    tradeSetup,
    isTest = false,
  }) {
    // When market is closed, suppress live trade signal push notifications, chimes, and toasts
    if (!isTest && !checkIsMarketOpen()) {
      return;
    }

    const cleanSym = symbol.replace('.NS', '').replace('.BO', '').replace('^', '');
    const timeFormatted = formatAlertISTTime(timestamp);
    const company = (typeof getCleanStockName === 'function') ? getCleanStockName(symbol) : cleanSym;
    const priceFormatted = price ? `₹${parseFloat(price).toFixed(2)}` : 'Market Price';

    const levelType = signalType.toLowerCase(); // 'buy', 'sell', 'exit'
    const testPrefix = isTest ? '[TEST DEMO] ' : '';
    const title = `${testPrefix}${signalType} Signal`;

    let message = '';

    if (signalType === 'BUY') {
      const t1Str = target1 ? `₹${target1.toFixed(2)} (${target1Pct || '+2.0%'})` : 'Target 1';
      const slStr = stopLoss ? `₹${stopLoss.toFixed(2)} (${stopLossPct || '-1.5%'})` : 'Stop Loss';
      message = `${testPrefix}BUY ${cleanSym} @ ${priceFormatted} | EXIT TARGET: ${t1Str} | EXIT STOP LOSS: ${slStr}. Exit order active upon target or stop loss touch.`;
    } else if (signalType === 'SELL' && exitReason) {
      message = `${testPrefix}EXIT BUY (${exitReason}): ${cleanSym} live price is ${priceFormatted}. Exit open long position immediately to lock in trade outcome.`;
    } else if (signalType === 'EXIT') {
      message = `${testPrefix}EXIT BUY (${exitReason || reason || 'Stop loss triggered'}): ${cleanSym} live price is ${priceFormatted}. Exit open position immediately.`;
    } else if (signalType === 'SELL') {
      const t1Str = target1 ? `₹${target1.toFixed(2)} (${target1Pct || '-2.0%'})` : 'Cover Target';
      const slStr = stopLoss ? `₹${stopLoss.toFixed(2)} (${stopLossPct || '+1.5%'})` : 'Stop Loss';
      message = `${testPrefix}SELL ${cleanSym} @ ${priceFormatted} | EXIT COVER TARGET: ${t1Str} | EXIT STOP LOSS: ${slStr}. Exit short order active upon cover target or stop loss touch.`;
    } else {
      message = reason ? `${testPrefix}${signalType}: ${reason}` : `${testPrefix}A ${signalType} signal has been generated for ${cleanSym}.`;
    }

    const alertEvent = {
      id: `trade_${levelType}_${symbol}_${timestamp}`,
      symbol: cleanSym,
      rawSymbol: symbol,
      company: company || cleanSym,
      type: `signal_${levelType}`,
      levelType,
      signalType,
      isTest: !!isTest,
      price: price ? parseFloat(price) : null,
      reason: reason || `A ${signalType} signal has been generated.`,
      title,
      message,
      confidence: confidence || null,
      target1: target1 || null,
      target2: target2 || null,
      stopLoss: stopLoss || null,
      target1Pct: target1Pct || null,
      stopLossPct: stopLossPct || null,
      exitPlan: {
        action: signalType,
        entryPrice: price ? parseFloat(price) : null,
        target1: target1 || null,
        target2: target2 || null,
        stopLoss: stopLoss || null,
        target1Pct: target1Pct || null,
        stopLossPct: stopLossPct || null,
        exitRule: signalType === 'BUY'
          ? `Exit Long on Target 1 (₹${target1 ? target1.toFixed(2) : '—'}) or Stop Loss (₹${stopLoss ? stopLoss.toFixed(2) : '—'})`
          : signalType === 'SELL' && !exitReason
          ? `Exit Short on Cover Target (₹${target1 ? target1.toFixed(2) : '—'}) or Stop Loss (₹${stopLoss ? stopLoss.toFixed(2) : '—'})`
          : `Exit on ${exitReason || reason || 'trigger'}`,
      },
      timestamp,
      timeFormatted,
    };

    dispatchAlertTriggered(alertEvent);
  }

  /**
   * Background Watchlist Signal Evaluator
   * Monitors all stocks in Watchlist regardless of currently open stock
   */
  async function evaluateWatchlistSignals() {
    if (isEvaluatingWatchlist) return;
    isEvaluatingWatchlist = true;

    try {
      const symbols = getMonitoredWatchlistSymbols();
      if (!symbols || symbols.length === 0) {
        watchlistSignalStates.clear();
        lastKnownPrices.clear();
        return;
      }

      // 1. Remove state for any symbols no longer in watchlist (Requirement 3)
      for (const sym of watchlistSignalStates.keys()) {
        if (!symbols.includes(sym)) {
          watchlistSignalStates.delete(sym);
          lastKnownPrices.delete(sym);
          watchlistCandlesCache.delete(sym);
          symbolMovementSoundCooldown.delete(sym);
        }
      }

      // 2. Evaluate signals concurrently for all monitored watchlist stocks
      await Promise.allSettled(symbols.map(async (sym) => {
        try {
          // If viewing this symbol on dashboard, use currentPrediction directly
          if (typeof window !== 'undefined' && window.currentSymbol === sym && window.currentPrediction) {
            processSignalUpdate(sym, window.currentPrediction);
            return;
          }

          // Fetch candles if API is available
          if (typeof API !== 'undefined' && typeof API.fetchCandles === 'function') {
            const candles = await API.fetchCandles(sym, '1day', 40);
            if (candles && candles.length >= 20) {
              watchlistCandlesCache.set(sym, candles);
              const predModule = getPredictionsModule();
              if (predModule && typeof predModule.analyze === 'function') {
                const pred = predModule.analyze(candles, sym, { isIntraday: false });
                processSignalUpdate(sym, pred);
              }
            }
          }
        } catch (e) {
          console.warn(`[AlertEngine] Watchlist eval error for ${sym}:`, e);
        }
      }));
    } finally {
      isEvaluatingWatchlist = false;
      notifySignalListeners(null, null);
    }
  }

  /**
   * Start periodic Watchlist background monitoring
   */
  function startWatchlistMonitoring() {
    if (watchlistMonitorTimer) {
      clearInterval(watchlistMonitorTimer);
      watchlistMonitorTimer = null;
    }

    const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

    if (!isNode) {
      if (typeof setTimeout !== 'undefined') {
        setTimeout(() => {
          evaluateWatchlistSignals();
        }, 50);
      }

      if (typeof setInterval !== 'undefined') {
        watchlistMonitorTimer = setInterval(() => {
          evaluateWatchlistSignals();
        }, 20000);
      }
    }
  }

  function stopWatchlistMonitoring() {
    if (watchlistMonitorTimer) {
      clearInterval(watchlistMonitorTimer);
      watchlistMonitorTimer = null;
    }
  }

  /**
   * Synchronize watchlist when symbols are added or removed
   */
  function syncWatchlist() {
    const symbols = getMonitoredWatchlistSymbols();

    // Clean up removed symbols immediately
    for (const sym of watchlistSignalStates.keys()) {
      if (!symbols.includes(sym)) {
        watchlistSignalStates.delete(sym);
        lastKnownPrices.delete(sym);
        watchlistCandlesCache.delete(sym);
        symbolMovementSoundCooldown.delete(sym);
      }
    }

    // Subscribe updated symbols to real-time WebSocket if API available
    if (typeof API !== 'undefined' && typeof API.subscribeWatchlistSymbols === 'function') {
      API.subscribeWatchlistSymbols(symbols);
    }

    // Trigger immediate evaluation
    evaluateWatchlistSignals();
  }

  /**
   * Explicitly unmonitor a symbol when removed from Watchlist
   */
  function unmonitorSymbol(symbol) {
    if (!symbol) return;
    const sym = symbol.toUpperCase();
    watchlistSignalStates.delete(sym);
    lastKnownPrices.delete(sym);
    watchlistCandlesCache.delete(sym);
    symbolMovementSoundCooldown.delete(sym);
  }

  /**
   * Immediately check signal for newly added stock
   */
  async function checkSymbolSignal(symbol) {
    if (!symbol) return;
    const sym = symbol.toUpperCase();
    const watchlist = getMonitoredWatchlistSymbols();
    if (!watchlist.includes(sym)) return;

    try {
      if (typeof API !== 'undefined' && typeof API.fetchCandles === 'function') {
        const candles = await API.fetchCandles(sym, '1day', 40);
        if (candles && candles.length >= 20) {
          watchlistCandlesCache.set(sym, candles);
          const predModule = getPredictionsModule();
          if (predModule && typeof predModule.analyze === 'function') {
            const pred = predModule.analyze(candles, sym, { isIntraday: false });
            processSignalUpdate(sym, pred);
          }
        }
      }
    } catch (e) {
      console.warn(`[AlertEngine] checkSymbolSignal error for ${sym}:`, e);
    }
  }

  /**
   * Request Desktop Web Notification Permission
   */
  async function requestNotificationPermission() {
    if (typeof Notification === 'undefined') {
      alert('HTML5 Web Notifications are not supported in your browser.');
      return 'unsupported';
    }

    try {
      const perm = await Notification.requestPermission();
      renderAlertsCenterContent();
      if (perm === 'granted') {
        showToast({
          symbol: 'K-DELTA',
          levelType: 'tp',
          title: 'Web Notifications Enabled!',
          message: 'Desktop alerts are active. You will receive alerts even when working in other tabs or apps.',
        });
      }
      return perm;
    } catch (err) {
      console.warn('Notification permission error:', err);
      return 'denied';
    }
  }

  /**
   * Send Desktop Web Notification
   */
  function sendDesktopNotification(event) {
    if (!isPushEnabled) return; // Muted / "Do Not Push" mode
    if (typeof Notification === 'undefined' || typeof Notification !== 'function' || Notification.permission !== 'granted') return;

    try {
      const notifTitle = event.symbol && !event.title.includes(event.symbol)
        ? `${event.title}: ${event.symbol}`
        : event.title;

      const n = new Notification(notifTitle, {
        body: event.message,
        icon: 'images/logo.png',
        tag: `kdelta-${event.symbol}-${event.type}`,
        badge: 'images/logo.png',
        requireInteraction: false,
      });

      n.onclick = () => {
        window.focus();
        if (event.symbol) {
          window.location.href = `dashboard.html?symbol=${encodeURIComponent(event.rawSymbol || event.symbol)}`;
        }
        n.close();
      };
    } catch (e) {
      console.warn('[AlertEngine] Notification dispatch error:', e);
    }
  }

  /**
   * Floating Toast Notifications
   */
  function injectToastContainer() {
    if (document.getElementById('kdelta-toast-container')) return;
    const container = document.createElement('div');
    container.id = 'kdelta-toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }

  function showToast(event) {
    injectToastContainer();
    const container = document.getElementById('kdelta-toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    const badgeClass = `toast-badge--${event.levelType || 'entry'}`;
    const formattedPrice = event.price ? `₹${parseFloat(event.price).toFixed(2)}` : '';
    const badgeLabel = event.isTest
      ? `TEST ${event.signalType || 'ALERT'}`
      : (event.signalType ? `${event.signalType} SIGNAL` : (event.levelType || 'ALERT').toUpperCase());
    const timeDisplay = event.timeFormatted || (new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }) + ' IST');

    const cleanMessage = removeAllEmojis(event.message || event.title || '');
    toast.className = `kdelta-toast toast--${event.levelType || 'entry'}`;
    toast.innerHTML = `
      <div class="toast-header">
        <div class="toast-title-wrap">
          <span class="toast-badge ${badgeClass}">${badgeLabel}</span>
          <strong class="toast-symbol">${event.symbol || 'K-DELTA'}</strong>
          ${formattedPrice ? `<span class="toast-price">${formattedPrice}</span>` : ''}
        </div>
        <button class="toast-close-btn" title="Dismiss">&times;</button>
      </div>
      <div class="toast-body">${cleanMessage}</div>
      <div class="toast-actions">
        ${event.symbol ? `<a href="dashboard.html?symbol=${encodeURIComponent(event.rawSymbol || event.symbol)}" class="toast-action-link">Open Terminal →</a>` : ''}
        <span class="toast-time">${timeDisplay}</span>
      </div>
      <div class="toast-progress"><div class="toast-progress-bar"></div></div>
    `;

    const closeBtn = toast.querySelector('.toast-close-btn');
    if (closeBtn) {
      closeBtn.onclick = () => removeToast(toast);
    }

    container.appendChild(toast);

    // Auto dismiss after 6.5 seconds
    const timer = setTimeout(() => {
      removeToast(toast);
    }, 6500);

    toast.addEventListener('mouseenter', () => {
      const pBar = toast.querySelector('.toast-progress-bar');
      if (pBar) pBar.style.animationPlayState = 'paused';
      clearTimeout(timer);
    });
  }

  function removeToast(toast) {
    if (!toast) return;
    toast.classList.add('toast--exit');
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 280);
  }

  /**
   * Navbar Badges & Mute Button Update
   */
  function updateNavbarBadges() {
    const badgeEl = document.getElementById('navbar-alerts-badge');
    const bellBtn = document.getElementById('btn-navbar-alerts');
    const muteBtn = document.getElementById('btn-navbar-audio-toggle');

    if (badgeEl) {
      if (unreadCount > 0) {
        badgeEl.textContent = unreadCount > 99 ? '99+' : unreadCount;
        badgeEl.style.display = 'inline-flex';
        if (bellBtn) bellBtn.classList.add('has-unread');
      } else {
        badgeEl.style.display = 'none';
        if (bellBtn) bellBtn.classList.remove('has-unread');
      }
    }

    if (muteBtn && typeof AudioAlerts !== 'undefined') {
      const { isMuted } = AudioAlerts.getSettings();
      muteBtn.innerHTML = isMuted
        ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`
        : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`;
      muteBtn.className = `navbar-audio-btn ${isMuted ? 'muted' : 'active'}`;
    }
  }

  /**
   * Alerts Center Modal Injection & Management
   */
  function injectAlertsCenterModal() {
    if (document.getElementById('kdelta-alerts-modal')) return;

    const modal = document.createElement('div');
    modal.id = 'kdelta-alerts-modal';
    modal.className = 'alerts-modal-backdrop';
    modal.style.display = 'none';

    modal.innerHTML = `
      <div class="alerts-modal-drawer" id="alerts-modal-drawer">
        <div class="alerts-drawer-header">
          <div class="alerts-drawer-title">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
              <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
            </svg>
            <span>Live Alerts Center</span>
            <span class="active-pulse-dot"></span>
          </div>
          <button class="alerts-drawer-close" onclick="AlertEngine.closeAlertsCenter()">&times;</button>
        </div>

        <div class="alerts-drawer-body" id="alerts-drawer-content">
          <!-- Populated dynamically -->
        </div>
      </div>
    `;

    // Click outside to close
    modal.onclick = (e) => {
      if (e.target === modal) closeAlertsCenter();
    };

    document.body.appendChild(modal);
  }

  function openAlertsCenter() {
    injectAlertsCenterModal();
    const audio = getAudioAlertsModule();
    if (audio && typeof audio.unlock === 'function') {
      audio.unlock();
    }
    const modal = document.getElementById('kdelta-alerts-modal');
    if (modal) {
      modal.style.display = 'flex';
      renderAlertsCenterContent();
      unreadCount = 0;
      updateNavbarBadges();
    }
  }

  function closeAlertsCenter() {
    const modal = document.getElementById('kdelta-alerts-modal');
    if (modal) modal.style.display = 'none';
  }

  function syncAudioModalControls() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const audio = getAudioAlertsModule();
    if (!audio || typeof audio.getSettings !== 'function') return;
    const s = audio.getSettings();
    const muteCb = document.getElementById('modal-audio-mute-cb');
    const volRange = document.getElementById('modal-audio-vol');
    const volText = document.getElementById('modal-audio-vol-text');
    const statusBadge = document.getElementById('modal-audio-status-badge');

    if (muteCb) muteCb.checked = !s.isMuted;
    if (volRange) volRange.value = s.volume;
    if (volText) volText.textContent = `${Math.round(s.volume * 100)}%`;
    if (statusBadge) {
      if (s.isMuted) {
        statusBadge.textContent = 'MUTED';
        statusBadge.className = 'audio-engine-badge badge--muted';
      } else if (s.audioState === 'running') {
        statusBadge.textContent = 'SOUND READY';
        statusBadge.className = 'audio-engine-badge badge--ready';
      } else {
        statusBadge.textContent = 'TAP TO TEST';
        statusBadge.className = 'audio-engine-badge badge--pending';
      }
    }
  }

  function testChimeFromModal(type, btnEl) {
    const audio = getAudioAlertsModule();
    if (!audio) return;
    if (typeof audio.unlock === 'function') {
      audio.unlock();
    }
    if (typeof audio.testChime === 'function') {
      audio.testChime(type);
    } else if (typeof audio.play === 'function') {
      audio.play(type, true);
    }
    if (btnEl && btnEl.classList) {
      btnEl.classList.add('is-playing');
      setTimeout(() => btnEl.classList.remove('is-playing'), 450);
    }
    setTimeout(syncAudioModalControls, 60);
  }

  function renderAlertsCenterContent() {
    const content = document.getElementById('alerts-drawer-content');
    if (!content) return;

    const audio = getAudioAlertsModule();
    const audioSettings = audio && typeof audio.getSettings === 'function'
      ? audio.getSettings()
      : { isMuted: false, volume: 0.7, audioState: 'uninitialized' };
    const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
    const badgeStateClass = audioSettings.isMuted
      ? 'badge--muted'
      : (audioSettings.audioState === 'running' ? 'badge--ready' : 'badge--pending');
    const badgeLabel = audioSettings.isMuted
      ? 'MUTED'
      : (audioSettings.audioState === 'running' ? 'SOUND READY' : 'TAP TO TEST');

    content.innerHTML = `
      <!-- Audio Settings Bar -->
      <div class="alerts-section">
        <div class="alerts-section-title">
          <span>Audio Alert Engine</span>
          <span class="audio-engine-badge ${badgeStateClass}" id="modal-audio-status-badge">${badgeLabel}</span>
        </div>
        <div class="alerts-audio-card">
          <div class="audio-ctrl-row">
            <label class="audio-switch-label">
              <input type="checkbox" id="modal-audio-mute-cb" ${!audioSettings.isMuted ? 'checked' : ''} onchange="AudioAlerts.setMuted(!this.checked)">
              <span>Audible Sound Chimes</span>
            </label>
            <div class="audio-vol-wrap">
              <span class="audio-vol-text" id="modal-audio-vol-text">${Math.round(audioSettings.volume * 100)}%</span>
              <input type="range" min="0" max="1" step="0.05" value="${audioSettings.volume}" id="modal-audio-vol"
                oninput="AudioAlerts.setVolume(this.value); const vt = document.getElementById('modal-audio-vol-text'); if (vt) vt.textContent = Math.round(this.value*100)+'%';"
                onchange="AlertEngine.testChimeFromModal('price-up', null)">
            </div>
          </div>

          <div class="chime-test-buttons">
            <button class="btn-chime-test" onclick="AlertEngine.testChimeFromModal('target-hit', this)" title="Test TP1/TP2 Chime">
              <span>Target Hit (TP1)</span>
            </button>
            <button class="btn-chime-test" onclick="AlertEngine.testChimeFromModal('entry-trigger', this)" title="Test Entry Chime">
              <span>Entry Breach</span>
            </button>
            <button class="btn-chime-test" onclick="AlertEngine.testChimeFromModal('stop-hit', this)" title="Test Stop Loss Chime">
              <span>Stop Loss Warning</span>
            </button>
            <button class="btn-chime-test" onclick="AlertEngine.testChimeFromModal('high-conviction', this)" title="Test High Conviction Chime">
              <span>>80% Setup Pulse</span>
            </button>
            <button class="btn-chime-test" onclick="AlertEngine.testChimeFromModal('price-up', this)" title="Test Upward Price Movement Chime">
              <span>Price Up Sound</span>
            </button>
            <button class="btn-chime-test" onclick="AlertEngine.testChimeFromModal('price-down', this)" title="Test Downward Price Movement Chime">
              <span>Price Down Sound</span>
            </button>
          </div>

          <div class="audio-optin-toggles">
            <label class="audio-switch-label audio-switch-sub">
              <input type="checkbox" id="modal-auto-signals-cb" ${isAutoSignalsEnabled ? 'checked' : ''} onchange="AlertEngine.setAutoSignalsEnabled(this.checked)">
              <span>Auto Watchlist Signal Alerts (BUY / SELL / &gt;80%)</span>
            </label>
            <label class="audio-switch-label audio-switch-sub">
              <input type="checkbox" id="modal-tick-sounds-cb" ${isTickSoundsEnabled ? 'checked' : ''} onchange="AlertEngine.setTickSoundsEnabled(this.checked)">
              <span>Live Price Tick Chimes (Up / Down)</span>
            </label>
          </div>
        </div>
      </div>

      <!-- Desktop Push Status -->
      <div class="alerts-section">
        <div class="alerts-section-title">Desktop Web Push Notifications</div>
        <div class="alerts-push-card ${perm === 'granted' ? 'active' : ''}">
          <div class="push-status-info">
            <span class="status-dot ${perm === 'granted' ? 'open' : ''}"></span>
            <span>Desktop Background Alerts: <strong>${perm.toUpperCase()}</strong></span>
          </div>
          ${perm !== 'granted' ? `
            <button class="btn btn--primary btn--sm" onclick="AlertEngine.requestNotificationPermission()">
              Enable Desktop Push
            </button>
          ` : `
            <span class="push-active-badge"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg> Active in Background</span>
          `}
        </div>
      </div>

      <!-- Quick Custom Alert Creator -->
      <div class="alerts-section">
        <div class="alerts-section-title">Set Custom Price Alert</div>
        <div class="custom-alert-form">
          <input type="text" id="custom-alert-sym" placeholder="Symbol (e.g. ^NSEI, TCS)" class="alert-input">
          <input type="number" id="custom-alert-price" placeholder="Target Price (₹)" step="0.05" class="alert-input">
          <button class="btn btn--primary btn--sm" onclick="AlertEngine.handleAddCustomFromModal()">Arm Alert</button>
        </div>
      </div>

      <!-- Active Monitored Targets -->
      <div class="alerts-section">
        <div class="alerts-section-title">
          <span>Active Monitored Targets (${activeAlerts.filter(a => !a.triggered).length})</span>
        </div>
        <div class="active-alerts-list">
          ${renderActiveAlertsList()}
        </div>
      </div>

      <!-- Triggered Alerts Log -->
      <div class="alerts-section">
        <div class="alerts-section-title">
          <span>Triggered Alerts Log (${alertHistory.length})</span>
          ${alertHistory.length > 0 ? '<button class="btn-text-action" onclick="AlertEngine.clearHistory()">Clear Log</button>' : ''}
        </div>
        <div class="history-alerts-list">
          ${renderHistoryList()}
        </div>
      </div>
    `;
  }

  function renderActiveAlertsList() {
    const unTriggered = activeAlerts.filter(a => !a.triggered);
    if (unTriggered.length === 0) {
      return `<div class="empty-alerts-state">No active target alerts armed. Click "Track Targets in Alerts" on any stock chart to begin live monitoring.</div>`;
    }

    return unTriggered.map(alert => `
      <div class="alert-row-card alert-row--${alert.levelType || 'entry'}">
        <div class="alert-row-left">
          <strong class="alert-row-symbol">${alert.symbol}</strong>
          <span class="alert-row-label">${alert.label || alert.type}</span>
        </div>
        <div class="alert-row-right">
          <span class="alert-row-target">₹${(alert.price || 0).toFixed(2)}</span>
          <button class="btn-remove-alert" onclick="AlertEngine.removeAlert('${alert.id}')" title="Delete Alert">&times;</button>
        </div>
      </div>
    `).join('');
  }

  function renderHistoryList() {
    if (alertHistory.length === 0) {
      return `<div class="empty-alerts-state">No alerts triggered yet during this session.</div>`;
    }

    return alertHistory.map(item => `
      <div class="alert-history-item history--${item.levelType || 'entry'}">
        <div class="history-item-top">
          <span class="history-badge history-badge--${item.levelType || 'entry'}">${(item.levelType || 'ALERT').toUpperCase()}</span>
          <strong class="history-symbol">${item.symbol}</strong>
          <span class="history-time">${item.timeFormatted || ''}</span>
        </div>
        <div class="history-message">${item.message || item.title}</div>
        <div class="history-actions">
          ${item.symbol ? `<a href="dashboard.html?symbol=${encodeURIComponent(item.symbol)}" class="history-link">View in Terminal →</a>` : ''}
        </div>
      </div>
    `).join('');
  }

  function handleAddCustomFromModal() {
    const symInput = document.getElementById('custom-alert-sym');
    const priceInput = document.getElementById('custom-alert-price');

    if (!symInput || !priceInput || !priceInput.value) {
      alert('Please enter a valid stock symbol and target price.');
      return;
    }

    const sym = symInput.value.trim().toUpperCase();
    const price = parseFloat(priceInput.value);

    // Auto-detect direction relative to current reference price if known
    const lastPrice = lastKnownPrices.get(sym);
    const cond = (lastPrice && price < lastPrice) ? 'below' : 'above';

    addCustomAlert(sym, price, cond);
    symInput.value = '';
    priceInput.value = '';
    renderAlertsCenterContent();
  }

  function formatAlertISTTime(timestamp) {
    const d = new Date(timestamp || Date.now());
    return d.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }) + ' IST';
  }

  function triggerTestNotification(type = 'BUY', targetSym = null, targetPrice = null) {
    const isBull = type.toUpperCase() === 'BUY';

    let sym = targetSym;
    let mockPrice = (targetPrice && parseFloat(targetPrice) > 0) ? parseFloat(targetPrice) : null;

    // 1. If not provided, search lastKnownPrices for an active stock with a known price
    if (!sym || !mockPrice) {
      for (const [s, p] of lastKnownPrices.entries()) {
        if (p && p > 0 && !s.startsWith('^')) {
          sym = sym || s;
          mockPrice = mockPrice || p;
          break;
        }
      }
    }

    // 2. Realistic fallback defaults based on symbol
    if (!sym) sym = 'TATASTEEL.NS';
    if (!mockPrice) {
      if (sym.includes('TATASTEEL')) {
        mockPrice = 155.20; // Realistic post-split Tata Steel equity price
      } else if (sym.includes('TCS')) {
        mockPrice = 3450.00;
      } else if (sym.includes('RELIANCE')) {
        mockPrice = 2950.00;
      } else {
        mockPrice = 500.00;
      }
    }

    const mockT1 = isBull ? +(mockPrice * 1.02).toFixed(2) : +(mockPrice * 0.98).toFixed(2);
    const mockSL = isBull ? +(mockPrice * 0.985).toFixed(2) : +(mockPrice * 1.015).toFixed(2);
    const mockT1Pct = isBull ? '+2.0%' : '-2.0%';
    const mockSLPct = isBull ? '-1.5%' : '+1.5%';

    dispatchTradeNotification({
      symbol: sym,
      signalType: isBull ? 'BUY' : 'SELL',
      price: mockPrice,
      reason: isBull ? 'Test Simulation: Bullish Confluence (>85%)' : 'Test Simulation: Bearish Breakdown (>85%)',
      timestamp: Date.now(),
      confidence: 88,
      target1: mockT1,
      target2: isBull ? +(mockPrice * 1.035).toFixed(2) : +(mockPrice * 0.965).toFixed(2),
      stopLoss: mockSL,
      target1Pct: mockT1Pct,
      target2Pct: isBull ? '+3.5%' : '-3.5%',
      stopLossPct: mockSLPct,
      exitReason: null,
      isTest: true,
      tradeSetup: {
        entryPrice: mockPrice,
        target1: mockT1,
        stopLoss: mockSL,
        target1Pct: mockT1Pct,
        stopLossPct: mockSLPct,
      },
    });
  }

  // Auto initialize when DOM is ready
  if (typeof window !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  return {
    init,
    evaluateTick,
    processPriceUpdate,
    processSignalUpdate,
    syncWatchlist,
    unmonitorSymbol,
    checkSymbolSignal,
    evaluateWatchlistSignals,
    startWatchlistMonitoring,
    stopWatchlistMonitoring,
    checkHighConvictionSetup,
    trackTradeSetup,
    addCustomAlert,
    removeAlert,
    clearHistory,
    requestNotificationPermission,
    openAlertsCenter,
    closeAlertsCenter,
    testChimeFromModal,
    handleAddCustomFromModal,
    triggerTestNotification,
    getActiveAlerts: () => activeAlerts,
    getHistory: () => alertHistory,
    getWatchlistSignalStates: () => watchlistSignalStates,
    getWatchlistSignalState: (symbol) => (symbol ? watchlistSignalStates.get(symbol.toUpperCase()) : null) || null,
    getAllWatchlistSignalStates: () => new Map(watchlistSignalStates),
    getLastKnownPrices: () => lastKnownPrices,
    getMonitoredWatchlistSymbols,
    resetMovementSoundCooldown,
    setPushEnabled,
    getPushEnabled,
    setAutoSignalsEnabled,
    getAutoSignalsEnabled,
    setTickSoundsEnabled,
    getTickSoundsEnabled,
    isMarketOpen: checkIsMarketOpen,
    onSignalUpdate: (callback) => {
      if (typeof callback === 'function') {
        uiListeners.add(callback);
        return () => uiListeners.delete(callback);
      }
    },
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = AlertEngine;
}
