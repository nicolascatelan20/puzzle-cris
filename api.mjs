/**
 * API usada pelo shim cliente (substitui o acesso direto ao Firestore).
 *
 * As leituras de dados permanecem públicas, como no projeto original.
 * Escritas e autenticação exigem uma sessão válida do servidor.
 */
import {
  getDoc, setDoc, updateDoc, deleteDoc, addDoc, queryDocs, collectionGroupDocs,
  getAccount, listAccounts, upsertAccount, findAccountByEmail, createAccount,
  createSession, getSession, deleteSession, effectiveEmail,
} from './store.mjs';
import { config } from './config.mjs';
import { createIdToken, createRefreshToken } from './tokens.mjs';
import {
  readJson, sendJson, parseCookies, setCookie,
} from './http-util.mjs';

export async function currentAccount(req) {
  const cookies = parseCookies(req);
  const session = await getSession(cookies[config.cookieName]);
  if (!session) return null;
  return getAccount(session.uid);
}

export async function currentUid(req) {
  const cookies = parseCookies(req);
  const session = await getSession(cookies[config.cookieName]);
  return session ? session.uid : null;
}

/** Conta no formato esperado pelo app, sempre com e-mail efetivo. */
function sessionAccount(account) {
  if (!account) return account;
  return { ...account, email: effectiveEmail(account) };
}

function tokensFor(account) {
  const idToken = createIdToken(account);
  return {
    idToken,
    accessToken: idToken,
    refreshToken: createRefreshToken(account.uid),
    expiresIn: config.tokenTtlSeconds,
    expirationTime: Date.now() + config.tokenTtlSeconds * 1000,
  };
}

/** Garante que existe o documento users/<uid> que o app espera. */
async function ensureUserDoc(account) {
  const path = `users/${account.uid}`;
  const existing = await getDoc(path);
  if (!existing) {
    await setDoc(path, {
      uid: account.uid,
      name: account.displayName || account.email || 'Agente',
      email: account.email || '',
      pictureURL: account.photoURL || '',
      pictureFullPath: '',
      tier: config.adminEmails.includes((account.email || '').toLowerCase()) ? 7 : 0,
      campaignsId: [],
      notifications: [],
      createdAt: Date.now(),
    });
  } else if (account.email && config.adminEmails.includes(account.email.toLowerCase()) && (existing.data.tier || 0) < 7) {
    await updateDoc(path, { tier: 7 });
  }
  return getDoc(path);
}

export async function handleApi(req, res, url) {
  const pathname = url.pathname.replace(/\/+$/, '');
  const method = req.method.toUpperCase();

  /* ------------------------------- auth ------------------------------- */
  if (pathname === '/api/auth/session' && method === 'GET') {
    const account = await currentAccount(req);
    if (!account) return sendJson(res, 200, { user: null });
    return sendJson(res, 200, { user: sessionAccount(account), tokens: tokensFor(account) });
  }

  if (pathname === '/api/auth/accounts' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const limitParam = Number(url.searchParams.get('limit') || 0);
    const limit = limitParam > 0 ? Math.min(Math.floor(limitParam), 500) : (q ? 50 : 30);
    let accounts = await listAccounts();
    if (q) {
      accounts = accounts.filter(account =>
        (account.displayName || '').toLowerCase().includes(q) ||
        (account.email || '').toLowerCase().includes(q) ||
        String(account.uid || '').toLowerCase().includes(q));
    }
    accounts.sort((a, b) => (b.lastLoginAt || 0) - (a.lastLoginAt || 0) ||
      String(a.displayName || a.email || '').localeCompare(String(b.displayName || b.email || ''), 'pt-BR'));
    const total = accounts.length;
    accounts = accounts.slice(0, limit).map(account => ({
      uid: account.uid,
      email: account.email,
      displayName: account.displayName,
      photoURL: account.photoURL,
      provider: account.provider,
    }));
    return sendJson(res, 200, {
      accounts,
      total,
      openRegistration: config.allowOpenRegistration,
      google: !!config.googleClientId,
    });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readJson(req);
    let account = null;
    if (body.uid) {
      account = await getAccount(body.uid);
    } else if (body.email) {
      const email = String(body.email).trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { error: 'invalid-email' });
      account = await findAccountByEmail(email);
      if (!account) {
        if (!config.allowOpenRegistration && !config.adminEmails.includes(email.toLowerCase())) {
          return sendJson(res, 403, { error: 'registration-closed' });
        }
        account = await createAccount({ email, displayName: String(body.displayName || email.split('@')[0]).slice(0, 60) });
      } else if (body.displayName) {
        account = await upsertAccount({ uid: account.uid, displayName: String(body.displayName).slice(0, 60) });
      }
    } else {
      return sendJson(res, 400, { error: 'missing-identifier' });
    }
    if (!account) return sendJson(res, 404, { error: 'account-not-found' });
    account = await upsertAccount({ uid: account.uid });
    const token = await createSession(account.uid);
    setCookie(res, config.cookieName, token);
    await ensureUserDoc(account);
    return sendJson(res, 200, { user: sessionAccount(account), tokens: tokensFor(account) });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const cookies = parseCookies(req);
    await deleteSession(cookies[config.cookieName]);
    setCookie(res, config.cookieName, '', { maxAge: 0 });
    return sendJson(res, 200, { ok: true });
  }

  /* ------------------------------ firestore --------------------------- */
  let uid;
  let authChecked = false;
  const needsLogin = async () => {
    if (!authChecked) {
      uid = await currentUid(req);
      authChecked = true;
    }
    if (uid) return false;
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  };

  if (pathname === '/api/fs/get' && method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, { doc: await getDoc(body.path) });
  }

  if (pathname === '/api/fs/query' && method === 'POST') {
    const body = await readJson(req);
    const filters = Array.isArray(body.filters) ? body.filters : [];
    const docs = body.group
      ? await collectionGroupDocs(body.group, filters)
      : await queryDocs(body.collection, filters);
    const limit = Number(body.limit);
    if (Number.isFinite(limit) && limit > 0) docs.length = Math.min(docs.length, limit);
    return sendJson(res, 200, { docs });
  }

  if (pathname === '/api/fs/set' && method === 'POST') {
    if (await needsLogin()) return true;
    const body = await readJson(req);
    if (!body.path) return sendJson(res, 400, { error: 'missing-path' });
    return sendJson(res, 200, { doc: await setDoc(body.path, body.data || {}, { merge: !!body.merge }) });
  }

  if (pathname === '/api/fs/update' && method === 'POST') {
    if (await needsLogin()) return true;
    const body = await readJson(req);
    try {
      return sendJson(res, 200, { doc: await updateDoc(body.path, body.data || {}) });
    } catch (error) {
      if (error.code === 'not-found') return sendJson(res, 404, { error: 'not-found' });
      throw error;
    }
  }

  if (pathname === '/api/fs/add' && method === 'POST') {
    if (await needsLogin()) return true;
    const body = await readJson(req);
    return sendJson(res, 200, { doc: await addDoc(body.collection, body.data || {}) });
  }

  if (pathname === '/api/fs/delete' && method === 'POST') {
    if (await needsLogin()) return true;
    const body = await readJson(req);
    await deleteDoc(body.path);
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/health') {
    uid = await currentUid(req);
    return sendJson(res, 200, { ok: true, uid, time: Date.now() });
  }

  return false;
}
