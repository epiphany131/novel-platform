'use strict';

/**
 * 封面上传。
 *
 * 安全要点：
 * - 用 busboy 流式解析，边读边计字节，超限立刻中断，不会先落盘再检查。
 * - 只接受 PNG / JPEG / WebP / GIF，且靠**文件头魔术字**判断，不信任 filename 与 Content-Type。
 * - 落盘文件名由服务端生成（UUID + 由魔术字推出的扩展名），杜绝路径穿越与双扩展名。
 * - 解析出的宽高做上限检查，避免「像素炸弹」（小文件解压成巨大位图）。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Busboy = require('busboy');

const MAX_DIMENSION = 4000;
const MIN_DIMENSION = 40;

const SIGNATURES = [
  { ext: 'png', mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { ext: 'jpg', mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { ext: 'gif', mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] }
];

function detectFormat(buffer) {
  for (const signature of SIGNATURES) {
    if (buffer.length < signature.bytes.length) continue;
    if (signature.bytes.every((byte, index) => buffer[index] === byte)) {
      return { ext: signature.ext, mime: signature.mime };
    }
  }
  // WebP: "RIFF" .... "WEBP"
  if (buffer.length >= 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

/** 读取 PNG 尺寸（IHDR 固定在偏移 16）。 */
function pngSize(buffer) {
  if (buffer.length < 24) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** 遍历 JPEG 段找 SOFn。 */
function jpegSize(buffer) {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function gifSize(buffer) {
  if (buffer.length < 10) return null;
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
}

/** WebP 有 VP8 / VP8L / VP8X 三种块，尺寸位置各不相同。 */
function webpSize(buffer) {
  if (buffer.length < 30) return null;
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
    const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
    return { width, height };
  }
  return null;
}

function imageSize(buffer, ext) {
  switch (ext) {
    case 'png': return pngSize(buffer);
    case 'jpg': return jpegSize(buffer);
    case 'gif': return gifSize(buffer);
    case 'webp': return webpSize(buffer);
    default: return null;
  }
}

class UploadError extends Error {
  constructor(message, { status = 400, code = 'UPLOAD_FAILED' } = {}) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.code = code;
  }
}

/**
 * 解析单文件封面上传，返回内存中的 Buffer（封面本就不大，无需临时文件）。
 * @returns {Promise<{ buffer: Buffer, ext: string, mime: string, width: number, height: number, size: number, fields: object }>}
 */
function parseCoverUpload(req, { maxFileSize, field = 'cover' } = {}) {
  return new Promise((resolve, reject) => {
    const limit = Number.isSafeInteger(maxFileSize) && maxFileSize > 0 ? maxFileSize : 2 * 1024 * 1024;
    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: { files: 1, fields: 12, fieldSize: 4096, fileSize: limit }
      });
    } catch {
      reject(new UploadError('请求不是合法的表单上传', { code: 'INVALID_FORM' }));
      return;
    }

    const fields = Object.create(null);
    const chunks = [];
    let received = 0;
    let settled = false;
    let sawFile = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      req.unpipe(busboy);
      req.resume();
      reject(error);
    };

    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    busboy.on('field', (name, value) => {
      if (typeof name === 'string' && name.length <= 64) fields[name] = value;
    });

    busboy.on('file', (name, stream, info) => {
      if (name !== field) {
        stream.resume();
        return;
      }
      sawFile = true;
      stream.on('data', (chunk) => {
        received += chunk.length;
        chunks.push(chunk);
      });
      stream.on('limit', () => {
        fail(new UploadError(`封面文件不能超过 ${Math.floor(limit / 1024)} KB`, {
          status: 413, code: 'FILE_TOO_LARGE'
        }));
      });
      stream.on('error', () => fail(new UploadError('读取上传文件失败', { code: 'STREAM_ERROR' })));
      stream.on('end', () => {
        if (settled) return;
        const buffer = Buffer.concat(chunks, received);
        if (buffer.length === 0) {
          fail(new UploadError('上传的文件为空', { code: 'EMPTY_FILE' }));
          return;
        }
        const format = detectFormat(buffer);
        if (!format) {
          fail(new UploadError('封面仅支持 PNG、JPEG、WebP、GIF 格式', { code: 'UNSUPPORTED_FORMAT' }));
          return;
        }
        const size = imageSize(buffer, format.ext);
        if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height)) {
          fail(new UploadError('无法解析图片尺寸，文件可能已损坏', { code: 'BROKEN_IMAGE' }));
          return;
        }
        if (size.width < MIN_DIMENSION || size.height < MIN_DIMENSION) {
          fail(new UploadError(`封面尺寸至少需要 ${MIN_DIMENSION}×${MIN_DIMENSION} 像素`, { code: 'IMAGE_TOO_SMALL' }));
          return;
        }
        if (size.width > MAX_DIMENSION || size.height > MAX_DIMENSION) {
          fail(new UploadError(`封面尺寸不能超过 ${MAX_DIMENSION}×${MAX_DIMENSION} 像素`, { code: 'IMAGE_TOO_LARGE' }));
          return;
        }
        done({
          buffer,
          ext: format.ext,
          mime: format.mime,
          width: size.width,
          height: size.height,
          size: buffer.length,
          declaredName: typeof info?.filename === 'string' ? info.filename : '',
          fields
        });
      });
    });

    busboy.on('filesLimit', () => fail(new UploadError('一次只能上传一个封面文件', { code: 'TOO_MANY_FILES' })));
    busboy.on('error', () => fail(new UploadError('解析上传数据失败', { code: 'PARSE_ERROR' })));
    busboy.on('close', () => {
      if (!sawFile) fail(new UploadError('请选择要上传的封面图片', { code: 'NO_FILE' }));
    });

    req.on('aborted', () => fail(new UploadError('上传被中断', { code: 'ABORTED' })));
    req.pipe(busboy);
  });
}

/** 把封面写入磁盘，返回可直接对外访问的相对路径。 */
async function saveCover(upload, coversDir) {
  await fsp.mkdir(coversDir, { recursive: true });
  const filename = `${randomUUID()}.${upload.ext}`;
  const target = path.join(coversDir, filename);
  // 'wx' 保证不会覆盖已有文件。
  await fsp.writeFile(target, upload.buffer, { flag: 'wx', mode: 0o644 });
  return { filename, path: target, url: `/covers/${filename}` };
}

/** 删除封面，忽略不存在的情况；拒绝任何越出 coversDir 的路径。 */
async function deleteCover(filename, coversDir) {
  if (typeof filename !== 'string' || !/^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/i.test(filename)) return false;
  const target = path.join(coversDir, filename);
  const resolvedDir = path.resolve(coversDir);
  if (path.resolve(target) !== path.join(resolvedDir, filename)) return false;
  try {
    await fsp.unlink(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

module.exports = {
  parseCoverUpload,
  saveCover,
  deleteCover,
  detectFormat,
  imageSize,
  UploadError,
  MAX_DIMENSION,
  MIN_DIMENSION
};
