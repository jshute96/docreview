#!/usr/bin/env -S npx tsx
/**
 * Create the fixture files (Google Docs, a Sheet, a Slides file and a Markdown
 * file) used by the two-user live tests, and record them in
 * testing/fixtures.json (gitignored).
 *
 * The docs are created once and reused by every test run. This script only
 * creates fixtures that aren't recorded yet, so running it again is a no-op.
 * Both test users must have logged in to the test server first, because the
 * script acts as each of them with the OAuth tokens in the test database.
 *
 * Everything is done through the Drive and Docs APIs, a handful of calls per
 * doc. Sharing sends no email.
 */

import type { OAuth2Client } from 'google-auth-library';
import { getFixtureUsers, type FixtureRole } from './shared/test-env';
import { getTestAuthClient } from './shared/test-drive';
import { disconnectTestDb } from './shared/test-db';
import {
  readFixtures, writeFixtures,
  type FixtureDoc, type FixtureName, type FixtureThread, type FixtureThreadStatus,
} from './shared/fixtures-file';
import {
  createDoc, shareDoc, trashDoc, getDoc, batchUpdate, rangeOf,
  insertTextReq, deleteRangeReq, insertCommentReq, replyReq,
  acceptSuggestionReq, rejectSuggestionReq, createdSuggestionIds, createdCommentIds, addTabReq, createdTabId,
  addDriveComment, addDriveReply, insertTableReq, uploadMarkdownFile, tableCellStarts, rangeInDoc,
  type ApiDocument, type ApiPost, type FileKind,
} from './shared/google-docs-api';

const USAGE = `Usage: npx tsx testing/setup-fixtures.ts [--recreate <name>]...

Creates the fixture docs that aren't recorded in testing/fixtures.json yet.

  --recreate <name>   Trash the recorded doc (threads, viewer, scratch, tabs, sheet, slides, rich,
                      markdown or markdownAlias) and create it again.
`;

const NAMES: FixtureName[] = ['threads', 'viewer', 'scratch', 'tabs', 'sheet', 'slides', 'rich', 'markdown', 'markdownAlias'];

type Auths = Record<FixtureRole, OAuth2Client>;
type Emails = Record<FixtureRole, string>;

// ── "threads": one doc with a thread in each state the tests read ──

const THREADS_TEXT = [
  'Fixture document for review tracking tests. Do not edit by hand.',
  'Alpha paragraph: the owner left a plain comment here.',
  'Bravo paragraph: the owner asked a question and got an answer.',
  'Charlie paragraph: the reviewer raised a concern here.',
  'Delta paragraph: this discussion is finished.',
  'Echo paragraph: the owner left a second comment here.',
  'Foxtrot paragraph: the owner proposes more words.',
  'Golf paragraph: the reviewer wants to drop surplus text.',
  'Hotel paragraph: this proposal was taken.',
  'India paragraph: this proposal was declined.',
].join('\n') + '\n';

async function createThreadsDoc(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: threads';
  const { owner, reviewer } = auths;
  const range = (needle: string) => rangeOf(THREADS_TEXT, needle);

  const docId = await createDoc(owner, title);
  console.log(`  new doc ${docId}`);
  await batchUpdate(owner, docId, [insertTextReq(1, THREADS_TEXT)]);
  await shareDoc(owner, docId, emails.reviewer, 'commenter');

  // Comments don't move document indexes, so they go in first.
  const [ownerOpen, ownerReplied, ownerSecond] = createdCommentIds(await batchUpdate(owner, docId, [
    insertCommentReq(range('plain comment'), 'Owner comment with no replies.'),
    insertCommentReq(range('asked a question'), 'Owner question for the reviewer.'),
    insertCommentReq(range('second comment'), 'Second owner comment with no replies.'),
  ]));
  const [reviewerOpen, resolved] = createdCommentIds(await batchUpdate(reviewer, docId, [
    insertCommentReq(range('raised a concern'), 'Reviewer comment with no replies.'),
    insertCommentReq(range('discussion is finished'), 'Reviewer comment that the owner resolved.'),
    replyReq({ commentId: ownerReplied }, 'Reviewer answer to the question.'),
  ]));

  // A suggested insertion shifts the indexes after it, so suggestions are made
  // from the bottom of the doc up. Each index is then still the original one.
  const [rejected, accepted, reviewerDelete] = createdSuggestionIds(await batchUpdate(reviewer, docId, [
    insertTextReq(range('was declined').endIndex, ' at the time'),
    insertTextReq(range('was taken').endIndex, ' with thanks'),
    deleteRangeReq(range(' surplus')),
  ], { suggest: true }));
  const [ownerInsert] = createdSuggestionIds(await batchUpdate(owner, docId, [
    insertTextReq(range('more words').endIndex, ' and a few extra'),
  ], { suggest: true }));

  await batchUpdate(owner, docId, [
    replyReq({ commentId: resolved }, 'Done.', 'RESOLVE'),
    acceptSuggestionReq(accepted),
    replyReq({ suggestionId: rejected }, 'Not this time.'),
    rejectSuggestionReq(rejected),
  ]);
  await batchUpdate(reviewer, docId, [
    replyReq({ suggestionId: ownerInsert }, 'Reviewer reply on the suggestion.'),
  ]);

  const doc = await getDoc(owner, docId);
  return {
    docId, title, reviewerRole: 'commenter',
    threads: {
      commentOwnerOpen: comment(doc, ownerOpen, 'owner', 'Owner comment with no replies.'),
      commentOwnerReplied: comment(doc, ownerReplied, 'owner', 'Owner question for the reviewer.'),
      commentOwnerSecond: comment(doc, ownerSecond, 'owner', 'Second owner comment with no replies.'),
      commentReviewerOpen: comment(doc, reviewerOpen, 'reviewer', 'Reviewer comment with no replies.'),
      commentResolved: comment(doc, resolved, 'reviewer', 'Reviewer comment that the owner resolved.'),
      suggestionOwnerInsert: suggestion(doc, ownerInsert, 'owner', 'and a few extra'),
      suggestionReviewerDelete: suggestion(doc, reviewerDelete, 'reviewer', 'surplus'),
      suggestionAccepted: suggestion(doc, accepted, 'reviewer', 'with thanks'),
      suggestionRejected: suggestion(doc, rejected, 'reviewer', 'at the time'),
    },
  };
}

// ── "viewer": the reviewer has view-only access, so can't read comments or suggestions ──

const VIEWER_TEXT =
  'Fixture document shared view-only. Do not edit by hand.\n' +
  'Kilo paragraph: the owner commented here.\n' +
  'Lima paragraph: the owner proposes an addition.\n';

async function createViewerDoc(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: view-only';
  const { owner } = auths;
  const docId = await createDoc(owner, title);
  console.log(`  new doc ${docId}`);
  await batchUpdate(owner, docId, [insertTextReq(1, VIEWER_TEXT)]);
  await shareDoc(owner, docId, emails.reviewer, 'reader');
  const [ownerComment] = createdCommentIds(await batchUpdate(owner, docId, [
    insertCommentReq(rangeOf(VIEWER_TEXT, 'commented here'), 'Owner comment a viewer cannot read.'),
  ]));
  const [ownerInsert] = createdSuggestionIds(await batchUpdate(owner, docId, [
    insertTextReq(rangeOf(VIEWER_TEXT, 'an addition').endIndex, ' that viewers cannot read'),
  ], { suggest: true }));
  const doc = await getDoc(owner, docId);
  return {
    docId, title, reviewerRole: 'reader',
    threads: {
      commentOwner: comment(doc, ownerComment, 'owner', 'Owner comment a viewer cannot read.'),
      suggestionOwner: suggestion(doc, ownerInsert, 'owner', 'that viewers cannot read'),
    },
  };
}

// ── "scratch": write tests add their own threads here on each run ──

async function createScratchDoc(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: scratch';
  const docId = await createDoc(auths.owner, title);
  console.log(`  new doc ${docId}`);
  await batchUpdate(auths.owner, docId, [
    insertTextReq(1, 'Scratch document for write tests. Tests add and close their own comments and suggestions here.\n'),
  ]);
  await shareDoc(auths.owner, docId, emails.reviewer, 'commenter');
  return { docId, title, reviewerRole: 'commenter', threads: {} };
}

// ── "tabs": a comment and a suggestion in each of two doc tabs ──
//
// Two open threads per tab on purpose: with exactly one open thread in view the
// extension can't read any comment IDs (see the known failure in
// extension-google/scratch-doc.spec.ts).

const SECOND_TAB = 'Second tab';
const FIRST_TAB_TEXT =
  'Fixture document with two tabs. Do not edit by hand.\n' +
  'First tab: the owner made a note about this part.\n' +
  'First tab: the reviewer proposes extra words.\n';
const SECOND_TAB_TEXT =
  'Second tab: the owner made a note about that part.\n' +
  'Second tab: the reviewer proposes more words.\n';

async function createTabsDoc(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: tabs';
  const { owner, reviewer } = auths;
  const docId = await createDoc(owner, title);
  console.log(`  new doc ${docId}`);
  await batchUpdate(owner, docId, [insertTextReq(1, FIRST_TAB_TEXT)]);
  const tabId = createdTabId(await batchUpdate(owner, docId, [addTabReq(SECOND_TAB)]));
  await batchUpdate(owner, docId, [insertTextReq(1, SECOND_TAB_TEXT, tabId)]);
  await shareDoc(owner, docId, emails.reviewer, 'commenter');

  const [firstComment, secondComment] = createdCommentIds(await batchUpdate(owner, docId, [
    insertCommentReq(rangeOf(FIRST_TAB_TEXT, 'this part'), 'Owner comment in the first tab.'),
    insertCommentReq(rangeOf(SECOND_TAB_TEXT, 'that part', 1, tabId), 'Owner comment in the second tab.'),
  ]));
  const [firstSuggestion, secondSuggestion] = createdSuggestionIds(await batchUpdate(reviewer, docId, [
    insertTextReq(rangeOf(FIRST_TAB_TEXT, 'extra words').endIndex, ' in tab one'),
    insertTextReq(rangeOf(SECOND_TAB_TEXT, 'more words').endIndex, ' in tab two', tabId),
  ], { suggest: true }));

  const doc = await getDoc(owner, docId);
  const firstTab = doc.tabs?.[0]?.tabProperties?.title;
  if (!firstTab) throw new Error('the first tab has no title');
  return {
    docId, title, reviewerRole: 'commenter',
    threads: {
      commentFirstTab: { ...comment(doc, firstComment, 'owner', 'Owner comment in the first tab.'), tab: firstTab },
      commentSecondTab: { ...comment(doc, secondComment, 'owner', 'Owner comment in the second tab.'), tab: SECOND_TAB },
      suggestionFirstTab: { ...suggestion(doc, firstSuggestion, 'reviewer', 'in tab one'), tab: firstTab },
      suggestionSecondTab: { ...suggestion(doc, secondSuggestion, 'reviewer', 'in tab two'), tab: SECOND_TAB },
    },
  };
}

// ── "sheet" and "slides": static comments on a Google Sheet and a Slides file ──
//
// The files stay empty. Their comments are added through the Drive API, which
// gives them no anchor in the file.

async function createCommentedFile(auths: Auths, emails: Emails, kind: FileKind, label: string): Promise<FixtureDoc> {
  const title = `Docreview fixture: ${label}`;
  const { owner, reviewer } = auths;
  const docId = await createDoc(owner, title, kind);
  console.log(`  new file ${docId}`);
  await shareDoc(owner, docId, emails.reviewer, 'commenter');

  const texts = {
    open: `Owner comment on the ${label}.`,
    replied: `Reviewer question about the ${label}.`,
    resolved: `Finished discussion on the ${label}.`,
  };
  const open = await addDriveComment(owner, docId, texts.open);
  const replied = await addDriveComment(reviewer, docId, texts.replied);
  await addDriveReply(owner, docId, replied, 'Owner answer.');
  const resolved = await addDriveComment(owner, docId, texts.resolved);
  await addDriveReply(reviewer, docId, resolved, 'Done.', { resolve: true });

  const thread = (
    discoId: string, author: FixtureRole, text: string, status: FixtureThreadStatus, repliedBy: FixtureRole[],
  ): FixtureThread => ({ kind: 'comment', discoId, author, text, status, replies: repliedBy.length, repliedBy });
  return {
    docId, title, reviewerRole: 'commenter',
    threads: {
      commentOwnerOpen: thread(open, 'owner', texts.open, 'open', []),
      commentReviewerReplied: thread(replied, 'reviewer', texts.replied, 'open', ['owner']),
      commentResolved: thread(resolved, 'owner', texts.resolved, 'resolved', ['reviewer']),
    },
  };
}

// ── "rich": a comment and a suggestion inside a table, and in a child tab ──

const CHILD_TAB = 'Child tab';
const RICH_INTRO =
  'Fixture document with a table and a child tab. Do not edit by hand.\n' +
  'Intro paragraph: plain text before the table.\n';
const RICH_CELLS = ['First cell: the owner made a note in the table.', 'Second cell: the reviewer proposes extra words.'];
const RICH_CHILD_TEXT =
  'Child tab: the owner made a note down here.\n' +
  'Child tab: the reviewer proposes more words.\n';

async function createRichDoc(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: rich';
  const { owner, reviewer } = auths;
  const docId = await createDoc(owner, title);
  console.log(`  new doc ${docId}`);
  await batchUpdate(owner, docId, [insertTextReq(1, RICH_INTRO)]);
  await batchUpdate(owner, docId, [insertTableReq(1, 2)]);
  // Fill the cells last one first, so that the earlier cell's index stays right.
  const cells = tableCellStarts(await getDoc(owner, docId));
  await batchUpdate(owner, docId, [insertTextReq(cells[1], RICH_CELLS[1]), insertTextReq(cells[0], RICH_CELLS[0])]);
  const firstTabId = (await getDoc(owner, docId)).tabs?.[0]?.tabProperties?.tabId;
  if (!firstTabId) throw new Error('the doc has no first tab');
  const childTabId = createdTabId(await batchUpdate(owner, docId, [addTabReq(CHILD_TAB, firstTabId)]));
  await batchUpdate(owner, docId, [insertTextReq(1, RICH_CHILD_TEXT, childTabId)]);
  await shareDoc(owner, docId, emails.reviewer, 'commenter');

  const written = await getDoc(owner, docId);
  const [tableComment, childComment] = createdCommentIds(await batchUpdate(owner, docId, [
    insertCommentReq(rangeInDoc(written, 'in the table'), 'Owner comment in the table.'),
    insertCommentReq(rangeInDoc(written, 'down here'), 'Owner comment in the child tab.'),
  ]));
  const afterCell = rangeInDoc(written, 'extra words');
  const afterChild = rangeInDoc(written, 'more words');
  const [tableSuggestion, childSuggestion] = createdSuggestionIds(await batchUpdate(reviewer, docId, [
    // The two places are in different tabs, so the order of the requests doesn't matter.
    insertTextReq(afterChild.endIndex, ' in the child tab', afterChild.tabId),
    insertTextReq(afterCell.endIndex, ' in a cell'),
  ], { suggest: true })).reverse();

  const doc = await getDoc(owner, docId);
  const firstTab = doc.tabs?.[0]?.tabProperties?.title;
  if (!firstTab) throw new Error('the first tab has no title');
  return {
    docId, title, reviewerRole: 'commenter',
    threads: {
      commentTable: { ...comment(doc, tableComment, 'owner', 'Owner comment in the table.'), tab: firstTab },
      commentChildTab: { ...comment(doc, childComment, 'owner', 'Owner comment in the child tab.'), tab: CHILD_TAB },
      suggestionTable: { ...suggestion(doc, tableSuggestion, 'reviewer', 'in a cell'), tab: firstTab },
      suggestionChildTab: { ...suggestion(doc, childSuggestion, 'reviewer', 'in the child tab'), tab: CHILD_TAB },
    },
  };
}

// ── Recording thread state from what Google returns ──

function repliedBy(replies: ApiPost[] | undefined): FixtureRole[] {
  // The doc is read as the owner, so `me` marks the owner's posts.
  const roles = (replies ?? []).map((p): FixtureRole => (p.author?.me ? 'owner' : 'reviewer'));
  return [...new Set(roles)];
}

function comment(doc: ApiDocument, commentId: string, author: FixtureRole, text: string): FixtureThread {
  const thread = doc.comments?.find((c) => c.commentId === commentId);
  if (!thread) throw new Error(`comment ${commentId} is missing from the doc`);
  return {
    kind: 'comment', discoId: commentId, author, text,
    status: thread.status === 'RESOLVED' ? 'resolved' : 'open',
    replies: thread.replies?.length ?? 0,
    repliedBy: repliedBy(thread.replies),
  };
}

function suggestion(doc: ApiDocument, suggestionId: string, author: FixtureRole, text: string): FixtureThread {
  const thread = doc.suggestions?.find((s) => s.suggestionId === suggestionId);
  if (!thread) throw new Error(`suggestion ${suggestionId} is missing from the doc`);
  return {
    kind: 'suggestion', discoId: thread.headPost.postId, suggestionId, author, text,
    status: thread.status.toLowerCase() as FixtureThreadStatus,
    replies: thread.replies?.length ?? 0,
    repliedBy: repliedBy(thread.replies),
  };
}

// ── "markdown": a Markdown file, for comments made in the Docs editor ──
//
// No API can add a comment that the Docs editor shows on a Markdown file, so
// the file starts with none. The extension tests add theirs in the editor.

const MARKDOWN_TEXT =
  '# Markdown fixture\n\n' +
  'Fixture file for comments on Markdown files. Do not edit by hand.\n\n' +
  'Tests comment on this paragraph in the Docs editor.\n';

async function createMarkdownFile(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: markdown.md';
  const docId = await uploadMarkdownFile(auths.owner, title, MARKDOWN_TEXT);
  console.log(`  new file ${docId}`);
  await shareDoc(auths.owner, docId, emails.reviewer, 'commenter');
  return { docId, title, reviewerRole: 'commenter', threads: {} };
}

// Some clients upload a `.md` file as `text/x-markdown`, which Drive keeps.
// Docreview tracks it as Markdown.
async function createMarkdownAliasFile(auths: Auths, emails: Emails): Promise<FixtureDoc> {
  const title = 'Docreview fixture: markdown alias.md';
  const docId = await uploadMarkdownFile(auths.owner, title, MARKDOWN_TEXT, 'text/x-markdown');
  console.log(`  new file ${docId}`);
  await shareDoc(auths.owner, docId, emails.reviewer, 'commenter');
  return { docId, title, reviewerRole: 'commenter', threads: {} };
}

// ── Main ──

const CREATORS: Record<FixtureName, (auths: Auths, emails: Emails) => Promise<FixtureDoc>> = {
  threads: createThreadsDoc,
  viewer: createViewerDoc,
  scratch: createScratchDoc,
  tabs: createTabsDoc,
  sheet: (auths, emails) => createCommentedFile(auths, emails, 'spreadsheet', 'sheet'),
  slides: (auths, emails) => createCommentedFile(auths, emails, 'presentation', 'slides'),
  rich: createRichDoc,
  markdown: createMarkdownFile,
  markdownAlias: createMarkdownAliasFile,
};

async function main() {
  const args = process.argv.slice(2);
  const recreate = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--recreate' && NAMES.includes(args[i + 1] as FixtureName)) recreate.add(args[++i]);
    else { process.stderr.write(USAGE); process.exit(args[i] === '--help' ? 0 : 1); }
  }

  const emails = getFixtureUsers();
  const auths: Auths = {
    owner: await getTestAuthClient(emails.owner),
    reviewer: await getTestAuthClient(emails.reviewer),
  };
  const fixtures = readFixtures();

  for (const name of NAMES) {
    const existing = fixtures.docs[name];
    if (existing && !recreate.has(name)) {
      console.log(`${name}: already recorded (${existing.docId})`);
      continue;
    }
    if (existing) {
      try {
        await trashDoc(auths.owner, existing.docId);
        console.log(`${name}: trashed ${existing.docId}`);
      } catch (err) {
        // A doc that was already deleted is the usual reason to recreate one.
        const e = err as { status?: number; response?: { status?: number } };
        if ((e.status ?? e.response?.status) !== 404) throw err;
        console.log(`${name}: ${existing.docId} no longer exists`);
      }
    }
    const doc = await CREATORS[name](auths, emails);
    fixtures.docs[name] = doc;
    // Write after each doc, so a later failure doesn't lose the IDs of docs already created.
    writeFixtures(fixtures);
    console.log(`${name}: created ${doc.docId} with ${Object.keys(doc.threads).length} threads`);
  }
}

main()
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; })
  .finally(() => disconnectTestDb());
