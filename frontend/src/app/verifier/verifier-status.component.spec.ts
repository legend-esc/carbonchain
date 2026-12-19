import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';
import { VerifierStatusComponent } from './verifier-status.component';
import { ApiService } from '../core/services/api.service';
import { ToastService } from '../core/services/toast.service';

const VALID_ADDRESS = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

describe('VerifierStatusComponent', () => {
  let fixture: ComponentFixture<VerifierStatusComponent>;
  let component: VerifierStatusComponent;
  let apiSpy: { getVerifierApplication: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    apiSpy = {
      getVerifierApplication: vi.fn().mockReturnValue(
        of({
          address: VALID_ADDRESS,
          name: 'EcoVerifier',
          capabilities: ['REDD+'],
          documentsCid: 'bafybeidocs',
          stakeToken: 'native',
          stakeAmount: '10000000000',
          status: 'pending',
          reviewedBy: null,
          createdAt: new Date('2025-03-15T12:00:00Z'),
          updatedAt: null,
        }),
      ),
    };

    await TestBed.configureTestingModule({
      imports: [VerifierStatusComponent],
      providers: [
        { provide: ApiService, useValue: apiSpy },
        { provide: ToastService, useValue: { showError: vi.fn(), showSuccess: vi.fn() } },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => null } } } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(VerifierStatusComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('updates the address signal when typing into the Stellar address input', () => {
    const input = fixture.nativeElement.querySelector('#status-address') as HTMLInputElement;
    expect(input).toBeTruthy();

    input.value = VALID_ADDRESS;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(component.address()).toBe(VALID_ADDRESS);
    expect(component.addressError()).toBeNull();
  });

  it('shows stellarAddressValidator feedback for an invalid Stellar address', () => {
    const input = fixture.nativeElement.querySelector('#status-address') as HTMLInputElement;
    input.value = 'invalid-address';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(component.addressError()).toBeTruthy();
    const err = fixture.nativeElement.querySelector('.field-error') as HTMLElement;
    expect(err).toBeTruthy();
    const btn = fixture.nativeElement.querySelector('.btn-primary') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('renders submitted date in the current era (ms) and stakeAmount in XLM', async () => {
    component.address.set(VALID_ADDRESS);
    await component.check();
    fixture.detectChanges();

    const meta = fixture.nativeElement.querySelector('.meta') as HTMLElement;
    expect(meta.textContent).toContain('2025');
    expect(meta.textContent).not.toContain('1970');

    const stakePreview = fixture.nativeElement.querySelector('.stake-preview') as HTMLElement;
    expect(stakePreview.textContent).toContain('1,000 XLM');
    expect(stakePreview.textContent).not.toContain('stroops');
  });
});
