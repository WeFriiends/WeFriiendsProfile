import { AbandonedGoogleUsersCleanupService } from "./abandonedGoogleUsersCleanup.service";
import { describe, expect, it, jest } from "@jest/globals";

const response = (status: number, body?: unknown, headers?: Record<string, string>) =>
  new Response(body === undefined ? undefined : JSON.stringify(body), { status, headers });

describe("AbandonedGoogleUsersCleanupService", () => {
  const now = () => new Date("2026-11-10T03:00:00.000Z");

  it("only logs candidates in dry-run mode", async () => {
    const fetchMock = jest.fn<(input: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(response(200, { access_token: "token" }))
      .mockResolvedValueOnce(response(200, [{ user_id: "google-oauth2|one", created_at: "2026-11-03T00:00:00.000Z" }]));
    const log = { log: jest.fn(), warn: jest.fn() };
    const service = new AbandonedGoogleUsersCleanupService({
      domain: "tenant.eu.auth0.com",
      clientId: "id",
      clientSecret: "secret",
      dryRun: true,
      fetch: fetchMock,
      now,
      log,
    });

    const result = await service.run();

    expect(result).toMatchObject({ dryRun: true, iterations: 1, candidates: 1, deleted: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(log.log).toHaveBeenCalledWith(expect.stringContaining("dry-run candidate user_id=google-oauth2|one"));
  });

  it("retries 429, accepts 404 deletion, and searches again after a full page", async () => {
    const users = Array.from({ length: 100 }, (_, index) => ({
      user_id: `google-oauth2|${index}`,
      created_at: "2026-11-03T00:00:00.000Z",
    }));
    const replies = [
      response(200, { access_token: "token" }),
      response(200, users),
      response(429, undefined, { "retry-after": "2" }),
      response(404),
      ...Array.from({ length: 99 }, () => response(204)),
      response(200, []),
    ];
    const fetchMock = jest.fn<(input: string, init?: RequestInit) => Promise<Response>>(() => Promise.resolve(replies.shift()!));
    const sleep = jest.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const log = { log: jest.fn(), warn: jest.fn() };
    const service = new AbandonedGoogleUsersCleanupService({
      domain: "tenant.eu.auth0.com",
      clientId: "id",
      clientSecret: "secret",
      dryRun: false,
      fetch: fetchMock,
      sleep,
      now,
      log,
    });

    const result = await service.run();

    expect(result).toMatchObject({ iterations: 2, candidates: 100, deleted: 99, alreadyDeleted: 1 });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(log.log).toHaveBeenCalledWith(expect.stringContaining("already absent user_id=google-oauth2|0"));
  });
});
