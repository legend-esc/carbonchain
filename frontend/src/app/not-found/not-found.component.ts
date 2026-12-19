import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

/**
 * Fallback page rendered for unmatched routes (`**`).
 */
@Component({
  selector: 'app-not-found',
  standalone: true,
  imports: [RouterLink],
  template: `
    <main class="not-found" aria-labelledby="not-found-title">
      <p class="code" aria-hidden="true">404</p>
      <h1 id="not-found-title">Page Not Found</h1>
      <p class="message">
        The page you are looking for does not exist or may have been moved.
      </p>
      <a class="btn-home" routerLink="/dashboard">Back to Dashboard</a>
    </main>
  `,
  styles: [
    `
      .not-found {
        max-width: 520px;
        margin: 4rem auto;
        padding: 2rem;
        text-align: center;
      }
      .code {
        font-size: 4rem;
        font-weight: 700;
        color: #2e7d32;
        margin: 0 0 0.5rem;
        line-height: 1;
      }
      h1 {
        margin: 0 0 0.75rem;
        font-size: 1.5rem;
      }
      .message {
        color: #555;
        margin: 0 0 1.5rem;
      }
      .btn-home {
        display: inline-block;
        padding: 0.6rem 1.25rem;
        background: #2e7d32;
        color: #fff;
        border-radius: 6px;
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
