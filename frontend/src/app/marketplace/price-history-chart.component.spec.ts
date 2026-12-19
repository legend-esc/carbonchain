import { ComponentFixture, TestBed } from '@angular/core/testing';

import { PriceHistoryChartComponent } from './price-history-chart.component';
import { type PricePoint } from '../core/store/market-events.store';
import { type SorobanEvent } from '../core/services/api.service';

function makePoint(id: string, timestamp: number, price: number): PricePoint {
  return {
    timestamp,
    price,
    event: {
      id,
      type: 'OfferListed',
      contractId: 'C1',
      ledger: 1,
      timestamp,
      data: { price_xlm: String(price) },
    } as SorobanEvent,
  };
}

describe('PriceHistoryChartComponent', () => {
  let fixture: ComponentFixture<PriceHistoryChartComponent>;
  let component: PriceHistoryChartComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PriceHistoryChartComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(PriceHistoryChartComponent);
    component = fixture.componentInstance;
  });

  it('places maxPrice at the top gridline and minPrice at the bottom gridline', () => {
    const low = 10_000_000; // 1 XLM
    const high = 30_000_000; // 3 XLM
    fixture.componentRef.setInput('series', [
      makePoint('e1', 1000, low),
      makePoint('e2', 2000, high),
    ]);
    fixture.detectChanges();

    const lines = component.gridLines();
    expect(lines).toHaveLength(5);

    const minLine = lines.find((l) => l.value === 0)!;
    const maxLine = lines.find((l) => l.value === 1)!;
    const plotH = component.height - component.padding.top - component.padding.bottom;

    expect(maxLine.y).toBeCloseTo(component.padding.top, 5);
    expect(minLine.y).toBeCloseTo(component.padding.top + plotH, 5);
    expect(Number(maxLine.label)).toBeGreaterThan(Number(minLine.label));
  });

  it('aligns gridline Y-coordinate ordering with plotted data points', () => {
    const low = 10_000_000;
    const high = 20_000_000;
    fixture.componentRef.setInput('series', [
      makePoint('e1', 1000, low),
      makePoint('e2', 2000, high),
    ]);
    fixture.detectChanges();

    const plotted = component.plotted();
    const lines = component.gridLines();
    const minLine = lines.find((l) => l.value === 0)!;
    const maxLine = lines.find((l) => l.value === 1)!;

    // Higher price has a smaller SVG y coordinate (closer to top)
    expect(plotted[1].cy).toBeLessThan(plotted[0].cy);
    expect(maxLine.y).toBeLessThan(minLine.y);
    // Plotted points stay strictly within [maxLine.y, minLine.y]
    expect(plotted[1].cy).toBeGreaterThan(maxLine.y);
    expect(plotted[0].cy).toBeLessThan(minLine.y);
  });

  it('renders SVG axis labels in top-to-bottom descending price order', () => {
    fixture.componentRef.setInput('series', [
      makePoint('e1', 1000, 10_000_000),
      makePoint('e2', 2000, 50_000_000),
    ]);
    fixture.detectChanges();

    const gridTexts = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('g text.chart__axis-label'),
    ).map((el) => ({
      y: Number(el.getAttribute('y')),
      value: Number(el.textContent?.trim()),
    }));

    expect(gridTexts.length).toBe(5);
    // Sort by y ascending (top of SVG to bottom of SVG) -> prices must descend
    const byTop = [...gridTexts].sort((a, b) => a.y - b.y);
    for (let i = 1; i < byTop.length; i++) {
      expect(byTop[i].value).toBeLessThan(byTop[i - 1].value);
    }
  });
});
