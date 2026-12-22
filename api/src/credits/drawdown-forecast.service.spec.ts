import { DrawdownForecastService } from './drawdown-forecast.service';

describe('DrawdownForecastService', () => {
  let service: DrawdownForecastService;

  beforeEach(() => {
    service = new DrawdownForecastService();
  });

  const daysAgo = (days: number): Date => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d;
  };

  it('calculates 30, 90, and 180-day moving average velocities and depletion projections', () => {
    const history = [
      { date: daysAgo(5), tonnesRetired: 30 },
      { date: daysAgo(15), tonnesRetired: 30 },
      { date: daysAgo(45), tonnesRetired: 90 },
      { date: daysAgo(120), tonnesRetired: 120 },
      // Outside 180-day window — should be excluded from all windows
      { date: daysAgo(200), tonnesRetired: 500 },
    ];

    const result = service.calculateDrawdownProjection(
      'credit-1',
      600,
      history,
    );

    expect(result.creditId).toBe('credit-1');
    expect(result.currentInventory).toBe(600);

    // 30d: 60 tonnes / (30/30) = 60 tonnes/month
    expect(result.movingAverageVelocity.days30).toBe(60);
    // 90d: (60 + 90) / (90/30) = 150 / 3 = 50 tonnes/month
    expect(result.movingAverageVelocity.days90).toBe(50);
    // 180d: (60 + 90 + 120) / (180/30) = 270 / 6 = 45 tonnes/month
    expect(result.movingAverageVelocity.days180).toBe(45);

    expect(result.projectedDepletionMonths.days30).toEqual({
      months: 10,
      confidence: 0.85,
    });
    expect(result.projectedDepletionMonths.days90).toEqual({
      months: 12,
      confidence: 0.7,
    });
    expect(result.projectedDepletionMonths.days180).toEqual({
      months: 600 / 45,
      confidence: 0.65,
    });
  });

  it('returns months: null (not Infinity) and confidence: 0 when velocity is 0', () => {
    const result = service.calculateDrawdownProjection('credit-empty', 500, []);

    expect(result.movingAverageVelocity).toEqual({
      days30: 0,
      days90: 0,
      days180: 0,
    });

    expect(result.projectedDepletionMonths.days30).toEqual({
      months: null,
      confidence: 0,
    });
    expect(result.projectedDepletionMonths.days90).toEqual({
      months: null,
      confidence: 0,
    });
    expect(result.projectedDepletionMonths.days180).toEqual({
      months: null,
      confidence: 0,
    });

    // Verify JSON round-trip preserves null explicitly
    const parsed = JSON.parse(JSON.stringify(result));
    expect(parsed.projectedDepletionMonths.days30.months).toBeNull();
    expect(parsed.projectedDepletionMonths.days90.months).toBeNull();
    expect(parsed.projectedDepletionMonths.days180.months).toBeNull();
  });

  it('returns months: null when currentInventory is 0 even with positive velocity', () => {
    const history = [{ date: daysAgo(5), tonnesRetired: 30 }];
    const result = service.calculateDrawdownProjection(
      'credit-zero',
      0,
      history,
    );

    expect(result.movingAverageVelocity.days30).toBe(30);
    expect(result.projectedDepletionMonths.days30).toEqual({
      months: null,
      confidence: 0,
    });
    expect(result.projectedDepletionMonths.days90).toEqual({
      months: null,
      confidence: 0,
    });
    expect(result.projectedDepletionMonths.days180).toEqual({
      months: null,
      confidence: 0,
    });
  });

  it('returns months: null for windows with no retirements while projecting active windows', () => {
    // Only retired 60 days ago: 30d velocity is 0, 90d and 180d are positive
    const history = [{ date: daysAgo(60), tonnesRetired: 90 }];
    const result = service.calculateDrawdownProjection(
      'credit-partial',
      300,
      history,
    );

    expect(result.movingAverageVelocity.days30).toBe(0);
    expect(result.projectedDepletionMonths.days30).toEqual({
      months: null,
      confidence: 0,
    });
    expect(result.movingAverageVelocity.days90).toBe(30);
    expect(result.projectedDepletionMonths.days90).toEqual({
      months: 10,
      confidence: 0.7,
    });
    expect(result.movingAverageVelocity.days180).toBe(15);
    expect(result.projectedDepletionMonths.days180).toEqual({
      months: 20,
      confidence: 0.65,
    });
  });
});
