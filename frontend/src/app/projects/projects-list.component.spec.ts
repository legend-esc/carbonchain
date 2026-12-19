import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ProjectsListComponent } from './projects-list.component';
import { ApiService } from '../core/services/api.service';
import { ProjectProfile } from '@shared';

const MOCK_PROJECTS: ProjectProfile[] = [
  {
    id: 'proj-1',
    name: 'Amazon Conservation',
    developer: 'EcoOrg',
    location: 'Brazil',
    methodology: 'REDD+',
    description: 'Forest protection',
    documents_cid: 'bafybei1',
  },
  {
    id: 'proj-2',
    name: 'Kenya Agroforestry',
    developer: 'GreenKenya',
    location: 'Kenya',
    methodology: 'VM0042',
    description: 'Agroforestry',
    documents_cid: '',
  },
];

describe('ProjectsListComponent', () => {
  let fixture: ComponentFixture<ProjectsListComponent>;
  let component: ProjectsListComponent;
  let apiSpy: { listProjects: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    apiSpy = {
      listProjects: vi.fn().mockReturnValue(of(MOCK_PROJECTS)),
    };

    await TestBed.configureTestingModule({
      imports: [ProjectsListComponent],
      providers: [provideRouter([]), { provide: ApiService, useValue: apiSpy }],
    }).compileComponents();

    fixture = TestBed.createComponent(ProjectsListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('creates the component and loads projects in list view by default', () => {
    expect(component).toBeTruthy();
    expect(component.viewMode()).toBe('list');
    const rows = fixture.nativeElement.querySelectorAll('.projects-row');
    expect(rows.length).toBe(2);
    expect(fixture.nativeElement.querySelector('app-project-map')).toBeNull();
  });

  it('filters projects by search term and methodology', () => {
    component.searchTerm.set('Kenya');
    fixture.detectChanges();
    expect(component.filteredProjects().map((p) => p.id)).toEqual(['proj-2']);

    component.searchTerm.set('');
    component.selectedMethodology.set('REDD+');
    fixture.detectChanges();
    expect(component.filteredProjects().map((p) => p.id)).toEqual(['proj-1']);
  });

  it('toggles between List and Map views and mounts app-project-map', () => {
    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('.view-toggle__btn'),
    ) as HTMLButtonElement[];
    const mapBtn = buttons.find((b) => b.textContent?.trim() === 'Map')!;
    const listBtn = buttons.find((b) => b.textContent?.trim() === 'List')!;

    mapBtn.click();
    fixture.detectChanges();
    expect(component.viewMode()).toBe('map');
    expect(fixture.nativeElement.querySelector('app-project-map')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.projects-table')).toBeNull();

    listBtn.click();
    fixture.detectChanges();
    expect(component.viewMode()).toBe('list');
    expect(fixture.nativeElement.querySelector('app-project-map')).toBeNull();
    expect(fixture.nativeElement.querySelector('.projects-table')).not.toBeNull();
  });

  it('displays error state when listProjects fails', async () => {
    apiSpy.listProjects.mockReturnValue(throwError(() => new Error('API offline')));
    fixture = TestBed.createComponent(ProjectsListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.error()).toBe('API offline');
    expect(fixture.nativeElement.querySelector('.error')?.textContent).toContain('API offline');
  });
});
