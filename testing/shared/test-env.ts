/**
 * Shared test environment configuration.
 *
 * Reads the production .env, derives the test DATABASE_URL, and provides
 * constants used by all Playwright configs that run a real docreview instance.
 * Also gives the environment for the browsers that any test config launches.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PROJECT_DIR = path.resolve(__dirname, '../..');
const ENV_FILE = path.join(PROJECT_DIR, '.env');

/** Read a value from the .env file, without the quotes it may be wrapped in. */
export function readEnvVar(name: string): string | undefined {
  if (!fs.existsSync(ENV_FILE)) return undefined;
  const content = fs.readFileSync(ENV_FILE, 'utf-8');
  const match = content.match(new RegExp(`^${name}=(.+)$`, 'm'));
  if (!match) return undefined;
  const value = match[1].trim();
  const quoted = value.match(/^(["'])(.*)\1$/);
  return quoted ? quoted[2] : value;
}

/** Production DATABASE_URL from .env */
const PROD_DATABASE_URL = readEnvVar('DATABASE_URL');

/** Test database URL — same connection but database name is docreview_test */
export const TEST_DATABASE_URL = PROD_DATABASE_URL
  ? PROD_DATABASE_URL.replace(/\/[^/]*$/, '/docreview_test')
  : 'postgresql://localhost:5432/docreview_test';

/** Port for the test docreview instance */
export const TEST_PORT = 3010;

/** Base URL for the test docreview instance */
export const TEST_BASE_URL = `http://localhost:${TEST_PORT}`;

/**
 * Build the shell command to start Next.js for testing.
 *
 * @param offline - Whether to enable OFFLINE_MODE (default: true)
 */
export function buildServerCommand(opts: { offline?: boolean; userId?: string } = {}): string {
  const offline = opts.offline ?? true;
  const env = [
    `DATABASE_URL=${TEST_DATABASE_URL}`,
    `PORT=${TEST_PORT}`,
    `AUTH_TRUST_HOST=true`,
    `NEXT_DIST_DIR=.next-test`,
    // See next.config.ts: a stale on-disk build cache can put pages in a reload loop.
    `NEXT_NO_DEV_CACHE=1`,
    offline ? 'OFFLINE_MODE=true' : '',
    opts.userId ? `OFFLINE_USER_ID=${opts.userId}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  // Skip check-deps and check-db for faster startup in tests
  return `${env} pnpm exec next dev --port ${TEST_PORT}`;
}

/** Project root directory */
export const PROJECT_ROOT = PROJECT_DIR;

/**
 * Temp folder for the browsers that the tests launch, given to them as TMPDIR.
 *
 * Browsers leave empty folders in their temp folder. Chrome starts a component
 * download at launch, and a browser that closes before the download finishes
 * leaves its `com.google.Chrome.chrome_chrome_url_fetcher_.*` folder behind
 * (`--disable-component-update` doesn't stop this download). A Chromium that
 * is killed leaves its `org.chromium.Chromium.*` folder. Setting TMPDIR puts
 * these leftovers here instead of in /tmp.
 *
 * The folder name has the OS username, because a folder that one OS user made
 * can't be written by another OS user on the same machine.
 */
const BROWSER_TMPDIR = path.join(os.tmpdir(), `docreview-test-browser-${os.userInfo().username}`);

/**
 * The environment for a browser that a test launches, with TMPDIR set to
 * BROWSER_TMPDIR. Deletes the entries there that are over a day old. Test
 * browsers run for minutes, so no running browser still uses an entry that old.
 */
export function browserEnv(): Record<string, string | undefined> {
  fs.mkdirSync(BROWSER_TMPDIR, { recursive: true });
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(BROWSER_TMPDIR)) {
    const entry = path.join(BROWSER_TMPDIR, name);
    try {
      if (fs.statSync(entry).mtimeMs < cutoff) fs.rmSync(entry, { recursive: true, force: true });
    } catch {
      // The cleanup is best effort. Another test worker may have deleted it first.
    }
  }
  return { ...process.env, TMPDIR: BROWSER_TMPDIR };
}

/**
 * Look up a test user by email from test_users.json.
 * Returns the user object or undefined if not found.
 */
export function getTestUser(email: string): { user: string; user_id?: string; password?: string } | undefined {
  const usersFile = path.join(PROJECT_DIR, 'testing', 'test_users.json');
  if (!fs.existsSync(usersFile)) return undefined;
  const users = JSON.parse(fs.readFileSync(usersFile, 'utf-8'));
  return users.find((u: { user: string }) => u.user === email);
}

/** The first test user (with a user_id) from test_users.json */
export function getFirstTestUser(): { user: string; user_id: string } | undefined {
  const usersFile = path.join(PROJECT_DIR, 'testing', 'test_users.json');
  if (!fs.existsSync(usersFile)) return undefined;
  const users = JSON.parse(fs.readFileSync(usersFile, 'utf-8'));
  return users.find((u: { user_id?: string }) => u.user_id);
}

/** Where `testing/setup-fixtures.ts` records the fixture docs it created (gitignored). */
export const FIXTURES_FILE = path.join(PROJECT_DIR, 'testing', 'fixtures.json');

/** The two roles the two-user tests act as. */
export type FixtureRole = 'owner' | 'reviewer';

/**
 * Emails of the two accounts used by the two-user tests: the first entry in
 * test_users.json owns the fixture docs and the second one reviews them.
 */
export function getFixtureUsers(): Record<FixtureRole, string> {
  const usersFile = path.join(PROJECT_DIR, 'testing', 'test_users.json');
  if (!fs.existsSync(usersFile)) throw new Error('testing/test_users.json not found');
  const users = JSON.parse(fs.readFileSync(usersFile, 'utf-8')) as { user: string }[];
  if (users.length < 2) throw new Error('testing/test_users.json needs at least two users');
  return { owner: users[0].user, reviewer: users[1].user };
}
