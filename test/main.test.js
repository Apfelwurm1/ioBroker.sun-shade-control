'use strict';

const assert = require('assert');
const Module = require('module');

function loadWithMocks() {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'suncalc') {
      return {
        getPosition: () => ({ azimuth: 0, altitude: Math.PI / 4 }),
        getTimes: (d) => ({
          sunrise: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 6, 0, 0),
          sunset: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 20, 0, 0)
        })
      };
    }
    if (request === '@iobroker/adapter-core') {
      return {
        Adapter: class MockAdapter {
          constructor(opts) {
            this.name = opts.name;
            this.namespace = `${opts.name}.0`;
            this.config = {};
            this.log = { info() {}, debug() {}, warn() {}, error() {} };
            this._states = {};
          }
          on() {}
          async setStateAsync(id, val) {
            this._states[id] = val;
          }
          setTimeout(fn, ms) {
            return setTimeout(fn, ms);
          }
          clearTimeout(t) {
            clearTimeout(t);
          }
        }
      };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[require.resolve('../main')];
    return require('../main');
  } finally {
    Module._load = origLoad;
  }
}

async function runTests() {
  const createAdapter = loadWithMocks();
  const a = createAdapter();
  a.latitude = 48.0;
  a.longitude = 12.6;
  a.config = {
    tempSensorId: 't.1',
    tempThreshold: 0,
    luxSensorId: 'l.1',
    luxThreshold: 0,
    windThreshold: 40,
    windResetThreshold: 30,
    frostTempThreshold: 0,
    shadingStartDelay: 0,
    shadingEndDelay: 0,
    presenceSensorId: 'p.1',
    rainSensorId: 'r.1',
    awayAction: 'closeAll',
    areas: [
      { id: 'global', name: 'Global', openType: 'fixed', fixedOpenTime: '06:00', closeType: 'fixed', fixedCloseTime: '22:00' }
    ],
    devices: [
      { name: 'Wohnzimmer', type: 'venetian', enabled: true, facadeAzimuth: 180, minTiltPercent: 80, maxTiltPercent: 20, rainAction: 'close', invertTilt: false },
      { name: 'Buero', type: 'venetian', enabled: true, facadeAzimuth: 180, rainAction: 'close', invertTilt: true, luxSensorId: 'lux.buero', luxThreshold: 15000 }
    ]
  };

  // 1. parseNumber / parseInteger preserve 0
  assert.strictEqual(a.parseNumber(0, 23), 0);
  assert.strictEqual(a.parseNumber('0', 23), 0);
  assert.strictEqual(a.parseNumber('', 23), 23);
  assert.strictEqual(a.parseNumber(undefined, 23), 23);
  assert.strictEqual(a.parseInteger(0, 80), 0);
  assert.strictEqual(a.parseInteger(undefined, 80), 80);

  // 2. parseTimeString validates bounds
  assert.strictEqual(a.parseTimeString('25:00', new Date()), null);
  assert.strictEqual(a.parseTimeString('12:99', new Date()), null);
  assert.strictEqual(a.parseTimeString('abc:def', new Date()), null);
  assert.ok(a.parseTimeString('07:30', new Date()) instanceof Date);

  // 3. Wind threshold & reset hysteresis
  assert.strictEqual(a.isWindAlarm(39), false);
  assert.strictEqual(a.isWindAlarm(40), true);
  assert.strictEqual(a.shouldClearWindAlarm(35), false);
  assert.strictEqual(a.shouldClearWindAlarm(30), true);
  assert.strictEqual(a.shouldClearWindAlarm(20), true);

  // 4. evaluateGlobalState defaults presence to true when undefined
  a.statesCache = { 't.1': 25, 'l.1': 30000 };
  const gs = a.evaluateGlobalState();
  assert.strictEqual(gs.isPresent, true);
  assert.strictEqual(gs.tempConditionMet, true);
  assert.strictEqual(gs.luxConditionMet, true);
  assert.strictEqual(gs.frostProtectionActive, false);

  // 5. Nighttime invertTilt: normal -> 100% closed, inverted -> 0% closed
  const night = new Date(2026, 5, 10, 23, 0);
  const resNormNight = a.evaluateDevice(a.config.devices[0], { azimuth: 180, elevation: -10 }, night, gs);
  const resInvNight = a.evaluateDevice(a.config.devices[1], { azimuth: 180, elevation: -10 }, night, gs);
  assert.strictEqual(resNormNight.targetHeight, 0);
  assert.strictEqual(resNormNight.targetTilt, 100);
  assert.strictEqual(resInvNight.targetHeight, 0);
  assert.strictEqual(resInvNight.targetTilt, 0);

  // 6. Rain close invertTilt
  a.statesCache['r.1'] = true;
  const gsRain = a.evaluateGlobalState();
  const day = new Date(2026, 5, 10, 12, 0);
  const resNormRain = a.evaluateDevice(a.config.devices[0], { azimuth: 180, elevation: 30 }, day, gsRain);
  const resInvRain = a.evaluateDevice(a.config.devices[1], { azimuth: 180, elevation: 30 }, day, gsRain);
  assert.strictEqual(resNormRain.targetTilt, 100);
  assert.strictEqual(resInvRain.targetTilt, 0);

  // 7. Frost blocks rain & away actions, keeps fire/wind/contact active
  a.statesCache['t.1'] = -2;
  a.statesCache['p.1'] = false;
  const gsFrost = a.evaluateGlobalState();
  assert.strictEqual(gsFrost.frostProtectionActive, true);
  const resFrostAway = a.evaluateDevice(a.config.devices[0], { azimuth: 180, elevation: 30 }, day, gsFrost);
  assert.strictEqual(resFrostAway.skipped, true);
  assert.strictEqual(resFrostAway.forceSafety, false);

  // 8. Per-device lux override & swapped min/max tilt clamping
  a.statesCache = { 't.1': 25, 'l.1': 30000, 'lux.buero': 5000 };
  a.globalShadingActive = true;
  const gsWarm = a.evaluateGlobalState();
  const resWohn = a.evaluateDevice(a.config.devices[0], { azimuth: 180, elevation: 30 }, day, gsWarm);
  const resBuero = a.evaluateDevice(a.config.devices[1], { azimuth: 180, elevation: 30 }, day, gsWarm);
  assert.strictEqual(resWohn.shadingActive, true);
  assert.ok(resWohn.targetTilt >= 20 && resWohn.targetTilt <= 80);
  assert.strictEqual(resBuero.shadingActive, false);

  // 9. getAreaSchedule & reports include schedule times
  const sched = a.getAreaSchedule(a.config.areas[0], day);
  assert.strictEqual(sched.isDaytime, true);
  assert.strictEqual(a.formatTimeHHMM(sched.openTime), '06:00');
  assert.strictEqual(a.formatTimeHHMM(sched.closeTime), '22:00');

  let msgResp = null;
  a.sendTo = (from, cmd, res) => { msgResp = res; };
  a.onMessage({ from: 'admin.0', command: 'runSimulation', callback: 1 });
  assert.ok(msgResp && msgResp.result.includes('06:00–22:00'));
  a.onMessage({ from: 'admin.0', command: 'getDeviceStatuses', callback: 1 });
  assert.ok(msgResp && msgResp.result.includes('06:00–22:00'));

  // 10. resetAllDevicesToAuto
  a.statesCache[`${a.namespace}.devices.Wohnzimmer.auto`] = false;
  a.manualOverrideTime.Wohnzimmer = Date.now() - 10000;
  a.runCalculationDebounced = () => {};
  const resetCount = await a.resetAllDevicesToAuto();
  assert.strictEqual(resetCount, 2);
  assert.strictEqual(a.statesCache[`${a.namespace}.devices.Wohnzimmer.auto`], true);
  assert.strictEqual(a._states['devices.Wohnzimmer.manualOverride'], false);

  console.log('MAIN TESTS PASSED (10/10)');
}

if (typeof describe === 'function') {
  describe('Main Adapter Logic', () => {
    it('should pass all core logic and edge-case assertions', async () => {
      await runTests();
    });
  });
} else {
  runTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
