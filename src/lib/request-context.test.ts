import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

vi.mock("./log", () => ({ logSilent: vi.fn(), logSilentWarning: vi.fn() }));

import { logSilent, logSilentWarning } from "./log";
import { runWithRequestId, getRequestId } from "./request-context";

const req = (contextId?: string) => ({
  nextUrl: { pathname: "/api/docs/d1/threads" },
  headers: { get: (name: string) => (name === "x-context-id" ? contextId ?? null : null) },
});

const infoLines = () => vi.mocked(logSilent).mock.calls.map((c) => c[0]);
const warnLines = () => vi.mocked(logSilentWarning).mock.calls.map((c) => c[0]);

describe("runWithRequestId", () => {
  beforeEach(() => {
    vi.mocked(logSilent).mockReset();
    vi.mocked(logSilentWarning).mockReset();
  });

  it("logs a 4xx response's status and error text, with the request's ID", async () => {
    let idWhenLogged = "";
    vi.mocked(logSilent).mockImplementation(() => { idWhenLogged = getRequestId(); });
    const res = await runWithRequestId("POST", req("abcd1234"), async () =>
      NextResponse.json({ error: "Comment not found" }, { status: 404 }));
    expect(res.status).toBe(404);
    // The body can still be read after the wrapper read a copy.
    expect(await res.json()).toEqual({ error: "Comment not found" });
    expect(infoLines()[0]).toBe("[API] POST /api/docs/d1/threads");
    expect(infoLines()[1]).toMatch(/^\[API\] POST \/api\/docs\/d1\/threads → 404: Comment not found \(\d+ms\)$/);
    expect(idWhenLogged).toBe("abcd1234");
    expect(warnLines()).toEqual([]);
  });

  it("logs a 5xx as a warning, and cuts long error text", async () => {
    await runWithRequestId("GET", req(), async () =>
      NextResponse.json({ error: "x".repeat(500) }, { status: 502 }));
    expect(warnLines()).toHaveLength(1);
    expect(warnLines()[0]).toMatch(/→ 502: x{200}… \(\d+ms\)$/);
  });

  it("logs only the request for a successful response", async () => {
    await runWithRequestId("GET", req(), async () => NextResponse.json({ ok: true }));
    expect(infoLines()).toHaveLength(1);
    expect(warnLines()).toEqual([]);
  });

  it("logs the status alone when the body isn't JSON", async () => {
    await runWithRequestId("GET", req(), async () => new Response("boom", { status: 502 }));
    expect(warnLines()[0]).toMatch(/→ 502 \(\d+ms\)$/);
  });

  it("logs a handler that throws, and passes the error on", async () => {
    const err = new Error("boom");
    await expect(runWithRequestId("GET", req(), async () => { throw err; })).rejects.toBe(err);
    expect(warnLines()[0]).toMatch(/^\[API\] GET \/api\/docs\/d1\/threads → threw \(\d+ms\)$/);
  });

  it("returns a sync callback's value unchanged", () => {
    expect(runWithRequestId("GET", req(), () => 42)).toBe(42);
  });
});
