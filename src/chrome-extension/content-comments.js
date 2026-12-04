// Comment activity detection and selection relay for Google Docs pages.
//
// setupCommentActivityDetection: Detects when the user adds, replies to,
// resolves, edits, deletes, or accepts/rejects a comment/suggestion, and
// notifies the background worker so it can sync the change back to
// Docreview's database.
//
// setupSuggestionEditDetection: Detects suggestions being created, changed
// or withdrawn by typing in Suggesting mode, and notifies the background
// worker so it can sync the doc's suggestions.
//
// setupCommentSelectionRelay: Relays comment selection changes from the
// MAIN world (injected disco ID helpers) to the background worker so it
// can notify Docreview tabs for cross-tab highlighting.

// Detect comment/suggestion actions on a Google Docs page.
// getCommentSyncEnabled is a callback returning the current enabled state,
// since the setting can change at runtime via chrome.storage.onChanged.
function setupCommentActivityDetection(getCommentSyncEnabled) {
  var path = location.pathname;
  var m = path.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (!m) return;
  var googleDocId = m[1];

  // Check whether a button is inside a suggestion thread by looking for
  // Accept/Reject buttons in the same [role="listitem"] container.
  // Suggestions have these buttons; regular comments don't.
  function isSuggestionThread(el) {
    for (var p = el; p && p !== document.body; p = p.parentElement) {
      if (p.getAttribute('role') === 'listitem') {
        return !!p.querySelector('[aria-label="Accept suggestion"], [aria-label="Reject suggestion"]');
      }
    }
    return false;
  }

  // Check whether an edit/delete action targets a reply rather than the
  // top-level comment. Google Docs marks the root comment's replyview with
  // class "docos-replyview-first"; reply replyviews lack this class.
  function isReplyAction(el) {
    for (var p = el; p && p !== document.body; p = p.parentElement) {
      if (p.getAttribute('role') === 'listitem') break;
      if (p.classList && p.classList.contains('docos-replyview')) {
        return !p.classList.contains('docos-replyview-first');
      }
    }
    return false;
  }

  // Check if el is the Delete confirm button inside a delete confirmation
  // dialog. Returns null if not, or 'delete'/'delete reply' based on the
  // dialog text ("Delete this comment thread?" vs "Delete this comment?").
  function getDeleteConfirmAction(el) {
    if (el.getAttribute('role') !== 'button') return null;
    if (el.textContent.trim() !== 'Delete') return null;
    for (var p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (p.getAttribute('role') === 'dialog') {
        var text = p.textContent || '';
        if (text.indexOf('Delete this comment thread') !== -1) return 'delete';
        if (text.indexOf('Delete this comment') !== -1) return 'delete reply';
        return null;
      }
      if (p.getAttribute('role') === 'listitem') break;
    }
    return null;
  }

  // Mark a listitem ancestor of `el` with data-docreview-extract and send
  // commentPre to background for disco ID extraction. Returns true if a
  // listitem was found and marked.
  function markListitemForExtraction(el) {
    for (var p = el; p && p !== document.body; p = p.parentElement) {
      if (p.getAttribute('role') === 'listitem') {
        p.setAttribute('data-docreview-extract', '');
        try {
          chrome.runtime.sendMessage({ type: 'commentPre', docId: googleDocId });
        } catch(e) {
          console.log('[docreview] extension context invalidated, skipping commentPre');
        }
        return true;
      }
    }
    return false;
  }

  // Pending observer — tracks an active MutationObserver waiting for Google
  // to finish processing a comment action. If a new action arrives while one
  // is pending, the old observer is disconnected (the new one will catch it).
  var pendingObserver = null;
  var pendingTimeout = null;

  // Set by mousedown handler when it successfully marks a listitem for ID
  // extraction. Consumed by notifyCommentActivity on the subsequent mouseup.
  var preExtractedOnMousedown = false;

  // Extract disco ID on mousedown — before Google's handler runs on mouseup,
  // which may remove the element (e.g., resolve hides the comment, accept/reject
  // removes the suggestion). Works for all button types including suggestions.
  document.addEventListener('mousedown', function(e) {
    if (!getCommentSyncEnabled()) return;
    preExtractedOnMousedown = false;
    var target = e.target;
    for (var el = target; el && el !== document.body; el = el.parentElement) {
      // Delete confirm button in dialog — no aria-label; detect via
      // role + text + dialog ancestor.
      var isTracked = !!getDeleteConfirmAction(el);
      if (!isTracked) {
        var aria = el.getAttribute('aria-label');
        isTracked = aria === 'Reply to comment' || aria === 'Post Comment' ||
            aria === 'Mark as resolved and hide discussion' ||
            aria === 'Accept suggestion' || aria === 'Reject suggestion' ||
            aria === 'Save changes';
        if (!aria) continue;
      }
      if (isTracked) {
        preExtractedOnMousedown = markListitemForExtraction(el);
        return;
      }
      if (el.getAttribute('role') === 'listitem') break;
    }
  }, true);

  function notifyCommentActivity(action, commentType) {
    if (!getCommentSyncEnabled()) return;

    var foundListitem = preExtractedOnMousedown;
    preExtractedOnMousedown = false;

    var detail = commentType === 'suggestion' ? action + ' suggestion' : action;
    if (foundListitem) detail += ' (extracting ID)';
    console.log('[docreview] comment activity detected:', detail, googleDocId);

    // Clean up any pending observer from a previous action
    if (pendingObserver) {
      pendingObserver.disconnect();
      pendingObserver = null;
    }
    if (pendingTimeout) {
      clearTimeout(pendingTimeout);
      pendingTimeout = null;
    }

    function sendNotification() {
      if (pendingObserver) {
        pendingObserver.disconnect();
        pendingObserver = null;
      }
      if (pendingTimeout) {
        clearTimeout(pendingTimeout);
        pendingTimeout = null;
      }
      console.log('[docreview] comment action confirmed, notifying:', commentType === 'suggestion' ? action + ' suggestion' : action, googleDocId);
      try {
        chrome.runtime.sendMessage({ type: 'commentActivity', docId: googleDocId, commentType: commentType });
      } catch(e) {
        console.log('[docreview] extension context invalidated, skipping commentActivity notification');
      }
    }

    // Watch the comment list for DOM changes — Google updates the DOM once
    // the action is saved (reply appears, comment removed on resolve, etc.)
    var commentList = document.querySelector('[role="list"]');
    if (!commentList) {
      // No comment list found — wait briefly for Google to save, then notify
      pendingTimeout = setTimeout(sendNotification, 500);
      return;
    }

    // Whether we need to wait for a new listitem to appear (new comment case).
    // When true, don't fire sendNotification until the listitem is found.
    var waitingForListitem = !foundListitem && commentType === 'comment';

    pendingObserver = new MutationObserver(function(mutations) {
      // For new comments (no pre-extracted ID), the new listitem appears in
      // the mutation's addedNodes. Mark it so background can extract the disco ID.
      if (waitingForListitem) {
        for (var i = 0; i < mutations.length; i++) {
          var added = mutations[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            var node = added[j];
            if (node.nodeType === 1 && node.getAttribute && node.getAttribute('role') === 'listitem') {
              markListitemForExtraction(node);
              foundListitem = true;
              waitingForListitem = false;
              break;
            }
          }
          if (!waitingForListitem) break;
        }
        // Keep observing until the new listitem appears
        if (waitingForListitem) return;
      }
      sendNotification();
    });
    pendingObserver.observe(commentList, { childList: true, subtree: true, attributes: true });

    // Fallback timeout in case no mutation fires (e.g., action failed silently)
    // or the new listitem never appeared
    pendingTimeout = setTimeout(function() {
      if (waitingForListitem) {
        console.log('[docreview] timeout waiting for new comment listitem, notifying without ID:', action);
      } else {
        console.log('[docreview] timeout waiting for DOM change, notifying anyway:', action);
      }
      sendNotification();
    }, 3000);
  }

  // Catch actions on comment buttons via event delegation on mouseup.
  // Google's Closure Library handles these buttons on mousedown/mouseup,
  // NOT click — the click event never fires. We use mouseup in the capture
  // phase so we see the event before Google's handlers consume it.
  document.addEventListener('mouseup', function(e) {
    var target = e.target;
    // Walk up a few levels to find the button (clicks may land on child elements)
    for (var el = target; el && el !== document.body; el = el.parentElement) {
      // Delete confirm button in dialog — no aria-label; detect via
      // role + text + dialog ancestor. The dialog text distinguishes
      // thread delete ("Delete this comment thread?") from reply
      // delete ("Delete this comment?").
      var deleteAction = getDeleteConfirmAction(el);
      if (deleteAction) {
        var kind = isSuggestionThread(el) ? 'suggestion' : 'comment';
        notifyCommentActivity(deleteAction, kind);
        return;
      }
      var aria = el.getAttribute('aria-label');
      if (!aria) continue;
      // Reply / Comment submit button (can appear on both comments and suggestions)
      if (aria === 'Reply to comment' || aria === 'Post Comment') {
        // Only fire if the button is not disabled (has text typed)
        if (!el.classList.contains('jfk-button-disabled')) {
          var kind = isSuggestionThread(el) ? 'suggestion' : 'comment';
          notifyCommentActivity(aria === 'Post Comment' ? 'comment' : 'reply', kind);
        }
        return;
      }
      // Resolve (comments only — suggestions use Accept/Reject instead)
      if (aria === 'Mark as resolved and hide discussion') {
        notifyCommentActivity('resolve', 'comment');
        return;
      }
      // Accept / Reject suggestion — always a suggestion
      if (aria === 'Accept suggestion' || aria === 'Reject suggestion') {
        notifyCommentActivity(aria === 'Accept suggestion' ? 'accept' : 'reject', 'suggestion');
        return;
      }
      // Save changes (after editing a comment/reply via "..." > Edit)
      if (aria === 'Save changes') {
        if (!el.classList.contains('jfk-button-disabled')) {
          var reply = isReplyAction(el);
          var kind = isSuggestionThread(el) ? 'suggestion' : 'comment';
          notifyCommentActivity(reply ? 'edit reply' : 'edit', kind);
        }
        return;
      }
      // Stop walking after a few levels to avoid scanning the whole tree
      if (el.getAttribute('role') === 'listitem') break;
    }
  }, true);

  // Catch Ctrl+Enter in comment/reply input areas (keyboard shortcut to submit)
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      var target = e.target;
      // Check if the focus is inside a comment input area
      for (var el = target; el && el !== document.body; el = el.parentElement) {
        if (el.classList && el.classList.contains('docos-input-textarea')) {
          var kind = isSuggestionThread(el) ? 'suggestion' : 'comment';
          preExtractedOnMousedown = markListitemForExtraction(el);
          notifyCommentActivity('ctrl+enter', kind);
          return;
        }
      }
    }
  }, true);
}

// Detect suggestions being created, changed or withdrawn as text is typed,
// erased or undone in Suggesting mode, and notify the background worker so it
// can sync the doc's suggestions. No button is pressed for these, so the
// commentActivity detection above never sees them.
//
// The signal is the comment sidebar: Google adds a suggestion's card as soon
// as typing starts, rewrites the card's summary ("Add: “text”") on each
// keystroke, and removes the card when the suggestion is undone. Mutations in
// #docos-stream-view schedule a check, at most every CHECK_INTERVAL ms, that
// compares the open suggestions' summary texts, with how many suggestions
// show each one, with the last ones seen. Texts and counts, rather than the
// cards themselves, ignore the many sidebar re-renders that change no
// suggestion. Counting each text keeps identical suggestions apart, such as
// the same formatting applied in multiple places. (Removing one and adding an
// identical one between two checks goes unnoticed; that's rare enough to
// accept.)
//
// The first QUIET_START ms after the sidebar appears only record a baseline:
// Docs fills in the sidebar as the page loads, and that's not an edit.
//
// Changes from other people are reported too: their suggestions show in the
// sidebar live, and any suggestion sync reads all of the doc's suggestions
// anyway. (Other people's comment activity reaches docreview on its next
// refresh: the detection above only sees this user's clicks and keys.)
//
// Rate limiting happens in the background worker (see queueSuggestionSync),
// which keeps one sync in flight per doc.
function setupSuggestionEditDetection(getCommentSyncEnabled) {
  var m = location.pathname.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (!m) return;
  var googleDocId = m[1];
  var CHECK_INTERVAL = 300;
  var QUIET_START = 5000;
  var startedAt = 0;
  var lastSignature = null;
  var checkTimer = null;

  // The open suggestions' summaries, each with its count, sorted and joined.
  // A card's aria-label starts with "Suggestions" (the page helper classifies
  // items the same way); resolved cards are closed suggestions shown in the
  // comments pane. A suggestion can have two cards: one in the margin
  // (docos-anchoreddocoview) and one in the comments pane
  // (docos-streamdocoview) once that has loaded. So each text is counted
  // within each kind of card, and the larger count is the number of
  // suggestions with that text.
  function signature(stream) {
    var counts = { anchored: {}, pane: {} };
    var items = stream.querySelectorAll('[role="listitem"]');
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if ((item.getAttribute('aria-label') || '').indexOf('Suggestions') !== 0) continue;
      if (item.classList.contains('docos-docoview-resolved')) continue;
      var body = item.querySelector('.docos-replyview-body');
      var text = body ? body.textContent.trim() : '';
      var kind = item.classList.contains('docos-anchoreddocoview') ? counts.anchored : counts.pane;
      kind[text] = (kind[text] || 0) + 1;
    }
    var texts = Object.keys(Object.assign({}, counts.anchored, counts.pane)).sort();
    return texts.map(function(text) {
      return Math.max(counts.anchored[text] || 0, counts.pane[text] || 0) + ' ' + text;
    }).join('\n');
  }

  function check(stream) {
    checkTimer = null;
    var sig = signature(stream);
    if (sig === lastSignature) return;
    var first = lastSignature === null;
    lastSignature = sig;
    if (first || Date.now() - startedAt < QUIET_START) return;
    if (!getCommentSyncEnabled()) return;
    console.log('[docreview] suggestion edit detected:', googleDocId);
    try {
      chrome.runtime.sendMessage({ type: 'suggestionEdit', docId: googleDocId });
    } catch(e) {
      console.log('[docreview] extension context invalidated, skipping suggestionEdit notification');
    }
  }

  function watch(stream) {
    startedAt = Date.now();
    check(stream);
    new MutationObserver(function() {
      if (!checkTimer) checkTimer = setTimeout(function() { check(stream); }, CHECK_INTERVAL);
    }).observe(stream, { childList: true, subtree: true, characterData: true });
  }

  var stream = document.querySelector('#docos-stream-view');
  if (stream) { watch(stream); return; }
  var bodyObserver = new MutationObserver(function() {
    var found = document.querySelector('#docos-stream-view');
    if (!found) return;
    bodyObserver.disconnect();
    watch(found);
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });
}

// Notify the background worker when a Google Docs page is ready for
// suggestion scraping. Watches for #docos-stream-view to appear in the
// DOM — that's the container Google Docs creates for comments/suggestions.
// Fires once per page load so Docreview tabs can auto-fetch suggestions
// when a doc opens.
function setupDocReadyDetection() {
  var path = location.pathname;
  var m = path.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (!m) return;
  var googleDocId = m[1];
  var fired = false;

  function fire() {
    if (fired) return;
    fired = true;
    console.log('[docreview] doc ready (stream view populated):', googleDocId);
    try {
      chrome.runtime.sendMessage({ type: 'docReady', docId: googleDocId });
    } catch(e) {}
  }

  // Debounced fire — wait for the stream view to stop receiving new items
  // before notifying. Google Docs may populate listitems incrementally, so
  // we wait until mutations settle (250ms of quiet) to avoid scraping a
  // partially-loaded list.
  var debounceTimer = null;
  function debouncedFire() {
    if (fired) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(fire, 250);
  }

  // Check if a stream view has listitems (actual comments/suggestions).
  // The #docos-stream-view element appears before Google populates it,
  // so we need to wait for child listitems to know it's scrapable.
  function hasItems() {
    var stream = document.querySelector('#docos-stream-view');
    return stream && stream.querySelector('[role="listitem"]');
  }

  // If already populated (e.g., tab was open before we loaded), fire immediately
  if (hasItems()) { fire(); return; }

  // Two-phase observer: first watch document.body for #docos-stream-view to
  // appear, then watch inside the stream view for listitems to be added.
  var streamObserver = null;

  function watchStream(stream) {
    if (streamObserver) return;
    if (stream.querySelector('[role="listitem"]')) { debouncedFire(); return; }
    streamObserver = new MutationObserver(function() {
      if (!stream.querySelector('[role="listitem"]')) return;
      // Items exist — debounce to let incremental population finish
      debouncedFire();
      // Keep observing until fire() actually fires, in case more items
      // arrive and reset the debounce timer
      if (fired) {
        streamObserver.disconnect();
        streamObserver = null;
      }
    });
    streamObserver.observe(stream, { childList: true, subtree: true });
  }

  var bodyObserver = new MutationObserver(function() {
    var stream = document.querySelector('#docos-stream-view');
    if (!stream) return;
    bodyObserver.disconnect();
    watchStream(stream);
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });

  // Also check immediately in case the stream view exists but is empty
  var stream = document.querySelector('#docos-stream-view');
  if (stream) {
    bodyObserver.disconnect();
    watchStream(stream);
  }
}

// Relay comment selection changes from MAIN world to the background worker.
// The MAIN world selection tracker (inside injectDiscoIdHelpers) posts
// messages when a comment is selected/deselected; we forward them with
// the Google Doc ID so the background can route to Docreview tabs.
function setupCommentSelectionRelay() {
  window.addEventListener('message', function(event) {
    if (event.source !== window) return;
    if (!event.data || event.data.source !== 'docreview-comment-selection') return;
    // Extract the Google Doc ID from the URL path (/d/XXXXX/).
    // The MAIN world code doesn't know the doc ID — it only sees the
    // DOM — so the content script adds it here from the URL. The
    // background uses this to route to the right Docreview tab.
    var docMatch = location.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (!docMatch) return;
    try {
      chrome.runtime.sendMessage({
        type: 'commentSelection',
        docId: docMatch[1],
        discoId: event.data.discoId,
        selected: event.data.selected
      });
    } catch(e) {}
  });
}
