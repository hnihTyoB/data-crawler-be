import rateLimit, {
  ClientRateLimitInfo,
  IncrementResponse,
  Options,
  RateLimitRequestHandler,
  Store,
} from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { envConfig } from "../config/env.config";
import { ERROR_CODE } from "../common/errors/error-code";
import { systemConfigService } from "../modules/system-config/system-config.service";
import { getRedisClient, isRedisConnected } from "../common/redis/redis-client";

interface MemoryRateLimitEntry {
  totalHits: number;
  resetTime: number;
}

/**
 * Redis-backed rate limit store that dynamically binds to the live Redis client,
 * recovers automatically across disconnects, and falls back to strict in-memory
 * fixed-window enforcement instead of failing open or throwing 500s (SEC-30).
 */
export class ResilientRedisRateLimitStore implements Store {
  readonly prefix: string;
  readonly localKeys = false;

  private options?: Options;
  private redisStore: RedisStore | null = null;
  private redisInitPromise: Promise<void> | null = null;
  private memoryHits = new Map<string, MemoryRateLimitEntry>();
  private cleanupTimer?: NodeJS.Timeout;
  private hasLoggedOutage = false;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.options = options;

    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    const cleanupIntervalMs = Math.max(1000, this.getWindowMs());
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.memoryHits.entries()) {
        if (entry.resetTime <= now) {
          this.memoryHits.delete(key);
        }
      }
    }, cleanupIntervalMs);
    this.cleanupTimer.unref?.();

    if (!isRedisConnected()) {
      if (process.env.NODE_ENV === "production") {
        console.error(
          `[ALERT][Security] Redis rate limit store unavailable for prefix "${this.prefix}" in production. Falling back to MemoryStore; distributed threshold amplification risk active (SEC-30).`,
        );
      }
      this.hasLoggedOutage = true;
      return;
    }

    void this.getOrInitRedisStore().catch(() => {
      // Lazy fallback will enforce limits in memory until Redis recovers
    });
  }

  async increment(key: string): Promise<IncrementResponse> {
    try {
      const store = await this.getOrInitRedisStore();
      if (store) {
        const result = await store.increment(key);
        this.hasLoggedOutage = false;
        return result;
      }
      this.logOutageAlert();
    } catch {
      this.resetRedisStore();
      this.logOutageAlert();
    }

    return this.incrementMemory(key);
  }

  async decrement(key: string): Promise<void> {
    try {
      const store = await this.getOrInitRedisStore();
      if (store) {
        await store.decrement(key);
        return;
      }
    } catch {
      this.resetRedisStore();
    }

    const entry = this.memoryHits.get(key);
    if (entry && entry.totalHits > 0) {
      entry.totalHits -= 1;
    }
  }

  async resetKey(key: string): Promise<void> {
    this.memoryHits.delete(key);
    try {
      const store = await this.getOrInitRedisStore();
      if (store) {
        await store.resetKey(key);
      }
    } catch {
      this.resetRedisStore();
    }
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    try {
      const store = await this.getOrInitRedisStore();
      if (store) {
        return await store.get(key);
      }
    } catch {
      this.resetRedisStore();
    }

    const entry = this.memoryHits.get(key);
    if (!entry || entry.resetTime <= Date.now()) {
      return undefined;
    }
    return {
      totalHits: entry.totalHits,
      resetTime: new Date(entry.resetTime),
    };
  }

  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.memoryHits.clear();
    this.resetRedisStore();
  }

  private getWindowMs(): number {
    return this.options?.windowMs ?? 60 * 1000;
  }

  private resetRedisStore(): void {
    this.redisStore = null;
    this.redisInitPromise = null;
  }

  private logOutageAlert(): void {
    if (!this.hasLoggedOutage) {
      this.hasLoggedOutage = true;
      console.error(
        `[ALERT][Security] Redis connection dropped or errored during rate limit check for "${this.prefix}". Enforcing in-memory fallback (SEC-30).`,
      );
    }
  }

  private async getOrInitRedisStore(): Promise<RedisStore | null> {
    const client = getRedisClient();
    if (!isRedisConnected() || !client) {
      this.resetRedisStore();
      return null;
    }

    if (!this.redisStore) {
      const store = new RedisStore({
        // @ts-expect-error - ioredis call signature compatibility
        sendCommand: async (...args: string[]) => {
          const liveClient = getRedisClient();
          if (!isRedisConnected() || !liveClient) {
            throw new Error("Redis connection is closed or not ready");
          }
          return liveClient.call(args[0], ...args.slice(1));
        },
        prefix: this.prefix,
      });

      this.redisStore = store;
      const initPromise = this.options
        ? store.init(this.options).catch((err) => {
            if (this.redisStore === store) {
              this.resetRedisStore();
            }
            throw err;
          })
        : Promise.resolve();
      this.redisInitPromise = initPromise;
    }

    if (this.redisInitPromise) {
      await this.redisInitPromise;
    }

    return this.redisStore;
  }

  private incrementMemory(key: string): IncrementResponse {
    const now = Date.now();
    const windowMs = this.getWindowMs();
    const existing = this.memoryHits.get(key);

    if (!existing || existing.resetTime <= now) {
      const resetTime = now + windowMs;
      this.memoryHits.set(key, { totalHits: 1, resetTime });
      return { totalHits: 1, resetTime: new Date(resetTime) };
    }

    existing.totalHits += 1;
    return {
      totalHits: existing.totalHits,
      resetTime: new Date(existing.resetTime),
    };
  }
}

function createRateLimitStore(prefix: string): Store {
  return new ResilientRedisRateLimitStore(prefix);
}

/**
 * Global API rate limit per IP.
 * Tự động sử dụng RedisStore khi REDIS_ENABLED=true và Redis ready,
 * hoặc fallback an toàn sang MemoryStore khi Redis offline.
 */
export const rateLimitMiddleware: RateLimitRequestHandler = rateLimit({
  store: createRateLimitStore("rl:global:"),
  passOnStoreError: true, // Fail-open for general endpoints to prevent API outages
  windowMs: envConfig.rateLimit.windowMs,
  max: async () =>
    systemConfigService.get<number>(
      "rate_limit.max_requests",
      envConfig.rateLimit.max,
    ),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Bạn đã gửi quá nhiều yêu cầu. Vui lòng thử lại sau.",
    code: ERROR_CODE.RATE_LIMIT_EXCEEDED,
  },
});

export const authRateLimiter: RateLimitRequestHandler = rateLimit({
  store: createRateLimitStore("rl:auth:"),
  passOnStoreError: process.env.NODE_ENV !== "production", // In production fail-closed to protect auth endpoints (SEC-30)
  windowMs: 60 * 1000, // 1 minute
  max: 10, // 10 requests per minute
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Quá nhiều yêu cầu xác thực. Vui lòng thử lại sau 1 phút.",
    code: ERROR_CODE.RATE_LIMIT_EXCEEDED,
  },
});

