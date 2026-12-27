/**
 * Adaptador compatível com o Firebase Storage REST usado pelo C.R.I.S.
 *
 * Os endpoints permanecem locais para que o frontend legado continue
 * funcionando, mas os objetos são persistidos no bucket real do Firebase.
 * O nome do bucket enviado pelo cliente pode ser legado; o backend sempre usa
 * FIREBASE_STORAGE_BUCKET como destino real.
 */
import crypto from 'node:crypto';
import { getStorageBucket } from './firebase-admin.mjs';
import { currentUid } from './api.mjs';
import { readBody, sendJson, sendBuffer } from './http-util.mjs';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const DOWNLOAD_TOKEN_KEY = 'firebaseStorageDownloadTokens';

function safeRel(value) {
  const clean = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/').filter(part => part && part !== '.' && part !== '..');
  return parts.join('/');
}

function responseMetadata(requestedBucket, objectPath, metadata) {
  const customMetadata = metadata.metadata || {};
  return {
    name: objectPath,
    bucket: requestedBucket,
    generation: metadata.generation,
    metageneration: metadata.metageneration,
    contentType: metadata.contentType || 'application/octet-stream',
    timeCreated: metadata.timeCreated,
    updated: metadata.updated || metadata.timeCreated,
    storageClass: metadata.storageClass || 'STANDARD',
    size: String(metadata.size || 0),
    md5Hash: metadata.md5Hash || '',
    downloadTokens: customMetadata[DOWNLOAD_TOKEN_KEY] || '',
    fullPath: objectPath,
  };
}

function parseMultipart(buffer, boundary) {
  const delimiter = Buffer.from('--' + boundary);
  const parts = [];
  let start = buffer.indexOf(delimiter);
  while (start >= 0) {
    const from = start + delimiter.length;
    const next = buffer.indexOf(delimiter, from);
    if (next < 0) break;
    parts.push(buffer.slice(from, next));
    start = next;
  }

  return parts.map(part => {
    let current = part;
    if (current.slice(0, 2).toString() === '\r\n') current = current.slice(2);
    if (current.slice(-2).toString() === '\r\n') current = current.slice(0, -2);
    const separator = current.indexOf('\r\n\r\n');
    if (separator < 0) return { headers: {}, body: current };

    const headers = {};
    for (const line of current.slice(0, separator).toString('utf8').split('\r\n')) {
      const index = line.indexOf(':');
      if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
    }
    return { headers, body: current.slice(separator + 4) };
  });
}

function notFound(res) {
  return sendJson(res, 404, { error: { code: 404, message: 'Not Found' } });
}

function isNotFound(error) {
  return error && (error.code === 404 || error.code === '404');
}

export async function handleStorage(req, res, url) {
  const match = /^\/v0\/b\/([^/]+)\/o(?:\/(.+))?$/.exec(url.pathname);
  if (!match) return false;

  const requestedBucket = decodeURIComponent(match[1]);
  const objectPath = match[2] ? decodeURIComponent(match[2]) : '';
  const method = req.method.toUpperCase();

  if (objectPath && !safeRel(objectPath)) {
    return sendJson(res, 400, { error: { code: 400, message: 'caminho inválido' } });
  }
  if ((method === 'POST' || method === 'DELETE') && !currentUid(req)) {
    return sendJson(res, 401, { error: { code: 401, message: 'unauthorized' } });
  }

  let bucket;
  try {
    bucket = getStorageBucket();
  } catch (error) {
    console.error('[firebase-storage] configuração inválida:', error.message);
    return sendJson(res, 503, { error: { code: 503, message: 'Firebase Storage não configurado' } });
  }

  if (method === 'POST' && objectPath === '') {
    const uploadPath = safeRel(url.searchParams.get('name') || '');
    if (!uploadPath) return sendJson(res, 400, { error: { code: 400, message: 'nome obrigatório' } });

    const buffer = await readBody(req, MAX_UPLOAD_BYTES);
    const requestContentType = req.headers['content-type'] || '';
    let data = buffer;
    let uploadMetadata = {};

    if (requestContentType.startsWith('multipart/')) {
      const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(requestContentType);
      const boundary = boundaryMatch && (boundaryMatch[1] || boundaryMatch[2]);
      if (boundary) {
        const parts = parseMultipart(buffer, boundary);
        const jsonPart = parts.find(part => (part.headers['content-type'] || '').includes('application/json'));
        const mediaPart = parts.find(part => part !== jsonPart);
        if (jsonPart) {
          try { uploadMetadata = JSON.parse(jsonPart.body.toString('utf8')); } catch { uploadMetadata = {}; }
        }
        if (mediaPart) data = mediaPart.body;
      }
    }

    const contentType = uploadMetadata.contentType ||
      (requestContentType.startsWith('image/') ? requestContentType.split(';')[0] : '');
    if (!contentType.startsWith('image/')) {
      return sendJson(res, 415, { error: { code: 415, message: 'somente imagens são aceitas' } });
    }
    if (!data.length || data.length > MAX_UPLOAD_BYTES) {
      return sendJson(res, 413, { error: { code: 413, message: 'arquivo excede o limite permitido' } });
    }

    const token = crypto.randomUUID();
    const file = bucket.file(uploadPath);
    await file.save(data, {
      resumable: false,
      metadata: {
        contentType,
        metadata: {
          [DOWNLOAD_TOKEN_KEY]: token,
          ...(uploadMetadata.customMetadata || {}),
        },
      },
    });
    const [metadata] = await file.getMetadata();
    return sendJson(res, 200, responseMetadata(requestedBucket, uploadPath, metadata));
  }

  const target = safeRel(objectPath);
  const file = bucket.file(target);

  if (method === 'GET' && url.searchParams.get('alt') === 'media') {
    try {
      const [[data], [metadata]] = await Promise.all([file.download(), file.getMetadata()]);
      return sendBuffer(res, 200, data, metadata.contentType || 'application/octet-stream', {
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
    } catch (error) {
      if (isNotFound(error)) return notFound(res);
      throw error;
    }
  }

  if (method === 'GET') {
    try {
      const [metadata] = await file.getMetadata();
      return sendJson(res, 200, responseMetadata(requestedBucket, target, metadata));
    } catch (error) {
      if (isNotFound(error)) return notFound(res);
      throw error;
    }
  }

  if (method === 'DELETE') {
    try {
      await file.delete();
    } catch (error) {
      if (isNotFound(error)) return notFound(res);
      throw error;
    }
    return sendJson(res, 200, {});
  }

  return false;
}
