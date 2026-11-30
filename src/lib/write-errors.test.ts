import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/log", () => ({ logError: vi.fn(), logWarning: vi.fn(), logInfo: vi.fn() }));

import { PostWriteError, writeErrorResponse, type WriteErrorMessages } from "./write-errors";
import { OfflineModeError } from "./offline";
import { logError, logWarning } from "./log";

const MESSAGES: WriteErrorMessages = {
  offline: "offline",
  landed: "landed",
  forbidden: "forbidden",
  notFound: "notFound",
  failed: "failed",
};
const CTX = { label: "reply on comment c1", docId: "d1" };

function googleError(code: number) {
  return Object.assign(new Error(`Google ${code}`), { code });
}

async function run(err: unknown, messages = MESSAGES, ctx: Parameters<typeof writeErrorResponse>[2] = CTX) {
  const res = writeErrorResponse(err, messages, ctx);
  return { status: res.status, error: (await res.json()).error as string };
}

describe("writeErrorResponse", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps offline mode to 503", async () => {
    expect(await run(new OfflineModeError("reply"))).toEqual({ status: 503, error: "offline" });
  });

  it("returns the reauth response for an expired token", async () => {
    const res = writeErrorResponse(new Error("invalid_grant"), MESSAGES, CTX);
    expect(res.status).toBe(401);
  });

  it("reports a failed re-read as landed, not as a failed write", async () => {
    expect(await run(new PostWriteError(new Error("x")))).toEqual({ status: 502, error: "landed" });
    // Any failure once the write landed counts too, even a Google 403.
    expect(await run(googleError(403), MESSAGES, { ...CTX, writeLanded: true })).toEqual({ status: 502, error: "landed" });
  });

  it("passes Google's 403 and 404 through with the route's messages", async () => {
    expect(await run(googleError(403))).toEqual({ status: 403, error: "forbidden" });
    expect(await run(googleError(404))).toEqual({ status: 404, error: "notFound" });
  });

  it("reports a rate-limit 403 as 429 'try again', not as a refusal", async () => {
    const err = Object.assign(googleError(403), { errors: [{ reason: "userRateLimitExceeded" }] });
    const { status, error } = await run(err);
    expect(status).toBe(429);
    expect(error).toMatch(/try again/);
  });

  it("maps a 400 only when the route says how", async () => {
    expect(await run(googleError(400))).toEqual({ status: 502, error: "failed" });
    const withBadRequest = { ...MESSAGES, badRequest: { status: 409, message: "closed" } };
    expect(await run(googleError(400), withBadRequest)).toEqual({ status: 409, error: "closed" });
  });

  it("falls back to 502 for anything else", async () => {
    expect(await run(googleError(500))).toEqual({ status: 502, error: "failed" });
  });

  describe("precedence when more than one case applies", () => {
    const expiredToken = () => Object.assign(new Error("invalid_grant"), { code: 400 });

    it("asks for reauth even after the write landed", async () => {
      const res = writeErrorResponse(expiredToken(), MESSAGES, { ...CTX, writeLanded: true });
      expect(res.status).toBe(401);
    });

    it("reports offline mode even after the write landed", async () => {
      expect(await run(new OfflineModeError("reply"), MESSAGES, { ...CTX, writeLanded: true }))
        .toEqual({ status: 503, error: "offline" });
    });

    it("reports landed when the re-read failed on an expired token", async () => {
      // The write is in the doc; that matters more than the reauth prompt.
      expect(await run(new PostWriteError(expiredToken()))).toEqual({ status: 502, error: "landed" });
    });

    it("asks for reauth on an expired-token 400 even when the route maps 400s", async () => {
      const withBadRequest = { ...MESSAGES, badRequest: { status: 409, message: "closed" } };
      const res = writeErrorResponse(expiredToken(), withBadRequest, CTX);
      expect(res.status).toBe(401);
    });
  });

  describe("log level", () => {
    it("logs expected refusals as warnings", async () => {
      await run(googleError(403));
      await run(googleError(404));
      await run(googleError(400), { ...MESSAGES, badRequest: { status: 409, message: "closed" } });
      expect(logWarning).toHaveBeenCalledTimes(3);
      expect(logError).not.toHaveBeenCalled();
    });

    it("logs a landed write and unexpected failures as errors", async () => {
      await run(new PostWriteError(new Error("x")));
      await run(googleError(500));
      expect(logError).toHaveBeenCalledTimes(2);
      expect(logWarning).not.toHaveBeenCalled();
    });
  });
});
