#!/usr/bin/env bash
#
# Open a browser with the Docreview extension loaded against the test dev server.
# Uses Playwright's bundled Chromium (system Chrome removed --load-extension support).
#
# Usage:
#   testing/open-browser-with-extension.sh                   # default: http://localhost:3009
#   testing/open-browser-with-extension.sh <url>             # custom URL
#   testing/open-browser-with-extension.sh --user 2 [<url>]  # separate profile for the second test user
#
# Start the test dev server first:
#   testing/dev-test.sh --offline
#
# The browser listens for the Chrome DevTools Protocol (CDP) on port 9231
# (9232 for --user 2, and so on), so the extension-google tests can attach to
# it. Set EXT_CDP_PORT to use another port (the tests read the same variable).
# Log in to Google by hand in this window first: Google rejects sign-in
# from a browser that automation started.
#
# Prerequisites:
#   pnpm exec playwright install chromium

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PROFILE_DIR="$PROJECT_DIR/.chrome-test-extension-profile"
USER_NUM=1
# Each test user needs its own profile, because one profile holds one Google
# login. User 1 keeps the original profile directory.
if [[ "${1:-}" == "--user" ]]; then
  if [[ ! "${2:-}" =~ ^[1-9]$ ]]; then
    echo "Usage: testing/open-browser-with-extension.sh [--user N] [url]" >&2
    exit 1
  fi
  USER_NUM="$2"
  [[ "$USER_NUM" != "1" ]] && PROFILE_DIR="$PROJECT_DIR/.chrome-test-extension-profile-$USER_NUM"
  shift 2
fi
# EXT_CDP_PORT overrides the port, for example to run browsers from two checkouts.
CDP_PORT="${EXT_CDP_PORT:-$((9230 + USER_NUM))}"
EXTENSION_DIR="$PROJECT_DIR/src/chrome-extension"
URL="${1:-http://localhost:3009}"

# Find Playwright's bundled Chromium (Linux path; macOS would be different)
CHROME=$(find ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome 2>/dev/null | sort -V | tail -1)
if [[ -z "$CHROME" ]]; then
  echo "Error: Playwright's bundled Chromium not found." >&2
  echo "Install it with: pnpm exec playwright install chromium" >&2
  exit 1
fi

echo "Opening Chromium at $URL"
echo "Binary: $CHROME"
echo "Profile: $PROFILE_DIR"
echo "Extension: $EXTENSION_DIR"
echo "CDP port: $CDP_PORT"
echo ""

exec "$CHROME" \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  --remote-debugging-port="$CDP_PORT" \
  --disable-extensions-except="$EXTENSION_DIR" \
  --load-extension="$EXTENSION_DIR" \
  "$URL"
