export { createDilliGrid } from './dilli-grid.js';
import { createDilliGrid } from './dilli-grid.js';
export function createSheet(document, options) {
  return createDilliGrid(document, { ...options, sheetContract: true });
}
export { dilliGridCss } from './dilli-grid-styles.js';
export { TABULATOR_ASSETS, TABULATOR_MANIFEST } from './tabulator-assets.generated.js';
