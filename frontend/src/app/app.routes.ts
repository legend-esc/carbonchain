import { Routes } from '@angular/router';
import { DashboardComponent } from './dashboard/dashboard.component';
import { MarketplaceComponent } from './marketplace/marketplace.component';
import { RetireComponent } from './retire/retire.component';
import { CreditDetailComponent } from './credits/credit-detail.component';
import { ProjectDetailComponent } from './projects/project-detail.component';
import { ConnectWalletComponent } from './core/components/connect-wallet.component';
import { AdminComponent } from './admin/admin.component';
import { OfflineComponent } from './offline/offline.component';
import { CertificatesComponent } from './certificates/certificates.component';
import { PortfolioComponent } from './portfolio/portfolio.component';
import { VerifierApplyComponent } from './verifier/verifier-apply.component';
import { VerifierStatusComponent } from './verifier/verifier-status.component';
import { authGuard } from './core/guards/auth.guard';
import { adminGuard } from './core/guards/admin.guard';

export const routes: Routes = [
  { path: '', redirectTo: 'dashboard', pathMatch: 'full' },
  { path: 'connect-wallet', component: ConnectWalletComponent },
  { path: 'offline', component: OfflineComponent },
  { path: 'dashboard', component: DashboardComponent, canActivate: [authGuard] },
  { path: 'portfolio', component: PortfolioComponent, canActivate: [authGuard] },
  { path: 'marketplace', component: MarketplaceComponent, canActivate: [authGuard] },
  { path: 'retire', component: RetireComponent, canActivate: [authGuard] },
  {
    path: 'retire/wizard',
    loadComponent: () =>
      import('./retire/retire-wizard.component').then((m) => m.RetireWizardComponent),
    canActivate: [authGuard],
  },
  { path: 'credits/:id', component: CreditDetailComponent, canActivate: [authGuard] },
  {
    path: 'projects',
    loadComponent: () =>
      import('./projects/projects-list.component').then((m) => m.ProjectsListComponent),
    canActivate: [authGuard],
  },
  { path: 'projects/:id', component: ProjectDetailComponent, canActivate: [authGuard] },
  { path: 'admin', component: AdminComponent, canActivate: [authGuard, adminGuard] },
  {
    path: 'certificates',
    loadComponent: () =>
      import('./certificates/certificates-list.component').then((m) => m.CertificatesListComponent),
    canActivate: [authGuard],
  },
  {
    path: 'certificates/:id',
    component: CertificatesComponent,
    canActivate: [authGuard],
  },
  { path: 'verifier/apply', component: VerifierApplyComponent },
  { path: 'verifier/status/:address', component: VerifierStatusComponent },
  {
    path: 'verifier/inspect/:projectId',
    loadComponent: () =>
      import('./verifier/verifier-inspection.component').then((m) => m.VerifierInspectionComponent),
    canActivate: [authGuard],
  },
  {
    path: '**',
    loadComponent: () =>
      import('./not-found/not-found.component').then((m) => m.NotFoundComponent),
  },
];
