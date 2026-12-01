/**
 * Google API clients for live tests.
 *
 * Creates an authenticated OAuth client from the tokens a manual login stored
 * in the test database. Useful for changing Google Docs programmatically
 * during test setup, as either test user.
 */

import { OAuth2Client } from 'google-auth-library';
import { drive as createDrive } from '@googleapis/drive';
import { getTestDb } from './test-db';
import { readEnvVar, getFirstTestUser } from './test-env';
import { MANUAL_LOGIN_HELP } from './test-session';

/**
 * Get an authenticated OAuth client for a test user, by email.
 * The client refreshes its access token as needed. The refreshed token is not
 * written back to the database.
 */
export async function getTestAuthClient(email: string): Promise<OAuth2Client> {
  const account = await getTestDb().account.findFirst({
    where: { user: { email }, provider: 'google' },
  });

  if (!account?.refresh_token) {
    throw new Error(`No Google account found for ${email} in the test database.\n${MANUAL_LOGIN_HELP}`);
  }

  const clientId = readEnvVar('AUTH_GOOGLE_ID');
  const clientSecret = readEnvVar('AUTH_GOOGLE_SECRET');
  if (!clientId || !clientSecret) {
    throw new Error('AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET must be set in .env');
  }

  const oauth2Client = new OAuth2Client(clientId, clientSecret);
  oauth2Client.setCredentials({
    access_token: account.access_token ?? undefined,
    refresh_token: account.refresh_token,
    expiry_date: account.expires_at ? account.expires_at * 1000 : undefined,
  });
  return oauth2Client;
}

/** Get an authenticated OAuth client for the first test user. */
export async function getTestDriveClient() {
  const testUser = getFirstTestUser();
  if (!testUser) throw new Error('No test user found in test_users.json');
  return getTestAuthClient(testUser.user);
}

/** Create a Drive v3 service instance from an auth client. */
export function createTestDriveService(auth: OAuth2Client) {
  return createDrive({ version: 'v3', auth });
}
