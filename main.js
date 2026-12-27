/**
 * ioBroker.sun-shade-control
 *
 * Sun position based shading and venetian blind slat tracking control
 */

'use strict';

const utils = require('@iobroker/adapter-core');
const SunCalc = require('suncalc');
const shading = require('./lib/shading');

class SunShadeControl extends utils.Adapter {
  /**
   * @param {Partial<utils.AdapterOptions>} [options]
   */
  constructor(options) {
    super({
      ...options,
      name: 'sun-shade-control',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));
    this.on('message', this.onMessage.bind(this));

    this.updateInterval = null;
    this.recalcTimeout = null;
    this.statesCache = {};

    // Tracking adapter commands to detect manual override
    this.lastCommands = {};
    this.targetValues = {};
    this.preOpenStates = {};
    this.globalShadingActive = false;
    this.lastShadingTarget = false;
    this.shadingTargetChangeTime = 0;
    this.firstRunDone = false;
    this.windAlarmActive = false;
    this.windResetTimeout = null;
    this.manualOverrideTime = {};
    this.lastAreaDaytime = {};
  }

  /**
   * Safely converts common ioBroker state values to boolean.
   * @param {any} val
   * @returns {boolean}
   */
  toBoolean(val) {
    return val === true || val === 'true' || val === 1 || val === '1';
  }

  /**
   * Parses a numeric configuration value while preserving valid 0 values.
   * @param {any} val
   * @param {number} fallback
   * @returns {number}
   */
  parseNumber(val, fallback) {
    if (val === undefined || val === null || val === '') {
      return fallback;
    }
    const parsed = parseFloat(val);
    return isNaN(parsed) ? fallback : parsed;
  }

  /**
   * Parses an integer configuration value while preserving valid 0 values.
   * @param {any} val
   * @param {number} fallback
   * @returns {number}
   */
  parseInteger(val, fallback) {
    if (val === undefined || val === null || val === '') {
      return fallback;
    }
    const parsed = parseInt(val, 10);
    return isNaN(parsed) ? fallback : parsed;
  }

  /**
   * Converts a device display name into a valid ioBroker object ID segment.
   * @param {string} name
   * @returns {string}
   */
  sanitizeDeviceName(name) {
    return name.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  /**
   * Helper to check if the wind sensor value triggers a wind alarm.
   * @param {any} windVal
   * @returns {boolean}
   */
  isWindAlarm(windVal) {
    if (windVal === undefined || windVal === null) return false;
    if (typeof windVal === 'boolean') {
      return windVal;
    }
    if (typeof windVal === 'string' && (windVal === 'true' || windVal === '1')) {
      return true;
    }
    const windSpeed = parseFloat(windVal);
    if (!isNaN(windSpeed)) {
      const threshold = this.parseNumber(this.config.windThreshold, 15);
      return windSpeed >= threshold;
    }
    return false;
  }

  /**
   * Helper to check if the wind sensor value allows clearing an active wind alarm.
   * Supports an optional windResetThreshold for hysteresis.
   * @param {any} windVal
   * @returns {boolean}
   */
  shouldClearWindAlarm(windVal) {
    if (windVal === undefined || windVal === null) return false;
    if (typeof windVal === 'boolean') {
      return !windVal;
    }
    if (typeof windVal === 'string' && (windVal === 'true' || windVal === '1')) {
      return false;
    }
    if (typeof windVal === 'string' && (windVal === 'false' || windVal === '0')) {
      return true;
    }
    const windSpeed = parseFloat(windVal);
    if (!isNaN(windSpeed)) {
      const alarmThreshold = this.parseNumber(this.config.windThreshold, 15);
      if (this.config.windResetThreshold !== undefined && this.config.windResetThreshold !== null && this.config.windResetThreshold !== '') {
        const resetThreshold = this.parseNumber(this.config.windResetThreshold, alarmThreshold);
        return windSpeed <= resetThreshold;
      }
      return windSpeed < alarmThreshold;
    }
    return false;
  }

  /**
   * Helper to check if a fire alarm sensor value is active.
   * @param {any} fireVal
   * @returns {boolean}
   */
  isFireAlarm(fireVal) {
    return this.toBoolean(fireVal) || fireVal === 'fire' || fireVal === 'alarm';
  }

  /**
   * Helper to check if a window contact value indicates open.
   * @param {any} contactVal
   * @returns {boolean}
   */
  isContactOpen(contactVal) {
    return this.toBoolean(contactVal) || contactVal === 'open';
  }

  /**
   * Subscribes to a foreign sensor state and initializes its cached value.
   * @param {string} stateId
   * @param {string} label
   * @returns {Promise<ioBroker.State | null | undefined>}
   */
  async subscribeSensor(stateId, label) {
    if (!stateId) return null;
    this.log.info(`Subscribing to ${label}: ${stateId}`);
    await this.subscribeForeignStatesAsync(stateId);
    const state = await this.getForeignStateAsync(stateId);
    if (state) {
      this.statesCache[stateId] = state.val;
    }
    return state;
  }

  /**
   * Evaluates all global safety and shading trigger conditions from cached states.
   * Shared between runCalculation(), getSimulationReport(), and getDeviceStatuses.
   */
  evaluateGlobalState() {
    let frostProtectionActive = false;
    if (this.config.frostStateId) {
      frostProtectionActive = this.toBoolean(this.statesCache[this.config.frostStateId]);
    }
    if (this.config.tempSensorId) {
      const currentTemp = parseFloat(this.statesCache[this.config.tempSensorId]);
      const frostThreshold = this.parseNumber(this.config.frostTempThreshold, 0);
      if (!isNaN(currentTemp) && currentTemp <= frostThreshold) {
        frostProtectionActive = true;
      }
    }

    const fireAlarmActive = this.config.fireSensorId
      ? this.isFireAlarm(this.statesCache[this.config.fireSensorId])
      : false;

    const windAlarmActive = this.windAlarmActive;

    const rainActive = this.config.rainSensorId
      ? this.toBoolean(this.statesCache[this.config.rainSensorId])
      : false;

    let isPresent = true;
    if (this.config.presenceSensorId) {
      const presenceVal = this.statesCache[this.config.presenceSensorId];
      if (presenceVal !== undefined && presenceVal !== null) {
        isPresent = this.toBoolean(presenceVal);
      }
    }

    let tempConditionMet = true;
    if (this.config.tempSensorId) {
      const currentTemp = parseFloat(this.statesCache[this.config.tempSensorId]);
      const tempThreshold = this.parseNumber(this.config.tempThreshold, 23);
      if (!isNaN(currentTemp)) {
        tempConditionMet = currentTemp >= tempThreshold;
        this.log.debug(`Temperature check: current ${currentTemp}°C, threshold ${tempThreshold}°C -> met: ${tempConditionMet}`);
      } else {
        this.log.debug('Temperature sensor value not available. Assuming met.');
      }
    }

    let luxConditionMet = true;
    if (this.config.luxSensorId) {
      const currentLux = parseFloat(this.statesCache[this.config.luxSensorId]);
      const luxThreshold = this.parseNumber(this.config.luxThreshold, 20000);
      if (!isNaN(currentLux)) {
        luxConditionMet = currentLux >= luxThreshold;
        this.log.debug(`Lux check: current ${currentLux}, threshold ${luxThreshold} -> met: ${luxConditionMet}`);
      } else {
        this.log.debug('Lux sensor value not available. Assuming met.');
      }
    }

    return {
      frostProtectionActive,
      fireAlarmActive,
      windAlarmActive,
      rainActive,
      isPresent,
      tempConditionMet,
      luxConditionMet
    };
  }

  /**
   * Resolves the effective zone configuration for a device.
   * @param {object} device
   * @returns {object | null}
   */
  resolveArea(device) {
    if (!this.config.areas || this.config.areas.length === 0) {
      return null;
    }
    return this.config.areas.find(a => a.id === device.areaId)
      || this.config.areas.find(a => a.id === 'global')
      || this.config.areas[0];
  }

  /**
   * Evaluates target height, tilt, and reason for a single device.
   * Shared between runCalculation() and getSimulationReport().
   * @param {object} device
   * @param {{azimuth: number, elevation: number}} sunPos
   * @param {Date} now
   * @param {object} globalState
   */
  evaluateDevice(device, sunPos, now, globalState) {
    const cleanName = this.sanitizeDeviceName(device.name);
    const isAuto = this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] !== false;
    const contactOpen = device.contactId
      ? this.isContactOpen(this.statesCache[device.contactId])
      : false;

    const openTilt = shading.mapSlatAngleToPercent(0, device.invertTilt);
    const closedTilt = shading.mapSlatAngleToPercent(90, device.invertTilt);

    const {
      frostProtectionActive,
      fireAlarmActive,
      windAlarmActive,
      rainActive,
      isPresent,
      tempConditionMet
    } = globalState;

    // Check Rain Action
    let rainTriggered = false;
    let rainHeight = 100;
    let rainTilt = openTilt;
    if (rainActive && device.rainAction && device.rainAction !== 'none') {
      rainTriggered = true;
      if (device.rainAction === 'open') {
        rainHeight = 100;
        rainTilt = openTilt;
      } else if (device.rainAction === 'close') {
        rainHeight = 0;
        rainTilt = closedTilt;
      }
    }

    // Check Presence / Away Action
    let presenceTriggered = false;
    let presenceHeight = 100;
    let presenceTilt = openTilt;
    if (!isPresent && this.config.awayAction && this.config.awayAction !== 'none') {
      presenceTriggered = true;
      if (this.config.awayAction === 'closeAll' || this.config.awayAction === 'lockClosed') {
        presenceHeight = 0;
        presenceTilt = closedTilt;
      } else if (this.config.awayAction === 'lockOpen') {
        presenceHeight = 100;
        presenceTilt = openTilt;
      }
    }

    const forceSafety = fireAlarmActive || windAlarmActive || contactOpen || (!frostProtectionActive && (rainTriggered || presenceTriggered));
    const area = this.resolveArea(device);
    const schedule = this.getAreaSchedule(area, now);

    let targetHeight = 100;
    let targetTilt = openTilt;
    let shadingActive = false;
    let skipped = false;
    let reason = 'Normaler Tagesbetrieb';

    if (fireAlarmActive) {
      targetHeight = 100;
      targetTilt = openTilt;
      reason = 'FEUERALARM (Auffahren)';
    } else if (windAlarmActive) {
      targetHeight = 100;
      targetTilt = openTilt;
      reason = 'WINDALARM (Auffahren)';
    } else if (contactOpen) {
      targetHeight = this.parseInteger(device.contactOpenPos, 100);
      targetTilt = openTilt;
      reason = `Aussperrschutz (Fenster offen, Position ${targetHeight}%)`;
    } else if (frostProtectionActive) {
      skipped = true;
      reason = 'Frostschutz aktiv (Fahrt gesperrt)';
    } else if (rainTriggered) {
      targetHeight = rainHeight;
      targetTilt = rainTilt;
      reason = `Regenschutz-Aktion "${device.rainAction}"`;
    } else if (presenceTriggered) {
      targetHeight = presenceHeight;
      targetTilt = presenceTilt;
      reason = `Abwesenheits-Aktion "${this.config.awayAction}"`;
    } else if (!schedule.isDaytime) {
      targetHeight = 0;
      targetTilt = closedTilt;
      reason = `Nachtbetrieb (Zone: ${area ? (area.name || area.id) : 'Global'})`;
    } else {
      const minElevation = this.parseNumber(device.minElevation, 5);
      const elevationOk = sunPos.elevation >= minElevation;

      const facadeAzimuth = this.parseNumber(device.facadeAzimuth, 180);
      const tolerance = this.parseNumber(device.azimuthTolerance, 90);
      const diff = Math.abs(sunPos.azimuth - facadeAzimuth);
      const normalizedDiff = diff > 180 ? 360 - diff : diff;
      const azimuthOk = normalizedDiff <= tolerance;

      // Optional per-device lux sensor override
      let shadingAllowed = this.globalShadingActive;
      if (device.luxSensorId) {
        const devLux = parseFloat(this.statesCache[device.luxSensorId]);
        const devLuxThreshold = this.parseNumber(device.luxThreshold, this.parseNumber(this.config.luxThreshold, 20000));
        const devLuxOk = isNaN(devLux) ? true : devLux >= devLuxThreshold;
        shadingAllowed = tempConditionMet && devLuxOk;
      }

      const profileAngle = shading.calculateProfileAngle(sunPos.azimuth, sunPos.elevation, facadeAzimuth);

      if (profileAngle !== null && shadingAllowed && elevationOk && azimuthOk) {
        shadingActive = true;
        targetHeight = this.parseInteger(device.shadingHeight, 80);

        if (device.type === 'venetian') {
          const slatWidth = this.parseNumber(device.slatWidth, 80);
          const slatSpacing = this.parseNumber(device.slatSpacing, 72);
          const slatAngleDeg = shading.calculateSlatAngle(profileAngle, slatWidth, slatSpacing);
          const rawTilt = shading.mapSlatAngleToPercent(slatAngleDeg, device.invertTilt);
          const minTilt = this.parseNumber(device.minTiltPercent, 0);
          const maxTilt = this.parseNumber(device.maxTiltPercent, 100);
          const lowTilt = Math.min(minTilt, maxTilt);
          const highTilt = Math.max(minTilt, maxTilt);
          targetTilt = Math.max(lowTilt, Math.min(highTilt, rawTilt));
          reason = `Hitzeschutz AKTIV (Profil: ${profileAngle.toFixed(1)}°, Lamelle: ${slatAngleDeg.toFixed(1)}°, begrenzt: ${targetTilt}%)`;
        } else {
          reason = 'Hitzeschutz AKTIV';
        }
      } else {
        targetHeight = 100;
        targetTilt = openTilt;
        reason = `Tagbetrieb - Keine Beschattung (Elevation/Azimut/Trigger ok: ${elevationOk}/${azimuthOk}/${shadingAllowed})`;
      }
    }

    const actualTargetHeight = device.invertHeight ? 100 - targetHeight : targetHeight;

    return {
      cleanName,
      isAuto,
      contactOpen,
      forceSafety,
      area,
      schedule,
      targetHeight,
      actualTargetHeight,
      targetTilt,
      shadingActive,
      skipped,
      reason
    };
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    this.log.info('Starting Sun Shade Control adapter...');

    // 1. Resolve coordinates
    let lat = parseFloat(this.config.latitude);
    let lon = parseFloat(this.config.longitude);

    if (isNaN(lat) || isNaN(lon) || this.config.latitude === '' || this.config.longitude === '') {
      this.log.info('Coordinates not set in config, trying to fetch from system configuration...');
      try {
        const systemConfig = await this.getForeignObjectAsync('system.config');
        if (systemConfig && systemConfig.common) {
          lat = parseFloat(systemConfig.common.latitude);
          lon = parseFloat(systemConfig.common.longitude);
        }
      } catch (err) {
        this.log.error(`Failed to get system coordinates: ${err.message}`);
      }
    }

    if (isNaN(lat) || isNaN(lon)) {
      this.log.error('Invalid or missing coordinates! Latitude and Longitude must be configured either in the adapter settings or the ioBroker system settings.');
      this.terminate ? this.terminate() : process.exit(1);
      return;
    }

    this.latitude = lat;
    this.longitude = lon;
    this.log.info(`Using coordinates: Latitude ${this.latitude}, Longitude ${this.longitude}`);

    // 2. Initialize device states and subscribe
    if (!Array.isArray(this.config.devices) || this.config.devices.length === 0) {
      this.log.warn('No devices configured.');
    } else {
      await this.initDevices();
    }

    // 3. Subscribe to global sensors
    await this.subscribeSensor(this.config.tempSensorId, 'temperature sensor');
    await this.subscribeSensor(this.config.luxSensorId, 'brightness sensor');

    const windState = await this.subscribeSensor(this.config.windSensorId, 'wind sensor');
    if (windState) {
      this.windAlarmActive = this.isWindAlarm(windState.val);
    }

    await this.subscribeSensor(this.config.fireSensorId, 'fire sensor');
    await this.subscribeSensor(this.config.holidaySensorId, 'holiday sensor');
    await this.subscribeSensor(this.config.frostStateId, 'frost warning state');
    await this.subscribeSensor(this.config.rainSensorId, 'rain sensor');
    await this.subscribeSensor(this.config.presenceSensorId, 'presence sensor');

    // Subscribe to area In-Bed states
    if (Array.isArray(this.config.areas)) {
      for (const area of this.config.areas) {
        if (area.inBedId) {
          await this.subscribeSensor(area.inBedId, `In-Bed sensor for zone ${area.name || area.id}`);
        }
      }
    }

    await this.setStateAsync('info.connection', true, true);

    // 4. Run first calculation
    await this.runCalculation();

    // 5. Start periodic update timer
    const intervalMinutes = Math.max(1, this.parseNumber(this.config.updateInterval, 2));
    const intervalMs = intervalMinutes * 60 * 1000;
    this.log.info(`Shading calculation timer started. Interval: ${intervalMinutes} minutes.`);
    this.updateInterval = this.setInterval(async () => {
      try {
        await this.runCalculation();
      } catch (err) {
        this.log.error(`Error in periodic shading calculation: ${err.message}`);
      }
    }, intervalMs);
  }

  /**
   * Initializes state objects for each configured device and subscribes to state changes.
   */
  async initDevices() {
    for (const device of this.config.devices) {
      if (!device.name) continue;

      const cleanName = this.sanitizeDeviceName(device.name);

      await this.extendObjectAsync(`devices.${cleanName}`, {
        type: 'channel',
        common: { name: device.name },
        native: {}
      });

      await this.extendObjectAsync(`devices.${cleanName}.auto`, {
        type: 'state',
        common: {
          name: 'Automatic shading control active',
          type: 'boolean',
          role: 'switch.enable',
          read: true,
          write: true,
          def: true
        },
        native: {}
      });

      await this.extendObjectAsync(`devices.${cleanName}.shadingActive`, {
        type: 'state',
        common: {
          name: 'Shading currently active',
          type: 'boolean',
          role: 'indicator',
          read: true,
          write: false,
          def: false
        },
        native: {}
      });

      await this.extendObjectAsync(`devices.${cleanName}.manualOverride`, {
        type: 'state',
        common: {
          name: 'Manual override detected',
          type: 'boolean',
          role: 'indicator',
          read: true,
          write: false,
          def: false
        },
        native: {}
      });

      await this.subscribeStatesAsync(`devices.${cleanName}.auto`);

      const autoState = await this.getStateAsync(`devices.${cleanName}.auto`);
      this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] = autoState ? autoState.val : true;

      if (device.stateHeight) {
        this.log.debug(`Subscribing to actuator height: ${device.stateHeight}`);
        await this.subscribeForeignStatesAsync(device.stateHeight);
        const heightState = await this.getForeignStateAsync(device.stateHeight);
        if (heightState) {
          this.statesCache[device.stateHeight] = heightState.val;
          this.targetValues[device.stateHeight] = heightState.val;
        }
      }

      if (device.type === 'venetian' && device.stateTilt) {
        this.log.debug(`Subscribing to actuator tilt: ${device.stateTilt}`);
        await this.subscribeForeignStatesAsync(device.stateTilt);
        const tiltState = await this.getForeignStateAsync(device.stateTilt);
        if (tiltState) {
          this.statesCache[device.stateTilt] = tiltState.val;
          this.targetValues[device.stateTilt] = tiltState.val;
        }
      }

      if (device.contactId) {
        this.log.debug(`Subscribing to window contact: ${device.contactId}`);
        await this.subscribeForeignStatesAsync(device.contactId);
        const contactState = await this.getForeignStateAsync(device.contactId);
        if (contactState) {
          this.statesCache[device.contactId] = contactState.val;
        }
      }

      if (device.luxSensorId) {
        await this.subscribeSensor(device.luxSensorId, `device lux sensor for ${device.name}`);
      }
    }
  }

  /**
   * Run calculation and update all actuators.
   */
  async runCalculation() {
    const now = new Date();
    const sunPos = shading.calculateSunPosition(this.latitude, this.longitude, now);

    await this.setStateAsync('sun.azimuth', sunPos.azimuth, true);
    await this.setStateAsync('sun.elevation', sunPos.elevation, true);
    await this.setStateAsync('sun.lastUpdate', now.toISOString(), true);

    this.log.debug(`Calculated solar position: Azimuth ${sunPos.azimuth}°, Elevation ${sunPos.elevation}°`);

    const globalState = this.evaluateGlobalState();

    if (globalState.frostProtectionActive) {
      this.log.debug('Frost protection is active. Movements will be blocked for non-emergency situations.');
    }
    if (globalState.fireAlarmActive) {
      this.log.warn('FIRE ALARM TRIGGERED! All blinds and shutters will be raised for safety.');
    }
    if (globalState.windAlarmActive) {
      this.log.warn('WIND ALARM TRIGGERED! Blinds will be raised to prevent damage.');
    }

    const globalShadingTriggeredTarget = globalState.tempConditionMet && globalState.luxConditionMet;

    // Apply delays (hysteresis) to shading trigger
    if (!this.firstRunDone) {
      this.globalShadingActive = globalShadingTriggeredTarget;
      this.lastShadingTarget = globalShadingTriggeredTarget;
      this.shadingTargetChangeTime = Date.now();
      this.firstRunDone = true;
    } else {
      if (globalShadingTriggeredTarget !== this.lastShadingTarget) {
        this.lastShadingTarget = globalShadingTriggeredTarget;
        this.shadingTargetChangeTime = Date.now();
        this.log.debug(`Shading trigger target changed to ${globalShadingTriggeredTarget}. Waiting for delay filter...`);
      }

      if (globalShadingTriggeredTarget !== this.globalShadingActive) {
        const timeDiffMins = (Date.now() - this.shadingTargetChangeTime) / 60000;
        const delayLimit = globalShadingTriggeredTarget
          ? this.parseNumber(this.config.shadingStartDelay, 2)
          : this.parseNumber(this.config.shadingEndDelay, 15);
        if (timeDiffMins >= delayLimit) {
          this.globalShadingActive = globalShadingTriggeredTarget;
          this.log.info(`Shading state successfully transitioned to ${this.globalShadingActive} after waiting ${timeDiffMins.toFixed(1)} minutes.`);
        } else {
          this.log.debug(`Shading state waiting to transition to ${globalShadingTriggeredTarget}. Elapsed: ${timeDiffMins.toFixed(1)} / ${delayLimit} mins.`);
        }
      }
    }

    const autoResetMinutes = Math.max(0, this.parseNumber(this.config.autoResetMinutes, 0));
    const autoResetAtNight = this.config.autoResetAtNight === true;
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    const seenAreaDaytime = {};

    for (const device of devices) {
      if (!device.name || !device.enabled) continue;

      let result = this.evaluateDevice(device, sunPos, now, globalState);
      const areaKey = result.area ? (result.area.id || result.area.name || 'global') : 'global';
      const wasDaytime = this.lastAreaDaytime[areaKey];
      seenAreaDaytime[areaKey] = result.schedule.isDaytime;

      if (!result.isAuto) {
        let shouldReset = false;
        let resetReason = '';

        if (autoResetAtNight && wasDaytime === true && result.schedule.isDaytime === false) {
          shouldReset = true;
          resetReason = 'Nachtübergang (autoResetAtNight)';
        } else if (autoResetMinutes > 0) {
          const overrideSince = this.manualOverrideTime[result.cleanName];
          if (overrideSince && (now.getTime() - overrideSince) >= autoResetMinutes * 60000) {
            shouldReset = true;
            resetReason = `Zeitablauf (${autoResetMinutes} Min.)`;
          }
        }

        if (shouldReset) {
          this.log.info(`Auto-resetting device ${device.name} back to automatic mode: ${resetReason}`);
          await this.setStateAsync(`devices.${result.cleanName}.auto`, true, true);
          await this.setStateAsync(`devices.${result.cleanName}.manualOverride`, false, true);
          this.statesCache[`${this.namespace}.devices.${result.cleanName}.auto`] = true;
          delete this.manualOverrideTime[result.cleanName];
          result = this.evaluateDevice(device, sunPos, now, globalState);
        }
      }

      if (!result.isAuto && !result.forceSafety) {
        this.log.debug(`Device ${device.name} is in manual mode, skipping.`);
        continue;
      }

      if (result.skipped) {
        this.log.debug(`Device ${device.name}: ${result.reason}`);
        continue;
      }

      this.log.debug(`Device ${device.name}: ${result.reason}`);

      await this.setStateAsync(`devices.${result.cleanName}.shadingActive`, result.shadingActive, true);

      // Write target position to actuator if changed
      if (device.stateHeight) {
        const currentPos = this.statesCache[device.stateHeight];
        if (currentPos === undefined || isNaN(parseFloat(currentPos)) || Math.abs(parseFloat(currentPos) - result.actualTargetHeight) > 1) {
          this.log.info(`Setting height for ${device.name} (${device.stateHeight}) to ${result.actualTargetHeight}% (shading: ${result.shadingActive})`);
          this.lastCommands[device.stateHeight] = Date.now();
          this.targetValues[device.stateHeight] = result.actualTargetHeight;
          await this.setForeignStateAsync(device.stateHeight, result.actualTargetHeight);
        }
      }

      // Write target tilt to venetian actuator if changed
      if (device.type === 'venetian' && device.stateTilt) {
        const currentTilt = this.statesCache[device.stateTilt];
        if (currentTilt === undefined || isNaN(parseFloat(currentTilt)) || Math.abs(parseFloat(currentTilt) - result.targetTilt) > 1) {
          this.log.info(`Setting tilt for ${device.name} (${device.stateTilt}) to ${result.targetTilt}%`);
          this.lastCommands[device.stateTilt] = Date.now();
          this.targetValues[device.stateTilt] = result.targetTilt;
          await this.setForeignStateAsync(device.stateTilt, result.targetTilt);
        }
      }
    }

    for (const [key, isDay] of Object.entries(seenAreaDaytime)) {
      this.lastAreaDaytime[key] = isDay;
    }
  }

  /**
   * Run calculations debounced to prevent rapid consecutive runs on multiple sensor changes.
   */
  runCalculationDebounced() {
    if (this.recalcTimeout) {
      this.clearTimeout(this.recalcTimeout);
    }
    this.recalcTimeout = this.setTimeout(() => {
      this.recalcTimeout = null;
      this.runCalculation().catch(err => {
        this.log.error(`Error in shading calculation: ${err.message}`);
      });
    }, 5000);
  }

  /**
   * Is called if a subscribed state changes
   * @param {string} id
   * @param {ioBroker.State | null | undefined} state
   */
  async onStateChange(id, state) {
    if (!state) {
      delete this.statesCache[id];
      return;
    }

    this.log.debug(`State changed: ${id} = ${state.val} (ack: ${state.ack})`);

    const oldVal = this.statesCache[id];
    this.statesCache[id] = state.val;

    // Check if it's one of our own control states
    if (id.startsWith(`${this.namespace}.devices.`)) {
      const parts = id.split('.');
      const cleanName = parts[3];
      const stateName = parts[4];

      if (stateName === 'auto' && state.val !== oldVal) {
        this.log.info(`Auto mode for device ${cleanName} changed to: ${state.val}`);
        if (state.val) {
          delete this.manualOverrideTime[cleanName];
          await this.setStateAsync(`devices.${cleanName}.manualOverride`, false, true);
        } else {
          this.manualOverrideTime[cleanName] = Date.now();
        }
        this.runCalculationDebounced();
      }
      return;
    }

    // Foreign state (sensor, window contact, or actuator height/tilt)
    let needsRecalc = false;

    const globalSensorIds = [
      this.config.tempSensorId,
      this.config.luxSensorId,
      this.config.fireSensorId,
      this.config.holidaySensorId,
      this.config.frostStateId,
      this.config.rainSensorId,
      this.config.presenceSensorId
    ];
    if (globalSensorIds.includes(id) && state.val !== oldVal) {
      needsRecalc = true;
    }

    // Wind sensor triggers recalculation with hysteresis delay
    if (this.config.windSensorId && id === this.config.windSensorId && state.val !== oldVal) {
      const isAlarm = this.isWindAlarm(state.val);
      if (isAlarm) {
        if (this.windResetTimeout) {
          this.clearTimeout(this.windResetTimeout);
          this.windResetTimeout = null;
        }
        if (!this.windAlarmActive) {
          this.windAlarmActive = true;
          this.log.warn('Wind alarm active: wind speed/state exceeded threshold.');
          needsRecalc = true;
        }
      } else if (this.windAlarmActive && this.shouldClearWindAlarm(state.val) && !this.windResetTimeout) {
        const delayMin = Math.max(0, this.parseNumber(this.config.windAlarmEndDelay, 5));
        const delayMs = delayMin * 60 * 1000;
        this.log.info(`Wind alarm cleared. Waiting ${delayMin} minutes hysteresis before clearing wind alarm.`);
        this.windResetTimeout = this.setTimeout(async () => {
          this.windResetTimeout = null;
          this.windAlarmActive = false;
          this.log.info('Wind hysteresis ended. Clearing wind alarm.');
          try {
            await this.runCalculation();
          } catch (err) {
            this.log.error(`Error in wind reset calculation: ${err.message}`);
          }
        }, delayMs);
      }
    }

    // Check In-Bed states for recalculation
    if (Array.isArray(this.config.areas)) {
      for (const area of this.config.areas) {
        if (area.inBedId && id === area.inBedId && state.val !== oldVal) {
          this.log.info(`In-Bed state for zone ${area.name || area.id} changed to ${state.val}`);
          needsRecalc = true;
        }
      }
    }

    // Check device-specific triggers
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    for (const device of devices) {
      if (!device.name || !device.enabled) continue;
      const cleanName = this.sanitizeDeviceName(device.name);

      if (device.luxSensorId && id === device.luxSensorId && state.val !== oldVal) {
        needsRecalc = true;
      }

      if (device.contactId && id === device.contactId && state.val !== oldVal) {
        const contactOpen = this.isContactOpen(state.val);
        const wasOpen = this.isContactOpen(oldVal);

        this.log.info(`Window contact for ${device.name} changed to ${state.val}`);

        if (contactOpen && !wasOpen) {
          if (device.stateHeight) {
            const currentHeight = this.statesCache[device.stateHeight];
            this.preOpenStates[device.stateHeight] = currentHeight !== undefined ? currentHeight : 100;
          }
          if (device.type === 'venetian' && device.stateTilt) {
            const currentTilt = this.statesCache[device.stateTilt];
            this.preOpenStates[device.stateTilt] = currentTilt !== undefined ? currentTilt : 100;
          }
        } else if (!contactOpen && wasOpen) {
          const isAuto = this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] !== false;
          if (!isAuto) {
            if (device.stateHeight && this.preOpenStates[device.stateHeight] !== undefined) {
              const savedHeight = this.preOpenStates[device.stateHeight];
              this.log.info(`Window contact closed: Restoring height for manual device ${device.name} to ${savedHeight}%`);
              this.lastCommands[device.stateHeight] = Date.now();
              this.targetValues[device.stateHeight] = savedHeight;
              await this.setForeignStateAsync(device.stateHeight, savedHeight);
            }
            if (device.type === 'venetian' && device.stateTilt && this.preOpenStates[device.stateTilt] !== undefined) {
              const savedTilt = this.preOpenStates[device.stateTilt];
              this.log.info(`Window contact closed: Restoring tilt for manual device ${device.name} to ${savedTilt}%`);
              this.lastCommands[device.stateTilt] = Date.now();
              this.targetValues[device.stateTilt] = savedTilt;
              await this.setForeignStateAsync(device.stateTilt, savedTilt);
            }
          }
          if (device.stateHeight) delete this.preOpenStates[device.stateHeight];
          if (device.stateTilt) delete this.preOpenStates[device.stateTilt];
        }

        needsRecalc = true;
      }

      // Manual override detection
      if (id === device.stateHeight || id === device.stateTilt) {
        const isAuto = this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] !== false;
        const currentNumeric = parseFloat(state.val);
        const targetVal = this.targetValues[id];
        if (isAuto && !isNaN(currentNumeric) && targetVal !== undefined && Math.abs(currentNumeric - targetVal) > 2) {
          const lastCommandTime = this.lastCommands[id] || 0;
          const timeDiff = Date.now() - lastCommandTime;
          if (timeDiff > 15000) {
                this.log.info(`Manual override detected for device ${device.name} via state ${id} (current: ${currentNumeric}%, expected: ${targetVal}%). Disabling auto mode.`);
                this.manualOverrideTime[cleanName] = Date.now();
                await this.setStateAsync(`devices.${cleanName}.manualOverride`, true, true);
                await this.setStateAsync(`devices.${cleanName}.auto`, false, true);
                this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] = false;
          }
        }
      }
    }

    if (needsRecalc) {
      this.runCalculationDebounced();
    }
  }

  /**
   * Helper to parse "HH:MM" time string into a Date object on a reference day.
   * @param {string} timeStr - Time string "HH:MM"
   * @param {Date} referenceDate - Reference Date object
   * @returns {Date|null} Parsed Date object or null
   */
  parseTimeString(timeStr, referenceDate) {
    if (!timeStr || typeof timeStr !== 'string') return null;
    const parts = timeStr.split(':');
    if (parts.length < 2) return null;
    const hours = parseInt(parts[0], 10);
    const minutes = parseInt(parts[1], 10);
    if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
      return null;
    }
    const d = new Date(referenceDate);
    d.setHours(hours, minutes, 0, 0);
    return d;
  }

  /**
   * Computes a clamped solar boundary time (sunrise or sunset) with offset and min/max limits.
   * @param {Date} now
   * @param {'sunrise'|'sunset'} solarKey
   * @param {any} offsetVal
   * @param {string} minStr
   * @param {string} maxStr
   * @returns {Date | null}
   */
  calculateSolarBoundary(now, solarKey, offsetVal, minStr, maxStr) {
    const times = SunCalc.getTimes(now, this.latitude, this.longitude);
    if (!times || !times[solarKey] || isNaN(times[solarKey].getTime())) {
      return null;
    }
    let result = new Date(times[solarKey]);
    const offset = this.parseInteger(offsetVal, 0);
    result.setMinutes(result.getMinutes() + offset);

    const minDate = this.parseTimeString(minStr, now);
    const maxDate = this.parseTimeString(maxStr, now);

    if (minDate && result < minDate) {
      result = minDate;
    }
    if (maxDate && result > maxDate) {
      result = maxDate;
    }
    return result;
  }

  /**
   * Formats a Date into HH:MM string or 'N/A'.
   * @param {Date | null} d
   * @returns {string}
   */
  formatTimeHHMM(d) {
    if (!d || isNaN(d.getTime())) return 'N/A';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  /**
   * Computes schedule details (isDaytime, openTime, closeTime) for an area.
   * @param {object|null|undefined} area - Configured Area object
   * @param {Date} now - Current time
   * @returns {{isDaytime: boolean, isWeekend: boolean, openTime: Date|null, closeTime: Date|null, inBedActive: boolean}}
   */
  getAreaSchedule(area, now) {
    if (!area) {
      const hour = now.getHours();
      const openTime = new Date(now);
      openTime.setHours(7, 0, 0, 0);
      const closeTime = new Date(now);
      closeTime.setHours(21, 0, 0, 0);
      return {
        isDaytime: hour >= 7 && hour < 21,
        isWeekend: now.getDay() === 0 || now.getDay() === 6,
        openTime,
        closeTime,
        inBedActive: false
      };
    }

    let isWeekend = now.getDay() === 0 || now.getDay() === 6;
    if (!isWeekend && this.config.holidaySensorId) {
      const holidayActive = this.toBoolean(this.statesCache[this.config.holidaySensorId]);
      if (holidayActive && this.config.useWeekendOnHoliday) {
        this.log.debug(`Holiday mode active via ${this.config.holidaySensorId} -> applying weekend limits.`);
        isWeekend = true;
      }
    }

    let openTime = null;
    const openType = area.openType || 'sunrise';
    if (openType === 'sunrise') {
      openTime = this.calculateSolarBoundary(
        now,
        'sunrise',
        area.sunriseOffset,
        isWeekend ? area.minTimeWeekend : area.minTimeWorkdays,
        isWeekend ? area.maxTimeWeekend : area.maxTimeWorkdays
      );
    } else if (openType === 'fixed') {
      openTime = this.parseTimeString(area.fixedOpenTime || '07:00', now);
    }

    let closeTime = null;
    const closeType = area.closeType || 'sunset';
    if (closeType === 'sunset') {
      closeTime = this.calculateSolarBoundary(
        now,
        'sunset',
        area.sunsetOffset,
        isWeekend ? area.closeMinTimeWeekend : area.closeMinTimeWorkdays,
        isWeekend ? area.closeMaxTimeWeekend : area.closeMaxTimeWorkdays
      );
    } else if (closeType === 'fixed') {
      closeTime = this.parseTimeString(area.fixedCloseTime || '21:00', now);
    }

    let inBedActive = false;
    let isDaytime = false;

    if (openTime && closeTime) {
      this.log.debug(`Zone ${area.name || area.id} time check: openTime = ${openTime.toLocaleTimeString()}, closeTime = ${closeTime.toLocaleTimeString()}`);
      const isTimeDaytime = now >= openTime && now < closeTime;
      if (isTimeDaytime && area.inBedId) {
        inBedActive = this.toBoolean(this.statesCache[area.inBedId]);
        if (inBedActive) {
          this.log.debug(`Zone ${area.name || area.id}: Person still in bed -> delaying daytime opening (treating as night)`);
          isDaytime = false;
        } else {
          isDaytime = true;
        }
      } else {
        isDaytime = isTimeDaytime;
      }
    } else if (openType === 'none' && closeType === 'none') {
      isDaytime = true;
    } else if (openType === 'none' && closeTime) {
      isDaytime = now < closeTime;
    } else if (closeType === 'none' && openTime) {
      isDaytime = now >= openTime;
    } else {
      const sunPos = SunCalc.getPosition(now, this.latitude, this.longitude);
      isDaytime = sunPos.altitude > 0;
    }

    return {
      isDaytime,
      isWeekend,
      openTime,
      closeTime,
      inBedActive
    };
  }

  /**
   * Determines if a given date is daytime based on the config for a specific area/zone.
   * @param {object|null|undefined} area - Configured Area object
   * @param {Date} now - Current time
   * @returns {boolean} True if it is daytime
   */
  isItDaytime(area, now) {
    return this.getAreaSchedule(area, now).isDaytime;
  }

  /**
   * Generates a detailed simulation report based on current config and sensor values.
   * @param {Date} now
   * @returns {string}
   */
  getSimulationReport(now) {
    const sunPos = shading.calculateSunPosition(this.latitude, this.longitude, now);
    const globalState = this.evaluateGlobalState();

    let report = '=== BESCHATTUNGS-SIMULATION ===\n';
    report += `Datum/Uhrzeit: ${now.toLocaleString()}\n`;
    report += `Sonnenstand: Azimut ${sunPos.azimuth.toFixed(1)}°, Elevation ${sunPos.elevation.toFixed(1)}°\n\n`;

    report += '=== SENSOR-ZUSTÄNDE ===\n';
    report += `• Feueralarm: ${globalState.fireAlarmActive ? 'AKTIV 🚨' : 'inaktiv'}\n`;
    report += `• Windalarm: ${globalState.windAlarmActive ? 'AKTIV 💨' : 'inaktiv'}\n`;
    report += `• Regen: ${globalState.rainActive ? 'AKTIV 🌧️' : 'inaktiv'}\n`;
    report += `• Anwesenheit: ${globalState.isPresent ? 'Anwesend' : 'ABWESEND 🚪'}\n`;
    report += `• Frostschutz: ${globalState.frostProtectionActive ? 'AKTIV ❄️' : 'inaktiv'}\n`;
    report += `• Hitzeschutz (Temperatur): ${globalState.tempConditionMet ? 'erfüllt' : 'nicht erfüllt'}\n`;
    report += `• Hitzeschutz (Helligkeit): ${globalState.luxConditionMet ? 'erfüllt' : 'nicht erfüllt'}\n`;
    report += `• Beschattung global (gedämpft): ${this.globalShadingActive ? 'AKTIV ☀️' : 'inaktiv'}\n\n`;

    report += '=== SIMULIERTE GERÄTE-REAKTIONEN ===\n';
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    if (devices.length === 0) {
      report += 'Keine Geräte konfiguriert.\n';
      return report;
    }

    for (const device of devices) {
      if (!device.name || !device.enabled) continue;

      const result = this.evaluateDevice(device, sunPos, now, globalState);
      const areaLabel = result.area ? (result.area.name || result.area.id) : 'Global';
      const timeRange = `${this.formatTimeHHMM(result.schedule.openTime)}–${this.formatTimeHHMM(result.schedule.closeTime)}`;
      report += `➔ ${device.name} (${device.type === 'venetian' ? 'Raffstore' : 'Rollade'}):\n`;
      report += `   • Zone: ${areaLabel} (${timeRange}, ${result.schedule.isDaytime ? 'Tag' : 'Nacht'})\n`;
      report += `   • Auto-Modus: ${result.isAuto ? 'AKTIV' : 'DEAKTIVIERT'}\n`;

      if (!result.isAuto && !result.forceSafety) {
        report += '   • Status: Keine Fahrt (Grund: Manueller Modus aktiv)\n';
      } else if (result.skipped) {
        report += `   • Status: Keine Fahrt (Grund: ${result.reason})\n`;
      } else {
        const heightInfo = device.invertHeight
          ? `${result.targetHeight}% (Aktor: ${result.actualTargetHeight}%)`
          : `${result.actualTargetHeight}%`;
        report += `   • Berechneter Zustand: Höhe ${heightInfo}` + (device.type === 'venetian' ? `, Lamelle ${result.targetTilt}%\n` : '\n');
        report += `   • Grund: ${result.reason}\n`;
      }
    }

    return report;
  }

  /**
   * Formats the live status overview for Admin dialog.
   * @returns {string}
   */
  getDeviceStatusesReport() {
    const globalState = this.evaluateGlobalState();

    let response = '=== SYSTEM STATUS ===\n';
    response += `Aktive Sonnenschutz-Steuerung: ${this.globalShadingActive ? 'JA' : 'NEIN'}\n`;
    response += `Windalarm aktiv: ${globalState.windAlarmActive ? 'JA' : 'NEIN'}\n`;
    response += `Regen aktiv: ${globalState.rainActive ? 'JA' : 'NEIN'}\n`;
    response += `Anwesenheit aktiv: ${globalState.isPresent ? 'JA (Anwesend)' : 'NEIN (Abwesend)'}\n\n`;

    response += '=== GERÄTEÜBERSICHT ===\n';
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    const namedDevices = devices.filter(d => d && d.name);

    if (namedDevices.length === 0) {
      response += 'Keine Geräte konfiguriert.\n';
      return response;
    }

    const now = new Date();
    for (const device of namedDevices) {
      const cleanName = this.sanitizeDeviceName(device.name);
      const area = this.resolveArea(device);
      const schedule = this.getAreaSchedule(area, now);
      const areaLabel = area ? (area.name || area.id) : 'Global';
      const timeRange = `${this.formatTimeHHMM(schedule.openTime)}–${this.formatTimeHHMM(schedule.closeTime)}`;
      const autoActive = this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] !== false;
      const override = this.statesCache[`${this.namespace}.devices.${cleanName}.manualOverride`] === true;
      const currentHeight = device.stateHeight && this.statesCache[device.stateHeight] !== undefined
        ? `${this.statesCache[device.stateHeight]}%`
        : 'N/A';
      const currentTilt = device.type === 'venetian' && device.stateTilt && this.statesCache[device.stateTilt] !== undefined
        ? `${this.statesCache[device.stateTilt]}%`
        : 'N/A';

      response += `➔ ${device.name} (${device.type === 'venetian' ? 'Raffstore' : 'Rollade'}):\n`;
      response += `   • Aktiviert: ${device.enabled ? 'JA' : 'NEIN'}\n`;
      response += `   • Zone: ${areaLabel} (${timeRange}, ${schedule.isDaytime ? 'Tag' : 'Nacht'})\n`;
      response += `   • Modus: ${autoActive ? 'Automatisch' : 'Manuell'}\n`;
      response += `   • Manueller Override: ${override ? 'JA' : 'NEIN'}\n`;
      response += `   • Aktuelle Position: Höhe ${currentHeight}` + (device.type === 'venetian' ? `, Lamelle ${currentTilt}\n` : '\n');
    }

    return response;
  }

  /**
   * Resets all configured devices back to automatic mode.
   * @returns {Promise<number>} Number of devices reset
   */
  async resetAllDevicesToAuto() {
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    let count = 0;
    for (const device of devices) {
      if (!device || !device.name) continue;
      const cleanName = this.sanitizeDeviceName(device.name);
      await this.setStateAsync(`devices.${cleanName}.auto`, true, true);
      await this.setStateAsync(`devices.${cleanName}.manualOverride`, false, true);
      this.statesCache[`${this.namespace}.devices.${cleanName}.auto`] = true;
      delete this.manualOverrideTime[cleanName];
      count++;
    }
    if (count > 0) {
      this.runCalculationDebounced();
    }
    return count;
  }

  /**
   * Some message was sent to this instance over message box.
   * @param {ioBroker.Message} obj
   */
  onMessage(obj) {
    if (typeof obj !== 'object' || !obj) return;

    if (obj.command === 'getZones') {
      const zones = [{ label: 'Global (global)', value: 'global' }];
      if (obj.message && Array.isArray(obj.message.areas)) {
        for (const area of obj.message.areas) {
          if (area && area.id && area.id !== 'global') {
            zones.push({
              label: area.name ? `${area.name} (${area.id})` : area.id,
              value: area.id
            });
          }
        }
      }
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, zones, obj.callback);
      }
    } else if (obj.command === 'getDeviceStatuses') {
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, { result: this.getDeviceStatusesReport() }, obj.callback);
      }
    } else if (obj.command === 'runSimulation') {
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, { result: this.getSimulationReport(new Date()) }, obj.callback);
      }
    } else if (obj.command === 'resetAllAuto') {
      this.resetAllDevicesToAuto()
        .then(count => {
          if (obj.callback) {
            this.sendTo(obj.from, obj.command, { result: `${count} Gerät(e) auf Automatik zurückgesetzt.` }, obj.callback);
          }
        })
        .catch(err => {
          if (obj.callback) {
            this.sendTo(obj.from, obj.command, { error: err.message }, obj.callback);
          }
        });
    }
  }

  /**
   * Is called when adapter instance is stopped.
   * @param {() => void} callback
   */
  onUnload(callback) {
    try {
      if (this.updateInterval) {
        this.clearInterval(this.updateInterval);
        this.updateInterval = null;
      }
      if (this.recalcTimeout) {
        this.clearTimeout(this.recalcTimeout);
        this.recalcTimeout = null;
      }
      if (this.windResetTimeout) {
        this.clearTimeout(this.windResetTimeout);
        this.windResetTimeout = null;
      }
      this.setState('info.connection', false, true);
      this.log.info('Sun Shade Control adapter stopped.');
      callback();
    } catch (e) {
      callback();
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  /**
   * @param {Partial<utils.AdapterOptions>} [options]
   */
  module.exports = (options) => new SunShadeControl(options);
} else {
  // otherwise start the instance directly
  new SunShadeControl();
}
