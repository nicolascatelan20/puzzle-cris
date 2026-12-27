#!/usr/bin/env node
/**
 * Migra uploads locais para o Firebase Storage sem apagar a origem.
 *
 * Uso:
 *   node tools/migrate-uploads-to-firebase.mjs --dry-run
 *   node tools/migrate-uploads-to-firebase.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { getStorageBucket } from '../server/firebase-admin.mjs';
import { config, dataPath } from '../server/config.mjs';

const uploadsRoot = dataPath('uploads');
const dryRun = process.argv.includes('--dry-run');
const MIME_TYPES = {
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

async function walk(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

async function main() {
  let files;
  try {
    files = await walk(uploadsRoot);
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.log(`Nenhum upload local encontrado em ${uploadsRoot}`);
      return;
    }
    throw error;
  }

  if (dryRun) {
    console.log(`Modo dry-run: ${files.length} arquivo(s) seriam enviados para ${config.storageBucket}.`);
  }

  const bucket = dryRun ? null : getStorageBucket();
  let uploaded = 0;
  for (const localPath of files) {
    const relative = path.relative(uploadsRoot, localPath).split(path.sep);
    if (relative.length < 2) {
      console.warn(`[ignorado] caminho sem bucket lógico: ${localPath}`);
      continue;
    }

    // O primeiro diretório é o bucket lógico usado pela implementação local;
    // os segmentos restantes são o caminho original do objeto.
    const objectPath = relative.slice(1).join('/');
    const contentType = MIME_TYPES[path.extname(localPath).toLowerCase()] || 'application/octet-stream';
    const size = (await fs.stat(localPath)).size;
    console.log(`${dryRun ? '[dry-run]' : '[enviando]'} ${objectPath} (${size} bytes)`);
    if (dryRun) continue;

    const data = await fs.readFile(localPath);
    await bucket.file(objectPath).save(data, {
      resumable: false,
      metadata: { contentType },
    });
    uploaded += 1;
  }

  if (!dryRun) console.log(`${uploaded} arquivo(s) enviado(s) para ${config.storageBucket}. Origem preservada.`);
}

main().catch(error => {
  console.error('[migração] falha:', error.message);
  process.exitCode = 1;
});
