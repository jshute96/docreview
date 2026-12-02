/**
 * How each kind of suggestion shows up in docreview: a deletion, a replacement
 * and a formatting change, made by the owner on the scratch doc and read by the
 * reviewer. (Insertions are covered by the round-trip tests.)
 */

import { SuggestionType } from '@prisma/client';
import {
  getDoc, docText, rangeOf, batchUpdate, deleteRangeReq, insertTextReq, boldReq, allCreatedSuggestionIds,
} from '../shared/google-docs-api';
import { test, expect, ensureTracked, openComments, refreshCommentsUntil, showOpenThreads, dbSuggestion } from './fixtures';
import { scratchDocId, tidyScratchDoc } from '../shared/scratch';

test.describe('Suggestion kinds', () => {
  // Before as well as after: a suggestion left open by a run that was killed
  // would merge with the ones made here.
  test.beforeEach(async ({ owner }) => { await tidyScratchDoc(owner); });
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a deletion, a replacement and a formatting change each show what they propose', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    // Three words in the scratch doc's fixed first sentences, well apart, so the
    // suggestions don't merge. Made from the last one back: the replacement
    // inserts text, which moves the indexes after it.
    const { text, base } = docText(await getDoc(owner.google, googleDocId));
    const suggest = async (requests: object[]) => {
      const ids = allCreatedSuggestionIds(await batchUpdate(owner.google, googleDocId, requests, { suggest: true }));
      expect(ids, 'one suggestion for the batch').toHaveLength(1);
      return ids[0];
    };
    const close = rangeOf(text, 'close', base);
    const replacement = await suggest([deleteRangeReq(close), insertTextReq(close.endIndex, 'finish')]);
    const deletion = await suggest([deleteRangeReq(rangeOf(text, 'write ', base))]);
    const formatting = await suggest([boldReq(rangeOf(text, 'Scratch', base))]);

    await openComments(reviewer, reviewerDocId);
    await refreshCommentsUntil(reviewer.page, async () => (
      (await Promise.all([replacement, deletion, formatting].map((id) => dbSuggestion(reviewer, googleDocId, id)))).every(Boolean)
    ));
    // Earlier runs left closed suggestions with the same text, so look at the open ones only.
    await showOpenThreads(reviewer.page);
    const preview = (re: RegExp) => reviewer.page.locator('tbody p.truncate').filter({ hasText: re });

    expect(await dbSuggestion(reviewer, googleDocId, deletion)).toMatchObject({ suggestionType: SuggestionType.DELETE, resolved: false });
    await expect(preview(/delete.*write/i)).toHaveCount(1);

    expect(await dbSuggestion(reviewer, googleDocId, replacement)).toMatchObject({ suggestionType: SuggestionType.EDIT, resolved: false });
    await expect(preview(/close → finish/)).toHaveCount(1);

    // A change with no text shows Google's own summary of it.
    expect(await dbSuggestion(reviewer, googleDocId, formatting)).toMatchObject({ suggestionType: SuggestionType.OTHER, resolved: false });
    await expect(preview(/Format:.*bold/i)).toHaveCount(1);

    // The search finds a formatting suggestion by that summary, and a text one by its text.
    const search = reviewer.page.getByTitle('Filter by regex or substring');
    await search.fill('format: bold');
    await expect(reviewer.page.locator('tbody')).toHaveCount(1);
    await expect(preview(/Format:.*bold/i)).toHaveCount(1);
    await search.fill('finish');
    await expect(preview(/close → finish/)).toHaveCount(1);
    await expect(preview(/Format:.*bold/i)).toHaveCount(0);
  });
});
