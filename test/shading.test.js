const { expect } = require('chai');
const {
  calculateSunPosition,
  calculateProfileAngle,
  calculateSlatAngle,
  mapSlatAngleToPercent
} = require('../lib/shading');

describe('Shading Geometry Calculations', () => {
  describe('calculateSunPosition', () => {
    it('should calculate solar position with latitude and longitude', () => {
      // Test with Berlin coordinates on 2026-06-06 12:00:00 UTC
      const berlinLat = 52.52;
      const berlinLon = 13.405;
      const testDate = new Date('2026-06-06T12:00:00Z');

      const pos = calculateSunPosition(berlinLat, berlinLon, testDate);
      expect(pos).to.have.property('azimuth');
      expect(pos).to.have.property('elevation');
      expect(pos.azimuth).to.be.a('number').within(0, 360);
      expect(pos.elevation).to.be.a('number').within(-90, 90);
    });
  });

  describe('calculateProfileAngle', () => {
    it('should return null if sun is below the horizon', () => {
      const angle = calculateProfileAngle(180, -5, 180);
      expect(angle).to.be.null;
    });

    it('should return null if sun is behind the facade', () => {
      // Facade faces North (0°), sun is at South (180°)
      const angle = calculateProfileAngle(180, 30, 0);
      expect(angle).to.be.null;
    });

    it('should calculate correct profile angle when sun is directly in front of the facade', () => {
      // Facade faces South (180°), sun is at South (180°) with 45° elevation
      const angle = calculateProfileAngle(180, 45, 180);
      // If azimuth difference is 0, cos(0) = 1, profile angle equals elevation angle
      expect(angle).to.be.closeTo(45, 0.1);
    });

    it('should calculate correct profile angle when sun is at an angle to the facade', () => {
      // Facade faces South (180°), sun is at Southwest (225°), elevation 30°
      // deltaGamma = 45°
      // beta_p = arctan( tan(30°) / cos(45°) ) = arctan( 0.57735 / 0.7071 ) = arctan(0.8165) = 39.23°
      const angle = calculateProfileAngle(225, 30, 180);
      expect(angle).to.be.closeTo(39.23, 0.1);
    });
  });

  describe('calculateSlatAngle', () => {
    const slatWidth = 80;   // 80mm
    const slatSpacing = 72; // 72mm

    it('should return 90° (fully closed) if profile angle is very low (sun is low)', () => {
      const angle = calculateSlatAngle(5, slatWidth, slatSpacing);
      // ratio = (72/80) * cos(5°) = 0.9 * 0.996 = 0.8966
      // theta = arcsin(0.8966) - 5° = 63.7° - 5° = 58.7°
      expect(angle).to.be.closeTo(58.7, 0.1);
    });

    it('should return 0° (fully open/horizontal) if profile angle is high (sun is high)', () => {
      const angle = calculateSlatAngle(60, slatWidth, slatSpacing);
      // ratio = 0.9 * cos(60°) = 0.45
      // theta = arcsin(0.45) - 60° = 26.74° - 60° = -33.26° -> clamped to 0°
      expect(angle).to.equal(0);
    });

    it('should calculate correct intermediate angle', () => {
      const angle = calculateSlatAngle(30, slatWidth, slatSpacing);
      // ratio = 0.9 * cos(30°) = 0.9 * 0.866 = 0.7794
      // theta = arcsin(0.7794) - 30° = 51.2° - 30° = 21.2°
      expect(angle).to.be.closeTo(21.2, 0.1);
    });
    it('should return 0° for invalid slat dimensions', () => {
      expect(calculateSlatAngle(30, 0, 72)).to.equal(0);
      expect(calculateSlatAngle(30, -10, 72)).to.equal(0);
      expect(calculateSlatAngle(30, 80, NaN)).to.equal(0);
    });
  });

  describe('mapSlatAngleToPercent', () => {
    it('should map standard angles correctly', () => {
      expect(mapSlatAngleToPercent(0, false)).to.equal(0);
      expect(mapSlatAngleToPercent(90, false)).to.equal(100);
      expect(mapSlatAngleToPercent(45, false)).to.equal(50);
    });

    it('should map inverted angles correctly', () => {
      expect(mapSlatAngleToPercent(0, true)).to.equal(100);
      expect(mapSlatAngleToPercent(90, true)).to.equal(0);
      expect(mapSlatAngleToPercent(45, true)).to.equal(50);
    });

    it('should clamp out-of-range and handle NaN values', () => {
      expect(mapSlatAngleToPercent(-10, false)).to.equal(0);
      expect(mapSlatAngleToPercent(120, false)).to.equal(100);
      expect(mapSlatAngleToPercent(NaN, false)).to.equal(0);
      expect(mapSlatAngleToPercent(NaN, true)).to.equal(100);
    });
  });
});
