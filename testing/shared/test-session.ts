/**
 * Docreview sessions for live tests.
 *
 * Google blocks sign-in from automated browsers, so live tests never log in.
 * They reuse a session that a manual login left in the test database, by
 * setting its token as the session cookie.
 */

import { getTestDb } from './test-db';

/** Cookie name NextAuth v5 uses for database sessions over HTTP */
export const SESSION_COOKIE = 'authjs.session-token';

/** How to create a session by hand, appended to "no session" errors. */
export const MANUAL_LOGIN_HELP =
  'Log in manually first:\n' +
  '  1. testing/dev-test.sh           # start test server on port 3009\n' +
  '  2. testing/open-browser-live.sh  # open Chrome and log in\n' +
  'See testing/app-multiuser/README.md for logging in the second user.';

/** The newest unexpired session token for a user in the test database, if any. */
export async function findSessionToken(email: string): Promise<string | undefined> {
  const session = await getTestDb().session.findFirst({
    where: { expires: { gt: new Date() }, user: { email } },
    orderBy: { expires: 'desc' },
  });
  return session?.sessionToken;
}

/** The session cookie for a user. Throws with login instructions when there is no session. */
export async function getSessionCookie(email: string) {
  const token = await findSessionToken(email);
  if (!token) {
    throw new Error(`No valid session for ${email} in the test database.\n${MANUAL_LOGIN_HELP}`);
  }
  return { name: SESSION_COOKIE, value: token, domain: 'localhost', path: '/' };
}
