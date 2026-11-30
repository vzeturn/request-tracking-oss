import { test, pageAs, expect } from './fixtures';

test('roadmap page links to the shareable artifact in a new tab', async ({ browser }) => {
  const page = await pageAs(browser, 'owner');
  await page.goto('/roadmap');
  const link = page.getByRole('link', { name: /Mở bản artifact/ });
  await expect(link).toHaveAttribute('href', /^https:\/\/claude\.ai\/code\/artifact\//);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/);
});
