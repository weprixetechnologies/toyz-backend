const StorageService = require('../../utils/bunnyUpload');
const { isCompressibleImage, optimizeImage } = require('../../utils/imageOptimizer');

// GET or POST to generate presigned URL (supported for POST since frontend does adminApi.post)
exports.generateUploadUrl = (req, res) => {
  const { key, contentType } = req.query;
  if (!key) return res.status(400).json({ success: false, message: 'Key is required' });

  try {
    const urls = StorageService.getPresignedUploadUrl(key, contentType);
    res.json({ success: true, data: urls });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT to actually proxy the upload to Bunny
exports.handleUpload = async (req, res) => {
  const { key, contentType } = req.query;
  if (!key) return res.status(400).json({ success: false, message: 'Key is required' });

  try {
    // Collect the stream into a buffer
    const chunks = [];
    for await (let chunk of req) {
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);

    let finalBuffer = buffer;
    let finalKey = key;
    let finalContentType = contentType;
    let meta = { compressed: false };

    if (isCompressibleImage(key, contentType)) {
      const opt = await optimizeImage(key, buffer, contentType);
      finalBuffer = opt.buffer;
      finalKey = opt.key;
      finalContentType = opt.contentType;
      meta = {
        compressed: opt.compressed,
        originalSize: opt.originalSize,
        compressedSize: opt.compressedSize,
        savingsPercent: opt.savingsPercent
      };
    }

    const fileUrl = await StorageService.uploadToBunny(finalKey, finalBuffer, finalContentType, true);
    res.json({
      success: true,
      data: {
        fileUrl,
        key: finalKey,
        ...meta
      }
    });
  } catch (err) {
    console.error('Storage Proxy Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};
