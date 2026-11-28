import { EventEmitter } from "events";

describe("redis-client reconnection and retryStrategy", () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it("stops retrying after 2 attempts if Redis has never connected, and retries with capped backoff after ready", async () => {
    const createdInstances: Array<{
      options: { retryStrategy?: (times: number) => number | null; keepAlive?: number };
      instance: EventEmitter & { status: string; connect: jest.Mock; disconnect: jest.Mock };
    }> = [];

    jest.isolateModules(() => {
      jest.doMock("../../../config/env.config", () => ({
        envConfig: {
          redis: {
            enabled: true,
            url: "",
            host: "127.0.0.1",
            port: 6379,
          },
        },
      }));

      jest.doMock("ioredis", () => {
        return jest.fn().mockImplementation((_urlOrOpts: unknown, maybeOpts?: unknown) => {
          const emitter = new EventEmitter() as EventEmitter & {
            status: string;
            connect: jest.Mock;
            disconnect: jest.Mock;
          };
          emitter.status = "wait";
          emitter.connect = jest.fn(async () => {
            emitter.status = "ready";
            emitter.emit("ready");
          });
          emitter.disconnect = jest.fn(() => {
            emitter.status = "end";
          });
          const options = (maybeOpts || _urlOrOpts) as {
            retryStrategy?: (times: number) => number | null;
            keepAlive?: number;
          };
          createdInstances.push({ options, instance: emitter });
          return emitter;
        });
      });

      const {
        getRedisClient,
        isRedisConnected,
      } = require("../redis-client");

      const client = getRedisClient();
      expect(client).not.toBeNull();
      expect(createdInstances).toHaveLength(1);

      const { retryStrategy, keepAlive } = createdInstances[0].options;
      expect(keepAlive).toBe(30000);
      expect(retryStrategy?.(1)).toBe(250);
      expect(retryStrategy?.(2)).toBe(500);
      expect(retryStrategy?.(3)).toBeNull();

      // Simulate successful connection then idle close -> reconnects instead of discarding
      createdInstances[0].instance.status = "ready";
      createdInstances[0].instance.emit("ready");
      expect(isRedisConnected()).toBe(true);

      expect(retryStrategy?.(3)).toBe(750);
      expect(retryStrategy?.(30)).toBe(5000);

      createdInstances[0].instance.status = "close";
      expect(isRedisConnected()).toBe(false);
      expect(getRedisClient()).toBe(client);

      // Once status transitions to "end", a fresh client can be created
      createdInstances[0].instance.status = "end";
      const freshClient = getRedisClient();
      expect(freshClient).not.toBe(client);
      expect(createdInstances).toHaveLength(2);
    });
  });
});
