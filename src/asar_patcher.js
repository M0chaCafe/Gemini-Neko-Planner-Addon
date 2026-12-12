/**
 * Lossless ASAR reader, patcher, and SHA-256 integrity validator.
 * Adapted from yunjuanyunshu114-byte/antigravity-observer (MIT License, Copyright (c) 2026 yunjuanyunshu114-byte).
 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');

const BLOCK_SIZE = 4 * 1024 * 1024;

function computeIntegrity(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  } else {
    for (let i = 0; i < buf.length; i += BLOCK_SIZE) {
      blocks.push(crypto.createHash('sha256').update(buf.subarray(i, i + BLOCK_SIZE)).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: BLOCK_SIZE,
    blocks
  };
}

function readAsarLayout(archivePath) {
  const data = fs.readFileSync(archivePath);
  if (data.length < 16 || data.readUInt32LE(0) !== 4) throw new Error('Invalid ASAR header');
  const headerSize = data.readUInt32LE(4);
  const jsonSize = data.readUInt32LE(12);
  if (headerSize < 8 || jsonSize > headerSize - 8 || 8 + headerSize > data.length) {
    throw new Error('Truncated ASAR header');
  }
  const header = JSON.parse(data.subarray(16, 16 + jsonSize).toString('utf8'));
  const files = new Map();

  function visit(node, prefix, inheritedUnpacked) {
    if (!node.files || typeof node.files !== 'object') throw new Error('Invalid ASAR directory');
    for (const [name, entry] of Object.entries(node.files)) {
      if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
        throw new Error('Unsafe ASAR path');
      }
      const relative = prefix ? `${prefix}/${name}` : name;
      const unpacked = Boolean(inheritedUnpacked || entry.unpacked);
      if (entry.files) {
        visit(entry, relative, unpacked);
      } else if (entry.link !== undefined) {
        files.set(relative, { link: entry.link, unpacked });
      } else {
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
          throw new Error(`Invalid ASAR file size: ${relative}`);
        }
        let body;
        if (!unpacked) {
          const offset = Number(entry.offset);
          if (
            !/^\d+$/.test(String(entry.offset)) ||
            !Number.isSafeInteger(offset) ||
            offset + entry.size > data.length - 8 - headerSize
          ) {
            throw new Error(`Invalid ASAR file offset: ${relative}`);
          }
          body = data.subarray(8 + headerSize + offset, 8 + headerSize + offset + entry.size);
        }
        files.set(relative, { size: entry.size, unpacked, body });
      }
    }
  }

  visit(header, '', false);
  return { files };
}

function patchAsarArchive(sourceAsarPath, destAsarPath, modifierMap) {
  const data = fs.readFileSync(sourceAsarPath);
  if (data.length < 16 || data.readUInt32LE(0) !== 4) {
    throw new Error('Invalid ASAR header');
  }
  const headerSize = data.readUInt32LE(4);
  const jsonSize = data.readUInt32LE(12);
  if (headerSize < 8 || jsonSize > headerSize - 8 || 8 + headerSize > data.length) {
    throw new Error('Truncated ASAR header');
  }
  const payloadStart = 8 + headerSize;
  const header = JSON.parse(data.subarray(16, 16 + jsonSize).toString('utf8'));

  const bodyChunks = [];
  let currentOffset = 0;
  const modifiedFiles = new Map();

  function processNode(node, prefix, inheritedUnpacked) {
    if (!node.files || typeof node.files !== 'object') {
      throw new Error('Invalid ASAR directory');
    }
    for (const [name, entry] of Object.entries(node.files)) {
      if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
        throw new Error('Unsafe ASAR path');
      }
      const relPath = prefix ? `${prefix}/${name}` : name;
      const unpacked = Boolean(inheritedUnpacked || entry.unpacked);
      if (entry.files) {
        processNode(entry, relPath, unpacked);
      } else if (entry.link !== undefined) {
        continue;
      } else if (unpacked) {
        continue;
      } else {
        const origOffset = Number(entry.offset);
        const origSize = entry.size;
        let fileBuf = data.subarray(payloadStart + origOffset, payloadStart + origOffset + origSize);

        if (modifierMap && typeof modifierMap[relPath] === 'function') {
          const origText = fileBuf.toString('utf8');
          const nextText = modifierMap[relPath](origText, relPath);
          if (typeof nextText !== 'string') {
            throw new Error(`Modifier for ${relPath} did not return string`);
          }
          fileBuf = Buffer.from(nextText, 'utf8');
          modifiedFiles.set(relPath, fileBuf);
        }

        entry.offset = String(currentOffset);
        entry.size = fileBuf.length;
        if (entry.integrity || modifiedFiles.has(relPath)) {
          entry.integrity = computeIntegrity(fileBuf);
        }
        bodyChunks.push(fileBuf);
        currentOffset += fileBuf.length;
      }
    }
  }

  processNode(header, '', false);

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const padLen = (4 - (jsonBuf.length % 4)) % 4;
  const paddedJsonBuf = padLen > 0 ? Buffer.concat([jsonBuf, Buffer.alloc(padLen)]) : jsonBuf;

  const newHeaderSize = paddedJsonBuf.length + 8;
  const headerPickle = Buffer.alloc(16);
  headerPickle.writeUInt32LE(4, 0);
  headerPickle.writeUInt32LE(newHeaderSize, 4);
  headerPickle.writeUInt32LE(newHeaderSize - 4, 8);
  headerPickle.writeUInt32LE(jsonBuf.length, 12);

  const outBuf = Buffer.concat([headerPickle, paddedJsonBuf, ...bodyChunks]);
  fs.writeFileSync(destAsarPath, outBuf);

  return {
    modified: Array.from(modifiedFiles.keys()),
    size: outBuf.length
  };
}

function validateAsarCandidate(sourceAsarPath, candidateAsarPath, allowedChanges) {
  const allowed = new Set(allowedChanges || []);
  const src = readAsarLayout(sourceAsarPath);
  const dst = readAsarLayout(candidateAsarPath);

  if (src.files.size !== dst.files.size) {
    throw new Error(`ASAR entry count mismatch: ${src.files.size} vs ${dst.files.size}`);
  }
  for (const [relPath, srcEntry] of src.files.entries()) {
    const dstEntry = dst.files.get(relPath);
    if (!dstEntry) throw new Error(`Missing ASAR entry: ${relPath}`);
    if (allowed.has(relPath)) continue;
    if (srcEntry.link !== dstEntry.link || srcEntry.unpacked !== dstEntry.unpacked) {
      throw new Error(`Unexpected metadata change in ${relPath}`);
    }
    if (!srcEntry.unpacked && srcEntry.body && dstEntry.body) {
      if (srcEntry.body.length !== dstEntry.body.length || !srcEntry.body.equals(dstEntry.body)) {
        throw new Error(`Unexpected content change in ${relPath}`);
      }
    }
  }
  return true;
}

module.exports = {
  computeIntegrity,
  readAsarLayout,
  patchAsarArchive,
  validateAsarCandidate
};
