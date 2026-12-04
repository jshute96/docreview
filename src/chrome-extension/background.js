// Docreview Chrome Extension — Background Service Worker
//
// Handles toolbar icon clicks, context menu actions, and messages from content scripts.
// For Docs/Drive pages, the tab URL itself identifies the document.
// For Gmail, the doc URL must be extracted from the page at click time because:
//   - Gmail is a SPA; the tab URL is just mail.google.com/...
//   - Doc links live inside the message body, sometimes in sandboxed AMP iframes
//   - We use chrome.scripting.executeScript(allFrames: true) to reach into those
//     iframes, which content scripts can't access due to the sandbox origin being null
//
// Split into multiple files loaded via importScripts:
//   - background-injected.js: functions injected into page context (disco ID, navigation)
//   - background-comments.js: comment sync state and debounce logic
//   - background-tabs.js: Google Docs tab tracking for comment navigation
importScripts('defaults.js', 'background-injected.js', 'background-comments.js', 'background-tabs.js');

const SUPPORTED_HOSTS = [
  'docs.google.com',
  'drive.google.com',
  'mail.google.com'
];

function isSupportedUrl(url) {
  try {
    var host = new URL(url).hostname;
    return SUPPORTED_HOSTS.some(function(h) { return host.endsWith(h); });
  } catch (e) {
    return false;
  }
}

// Run findDocUrlsInFramesFunc across all frames in a tab, then merge results by doc ID.
async function findDocUrlsInTab(tabId) {
  var results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tabId, allFrames: true },
      func: findDocUrlsInFramesFunc
    });
  } catch (err) {
    console.warn('[background] Failed to execute script in tab', tabId, err);
    return [];
  }

  var allUrls = [];
  for (var i = 0; i < results.length; i++) {
    allUrls = allUrls.concat(results[i].result || []);
  }
  // Drive file links only count when there's no Docs/Sheets/Slides link: a Docs
  // notification can also link to unrelated Drive files (PDFs, attachments),
  // which shouldn't trigger the "multiple documents" alert. Markdown share
  // emails link only to drive.google.com/file/d/. Filter before deduping so a
  // Drive link for a doc can't shadow that doc's docs.google.com link.
  var docsUrls = allUrls.filter(function(u) { return u.indexOf('//docs.google.com/') !== -1; });
  var candidates = docsUrls.length ? docsUrls : allUrls;

  var seenIds = {};
  var urls = [];
  for (var j = 0; j < candidates.length; j++) {
    var m = candidates[j].match(/\/d\/([a-zA-Z0-9_-]+)\//);
    var id = m ? m[1] : candidates[j];
    if (!seenIds[id]) { urls.push(candidates[j]); seenIds[id] = true; }
  }
  return urls;
}

// Open a doc from a Gmail tab. If exactly one doc is found, open it in Docreview.
// If multiple distinct docs are found, alert the user rather than guessing.
async function openDocFromGmailTab(tabId) {
  var { baseUrl } = await chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl });
  var tab = await chrome.tabs.get(tabId);
  var docUrls = await findDocUrlsInTab(tabId);
  if (docUrls.length === 1) {
    createTabNextTo(baseUrl + '/open?doc=' + encodeURIComponent(docUrls[0]), tab);
  } else if (docUrls.length > 1) {
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function() { alert('Multiple document links found on this page'); }
    }).catch(function(err) {
      console.warn('[background] Failed to show alert on', tab.url, err);
    });
  } else {
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function() { alert('Page is not a document supported in Docreview'); }
    }).catch(function(err) {
      console.warn('[background] Failed to show alert on', tab.url, err);
    });
  }
}

// Toolbar icon click: open current doc in Docreview.
// For Docs (including Sheets/Slides), the tab URL contains the doc ID directly.
// For Gmail, delegate to openDocFromGmailTab which searches frame contents.
// Drive file preview pages (drive.google.com/file/d/..., e.g. Markdown) also carry
// the ID in the URL. Drive list pages don't identify a single document.
// Named function (not anonymous) so tests can call it: the _test:toolbarClick
// message handler below, and `clickToolbar` in testing/extension-google, which
// calls it in the service worker. Playwright can't click the toolbar icon.
async function handleToolbarClick(tab) {
  if (!tab.url || !isSupportedUrl(tab.url)) {
    if (!tab.url || tab.url === 'chrome://newtab/' || tab.url === 'about:blank') {
      var { baseUrl } = await chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl });
      chrome.tabs.update(tab.id, { url: baseUrl });
    } else {
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function() { alert('Page is not a document supported in Docreview'); }
      }).catch(function(err) {
        // Script injection fails on protected pages (chrome://, etc.)
        console.warn('[background] Failed to show alert on', tab.url, err);
      });
    }
    return;
  }

  var host = new URL(tab.url).hostname;
  if (host.endsWith('mail.google.com')) {
    await openDocFromGmailTab(tab.id);
    return;
  }

  // Only open in Docreview if the URL contains a document ID (Docs/Sheets/Slides,
  // or a Drive file preview page, which is how Drive shows Markdown files).
  // Drive folder pages (drive.google.com/drive/...) don't identify a single document.
  var isDrivePreview = /drive\.google\.com\/file\/d\//.test(tab.url);
  if (!isDrivePreview && !tab.url.match(/docs\.google\.com\/(document|spreadsheets|presentation)\/d\//)) {
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: function() { alert('Page is not a document supported in Docreview'); }
    }).catch(function(err) {
      console.warn('[background] Failed to show alert on', tab.url, err);
    });
    return;
  }

  // Track this tab so comment navigation can reuse it instead of opening a new one.
  // Not for Drive previews: comment navigation needs the Docs editor.
  var docMatch = !isDrivePreview && tab.url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (docMatch) {
    await setDocTab(docMatch[1], tab.id);
    setDocTabName(tab.id, docMatch[1]);
  }

  var { baseUrl } = await chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl });
  createTabNextTo(baseUrl + '/open?doc=' + encodeURIComponent(tab.url), tab);
}

chrome.action.onClicked.addListener(handleToolbarClick);

// Handle messages from content scripts and the Docreview bridge.
//
// From Google Docs content script (content.js):
// - injectDiscoHelpers: inject disco ID helpers at page load
// - commentPre: pre-extract comment ID before Google mutates the DOM
// - commentActivity: trigger server-side comment sync (debounced)
// - suggestionEdit: sync the doc's suggestions after typing in Suggesting mode (one sync in flight per doc)
// - trackDocTab: track a tab for comment navigation reuse
// - commentSelection: relay comment selected/deselected in the doc
//
// From Gmail content script (content.js):
// - openDocInDocreview: open doc from Gmail notification in Docreview
//
// From Docreview bridge (bridge-to-docreview.js → web app):
// - ping: return extension status and version
// - resolveUrl: follow redirects to resolve shortened URLs
// - cancelResolve: close in-flight resolve tabs
// - focusDocTab: focus an existing Google Docs tab without creating one
// - navigateToComment: navigate to a comment in an open Google Docs tab
// - selectComment: select a comment in the doc without focusing the tab

chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse) {
  // From Docs content script: inject disco ID helpers on page load so
  // listComments() and getActiveCommentId() are available for debugging.
  if (msg.type === 'injectDiscoHelpers' && sender.tab) {
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      func: injectDiscoIdHelpers,
      world: 'MAIN'
    }).catch(function(err) {
      console.warn('[background] injectDiscoHelpers failed for tab', sender.tab.id, ':', err.message);
    });
    return;
  }

  // From Docs content script: pre-extract the disco ID from a listitem marked
  // with [data-docreview-extract] while it's still in the DOM.
  if (msg.type === 'commentPre' && msg.docId && sender.tab) {
    // Inject shared helpers first (idempotent), then extract the ID.
    // Store the Promise so commentActivity can await it if it arrives
    // before extraction completes.
    var tabId = sender.tab.id;
    var promise = chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: injectDiscoIdHelpers,
      world: 'MAIN'
    }).then(function() {
      return chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: extractCommentIdFromPage,
        world: 'MAIN'
      });
    }).then(function(results) {
      var id = results && results[0] && results[0].result;
      if (id) {
        console.log('[background] extracted comment ID:', id, 'for tab', tabId);
      } else {
        console.log('[background] no comment ID extracted for tab', tabId);
      }
      return id || null;
    }).catch(function(err) {
      console.warn('[background] failed to extract comment ID:', err);
      return null;
    });
    pendingCommentIds.set(tabId, promise);
    return;
  }

  // From Docs content script: comment action detected, trigger server sync.
  if (msg.type === 'commentActivity' && msg.docId) {
    var docId = msg.docId;
    var commentType = msg.commentType;
    // Await the pre-extracted comment ID (may still be in flight)
    var pendingPromise = sender.tab ? pendingCommentIds.get(sender.tab.id) : null;
    if (sender.tab) pendingCommentIds.delete(sender.tab.id);
    (pendingPromise || Promise.resolve(null)).then(function(googleCommentId) {
      var label = syncLabel(commentType, googleCommentId);
      // Debounce key: per-comment when we have an ID, per-doc otherwise
      var key = googleCommentId ? docId + ':' + googleCommentId : docId;
      var state = commentSyncTimers.get(key);
      if (state) {
        // In cooldown — mark pending so trailing sync fires when cooldown expires
        state.pending = true;
        console.log('[background] commentActivity for', docId + label, '(cooldown active, trailing will fire)');
      } else {
        // No cooldown — fire immediately with hints and start cooldown
        console.log('[background] commentActivity for', docId + label, '(firing immediately)');
        fireCommentSync(docId, commentType, googleCommentId);
        scheduleSettleSync(key, docId, commentType, googleCommentId);
        var timerId = setTimeout(function() {
          var s = commentSyncTimers.get(key);
          commentSyncTimers.delete(key);
          // Only fire trailing sync if more events arrived during cooldown —
          // the leading sync may have missed their changes.
          if (s && s.pending) {
            console.log('[background] commentActivity for', docId + label, '(firing trailing after cooldown)');
            // Per-comment trailing: re-sync same comment. Per-doc trailing: full sync.
            fireCommentSync(docId, s.commentType, s.googleCommentId);
            scheduleSettleSync(key, docId, s.commentType, s.googleCommentId);
          }
        }, COMMENT_SYNC_COOLDOWN);
        commentSyncTimers.set(key, {
          timerId: timerId, pending: false,
          commentType: commentType, googleCommentId: googleCommentId
        });
      }
    });
    return;
  }

  // From Docs content script: a suggestion was created, changed or withdrawn
  // by typing in Suggesting mode. Sync the doc's suggestions, rate limited.
  if (msg.type === 'suggestionEdit' && msg.docId) {
    queueSuggestionSync(msg.docId);
    return;
  }

  // From Gmail content script: open the doc from a notification email.
  if (msg.type === 'openDocInDocreview' && sender.tab) {
    console.log('[background] openDocInDocreview from tab', sender.tab.id);
    openDocFromGmailTab(sender.tab.id);
    return;
  }

  // From Docs content script: doc's stream view is ready (suggestions scrapable).
  // Relay to all open Docreview tabs so the comments page can auto-fetch suggestions.
  if (msg.type === 'docReady' && msg.docId) {
    console.log('[background] docReady from doc:', msg.docId);
    chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl }, function(config) {
      chrome.tabs.query({ url: config.baseUrl + '/*' }, function(tabs) {
        if (!tabs || tabs.length === 0) return;
        console.log('[background] forwarding docReady to', tabs.length, 'docreview tab(s)');
        tabs.forEach(function(tab) {
          chrome.tabs.sendMessage(tab.id, {
            type: 'docReady',
            docId: msg.docId
          }, function() {
            // Expected to fail on tabs without the bridge content script
            // (e.g. options page matching baseUrl pattern). Only warn for
            // fully loaded tabs where the bridge should be present.
            if (chrome.runtime.lastError && tab.status === 'complete') {
              console.warn('[background] sendMessage(docReady) failed for docId', msg.docId,
                'to tab', tab.id, ':', chrome.runtime.lastError.message);
            }
          });
        });
      });
    });
    return;
  }

  // From Docs content script: track this tab for comment navigation reuse.
  if (msg.type === 'trackDocTab' && sender.tab) {
    chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs }, function(config) {
      if (!config.enableDocs) return;
      setDocTab(msg.docId, sender.tab.id);
      setDocTabName(sender.tab.id, msg.docId);
    });
    return;
  }

  // From Docreview bridge: return extension status and version.
  if (msg.type === 'ping') {
    console.log('[background] ping from docreview');
    chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl, enableDocs: DEFAULTS.enableDocs, enableResolve: DEFAULTS.enableResolve, resolveHosts: DEFAULTS.resolveHosts }, function(config) {
      sendResponse({ version: 2, baseUrl: config.baseUrl, enableDocs: config.enableDocs, enableResolve: config.enableResolve, resolveHosts: config.resolveHosts });
    });
    return true; // async response
  }

  // From Docreview bridge: follow redirects to resolve a shortened URL.
  if (msg.type === 'resolveUrl') {
    console.log('[background] resolveUrl from docreview:', msg.url);
    chrome.storage.sync.get({ enableResolve: DEFAULTS.enableResolve }, function(config) {
      if (!config.enableResolve) {
        sendResponse({ resolved: false, error: 'disabled' });
        return;
      }
      resolveUrlViaTab(msg.url, msg.pageId, sender.tab).then(function(result) {
        sendResponse(result);
      });
    });
    return true; // async response
  }

  // From Docreview bridge: close in-flight URL resolve tabs.
  if (msg.type === 'cancelResolve') {
    cancelResolveTabs(msg.pageId);
    return;
  }

  // From Docreview bridge: focus an existing Google Docs tab without creating one.
  if (msg.type === 'focusDocTab') {
    (async function() {
      var config = await chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs });
      if (!config.enableDocs) { sendResponse({ found: false }); return; }
      var tabId = await findDocTab(msg.docId);
      if (tabId) {
        await chrome.tabs.update(tabId, { active: true });
        var windowId = (await chrome.tabs.get(tabId)).windowId;
        await chrome.windows.update(windowId, { focused: true });
        setDocTabName(tabId, msg.docId);
        sendResponse({ found: true });
      } else {
        sendResponse({ found: false });
      }
    })();
    return true; // async response
  }

  // From Docreview bridge: navigate to a comment in an open Google Docs tab.
  if (msg.type === 'navigateToComment') {
    chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs }, function(config) {
      if (!config.enableDocs) {
        sendResponse({ success: false, error: 'Google Docs integration is disabled' });
        return;
      }
      navigateToComment(msg.docId, msg.discoId, msg.docUrl, msg.resolved, sender.tab).then(function(result) {
        console.log('[background] navigateToComment result:', result);
        sendResponse(result);
      }).catch(function(err) {
        console.error('[background] navigateToComment error:', err);
        sendResponse({ success: false, error: err.message });
      });
    });
    return true; // async response
  }

  // From Docs content script: comment selected/deselected in the doc.
  // Relay to all open Docreview tabs so the comments page can highlight the row.
  if (msg.type === 'commentSelection' && msg.docId) {
    console.log('[background] commentSelection from doc:', msg.docId, msg.selected ? msg.discoId : '(deselected)');
    chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl }, function(config) {
      chrome.tabs.query({ url: config.baseUrl + '/*' }, function(tabs) {
        if (!tabs || tabs.length === 0) return;
        console.log('[background] forwarding commentSelection to', tabs.length, 'docreview tab(s)');
        tabs.forEach(function(tab) {
          chrome.tabs.sendMessage(tab.id, {
            type: 'commentSelection',
            docId: msg.docId,
            discoId: msg.discoId,
            selected: msg.selected
          }, function() {
            // Expected to fail on tabs without the bridge content script.
            // Only warn for fully loaded tabs where the bridge should be present.
            if (chrome.runtime.lastError && tab.status === 'complete') {
              console.warn('[background] sendMessage(commentSelection) failed for docId', msg.docId,
                'to tab', tab.id, ':', chrome.runtime.lastError.message);
            }
          });
        });
      });
    });
    return;
  }

  // From Docreview bridge: select a comment in the Google Doc tab without
  // focusing it. Triggered by clicking a comment thread in the comments page.
  if (msg.type === 'selectComment' && msg.docId && msg.discoId) {
    console.log('[background] selectComment from docreview:', msg.docId, msg.discoId);
    (async function() {
      var config = await chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs });
      if (!config.enableDocs) return;
      var tabId = await findDocTab(msg.docId);
      if (!tabId) {
        console.log('[background] selectComment: no doc tab open for', msg.docId);
        return;
      }
      // Helpers are normally pre-installed at page load (content.js sends
      // injectDiscoHelpers), but re-inject as a safety net in case the tab
      // was opened before the extension was installed or the service worker
      // restarted. selectCommentInPage depends on window.__docreviewDisco.
      await chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: injectDiscoIdHelpers,
        world: 'MAIN'
      }).catch(function(err) {
        console.warn('[background] selectComment: injectDiscoIdHelpers failed:', err.message);
      });
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: selectCommentInPage,
        args: [msg.discoId],
        world: 'MAIN'
      }).catch(function(err) {
        console.warn('[background] selectComment: selectCommentInPage failed:', err.message);
      });
    })();
    return;
  }

  // Test helper: simulate toolbar icon click. Called from Playwright tests via
  // chrome.runtime.sendMessage from an extension page (e.g. options.html), since
  // Playwright can't click extension toolbar icons or evaluate in SW scope.
  if (msg.type === '_test:toolbarClick' && msg.tabId) {
    (async function() {
      try {
        var tab = await chrome.tabs.get(msg.tabId);
        await handleToolbarClick(tab);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // From Docreview bridge: extract suggestion data from an open Google Docs tab.
  // Returns the full list of suggestions scraped from the DOM, including type,
  // old/new text, status, author, and reply threads.
  if (msg.type === 'getSuggestions' && msg.docId) {
    console.log('[background] getSuggestions from docreview:', msg.docId);
    (async function() {
      var config = await chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs });
      if (!config.enableDocs) {
        sendResponse({ success: false, error: 'Google Docs integration is disabled' });
        return;
      }
      var tabId = await findDocTab(msg.docId);
      if (!tabId) {
        sendResponse({ success: false, error: 'Doc tab not open' });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: injectDiscoIdHelpers,
          world: 'MAIN'
        });
        var results = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: async function() {
            console.log('[docreview] getSuggestions: handler invoked');
            await window.__docreviewDisco.loadAllComments();
            var suggestions = window.__docreviewDisco.getSuggestions();
            console.log('[docreview] getSuggestions: returning', suggestions.length, 'suggestion(s)');
            return suggestions;
          },
          world: 'MAIN'
        });
        var suggestions = results && results[0] && results[0].result;
        sendResponse({ success: true, suggestions: suggestions || [] });
      } catch (err) {
        console.warn('[background] getSuggestions failed:', err.message);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // async response
  }

  // From Docreview bridge: extract comment data from an open Google Docs tab.
  // Returns the full list of comments scraped from the DOM, including status,
  // author, body text, and reply threads.
  if (msg.type === 'getComments' && msg.docId) {
    console.log('[background] getComments from docreview:', msg.docId);
    (async function() {
      var config = await chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs });
      if (!config.enableDocs) {
        sendResponse({ success: false, error: 'Google Docs integration is disabled' });
        return;
      }
      var tabId = await findDocTab(msg.docId);
      if (!tabId) {
        sendResponse({ success: false, error: 'Doc tab not open' });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: injectDiscoIdHelpers,
          world: 'MAIN'
        });
        var results = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: async function() {
            console.log('[docreview] getComments: handler invoked');
            await window.__docreviewDisco.loadAllComments();
            var comments = window.__docreviewDisco.getComments();
            console.log('[docreview] getComments: returning', comments.length, 'comment(s)');
            return comments;
          },
          world: 'MAIN'
        });
        var comments = results && results[0] && results[0].result;
        sendResponse({ success: true, comments: comments || [] });
      } catch (err) {
        console.warn('[background] getComments failed:', err.message);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // async response
  }

  // From Docreview bridge: extract a single comment or suggestion by disco ID from
  // an open Google Docs tab. The page reads only the DOM-only fields
  // (originalContentDeleted, tabName) — the same for both kinds of thread.
  if (msg.type === 'getComment' && msg.docId && msg.discoId) {
    console.log('[background] getComment from docreview:', msg.docId, msg.discoId);
    (async function() {
      var config = await chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs });
      if (!config.enableDocs) {
        sendResponse({ success: false, error: 'Google Docs integration is disabled' });
        return;
      }
      var tabId = await findDocTab(msg.docId);
      if (!tabId) {
        sendResponse({ success: false, error: 'Doc tab not open' });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: injectDiscoIdHelpers,
          world: 'MAIN'
        });
        var results = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: async function(targetId) {
            console.log('[docreview] getComment: handler invoked, id:', targetId);
            var disco = window.__docreviewDisco;
            function find(id) {
              var m = disco.getComments(id);
              return m.length > 0 ? m : disco.getSuggestions(id);
            }
            var match = find(targetId);
            if (match.length > 0) {
              console.log('[docreview] getComment: returning', match.length, 'match(es) without loadAllComments');
              return match;
            }
            await disco.loadAllComments();
            var result = find(targetId);
            console.log('[docreview] getComment: returning', result.length, 'match(es) after loadAllComments');
            return result;
          },
          args: [msg.discoId],
          world: 'MAIN'
        });
        var matches = results && results[0] && results[0].result;
        sendResponse({ success: true, comment: (matches && matches[0]) || null });
      } catch (err) {
        console.warn('[background] getComment failed:', err.message);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // async response
  }

  // From Docreview bridge: extract minimal info (id, originalContentDeleted,
  // tabName) for both comments and suggestions from an open Google Docs tab in a
  // single call.
  if (msg.type === 'getCommentsAndSuggestions' && msg.docId) {
    console.log('[background] getCommentsAndSuggestions from docreview:', msg.docId);
    (async function() {
      var config = await chrome.storage.sync.get({ enableDocs: DEFAULTS.enableDocs });
      if (!config.enableDocs) {
        sendResponse({ success: false, error: 'Google Docs integration is disabled' });
        return;
      }
      var tabId = await findDocTab(msg.docId);
      if (!tabId) {
        sendResponse({ success: false, error: 'Doc tab not open' });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: injectDiscoIdHelpers,
          world: 'MAIN'
        });
        var results = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: async function() {
            console.log('[docreview] getCommentsAndSuggestions: handler invoked');
            // Leave headroom inside the caller's 8s bridge timeout for the
            // response to make it back — loadAllComments() can burn several
            // seconds on a cold doc before the scrape even starts.
            var budget = Date.now() + 7000;
            await window.__docreviewDisco.loadAllComments();
            // Retrying variant — items whose disco ID isn't extractable yet are
            // dropped and reported as missingIdCount rather than given a fake ID.
            var data = await window.__docreviewDisco.fetchCommentsAndSuggestions(budget);
            console.log('[docreview] getCommentsAndSuggestions: returning',
              data.comments.length, 'comment(s) and', data.suggestions.length, 'suggestion(s)',
              data.missingIdCount ? '(' + data.missingIdCount + ' item(s) dropped: no disco ID)' : '');
            return data;
          },
          world: 'MAIN'
        });
        var data = results && results[0] && results[0].result;
        // No result means the injected script didn't complete (page navigated
        // mid-call, frame torn down). Report failure rather than an empty
        // success — the caller uses "complete scrape, no suggestions" to decide
        // it can stop retrying, and this isn't that.
        if (!data) {
          console.warn('[background] getCommentsAndSuggestions: no result from injected script');
          sendResponse({ success: false, error: 'No result from page' });
          return;
        }
        sendResponse({
          success: true,
          suggestions: data.suggestions || [],
          comments: data.comments || [],
          missingIdCount: data.missingIdCount || 0
        });
      } catch (err) {
        console.warn('[background] getCommentsAndSuggestions failed:', err.message);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // async response
  }
});

// --- Comment navigation ---

// Check if a tab is in diff/version history view by injecting a detection script.
async function isTabInDiffView(tabId) {
  try {
    var results = await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: isDiffViewFunc
    });
    return results && results[0] && results[0].result === true;
  } catch (e) {
    return false;
  }
}

// Handle a navigateToComment request from the Docreview web app.
// If we have a tracked tab for this doc, inject the navigation script.
// Otherwise, open a new tab with the disco= URL.
// If the tracked tab is in diff/version history view, open a new adjacent tab
// instead of navigating in the diff view (which doesn't work properly).
async function navigateToComment(docId, discoId, docUrl, resolved, senderTab) {
  var tabId = await findDocTab(docId);
  console.log('[background] navigateToComment:', { docId, discoId, resolved, tabId });

  // Build the disco= fallback URL
  var fallbackUrl = docUrl;
  if (discoId) {
    var u = new URL(docUrl);
    u.searchParams.set('disco', discoId);
    fallbackUrl = u.toString();
  }

  // Open the doc in a new tab and track it. Uses the disco= URL if we have an
  // ID, otherwise the doc opens at the top.
  async function openNewTab() {
    console.log('[background] opening new tab:', { hasDisco: !!discoId });
    var newTab = await createTabNextTo(fallbackUrl, senderTab);
    await setDocTab(docId, newTab.id);
    // Set window.name so the web app's <a target="doc-{id}"> can find this tab.
    // Also set on subsequent interactions via focusDocTab and trackDocTab.
    setDocTabName(newTab.id, docId);
    console.log('[background] new tab opened, tracking:', { docId, tabId: newTab.id });
    return { success: true, opened: true };
  }

  if (!tabId) return openNewTab();

  // Whether the tab no longer exists. A call on a tab can also fail while the
  // tab is still there (for example while it is being dragged).
  async function tabIsGone() {
    try { await chrome.tabs.get(tabId); return false; } catch (e) { return true; }
  }

  // Check if the tracked tab is in diff/version history view. If so, try to
  // reuse another open tab for the same doc that isn't in diff view (e.g., one
  // the user got via Chrome's Duplicate Tab on the diff tab). Only if no such
  // sibling exists do we open a new adjacent tab.
  var inDiffView = await isTabInDiffView(tabId);
  if (inDiffView) {
    var siblingTabId = null;
    var siblings = await findAllDocTabs(docId);
    for (var i = 0; i < siblings.length; i++) {
      if (siblings[i] === tabId) continue;
      if (await isTabInDiffView(siblings[i])) continue;
      siblingTabId = siblings[i];
      break;
    }

    if (siblingTabId) {
      console.log('[background] tracked tab is in diff view; reusing non-diff sibling tab:', { docId, diffTabId: tabId, siblingTabId });
      await setDocTab(docId, siblingTabId);
      setDocTabName(siblingTabId, docId);
      tabId = siblingTabId;
      // Fall through to the normal focus + inject path below.
    } else {
      console.log('[background] tracked tab is in diff/version history view, opening new adjacent tab:', { docId, tabId });
      try {
        var diffTab = await chrome.tabs.get(tabId);
        var newTab = await createTabNextTo(fallbackUrl, diffTab);
        await setDocTab(docId, newTab.id);
        setDocTabName(newTab.id, docId);
        return { success: true, opened: true };
      } catch (e) {
        console.warn('[background] diff view tab disappeared, falling back to new tab:', e);
        return openNewTab();
      }
    }
  }

  // Focus the existing tab. The delay lets the tab fully render before we
  // inject — without it, Google Docs sometimes processes the click internally
  // (setting docos-docoview-active) without visually expanding the comment.
  // TODO: find a better signal than a fixed delay (e.g., tab 'activated' event)
  //
  // A tab that is closing can still be found by findDocTab and then be gone
  // for these calls. Open a new tab then, so the click still shows the doc.
  console.log('[background] focusing existing tab:', tabId);
  try {
    await chrome.tabs.update(tabId, { active: true });
    var windowId = (await chrome.tabs.get(tabId)).windowId;
    await chrome.windows.update(windowId, { focused: true });
  } catch (e) {
    if (!(await tabIsGone())) throw e;
    console.warn('[background] tracked tab is gone, opening a new tab:', { docId, tabId }, e);
    return openNewTab();
  }
  await new Promise(function(r) { setTimeout(r, 300); });

  // If no disco ID, just focus the tab
  if (!discoId) {
    console.log('[background] no discoId, focusing tab only');
    return { success: true, focused: true };
  }

  // Helpers are normally pre-installed at page load, but re-inject as a
  // safety net. navigateToCommentInPage depends on window.__docreviewDisco.
  console.log('[background] injecting navigation script for:', discoId);
  // Whether the navigation script was started. Until then, a tab that turns
  // out to be gone was already closing when the click came, and the doc opens
  // in a new tab. A tab that goes away later was closed during the
  // navigation, and nothing more is opened.
  var navigationStarted = false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: injectDiscoIdHelpers,
      world: 'MAIN'
    });
    navigationStarted = true;
    var results = await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: navigateToCommentInPage,
      args: [discoId, !!resolved, fallbackUrl],
      world: 'MAIN'
    });
    var result = results && results[0] && results[0].result;
    return result || { success: false, error: 'no result from injected script' };
  } catch(err) {
    // Script injection failed. Fall back to opening with the disco= URL.
    try {
      await chrome.tabs.update(tabId, { url: fallbackUrl });
    } catch (e) {
      if (!(await tabIsGone())) throw e;
      if (navigationStarted) {
        console.log('[background] doc tab was closed during navigation:', { docId, tabId });
        return { success: false, error: 'the doc tab was closed' };
      }
      console.warn('[background] tracked tab is gone, opening a new tab:', { docId, tabId }, e);
      return openNewTab();
    }
    return { success: true, fallback: true };
  }
}

// --- URL resolution ---
// Resolve a shortened URL by opening it in a background tab and watching
// for a redirect to a Google Docs/Drive URL. This works for shorteners that
// require browser authentication because the tab has access
// to the user's cookies.

function isGoogleDocUrl(url) {
  return /docs\.google\.com\/(document|spreadsheets|presentation)\/d\//.test(url) ||
    /drive\.google\.com\/file\/d\//.test(url) ||
    /drive\.google\.com\/.*[?&]id=/.test(url);
}

// Track in-flight resolve tabs so they can be cancelled.
// Keyed by tabId, each entry includes the pageId that requested it.
var pendingResolveTabs = new Map(); // tabId -> { pageId, timeout, listener, resolve }

function cancelResolveTabs(pageId) {
  pendingResolveTabs.forEach(function(pending, tabId) {
    if (pending.pageId !== pageId) return;
    clearTimeout(pending.timeout);
    chrome.tabs.onUpdated.removeListener(pending.listener);
    pendingResolveTabs.delete(tabId);
    try { chrome.tabs.remove(tabId); } catch (e) { /* tab may already be closed */ }
    pending.resolve({ resolved: false, error: 'cancelled' });
  });
}

function resolveUrlViaTab(url, pageId, senderTab) {
  return new Promise(function(resolve) {
    // Background tab, kept in the requesting Docreview tab's window so it can't
    // surface in some other one (see createTabNextTo). Not placed adjacent —
    // the user didn't ask for this tab and it's removed within seconds; opening
    // it next to their current tab would shuffle the tab strip twice.
    createTabInWindowOf(url, senderTab, { active: false }).then(function(tab) {
      var tabId = tab.id;

      function cleanup() {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        pendingResolveTabs.delete(tabId);
        try { chrome.tabs.remove(tabId); } catch (e) { /* tab may already be closed */ }
      }

      var timeout = setTimeout(function() {
        cleanup();
        resolve({ resolved: false, error: 'timeout' });
      }, 5000);

      function listener(updatedTabId, changeInfo) {
        if (updatedTabId !== tabId) return;

        // changeInfo.url fires when the tab URL changes (including redirects)
        var newUrl = changeInfo.url;
        if (newUrl && isGoogleDocUrl(newUrl)) {
          cleanup();
          resolve({ resolved: true, url: newUrl });
          return;
        }

        // If the page finished loading and it's not a Google Doc, give up.
        // This handles errors (DNS failure, connection refused), pages that
        // aren't redirects, and redirects to non-Google destinations.
        if (changeInfo.status === 'complete') {
          chrome.tabs.get(tabId, function(t) {
            if (t && t.url && !isGoogleDocUrl(t.url)) {
              cleanup();
              resolve({ resolved: false });
            }
          });
        }
      }

      chrome.tabs.onUpdated.addListener(listener);
      pendingResolveTabs.set(tabId, { pageId: pageId, timeout: timeout, listener: listener, resolve: resolve });
    }).catch(function(err) {
      // e.g. the sender's window closed between the request and the create
      console.warn('[background] resolveUrlViaTab failed to open tab:', err);
      resolve({ resolved: false, error: 'tab-create-failed' });
    });
  });
}

// --- Bridge script registration ---
// Dynamically register the bridge-to-docreview content script for the configured
// baseUrl. This lets the web app detect the extension and send it messages
// (e.g. to resolve shortened URLs). Re-registers whenever baseUrl changes.
var BRIDGE_SCRIPT_ID = 'bridge-to-docreview';

async function registerBridgeScript() {
  var { baseUrl } = await chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl });
  var origin = baseUrl.replace(/\/+$/, '');
  var pattern = origin + '/*';

  // Unregister first (may not exist yet, ignore errors)
  try { await chrome.scripting.unregisterContentScripts({ ids: [BRIDGE_SCRIPT_ID] }); }
  catch (e) { /* not registered yet */ }

  try {
    await chrome.scripting.registerContentScripts([{
      id: BRIDGE_SCRIPT_ID,
      matches: [pattern],
      js: ['defaults.js', 'bridge-to-docreview.js'],
      runAt: 'document_start'
    }]);
  } catch (e) {
    console.error('[background] Failed to register bridge script for', pattern, e);
  }
}

// Re-register when settings change
chrome.storage.onChanged.addListener(function(changes, area) {
  if (area === 'sync' && changes.baseUrl) {
    registerBridgeScript();
  }
  if (area === 'sync' && (changes.resolveHosts || changes.enableResolve)) {
    rebuildLinkContextMenu();
  }
});

// --- Context menu ---
// Context menu items on the toolbar icon (right-click).
// Chrome automatically adds an "Options" item from the manifest's options_ui declaration.
// Google Doc/Drive URL patterns for the "Open in Docreview" link context menu.
// *:// matches both http and https.
// Public shorteners match the server-side list in src/lib/url-utils.ts.
var DOCREVIEW_LINK_PATTERNS = [
  '*://docs.google.com/document/d/*',
  '*://docs.google.com/spreadsheets/d/*',
  '*://docs.google.com/presentation/d/*',
  '*://drive.google.com/file/d/*',
  '*://drive.google.com/open?*',
  '*://google.com/url?*',
  '*://www.google.com/url?*',
  '*://bit.ly/*',
  '*://tinyurl.com/*',
  '*://t.co/*'
];

// Rebuild the "Open in Docreview" link context menu item.
// Called at install and whenever resolveHosts changes, so that shortener links
// (e.g. bit.ly) also get the context menu item.
async function rebuildLinkContextMenu() {
  // Remove old link menu item (ignore error if it doesn't exist yet)
  try { await chrome.contextMenus.remove('open-link-in-docreview'); } catch (e) { /* ok */ }

  var { resolveHosts, enableResolve } = await chrome.storage.sync.get({
    resolveHosts: DEFAULTS.resolveHosts,
    enableResolve: DEFAULTS.enableResolve
  });

  var patterns = DOCREVIEW_LINK_PATTERNS.slice();
  if (enableResolve && resolveHosts.length) {
    for (var i = 0; i < resolveHosts.length; i++) {
      patterns.push('*://' + resolveHosts[i] + '/*');
    }
  }

  chrome.contextMenus.create({
    id: 'open-link-in-docreview',
    title: 'Open in Docreview',
    contexts: ['link'],
    targetUrlPatterns: patterns
  });
}

chrome.runtime.onInstalled.addListener(function() {
  // Register the bridge first, then re-inject all content scripts (including
  // the bridge) into existing tabs. registerBridgeScript must complete before
  // reinjectContentScripts runs because reinjectContentScripts reads the
  // dynamically registered scripts via getRegisteredContentScripts().
  // Re-injection reconnects orphaned content scripts in already-open tabs —
  // their chrome.runtime connection dies on extension install/update, breaking
  // comment activity detection, docReady notifications, and the bridge.
  // The injection functions guard against duplicate DOM elements (dr-link, etc.),
  // and old orphaned listeners' chrome.runtime.sendMessage calls fail silently,
  // so double-injection is safe.
  registerBridgeScript().then(reinjectContentScripts).catch(function(e) {
    console.warn('[background] onInstalled setup failed:', e);
  });
  // Clear all context menus before recreating — onInstalled fires on both
  // fresh install and update, and chrome.contextMenus.create with a duplicate
  // ID sets runtime.lastError ("Cannot create item with duplicate id").
  chrome.contextMenus.removeAll(function() {
    // Right-click on the toolbar icon
    chrome.contextMenus.create({
      id: 'open-docreview',
      title: 'Open Docreview',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'add-page',
      title: 'Open Add Document',
      contexts: ['action']
    });
    // Right-click on links (any page) that look like Google Docs or shortener URLs
    rebuildLinkContextMenu();
  });
});

// Re-inject content scripts into existing tabs so they reconnect after an
// extension install/update. Reads the script lists from the same sources
// that define them — manifest.json (static) and registerContentScripts
// (dynamic) — so this stays in sync automatically if scripts are added
// or renamed.
async function reinjectContentScripts() {
  // Gather all content script definitions from both sources:
  // 1. Static scripts from manifest.json (Docs/Drive/Gmail)
  // 2. Dynamically registered scripts (bridge-to-docreview for baseUrl)
  var entries = [];
  var manifest = chrome.runtime.getManifest();
  if (manifest.content_scripts) {
    manifest.content_scripts.forEach(function(cs) {
      entries.push({ matches: cs.matches, js: cs.js, source: 'manifest' });
    });
  }
  try {
    var registered = await chrome.scripting.getRegisteredContentScripts();
    registered.forEach(function(cs) {
      entries.push({ matches: cs.matches, js: cs.js, source: 'registered (' + cs.id + ')' });
    });
  } catch (e) {
    console.warn('[background] getRegisteredContentScripts failed:', e.message);
  }

  for (var entry of entries) {
    try {
      var tabs = await chrome.tabs.query({ url: entry.matches });
      for (var tab of tabs) {
        if (tab.status === 'loading' || tab.discarded) continue; // skip mid-load and discarded tabs
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: entry.js
          });
          console.log('[background] re-injected', entry.source, 'scripts into tab', tab.id);
        } catch (e) {
          // Tab may be a special page, discarded, etc. — not actionable
          console.warn('[background] failed to re-inject', entry.source, 'into tab', tab.id, ':', e.message);
        }
      }
    } catch (e) {
      console.warn('[background] reinjectContentScripts query failed for', entry.source, ':', e.message);
    }
  }
}

// Context menu click. Chrome hands us the tab the menu was opened on; place the
// new tab next to it rather than querying for the active tab, which resolves
// through the unreliable last-focused-window bookkeeping (see createTabNextTo).
chrome.contextMenus.onClicked.addListener(async function(info, tab) {
  var { baseUrl } = await chrome.storage.sync.get({ baseUrl: DEFAULTS.baseUrl });

  // `tab` is documented as optional (absent if the click wasn't in a tab), and
  // the toolbar-icon items use contexts: ['action']. Fall back to the active
  // tab so we at least have a window to place against.
  if (!tab) {
    var [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = activeTab;
  }

  if (info.menuItemId === 'open-docreview') {
    createTabNextTo(baseUrl, tab);
  } else if (info.menuItemId === 'add-page') {
    createTabNextTo(baseUrl + '/add', tab);
  } else if (info.menuItemId === 'open-link-in-docreview') {
    createTabNextTo(baseUrl + '/open?doc=' + encodeURIComponent(info.linkUrl), tab);
  }
});
