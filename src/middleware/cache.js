'use strict';
const cache = require('../utils/cache');
const { ok } = require('../utils/response');

/**
 * Router-level middleware: after a successful (status < 400) non-GET request
 * in this router, bump the tenant's cache groups BEFORE the response is sent.
 *
 * Route handlers reply only after `withTenant()` has COMMITTED, so this runs
 * strictly after a successful commit; a failed / rolled-back write replies
 * with 4xx/5xx and invalidates nothing. Doing it before the response leaves
 * (instead of on 'finish') means a client that reads right after its own
 * write can never get the pre-write cached value. Bounded by the Redis
 * command timeout + circuit breaker, so it never blocks the write for long.
 */
function invalidateOnWrite(groups) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const json = res.json.bind(res);
    res.json = (body) => {
      const tenant = req.user && req.user.tenant_schema;
      if (res.statusCode < 400 && tenant) {
        cache.invalidate(tenant, groups).finally(() => json(body));
        return res;
      }
      return json(body);
    };
    next();
  };
}

/**
 * Cache-aside JSON read for a route handler that already passed
 * authentication / tenant / role middleware. Sends `{ success, data }`
 * exactly like ok(), plus an `X-Cache: HIT|MISS|BYPASS` header.
 */
async function cachedValue(req, res, spec, compute) {
  const { value, status } = await cache.getOrSet({ tenant: req.user.tenant_schema, ...spec }, compute);
  res.set('X-Cache', status.toUpperCase());
  return value;
}

async function respondCached(req, res, spec, compute) {
  return ok(res, await cachedValue(req, res, spec, compute));
}

module.exports = { invalidateOnWrite, cachedValue, respondCached };
