import { TestBed } from '@angular/core/testing';
import { type PricePoint } from '../core/store/market-events.store';
import { PriceHistoryChartComponent } from './price-history-chart.component';

describe('PriceHistoryChartComponent', () => {
  it('places higher prices above lower prices on the grid and plotted series', async () => {
    await TestBed.configureTestingModule({
      imports: [PriceHistoryChartComponent],
    }).compileComponents();
    const fixture = TestBed.createComponent(PriceHistoryChartComponent);
    const series: PricePoint[] = [20_000_000, 80_000_000].map((price, index) => {
      const timestamp = 1_700_000_000 + index * 60;
      return {
        timestamp,
        price,
        event: {
          id: String(index),
          type: 'OfferPriceChanged',
          contractId: 'market',
          ledger: index,
          timestamp,
          data: {},
        },
      };
    });
    fixture.componentRef.setInput('series', series);
    fixture.detectChanges();

    const component = fixture.componentInstance;
    const grid = [...component.gridLines()].sort((a, b) => a.y - b.y);
    const [lowPoint, highPoint] = component.plotted();

    expect(grid[0].label).toBe(component.formatPrice(86_000_000));
    expect(grid.at(-1)?.label).toBe(component.formatPrice(14_000_000));
    expect(grid[0].y).toBeLessThan(highPoint.cy);
    expect(highPoint.cy).toBeLessThan(lowPoint.cy);
    expect(lowPoint.cy).toBeLessThan(grid.at(-1)!.y);
  });
});
