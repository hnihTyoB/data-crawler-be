import Redis from "ioredis";
import { envConfig } from "../../config/env.config";
import {
  createRedisRetryStrategy,
  getRedisClientOptions,
} from "./redis-connection";

let publisherClient: Redis | null = null;
let subscriberClient: Redis | null = null;
let publisherConnectedOnce = false;
let subscriberConnectedOnce = false;

export function getRedisPublisher(): Redis | null {
  if (!envConfig.redis.enabled) return null;

  if (publisherClient && (publisherClient as any).status === "end") {
    publisherClient = null;
    publisherConnectedOnce = false;
  }

  if (!publisherClient) {
    try {
      const conn = getRedisClientOptions({
        retryStrategy: createRedisRetryStrategy(() => publisherConnectedOnce),
      });
      publisherClient = conn.url
        ? new Redis(conn.url, conn.options)
        : new Redis(conn.options);

      publisherClient.on("ready", () => {
        publisherConnectedOnce = true;
      });

      publisherClient.on("error", () => {
        // Suppress unhandled redis error crashes
      });
    } catch {
      publisherClient = null;
      publisherConnectedOnce = false;
    }
  }

  return publisherClient;
}

export function getRedisSubscriber(): Redis | null {
  if (!envConfig.redis.enabled) return null;

  if (subscriberClient && (subscriberClient as any).status === "end") {
    subscriberClient = null;
    subscriberConnectedOnce = false;
  }

  if (!subscriberClient) {
    try {
      const conn = getRedisClientOptions({
        retryStrategy: createRedisRetryStrategy(() => subscriberConnectedOnce),
      });
      subscriberClient = conn.url
        ? new Redis(conn.url, conn.options)
        : new Redis(conn.options);

      subscriberClient.on("ready", () => {
        subscriberConnectedOnce = true;
      });

      subscriberClient.on("error", () => {
        // Suppress unhandled redis error crashes
      });
    } catch {
      subscriberClient = null;
      subscriberConnectedOnce = false;
    }
  }

  return subscriberClient;
}
