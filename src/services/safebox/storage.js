/**
 * Stockage du coffre-fort chez MEGA S4 (bucket `safebox`), et chez
 * Cloudflare R2 quand un espace lui est réservé (voir l'aiguilleur en bas).
 *
 * Le serveur ne transporte aucun octet de fichier : il signe des adresses, le
 * téléphone envoie et télécharge directement chez MEGA. Le serveur ne parle à
 * MEGA que pour lister les blocs reçus et supprimer.
 *
 * Ce que S4 ne fait pas, vérifié le 14 et le 15/10/2026 : ni versions, ni
 * cycle de vie, ni CORS (501), et son envoi en morceaux abandonne parfois tout
 * après une coupure. D'où des blocs indépendants et un ménage fait par le
 * backend (`purge.js`).
 *
 * Réglages : MEGA_S4_ENDPOINT, MEGA_S4_BUCKET, MEGA_S4_KEY_ID, MEGA_S4_SECRET,
 * MEGA_S4_REGION (facultatif, par défaut le 2e mot du point d'accès).
 */

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  DeleteObjectsCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { SafeboxError } = require('./errors');

function configFrom(env = process.env) {
  const brut = (env.MEGA_S4_ENDPOINT || '').trim();
  const endpoint = brut && !/^https?:\/\//.test(brut) ? `https://${brut}` : brut.replace(/\/+$/, '');
  const bucket = (env.MEGA_S4_BUCKET || '').trim();
  const keyId = (env.MEGA_S4_KEY_ID || '').trim();
  const secret = (env.MEGA_S4_SECRET || '').trim();
  if (!endpoint || !bucket || !keyId || !secret) return null;
  let region = (env.MEGA_S4_REGION || '').trim();
  if (!region) {
    try { region = new URL(endpoint).hostname.split('.')[1] || 'us-east-1'; } catch { region = 'us-east-1'; }
  }
  return { endpoint, bucket, keyId, secret, region };
}

function storageConfigured(env = process.env) {
  return Boolean(configFrom(env));
}

/**
 * Un stockage sur un client S3 donné. Les tests passent un faux client ; le
 * serveur, celui de `defaultStorage()`.
 */
function createStorage({ client, bucket, sign = getSignedUrl }) {
  /** Adresse d'envoi d'un objet, à sa taille exacte : un corps plus gros est refusé (403). */
  function uploadUrl(key, size, ttlSeconds) {
    return sign(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentLength: size }), {
      expiresIn: ttlSeconds,
      signableHeaders: new Set(['content-length']),
    });
  }

  function downloadUrl(key, ttlSeconds) {
    return sign(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  /**
   * Un petit objet en mémoire (l'aperçu d'un fichier signalé, pour la
   * modération). Refuse au-delà de `maxBytes` : le serveur ne transporte pas
   * de fichier.
   */
  async function getSmall(key, maxBytes) {
    const rep = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (Number(rep.ContentLength) > maxBytes) throw new Error(`objet de ${rep.ContentLength} octets, au-delà de ${maxBytes}`);
    const octets = Buffer.from(await rep.Body.transformToByteArray());
    if (octets.length > maxBytes) throw new Error(`objet de ${octets.length} octets, au-delà de ${maxBytes}`);
    return octets;
  }

  /** Une page d'objets sous un préfixe (1 000 au plus) et le jeton de la suivante. */
  async function listPage(prefix, token) {
    const rep = await client.send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, ContinuationToken: token,
    }));
    return {
      objects: (rep.Contents || []).map((o) => ({
        key: o.Key,
        size: Number(o.Size),
        lastModified: o.LastModified ? new Date(o.LastModified) : null,
      })),
      next: rep.IsTruncated ? rep.NextContinuationToken : undefined,
    };
  }

  /** Objets sous un préfixe : `[{ key, size, lastModified }]`. */
  async function list(prefix) {
    const out = [];
    let jeton;
    do {
      const page = await listPage(prefix, jeton);
      out.push(...page.objects);
      jeton = page.next;
    } while (jeton);
    return out;
  }

  /** Supprime des objets nommés ; groupé si S4 l'accepte, un par un sinon. */
  async function removeKeys(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const lot = keys.slice(i, i + 1000);
      try {
        const rep = await client.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: lot.map((Key) => ({ Key })), Quiet: true },
        }));
        if ((rep.Errors || []).length) throw new Error(`${rep.Errors.length} échec(s)`);
      } catch {
        for (const Key of lot) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
      }
    }
  }

  /**
   * Supprime tout ce qui est sous un préfixe et renvoie le nombre d'objets
   * supprimés. Suppression groupée d'abord ; si S4 la refuse, un par un.
   * Lève si quelque chose reste : l'appelant réessaiera au prochain passage.
   */
  async function removePrefix(prefix) {
    const objets = await list(prefix);
    for (let i = 0; i < objets.length; i += 1000) {
      const lot = objets.slice(i, i + 1000);
      try {
        const rep = await client.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: lot.map((o) => ({ Key: o.key })), Quiet: true },
        }));
        if ((rep.Errors || []).length) throw new Error(`${rep.Errors.length} échec(s)`);
      } catch {
        for (const o of lot) {
          await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: o.key }));
        }
      }
    }
    const restants = await list(prefix);
    if (restants.length) throw new Error(`${restants.length} objet(s) encore présents sous ${prefix}`);
    return objets.length;
  }

  return { uploadUrl, downloadUrl, getSmall, listPage, list, removeKeys, removePrefix };
}

// ── Deux fournisseurs (21/12/2026) ─────────────────────────────────────────
//
// Le coffre peut ranger ses fichiers chez MEGA S4 ou chez Cloudflare R2.
// Chaque blob garde son fournisseur DANS SON PRÉFIXE : `u/…` chez MEGA,
// `r2:u/…` chez Cloudflare (la marque n'est pas écrite chez Cloudflare, où
// l'objet s'appelle `u/…`). Toutes les opérations prennent une clé ou un
// préfixe : l'aiguilleur ci-dessous les envoie au bon fournisseur sans que le
// reste du code ait à le savoir.
//
// Cloudflare n'est utilisable que si le serveur a les clés d'un espace
// RÉSERVÉ au coffre (SAFEBOX_R2_*). La clé des médias de discussion (R2_*)
// n'y donne pas accès et n'est jamais lue ici.

const MARQUE_R2 = 'r2:';
const PROVIDERS = Object.freeze(['mega', 'r2']);

/** Fournisseur d'une clé ou d'un préfixe du coffre. */
function providerOf(key) {
  return String(key || '').startsWith(MARQUE_R2) ? 'r2' : 'mega';
}

/** Marque à mettre devant `u/…` pour un fournisseur. */
function providerMark(provider) {
  return provider === 'r2' ? MARQUE_R2 : '';
}

/** Réglages de l'espace Cloudflare du coffre, ou null s'ils manquent. */
function r2ConfigFrom(env = process.env) {
  const brut = (env.SAFEBOX_R2_ENDPOINT || '').trim().replace(/\/+$/, '');
  const endpoint = brut && !/^https?:\/\//.test(brut) ? `https://${brut}` : brut;
  const bucket = (env.SAFEBOX_R2_BUCKET || '').trim();
  const keyId = (env.SAFEBOX_R2_KEY_ID || '').trim();
  const secret = (env.SAFEBOX_R2_SECRET || '').trim();
  if (!endpoint || !bucket || !keyId || !secret) return null;
  return { endpoint, bucket, keyId, secret, region: 'auto' };
}

function r2Configured(env = process.env) {
  return Boolean(r2ConfigFrom(env));
}

/**
 * Un stockage qui aiguille chaque opération vers le fournisseur de sa clé.
 * `stores` : { mega, r2 } (r2 null tant que Cloudflare n'est pas configuré).
 * Les clés rendues (list, listPage) portent la marque de leur fournisseur.
 */
function createRouter(stores) {
  const brut = (cle) => {
    const p = providerOf(cle);
    const store = stores[p];
    if (!store) {
      // Un fichier rangé chez un fournisseur dont le serveur n'a plus les clés.
      console.error(`[Coffre] fournisseur ${p} non configuré : ${cle}`);
      throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Coffre-fort indisponible');
    }
    return { store, cle: String(cle).slice(providerMark(p).length), marque: providerMark(p) };
  };
  const marquer = (marque, objets) => objets.map((o) => ({ ...o, key: marque + o.key }));
  return {
    configured: (p) => Boolean(stores[p]),
    /** Racines à lire pour le rapprochement : une par fournisseur configuré. */
    roots: () => PROVIDERS.filter((p) => stores[p]).map((p) => `${providerMark(p)}u/`),
    async uploadUrl(key, size, ttl) { const b = brut(key); return b.store.uploadUrl(b.cle, size, ttl); },
    async downloadUrl(key, ttl) { const b = brut(key); return b.store.downloadUrl(b.cle, ttl); },
    async getSmall(key, max) { const b = brut(key); return b.store.getSmall(b.cle, max); },
    async list(prefix) { const b = brut(prefix); return marquer(b.marque, await b.store.list(b.cle)); },
    async listPage(prefix, token) {
      const b = brut(prefix);
      const page = await b.store.listPage(b.cle, token);
      return { ...page, objects: marquer(b.marque, page.objects) };
    },
    async removeKeys(keys) {
      for (const p of PROVIDERS) {
        const lot = keys.filter((k) => providerOf(k) === p);
        if (!lot.length) continue;
        const b = brut(lot[0]);
        await b.store.removeKeys(lot.map((k) => k.slice(b.marque.length)));
      }
    },
    async removePrefix(prefix) { const b = brut(prefix); return b.store.removePrefix(b.cle); },
  };
}

function clientS3(cfg) {
  return new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    credentials: { accessKeyId: cfg.keyId, secretAccessKey: cfg.secret },
    forcePathStyle: true,
    // MEGA S4 ne connaît que Content-MD5 : pas de sommes CRC32 ajoutées d'office.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

let _defaut = null;

/**
 * Le stockage du serveur (l'aiguilleur MEGA + Cloudflare), construit au
 * premier appel. Null si MEGA S4 n'est pas configuré : MEGA reste le socle.
 */
function defaultStorage(env = process.env) {
  if (_defaut) return _defaut;
  const cfg = configFrom(env);
  if (!cfg) return null;
  const r2 = r2ConfigFrom(env);
  _defaut = createRouter({
    mega: createStorage({ client: clientS3(cfg), bucket: cfg.bucket }),
    r2: r2 ? createStorage({ client: clientS3(r2), bucket: r2.bucket }) : null,
  });
  return _defaut;
}

module.exports = {
  configFrom, storageConfigured, createStorage, defaultStorage,
  PROVIDERS, providerOf, providerMark, r2ConfigFrom, r2Configured, createRouter,
};
