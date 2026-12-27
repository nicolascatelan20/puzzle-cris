import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { config } from './config.mjs';

let storageBucket = null;

function missingConfig() {
  return ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']
    .filter(name => !process.env[name]);
}

function getFirebaseApp() {
  const existing = getApps();
  if (existing.length) return existing[0];

  const missing = missingConfig();
  if (missing.length) {
    throw new Error(`Firebase não configurado. Variáveis ausentes: ${missing.join(', ')}`);
  }

  return initializeApp({
    credential: cert({
      projectId: config.projectId,
      clientEmail: config.firebaseClientEmail,
      privateKey: config.firebasePrivateKey.replace(/\\n/g, '\n'),
    }),
    storageBucket: config.storageBucket,
  });
}

export function getStorageBucket() {
  if (!storageBucket) storageBucket = getStorage(getFirebaseApp()).bucket();
  return storageBucket;
}
