/**
 * Re-export shim: the canonical stroop ↔ XLM conversion utilities live in
 * `shared/index.ts` (single source of truth shared with the frontend).
 * Existing API imports from this module keep working; new code should
 * import from `@shared` directly.
 */
export {
  STROOPS_PER_XLM,
  stroopsToXlm,
  xlmToStroops,
  formatXlm,
} from '@shared';
