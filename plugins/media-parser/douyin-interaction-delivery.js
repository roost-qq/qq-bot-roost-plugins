import { createBiliInteractionDelivery } from './bili-interaction-delivery.js';
import { renderInteraction, safeInteractionLink } from './douyin-interaction-content.js';
export function createDouyinInteractionDelivery(options) {
  return createBiliInteractionDelivery({ ...options, profile: {
    label: '抖音', shortPrefix: 'DYI', namespace: 'douyin-interaction',
    render: renderInteraction, safeLink: safeInteractionLink,
    freezeQueuedTarget: true,
  } });
}
