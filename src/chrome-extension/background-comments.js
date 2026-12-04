// Comment sync state and helpers for the background service worker.
//
// Manages pre-extracted comment IDs (from content script → background
// disco ID extraction) and the debounced comment sync that fires
// server-side sync-comments API calls.

// Pre-extracted comment IDs, keyed by tab ID. Stores a Promise that resolves
// to the ID (or null). Set by commentPre handler, awaited by commentActivity.
// Also cleaned up by tab removal listener in background-tabs.js.
var pendingCommentIds = new Map();

// --- Comment activity debounce ---
// When the content script detects comment activity on a Google Docs page,
// it sends a commentActivity message with { docId, commentType, googleCommentId? }.
// We debounce per (docId, commentId) — actions on different comments fire
// independently, so resolving comment A then replying to comment B within 1s
// both get their own fast single-comment syncs. Actions without a commentId
// (e.g., suggestion accept/reject, or comment without disco URL) debounce at
// doc level and do a full sync on trailing.
//
// Leading+trailing: fire immediately on the first event, then suppress for 1s.
// If more events arrive during cooldown, fire once more when it expires.
var commentSyncTimers = new Map(); // key -> { timerId, pending, commentType?, googleCommentId? }
var COMMENT_SYNC_COOLDOWN = 1000;

// --- Settle sync ---
// Google doesn't always serve an action back at once: a sync made a second
// after a reply can read the comment without the reply, and one made right
// after an accept or reject can read the suggestion as still open. So each
// sync is followed by one more with the same hints a few seconds later.
// Another sync for the same key in that time restarts the wait.
var commentSettleTimers = new Map(); // key -> timerId
var COMMENT_SETTLE_DELAY = 4000;

function scheduleSettleSync(key, docId, commentType, googleCommentId) {
  clearTimeout(commentSettleTimers.get(key));
  commentSettleTimers.set(key, setTimeout(function() {
    commentSettleTimers.delete(key);
    console.log('[background] settle sync for', docId + syncLabel(commentType, googleCommentId));
    fireCommentSync(docId, commentType, googleCommentId, true);
  }, COMMENT_SETTLE_DELAY));
}

function syncLabel(commentType, googleCommentId) {
  var parts = [];
  if (commentType === 'suggestion') parts.push('suggestion');
  if (googleCommentId) parts.push(googleCommentId);
  return parts.length > 0 ? ' (' + parts.join(' ') + ')' : '';
}

// Send a message to a docreview tab, trying each tab in order until one
// succeeds. The web app tab that receives the message broadcasts it via
// BroadcastChannel to all other open Docreview tabs, so we only need one
// bridge to accept it. Returns a Promise that resolves to true if any tab
// accepted the message, false if all failed.
function sendToFirstAvailableTab(tabs, msg, docId) {
  return new Promise(function(resolve) {
    function tryTab(index) {
      if (index >= tabs.length) {
        console.warn('[background] sendMessage(' + msg.type + ') failed for docId', docId,
          '— all', tabs.length, 'docreview tab(s) rejected the message (content scripts may be orphaned)');
        resolve(false);
        return;
      }
      var tab = tabs[index];
      chrome.tabs.sendMessage(tab.id, msg, function() {
        if (chrome.runtime.lastError) {
          // Only warn for fully loaded tabs — loading/discarded tabs are expected
          // to reject messages (their content scripts aren't ready yet).
          if (tab.status === 'complete') {
            console.warn('[background] sendMessage(' + msg.type + ') failed for docId', docId,
              'to tab', tab.id, ', trying next tab...');
          }
          tryTab(index + 1);
        } else {
          resolve(true);
        }
      });
    }
    tryTab(0);
  });
}

function notifyDocreviewTabs(baseUrl, docId, commentType, googleCommentId, threads) {
  chrome.tabs.query({ url: baseUrl + '/*' }, function(tabs) {
    if (tabs && tabs.length > 0) {
      var syncedMsg = { type: 'commentSynced', docId: docId };
      if (googleCommentId) syncedMsg.googleCommentId = googleCommentId;
      if (commentType) syncedMsg.commentType = commentType.toUpperCase();
      if (threads) syncedMsg.threads = threads;
      sendToFirstAvailableTab(tabs, syncedMsg, docId);
    } else {
      console.log('[background] no docreview tabs open, skipping commentSynced notification');
    }
  });
}

// `settle` marks the follow-up sync (see scheduleSettleSync). The server then
// reads the comment once, without waiting for a recent modified time.
// Returns a Promise that resolves once the sync has finished, failed or not.
function fireCommentSync(docId, commentType, googleCommentId, settle) {
  return new Promise(function(done) {
    chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl }, function(config) {
      var url = config.baseUrl + '/api/docs/sync-comments/' + docId;
      var body = {};
      if (commentType) body.commentType = commentType;
      if (googleCommentId) body.googleCommentId = googleCommentId;
      if (settle) body.settle = true;
      var fetchOpts = { method: 'POST', credentials: 'include' };
      if (commentType || googleCommentId) {
        fetchOpts.headers = { 'Content-Type': 'application/json' };
        fetchOpts.body = JSON.stringify(body);
      }
      var label = syncLabel(commentType, googleCommentId);
      var t0 = Date.now();
      fetch(url, fetchOpts).then(function(res) {
        var elapsed = Date.now() - t0;
        if (res.ok) {
          console.log('[background] comment sync succeeded for', docId + label, '(' + elapsed + 'ms)');
          // Parse response for inline thread data (single-comment sync).
          // On parse failure, still notify tabs without thread data.
          return res.json().then(function(data) {
            notifyDocreviewTabs(config.baseUrl, docId, commentType, googleCommentId, data.threads);
          }).catch(function() {
            notifyDocreviewTabs(config.baseUrl, docId, commentType, googleCommentId);
          });
        } else {
          console.warn('[background] comment sync failed for', docId + label, 'status:', res.status, '(' + elapsed + 'ms)');
        }
      }).catch(function(err) {
        var elapsed = Date.now() - t0;
        console.warn('[background] comment sync error for', docId + label, '(' + elapsed + 'ms)', err);
      }).then(done);
    });
  });
}

// --- Suggestion edits ---
// Typing, erasing or undoing text in Suggesting mode creates, changes or
// withdraws a suggestion with every keystroke (see setupSuggestionEditDetection
// in content-comments.js). Each burst of edits needs a sync of the doc's
// suggestions, but a sync per keystroke would flood the server and the Docs
// API. So each doc has at most one suggestion sync in flight. Edits that
// arrive meanwhile mark it pending, and one more sync starts
// SUGGESTION_SYNC_GAP ms after the running one finishes. A settle sync follows
// the last one, to catch keystrokes Google hadn't saved yet when it ran.
var suggestionSyncs = new Map(); // docId -> { pending }
var SUGGESTION_SYNC_GAP = 500;
// A sync whose request never returns would hold the doc's slot for good, so
// the queue stops waiting for it after this long.
var SUGGESTION_SYNC_TIMEOUT = 30000;

function queueSuggestionSync(docId) {
  var state = suggestionSyncs.get(docId);
  if (state) {
    state.pending = true;
    return;
  }
  state = { pending: false };
  suggestionSyncs.set(docId, state);
  console.log('[background] suggestionEdit for', docId, '(firing)');
  var timeout = new Promise(function(done) { setTimeout(done, SUGGESTION_SYNC_TIMEOUT); });
  Promise.race([fireCommentSync(docId, 'suggestion'), timeout]).then(function() {
    if (!state.pending) {
      suggestionSyncs.delete(docId);
      scheduleSettleSync(docId + ':suggestionEdit', docId, 'suggestion');
      return;
    }
    setTimeout(function() {
      suggestionSyncs.delete(docId);
      queueSuggestionSync(docId);
    }, SUGGESTION_SYNC_GAP);
  });
}
