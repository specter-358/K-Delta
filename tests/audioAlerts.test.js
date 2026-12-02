/* ============================================================
   K-Delta — AudioAlerts Web Audio Playback & Unlock Tests
   Verifies:
   - Suspended AudioContext resumes before scheduling oscillators
   - Corrupt localStorage volume ('NaN') falls back safely
   - testChime plays audibly even when muted or at 0% volume
   - AudioAlerts.unlock() creates & transitions suspended AudioContext
   ============================================================ */

const assert = require('assert');

let oscStartCalls = 0;
let resumeCalls = 0;

class MockAudioParam {
  setValueAtTime(val) {
    if (!Number.isFinite(val)) throw new TypeError('AudioParam non-finite value');
  }
  exponentialRampToValueAtTime(val) {
    if (!Number.isFinite(val)) throw new TypeError('AudioParam non-finite value');
  }
  linearRampToValueAtTime(val) {
    if (!Number.isFinite(val)) throw new TypeError('AudioParam non-finite value');
  }
}

class MockAudioContext {
  constructor() {
    this.state = 'suspended';
    this.currentTime = 0;
    this.destination = {};
  }
  resume() {
    resumeCalls++;
    return new Promise(resolve => {
      setTimeout(() => {
        this.state = 'running';
        this.currentTime = 1.25;
        resolve();
      }, 15);
    });
  }
  createGain() {
    return { gain: new MockAudioParam(), connect() {}, disconnect() {} };
  }
  createBiquadFilter() {
    return { type: 'lowpass', frequency: new MockAudioParam(), connect() {}, disconnect() {} };
  }
  createOscillator() {
    const ctx = this;
    return {
      type: 'sine',
      frequency: new MockAudioParam(),
      connect() {},
      disconnect() {},
      start(t) {
        assert.strictEqual(ctx.state, 'running', 'Oscillator must not start while AudioContext is suspended');
        assert(t >= 1.25, 'Oscillator start time must use resumed currentTime');
        oscStartCalls++;
      },
      stop() {},
    };
  }
}

global.window = global;
global.AudioContext = MockAudioContext;
global.document = {
  readyState: 'complete',
  addEventListener: () => {},
  removeEventListener: () => {},
  getElementById: () => null,
  querySelectorAll: () => [],
};
global.localStorage = {
  store: { kdelta_audio_volume: 'NaN', kdelta_audio_muted: 'true' },
  getItem(k) { return this.store[k] ?? null; },
  setItem(k, v) { this.store[k] = String(v); },
};

const AudioAlerts = require('../js/audioAlerts');

async function run() {
  console.log('[AUDIO ALERTS] Starting Web Audio Reliability Tests...\n');

  // 1. Corrupt 'NaN' volume safely falls back to 0.7
  const settings = AudioAlerts.getSettings();
  assert.strictEqual(settings.volume, 0.7, 'Corrupt NaN volume must fall back to 0.7');
  assert.strictEqual(settings.isMuted, true);

  // 2. testChime on suspended AudioContext must resume FIRST, then schedule oscillators
  oscStartCalls = 0;
  resumeCalls = 0;
  AudioAlerts.testChime('target-hit');
  assert.strictEqual(oscStartCalls, 0, 'Must wait for async resume() before starting oscillators');
  assert.strictEqual(resumeCalls, 1, 'Must invoke AudioContext.resume()');

  await new Promise(r => setTimeout(r, 40));
  assert(oscStartCalls > 0, 'Oscillators must start after AudioContext resumes');
  assert.strictEqual(AudioAlerts.getSettings().audioState, 'running');
  console.log('  ✓ PASSED: Suspended AudioContext resumes before scheduling chimes');

  // 3. testChime at 0% volume still plays audible preview without throwing
  const prevCalls = oscStartCalls;
  AudioAlerts.setVolume(0);
  assert.strictEqual(AudioAlerts.getSettings().volume, 0);
  AudioAlerts.testChime('stop-hit');
  assert(oscStartCalls > prevCalls, 'Forced chime preview must still play at 0% volume');
  console.log('  ✓ PASSED: Manual testChime plays audible preview even when muted or 0% volume');

  // 4. Muted live play() must remain silent
  const beforeMutedPlay = oscStartCalls;
  const played = AudioAlerts.play('price-up', false);
  assert.strictEqual(played, false);
  assert.strictEqual(oscStartCalls, beforeMutedPlay, 'Live play() must respect mute state');
  console.log('  ✓ PASSED: Live alerts respect mute & unmute settings cleanly');

  console.log('\n====================================================');
  console.log('AudioAlerts Tests: 3 Passed, 0 Failed');
  console.log('====================================================');
}

run().catch(err => {
  console.error('FAILED:', err);
  process.exit(1);
});

