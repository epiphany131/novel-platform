'use strict';

/**
 * 进程内滑动窗口限流。
 *
 * 单实例部署足够；若日后横向扩容，把 store 换成 Redis 即可，
 * 接口保持 consume(key) -> { allowed, remaining, retryAfter }。
 *
 * 为避免恶意请求撑爆内存，桶数量设上限，超限时按 LRU 淘汰最旧的键。
 */

const DEFAULT_MAX_KEYS = 20000;

class RateLimiter {
  /**
   * @param {{ windowMs: number, max: number, maxKeys?: number, now?: () => number }} options
   */
  constructor({ windowMs, max, maxKeys = DEFAULT_MAX_KEYS, now = Date.now } = {}) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError('windowMs must be positive');
    if (!Number.isSafeInteger(max) || max <= 0) throw new RangeError('max must be a positive integer');
    this.windowMs = windowMs;
    this.max = max;
    this.maxKeys = maxKeys;
    this.now = now;
    this.buckets = new Map();
  }

  prune(timestamp) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= timestamp) this.buckets.delete(key);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  /**
   * 消耗一次配额。
   * @returns {{ allowed: boolean, remaining: number, retryAfter: number, limit: number }}
   */
  consume(key, cost = 1) {
    const timestamp = this.now();
    if (this.buckets.size > this.maxKeys / 2) this.prune(timestamp);

    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= timestamp) {
      bucket = { count: 0, resetAt: timestamp + this.windowMs };
      this.buckets.set(key, bucket);
    } else {
      // 重新插入以维持 Map 的插入顺序近似 LRU。
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }

    if (bucket.count + cost > this.max) {
      return {
        allowed: false,
        remaining: Math.max(0, this.max - bucket.count),
        retryAfter: Math.max(1, Math.ceil((bucket.resetAt - timestamp) / 1000)),
        limit: this.max
      };
    }

    bucket.count += cost;
    return {
      allowed: true,
      remaining: this.max - bucket.count,
      retryAfter: 0,
      limit: this.max
    };
  }

  /** 成功后清除计数，用于「登录成功则重置失败次数」这类场景。 */
  reset(key) {
    this.buckets.delete(key);
  }

  get size() {
    return this.buckets.size;
  }
}

/** 取客户端标识：信任代理时用 req.ip，否则用 socket 地址。 */
function clientKey(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(ip);
}

/**
 * 生成 Express 限流中间件。
 * @param {{ windowMs: number, max: number, message?: string, keyFn?: (req) => string, skip?: (req) => boolean }} options
 */
function rateLimit({ windowMs, max, message = '请求过于频繁，请稍后再试', keyFn = clientKey, skip, now } = {}) {
  const limiter = new RateLimiter({ windowMs, max, now });
  const middleware = (req, res, next) => {
    if (typeof skip === 'function' && skip(req)) return next();
    const result = limiter.consume(keyFn(req));
    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfter));
      return res.status(429).json({ error: message, retryAfter: result.retryAfter });
    }
    return next();
  };
  middleware.limiter = limiter;
  return middleware;
}

module.exports = { RateLimiter, rateLimit, clientKey };
