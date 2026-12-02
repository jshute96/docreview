import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { logSilent, logSilentWarning } from "./log";

// --- Per-request context tracking via AsyncLocalStorage ---
//
// We assign an 8-char hex context ID to every incoming API request. The ID
// is either forwarded from the client (via the x-context-id header, so a
// single user action that triggers multiple fetches can share one ID) or
// generated server-side for requests that don't supply one.
//
// AsyncLocalStorage makes the ID available to any code running in the same
// async chain — no need to pass it through function arguments. Each
// concurrent request gets its own isolated value, so this is safe even when
// multiple requests are in-flight at the same time.
//
// The store instance is cached on globalThis so it survives Next.js HMR
// reloads in dev mode.  Without this, HMR re-evaluates this module and
// creates a new AsyncLocalStorage instance, but the Prisma client (also
// cached on globalThis) still holds a closure over getRequestId from the
// previous module evaluation — reading from a now-empty store and always
// returning "--------".

const CONTEXT_ID_HEADER = "x-context-id";
const CONTEXT_REASON_HEADER = "x-context-reason";

interface RequestContext {
  requestId: string;
  userId?: string;
}

const globalForStore = globalThis as unknown as {
  _requestIdStore: AsyncLocalStorage<RequestContext> | undefined;
};

const requestIdStore =
  globalForStore._requestIdStore ?? new AsyncLocalStorage<RequestContext>();

if (process.env.NODE_ENV !== "production")
  globalForStore._requestIdStore = requestIdStore;

interface RequestLike {
  nextUrl: { pathname: string };
  headers: { get(name: string): string | null };
}

/** Wrap an API route handler so all code inside `fn` — including Prisma
 *  queries, Drive API calls, etc. — can retrieve the context ID via
 *  getRequestId() without needing it passed as an argument. */
export function runWithRequestId<T>(method: string, req: RequestLike, fn: () => T): T {
  const id = req.headers.get(CONTEXT_ID_HEADER) || randomUUID().replace(/-/g, "").slice(0, 8);
  const reason = req.headers.get(CONTEXT_REASON_HEADER);
  return requestIdStore.run({ requestId: id }, () => {
    if (reason) logSilent(`[CrossTab] ${reason}`);
    logSilent(`[API] ${method} ${req.nextUrl.pathname}`);
    const t0 = Date.now();
    const result = fn();
    // Many routes answer a 4xx or 5xx without logging anything, and a handler
    // that throws becomes a 500 that Next.js prints only to the console. Record
    // both here, so the log file shows that the request failed.
    if (result instanceof Promise) {
      const path = req.nextUrl.pathname;
      return result.then(
        async (res: unknown) => {
          if (res instanceof Response && res.status >= 400) {
            await logErrorStatus(method, path, res, Date.now() - t0);
          }
          return res;
        },
        (err: unknown) => {
          logSilentWarning(`[API] ${method} ${path} → threw (${Date.now() - t0}ms)`);
          throw err;
        },
      ) as T;
    }
    return result;
  });
}

/** Longest `error` text copied into the log. Some routes return a Google error
 *  message as their `error`, which isn't guaranteed to be short. */
const MAX_ERROR_TEXT = 200;

/** Log an error response's status, with the `error` text of a JSON body. A 5xx
 *  is a warning; a 4xx (refused, not found) is an expected outcome. */
async function logErrorStatus(method: string, path: string, res: Response, ms: number): Promise<void> {
  let detail = "";
  if (res.headers.get("content-type")?.includes("application/json")) {
    try {
      const body = (await res.clone().json()) as { error?: unknown };
      if (typeof body?.error === "string") {
        const text = body.error.length > MAX_ERROR_TEXT ? `${body.error.slice(0, MAX_ERROR_TEXT)}…` : body.error;
        detail = `: ${text}`;
      }
    } catch {
      // Not readable as JSON: log the status alone.
    }
  }
  const line = `[API] ${method} ${path} → ${res.status}${detail} (${ms}ms)`;
  if (res.status >= 500) logSilentWarning(line);
  else logSilent(line);
}

/** Return the current request's context ID, or "--------" if called
 *  outside a request (e.g. during server startup). */
export function getRequestId(): string {
  return requestIdStore.getStore()?.requestId ?? "--------";
}

/** Set the user ID for the current request context (call after session is resolved). */
export function setRequestUserId(userId: string): void {
  const ctx = requestIdStore.getStore();
  if (ctx) ctx.userId = userId;
}

/** Return the current request's user ID, or undefined if not set. */
export function getRequestUserId(): string | undefined {
  return requestIdStore.getStore()?.userId;
}
