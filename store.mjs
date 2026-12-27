/**
 * Persistência do C.R.I.S. no Cloud Firestore.
 *
 * Os documentos da aplicação são armazenados como:
 *   <caminho original> {
 *     data: { ...dados da aplicação },
 *     createdAt: ms,
 *     updatedAt: ms
 *   }
 *
 * As coleções internas de contas e sessões ficam separadas para não
 * misturar dados da aplicação com a autenticação do servidor.
 */
import crypto from 'node:crypto';
import { getFirestoreDb } from './firebase-admin.mjs';
import { config } from './config.mjs';

const DATA_FIELD = 'data';
const CREATED_FIELD = 'createdAt';
const UPDATED_FIELD = 'updatedAt';
const ACCOUNTS_COLLECTION = '__cris_accounts';
const SESSIONS_COLLECTION = '__cris_sessions';

function firestore() {
  return getFirestoreDb();
}

function jsonClone(value) {
  if (value == null) return {};
  const encoded = JSON.stringify(value);
  return encoded === undefined ? {} : JSON.parse(encoded);
}

function isOp(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && typeof value.__op === 'string';
}

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && !Array.isArray(value.__crisTs);
}

function applyOp(existing, op) {
  switch (op.__op) {
    case 'serverTimestamp':
      return { __crisTs: [Math.floor(Date.now() / 1000), 0] };
    case 'increment': {
      const current = typeof existing === 'number' ? existing : 0;
      return current + Number(op.value || 0);
    }
    case 'arrayUnion': {
      const current = Array.isArray(existing) ? existing.slice() : [];
      for (const value of op.values || []) {
        if (!current.some(item => JSON.stringify(item) === JSON.stringify(value))) current.push(value);
      }
      return current;
    }
    case 'arrayRemove': {
      const current = Array.isArray(existing) ? existing.slice() : [];
      return current.filter(item => !(op.values || []).some(value =>
        JSON.stringify(value) === JSON.stringify(item)));
    }
    case 'delete':
      return undefined;
    case 'timestamp':
      return { __crisTs: [op.seconds, op.nanoseconds || 0] };
    default:
      return existing;
  }
}

function resolveOps(target, source) {
  const out = { ...target };
  for (const [key, value] of Object.entries(source || {})) {
    if (isOp(value)) {
      const next = applyOp(out[key], value);
      if (next === undefined) delete out[key]; else out[key] = next;
    } else if (isPlainObject(value)) {
      out[key] = deepMerge(isPlainObject(out[key]) ? out[key] : {}, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const [key, value] of Object.entries(source || {})) {
    if (isOp(value)) {
      const next = applyOp(out[key], value);
      if (next === undefined) delete out[key]; else out[key] = next;
    } else if (isPlainObject(value)) {
      out[key] = deepMerge(isPlainObject(out[key]) ? out[key] : {}, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function setByDotPath(target, dotPath, value) {
  const parts = dotPath.split('.');
  let current = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(current[parts[i]])) current[parts[i]] = {};
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
}

function getByDotPath(target, dotPath) {
  return dotPath.split('.').reduce((current, key) => (current == null ? undefined : current[key]), target);
}

function deleteByDotPath(target, dotPath) {
  const parts = dotPath.split('.');
  let current = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(current[parts[i]])) return;
    current = current[parts[i]];
  }
  delete current[parts[parts.length - 1]];
}

function recordFromSnapshot(snapshot) {
  const raw = snapshot.data() || {};
  return {
    id: snapshot.id,
    path: snapshot.ref.path,
    data: raw[DATA_FIELD] || {},
    createdAt: raw[CREATED_FIELD],
    updatedAt: raw[UPDATED_FIELD],
  };
}

function accountFromSnapshot(snapshot) {
  if (!snapshot.exists) return null;
  const { emailLower: _emailLower, ...account } = snapshot.data() || {};
  return account;
}

function accountRecord(account) {
  return { ...account, emailLower: String(account.email || '').trim().toLowerCase() };
}

/* ------------------------------------------------------------------ */
/* caminhos e documentos                                              */
/* ------------------------------------------------------------------ */

export function normalizePath(value) {
  if (Array.isArray(value)) value = value.filter(Boolean).join('/');
  return String(value == null ? '' : value).replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
}

export function docId(pathValue) {
  const normalized = normalizePath(pathValue);
  const index = normalized.lastIndexOf('/');
  return index < 0 ? normalized : normalized.slice(index + 1);
}

export function parentCollection(pathValue) {
  const normalized = normalizePath(pathValue);
  const index = normalized.lastIndexOf('/');
  return index < 0 ? '' : normalized.slice(0, index);
}

export async function getDoc(pathValue) {
  const key = normalizePath(pathValue);
  if (!key) return null;
  const snapshot = await firestore().doc(key).get();
  return snapshot.exists ? recordFromSnapshot(snapshot) : null;
}

export async function setDoc(pathValue, data, { merge = false } = {}) {
  const key = normalizePath(pathValue);
  if (!key) throw new Error('caminho inválido');
  const ref = firestore().doc(key);
  const clean = jsonClone(data);

  const record = await firestore().runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const existing = snapshot.exists ? recordFromSnapshot(snapshot) : null;
    const next = merge && existing ? resolveOps(existing.data || {}, clean) : resolveOps({}, clean);
    const now = Date.now();
    const result = {
      [DATA_FIELD]: next,
      [CREATED_FIELD]: existing ? existing.createdAt : now,
      [UPDATED_FIELD]: now,
    };
    transaction.set(ref, result);
    return result;
  });

  return {
    id: docId(key),
    path: key,
    data: record[DATA_FIELD],
    createdAt: record[CREATED_FIELD],
    updatedAt: record[UPDATED_FIELD],
  };
}

export async function updateDoc(pathValue, data) {
  const key = normalizePath(pathValue);
  const ref = firestore().doc(key);
  const clean = jsonClone(data);

  const record = await firestore().runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      const error = new Error(`No document to update: ${key}`);
      error.code = 'not-found';
      throw error;
    }

    const existing = recordFromSnapshot(snapshot);
    const next = { ...existing.data };
    for (const [field, value] of Object.entries(clean)) {
      if (field.includes('.')) {
        if (isOp(value)) {
          const current = getByDotPath(next, field);
          const resolved = applyOp(current, value);
          if (resolved === undefined) deleteByDotPath(next, field);
          else setByDotPath(next, field, resolved);
        } else {
          setByDotPath(next, field, value);
        }
      } else if (isOp(value)) {
        const resolved = applyOp(next[field], value);
        if (resolved === undefined) delete next[field]; else next[field] = resolved;
      } else if (isPlainObject(value)) {
        next[field] = deepMerge(isPlainObject(next[field]) ? next[field] : {}, value);
      } else {
        next[field] = value;
      }
    }

    const result = {
      [DATA_FIELD]: next,
      [CREATED_FIELD]: existing.createdAt,
      [UPDATED_FIELD]: Date.now(),
    };
    transaction.set(ref, result);
    return result;
  });

  return {
    id: docId(key),
    path: key,
    data: record[DATA_FIELD],
    createdAt: record[CREATED_FIELD],
    updatedAt: record[UPDATED_FIELD],
  };
}

export async function deleteDoc(pathValue) {
  const key = normalizePath(pathValue);
  if (key) await firestore().doc(key).delete();
}

export async function addDoc(collectionPath, data) {
  const collection = normalizePath(collectionPath);
  const id = crypto.randomBytes(10).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 20);
  return setDoc(`${collection}/${id}`, data);
}

/* ------------------------------------------------------------------ */
/* consultas                                                           */
/* ------------------------------------------------------------------ */

function cmpValues(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  const sa = JSON.stringify(a); const sb = JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function normalizeCmp(value) {
  if (value && typeof value === 'object' && Array.isArray(value.__crisTs)) {
    return value.__crisTs[0] + value.__crisTs[1] / 1e9;
  }
  return value;
}

function matchesFilter(doc, filter) {
  const { field, op } = filter;
  const value = field === '__name__' || field === 'id'
    ? (filter.useId ? doc.id : doc.path)
    : getByDotPath(doc.data, field);
  const target = filter.value;

  switch (op) {
    case '==': return cmpValues(normalizeCmp(value), normalizeCmp(target)) === 0;
    case '!=': return cmpValues(normalizeCmp(value), normalizeCmp(target)) !== 0;
    case '<': return cmpValues(value, target) < 0;
    case '<=': return cmpValues(value, target) <= 0;
    case '>': return cmpValues(value, target) > 0;
    case '>=': return cmpValues(value, target) >= 0;
    case 'array-contains': return Array.isArray(value) && value.some(item =>
      cmpValues(normalizeCmp(item), normalizeCmp(target)) === 0);
    case 'array-contains-any': return Array.isArray(value) && Array.isArray(target) &&
      target.some(item => value.some(current => cmpValues(normalizeCmp(current), normalizeCmp(item)) === 0));
    case 'in': return Array.isArray(target) && target.some(item =>
      cmpValues(normalizeCmp(value), normalizeCmp(item)) === 0);
    case 'not-in': return !Array.isArray(target) || !target.some(item =>
      cmpValues(normalizeCmp(value), normalizeCmp(item)) === 0);
    default: return false;
  }
}

export async function queryDocs(collectionPath, filters = []) {
  const collection = normalizePath(collectionPath);
  const snapshot = await firestore().collection(collection).get();
  return snapshot.docs.map(recordFromSnapshot).filter(doc => filters.every(filter => matchesFilter(doc, filter)));
}

export async function collectionGroupDocs(collectionId, filters = []) {
  const snapshot = await firestore().collectionGroup(String(collectionId)).get();
  return snapshot.docs.map(recordFromSnapshot).filter(doc => filters.every(filter => matchesFilter(doc, filter)));
}

/* ------------------------------------------------------------------ */
/* contas / sessões                                                    */
/* ------------------------------------------------------------------ */

export function effectiveEmail(account) {
  if (!account) return '';
  return account.email || `${account.uid}@cris.local`;
}

export async function findAccountByEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  const snapshot = await firestore().collection(ACCOUNTS_COLLECTION)
    .where('emailLower', '==', normalized).limit(1).get();
  return snapshot.empty ? null : accountFromSnapshot(snapshot.docs[0]);
}

export async function listAccounts() {
  const snapshot = await firestore().collection(ACCOUNTS_COLLECTION).get();
  return snapshot.docs.map(accountFromSnapshot).filter(Boolean);
}

export async function getAccount(uid) {
  if (!uid) return null;
  return accountFromSnapshot(await firestore().collection(ACCOUNTS_COLLECTION).doc(String(uid)).get());
}

export async function upsertAccount({ uid, email, displayName, photoURL, provider }) {
  if (!uid) throw new Error('uid obrigatório');
  const ref = firestore().collection(ACCOUNTS_COLLECTION).doc(String(uid));
  const account = await firestore().runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const existing = accountFromSnapshot(snapshot);
    const now = Date.now();
    const next = {
      uid: String(uid),
      email: email || (existing && existing.email) || '',
      displayName: displayName || (existing && existing.displayName) || '',
      photoURL: photoURL || (existing && existing.photoURL) || '',
      provider: provider || (existing && existing.provider) || 'local',
      createdAt: existing ? existing.createdAt : now,
      lastLoginAt: now,
    };
    transaction.set(ref, accountRecord(next));
    return next;
  });
  return account;
}

export async function createAccount({ email, displayName, uid }) {
  return upsertAccount({
    uid: uid || crypto.randomBytes(12).toString('hex'),
    email,
    displayName,
    provider: 'local',
  });
}

export async function createSession(uid) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  await firestore().collection(SESSIONS_COLLECTION).doc(token).set({
    uid,
    createdAt: now,
    expiresAt: now + config.tokenTtlSeconds * 1000,
  });
  return token;
}

export async function getSession(token) {
  if (!token) return null;
  const ref = firestore().collection(SESSIONS_COLLECTION).doc(token);
  const snapshot = await ref.get();
  if (!snapshot.exists) return null;
  const session = snapshot.data();
  if (session.expiresAt < Date.now()) {
    await ref.delete();
    return null;
  }
  return session;
}

export async function deleteSession(token) {
  if (token) await firestore().collection(SESSIONS_COLLECTION).doc(token).delete();
}

export async function deleteAccount(uid) {
  if (uid) await firestore().collection(ACCOUNTS_COLLECTION).doc(String(uid)).delete();
}
