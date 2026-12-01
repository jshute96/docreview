import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Allow test instances to use a separate build directory so they don't
  // conflict with a running dev server (which locks .next/dev/lock).
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // The test servers turn off the dev server's on-disk build cache. A stale
  // cache has made the dev server report its entry chunks as changed on every
  // page load, which reloads the page in a loop, and each load of a live test
  // page calls Google.
  ...(process.env.NEXT_NO_DEV_CACHE ? { experimental: { turbopackFileSystemCacheForDev: false } } : {}),
  // Rewrite multi-segment auth paths (e.g. /api/auth/callback/google) to the
  // single-segment [nextauth] route handler.  The directory was renamed from
  // [...nextauth] to [nextauth] to avoid "..." in filesystem paths.
  async rewrites() {
    return [
      {
        source: "/api/auth/:first/:rest+",
        destination: "/api/auth/:first",
      },
    ];
  },
};

export default nextConfig;
