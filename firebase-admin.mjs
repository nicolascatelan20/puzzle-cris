import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { config } from './config.mjs';

let firestore = null;

function missingConfig() {
  return ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']
    .filter(name => !process.env[name]);
}

export function getFirebaseApp() {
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
  });
}

export function getFirestoreDb() {
  if (!firestore) firestore = getFirestore(getFirebaseApp());
  return firestore;
}
