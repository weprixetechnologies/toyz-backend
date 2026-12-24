const redisClient = require('../config/redis');

async function getOrSet(key, ttl, fetchFn) {
  try {
    if (redisClient && redisClient.status === 'ready') {
      const cached = await redisClient.get(key);
      if (cached) {
        return JSON.parse(cached);
      }
    }

    const data = await fetchFn();

    if (data !== undefined && data !== null && redisClient && redisClient.status === 'ready') {
      await redisClient.set(key, JSON.stringify(data), 'EX', ttl);
    }

    return data;
  } catch (err) {
    console.warn(`[CacheAside Warning for key '${key}']:`, err.message);
    return fetchFn();
  }
}

async function purgePattern(pattern) {
  try {
    if (redisClient && redisClient.status === 'ready') {
      let cursor = '0';
      let deletedCount = 0;
      do {
        const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = nextCursor;
        if (keys && keys.length > 0) {
          await redisClient.del(...keys);
          deletedCount += keys.length;
        }
      } while (cursor !== '0');
      if (deletedCount > 0) {
        console.log(`[CacheAside Purged] Pattern '${pattern}': deleted ${deletedCount} key(s)`);
      }
    }
  } catch (err) {
    console.warn(`[CacheAside Purge Error for pattern '${pattern}']:`, err.message);
  }
}

module.exports = {
  getOrSet,
  purgePattern
};
