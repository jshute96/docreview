/**
 * Playwright setup: ensure we have a valid session for app-live tests.
 *
 * Looks up a non-expired session for the first test user in the test database
 * and sets the authjs session cookie directly. This avoids interactive
 * Google OAuth login (which Google blocks in automated browsers).
 *
 * If no valid session exists, the test fails with instructions to log in
 * manually via open-browser-live.sh first.
 */

import { test as setup, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { disconnectTestDb } from '../shared/test-db';
import { getFirstTestUser } from '../shared/test-env';
import { getSessionCookie } from '../shared/test-session';

const AUTH_DIR = path.join(__dirname, '.auth');
const AUTH_FILE = path.join(AUTH_DIR, 'user.json');

setup('authenticate', async ({ page, context }) => {
  // Try to reuse saved auth state first
  if (fs.existsSync(AUTH_FILE)) {
    const state = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf-8'));
    if (state.cookies?.length) {
      await context.addCookies(state.cookies);
    }
    // Login page redirects to /docs server-side if the session is valid
    await page.goto('/login');
    if (page.url().includes('/docs')) {
      return;
    }
  }

  // Look up a valid session from the test DB
  const testUser = getFirstTestUser();
  if (!testUser) throw new Error('No test user found in test_users.json');

  try {
    await context.addCookies([await getSessionCookie(testUser.user)]);

    // Verify the session works
    await page.goto('/login');
    expect(page.url()).toContain('/docs');

    // Save auth state for faster startup on subsequent runs
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    await context.storageState({ path: AUTH_FILE });
  } finally {
    await disconnectTestDb();
  }
});
