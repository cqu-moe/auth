import type { Locator, Page } from 'playwright-core';

/** Check the actual hit areas after responsive styles and component variants are applied. */
export async function checkTouchTargets(page: Page, controls: Record<string, Locator>) {
  const original = page.viewportSize();
  if (!original) throw new Error('Mobile viewport is required');
  try {
    for (const width of [320, 390]) {
      await page.setViewportSize({ ...original, width });
      for (const [label, control] of Object.entries(controls)) {
        const box = await control.boundingBox();
        if (!box || box.width < 44 || box.height < 44) {
          const size = box ? `${box.width}×${box.height}` : 'hidden';
          throw new Error(`${label} at ${width}px is ${size}, expected at least 44×44`);
        }
      }
    }
  } finally {
    await page.setViewportSize(original);
  }
}
