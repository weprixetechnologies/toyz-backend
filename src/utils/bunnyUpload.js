const bunnyConfig = require('../config/bunnycdn');
const { isCompressibleImage, normalizeAvifKey, optimizeImage } = require('./imageOptimizer');

class StorageService {
  /**
   * Generates a local proxy upload URL and final CDN file URL for client uploads.
   * If the file is a compressible image (banner, product image, etc.), normalizes
   * the key and content-type to .avif so that the resulting URL is already AVIF.
   * @param {string} key - File path/name in the storage zone
   * @param {string} contentType - MIME type of the file
   * @returns {{ uploadUrl: string, fileUrl: string, key: string, contentType: string }}
   */
  static getPresignedUploadUrl(key, contentType) {
    let targetKey = key;
    let targetContentType = contentType;

    if (isCompressibleImage(key, contentType)) {
      targetKey = normalizeAvifKey(key);
      targetContentType = 'image/avif';
    }

    const uploadUrl = `/api/v1/storage/upload?key=${encodeURIComponent(targetKey)}&contentType=${encodeURIComponent(targetContentType)}`;
    const fileUrl = `${bunnyConfig.pullZoneUrl}/${targetKey}`;

    return {
      uploadUrl,
      fileUrl,
      key: targetKey,
      contentType: targetContentType
    };
  }

  /**
   * Uploads binary buffer to Bunny.net Storage.
   * Automatically compresses images to AVIF if applicable.
   * @param {string} key - Destination path in Bunny storage
   * @param {Buffer} buffer - File content buffer
   * @param {string} contentType - File MIME type
   * @param {boolean} isOptimized - Whether the buffer was already optimized
   * @returns {Promise<string>} Final public pull zone URL
   */
  static async uploadToBunny(key, buffer, contentType, isOptimized = false) {
    let finalKey = key;
    let finalBuffer = buffer;
    let finalContentType = contentType;

    // Optimize images to AVIF if applicable and not already optimized
    if (!isOptimized && isCompressibleImage(key, contentType)) {
      const opt = await optimizeImage(key, buffer, contentType);
      finalKey = opt.key;
      finalBuffer = opt.buffer;
      finalContentType = opt.contentType;
    }

    const url = `https://${bunnyConfig.storageRegion}/${bunnyConfig.storageZone}/${finalKey}`;

    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        'AccessKey': bunnyConfig.apiKey,
        'Content-Type': finalContentType || 'application/octet-stream'
      },
      body: finalBuffer
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Bunny.net upload failed: Status ${response.status} ${errText || response.statusText}`);
    }

    return `${bunnyConfig.pullZoneUrl}/${finalKey}`;
  }
}

module.exports = StorageService;
