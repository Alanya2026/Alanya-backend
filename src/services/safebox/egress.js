/**
 * Budget de sortie du coffre-fort (13/12/2026, migration 118).
 *
 * Ce qui coûte chez MEGA, c'est la taille multipliée par le nombre de
 * téléchargements, pas le nombre de destinataires. On compte donc les octets
 * servis, sur 24 heures glissantes, à deux niveaux :
 *  - par fichier (blob) : arrête la vidéo devenue virale dans un grand groupe ;
 *  - par expéditeur : arrête celui qui diffuse beaucoup de fichiers. Celui qui
 *    garde un fichier reçu puis le repartage paie sur son propre budget.
 *
 * Le serveur ne voit pas passer les octets (adresses signées) : un
 * téléchargement est compté quand le serveur remet les adresses des blocs.
 * La même personne qui reprend le même contenu dans les 2 heures (adresses
 * expirées, ligne coupée, autre élément d'un lot) ne recompte pas.
 *
 * Un premier téléchargement dans la fenêtre passe toujours, même plus gros
 * que le budget : un réglage trop bas ne rend jamais un fichier illisible.
 *
 * Budget personnel (migration 119) : tout ce qu'un compte télécharge, ses
 * propres fichiers compris, au plus `egressPersonalQuotaFactor` fois l'espace
 * de son coffre. Ferme le dernier trou : un script qui rediffuse ailleurs les
 * fichiers de son propre coffre. Les téléchargements de ce qu'on a déposé
 * soi-même (`own`) n'entrent que dans ce budget-là.
 */

const { SafeboxError } = require('./errors');

const REPRISE_HEURES = 2;

/** Budget d'un fichier par 24 h, ou null sans limite. */
function fileEgressLimit(storedBytes, settings) {
  const facteur = Number(settings.egressFileFactor) || 0;
  if (facteur <= 0) return null;
  return Math.max(Number(settings.egressFileFloorBytes) || 0, facteur * Number(storedBytes));
}

/** Budget d'un expéditeur par 24 h, ou null sans limite. */
function senderEgressLimit(plus, settings) {
  const v = Number(plus ? settings.egressSenderDailyBytesPlus : settings.egressSenderDailyBytes) || 0;
  return v > 0 ? v : null;
}

/** Budget personnel par 24 h, ou null sans limite. */
function personalEgressLimit(quotaBytes, settings) {
  const facteur = Number(settings.egressPersonalQuotaFactor) || 0;
  const espace = Number(quotaBytes) || 0;
  return facteur > 0 && espace > 0 ? facteur * espace : null;
}

/**
 * Le téléchargement de `bytes` tient-il dans `limit`, vu `used` déjà sorti ?
 * Sinon, `retryAt` : la date où assez d'anciens téléchargements auront
 * quitté la fenêtre. `events` : [{ bytes, freesAt }] du plus ancien au plus
 * récent (freesAt = date du téléchargement + 24 h).
 * @returns {{ ok: true } | { ok: false, retryAt: Date | null }}
 */
function egressDecision({ used, bytes, limit, events = [] }) {
  if (limit == null || used <= 0 || used + bytes <= limit) return { ok: true };
  let reste = used;
  for (const e of events) {
    reste -= Number(e.bytes);
    if (reste <= 0 || reste + bytes <= limit) return { ok: false, retryAt: e.freesAt ? new Date(e.freesAt) : null };
  }
  return { ok: false, retryAt: null };
}

const absente = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR');
let avertie = false;

/**
 * La migration 119 est-elle passée (colonne `own`) ? Sans elle, la 118
 * continue de s'appliquer et le budget personnel attend. La réponse positive
 * est gardée ; la négative est revérifiée chaque minute : appliquer la
 * migration suffit, sans redémarrer.
 */
let colonneOwn = false;
let verifieeA = 0;
async function aLaMigration119(conn) {
  if (colonneOwn || Date.now() - verifieeA < 60_000) return colonneOwn;
  verifieeA = Date.now();
  const [[c]] = await conn.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress' AND COLUMN_NAME = 'own'`,
  );
  colonneOwn = Number(c.n) > 0;
  return colonneOwn;
}

/**
 * Compte un téléchargement, ou le refuse (429). À appeler dans une
 * transaction qui tient déjà le verrou de l'expéditeur (safebox_account) quand
 * `senderId` est donné, ou celui du compte qui télécharge pour son propre
 * fichier : deux demandes simultanées ne dépassent pas le budget.
 *
 * @param conn connexion de la transaction
 * @param p.alanyaID qui télécharge
 * @param p.blob { blob_id, stored_bytes }
 * @param p.senderId qui paie (expéditeur du partage) ; null pour une copie gardée ou son propre fichier
 * @param p.senderPlus l'expéditeur a-t-il Alanya Plus
 * @param p.shareId le partage, pour l'admin
 * @param p.own le compte télécharge ce qu'il a déposé lui-même
 * @param p.personalQuotaBytes l'espace du coffre de qui télécharge (budget personnel)
 * @returns {'counted' | 'free' | 'off'} off : migration 118 absente, ou 119
 *   absente pour son propre fichier
 */
async function chargeEgress(conn, {
  alanyaID, blob, senderId = null, senderPlus = false, shareId = null, settings,
  own = false, personalQuotaBytes = null,
}) {
  const blobId = Number(blob.blob_id);
  const bytes = Number(blob.stored_bytes);
  try {
    const m119 = await aLaMigration119(conn);
    // Avant la 119, son propre fichier ne se comptait pas : rien à noter.
    if (own && !m119) return 'off';
    const [deja] = await conn.query(
      `SELECT 1 FROM safebox_egress
        WHERE alanyaID = ? AND blob_id = ? AND created_at > DATE_SUB(NOW(), INTERVAL ${REPRISE_HEURES} HOUR) LIMIT 1`,
      [alanyaID, blobId],
    );
    if (deja.length) return 'free';

    if (!own) {
      await verifier(conn, {
        limit: fileEgressLimit(bytes, settings),
        bytes,
        // Ce qu'un propriétaire retélécharge chez lui n'use pas le budget du fichier.
        where: m119 ? 'blob_id = ? AND own = 0' : 'blob_id = ?',
        param: blobId,
        code: 'SAFEBOX_FILE_EGRESS_LIMIT',
        message: "Ce fichier a été très demandé aujourd'hui, réessayez plus tard",
      });
    }
    if (senderId != null && !own) {
      await verifier(conn, {
        limit: senderEgressLimit(senderPlus, settings),
        bytes,
        where: 'sender_id = ?',
        param: senderId,
        code: 'SAFEBOX_SENDER_EGRESS_LIMIT',
        message: "Les partages de cet expéditeur ont atteint leur limite du jour, réessayez plus tard",
        plus: senderPlus,
      });
    }
    if (m119) {
      await verifier(conn, {
        limit: personalEgressLimit(personalQuotaBytes, settings),
        bytes,
        where: 'alanyaID = ?',
        param: alanyaID,
        code: 'SAFEBOX_PERSONAL_EGRESS_LIMIT',
        message: "Vous avez beaucoup téléchargé aujourd'hui, réessayez plus tard",
      });
      await conn.query(
        'INSERT INTO safebox_egress (blob_id, alanyaID, sender_id, share_id, own, bytes) VALUES (?, ?, ?, ?, ?, ?)',
        [blobId, alanyaID, senderId, shareId, own ? 1 : 0, bytes],
      );
    } else {
      await conn.query(
        'INSERT INTO safebox_egress (blob_id, alanyaID, sender_id, share_id, bytes) VALUES (?, ?, ?, ?, ?)',
        [blobId, alanyaID, senderId, shareId, bytes],
      );
    }
    return 'counted';
  } catch (e) {
    if (!absente(e)) throw e;
    if (!avertie) {
      avertie = true;
      console.warn('[Coffre] migration 118_safebox_budget_sortie.sql absente : téléchargements sans limite');
    }
    return 'off';
  }
}

async function verifier(conn, { limit, bytes, where, param, code, message, plus }) {
  if (limit == null) return;
  const [[s]] = await conn.query(
    `SELECT COALESCE(SUM(bytes), 0) AS used FROM safebox_egress
      WHERE ${where} AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
    [param],
  );
  const used = Number(s.used);
  if (egressDecision({ used, bytes, limit }).ok) return;
  const [events] = await conn.query(
    `SELECT bytes, DATE_ADD(created_at, INTERVAL 24 HOUR) AS freesAt FROM safebox_egress
      WHERE ${where} AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)
      ORDER BY created_at, id LIMIT 20000`,
    [param],
  );
  const d = egressDecision({ used, bytes, limit, events });
  const extra = { limitBytes: limit, retryAt: d.retryAt ? d.retryAt.toISOString() : null };
  if (plus !== undefined) extra.senderPlus = Boolean(plus);
  throw new SafeboxError(code, 429, message, extra);
}

/** Pour les tests : oublier ce qu'on sait de la migration 119. */
function _oublierMigration() {
  colonneOwn = false;
  verifieeA = 0;
}

module.exports = {
  _oublierMigration,
  REPRISE_HEURES,
  fileEgressLimit,
  senderEgressLimit,
  personalEgressLimit,
  egressDecision,
  chargeEgress,
};
