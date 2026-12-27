/**
 * O projeto usa apenas Cloud Firestore no plano gratuito.
 *
 * O Firebase Storage foi deliberadamente desativado: o plano Spark não
 * fornece acesso a buckets do Cloud Storage. As imagens estáticas do projeto
 * continuam sendo servidas normalmente por server/static.mjs.
 */
import { sendJson } from './http-util.mjs';

export async function handleStorage(req, res, url) {
  if (!url.pathname.startsWith('/v0/b/')) return false;
  return sendJson(res, 501, {
    error: {
      code: 501,
      message: 'Firebase Storage não está habilitado neste projeto.',
      status: 'STORAGE_DISABLED',
    },
  });
}
