// Share atomic persistence/capacity validation, with a separate file and ID domain.
import { createBiliInteractionStore, createInteractionAccount, createCategoryState } from './bili-interaction-store.js';
export { createInteractionAccount, createCategoryState };
export function createDouyinInteractionStore(options) {
  return createBiliInteractionStore({ ...options, file: 'douyin-interaction-state.json', shortPrefix: 'DYI-' });
}
