import { BadRequestException } from '@nestjs/common';
import { GeoJsonValidationService } from './geojson-validation.service';

describe('GeoJsonValidationService (#1544)', () => {
  let service: GeoJsonValidationService;

  beforeEach(() => {
    service = new GeoJsonValidationService();
  });

  describe('rectangular polygons & area calculation', () => {
    it('computes accurate positive area in hectares for an axis-aligned rectangle', () => {
      // ~0.01° x 0.01° near the equator ≈ 1.11 km x 1.11 km ≈ 123.6 hectares
      const rect = [
        [
          [0, 0],
          [0.01, 0],
          [0.01, 0.01],
          [0, 0.01],
          [0, 0],
        ],
      ];

      const result = service.validatePolygon(rect);
      expect(result.valid).toBe(true);
      expect(result.area_hectares).toBeGreaterThan(100);
      expect(result.area_hectares).toBeLessThan(150);
    });

    it('computes positive area for a mid-latitude axis-aligned rectangle', () => {
      // 0.005° x 0.005° around 45°N
      const rect = [
        [
          [-120.0, 45.0],
          [-119.995, 45.0],
          [-119.995, 45.005],
          [-120.0, 45.005],
          [-120.0, 45.0],
        ],
      ];

      const result = service.validatePolygon(rect);
      expect(result.valid).toBe(true);
      expect(result.area_hectares).toBeGreaterThan(15);
      expect(result.area_hectares).toBeLessThan(30);
    });

    it('subtracts interior hole area from exterior polygon area', () => {
      const outerOnly = [
        [
          [0, 0],
          [0.02, 0],
          [0.02, 0.02],
          [0, 0.02],
          [0, 0],
        ],
      ];
      const withHole = [
        outerOnly[0],
        [
          [0.005, 0.005],
          [0.015, 0.005],
          [0.015, 0.015],
          [0.005, 0.015],
          [0.005, 0.005],
        ],
      ];

      const outerRes = service.validatePolygon(outerOnly);
      const holeRes = service.validatePolygon(withHole);

      expect(holeRes.valid).toBe(true);
      expect(holeRes.area_hectares).toBeLessThan(outerRes.area_hectares);
      expect(holeRes.area_hectares).toBeCloseTo(
        outerRes.area_hectares * 0.75,
        0,
      );
    });
  });

  describe('area bounds rejection', () => {
    it('rejects polygons smaller than 0.01 hectares', () => {
      // ~1m x 1m ≈ 0.0001 hectares
      const tiny = [
        [
          [0, 0],
          [0.00001, 0],
          [0.00001, 0.00001],
          [0, 0.00001],
          [0, 0],
        ],
      ];

      expect(() => service.validatePolygon(tiny)).toThrow(BadRequestException);
    });

    it('rejects polygons larger than 10,000,000 hectares', () => {
      // 10° x 10° near equator ≈ 123,000,000 hectares
      const huge = [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
      ];

      expect(() => service.validatePolygon(huge)).toThrow(BadRequestException);
    });
  });

  describe('coordinate bounds & ring integrity', () => {
    it('rejects longitude < -180 or > 180', () => {
      const badLonHigh = [
        [
          [181, 0],
          [181.01, 0],
          [181.01, 0.01],
          [181, 0.01],
          [181, 0],
        ],
      ];
      const badLonLow = [
        [
          [-181, 0],
          [-180.99, 0],
          [-180.99, 0.01],
          [-181, 0.01],
          [-181, 0],
        ],
      ];

      expect(() => service.validatePolygon(badLonHigh)).toThrow(
        BadRequestException,
      );
      expect(() => service.validatePolygon(badLonLow)).toThrow(
        BadRequestException,
      );
    });

    it('rejects latitude < -90 or > 90', () => {
      const badLatHigh = [
        [
          [0, 90.5],
          [0.01, 90.5],
          [0.01, 90.51],
          [0, 90.51],
          [0, 90.5],
        ],
      ];
      const badLatLow = [
        [
          [0, -90.5],
          [0.01, -90.5],
          [0.01, -90.49],
          [0, -90.49],
          [0, -90.5],
        ],
      ];

      expect(() => service.validatePolygon(badLatHigh)).toThrow(
        BadRequestException,
      );
      expect(() => service.validatePolygon(badLatLow)).toThrow(
        BadRequestException,
      );
    });

    it('rejects out-of-range coordinates inside an interior hole', () => {
      const badHole = [
        [
          [0, 0],
          [0.02, 0],
          [0.02, 0.02],
          [0, 0.02],
          [0, 0],
        ],
        [
          [200, 0.005],
          [200.01, 0.005],
          [200.01, 0.015],
          [200, 0.015],
          [200, 0.005],
        ],
      ];

      expect(() => service.validatePolygon(badHole)).toThrow(
        BadRequestException,
      );
    });

    it('rejects unclosed rings', () => {
      const unclosed = [
        [
          [0, 0],
          [0.01, 0],
          [0.01, 0.01],
          [0, 0.01],
        ],
      ];

      expect(() => service.validatePolygon(unclosed)).toThrow(
        BadRequestException,
      );
    });

    it('rejects self-intersecting exterior rings (bowtie)', () => {
      const bowtie = [
        [
          [0, 0],
          [0.01, 0.01],
          [0.01, 0],
          [0, 0.01],
          [0, 0],
        ],
      ];

      expect(() => service.validatePolygon(bowtie)).toThrow(
        BadRequestException,
      );
    });

    it('rejects self-intersecting interior hole rings', () => {
      const bowtieHole = [
        [
          [0, 0],
          [0.02, 0],
          [0.02, 0.02],
          [0, 0.02],
          [0, 0],
        ],
        [
          [0.005, 0.005],
          [0.015, 0.015],
          [0.015, 0.005],
          [0.005, 0.015],
          [0.005, 0.005],
        ],
      ];

      expect(() => service.validatePolygon(bowtieHole)).toThrow(
        BadRequestException,
      );
    });
  });
});
