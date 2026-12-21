/**
 * Choix du fournisseur des NOUVEAUX fichiers du coffre (21/12/2026,
 * migration 121). Réglé dans l'administration :
 *  - « mega » : tout chez MEGA S4 ;
 *  - « r2 » : tout chez Cloudflare R2 ;
 *  - « split » : répartir. Chaque compte est rattaché à un fournisseur, toujours
 *    le même (son coffre est « lié » à l'un des deux) : `storageR2Percent` %
 *    des comptes vont chez Cloudflare.
 * Un plafond par fournisseur (0 = sans plafond) : un fournisseur plein passe
 * la main à l'autre. Les deux pleins : refus 503 SAFEBOX_STORAGE_FULL.
 *
 * Cloudflare n'est jamais choisi si le serveur n'a pas les clés de son espace
 * réservé au coffre : tout va alors chez MEGA, quel que soit le réglage.
 * Les fichiers déjà déposés ne bougent pas.
 */

const crypto = require('crypto');
const { SafeboxError } = require('./errors');

/** Place stable d'un compte entre 0 et 99, pour le mode « répartir ». */
function accountSlot(alanyaID) {
  return crypto.createHash('sha256').update(`safebox-provider:${alanyaID}`).digest().readUInt32BE(0) % 100;
}

/** Le fournisseur voulu par le réglage, avant les plafonds. */
function preferredProvider(alanyaID, settings, r2Ready) {
  if (!r2Ready) return 'mega';
  if (settings.storageMode === 'r2') return 'r2';
  if (settings.storageMode === 'split') return accountSlot(alanyaID) < settings.storageR2Percent ? 'r2' : 'mega';
  return 'mega';
}

const plafondDe = (p, settings) => Number(p === 'r2' ? settings.storageR2CapBytes : settings.storageMegaCapBytes) || 0;
const aDeLaPlace = (p, settings, usage, ajout) => {
  const cap = plafondDe(p, settings);
  return cap <= 0 || (Number(usage[p]) || 0) + ajout <= cap;
};

/**
 * @param p.usage octets déjà stockés chez chacun : { mega, r2 } (lus
 *   seulement si un plafond est posé : `needsUsage`)
 * @returns {'mega' | 'r2'}
 */
function chooseProvider({ alanyaID, addBytes, settings, r2Ready, usage = { mega: 0, r2: 0 } }) {
  const voulu = preferredProvider(alanyaID, settings, r2Ready);
  if (aDeLaPlace(voulu, settings, usage, addBytes)) return voulu;
  const autre = voulu === 'r2' ? 'mega' : 'r2';
  if ((autre === 'mega' || r2Ready) && aDeLaPlace(autre, settings, usage, addBytes)) return autre;
  throw new SafeboxError('SAFEBOX_STORAGE_FULL', 503, 'Stockage du coffre plein', {});
}

/** Faut-il lire ce que stocke chaque fournisseur ? Seulement avec un plafond. */
function needsUsage(settings) {
  return plafondDe('mega', settings) > 0 || plafondDe('r2', settings) > 0;
}

/**
 * Octets et fichiers stockés chez chaque fournisseur (envois en cours
 * compris, suppressions en cours exclues).
 * @returns {Promise<{ mega: { bytes, blobs }, r2: { bytes, blobs } }>}
 */
async function providerUsage(db) {
  const [rows] = await db.query(
    `SELECT IF(prefix LIKE 'r2:%', 'r2', 'mega') AS p,
            COALESCE(SUM(stored_bytes + preview_bytes), 0) AS octets, COUNT(*) AS n
       FROM safebox_blob WHERE status <> 'deleting'
      GROUP BY p`,
  );
  const out = { mega: { bytes: 0, blobs: 0 }, r2: { bytes: 0, blobs: 0 } };
  for (const r of rows) out[r.p] = { bytes: Number(r.octets) || 0, blobs: Number(r.n) || 0 };
  return out;
}

module.exports = { accountSlot, preferredProvider, chooseProvider, needsUsage, providerUsage };
