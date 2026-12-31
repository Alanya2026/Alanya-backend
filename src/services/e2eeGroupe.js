/**
 * Chiffrement de bout en bout des GROUPES : le trousseau.
 *
 * ── Le principe ──
 *
 * Un groupe chiffré a une clé AES-256 par VERSION, tirée au hasard par
 * l'appareil d'un administrateur. Le serveur ne voit jamais une clé : il
 *
 *  - numérote les versions (`conversation.cle_version`, `e2ee_cle_versions`),
 *    atomiquement, pour que deux administrateurs ne créent pas la même ;
 *  - garde une BOÎTE par appareil membre (`e2ee_boites`) : le trousseau entier
 *    scellé pour la clé d'identité de cet appareil (ECIES X25519 + AES-GCM,
 *    signé par l'appareil déposant). L'appareil la relit quand il veut, sans
 *    qu'un administrateur soit en ligne ;
 *  - refuse un message chiffré avec une version qui n'est pas la courante.
 *
 * Un message de groupe est chiffré UNE fois (voir `utils/messageEnvelopes`,
 * `normaliseChiffreGroupe`) : pas d'enveloppe, même corps pour tous.
 *
 * ── Qui peut quoi ──
 *
 *  - activer : n'importe quel membre. Le chiffrement d'un groupe est
 *    automatique, comme à deux : l'application du premier membre qui ouvre
 *    le groupe une fois tous les appareils prêts l'active et tire la clé ;
 *  - créer une version (changement de clé, exclusion) : un administrateur ;
 *  - déposer une boîte : un DISTRIBUTEUR (administrateur, ou membre qui a créé
 *    une version du trousseau — celui qui a activé) pour n'importe quel
 *    membre ; tout autre membre pour SES PROPRES autres appareils ;
 *  - lire une boîte : l'appareil à qui elle est adressée, tant que son compte
 *    est membre.
 *
 * Un membre qui part ou qui est exclu perd ses boîtes (`oublierMembre`).
 * L'exclusion est suivie, côté application, d'une nouvelle version : l'exclu
 * ne lit rien de ce qui suit, même avec une copie de la base.
 */

const pool = require('../config/db');
const { ACCOUNT_TYPE } = require('../constants/accountTypes');
const { peutActiver } = require('./e2eeSettingsService');
const { requeteAppareilsMessagerie } = require('../utils/appareilsMessagerie');

/** Un appareil lit les groupes chiffrés à partir de cette capacité. */
// Une seule valeur pour l'activation et pour le tri des appareils en retard.
const { CAPACITE_GROUPES } = require('../utils/groupeRetardataires');

/** Motifs de création d'une version. */
const MOTIFS = new Set(['ACTIVATION', 'EXCLUSION', 'MANUEL']);

/** Une boîte : trousseau entier scellé, quelques Ko au plus en pratique. */
const BOITE_MAX_OCTETS = 256 * 1024;
const BOITES_PAR_DEPOT_MAX = 1000;

/** Types de compte qui peuvent être dans un groupe chiffré. */
const TYPES_AUTORISES = new Set([ACCOUNT_TYPE.PERSONNEL]);

class GroupeRefus extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

async function lireGroupe(conversationID, alanyaID, conn = pool) {
  const [rows] = await conn.execute(
    `SELECT c.isGroup, c.e2ee_since, c.cle_version, p.role
       FROM conversation c
       LEFT JOIN conv_participants p ON p.conversID = c.conversID AND p.alanyaID = ?
      WHERE c.conversID = ?`,
    [alanyaID, conversationID],
  );
  const c = rows[0];
  // Inexistant et non-membre : même réponse, pour ne rien dire de qui est où.
  if (!c || c.role == null) {
    throw new GroupeRefus(404, 'NOT_A_MEMBER', 'Conversation introuvable ou non autorisée');
  }
  if (Number(c.isGroup) !== 1) {
    throw new GroupeRefus(409, 'PAS_UN_GROUPE', 'Cette conversation n\'est pas un groupe');
  }
  return {
    e2eeSince: c.e2ee_since,
    cleVersion: Number(c.cle_version) || 0,
    role: Number(c.role) || 0,
  };
}

async function membres(conversationID, conn = pool) {
  const [rows] = await conn.execute(
    `SELECT p.alanyaID, p.role, u.account_type AS accountType
       FROM conv_participants p
       JOIN users u ON u.alanyaID = p.alanyaID
      WHERE p.conversID = ?`,
    [conversationID],
  );
  return rows;
}

/**
 * Les appareils actifs de tous les membres, avec leur clé d'identité : ceux à
 * qui l'administrateur scelle une boîte.
 */
async function appareilsDesMembres(conversationID, conn = pool) {
  // Sans les Coffres de bureau : pas de boîte pour qui ne lit aucun message.
  const [rows] = await requeteAppareilsMessagerie(conn, 'query',
    `SELECT a.id AS appareilId, a.alanyaID, k.identity_key, k.capacite,
            b.version_max AS versionBoite
       FROM conv_participants p
       JOIN appareils a ON a.alanyaID = p.alanyaID AND a.revoked_at IS NULL /*messagerie*/
       LEFT JOIN e2ee_device_keys k ON k.appareil_id = a.id
       LEFT JOIN e2ee_boites b ON b.conversID = p.conversID AND b.appareil_id = a.id
      WHERE p.conversID = ?`,
    [conversationID],
  );
  return rows.map((r) => ({
    appareilId: Number(r.appareilId),
    alanyaID: Number(r.alanyaID),
    identityKey: r.identity_key ? r.identity_key.toString('base64') : null,
    capacite: r.capacite == null ? null : Number(r.capacite),
    // Version la plus haute déposée pour cet appareil (0 = aucune boîte) :
    // l'administrateur dépose pour ceux qui sont en retard.
    versionBoite: r.versionBoite == null ? 0 : Number(r.versionBoite),
  }));
}

/**
 * Motif pour lequel ce compte ne sait pas encore lire un groupe chiffré, ou
 * null s'il est prêt : au moins un appareil de messagerie, et tous avec des
 * clés publiées à la capacité des groupes.
 */
function motifCompteNonPret(alanyaID, appareils) {
  const siens = appareils.filter((a) => a.alanyaID === Number(alanyaID));
  if (siens.length === 0) return 'AUCUN_APPAREIL';
  if (siens.some((a) => a.capacite == null || !a.identityKey)) return 'APPAREIL_SANS_CLES';
  if (siens.some((a) => a.capacite < CAPACITE_GROUPES)) return 'CAPACITE_INSUFFISANTE';
  return null;
}

/**
 * La règle d'activation, sans base. Rend le premier motif de refus ou null.
 *
 * Tout membre peut activer (chiffrement automatique) : `role` n'y joue plus.
 * Les membres EN RETARD (application trop ancienne) n'empêchent plus rien :
 * ils reçoivent un texte de remplacement à la place des messages chiffrés,
 * ne peuvent plus écrire en clair dans le groupe, et reçoivent la clé à leur
 * mise à jour (voir `utils/groupeRetardataires`). Seul compte celui qui active
 * — [activateur] — : c'est son appareil qui tire la première clé et la sert
 * aux autres, il doit donc être prêt. Sans [activateur], il faut au moins un
 * membre prêt.
 *
 * Les comptes non personnels (entreprise, officiel) restent un refus : ils
 * écrivent depuis des outils qui ne chiffrent pas.
 */
function motifNonActivable({ membres: liste, appareils, activateur = null }) {
  if (!liste || liste.length < 2) return 'PAS_ASSEZ_DE_MEMBRES';
  for (const m of liste) {
    if (!TYPES_AUTORISES.has(Number(m.accountType ?? ACCOUNT_TYPE.PERSONNEL))) {
      return 'COMPTE_NON_PERSONNEL';
    }
  }
  if (activateur != null) return motifCompteNonPret(activateur, appareils);
  const motifs = liste.map((m) => motifCompteNonPret(m.alanyaID, appareils));
  return motifs.includes(null) ? null : motifs[0];
}

/**
 * Ce membre peut-il déposer la clé pour les AUTRES membres ? Un administrateur,
 * ou celui qui a créé une version du trousseau : sans lui, un groupe activé
 * par un simple membre ne recevrait sa clé de personne.
 */
async function peutDistribuer(conversationID, alanyaID, role, conn = pool) {
  if (role >= 1) return true;
  const [rows] = await conn.execute(
    'SELECT 1 FROM e2ee_cle_versions WHERE conversID = ? AND cree_par = ? LIMIT 1',
    [conversationID, alanyaID],
  );
  return rows.length > 0;
}

/** État du groupe pour un membre : version, rôle, appareils à qui sceller. */
async function etat(conversationID, alanyaID) {
  const g = await lireGroupe(conversationID, alanyaID);
  const appareils = await appareilsDesMembres(conversationID);
  const liste = await membres(conversationID);
  return {
    conversationID: Number(conversationID),
    e2eeSince: g.e2eeSince,
    cleVersion: g.cleVersion,
    monRole: g.role,
    peutDistribuer: g.e2eeSince ? await peutDistribuer(conversationID, alanyaID, g.role) : false,
    membres: liste.map((m) => ({ alanyaID: Number(m.alanyaID), role: Number(m.role) || 0 })),
    appareils,
    activable: g.e2eeSince ? null : motifNonActivable({ membres: liste, appareils, activateur: alanyaID }),
  };
}

function prevenir(io, comptes, evenement, charge) {
  if (!io || comptes.length === 0) return;
  io.to(comptes.map((c) => `user_${c}`)).emit(evenement, charge);
}

/**
 * Un appareil vient de publier des clés qui lisent les groupes — souvent un
 * membre en retard qui a enfin mis à jour (`utils/groupeRetardataires`).
 * Pour chaque groupe chiffré de son compte où il n'a pas la boîte de la
 * version courante, prévient ceux qui peuvent la lui déposer : les
 * administrateurs, les créateurs d'une version, et ses propres comptes (un
 * autre de ses appareils sert les siens). Leur application dépose aussitôt
 * (`e2ee:boite-attendue` → `distribuerTrousseau`), sans attendre qu'ils
 * rouvrent le groupe. Rend le nombre de groupes signalés ; jamais d'erreur
 * levée (au pire, la boîte viendra à la prochaine ouverture du groupe).
 */
async function demanderBoites(io, alanyaID, appareilId, conn = pool) {
  if (!io || !alanyaID || !appareilId) return 0;
  try {
    const [groupes] = await conn.query(
      `SELECT c.conversID
         FROM conv_participants p
         JOIN conversation c ON c.conversID = p.conversID
         LEFT JOIN e2ee_boites b ON b.conversID = c.conversID AND b.appareil_id = ?
        WHERE p.alanyaID = ? AND c.isGroup = 1 AND c.e2ee_since IS NOT NULL
          AND (b.version_max IS NULL OR b.version_max < c.cle_version)`,
      [appareilId, alanyaID],
    );
    for (const { conversID } of groupes) {
      const [distributeurs] = await conn.query(
        `SELECT alanyaID FROM conv_participants WHERE conversID = ? AND role >= 1
         UNION
         SELECT v.cree_par FROM e2ee_cle_versions v
           JOIN conv_participants p ON p.conversID = v.conversID AND p.alanyaID = v.cree_par
          WHERE v.conversID = ?`,
        [conversID, conversID],
      );
      const comptes = [...new Set([Number(alanyaID), ...distributeurs.map((d) => Number(d.alanyaID))])];
      prevenir(io, comptes, 'e2ee:boite-attendue', {
        conversationID: Number(conversID),
        appareilId: Number(appareilId),
      });
    }
    return groupes.length;
  } catch (e) {
    console.warn('[E2EE] demande de boîtes :', e.message);
    return 0;
  }
}

/**
 * Active le chiffrement du groupe et crée la version 1. Définitif.
 * L'appareil de l'administrateur tire ensuite K1 et dépose les boîtes.
 */
async function activer(conversationID, alanyaID, appareilId, { io = null } = {}) {
  const g = await lireGroupe(conversationID, alanyaID);
  if (g.e2eeSince) return { ...(await etat(conversationID, alanyaID)), cree: false };

  const liste = await membres(conversationID);
  const appareils = await appareilsDesMembres(conversationID);
  const motif = motifNonActivable({ membres: liste, appareils, activateur: alanyaID });
  if (motif) {
    throw new GroupeRefus(409, 'E2EE_NON_ACTIVABLE', 'Le groupe ne peut pas être chiffré', { motif });
  }
  const comptes = liste.map((m) => Number(m.alanyaID));
  if (!(await peutActiver(...comptes))) {
    throw new GroupeRefus(409, 'E2EE_NON_ACTIVABLE', 'Le groupe ne peut pas être chiffré',
      { motif: 'HORS_COHORTE' });
  }

  const conn = await pool.getConnection();
  let active = false;
  try {
    await conn.beginTransaction();
    const [maj] = await conn.execute(
      `UPDATE conversation SET e2ee_since = NOW(), cle_version = 1
        WHERE conversID = ? AND e2ee_since IS NULL`,
      [conversationID],
    );
    if (maj.affectedRows > 0) {
      await conn.execute(
        `INSERT INTO e2ee_cle_versions (conversID, version, cree_par, cree_par_appareil, motif)
         VALUES (?, 1, ?, ?, 'ACTIVATION')`,
        [conversationID, alanyaID, appareilId],
      );
      active = true;
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }

  // `cree` : CET appel a activé. Seul cet appareil tire la clé v1 ; un
  // second administrateur arrivé au même instant attend sa boîte.
  const r = { ...(await etat(conversationID, alanyaID)), cree: active };
  if (active) {
    console.log(`[E2EE] groupe ${conversationID} passé en chiffré par ${alanyaID}`);
    prevenir(io, comptes, 'conversation:e2ee', {
      conversationID: Number(conversationID),
      e2eeSince: r.e2eeSince,
      cleVersion: 1,
    });
  }
  return r;
}

/**
 * Réserve la version suivante. `attendue` est la version que l'appelant croit
 * courante : si quelqu'un l'a devancé, refus 409 avec la version réelle.
 */
async function nouvelleVersion(conversationID, alanyaID, appareilId, { attendue, motif }, { io = null } = {}) {
  if (!MOTIFS.has(motif) || motif === 'ACTIVATION') {
    throw new GroupeRefus(400, 'VALIDATION_FAILED', 'motif doit valoir EXCLUSION ou MANUEL');
  }
  const g = await lireGroupe(conversationID, alanyaID);
  if (!g.e2eeSince) throw new GroupeRefus(409, 'E2EE_CONVERSATION_NON_CHIFFREE', 'Groupe non chiffré');
  if (g.role < 1) throw new GroupeRefus(403, 'PAS_ADMINISTRATEUR', 'Réservé aux administrateurs');

  const conn = await pool.getConnection();
  let version;
  try {
    await conn.beginTransaction();
    const [maj] = await conn.execute(
      'UPDATE conversation SET cle_version = cle_version + 1 WHERE conversID = ? AND cle_version = ?',
      [conversationID, Number(attendue)],
    );
    if (maj.affectedRows === 0) {
      await conn.rollback();
      const [[c]] = await pool.execute('SELECT cle_version FROM conversation WHERE conversID = ?', [conversationID]);
      throw new GroupeRefus(409, 'E2EE_CLE_VERSION', 'La version a changé',
        { courante: Number(c.cle_version) });
    }
    version = Number(attendue) + 1;
    await conn.execute(
      `INSERT INTO e2ee_cle_versions (conversID, version, cree_par, cree_par_appareil, motif)
       VALUES (?, ?, ?, ?, ?)`,
      [conversationID, version, alanyaID, appareilId, motif],
    );
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }

  const comptes = (await membres(conversationID)).map((m) => Number(m.alanyaID));
  prevenir(io, comptes, 'e2ee:cle-version', {
    conversationID: Number(conversationID), version, motif,
  });
  return { version };
}

/**
 * Dépose des boîtes. Chaque boîte vise un appareil actif d'un membre actuel ;
 * une boîte plus ancienne (`versionMax` inférieur) ne remplace jamais une
 * plus récente.
 */
async function deposerBoites(conversationID, alanyaID, appareilId, boites, { io = null } = {}) {
  if (!Array.isArray(boites) || boites.length === 0) {
    throw new GroupeRefus(400, 'VALIDATION_FAILED', 'boites requis');
  }
  if (boites.length > BOITES_PAR_DEPOT_MAX) {
    throw new GroupeRefus(400, 'VALIDATION_FAILED', `au plus ${BOITES_PAR_DEPOT_MAX} boîtes par dépôt`);
  }
  const g = await lireGroupe(conversationID, alanyaID);
  if (!g.e2eeSince) throw new GroupeRefus(409, 'E2EE_CONVERSATION_NON_CHIFFREE', 'Groupe non chiffré');

  const appareils = new Map(
    (await appareilsDesMembres(conversationID)).map((a) => [a.appareilId, a]),
  );
  const distributeur = await peutDistribuer(conversationID, alanyaID, g.role);
  const propres = boites.map((b, i) => {
    const cible = appareils.get(Number(b && b.appareilId));
    if (!cible) {
      throw new GroupeRefus(409, 'E2EE_APPAREILS_CHANGES',
        `boites[${i}] : appareil qui n'est pas celui d'un membre`);
    }
    // Un simple membre ne sert que ses propres autres appareils.
    if (!distributeur && cible.alanyaID !== Number(alanyaID)) {
      throw new GroupeRefus(403, 'PAS_ADMINISTRATEUR',
        'Seul un administrateur distribue la clé aux autres membres');
    }
    const corps = typeof b.corps === 'string' ? b.corps : '';
    if (corps.length === 0 || corps.length > BOITE_MAX_OCTETS) {
      throw new GroupeRefus(400, 'VALIDATION_FAILED', `boites[${i}].corps invalide`);
    }
    const versionMax = Number(b.versionMax);
    if (!Number.isInteger(versionMax) || versionMax < 1 || versionMax > g.cleVersion) {
      throw new GroupeRefus(400, 'VALIDATION_FAILED', `boites[${i}].versionMax invalide`);
    }
    return { cible, corps, versionMax };
  });

  const place = [];
  const params = [];
  for (const p of propres) {
    place.push('(?, ?, ?, ?, ?, ?, ?)');
    params.push(conversationID, p.cible.appareilId, p.cible.alanyaID, alanyaID, appareilId,
      p.versionMax, p.corps);
  }
  await pool.query(
    `INSERT INTO e2ee_boites
       (conversID, appareil_id, alanyaID, deposant, deposant_appareil, version_max, corps)
     VALUES ${place.join(', ')}
     ON DUPLICATE KEY UPDATE
       deposant          = IF(VALUES(version_max) >= version_max, VALUES(deposant), deposant),
       deposant_appareil = IF(VALUES(version_max) >= version_max, VALUES(deposant_appareil), deposant_appareil),
       corps             = IF(VALUES(version_max) >= version_max, VALUES(corps), corps),
       version_max       = GREATEST(version_max, VALUES(version_max))`,
    params,
  );

  const comptes = [...new Set(propres.map((p) => p.cible.alanyaID))];
  prevenir(io, comptes, 'e2ee:boite', { conversationID: Number(conversationID) });
  return { deposees: propres.length };
}

/**
 * Les boîtes de CET appareil, pour un groupe ou pour tous ses groupes. Avec
 * la clé d'identité du déposant, qui vérifie la signature de la boîte.
 */
async function mesBoites(appareilId, alanyaID, conversationID = null) {
  const params = [alanyaID, appareilId];
  let filtre = '';
  if (conversationID) {
    filtre = ' AND b.conversID = ?';
    params.push(conversationID);
  }
  const [rows] = await pool.execute(
    `SELECT b.conversID, b.deposant, b.deposant_appareil, b.version_max, b.corps,
            c.cle_version, k.identity_key AS deposant_identite
       FROM e2ee_boites b
       JOIN conv_participants p ON p.conversID = b.conversID AND p.alanyaID = ?
       JOIN conversation c ON c.conversID = b.conversID
       LEFT JOIN e2ee_device_keys k ON k.appareil_id = b.deposant_appareil
      WHERE b.appareil_id = ?${filtre}`,
    params,
  );
  return rows.map((r) => ({
    conversationID: Number(r.conversID),
    deposant: Number(r.deposant),
    deposantAppareil: Number(r.deposant_appareil),
    deposantIdentite: r.deposant_identite ? r.deposant_identite.toString('base64') : null,
    versionMax: Number(r.version_max),
    cleVersion: Number(r.cle_version),
    corps: r.corps,
  }));
}

/** Départ ou exclusion : les boîtes de ce membre disparaissent. */
async function oublierMembre(conversationID, alanyaID, conn = pool) {
  try {
    await conn.execute('DELETE FROM e2ee_boites WHERE conversID = ? AND alanyaID = ?',
      [conversationID, alanyaID]);
  } catch (e) {
    // Migration 120 absente : rien à oublier.
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
}

/**
 * Contrôle d'un envoi chiffré dans un fil. Rend `null` ou un refus
 * `{ code, message, details? }`.
 *
 *  - groupe chiffré : le corps doit être un corps de GROUPE, à la version
 *    courante ;
 *  - conversation à deux : jamais un corps de groupe.
 */
async function refusChiffreGroupe(conversationID, chiffre, conn = pool) {
  if (!chiffre) return null;
  let c;
  try {
    const [rows] = await conn.execute(
      'SELECT isGroup, cle_version FROM conversation WHERE conversID = ?',
      [conversationID],
    );
    c = rows[0];
  } catch (e) {
    if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
    // Migration 120 absente : aucun groupe chiffré n'existe.
    return chiffre.groupe
      ? { code: 'E2EE_CONVERSATION_NON_CHIFFREE', message: 'Groupe non chiffré' }
      : null;
  }
  if (!c) return null;
  const estGroupe = Number(c.isGroup) === 1;
  if (!estGroupe) {
    return chiffre.groupe
      ? { code: 'PAS_UN_GROUPE', message: 'Corps de groupe dans une conversation à deux' }
      : null;
  }
  if (!chiffre.groupe) {
    return { code: 'E2EE_FORMAT_GROUPE', message: 'Un groupe chiffré n\'accepte que le format de groupe' };
  }
  const courante = Number(c.cle_version) || 0;
  if (chiffre.groupe.version !== courante) {
    return {
      code: 'E2EE_CLE_VERSION',
      message: 'La clé du groupe a changé : chiffrer à nouveau',
      details: { conversationID: Number(conversationID), courante },
    };
  }
  return null;
}

/**
 * Message d'un ajout refusé : le nouveau membre ne pourrait rien lire.
 * Un ou plusieurs comptes ajoutés par un membre ; soi-même par un lien.
 */
const MESSAGE_MISE_A_JOUR = {
  un: 'Ce membre doit d\'abord mettre à jour AlanyaBox',
  plusieurs: 'Ces membres doivent d\'abord mettre à jour AlanyaBox',
  soi: 'Mettez d\'abord à jour AlanyaBox pour rejoindre ce groupe',
};

/**
 * Parmi ces comptes, ceux qui ne pourraient PAS lire ce groupe s'il est
 * chiffré : aucun appareil de messagerie actif, ou un appareil sans clés ou
 * d'une capacité inférieure aux groupes. Les ajouter, c'est leur faire voir
 * des bulles illisibles sans qu'aucun écran ne leur dise pourquoi — leur
 * ancienne application ne sait pas l'expliquer. Le serveur refuse donc avant.
 *
 * Groupe en clair : `[]`, rien à vérifier (il ne passera en chiffré que
 * lorsque tous ses membres seront prêts). Coffres de bureau ignorés.
 */
async function comptesPasPretsPourGroupe(conversationID, alanyaIDs, conn = pool) {
  const comptes = [...new Set((alanyaIDs || []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (comptes.length === 0) return [];
  let conv;
  try {
    const [rows] = await conn.execute(
      'SELECT isGroup, e2ee_since FROM conversation WHERE conversID = ?',
      [conversationID],
    );
    conv = rows[0];
  } catch (e) {
    if (e && e.code === 'ER_BAD_FIELD_ERROR') return []; // migration 104 absente
    throw e;
  }
  if (!conv || Number(conv.isGroup) !== 1 || !conv.e2ee_since) return [];

  const [appareils] = await requeteAppareilsMessagerie(conn, 'query',
    `SELECT a.alanyaID, k.capacite
       FROM appareils a
       LEFT JOIN e2ee_device_keys k ON k.appareil_id = a.id
      WHERE a.alanyaID IN (?) AND a.revoked_at IS NULL /*messagerie*/`,
    [comptes],
  );
  return comptes.filter((c) => {
    const siens = appareils.filter((a) => Number(a.alanyaID) === c);
    return siens.length === 0
      || siens.some((a) => a.capacite == null || Number(a.capacite) < CAPACITE_GROUPES);
  });
}

module.exports = {
  CAPACITE_GROUPES,
  demanderBoites,
  MESSAGE_MISE_A_JOUR,
  comptesPasPretsPourGroupe,
  GroupeRefus,
  motifNonActivable,
  peutDistribuer,
  etat,
  activer,
  nouvelleVersion,
  deposerBoites,
  mesBoites,
  oublierMembre,
  refusChiffreGroupe,
};
