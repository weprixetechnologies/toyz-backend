const eventBus = require('../bus');
const { purgePattern } = require('../../cache/cacheAside');
const { PREFIXES } = require('../../cache/keys');

function registerCacheInvalidationListeners() {
  eventBus.on('product.changed', async (data) => {
    console.log("[CacheInvalidation] Handling 'product.changed'");
    if (!data?.skipPurge) {
      await purgePattern(PREFIXES.products);
    }
    await purgePattern('homepage:sections:*');
  });

  eventBus.on('category.changed', async (data) => {
    console.log("[CacheInvalidation] Handling 'category.changed'");
    await purgePattern(PREFIXES.categories);
    await purgePattern('homepage:sections:*');
  });

  eventBus.on('offer.changed', async (data) => {
    console.log("[CacheInvalidation] Handling 'offer.changed'");
    await purgePattern(PREFIXES.offers);
  });

  eventBus.on('settings.changed', async (data) => {
    console.log("[CacheInvalidation] Handling 'settings.changed'");
    await purgePattern(PREFIXES.settings);
  });

  eventBus.on('banner.changed', async () => {
    console.log("[CacheInvalidation] Handling 'banner.changed'");
    await purgePattern('banners:*');
  });

  eventBus.on('homepage.changed', async () => {
    console.log("[CacheInvalidation] Handling 'homepage.changed'");
    await purgePattern('homepage:sections:*');
  });
}

module.exports = registerCacheInvalidationListeners;
