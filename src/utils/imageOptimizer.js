const sharp = require('sharp');
const path = require('path');

const COMPRESSIBLE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'tiff', 'tif', 'heic', 'heif'
]);

const COMPRESSIBLE_MIME_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/avif',
  'image/bmp', 'image/tiff', 'image/heic', 'image/heif'
]);

const IGNORED_EXTENSIONS = new Set([
  'svg', 'gif', 'pdf', 'mp4', 'webm', 'mov', 'json', 'csv', 'txt'
]);

/**
 * Checks if a file represents a raster image that should be compressed to AVIF.
 * SVGs, GIFs, videos, and documents are preserved as-is.
 */
function isCompressibleImage(key = '', contentType = '') {
  const ext = (path.extname(key || '').replace('.', '') || '').toLowerCase();
  const mime = (contentType || '').toLowerCase().split(';')[0].trim();

  if (IGNORED_EXTENSIONS.has(ext)) return false;
  if (mime.includes('svg') || mime.includes('gif')) return false;

  if (COMPRESSIBLE_EXTENSIONS.has(ext)) return true;
  if (COMPRESSIBLE_MIME_TYPES.has(mime)) return true;
  if (mime.startsWith('image/')) return true;

  return false;
}

/**
 * Normalizes file path/key to have an .avif extension if it is a compressible image.
 */
function normalizeAvifKey(key = '') {
  if (!key) return key;
  const parsed = path.posix.parse(key);
  const ext = parsed.ext.toLowerCase();
  if (IGNORED_EXTENSIONS.has(ext.replace('.', ''))) {
    return key;
  }
  const dir = parsed.dir ? `${parsed.dir}/` : '';
  return `${dir}${parsed.name}.avif`;
}

/**
 * Compresses an image buffer to AVIF with visually lossless quality (Q85) and 4:4:4 chroma subsampling.
 * Preserves full sharp detail for banner typography and product images while drastically reducing size.
 */
async function compressToAvif(buffer, options = {}) {
  const {
    quality = 75,              // Visually sharp sweet spot with much smaller payloads
    effort = 4,               // Balanced fast encoding
    chromaSubsampling = '4:2:0', // Standard web subsampling — significantly faster decode & smaller files
    maxWidth = 1600,           // Practical web max width (without enlargement)
    maxHeight = 1600
  } = options;

  let pipeline = sharp(buffer)
    .rotate() // Respect EXIF orientation
    .resize({
      width: maxWidth,
      height: maxHeight,
      fit: 'inside',
      withoutEnlargement: true
    })
    .avif({
      quality,
      effort,
      chromaSubsampling
    });

  const outputBuffer = await pipeline.toBuffer();
  return outputBuffer;
}

/**
 * Optimizes an incoming image buffer to AVIF if applicable.
 * Fallback to original buffer on any format error or non-compressible file.
 */
async function optimizeImage(key, buffer, contentType, options = {}) {
  if (!isCompressibleImage(key, contentType)) {
    return {
      key,
      buffer,
      contentType: contentType || 'application/octet-stream',
      compressed: false
    };
  }

  try {
    const avifBuffer = await compressToAvif(buffer, options);
    const avifKey = normalizeAvifKey(key);
    const originalSize = buffer.length;
    const compressedSize = avifBuffer.length;
    const savingsPercent = Math.round(((originalSize - compressedSize) / originalSize) * 100);

    console.log(
      `[ImageOptimizer] Compressed "${key}" -> "${avifKey}": ` +
      `${(originalSize / 1024).toFixed(1)}KB -> ${(compressedSize / 1024).toFixed(1)}KB ` +
      `(${savingsPercent >= 0 ? `-${savingsPercent}%` : `+${Math.abs(savingsPercent)}%`})`
    );

    return {
      key: avifKey,
      buffer: avifBuffer,
      contentType: 'image/avif',
      compressed: true,
      originalSize,
      compressedSize,
      savingsPercent
    };
  } catch (err) {
    console.warn(`[ImageOptimizer] Failed to compress "${key}" to AVIF: ${err.message}. Retaining original.`);
    return {
      key,
      buffer,
      contentType: contentType || 'application/octet-stream',
      compressed: false,
      error: err.message
    };
  }
}

module.exports = {
  isCompressibleImage,
  normalizeAvifKey,
  compressToAvif,
  optimizeImage
};
