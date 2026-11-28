import { Request, Response, NextFunction, RequestHandler } from "express";

function createMockReq(ip = "203.0.113.10"): Request {
  return {
    ip,
    headers: {},
    app: { get: () => 1 },
  } as unknown as Request;
}

function createMockRes() {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    body: undefined as unknown,
    setHeader(name: string, val: string) {
      headers[name.toLowerCase()] = val;
      return res;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    send(payload: unknown) {
      res.body = payload;
      res.writableEnded = true;
      return res;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

async function invokeRateLimiter(
  middleware: RequestHandler,
  ip = "203.0.113.10",
): Promise<{
  statusCode: number;
  nextCalled: boolean;
  nextErr: unknown;
}> {
  const req = createMockReq(ip);
  const res = createMockRes();
  let settled = false;
  let nextCalled = false;
  let nextErr: unknown;

  await new Promise<void>((resolve) => {
    const origSend = (res as unknown as { send: (body: unknown) => unknown }).send.bind(res);
    (res as unknown as { send: (body: unknown) => unknown }).send = (
      payload: unknown,
    ) => {
      const out = origSend(payload);
      if (!settled) {
        settled = true;
        resolve();
      }
      return out;
    };

    const next: NextFunction = (err?: unknown) => {
      nextCalled = true;
      nextErr = err;
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    Promise.resolve(middleware(req, res, next)).catch((err) => {
      nextErr = err;
      if (!settled) {
        settled = true;
        resolve();
      }
    });
  });

  return { statusCode: res.statusCode, nextCalled, nextErr };
}

describe("rate-limit middleware Security Patches (SEC-30)", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it("logs security alert in production when Redis store is unavailable (SEC-30)", () => {
    process.env.NODE_ENV = "production";
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

    jest.isolateModules(() => {
      require("../rate-limit.middleware");
    });

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[ALERT][Security] Redis rate limit store unavailable"),
    );
  });

  it("enforces in-memory rate limits instead of throwing 500 when Redis drops mid-flight in production", async () => {
    process.env.NODE_ENV = "production";
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation();

    let redisReady = true;
    const mockClient = {
      status: "ready",
      call: jest.fn(async (cmd: string) => {
        if (cmd === "SCRIPT") {
          return "mock-sha";
        }
        throw new Error("Connection is closed");
      }),
    };

    let authRateLimiter!: RequestHandler;
    jest.isolateModules(() => {
      jest.doMock("../../common/redis/redis-client", () => ({
        isRedisConnected: () => redisReady,
        getRedisClient: () => (redisReady ? mockClient : null),
      }));
      ({ authRateLimiter } = require("../rate-limit.middleware"));
    });

    // Wait briefly for lazy RedisStore.init SCRIPT LOAD
    await new Promise((r) => setTimeout(r, 20));
    redisReady = false;

    for (let i = 0; i < 10; i++) {
      const result = await invokeRateLimiter(authRateLimiter, "198.51.100.42");
      expect(result.nextErr).toBeUndefined();
      expect(result.nextCalled).toBe(true);
    }

    const blockedResult = await invokeRateLimiter(
      authRateLimiter,
      "198.51.100.42",
    );
    expect(blockedResult.nextErr).toBeUndefined();
    expect(blockedResult.nextCalled).toBe(false);
    expect(blockedResult.statusCode).toBe(429);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[ALERT][Security]"),
    );
  });

  it("recovers and uses a newly reconnected Redis client after an outage", async () => {
    process.env.NODE_ENV = "production";
    jest.spyOn(console, "error").mockImplementation();

    let redisReady = false;
    const recoveredClient = {
      status: "ready",
      call: jest.fn(async (cmd: string) => {
        if (cmd === "SCRIPT") {
          return "recovered-sha";
        }
        if (cmd === "EVALSHA") {
          return [1, 60000];
        }
        return null;
      }),
    };

    let authRateLimiter!: RequestHandler;
    jest.isolateModules(() => {
      jest.doMock("../../common/redis/redis-client", () => ({
        isRedisConnected: () => redisReady,
        getRedisClient: () => (redisReady ? recoveredClient : null),
      }));
      ({ authRateLimiter } = require("../rate-limit.middleware"));
    });

    // First request during outage uses fallback without throwing
    const duringOutage = await invokeRateLimiter(
      authRateLimiter,
      "198.51.100.99",
    );
    expect(duringOutage.nextErr).toBeUndefined();
    expect(duringOutage.nextCalled).toBe(true);
    expect(recoveredClient.call).not.toHaveBeenCalled();

    // Redis reconnects -> subsequent request binds dynamically to live client
    redisReady = true;
    const afterRecovery = await invokeRateLimiter(
      authRateLimiter,
      "198.51.100.99",
    );
    expect(afterRecovery.nextErr).toBeUndefined();
    expect(afterRecovery.nextCalled).toBe(true);
    expect(recoveredClient.call).toHaveBeenCalledWith(
      "EVALSHA",
      "recovered-sha",
      "1",
      "rl:auth:198.51.100.99",
      "60000",
    );
  });
});
