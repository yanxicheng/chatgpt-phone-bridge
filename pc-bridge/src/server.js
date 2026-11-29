import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createPhoneClient, maxBodyBytes, maxUploadBytes } from './client.js';
import { createQueue } from './queue.js';

const localAuthority = /^(?:127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/;
const extensionOrigin = /^chrome-extension:\/\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const jsonType = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

function isLocalAuthority(value) {
  const match = localAuthority.exec(value);
  return Boolean(match && Number(match[1] ?? 80) <= 65535);
}

function isAllowedOrigin(origin) {
  return origin.startsWith('http://') && isLocalAuthority(origin.slice(7)) || extensionOrigin.test(origin);
}

function writeJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function writeError(response, status, message) {
  writeJson(response, status, { ok: false, code: 'INVALID_REQUEST', message });
}

function readJson(request, response, allowEmpty) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    const rejectBody = message => {
      if (rejected) return;
      rejected = true;
      chunks.length = 0;
      response.setHeader('Connection', 'close');
      reject(new TypeError(message));
    };
    if (Number(request.headers['content-length']) > maxBodyBytes) {
      rejectBody('JSON body exceeds 25 MiB.');
      return;
    }
    const contentType = request.headers['content-type'];
    if (contentType !== undefined && !jsonType.test(contentType)) {
      rejectBody('Content-Type must be application/json with UTF-8 encoding.');
      return;
    }
    request.on('error', reject);
    request.on('data', chunk => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBodyBytes) {
        rejectBody('JSON body exceeds 25 MiB.');
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (rejected) return;
      if (size === 0 && allowEmpty) {
        resolve(undefined);
        return;
      }
      if (!contentType) {
        rejectBody('Content-Type must be application/json with UTF-8 encoding.');
        return;
      }
      try {
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError();
        resolve(body);
      } catch {
        rejectBody('Expected a valid UTF-8 JSON object.');
      }
    });
  });
}

function sendPayload(body, settings) {
  const {
    text,
    images = [],
    stagedFiles = [],
    requestId,
    timeoutMs,
    alignSession,
    preserveExistingAttachments,
    queueIfBusy,
    conversationUrl,
  } = body;
  if (text !== undefined && typeof text !== 'string') throw new TypeError('text must be a string.');
  if (!Array.isArray(images) || images.some(image =>
    !image || !['name', 'mimeType', 'dataBase64'].every(field => typeof image[field] === 'string' && image[field]))) {
    throw new TypeError('Provide valid images with a name, MIME type and base64 data.');
  }
  if (!Array.isArray(stagedFiles) || stagedFiles.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)) {
    throw new TypeError('stagedFiles must be an array of non-empty staged file IDs.');
  }
  if (new Set(stagedFiles).size !== stagedFiles.length) {
    throw new TypeError('stagedFiles must not contain duplicates.');
  }
  if (images.length + stagedFiles.length > 4) {
    throw new TypeError('Provide at most four attachments in total.');
  }
  if (!text?.trim() && images.length === 0 && stagedFiles.length === 0) {
    throw new TypeError('Provide text or at least one image or file.');
  }
  if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim())) {
    throw new TypeError('requestId must be a non-empty string.');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_478_647)) {
    throw new TypeError('timeoutMs must be a positive integer within the supported range.');
  }
  if (alignSession !== undefined && typeof alignSession !== 'boolean' ||
      preserveExistingAttachments !== undefined && typeof preserveExistingAttachments !== 'boolean' ||
      queueIfBusy !== undefined && typeof queueIfBusy !== 'boolean') {
    throw new TypeError('alignSession, preserveExistingAttachments and queueIfBusy must be booleans.');
  }
  if (conversationUrl !== undefined && conversationUrl !== null && typeof conversationUrl !== 'string') {
    throw new TypeError('conversationUrl must be a string when provided.');
  }
  return {
    ...body,
    requestId: requestId ?? randomUUID(),
    alignSession: alignSession ?? settings.alignSessionDefault,
  };
}

export function createBridgeServer({ config, discovery, adb, gateway = null, now = Date.now }) {
  const queue = createQueue();
  const client = createPhoneClient({ config, discovery, adb, gateway, now, ownPort: () => server.address()?.port });
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Vary', 'Origin');
    const { origin, host } = request.headers;
    if (!host || !isLocalAuthority(host) || (origin !== undefined && !isAllowedOrigin(origin))) {
      writeError(response, 403, 'The Host or Origin is not allowed.');
      return;
    }
    if (origin !== undefined) response.setHeader('Access-Control-Allow-Origin', origin);
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-File-Name, X-File-Mime');
      if (origin && request.headers['access-control-request-private-network'] === 'true') {
        response.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      response.writeHead(204).end();
      return;
    }

    const method = request.method;
    const path = request.url;
    try {
      if (method === 'GET' && path === '/api/status') {
        writeJson(response, 200, { ok: true, bridgeVersion: 1, ...await client.status(), queueLength: queue.length });
        return;
      }
      if (method === 'GET' && path === '/api/config') {
        writeJson(response, 200, config.publicConfig());
        return;
      }
      if (method === 'POST' && path === '/api/config') {
        writeJson(response, 200, config.update(await readJson(request, response, false)));
        return;
      }
      if (method === 'POST' && path === '/api/upload') {
        if (request.headers['transfer-encoding'] !== undefined) {
          throw new TypeError('Upload requires an explicit Content-Length header.');
        }
        const lengthHeader = request.headers['content-length'];
        if (!lengthHeader || !/^[1-9]\d{0,9}$/.test(lengthHeader)) {
          throw new TypeError('Upload requires a positive Content-Length.');
        }
        const contentLength = Number(lengthHeader);
        if (contentLength > maxUploadBytes) {
          response.setHeader('Connection', 'close');
          writeJson(response, 413, { ok: false, code: 'FILE_TOO_LARGE', message: 'File exceeds 512 MiB limit.' });
          return;
        }
        const rawName = String(request.headers['x-file-name'] ?? '');
        let fileName = rawName;
        try { fileName = decodeURIComponent(rawName); } catch {}
        fileName = fileName.trim().slice(0, 180) || 'upload.bin';
        const mimeType = String(request.headers['x-file-mime'] ?? 'application/octet-stream').trim().slice(0, 128) || 'application/octet-stream';
        const result = await client.streamUpload(request, { fileName, mimeType, contentLength });
        writeJson(response, result.statusCode, result.transport ? { ...result.body, transportUsed: result.transport } : result.body);
        return;
      }
      if (method === 'POST' && path === '/api/stage-file/cancel') {
        const input = await readJson(request, response, false);
        if (!Array.isArray(input.stagedIds) || input.stagedIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)) {
          throw new TypeError('stagedIds must be an array of non-empty strings.');
        }
        const result = await client.forward(method, path, { stagedIds: input.stagedIds });
        writeJson(response, result.statusCode, result.body);
        return;
      }
      if (method === 'POST' && path === '/api/send') {
        const input = await readJson(request, response, false);
        const settings = config.get();
        const body = sendPayload(input, settings);
        const result = await queue.enqueue(() => client.forward(method, path, body, settings));
        const { statusCode, transport } = result;
        writeJson(response, statusCode, transport ? { ...result.body, transportUsed: transport } : result.body);
        return;
      }
      if (method === 'POST' && (path === '/api/action/new-chat' || path === '/api/action/stop')) {
        const body = await readJson(request, response, true);
        const settings = config.get();
        const operation = () => client.forward(method, path, body, settings);
        const result = await (path === '/api/action/new-chat' ? queue.enqueue(operation) : operation());
        writeJson(response, result.statusCode, result.body);
        return;
      }
      if (method === 'GET' && path === '/api/probe/ui') {
        const result = await client.forward(method, path);
        writeJson(response, result.statusCode, result.body);
        return;
      }
      writeError(response, 404, 'This bridge endpoint does not exist.');
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (error instanceof TypeError) {
        writeError(response, 400, error.message);
        return;
      }
      writeError(response, 500, 'The bridge could not complete the request.');
    }
  });

  return server;
}
