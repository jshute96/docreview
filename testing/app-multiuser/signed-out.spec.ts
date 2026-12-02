/**
 * What a browser with no docreview session gets: the login page in place of
 * every app page, and "Unauthorized" from the API. A signed-in browser is sent
 * from the login page to the doc list.
 *
 * No Google sign-in is started, and nothing calls Google.
 */

import { test, expect } from './fixtures';
import { TEST_BASE_URL } from '../shared/test-env';

test.describe('Signed out', () => {
  test('app pages redirect to the login page, and the API answers 401', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      for (const path of ['/docs', '/add', '/comments/no-such-doc', '/open?doc=abc']) {
        await page.goto(`${TEST_BASE_URL}${path}`);
        await expect(page, path).toHaveURL(`${TEST_BASE_URL}/login`);
      }
      await expect(page.getByRole('heading', { name: 'Docreview' })).toBeVisible();
      await expect(page.getByRole('button', { name: /Sign in with Google/i })).toBeVisible();

      for (const path of ['/api/docs', '/api/labels']) {
        const res = await context.request.get(`${TEST_BASE_URL}${path}`);
        expect(res.status(), path).toBe(401);
      }
      const write = await context.request.post(`${TEST_BASE_URL}/api/docs/metadata`, { data: { googleDocIds: ['abc'] } });
      expect(write.status()).toBe(401);
    } finally {
      await context.close();
    }
  });

  test('the login page explains a refused sign-in', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`${TEST_BASE_URL}/login?error=AccessDenied`);
      await expect(page.getByText('Access Denied', { exact: true })).toBeVisible();
      await expect(page.getByText('Your account is not authorized to use this application.')).toBeVisible();
      await expect(page.getByRole('button', { name: /Sign in with Google/i })).toBeVisible();

      await page.goto(`${TEST_BASE_URL}/login?error=Configuration`);
      await expect(page.getByText('Error: Configuration')).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('a signed-in browser is sent from the login page to the doc list', async ({ reviewer }) => {
    await reviewer.page.goto(`${TEST_BASE_URL}/login`);
    await expect(reviewer.page).toHaveURL(`${TEST_BASE_URL}/docs`);
  });
});
