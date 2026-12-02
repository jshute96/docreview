/**
 * The fixture docs recorded by `testing/setup-fixtures.ts`.
 *
 * Fixture docs are created once in the test users' Google accounts and reused
 * by every run, so tests don't keep creating documents. Their IDs and the
 * state of each thread live in the gitignored `testing/fixtures.json`.
 */

import * as fs from 'fs';
import { FIXTURES_FILE, type FixtureRole } from './test-env';

export type FixtureThreadStatus = 'open' | 'resolved' | 'accepted' | 'rejected';

export interface FixtureThread {
  kind: 'comment' | 'suggestion';
  /** The thread's disco ID (the comment ID, or the suggestion's head post ID). */
  discoId: string;
  /** `suggest.xxx`, for suggestions. */
  suggestionId?: string;
  author: FixtureRole;
  status: FixtureThreadStatus;
  /** Posts after the head, including a resolving, accepting or rejecting post. */
  replies: number;
  /** Which roles posted a reply. */
  repliedBy: FixtureRole[];
  /** Text that identifies the thread's row: the comment text, or the suggested text. */
  text: string;
  /** The title of the doc tab the thread is in, recorded for docs with more than one tab. */
  tab?: string;
}

export interface FixtureDoc {
  docId: string;
  title: string;
  /** How the doc is shared with the reviewer. */
  reviewerRole: 'reader' | 'commenter' | 'writer';
  threads: Record<string, FixtureThread>;
}

/**
 * `threads`: static threads in many states. `viewer`: reviewer can only view.
 * `scratch`: for write tests. `tabs`: static threads in two doc tabs.
 * `sheet` and `slides`: a Google Sheet and a Slides file with static comments.
 * `rich`: static threads inside a table and in a child tab.
 * `markdown`: a Markdown file, which tests comment on in the Docs editor.
 * `markdownAlias`: a Markdown file stored as `text/x-markdown`.
 */
export type FixtureName = 'threads' | 'viewer' | 'scratch' | 'tabs' | 'sheet' | 'slides' | 'rich' | 'markdown' | 'markdownAlias';

export interface FixturesFile {
  docs: Partial<Record<FixtureName, FixtureDoc>>;
}

export function readFixtures(): FixturesFile {
  if (!fs.existsSync(FIXTURES_FILE)) return { docs: {} };
  return JSON.parse(fs.readFileSync(FIXTURES_FILE, 'utf-8')) as FixturesFile;
}

export function writeFixtures(fixtures: FixturesFile): void {
  fs.writeFileSync(FIXTURES_FILE, JSON.stringify(fixtures, null, 2) + '\n');
}

/** A recorded fixture doc. Throws with setup instructions when it hasn't been created. */
export function getFixtureDoc(name: FixtureName): FixtureDoc {
  const doc = readFixtures().docs[name];
  if (!doc) {
    throw new Error(
      `Fixture doc "${name}" is not recorded in testing/fixtures.json.\n` +
      'Create it with: npx tsx testing/setup-fixtures.ts',
    );
  }
  return doc;
}
