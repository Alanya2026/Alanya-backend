/**
 * Les membres EN RETARD d'un groupe chiffré.
 *
 * Un groupe passe en chiffré dès qu'un membre à jour l'ouvre, sans attendre
 * les autres (`services/e2eeGroupe`, `motifNonActivable`). Les appareils d'une
 * application trop ancienne — pas de clés publiées, ou une capacité inférieure
 * à celle des groupes — ne savent ni ouvrir la clé du groupe ni déchiffrer un
 * message. Ils reçoivent donc, à la place de chaque message chiffré, un texte
 * de remplacement en clair qui leur dit de mettre à jour : c'est tout ce
 * qu'une application d'avant le chiffrement sait afficher.
 *
 * Le remplacement vaut pour les deux voies : le temps réel (une émission pour
 * les appareils à jour, une autre pour les autres) et les relectures
 * (historique, delta), par `utils/messageEnvelopes`, `attacheChiffre`.
 *
 * À la mise à jour, l'application reconnaît ces lignes à leur texte exact et
 * les redemande au serveur une fois la clé du groupe reçue : le texte
 * ci-dessous ne doit donc JAMAIS changer sans changer aussi
 * `kE2eeTexteRemplacement` côté Flutter.
 */
const pool = require('../config/db');
const { requeteAppareilsMessagerie } = require('./appareilsMessagerie');

/** Capacité qui sait lire un groupe chiffré (voir `services/e2eeGroupe`). */
const CAPACITE_GROUPES = 3;

/** Le texte servi à la place d'un message chiffré. Ne pas modifier : voir plus haut. */
const TEXTE_REMPLACEMENT = 'Message chiffré : mettez à jour Alanya pour le lire.';

/**
 * Le message tel qu'un appareil en retard doit le voir : un texte en clair,
 * sans média, sans citation, sans corps chiffré. `e2eeRemplace` le signale à
 * qui sait le lire ; les anciennes applications l'ignorent.
 */
function remplacement(message) {
  const m = { ...message };
  delete m.body;
  delete m.envelope;
  return {
    ...m,
    content: TEXTE_REMPLACEMENT,
    type: 0,
    mediaUrl: null,
    mediaName: null,
    mediaDuration: null,
    mediaSize: null,
    mediaPageCount: null,
    mediaThumb: null,
    replyToID: null,
    replyToContent: null,
    isViewOnce: 0,
    mentions: null,
    enc_version: 0,
    encVersion: 0,
    e2eeRemplace: 1,
  };
}

/**
 * Les appareils (de messagerie, non révoqués) de ces comptes qui savent lire
 * un groupe chiffré, avec leur compte. Un appareil absent est en retard.
 * @returns {Promise<Map<number, number>>} appareil → compte
 */
async function appareilsPrets(alanyaIDs, conn = pool) {
  const comptes = [...new Set((alanyaIDs || []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (comptes.length === 0) return new Map();
  const [rows] = await requeteAppareilsMessagerie(conn, 'query',
    `SELECT a.id, a.alanyaID
       FROM appareils a
       JOIN e2ee_device_keys k ON k.appareil_id = a.id
      WHERE a.alanyaID IN (?) AND a.revoked_at IS NULL AND k.capacite >= ? /*messagerie*/`,
    [comptes, CAPACITE_GROUPES],
  );
  return new Map(rows.map((r) => [Number(r.id), Number(r.alanyaID)]));
}

/** Capacité de cet appareil (null : pas de clés publiées, ou appareil inconnu). */
async function capaciteAppareil(appareilId, conn = pool) {
  if (!appareilId) return null;
  const [rows] = await conn.query(
    'SELECT capacite FROM e2ee_device_keys WHERE appareil_id = ?',
    [appareilId],
  );
  return rows.length > 0 && rows[0].capacite != null ? Number(rows[0].capacite) : null;
}

/**
 * Émet un message de groupe chiffré : le corps aux appareils à jour (salons
 * `appareil_<id>`), le texte de remplacement à tous les autres sockets des
 * mêmes comptes (`user_<id>` sauf les salons à jour) — y compris les sockets
 * sans appareil connu, d'avant l'enregistrement des appareils.
 *
 * @param {object} emetteur `io`, ou `socket` pour exclure la socket émettrice
 * @param {object} p
 * @param {number[]} p.comptes comptes destinataires
 * @param {Map<number, number>} p.prets appareils à jour (voir [appareilsPrets]) ;
 *   seuls ceux des [comptes] visés reçoivent le corps
 * @param {string} p.evenement `message:received`, `message:sent`…
 * @param {object} p.charge le message avec son `body`
 */
function emettreGroupeChiffre(emetteur, { comptes, prets, evenement, charge }) {
  if (!comptes || comptes.length === 0) return;
  const vises = new Set(comptes.map(Number));
  const salonsComptes = [...vises].map((c) => `user_${c}`);
  const salonsPrets = [...prets]
    .filter(([, compte]) => vises.has(compte))
    .map(([id]) => `appareil_${id}`);
  if (salonsPrets.length > 0) {
    emetteur.to(salonsPrets).emit(evenement, charge);
    emetteur.to(salonsComptes).except(salonsPrets).emit(evenement, remplacement(charge));
  } else {
    emetteur.to(salonsComptes).emit(evenement, remplacement(charge));
  }
}

module.exports = {
  CAPACITE_GROUPES,
  TEXTE_REMPLACEMENT,
  remplacement,
  appareilsPrets,
  capaciteAppareil,
  emettreGroupeChiffre,
};
