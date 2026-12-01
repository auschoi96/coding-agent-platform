// Legacy `/models` module kept for backwards-compatible imports and SSR tests;
// `/models` redirects to `/parts` in `App.tsx`, and `ModelsPage` renders `PartsPage`.
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { PartsPage } from './Parts';

export function ModelsPage() {
  return (
    <div data-page-title={PAGE_PLAIN_COPY.models.title}>
      <PartsPage />
    </div>
  );
}
