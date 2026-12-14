import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-not-found',
  standalone: true,
  imports: [RouterLink],
  template: `
    <main class="not-found">
      <p class="code" aria-hidden="true">404</p>
      <h1>Page Not Found</h1>
      <p class="message">The page you're looking for doesn't exist or has been moved.</p>
      <a class="btn-home" routerLink="/dashboard">Back to Dashboard</a>
    </main>
  `,
  styles: [
    `
      .not-found {
        padding: 4rem 1.5rem;
        text-align: center;
        max-width: 520px;
        margin: auto;
      }
      .code {
        font-size: 3.5rem;
        font-weight: 700;
        color: #2e7d32;
        margin: 0 0 0.5rem;
        line-height: 1;
      }
      h1 {
        margin: 0 0 0.75rem;
        font-size: 1.75rem;
      }
      .message {
        color: #555;
        margin: 0 0 1.5rem;
      }
      .btn-home {
        display: inline-block;
        padding: 0.6rem 1.5rem;
        border-radius: 6px;
        background: #2e7d32;
        color: #fff;
        text-decoration: none;
        font-weight: 500;
      }
      .btn-home:hover {
        background: #1b5e20;
      }
    `,
  ],
})
export class NotFoundComponent {}
