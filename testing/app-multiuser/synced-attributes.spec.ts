/**
 * What docreview stores and serves for a doc and its comment threads after a
 * sync, checked field by field against the static `threads` fixture doc, as
 * the reviewer. Nothing is written to Google.
 */

import { AccessState, CommentType, DocRole } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, trackFresh, openComments } from './fixtures';

interface ApiReply { id: string; author: string; fromMe: boolean; content: string; createdTime: string; action?: string }
interface ApiThread {
  id: string; author: string; fromMe: boolean; content: string; createdTime: string; resolved: boolean;
  replies: ApiReply[]; quotedFileContent?: { mimeType: string; value: string } | null;
}

test.describe('Synced attributes of the threads fixture doc', () => {
  test('the doc record has its Drive attributes, and the title and owner come from Drive', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const docId = await trackFresh(reviewer, fixture.docId);
    const doc = await getTestDb().doc.findUnique({ where: { docId } });

    expect(doc).toMatchObject({
      googleDocId: fixture.docId, mimeType: 'application/vnd.google-apps.document', accessState: AccessState.OK,
    });
    expect(doc!.driveUrl).toContain(`docs.google.com/document/d/${fixture.docId}`);
    expect(doc!.createdTimeInDrive).toBeInstanceOf(Date);
    expect(doc!.lastModifiedInDrive).toBeInstanceOf(Date);
    expect(doc!.lastModifiedInDrive!.getTime()).toBeGreaterThanOrEqual(doc!.createdTimeInDrive!.getTime());
    // The page asks Drive for the title and the owner's name when it shows the doc.
    const res = await reviewer.api.post(`${TEST_BASE_URL}/api/docs/metadata`, { data: { googleDocIds: [fixture.docId] } });
    expect(res.ok()).toBe(true);
    const metadata = (await res.json()) as Record<string, { title: string; owner: string | null }>;
    expect(metadata[fixture.docId].title).toBe(fixture.title);
    expect(metadata[fixture.docId].owner).toMatch(/\S/);
  });

  test('each comment thread has its ID, times, author, text, quoted text, replies and closing action', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const comments = Object.entries(fixture.threads).filter(([, t]) => t.kind === 'comment');
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId); // syncs the threads
    const rows = await getTestDb().comment.findMany({ where: { docId, type: CommentType.COMMENT } });
    expect(rows).toHaveLength(comments.length);

    const res = await reviewer.api.get(`${TEST_BASE_URL}/api/docs/${docId}/threads`);
    expect(res.ok()).toBe(true);
    const { threads } = (await res.json()) as { threads: Record<string, ApiThread> };

    for (const [name, fixtureThread] of comments) {
      const row = rows.find((r) => r.googleCommentId === fixtureThread.discoId);
      expect(row, `${name}: stored row`).toBeTruthy();
      const mine = fixtureThread.author === 'reviewer';
      expect.soft(row, name).toMatchObject({
        resolved: fixtureThread.status === 'resolved',
        isThreadAuthor: mine,
        isReplyAuthor: fixtureThread.repliedBy.includes('reviewer'),
        replyCount: fixtureThread.replies,
        assignedToMe: false, mentionedMe: false,
      });
      expect.soft(row!.driveCreatedAt, `${name}: created time`).toBeInstanceOf(Date);
      expect.soft(row!.driveModifiedAt, `${name}: modified time`).toBeInstanceOf(Date);

      const thread = threads[fixtureThread.discoId];
      expect(thread, `${name}: thread from the API`).toBeTruthy();
      expect.soft(thread.content, `${name}: text`).toBe(fixtureThread.text);
      expect.soft(thread.author, `${name}: author name`).toMatch(/\S/);
      expect.soft(thread.fromMe, `${name}: fromMe`).toBe(mine);
      expect.soft(thread.resolved, `${name}: resolved`).toBe(fixtureThread.status === 'resolved');
      expect.soft(Number.isNaN(Date.parse(thread.createdTime)), `${name}: created time parses`).toBe(false);
      // Each fixture comment is anchored to text in the doc.
      expect.soft(thread.quotedFileContent?.value, `${name}: quoted text`).toMatch(/\S/);
      expect.soft(thread.replies, `${name}: replies`).toHaveLength(fixtureThread.replies);
      for (const reply of thread.replies) {
        expect.soft(reply.author, `${name}: reply author`).toMatch(/\S/);
        expect.soft(typeof reply.fromMe, `${name}: reply fromMe`).toBe('boolean');
      }
      // A resolved thread ends with the reply that resolved it.
      if (fixtureThread.status === 'resolved') {
        expect.soft(thread.replies.at(-1)?.action, `${name}: closing action`).toBe('resolve');
      }
      // The two users have different names.
      const others = thread.replies.filter((r) => r.fromMe !== thread.fromMe);
      for (const reply of others) expect.soft(reply.author, `${name}: other user's name`).not.toBe(thread.author);
    }
  });

  test('a doc is added with the Author role for its owner and the Reviewer role for anyone else', async ({ owner, reviewer }) => {
    const fixture = getFixtureDoc('viewer');
    const role = async (docId: string) => (await getTestDb().doc.findUnique({ where: { docId }, select: { role: true } }))?.role;
    expect(await role(await trackFresh(owner, fixture.docId))).toBe(DocRole.AUTHOR);
    expect(await role(await trackFresh(reviewer, fixture.docId))).toBe(DocRole.REVIEWER);
  });
});
