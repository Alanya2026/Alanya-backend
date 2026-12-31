/**
 * Coffre-fort (`safebox`) — dossiers, envois, téléchargements, corbeille.
 *
 * Conception : docs/conception/coffre-fort.html (version 4). Lot 1 : le
 * backend du coffre d'un inscrit. Le partage de gros fichiers (lot 3) et
 * l'espace d'Alanya Plus (lot 4) viendront s'y brancher.
 *
 * Le serveur ne voit passer aucun octet de fichier. Il réserve l'espace, signe
 * les adresses de blocs, vérifie chez MEGA que tout est arrivé, et garde la
 * clé du fichier sous SAFEBOX_KEY.
 *
 * Tout ce qui est appelé de l'extérieur prend l'identifiant du compte en
 * premier : chaque requête SQL filtre sur lui. Un identifiant de dossier ou de
 * fichier d'un autre compte répond « introuvable », jamais « interdit » — ne
 * pas révéler qu'il existe.
 */

const crypto = require('crypto');
const pool = require('../../config/db');
const C = require('../../constants/safebox');
const R = require('./rules');
const { SafeboxError } = require('./errors');
const { keyConfigured, wrapFileKey, unwrapFileKey, accountTag, sourceFingerprint } = require('./keys');
const { defaultStorage, providerMark, providerOf } = require('./storage');
const { chooseProvider, needsUsage, providerUsage } = require('./providers');
const { getSafeboxSettings } = require('./settings');
const { collectOrphans } = require('./purge');
const { decryptPreview, imageMime } = require('./cipher');
const { createPlusSpace } = require('./plusSpace');
const {
  chargeEgress, newEgressEffects, applyEgressEffects, egressSummary, usageReport, shareDownloadsLimit, doualaDay,
  monthlyEgressLimit,
} = require('./egress');

const introuvable = () => new SafeboxError('SAFEBOX_NOT_FOUND', 404, 'Introuvable');
const taille = (b) => Number(b.stored_bytes) + Number(b.preview_bytes);

/**
 * Alertes de téléchargement du mois (80 % et 100 %, 21/12/2026) : une
 * notification au texte composé par le serveur, comme celles de
 * l'abonnement ; un appui ouvre le coffre. Chargé à la demande.
 */
/**
 * La période d'abonnement en cours (offre, fin de la chaîne de périodes,
 * renouvellement automatique) et l'exemption de l'équipe, lues dans les droits
 * de l'abonnement. Chargé à la demande ; null si l'abonnement est absent.
 */
async function abonnementParDefaut(alanyaID) {
  const { entitlementsOrNull } = require('../billing/entitlements');
  const e = await entitlementsOrNull(alanyaID);
  if (!e) return null;
  // Une période payée pas encore commencée (code pris pendant la période de
  // grâce) compte aussi : son espace est déjà donné (plusSpace.js).
  const p = e.period ?? e.upcoming ?? null;
  return {
    plan: p?.plan ?? null,
    endsAt: p?.endsAt ?? null,
    autoRenew: Boolean(p?.autoRenew),
    exempt: Boolean(e.exempt),
  };
}

async function notifierParDefaut(alanyaID, { type, title, body }) {
  const { sendToUser } = require('../notificationService');
  const { buildBillingPayload } = require('../../notifications/notificationContract');
  await sendToUser(alanyaID, buildBillingPayload({ type, title, body, deeplink: 'alanya://safebox' }));
}

/**
 * Le coffre accepte-t-il du nouveau contenu de ce compte ? (lot 4, 31/12/2026)
 *
 * Même règle que l'envoi de messages, sans la recopier : le verrou de
 * l'émission (billing/outgoingGate.js, `outgoingDecision`). Oui pendant
 * Découverte (3 mois après l'inscription, jamais avant la fin de la grâce),
 * avec un abonnement en cours, pour l'équipe et le compte officiel, et hors
 * régime essai ; ensuite, sans abonnement, le coffre est en lecture seule.
 * Ce verrou s'ouvre en cas de panne : un abonné n'est jamais bloqué faute de
 * calcul. Chargé à la demande.
 */
async function ajoutParDefaut(alanyaID) {
  const { checkOutgoing } = require('../billing/outgoingGate');
  return (await checkOutgoing(alanyaID)).allowed;
}

/**
 * Refus d'un ajout au coffre en lecture seule (CGU §3 : les fichiers restent
 * consultables et téléchargeables, il faut un abonnement pour en ajouter).
 * `SUBSCRIPTION_REQUIRED`, que les applications déjà installées traduisent
 * « réservé aux abonnés » ; `feature` dit que c'est le coffre.
 */
const lectureSeule = () => new SafeboxError(
  'SUBSCRIPTION_REQUIRED',
  403,
  'Coffre-fort en lecture seule : il faut un abonnement pour y ajouter des fichiers',
  { feature: 'safebox_write' },
);

function createSafeboxService({
  db = pool,
  getStorage = () => defaultStorage(),
  env = process.env,
  getSettings = getSafeboxSettings,
  trashDays = async () => (await require('../purgeRegistry').resolveOptions('safebox')).trashDays,
  spaceFor = null,
  notify = process.env.NODE_ENV === 'test' ? null : notifierParDefaut,
  subscriptionOf = abonnementParDefaut,
  canAdd = ajoutParDefaut,
} = {}) {
  const espace = spaceFor || createPlusSpace({ db }).spaceFor;

  /** Le stockage, ou 503 tant que MEGA S4 et SAFEBOX_KEY ne sont pas configurés. */
  function ready() {
    const storage = keyConfigured(env) ? getStorage() : null;
    if (!storage) throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Coffre-fort indisponible');
    return storage;
  }

  /**
   * Espace du compte et plus gros fichier permis : l'espace de base, ou celui
   * du plan Alanya Plus en phase payante (lot 4, `plusSpace.js`).
   */
  async function quotaFor(alanyaID, settings) {
    return (await espace(alanyaID, settings)).quotaBytes;
  }

  async function maxFileFor(alanyaID, settings) {
    return (await espace(alanyaID, settings)).maxFileBytes;
  }

  /**
   * Préfixe d'un nouveau blob, chez le fournisseur choisi par l'administration
   * (providers.js) : `u/…` chez MEGA, `r2:u/…` chez Cloudflare.
   */
  async function nouveauPrefixe(alanyaID, addBytes, settings, storage) {
    const r2Ready = typeof storage.configured === 'function' && storage.configured('r2');
    let usage;
    if (needsUsage(settings)) {
      const u = await providerUsage(db);
      usage = { mega: u.mega.bytes, r2: u.r2.bytes };
    }
    const p = chooseProvider({ alanyaID, addBytes, settings, r2Ready, usage });
    return `${providerMark(p)}u/${accountTag(alanyaID, env)}/${crypto.randomUUID()}/`;
  }

  async function tx(fn) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  }

  const doublon = (e) => e && e.code === 'ER_DUP_ENTRY';

  /**
   * La migration 108 (six dossiers) doit être passée : sans elle, l'insertion
   * des racines « photos » et « partager » créerait des lignes vides (INSERT
   * IGNORE sur un ENUM qui ne les connaît pas) et le type « photos » serait
   * refusé. Le coffre répond alors « indisponible » sans rien écrire. Seule la
   * réponse positive est gardée : appliquer la migration suffit, sans
   * redémarrer.
   */
  let sixDossiers = false;
  /**
   * Les racines de ce serveur : avec Musique une fois la migration 130
   * appliquée, avec Reçus une fois la 133 (l'ordre de déploiement est
   * indifférent). Seule la réponse complète est gardée : appliquer la
   * migration suffit, sans redémarrer.
   */
  let racinesCompletes = false;
  async function racinesConnues() {
    if (racinesCompletes) return C.ROOTS;
    const [[c]] = await db.query(
      `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_folder' AND COLUMN_NAME = 'root'`,
    );
    const type = String(c?.t ?? '');
    racinesCompletes = type.includes(`'${C.RECEIVED_ROOT}'`);
    if (racinesCompletes) return C.ROOTS;
    return type.includes(`'${C.MUSIC_ROOT}'`) ? C.ROOTS_SANS_RECUS : C.ROOTS_SANS_MUSIQUE;
  }

  /** La migration 133 (Reçus, sous-dossiers des envois) est-elle passée ? */
  const avecRecus = async () => (await racinesConnues()).includes(C.RECEIVED_ROOT);

  /**
   * Le classement d'un dossier, du plus grand au plus petit : le numéro du
   * fichier, ou la clé posée quand une liste se garde en plusieurs fois
   * (migration 134 ; sans elle, le numéro seul).
   */
  let ordreConnu = false;
  async function cleDeTri() {
    if (!ordreConnu) {
      const [[c]] = await db.query(
        `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_file' AND COLUMN_NAME = 'sort_key'`,
      );
      ordreConnu = Number(c?.n) > 0;
    }
    return ordreConnu ? 'COALESCE(f.sort_key, f.id)' : 'f.id';
  }

  async function assertSixDossiers() {
    if (sixDossiers) return;
    const [[c]] = await db.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_folder' AND COLUMN_NAME = 'root'
          AND COLUMN_TYPE LIKE '%''partager''%'`,
    );
    if (!Number(c.n)) {
      console.error('[Coffre] migration 108_safebox_six_dossiers.sql absente : coffre indisponible');
      throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Coffre-fort indisponible');
    }
    sixDossiers = true;
  }

  // ── Compte et dossiers racines ───────────────────────────────────────────

  /**
   * Ouvre le coffre à sa première visite : la ligne du compte et les six
   * racines. Un coffre ouvert avant le 24/10/2026 reçoit ici « albums » et
   * « partager » à sa visite suivante.
   */
  async function ensureAccount(alanyaID) {
    await assertSixDossiers();
    await db.query('INSERT IGNORE INTO safebox_account (alanyaID) VALUES (?)', [alanyaID]);
    const lire = async () => {
      const [rows] = await db.query(
        'SELECT id, root, path FROM safebox_folder WHERE alanyaID = ? AND parent_id IS NULL',
        [alanyaID],
      );
      return rows;
    };
    const connues = await racinesConnues();
    let racines = await lire();
    if (racines.length < connues.length || racines.some((r) => !r.path)) {
      for (const root of connues) {
        if (racines.some((r) => r.root === root)) continue;
        // Unique (alanyaID, root_slot) : deux premières visites simultanées
        // n'en créent qu'une.
        await db.query(
          'INSERT IGNORE INTO safebox_folder (alanyaID, root, root_slot, depth) VALUES (?, ?, ?, 0)',
          [alanyaID, root, root],
        );
      }
      await db.query(
        "UPDATE safebox_folder SET path = CONCAT('/', id, '/') WHERE alanyaID = ? AND parent_id IS NULL AND path = ''",
        [alanyaID],
      );
      racines = await lire();
    }
    const parRacine = {};
    for (const r of racines) parRacine[r.root] = { id: Number(r.id), path: r.path };
    return parRacine;
  }

  /**
   * Ce que le coffre occupe. Un même contenu à plusieurs endroits (Photos et
   * un album, décision du 24/10/2026) ne compte qu'une fois : on somme les
   * blobs distincts du compte. La corbeille ne compte que les blobs dont tous
   * les exemplaires y sont, ce que la vider libérerait.
   *
   * Taille d'origine (21/12/2026) : `originalBytes`, ce que le coffre
   * occuperait si tout était gardé en original. Un blob compressé y compte
   * pour sa taille + ce que la compression a fait gagner (`original_bytes` du
   * fichier − `plain_bytes` du blob) ; un fichier envoyé tel quel n'a pas
   * d'`original_bytes` (le PC, une photo déjà légère) : rien gagné. `savings`
   * ne porte que sur les blobs compressés prêts, pour estimer ce que l'espace
   * libre contiendrait en originaux (rapport originalBytes / storedBytes).
   */
  async function usageOf(conn, alanyaID) {
    const [[u]] = await conn.query(
      `SELECT COALESCE(SUM(t), 0) AS used,
              COALESCE(SUM(IF(en_cours, t, 0)), 0) AS pending,
              COALESCE(SUM(IF(tout_jete, t, 0)), 0) AS trash,
              COALESCE(SUM(gain), 0) AS gain,
              COALESCE(SUM(IF(gain > 0 AND pret, t, 0)), 0) AS compresse,
              COALESCE(SUM(IF(gain > 0 AND pret, gain, 0)), 0) AS gain_pret
         FROM (SELECT b.stored_bytes + b.preview_bytes AS t,
                      b.status = 'pending' AS en_cours,
                      b.status = 'ready' AS pret,
                      MIN(f.trashed_at IS NOT NULL) AS tout_jete,
                      GREATEST(0, COALESCE(MAX(f.original_bytes), 0) - b.plain_bytes) AS gain
                 FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
                WHERE f.alanyaID = ?
                GROUP BY b.id) x`,
      [alanyaID],
    );
    let notes = { used: 0, pending: 0, trash: 0 };
    try {
      // Audios des commentaires de photos (migration 107) : ils comptent aussi.
      const [[n]] = await conn.query(
        `SELECT COALESCE(SUM(n.audio_bytes), 0) AS used,
                COALESCE(SUM(IF(n.audio_status = 'pending', n.audio_bytes, 0)), 0) AS pending,
                COALESCE(SUM(IF(f.trashed_at IS NOT NULL, n.audio_bytes, 0)), 0) AS trash
           FROM safebox_note n JOIN safebox_file f ON f.id = n.file_id
          WHERE f.alanyaID = ? AND n.audio_prefix IS NOT NULL`,
        [alanyaID],
      );
      notes = { used: Number(n.used), pending: Number(n.pending), trash: Number(n.trash) };
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    const usedBytes = Number(u.used) + notes.used;
    return {
      usedBytes,
      pendingBytes: Number(u.pending) + notes.pending,
      trashBytes: Number(u.trash) + notes.trash,
      originalBytes: usedBytes + Number(u.gain),
      savings: {
        storedBytes: Number(u.compresse),
        originalBytes: Number(u.compresse) + Number(u.gain_pret),
      },
    };
  }

  /** `GET /api/safebox` — l'espace, les dossiers racines, les limites. */
  async function overview(alanyaID) {
    ready();
    const settings = await getSettings();
    const racines = await ensureAccount(alanyaID);
    const connues = await racinesConnues();
    const usage = await usageOf(db, alanyaID);
    // Par racine, chaque contenu une fois : dans la première racine où il se
    // trouve, dans l'ordre d'affichage (une photo de Photos ajoutée à un album
    // compte dans Photos).
    const [parRang] = await db.query(
      `SELECT rang, COALESCE(SUM(t), 0) AS octets, COUNT(*) AS fichiers
         FROM (SELECT b.stored_bytes + b.preview_bytes AS t, MIN(FIELD(fo.root, ?)) AS rang
                 FROM safebox_file f
                 JOIN safebox_blob b ON b.id = f.blob_id
                 JOIN safebox_folder fo ON fo.id = f.folder_id
                WHERE f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
                GROUP BY b.id) x
        GROUP BY rang`,
      [connues, alanyaID],
    );
    const familles = {};
    for (const root of connues) familles[root] = { bytes: 0, files: 0 };
    for (const r of parRang) {
      const root = connues[Number(r.rang) - 1];
      if (root) familles[root] = { bytes: Number(r.octets), files: Number(r.fichiers) };
    }
    const sonEspace = await espace(alanyaID, settings);
    // Téléchargements du jour et du mois face aux limites (21/12/2026).
    const sorties = await egressSummary(db, { alanyaID, quotaBytes: sonEspace.quotaBytes, settings });
    // Code PIN (migration 124) : l'application sait s'il faut le demander.
    let pinActive = false;
    try {
      const [[p]] = await db.query('SELECT 1 AS n FROM safebox_pin WHERE alanyaID = ?', [alanyaID]);
      pinActive = Boolean(p);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    return {
      egress: sorties,
      pin: { enabled: pinActive },
      // Lecture seule (lot 4) : Découverte finie, ou abonnement échu. Le coffre
      // se consulte, se télécharge, se range et se vide ; il n'accepte plus de
      // nouveaux fichiers. L'application grise ce qui ajoute.
      readOnly: !(await canAdd(alanyaID)),
      quota: {
        quotaBytes: sonEspace.quotaBytes,
        plus: sonEspace.plus,
        baseQuotaBytes: settings.baseQuotaBytes,
        ...usage,
        byRoot: familles,
        // Le surplus part à cette date (lot 5, 60 jours) ; null sinon.
        surplusPurgeAt: await surplusPurgeAt(alanyaID),
      },
      roots: connues.map((root) => ({ id: racines[root].id, root })),
      limits: {
        maxFileBytes: sonEspace.maxFileBytes,
        blockBytes: C.BLOCK_BYTES,
        maxPreviewBytes: C.MAX_PREVIEW_BYTES,
        maxDepth: settings.maxDepth,
        maxFolders: settings.maxFolders,
        folderNameMax: C.FOLDER_NAME_MAX,
        fileNameMax: C.FILE_NAME_MAX,
        extensions: settings.extensions,
      },
    };
  }

  // ── Dossiers ─────────────────────────────────────────────────────────────

  /** Un dossier vivant du compte, ou 404. */
  async function liveFolder(conn, alanyaID, folderId, { lock = false } = {}) {
    const id = R.parseId(folderId);
    if (!id) throw introuvable();
    const [[f]] = await conn.query(
      `SELECT id, parent_id, root, name, path, depth, trashed_at, created_at, updated_at
         FROM safebox_folder WHERE id = ? AND alanyaID = ? AND trashed_at IS NULL
         ${lock ? 'FOR UPDATE' : ''}`,
      [id, alanyaID],
    );
    if (!f) throw introuvable();
    return f;
  }

  const folderShape = (f) => ({
    id: Number(f.id),
    parentId: f.parent_id == null ? null : Number(f.parent_id),
    root: f.root,
    name: f.name,
    depth: Number(f.depth),
    createdAt: f.created_at,
    updatedAt: f.updated_at,
  });

  /**
   * Pour chaque blob, en une requête : ses détails (durée, définition,
   * pages…, migration 104) et s'il est perdu chez MEGA (migration 106). Sans
   * ces migrations, rien : la carte s'affiche sans détails, rien n'est perdu.
   */
  async function detailsDe(blobIds) {
    const ids = [...new Set(blobIds.map(Number).filter(Boolean))];
    const out = new Map();
    if (!ids.length) return out;
    for (const colonnes of ['id, meta, lost_at', 'id, meta']) {
      try {
        const [rows] = await db.query(`SELECT ${colonnes} FROM safebox_blob WHERE id IN (?)`, [ids]);
        for (const r of rows) out.set(Number(r.id), { meta: R.normalizeMeta(r.meta), lostAt: r.lost_at ?? null });
        return out;
      } catch (e) {
        if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
      }
    }
    return out;
  }

  async function metaDe(blobId) {
    return (await detailsDe([blobId])).get(Number(blobId))?.meta ?? null;
  }

  const perdu = () => new SafeboxError('SAFEBOX_FILE_LOST', 410,
    "Fichier endommagé : son contenu a été perdu chez l'hébergeur et ne peut pas être récupéré");

  /**
   * Ce que sont devenus les partages de ces fichiers, pour le badge de
   * l'expéditeur : partages actifs (le fichier seul ou dans un lot, migration
   * 109), destinataires (membres actuels des discussions, expéditeur exclu),
   * ceux d'entre eux qui l'ont reçu (téléchargé ou gardé dans leur coffre), et
   * la discussion du dernier partage (« Famille Ngono · téléchargé par 5 sur
   * 8 »). `received` est null sans la migration 104 ; sans la 102, aucun
   * fichier n'a de partage.
   */
  async function envoisDe(fileIds) {
    const ids = [...new Set(fileIds.map(Number).filter(Boolean))];
    const out = new Map();
    if (!ids.length) return out;
    const partages = `SELECT s.id AS share_id, s.file_id, s.conversation_id, s.sender_id
                        FROM safebox_share s
                       WHERE s.file_id IN (?) AND s.revoked_at IS NULL
                      UNION ALL
                      SELECT s.id, i.file_id, s.conversation_id, s.sender_id
                        FROM safebox_share_item i JOIN safebox_share s ON s.id = i.share_id
                       WHERE i.file_id IN (?) AND s.revoked_at IS NULL`;
    try {
      const [rows] = await db.query(
        `SELECT x.file_id, COUNT(DISTINCT x.share_id) AS partages, COUNT(DISTINCT cp.alanyaID) AS destinataires,
                SUBSTRING_INDEX(GROUP_CONCAT(x.conversation_id ORDER BY x.share_id DESC), ',', 1) AS derniere
           FROM (${partages}) x
           LEFT JOIN conv_participants cp ON cp.conversID = x.conversation_id AND cp.alanyaID <> x.sender_id
          GROUP BY x.file_id`,
        [ids, ids],
      );
      for (const r of rows) {
        out.set(Number(r.file_id), {
          shares: Number(r.partages),
          recipients: Number(r.destinataires),
          received: null,
          lastConversationId: Number(r.derniere) || null,
        });
      }
    } catch (e) {
      if (e.code === 'ER_NO_SUCH_TABLE') return out;
      throw e;
    }
    if (!out.size) return out;
    const avecPartage = [...out.keys()];
    try {
      const [rows] = await db.query(
        `SELECT x.file_id, COUNT(DISTINCT r.alanyaID) AS recus
           FROM (${partages}) x
           JOIN safebox_share_recipient r ON r.share_id = x.share_id
           JOIN conv_participants cp ON cp.conversID = x.conversation_id AND cp.alanyaID = r.alanyaID
          GROUP BY x.file_id`,
        [avecPartage, avecPartage],
      );
      for (const v of out.values()) v.received = 0;
      for (const r of rows) out.get(Number(r.file_id)).received = Number(r.recus);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    return out;
  }

  /**
   * Commentaires des photos (migration 107), pour leur propriétaire seulement :
   * texte, et audio prêt avec son adresse signée et sa clé.
   *
   * Un commentaire suit la photo, pas l'exemplaire (31/10/2026) : rangé sur
   * un seul exemplaire (son porteur), il se montre sur tous ceux du même
   * contenu dans le coffre — Photos et albums.
   */
  async function notesDe(storage, fileIds) {
    const ids = [...new Set(fileIds.map(Number).filter(Boolean))];
    const out = new Map();
    if (!ids.length) return out;
    let rows;
    try {
      [rows] = await db.query(
        `SELECT f.id AS pour, n.*
           FROM safebox_file f
           JOIN safebox_file x ON x.alanyaID = f.alanyaID AND x.blob_id = f.blob_id
           JOIN safebox_note n ON n.file_id = x.id
          WHERE f.id IN (?)
          ORDER BY f.id, x.trashed_at IS NULL DESC, n.updated_at DESC`,
        [ids],
      );
    } catch (e) {
      if (e.code === 'ER_NO_SUCH_TABLE') return out;
      throw e;
    }
    for (const n of rows) {
      if (!out.has(Number(n.pour))) out.set(Number(n.pour), await noteShape(storage, n));
    }
    return out;
  }

  async function noteShape(storage, n) {
    const pret = n.audio_prefix && n.audio_status === 'ready' && n.audio_wrapped_key;
    const audio = pret
      ? {
        durationMs: Number(n.audio_duration_ms),
        plainBytes: Number(n.audio_plain_bytes),
        storedBytes: Number(n.audio_bytes),
        url: await storage.downloadUrl(R.blockKey(n.audio_prefix, 1), C.PREVIEW_URL_TTL_S),
        key: unwrapFileKey(n.audio_wrapped_key, `note-${n.file_id}`, env).toString('base64'),
      }
      : null;
    if (!n.text && !audio) return null;
    return { text: n.text || null, audio, updatedAt: n.updated_at };
  }

  /**
   * Où se trouve chaque contenu dans le coffre du compte, hors corbeille :
   * un même blob peut être dans Photos et dans des albums (décision du
   * 24/10/2026). La feuille de suppression le dit et propose « partout ».
   */
  async function endroitsDe(alanyaID, blobIds) {
    const ids = [...new Set(blobIds.map(Number).filter(Boolean))];
    const out = new Map();
    if (!ids.length) return out;
    const [rows] = await db.query(
      `SELECT f.id, f.blob_id, f.folder_id, fo.root, fo.name
         FROM safebox_file f JOIN safebox_folder fo ON fo.id = f.folder_id
        WHERE f.alanyaID = ? AND f.blob_id IN (?) AND f.trashed_at IS NULL
        ORDER BY f.id`,
      [alanyaID, ids],
    );
    for (const r of rows) {
      const cle = Number(r.blob_id);
      if (!out.has(cle)) out.set(cle, []);
      // Nom nul pour un dossier racine : l'application affiche son nom traduit.
      out.get(cle).push({ fileId: Number(r.id), folderId: Number(r.folder_id), root: r.root, folderName: r.name });
    }
    return out;
  }

  /**
   * Ajoute aux lignes leur `meta` et, sur demande, leur `sent` (badge), leur
   * `note` et leurs autres endroits (`places` : le compte propriétaire).
   */
  async function enrichir(rows, { envois = false, notes = null, places = null } = {}) {
    const details = await detailsDe(rows.map((f) => f.blob_id));
    const partages = envois ? await envoisDe(rows.map((f) => f.id)) : new Map();
    const commentaires = notes ? await notesDe(notes, rows.filter((f) => f.family === 'photos').map((f) => f.id)) : null;
    const endroits = places ? await endroitsDe(places, rows.map((f) => f.blob_id)) : null;
    for (const f of rows) {
      if (commentaires) f.note = commentaires.get(Number(f.id)) ?? null;
      const d = details.get(Number(f.blob_id));
      f.meta = d?.meta ?? null;
      f.lost = Boolean(d?.lostAt);
      if (envois) f.sent = partages.get(Number(f.id)) ?? null;
      if (endroits) f.alsoIn = (endroits.get(Number(f.blob_id)) ?? []).filter((p) => p.fileId !== Number(f.id));
    }
    return rows;
  }

  /** Un destinataire a reçu le fichier (une ligne pour toujours, migration 104). */
  async function noterDestinataire(shareId, alanyaID) {
    try {
      await db.query('INSERT IGNORE INTO safebox_share_recipient (share_id, alanyaID) VALUES (?, ?)', [shareId, alanyaID]);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
  }

  /** Un fichier tel que l'application l'affiche, clé comprise (le propriétaire seul le voit). */
  async function fileShape(f, storage) {
    if (f.meta === undefined) await enrichir([f]);
    const prefix = f.prefix;
    const out = {
      id: Number(f.id),
      folderId: Number(f.folder_id),
      name: f.name,
      ext: f.ext,
      mime: f.mime,
      family: f.family,
      plainBytes: Number(f.plain_bytes),
      storedBytes: taille(f),
      originalBytes: f.original_bytes == null ? null : Number(f.original_bytes),
      compressed: Boolean(f.compressed),
      // Original, HD ou Compressé (décision du 24/10/2026), gardé dans la
      // colonne `compressed` : voir R.qualityCode.
      quality: R.qualityName(f.compressed),
      cipherFormat: f.cipher_format,
      meta: f.meta,
      // Contenu introuvable chez MEGA au dernier rapprochement (migration 106).
      lost: Boolean(f.lost),
      createdAt: f.created_at,
      updatedAt: f.updated_at,
    };
    if (f.sent !== undefined) out.sent = f.sent;
    if (f.alsoIn !== undefined) out.alsoIn = f.alsoIn;
    if (f.received !== undefined) out.received = f.received;
    // Commentaire privé : seulement quand l'appelant l'a demandé pour le propriétaire.
    if (f.note !== undefined) out.note = f.note;
    if (f.wrapped_key) out.key = unwrapFileKey(f.wrapped_key, f.blob_id, env).toString('base64');
    out.previewUrl = Number(f.preview_bytes) > 0
      ? await storage.downloadUrl(R.previewKey(prefix), C.PREVIEW_URL_TTL_S)
      : null;
    return out;
  }

  const COLONNES_FICHIER = `f.id, f.folder_id, f.name, f.ext, f.mime, f.family, f.original_bytes,
                          f.compressed, f.trashed_at, f.trashed_by_folder, f.created_at, f.updated_at,
                          b.id AS blob_id, b.prefix, b.block_size, b.block_count, b.stored_bytes,
                          b.plain_bytes, b.preview_bytes, b.cipher_format, b.wrapped_key, b.status`;
  const FICHIER = `SELECT ${COLONNES_FICHIER} FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id`;

  /**
   * `GET /api/safebox/albums/recent` — les albums de l'accueil en une seule
   * demande (30/10/2026) : les derniers remplis (dernier ajout, sinon
   * création), leur nombre de fichiers et quatre fichiers de couverture,
   * photos et vidéos d'abord. Seules ces couvertures portent leur clé.
   */
  async function recentAlbums(alanyaID, { limit } = {}) {
    const storage = ready();
    const n = Math.min(Math.max(R.parseId(limit) ?? 3, 1), 12);
    const racine = (await ensureAccount(alanyaID)).albums;
    if (!racine) return { albums: [] };
    const [albums] = await db.query(
      `SELECT fo.id, fo.parent_id, fo.root, fo.name, fo.depth, fo.created_at, fo.updated_at,
              COUNT(f.id) AS fichiers, MAX(f.created_at) AS dernier_ajout
         FROM safebox_folder fo
         LEFT JOIN (SELECT f.id, f.folder_id, f.created_at
                      FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
                     WHERE f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready') f
                ON f.folder_id = fo.id
        WHERE fo.parent_id = ? AND fo.alanyaID = ? AND fo.trashed_at IS NULL
        GROUP BY fo.id
        ORDER BY COALESCE(dernier_ajout, fo.created_at) DESC, fo.id DESC
        LIMIT ${n}`,
      [alanyaID, racine.id, alanyaID],
    );
    if (!albums.length) return { albums: [] };
    const [couvertures] = await db.query(
      `SELECT * FROM (
         SELECT ${COLONNES_FICHIER},
                ROW_NUMBER() OVER (PARTITION BY f.folder_id
                                   ORDER BY f.family IN ('photos', 'videos') DESC, f.id DESC) AS rang
           FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
          WHERE f.folder_id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
       ) x WHERE x.rang <= 4 ORDER BY x.folder_id, x.rang`,
      [albums.map((a) => a.id), alanyaID],
    );
    const formes = await Promise.all((await enrichir(couvertures)).map((f) => fileShape(f, storage)));
    return {
      albums: albums.map((a) => ({
        ...folderShape(a),
        fileCount: Number(a.fichiers),
        lastAddedAt: a.dernier_ajout ?? null,
        cover: formes.filter((f) => f.folderId === Number(a.id)),
      })),
    };
  }

  /** D'où vient ce que l'on a gardé : l'envoi, son expéditeur, sa date. */
  async function originesDe(shareIds) {
    const ids = [...new Set(shareIds.map(Number).filter(Boolean))];
    const out = new Map();
    if (!ids.length) return out;
    const [rows] = await db.query(
      `SELECT s.id, s.conversation_id, s.sender_id, s.created_at, u.nom, u.pseudo
         FROM safebox_share s LEFT JOIN users u ON u.alanyaID = s.sender_id WHERE s.id IN (?)`,
      [ids],
    );
    for (const s of rows) {
      out.set(Number(s.id), {
        shareId: Number(s.id),
        conversationId: Number(s.conversation_id),
        sender: { id: Number(s.sender_id), name: s.nom || s.pseudo || null },
        sentAt: s.created_at,
      });
    }
    return out;
  }

  /** Ce que contiennent ces dossiers, sous-dossiers compris (« 2 listes · 21 morceaux »). */
  async function contenusDe(alanyaID, folderIds) {
    const out = new Map(folderIds.map((id) => [Number(id), { folders: 0, files: 0, plainBytes: 0, families: {} }]));
    const [dossiers] = await db.query(
      `SELECT h.id, COUNT(*) AS n FROM safebox_folder h
         JOIN safebox_folder d ON d.alanyaID = h.alanyaID AND d.path LIKE CONCAT(h.path, '%') AND d.id <> h.id
        WHERE h.id IN (?) AND h.alanyaID = ? AND d.trashed_at IS NULL GROUP BY h.id`,
      [folderIds, alanyaID],
    );
    for (const r of dossiers) out.get(Number(r.id)).folders = Number(r.n);
    const [fichiers] = await db.query(
      `SELECT h.id, f.family, COUNT(*) AS n, SUM(b.plain_bytes) AS octets FROM safebox_folder h
         JOIN safebox_folder d ON d.alanyaID = h.alanyaID AND d.path LIKE CONCAT(h.path, '%')
         JOIN safebox_file f ON f.folder_id = d.id
         JOIN safebox_blob b ON b.id = f.blob_id
        WHERE h.id IN (?) AND h.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
        GROUP BY h.id, f.family`,
      [folderIds, alanyaID],
    );
    for (const r of fichiers) {
      const c = out.get(Number(r.id));
      c.families[r.family] = Number(r.n);
      c.files += Number(r.n);
      c.plainBytes += Number(r.octets);
    }
    return out;
  }

  /** `GET /api/safebox/folders/:id` — sous-dossiers, puis fichiers par pages. */
  async function listFolder(alanyaID, folderId, { cursor } = {}) {
    const storage = ready();
    const dossier = await liveFolder(db, alanyaID, folderId);
    // La racine Reçus : du plus récent au plus ancien, avec qui l'a envoyé.
    const recus = dossier.root === C.RECEIVED_ROOT && dossier.parent_id == null;
    const ids = dossier.path.split('/').filter(Boolean).map(Number);
    const [ascendance] = await db.query(
      'SELECT id, parent_id, root, name, depth, created_at, updated_at FROM safebox_folder WHERE alanyaID = ? AND id IN (?) ORDER BY depth',
      [alanyaID, ids],
    );
    const apres = R.parseId(cursor);
    let sousDossiers = [];
    if (!apres) {
      const [rows] = await db.query(
        `SELECT id, parent_id, root, name, depth, created_at, updated_at${recus ? ', share_id' : ''} FROM safebox_folder
          WHERE parent_id = ? AND alanyaID = ? AND trashed_at IS NULL ORDER BY ${recus ? 'id DESC' : 'name'}`,
        [dossier.id, alanyaID],
      );
      sousDossiers = rows.map(folderShape);
      if (recus && rows.length) {
        const origines = await originesDe(rows.map((r) => r.share_id));
        const contenus = await contenusDe(alanyaID, rows.map((r) => r.id));
        sousDossiers = rows.map((r, i) => ({
          ...sousDossiers[i],
          received: origines.get(Number(r.share_id)) ?? null,
          summary: contenus.get(Number(r.id)),
        }));
      }
    }
    const cle = await cleDeTri();
    const [fichiers] = await db.query(
      `SELECT ${COLONNES_FICHIER}, ${cle} AS cle FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
        WHERE f.folder_id = ? AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
          ${apres ? `AND ${cle} < ?` : ''}
        ORDER BY cle DESC LIMIT ${C.PAGE_SIZE}`,
      apres ? [dossier.id, alanyaID, apres] : [dossier.id, alanyaID],
    );
    if (recus && fichiers.length) {
      const [rows] = await db.query('SELECT id, share_id FROM safebox_file WHERE id IN (?)', [fichiers.map((f) => f.id)]);
      const origines = await originesDe(rows.map((r) => r.share_id));
      const envoi = new Map(rows.map((r) => [Number(r.id), Number(r.share_id)]));
      for (const f of fichiers) f.received = origines.get(envoi.get(Number(f.id))) ?? null;
    }
    return {
      folder: folderShape(dossier),
      breadcrumbs: ascendance.map(folderShape),
      folders: sousDossiers,
      files: await Promise.all((await enrichir(fichiers, { envois: true, notes: storage, places: alanyaID }))
        .map((f) => fileShape(f, storage))),
      nextCursor: fichiers.length === C.PAGE_SIZE ? Number(fichiers[fichiers.length - 1].cle) : null,
    };
  }

  /**
   * `GET /api/safebox/folders/:id/all` — les fichiers d'un dossier et de tous
   * ses sous-dossiers, dans l'ordre où on les voit, en une demande (28/12/2026).
   * Avant, les applications demandaient chaque sous-dossier l'un après l'autre :
   * « Écouter » tardait. `cursor` : le rang où reprendre.
   */
  async function listFolderFiles(alanyaID, folderId, { cursor } = {}) {
    const storage = ready();
    const dossier = await liveFolder(db, alanyaID, folderId);
    const [dossiers] = await db.query(
      `SELECT id, parent_id, name FROM safebox_folder
        WHERE alanyaID = ? AND path LIKE CONCAT(?, '%') AND id <> ? AND trashed_at IS NULL`,
      [alanyaID, dossier.path, dossier.id],
    );
    const [tous] = await db.query(
      `SELECT f.id, f.folder_id FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
        WHERE f.folder_id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
        ORDER BY ${await cleDeTri()} DESC`,
      [[dossier.id, ...dossiers.map((d) => d.id)], alanyaID],
    );
    const { elements } = R.filesByFolder(dossier.id, dossiers, tous);
    const debut = R.parseId(cursor) ?? 0;
    const ids = elements.slice(debut, debut + C.SHARE_MAX_ITEMS).map((e) => Number(e.fichier.id));
    if (!ids.length) return { files: [], nextCursor: null };
    const [rows] = await db.query(`${FICHIER} WHERE f.id IN (?) AND f.alanyaID = ?`, [ids, alanyaID]);
    const rang = new Map(ids.map((id, i) => [id, i]));
    rows.sort((a, b) => rang.get(Number(a.id)) - rang.get(Number(b.id)));
    await enrichir(rows, { envois: true, notes: storage, places: alanyaID });
    const fin = debut + ids.length;
    return {
      files: await Promise.all(rows.map((f) => fileShape(f, storage))),
      nextCursor: fin < elements.length ? fin : null,
    };
  }

  /** `POST /api/safebox/folders` — un sous-dossier. */
  async function createFolder(alanyaID, body = {}) {
    ready();
    const settings = await getSettings();
    const nom = R.normalizeName(body.name, C.FOLDER_NAME_MAX);
    await ensureAccount(alanyaID);
    const cree = await tx(async (conn) => {
      // Le verrou du compte sérialise les créations : le plafond de dossiers tient.
      await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      const parent = await liveFolder(conn, alanyaID, body.parentId);
      if (Number(parent.depth) + 1 > settings.maxDepth) {
        throw new SafeboxError('SAFEBOX_TOO_DEEP', 409, 'Trop de niveaux de dossiers', { maxDepth: settings.maxDepth });
      }
      const [[n]] = await conn.query(
        'SELECT COUNT(*) AS n FROM safebox_folder WHERE alanyaID = ? AND parent_id IS NOT NULL',
        [alanyaID],
      );
      if (Number(n.n) >= settings.maxFolders) {
        throw new SafeboxError('SAFEBOX_FOLDER_LIMIT', 409, 'Trop de dossiers', { maxFolders: settings.maxFolders });
      }
      let r;
      try {
        [r] = await conn.query(
          'INSERT INTO safebox_folder (alanyaID, parent_id, root, name, depth) VALUES (?, ?, ?, ?, ?)',
          [alanyaID, parent.id, parent.root, nom, Number(parent.depth) + 1],
        );
      } catch (e) {
        if (doublon(e)) throw new SafeboxError('SAFEBOX_NAME_TAKEN', 409, 'Ce nom est déjà pris dans ce dossier');
        throw e;
      }
      await conn.query('UPDATE safebox_folder SET path = ? WHERE id = ?', [R.childPath(parent.path, r.insertId), r.insertId]);
      return r.insertId;
    });
    const [[f]] = await db.query(
      'SELECT id, parent_id, root, name, depth, created_at, updated_at FROM safebox_folder WHERE id = ?',
      [cree],
    );
    return folderShape(f);
  }

  /**
   * Déplace un dossier et sa descendance sous `cible` (profondeur bornée).
   * Un dossier va où l'on veut du moment que `cible` accepte tout ce qu'il
   * contient (28/12/2026) : un dossier de chansons va de Reçus à Musique,
   * Audios, Albums ou Partager, pas dans Photos. Un fichier jeté seul ne
   * compte pas : il reviendra dans le dossier de son type (restoreFile).
   */
  async function moveFolder(conn, alanyaID, dossier, cible, settings) {
    if (cible.root !== dossier.root) {
      const [familles] = await conn.query(
        `SELECT DISTINCT f.family FROM safebox_file f JOIN safebox_folder fo ON fo.id = f.folder_id
          WHERE f.alanyaID = ? AND fo.path LIKE CONCAT(?, '%')
            AND (f.trashed_at IS NULL OR f.trashed_by_folder IS NOT NULL)`,
        [alanyaID, dossier.path],
      );
      const refusee = familles.find((x) => !R.acceptsFamily(cible.root, x.family));
      if (refusee) {
        throw new SafeboxError('SAFEBOX_WRONG_FAMILY', 400,
          "Ce dossier contient des fichiers qui ne vont pas à cet endroit", { expectedRoot: refusee.family });
      }
    }
    if (R.isWithin(cible.path, dossier.path)) {
      throw new SafeboxError('SAFEBOX_INVALID_MOVE', 400, 'Un dossier ne se range pas dans lui-même');
    }
    const [[m]] = await conn.query(
      "SELECT MAX(depth) AS d FROM safebox_folder WHERE alanyaID = ? AND path LIKE CONCAT(?, '%')",
      [alanyaID, dossier.path],
    );
    const delta = Number(cible.depth) + 1 - Number(dossier.depth);
    if (Number(m.d) + delta > settings.maxDepth) {
      throw new SafeboxError('SAFEBOX_TOO_DEEP', 409, 'Trop de niveaux de dossiers', { maxDepth: settings.maxDepth });
    }
    try {
      await conn.query('UPDATE safebox_folder SET parent_id = ? WHERE id = ?', [cible.id, dossier.id]);
    } catch (e) {
      if (doublon(e)) throw new SafeboxError('SAFEBOX_NAME_TAKEN', 409, 'Ce nom est déjà pris dans ce dossier');
      throw e;
    }
    const nouveau = R.childPath(cible.path, dossier.id);
    // `root` suit : un dossier de Reçus rangé dans Musique devient de Musique.
    await conn.query(
      `UPDATE safebox_folder SET path = CONCAT(?, SUBSTRING(path, ?)), depth = depth + ?, root = ?
        WHERE alanyaID = ? AND path LIKE CONCAT(?, '%')`,
      [nouveau, dossier.path.length + 1, delta, cible.root, alanyaID, dossier.path],
    );
  }

  /** `PATCH /api/safebox/folders/:id` — renommer et/ou déplacer. */
  async function updateFolder(alanyaID, folderId, body = {}) {
    ready();
    const settings = await getSettings();
    const nom = body.name === undefined ? null : R.normalizeName(body.name, C.FOLDER_NAME_MAX);
    const parentId = body.parentId === undefined ? null : R.parseId(body.parentId);
    if (body.parentId !== undefined && !parentId) throw introuvable();
    await tx(async (conn) => {
      const dossier = await liveFolder(conn, alanyaID, folderId, { lock: true });
      if (dossier.parent_id == null) {
        throw new SafeboxError('SAFEBOX_ROOT_LOCKED', 400, 'Les dossiers racines ne se renomment ni ne se déplacent');
      }
      if (nom !== null && nom !== dossier.name) {
        try {
          await conn.query('UPDATE safebox_folder SET name = ? WHERE id = ?', [nom, dossier.id]);
        } catch (e) {
          if (doublon(e)) throw new SafeboxError('SAFEBOX_NAME_TAKEN', 409, 'Ce nom est déjà pris dans ce dossier');
          throw e;
        }
      }
      if (parentId && parentId !== Number(dossier.parent_id)) {
        const cible = await liveFolder(conn, alanyaID, parentId);
        await moveFolder(conn, alanyaID, dossier, cible, settings);
      }
    });
    const [[f]] = await db.query(
      'SELECT id, parent_id, root, name, depth, created_at, updated_at FROM safebox_folder WHERE id = ?',
      [R.parseId(folderId)],
    );
    return folderShape(f);
  }

  /**
   * `DELETE /api/safebox/folders/:id` — à la corbeille, avec tout ce qu'il
   * contient. Ce qui y était déjà garde sa propre entrée de corbeille.
   */
  async function trashFolder(alanyaID, folderId) {
    ready();
    await tx(async (conn) => {
      const d = await liveFolder(conn, alanyaID, folderId, { lock: true });
      if (d.parent_id == null) {
        throw new SafeboxError('SAFEBOX_ROOT_LOCKED', 400, 'Les dossiers racines ne se suppriment pas');
      }
      await conn.query(
        `UPDATE safebox_folder SET trashed_at = NOW(), trashed_by_folder = ?
          WHERE alanyaID = ? AND path LIKE CONCAT(?, '%') AND id <> ? AND trashed_at IS NULL`,
        [d.id, alanyaID, d.path, d.id],
      );
      await conn.query(
        `UPDATE safebox_file f JOIN safebox_folder fo ON fo.id = f.folder_id
            SET f.trashed_at = NOW(), f.trashed_by_folder = ?
          WHERE f.alanyaID = ? AND fo.path LIKE CONCAT(?, '%') AND f.trashed_at IS NULL`,
        [d.id, alanyaID, d.path],
      );
      const [jetes] = await conn.query(
        'SELECT DISTINCT blob_id FROM safebox_file WHERE trashed_by_folder = ? AND alanyaID = ?',
        [d.id, alanyaID],
      );
      await retenirSuppression(conn, alanyaID, jetes.map((x) => x.blob_id));
      await relogerNotes(conn, alanyaID, jetes.map((x) => x.blob_id));
      await conn.query(
        'UPDATE safebox_folder SET trashed_at = NOW(), trashed_by_folder = NULL WHERE id = ?',
        [d.id],
      );
    });
    return { ok: true };
  }

  /** Noms des sous-dossiers vivants de `parentId`. */
  async function siblingNames(conn, parentId) {
    const [rows] = await conn.query(
      'SELECT name FROM safebox_folder WHERE parent_id = ? AND trashed_at IS NULL',
      [parentId],
    );
    return rows.map((r) => r.name);
  }

  /**
   * `POST /api/safebox/folders/:id/restore` — sort de la corbeille avec son
   * contenu. Si son dossier parent est lui-même à la corbeille, il revient
   * dans le dossier racine de sa famille ; si son nom a été repris entre-temps,
   * il devient « Nom (2) ».
   */
  async function restoreFolder(alanyaID, folderId) {
    ready();
    const settings = await getSettings();
    const racines = await ensureAccount(alanyaID);
    const id = R.parseId(folderId);
    if (!id) throw introuvable();
    await tx(async (conn) => {
      const [[d]] = await conn.query(
        `SELECT id, parent_id, root, name, path, depth FROM safebox_folder
          WHERE id = ? AND alanyaID = ? AND trashed_at IS NOT NULL AND trashed_by_folder IS NULL FOR UPDATE`,
        [id, alanyaID],
      );
      if (!d) throw introuvable();
      const [[parent]] = await conn.query(
        'SELECT id, root, path, depth, trashed_at FROM safebox_folder WHERE id = ?',
        [d.parent_id],
      );
      const cible = parent && !parent.trashed_at ? parent : await liveFolder(conn, alanyaID, racines[d.root].id);
      const nom = R.freeName(d.name, await siblingNames(conn, cible.id), C.FOLDER_NAME_MAX);
      await conn.query('UPDATE safebox_folder SET name = ? WHERE id = ?', [nom, d.id]);
      if (Number(cible.id) !== Number(d.parent_id)) await moveFolder(conn, alanyaID, d, cible, settings);
      await conn.query(
        'UPDATE safebox_folder SET trashed_at = NULL, trashed_by_folder = NULL WHERE trashed_by_folder = ? AND alanyaID = ?',
        [d.id, alanyaID],
      );
      const [revenus] = await conn.query(
        'SELECT DISTINCT blob_id FROM safebox_file WHERE trashed_by_folder = ? AND alanyaID = ?',
        [d.id, alanyaID],
      );
      await conn.query(
        'UPDATE safebox_file SET trashed_at = NULL, trashed_by_folder = NULL WHERE trashed_by_folder = ? AND alanyaID = ?',
        [d.id, alanyaID],
      );
      await oublierSuppression(conn, alanyaID, revenus.map((x) => x.blob_id));
      await relogerNotes(conn, alanyaID, revenus.map((x) => x.blob_id));
      await conn.query('UPDATE safebox_folder SET trashed_at = NULL WHERE id = ?', [d.id]);
    });
    const [[f]] = await db.query(
      'SELECT id, parent_id, root, name, depth, created_at, updated_at FROM safebox_folder WHERE id = ?',
      [id],
    );
    return folderShape(f);
  }

  // ── Fichiers ─────────────────────────────────────────────────────────────

  /** Un fichier prêt et vivant du compte, ou 404. */
  async function liveFile(conn, alanyaID, fileId) {
    const id = R.parseId(fileId);
    if (!id) throw introuvable();
    const [[f]] = await conn.query(
      `${FICHIER} WHERE f.id = ? AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
      [id, alanyaID],
    );
    if (!f) throw introuvable();
    return f;
  }

  /**
   * `PATCH /api/safebox/files/:id` — renommer (même famille) et/ou déplacer
   * vers un dossier qui accepte sa famille : le dossier de sa famille, Albums
   * ou Partager.
   */
  async function updateFile(alanyaID, fileId, body = {}) {
    const storage = ready();
    await assertSixDossiers(); // un déplacement dépend des six racines
    const settings = await getSettings();
    const f = await liveFile(db, alanyaID, fileId);
    const champs = [];
    const valeurs = [];
    if (body.name !== undefined) {
      const nom = R.normalizeName(body.name, C.FILE_NAME_MAX);
      const { ext } = R.assertRename(f.family, f.ext, nom, settings.extensions);
      champs.push('name = ?', 'ext = ?');
      valeurs.push(nom, ext);
    }
    if (body.folderId !== undefined) {
      const cible = await liveFolder(db, alanyaID, body.folderId);
      if (!R.acceptsFamily(cible.root, f.family)) {
        throw new SafeboxError('SAFEBOX_WRONG_FAMILY', 400, "Ce dossier n'accepte pas ce type de fichier", { expectedRoot: f.family });
      }
      champs.push('folder_id = ?');
      valeurs.push(cible.id);
    }
    if (champs.length) {
      await db.query(`UPDATE safebox_file SET ${champs.join(', ')} WHERE id = ? AND alanyaID = ?`, [...valeurs, f.id, alanyaID]);
    }
    return fileShape(await liveFile(db, alanyaID, f.id), storage);
  }

  /**
   * `DELETE /api/safebox/files/:id` — à la corbeille. Seulement cet exemplaire
   * (« Retirer de l'album seulement ») ; avec `everywhere`, tous les
   * exemplaires du même contenu dans le coffre (« Supprimer partout »), seul
   * moyen de libérer sa place. Rend le nombre d'exemplaires jetés.
   */
  async function trashFile(alanyaID, fileId, { everywhere = false } = {}) {
    ready();
    const f = await liveFile(db, alanyaID, fileId);
    const [r] = everywhere
      ? await db.query(
        `UPDATE safebox_file SET trashed_at = NOW(), trashed_by_folder = NULL
          WHERE alanyaID = ? AND blob_id = ? AND trashed_at IS NULL`,
        [alanyaID, f.blob_id],
      )
      : await db.query(
        'UPDATE safebox_file SET trashed_at = NOW(), trashed_by_folder = NULL WHERE id = ? AND alanyaID = ? AND trashed_at IS NULL',
        [f.id, alanyaID],
      );
    await retenirSuppression(db, alanyaID, [f.blob_id]);
    await relogerNotes(db, alanyaID, [f.blob_id]);
    return { ok: true, trashed: r.affectedRows };
  }

  /**
   * `POST /api/safebox/files/:id/restore` — dans son dossier, ou à la racine
   * de ce dossier si lui-même est à la corbeille ; dans le dossier de son type
   * si le sien a été rangé, entre-temps, où il ne va pas.
   */
  async function restoreFile(alanyaID, fileId) {
    const storage = ready();
    const racines = await ensureAccount(alanyaID);
    const id = R.parseId(fileId);
    if (!id) throw introuvable();
    const [[f]] = await db.query(
      `SELECT f.id, f.blob_id, f.family, fo.root, fo.trashed_at AS dossier_corbeille
         FROM safebox_file f JOIN safebox_folder fo ON fo.id = f.folder_id
        WHERE f.id = ? AND f.alanyaID = ? AND f.trashed_at IS NOT NULL AND f.trashed_by_folder IS NULL`,
      [id, alanyaID],
    );
    if (!f) throw introuvable();
    const accepte = R.acceptsFamily(f.root, f.family);
    const ailleurs = f.dossier_corbeille || !accepte ? racines[accepte ? f.root : f.family].id : null;
    const versRacine = ailleurs ? ', folder_id = ?' : '';
    await db.query(
      `UPDATE safebox_file SET trashed_at = NULL${versRacine} WHERE id = ? AND alanyaID = ?`,
      ailleurs ? [ailleurs, id, alanyaID] : [id, alanyaID],
    );
    await oublierSuppression(db, alanyaID, [f.blob_id]);
    await relogerNotes(db, alanyaID, [f.blob_id]);
    return fileShape(await liveFile(db, alanyaID, id), storage);
  }

  /**
   * `POST /api/safebox/folders/:id/files` — ajoute des fichiers du coffre à
   * un album, sans copie (décision du 24/10/2026) : l'album désigne les mêmes
   * blocs, et l'espace ne les compte qu'une fois. Un fichier déjà dans cet
   * album n'est pas ajouté deux fois. Rend les fichiers de l'album.
   */
  async function addToFolder(alanyaID, folderId, body = {}) {
    const storage = ready();
    await assertSixDossiers();
    const ids = Array.isArray(body.fileIds) ? [...new Set(body.fileIds.map(R.parseId))] : [];
    if (!ids.length || ids.length > C.PAGE_SIZE || ids.some((id) => !id)) {
      throw new SafeboxError('SAFEBOX_INVALID_MOVE', 400, `De 1 à ${C.PAGE_SIZE} fichiers à la fois`, { max: C.PAGE_SIZE });
    }
    const ajoutes = await tx(async (conn) => {
      const album = await liveFolder(conn, alanyaID, folderId);
      if (album.root !== 'albums') {
        throw new SafeboxError('SAFEBOX_INVALID_MOVE', 400, "On n'ajoute sans copie que dans Albums");
      }
      const [sources] = await conn.query(
        `${FICHIER} WHERE f.id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
        [ids, alanyaID],
      );
      if (sources.length !== ids.length) throw introuvable();
      // Verrou des blobs : une purge ne peut pas les emporter pendant qu'on
      // les désigne (voir markIfOrphan dans purge.js).
      await conn.query('SELECT id FROM safebox_blob WHERE id IN (?) FOR UPDATE', [sources.map((s) => s.blob_id)]);
      const [deja] = await conn.query(
        'SELECT id, blob_id FROM safebox_file WHERE folder_id = ? AND blob_id IN (?) AND trashed_at IS NULL',
        [album.id, sources.map((s) => s.blob_id)],
      );
      const presents = new Map(deja.map((d) => [Number(d.blob_id), Number(d.id)]));
      const out = [];
      for (const s of sources) {
        const blob = Number(s.blob_id);
        if (!presents.has(blob)) {
          const [r] = await conn.query(
            `INSERT INTO safebox_file (alanyaID, folder_id, blob_id, name, ext, mime, family, original_bytes, compressed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [alanyaID, album.id, blob, s.name, s.ext, s.mime, s.family, s.original_bytes, Number(s.compressed)],
          );
          presents.set(blob, r.insertId);
        }
        out.push(presents.get(blob));
      }
      return out;
    });
    const [rows] = await db.query(`${FICHIER} WHERE f.id IN (?) AND f.alanyaID = ?`, [ajoutes, alanyaID]);
    await enrichir(rows, { places: alanyaID });
    return { files: await Promise.all(rows.map((f) => fileShape(f, storage))) };
  }

  /** `GET /api/safebox/files/:id/download` — clé et adresses de tous les blocs. */
  async function downloadFile(alanyaID, fileId) {
    const storage = ready();
    const f = await liveFile(db, alanyaID, fileId);
    const plan = await planDeTelechargement(storage, f);
    // Ce qu'on a déposé soi-même n'entre que dans le budget personnel. Une
    // copie gardée depuis un partage entre aussi dans le budget du fichier
    // (egress.js) : sinon « garder » puis télécharger contournerait la limite
    // des partages.
    const [[b]] = await db.query('SELECT alanyaID FROM safebox_blob WHERE id = ?', [f.blob_id]);
    // Rangé dans Musique : sa propre musique a une franchise par mois (migration 132).
    const [[d]] = await db.query('SELECT root FROM safebox_folder WHERE id = ?', [f.folder_id]);
    const settings = await getSettings();
    const personalQuotaBytes = await quotaFor(alanyaID, settings);
    const effects = newEgressEffects();
    await tx(async (conn) => {
      // Verrou du compte : deux demandes simultanées ne dépassent pas son budget.
      await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      await chargeEgress(conn, {
        alanyaID, blob: f, settings, personalQuotaBytes, own: Number(b?.alanyaID) === Number(alanyaID),
        music: d?.root === C.MUSIC_ROOT, effects,
      });
    });
    await applyEgressEffects(db, effects, { notify });
    return plan;
  }

  /**
   * `GET /api/safebox/usage?period=AAAA-MM` — « Ma consommation » (21/12/2026,
   * migration 123) : le mois demandé, ou le mois en cours. 503 sans la 123.
   */
  async function usage(alanyaID, query = {}) {
    ready();
    const settings = await getSettings();
    const quotaBytes = await quotaFor(alanyaID, settings);
    const r = await usageReport(db, { alanyaID, quotaBytes, settings, period: query.period || null });
    if (!r) throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Consommation indisponible (migration 123)');
    return r;
  }

  async function planDeTelechargement(storage, f) {
    if (f.meta === undefined) await enrichir([f]);
    if (f.lost) throw perdu();
    const count = Number(f.block_count);
    const geo = { size: Number(f.stored_bytes), blockSize: Number(f.block_size), count };
    const blocs = [];
    for (let n = 1; n <= count; n += 1) {
      blocs.push({
        n,
        size: R.blockSizeOf(n, geo),
        url: await storage.downloadUrl(R.blockKey(f.prefix, n), C.DOWNLOAD_URL_TTL_S),
      });
    }
    return {
      file: await fileShape(f, storage),
      key: unwrapFileKey(f.wrapped_key, f.blob_id, env).toString('base64'),
      blockSize: geo.blockSize,
      blockCount: count,
      blocks: blocs,
      urlTtlSeconds: C.DOWNLOAD_URL_TTL_S,
    };
  }

  /**
   * `GET /api/safebox/largest` — les plus gros fichiers de tout le coffre,
   * pour l'écran « Libérer de l'espace », avec ce que pèse la corbeille.
   */
  async function largestFiles(alanyaID, { limit } = {}) {
    const storage = ready();
    const n = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
    const [rows] = await db.query(
      `SELECT f.id, f.folder_id, f.name, f.ext, f.mime, f.family, f.original_bytes,
              f.compressed, f.trashed_at, f.trashed_by_folder, f.created_at, f.updated_at,
              b.id AS blob_id, b.prefix, b.block_size, b.block_count, b.stored_bytes,
              b.plain_bytes, b.preview_bytes, b.cipher_format, b.wrapped_key, b.status,
              fo.name AS folder_name, fo.root AS folder_root
         FROM safebox_file f
         JOIN safebox_blob b ON b.id = f.blob_id
         JOIN safebox_folder fo ON fo.id = f.folder_id
        WHERE f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
          -- Un contenu à plusieurs endroits n'apparaît qu'une fois, sous son
          -- premier exemplaire ; \`alsoIn\` dit où sont les autres.
          AND f.id = (SELECT MIN(f2.id) FROM safebox_file f2
                       WHERE f2.alanyaID = f.alanyaID AND f2.blob_id = f.blob_id AND f2.trashed_at IS NULL)
        ORDER BY (b.stored_bytes + b.preview_bytes) DESC, f.id DESC
        LIMIT ${n}`,
      [alanyaID],
    );
    const { trashBytes } = await usageOf(db, alanyaID);
    await enrichir(rows, { envois: true, places: alanyaID });
    return {
      trashBytes,
      files: await Promise.all(rows.map(async (f) => ({
        ...(await fileShape(f, storage)),
        // Nul pour un dossier racine : l'application affiche le nom traduit
        // de sa racine.
        folderName: f.folder_name,
        folderRoot: f.folder_root,
      }))),
    };
  }

  // ── Commentaire d'une photo (décision du 18/10/2026) ─────────────────────

  /** Une photo vivante de mon coffre : seules les photos ont un commentaire. */
  async function photoAMoi(alanyaID, fileId) {
    const f = await liveFile(db, alanyaID, fileId);
    if (f.family !== 'photos') {
      throw new SafeboxError('SAFEBOX_NOTE_UNAVAILABLE', 400, 'Les commentaires sont réservés aux photos');
    }
    return f;
  }

  /**
   * Le porteur du commentaire d'une photo : l'exemplaire du même contenu qui
   * le range (un vivant d'abord), sinon cette photo elle-même.
   */
  async function porteur(conn, alanyaID, f) {
    await relogerNotes(conn, alanyaID, [f.blob_id]);
    const [[p]] = await conn.query(
      `SELECT n.file_id FROM safebox_note n JOIN safebox_file x ON x.id = n.file_id
        WHERE x.alanyaID = ? AND x.blob_id = ?
        ORDER BY x.trashed_at IS NULL DESC, n.updated_at DESC LIMIT 1`,
      [alanyaID, f.blob_id],
    );
    return p ? Number(p.file_id) : Number(f.id);
  }

  /**
   * Après une corbeille ou une restauration : un commentaire porté par un
   * exemplaire à la corbeille passe sur un exemplaire vivant du même contenu,
   * s'il y en a un. Il ne part ainsi qu'avec le dernier exemplaire. La clé
   * de son audio, liée à l'exemplaire, est rechiffrée pour le nouveau.
   */
  async function relogerNotes(conn, alanyaID, blobIds) {
    const ids = [...new Set(blobIds.map(Number).filter(Boolean))];
    if (!ids.length) return;
    let jetees;
    try {
      [jetees] = await conn.query(
        `SELECT n.file_id, n.audio_wrapped_key, f.blob_id
           FROM safebox_note n JOIN safebox_file f ON f.id = n.file_id
          WHERE f.alanyaID = ? AND f.blob_id IN (?) AND f.trashed_at IS NOT NULL`,
        [alanyaID, ids],
      );
    } catch (e) {
      if (e.code === 'ER_NO_SUCH_TABLE') return;
      throw e;
    }
    for (const n of jetees) {
      const [vivants] = await conn.query(
        `SELECT x.id, m.file_id AS a_sa_note FROM safebox_file x LEFT JOIN safebox_note m ON m.file_id = x.id
          WHERE x.alanyaID = ? AND x.blob_id = ? AND x.trashed_at IS NULL ORDER BY x.id`,
        [alanyaID, n.blob_id],
      );
      // Pas d'exemplaire vivant, ou un vivant a déjà le sien : rien à déplacer.
      if (!vivants.length || vivants.some((v) => v.a_sa_note != null)) continue;
      const cible = Number(vivants[0].id);
      const cle = n.audio_wrapped_key
        ? wrapFileKey(unwrapFileKey(n.audio_wrapped_key, `note-${n.file_id}`, env), `note-${cible}`, env)
        : null;
      await conn.query('UPDATE safebox_note SET file_id = ?, audio_wrapped_key = ? WHERE file_id = ?',
        [cible, cle, n.file_id]);
    }
  }

  async function lireNote(conn, fileId, verrou = false) {
    const [[n]] = await conn.query(`SELECT * FROM safebox_note WHERE file_id = ?${verrou ? ' FOR UPDATE' : ''}`, [fileId]);
    return n || null;
  }

  async function rendreNote(storage, alanyaID, f) {
    const id = await porteur(db, alanyaID, f);
    return noteShape(storage, (await lireNote(db, id)) || { file_id: id });
  }

  /** Efface chez MEGA l'audio remplacé ou supprimé ; à défaut, le rapprochement s'en charge. */
  async function effacerAudio(storage, prefixe) {
    if (!prefixe) return;
    try {
      await storage.removePrefix(prefixe);
    } catch (e) {
      console.error(`[Coffre] audio de commentaire ${prefixe} non supprimé (le rapprochement le reprendra) :`, e.message);
    }
  }

  /** `PUT /api/safebox/files/:id/note` — texte du commentaire (null ou vide : effacé). */
  async function setNoteText(alanyaID, fileId, body = {}) {
    const storage = ready();
    const f = await photoAMoi(alanyaID, fileId);
    const texte = R.normalizeNoteText(body.text);
    // Lecture seule : écrire un commentaire ajoute du contenu ; l'effacer reste permis.
    if (texte && !(await canAdd(alanyaID))) throw lectureSeule();
    await tx(async (conn) => {
      const id = await porteur(conn, alanyaID, f);
      const n = await lireNote(conn, id, true);
      if (!texte && !(n && n.audio_prefix)) {
        await conn.query('DELETE FROM safebox_note WHERE file_id = ?', [id]);
      } else {
        await conn.query(
          'INSERT INTO safebox_note (file_id, text) VALUES (?, ?) ON DUPLICATE KEY UPDATE text = VALUES(text)',
          [id, texte],
        );
      }
    });
    return { note: await rendreNote(storage, alanyaID, f) };
  }

  /**
   * `POST /api/safebox/files/:id/note/audio` — réserve la place d'un audio
   * (5 minutes au plus) et rend son adresse d'envoi. Un audio précédent est
   * remplacé.
   */
  async function reserveNoteAudio(alanyaID, fileId, body = {}) {
    const storage = ready();
    const settings = await getSettings();
    const f = await photoAMoi(alanyaID, fileId);
    const { size, plainSize, durationMs } = R.validateNoteAudio(body);
    // Lecture seule : un nouvel audio est refusé. Celui déjà réservé se
    // termine (completeNoteAudio) ; le supprimer reste permis.
    if (!(await canAdd(alanyaID))) throw lectureSeule();
    const quotaBytes = await quotaFor(alanyaID, settings);
    // L'audio va chez le fournisseur de sa photo.
    const prefix = `${providerMark(providerOf(f.prefix))}u/${accountTag(alanyaID, env)}/${crypto.randomUUID()}/`;
    const ancien = await tx(async (conn) => {
      await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      const id = await porteur(conn, alanyaID, f);
      const n = await lireNote(conn, id, true);
      const { usedBytes } = await usageOf(conn, alanyaID);
      const libere = n && n.audio_prefix ? Number(n.audio_bytes) || 0 : 0;
      if (!R.fitsQuota({ usedBytes: usedBytes - libere, quotaBytes, addBytes: size })) {
        throw new SafeboxError('SAFEBOX_QUOTA_EXCEEDED', 409, 'Espace du coffre insuffisant', {
          usedBytes, quotaBytes, neededBytes: size,
        });
      }
      await conn.query(
        `INSERT INTO safebox_note (file_id, audio_prefix, audio_bytes, audio_plain_bytes, audio_duration_ms,
                                   audio_wrapped_key, audio_status, audio_activity_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'pending', NOW())
         ON DUPLICATE KEY UPDATE audio_prefix = VALUES(audio_prefix), audio_bytes = VALUES(audio_bytes),
           audio_plain_bytes = VALUES(audio_plain_bytes), audio_duration_ms = VALUES(audio_duration_ms),
           audio_wrapped_key = NULL, audio_status = 'pending', audio_activity_at = NOW()`,
        [id, prefix, size, plainSize, durationMs],
      );
      return n ? n.audio_prefix : null;
    });
    await effacerAudio(storage, ancien);
    return {
      size,
      url: await storage.uploadUrl(R.blockKey(prefix, 1), size, C.UPLOAD_URL_TTL_S),
      urlTtlSeconds: C.UPLOAD_URL_TTL_S,
    };
  }

  /** `POST /api/safebox/files/:id/note/audio/complete` — vérifie l'objet chez MEGA, range la clé. */
  async function completeNoteAudio(alanyaID, fileId, body = {}) {
    const storage = ready();
    const f = await photoAMoi(alanyaID, fileId);
    const cle = R.decodeFileKey(body.key);
    const id = await porteur(db, alanyaID, f);
    const n = await lireNote(db, id);
    if (!n || !n.audio_prefix || n.audio_status !== 'pending') throw introuvable();
    const objets = await storage.list(n.audio_prefix);
    const recu = objets.find((o) => o.key === R.blockKey(n.audio_prefix, 1));
    if (!recu || Number(recu.size) !== Number(n.audio_bytes)) {
      throw new SafeboxError('SAFEBOX_UPLOAD_INCOMPLETE', 409, "L'audio n'est pas encore arrivé chez MEGA", {
        missing: [1], missingCount: 1, previewMissing: false,
      });
    }
    const [r] = await db.query(
      `UPDATE safebox_note SET audio_wrapped_key = ?, audio_status = 'ready', audio_activity_at = NOW()
        WHERE file_id = ? AND audio_prefix = ? AND audio_status = 'pending'`,
      [wrapFileKey(cle, `note-${id}`, env), id, n.audio_prefix],
    );
    if (!r.affectedRows) throw introuvable(); // remplacé ou déplacé entre-temps
    return { note: await rendreNote(storage, alanyaID, f) };
  }

  /** `DELETE /api/safebox/files/:id/note/audio` — supprime l'audio, garde le texte. */
  async function deleteNoteAudio(alanyaID, fileId) {
    const storage = ready();
    const f = await photoAMoi(alanyaID, fileId);
    const ancien = await tx(async (conn) => {
      const id = await porteur(conn, alanyaID, f);
      const n = await lireNote(conn, id, true);
      if (!n || !n.audio_prefix) return null;
      if (n.text) {
        await conn.query(
          `UPDATE safebox_note SET audio_prefix = NULL, audio_bytes = NULL, audio_plain_bytes = NULL,
             audio_duration_ms = NULL, audio_wrapped_key = NULL, audio_status = NULL, audio_activity_at = NULL
           WHERE file_id = ?`,
          [id],
        );
      } else {
        await conn.query('DELETE FROM safebox_note WHERE file_id = ?', [id]);
      }
      return n.audio_prefix;
    });
    await effacerAudio(storage, ancien);
    return { note: await rendreNote(storage, alanyaID, f) };
  }

  // ── Envois ───────────────────────────────────────────────────────────────

  async function signBlocks(storage, blob, numeros) {
    const geo = { size: Number(blob.stored_bytes), blockSize: Number(blob.block_size), count: Number(blob.block_count) };
    const out = [];
    for (const n of numeros) {
      const size = R.blockSizeOf(n, geo);
      out.push({ n, size, url: await storage.uploadUrl(R.blockKey(blob.prefix, n), size, C.UPLOAD_URL_TTL_S) });
    }
    return out;
  }

  async function signPreview(storage, blob) {
    const size = Number(blob.preview_bytes);
    if (!size) return null;
    return { size, url: await storage.uploadUrl(R.previewKey(blob.prefix), size, C.UPLOAD_URL_TTL_S) };
  }

  /**
   * `POST /api/safebox/uploads` — réserve l'espace et rend les premières
   * adresses d'envoi. La réservation compte dans l'espace dès maintenant.
   */
  async function reserveUpload(alanyaID, body = {}) {
    const storage = ready();
    const settings = await getSettings();
    const nom = R.normalizeName(body.name, C.FILE_NAME_MAX);
    const tailles = R.validateSizes(body, { maxFileBytes: await maxFileFor(alanyaID, settings) });
    const format = R.validateCipherFormat(body.cipherFormat);
    const mime = typeof body.mime === 'string' && body.mime.length <= 127 ? body.mime : null;
    const empreinte = R.normalizeSourceFp(body.sourceFp);
    const count = R.blockCount(tailles.size, C.BLOCK_BYTES);
    const quotaBytes = await quotaFor(alanyaID, settings);
    await ensureAccount(alanyaID);

    const ref = R.normalizeClientRef(body.clientRef);
    const empreinteCompte = empreinte ? sourceFingerprint(alanyaID, empreinte, env) : null;
    // Lu avant la transaction (le verrou a son cache), appliqué plus bas :
    // seulement à un NOUVEL envoi.
    const ajoutPermis = await canAdd(alanyaID);

    const resultat = await tx(async (conn) => {
      // Verrou du compte : deux réservations simultanées ne dépassent pas
      // l'espace, et la seconde voit la première (doublons ci-dessous).
      await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      const dossier = await liveFolder(conn, alanyaID, body.folderId);
      const { ext, famille } = R.assertFamily(dossier.root, nom, settings.extensions);

      // 15/12/2026 : l'application ouverte et la tâche de fond d'Android
      // pouvaient relancer le même envoi en même temps ; chacune réservait,
      // et le fichier arrivait deux fois au coffre.
      // 1. Le même envoi (même référence, même dossier, même taille) : sa
      //    réservation en cours est rendue, ou il est signalé terminé.
      if (ref) {
        try {
          const [[deja]] = await conn.query(
            `SELECT f.id AS file_id, b.id AS blob_id, b.status, b.prefix, b.stored_bytes, b.block_size,
                    b.block_count, b.preview_bytes
               FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id
              WHERE b.alanyaID = ? AND b.client_ref = ? AND f.folder_id = ? AND b.stored_bytes = ?
                AND f.trashed_at IS NULL AND b.status IN ('pending', 'ready')
              ORDER BY b.id DESC LIMIT 1`,
            [alanyaID, ref, dossier.id, tailles.size],
          );
          if (deja) {
            if (deja.status === 'ready') return { termine: true, fileId: Number(deja.file_id) };
            await conn.query('UPDATE safebox_blob SET activity_at = NOW() WHERE id = ?', [deja.blob_id]);
            return { reprise: true, fileId: Number(deja.file_id), blobId: Number(deja.blob_id), blob: deja };
          }
        } catch (e) {
          if (e.code !== 'ER_BAD_FIELD_ERROR') throw e; // migration 122 absente
        }
      }
      // 2. Un AUTRE envoi du même contenu vers le même dossier, en cours depuis
      //    peu : celui-ci est refusé (clés différentes : jamais mélangées).
      //    Un ajout voulu dans un autre dossier ou un autre album passe.
      if (empreinteCompte) {
        try {
          const [[enCours]] = await conn.query(
            `SELECT f.id FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id
              WHERE b.alanyaID = ? AND b.source_fp = ? AND b.status = 'pending' AND f.folder_id = ?
                AND b.activity_at > DATE_SUB(NOW(), INTERVAL 30 MINUTE)
              LIMIT 1`,
            [alanyaID, empreinteCompte, dossier.id],
          );
          if (enCours) {
            throw new SafeboxError('SAFEBOX_ALREADY_UPLOADING', 409, 'Ce fichier est déjà en cours d\'envoi', {
              fileId: Number(enCours.id),
            });
          }
        } catch (e) {
          if (!sansMigration111(e)) throw e;
        }
      }
      // 3. Coffre en lecture seule (Découverte finie, sans abonnement) : pas de
      //    nouvel envoi. Un envoi déjà réservé se termine, qu'il reprenne par
      //    ici (1.) ou par ses blocs (uploadUrls, uploadStatus, completeUpload,
      //    jamais refusés) : sa place était prise quand l'ajout était permis.
      if (!ajoutPermis) throw lectureSeule();

      const { usedBytes } = await usageOf(conn, alanyaID);
      const ajout = tailles.size + tailles.previewSize;
      if (!R.fitsQuota({ usedBytes, quotaBytes, addBytes: ajout })) {
        throw new SafeboxError('SAFEBOX_QUOTA_EXCEEDED', 409, 'Espace du coffre insuffisant', {
          usedBytes, quotaBytes, neededBytes: ajout,
        });
      }
      // Le fournisseur n'est choisi que pour un NOUVEAU blob (une reprise garde le sien).
      const prefix = await nouveauPrefixe(alanyaID, ajout, settings, storage);
      const [b] = await conn.query(
        `INSERT INTO safebox_blob (alanyaID, prefix, block_size, block_count, stored_bytes, plain_bytes,
                                   preview_bytes, cipher_format)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [alanyaID, prefix, C.BLOCK_BYTES, count, tailles.size, tailles.plainSize, tailles.previewSize, format],
      );
      const [f] = await conn.query(
        `INSERT INTO safebox_file (alanyaID, folder_id, blob_id, name, ext, mime, family, original_bytes, compressed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [alanyaID, dossier.id, b.insertId, nom, ext, mime, famille, tailles.originalSize, R.qualityCode(body)],
      );
      // Empreinte et référence dans la même transaction (sous le verrou du
      // compte) : une réservation simultanée les voit.
      if (empreinteCompte) {
        try {
          await conn.query('UPDATE safebox_blob SET source_fp = ? WHERE id = ?', [empreinteCompte, b.insertId]);
        } catch (e) {
          if (!sansMigration111(e)) throw e;
        }
      }
      if (ref) {
        try {
          await conn.query('UPDATE safebox_blob SET client_ref = ? WHERE id = ?', [ref, b.insertId]);
        } catch (e) {
          if (e.code !== 'ER_BAD_FIELD_ERROR') throw e; // migration 122 absente
        }
      }
      return {
        fileId: f.insertId,
        blobId: b.insertId,
        blob: {
          prefix, stored_bytes: tailles.size, block_size: C.BLOCK_BYTES, block_count: count,
          preview_bytes: tailles.previewSize,
        },
      };
    });
    if (resultat.termine) return { fileId: resultat.fileId, completed: true };
    const { fileId, blobId, blob } = resultat;
    if (resultat.reprise) {
      const n = Number(blob.block_count);
      const premiers = [];
      for (let i = 1; i <= Math.min(n, C.BLOCK_URLS_PER_CALL); i += 1) premiers.push(i);
      return {
        fileId,
        blockSize: Number(blob.block_size),
        blockCount: n,
        size: Number(blob.stored_bytes),
        blocks: await signBlocks(storage, blob, premiers),
        preview: await signPreview(storage, blob),
        urlTtlSeconds: C.UPLOAD_URL_TTL_S,
        resumed: true,
      };
    }
    const meta = R.normalizeMeta(body.meta);
    if (meta) {
      try {
        await db.query('UPDATE safebox_blob SET meta = ? WHERE id = ?', [JSON.stringify(meta), blobId]);
      } catch (e) {
        if (e.code !== 'ER_BAD_FIELD_ERROR') throw e; // migration 104 absente : sans détails
      }
    }

    const premiers = [];
    for (let n = 1; n <= Math.min(count, C.BLOCK_URLS_PER_CALL); n += 1) premiers.push(n);
    return {
      fileId,
      blockSize: C.BLOCK_BYTES,
      blockCount: count,
      size: tailles.size,
      blocks: await signBlocks(storage, blob, premiers),
      preview: await signPreview(storage, blob),
      urlTtlSeconds: C.UPLOAD_URL_TTL_S,
    };
  }

  /** Un envoi en cours du compte, ou 404. */
  async function pendingUpload(alanyaID, fileId) {
    const id = R.parseId(fileId);
    if (!id) throw introuvable();
    const [[f]] = await db.query(
      `${FICHIER} WHERE f.id = ? AND f.alanyaID = ? AND b.status = 'pending'`,
      [id, alanyaID],
    );
    if (!f) throw introuvable();
    return f;
  }

  const toucher = (blobId) => db.query('UPDATE safebox_blob SET activity_at = NOW() WHERE id = ?', [blobId]);

  /** `POST /api/safebox/uploads/:id/blocks` — adresses de blocs choisis (suivants ou expirés). */
  async function uploadUrls(alanyaID, fileId, body = {}) {
    const storage = ready();
    const f = await pendingUpload(alanyaID, fileId);
    const count = Number(f.block_count);
    const numeros = Array.isArray(body.blocks) ? body.blocks.map(Number) : [];
    if (numeros.length > C.BLOCK_URLS_PER_CALL
        || numeros.some((n) => !Number.isInteger(n) || n < 1 || n > count)
        || new Set(numeros).size !== numeros.length
        || (!numeros.length && !body.preview)) {
      throw new SafeboxError('SAFEBOX_INVALID_BLOCKS', 400, 'Numéros de blocs invalides', {
        blockCount: count, maxPerCall: C.BLOCK_URLS_PER_CALL,
      });
    }
    await toucher(f.blob_id);
    return {
      blocks: await signBlocks(storage, f, numeros),
      preview: body.preview ? await signPreview(storage, f) : null,
      urlTtlSeconds: C.UPLOAD_URL_TTL_S,
    };
  }

  async function compare(storage, f) {
    const objets = await storage.list(f.prefix);
    return R.compareBlocks(objets, {
      prefix: f.prefix,
      size: Number(f.stored_bytes),
      blockSize: Number(f.block_size),
      count: Number(f.block_count),
      previewSize: Number(f.preview_bytes),
    });
  }

  /** `GET /api/safebox/uploads/:id/blocks` — ce que MEGA a déjà reçu, pour reprendre. */
  async function uploadStatus(alanyaID, fileId) {
    const storage = ready();
    const f = await pendingUpload(alanyaID, fileId);
    await toucher(f.blob_id);
    const etat = await compare(storage, f);
    return {
      blockCount: Number(f.block_count),
      received: etat.recus,
      missing: etat.manquants,
      previewMissing: etat.apercuManquant,
    };
  }

  /**
   * `POST /api/safebox/uploads/:id/complete` — vérifie chez MEGA que chaque
   * bloc est là, à sa taille exacte, range la clé, et le fichier apparaît.
   */
  async function completeUpload(alanyaID, fileId, body = {}) {
    const storage = ready();
    const cle = R.decodeFileKey(body.key);
    // Rejouable (14/12/2026) : la réponse d'une fin d'envoi réussie peut se
    // perdre (coupure, délai du téléphone dépassé), et l'application la
    // redemande. Déjà terminé avec la même clé : le fichier, au lieu d'un
    // 404 qui faisait croire à un échec (« Réessayer » renvoyait tout le
    // fichier, en double dans le coffre).
    const deja = await dejaTermine(alanyaID, fileId, cle);
    if (deja) return fileShape(deja, storage);
    const f = await pendingUpload(alanyaID, fileId);
    const etat = await compare(storage, f);
    if (etat.manquants.length || etat.apercuManquant) {
      await toucher(f.blob_id);
      throw new SafeboxError('SAFEBOX_UPLOAD_INCOMPLETE', 409, 'Des blocs manquent encore', {
        missing: etat.manquants.slice(0, 200),
        missingCount: etat.manquants.length,
        previewMissing: etat.apercuManquant,
      });
    }
    const [r] = await db.query(
      `UPDATE safebox_blob SET status = 'ready', wrapped_key = ?, completed_at = NOW(), activity_at = NOW()
        WHERE id = ? AND status = 'pending'`,
      [wrapFileKey(cle, f.blob_id, env), f.blob_id],
    );
    if (!r.affectedRows) {
      // Deux fins d'envoi en même temps : l'autre a gagné, même résultat.
      const gagnant = await dejaTermine(alanyaID, fileId, cle);
      if (gagnant) return fileShape(gagnant, storage);
      throw introuvable(); // abandonné entre-temps
    }
    const [[pret]] = await db.query(`${FICHIER} WHERE f.id = ? AND f.alanyaID = ?`, [f.id, alanyaID]);
    return fileShape(pret, storage);
  }

  /** Le fichier de cet envoi s'il est déjà terminé avec la clé [cle], sinon null. */
  async function dejaTermine(alanyaID, fileId, cle) {
    const id = R.parseId(fileId);
    if (!id) return null;
    const [[f]] = await db.query(
      `${FICHIER} WHERE f.id = ? AND f.alanyaID = ? AND b.status = 'ready' AND f.trashed_at IS NULL`,
      [id, alanyaID],
    );
    if (!f || !f.wrapped_key) return null;
    try {
      return unwrapFileKey(f.wrapped_key, f.blob_id, env).equals(cle) ? f : null;
    } catch {
      return null;
    }
  }

  /** `DELETE /api/safebox/uploads/:id` — abandonne l'envoi et libère l'espace réservé. */
  async function cancelUpload(alanyaID, fileId) {
    const storage = ready();
    const f = await pendingUpload(alanyaID, fileId);
    await db.query('DELETE FROM safebox_file WHERE id = ? AND alanyaID = ?', [f.id, alanyaID]);
    await collectOrphans(db, storage, { blobIds: [Number(f.blob_id)] })
      .catch((e) => console.error('[Coffre] ménage après abandon :', e.message));
    return { ok: true };
  }

  // ── Corbeille ────────────────────────────────────────────────────────────

  /** `GET /api/safebox/trash` — ce qui a été mis à la corbeille, et quand cela partira. */
  async function listTrash(alanyaID) {
    const storage = ready();
    const jours = await trashDays();
    const [dossiers] = await db.query(
      `SELECT fo.id, fo.parent_id, fo.root, fo.name, fo.depth, fo.created_at, fo.updated_at, fo.trashed_at,
              (SELECT COALESCE(SUM(b.stored_bytes + b.preview_bytes), 0)
                 FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
                WHERE f.trashed_by_folder = fo.id) AS octets,
              (SELECT COUNT(*) FROM safebox_file f WHERE f.trashed_by_folder = fo.id) AS fichiers
         FROM safebox_folder fo
        WHERE fo.alanyaID = ? AND fo.trashed_at IS NOT NULL AND fo.trashed_by_folder IS NULL
        ORDER BY fo.trashed_at DESC`,
      [alanyaID],
    );
    const [fichiers] = await db.query(
      `${FICHIER} WHERE f.alanyaID = ? AND f.trashed_at IS NOT NULL AND f.trashed_by_folder IS NULL
        AND b.status = 'ready' ORDER BY f.trashed_at DESC LIMIT 1000`,
      [alanyaID],
    );
    const echeance = (d) => new Date(new Date(d).getTime() + jours * 86_400_000);
    return {
      trashDays: jours,
      folders: dossiers.map((d) => ({
        ...folderShape(d),
        trashedAt: d.trashed_at,
        purgeAt: echeance(d.trashed_at),
        storedBytes: Number(d.octets),
        files: Number(d.fichiers),
      })),
      files: await Promise.all((await enrichir(fichiers)).map(async (f) => ({
        ...(await fileShape(f, storage)),
        trashedAt: f.trashed_at,
        purgeAt: echeance(f.trashed_at),
      }))),
    };
  }

  /** Supprime des lignes de la corbeille puis, chez MEGA, les blobs devenus orphelins. */
  async function supprimerDefinitivement(storage, alanyaID, { fichierId = null, dossierId = null } = {}) {
    const blobIds = await tx(async (conn) => {
      let ids;
      if (fichierId) {
        [ids] = await conn.query(
          'SELECT blob_id FROM safebox_file WHERE id = ? AND alanyaID = ? AND trashed_at IS NOT NULL AND trashed_by_folder IS NULL',
          [fichierId, alanyaID],
        );
        if (!ids.length) throw introuvable();
        await conn.query('DELETE FROM safebox_file WHERE id = ?', [fichierId]);
      } else if (dossierId) {
        const [[d]] = await conn.query(
          'SELECT id, path FROM safebox_folder WHERE id = ? AND alanyaID = ? AND trashed_at IS NOT NULL AND trashed_by_folder IS NULL',
          [dossierId, alanyaID],
        );
        if (!d) throw introuvable();
        // Tout ce qui est dessous, y compris un sous-dossier mis à la corbeille
        // à part avant lui : la cascade l'emporte aussi.
        [ids] = await conn.query(
          `SELECT f.blob_id FROM safebox_file f JOIN safebox_folder fo ON fo.id = f.folder_id
            WHERE f.alanyaID = ? AND fo.path LIKE CONCAT(?, '%')`,
          [alanyaID, d.path],
        );
        await conn.query('DELETE FROM safebox_folder WHERE id = ?', [d.id]);
      } else {
        [ids] = await conn.query('SELECT blob_id FROM safebox_file WHERE alanyaID = ? AND trashed_at IS NOT NULL', [alanyaID]);
        await conn.query('DELETE FROM safebox_file WHERE alanyaID = ? AND trashed_at IS NOT NULL', [alanyaID]);
        await conn.query(
          'DELETE FROM safebox_folder WHERE alanyaID = ? AND trashed_at IS NOT NULL AND trashed_by_folder IS NULL',
          [alanyaID],
        );
      }
      return [...new Set(ids.map((r) => Number(r.blob_id)))];
    });
    // « Vider la corbeille » supprime tout de suite chez MEGA ; ce qui échoue
    // ici est repris par la purge de la nuit.
    await collectOrphans(db, storage, { blobIds })
      .catch((e) => console.error('[Coffre] ménage après suppression :', e.message));
    return { ok: true, files: blobIds.length };
  }

  /** `DELETE /api/safebox/trash` — vide la corbeille. */
  async function emptyTrash(alanyaID) {
    return supprimerDefinitivement(ready(), alanyaID);
  }

  /** `DELETE /api/safebox/trash/files/:id` — supprime définitivement un fichier. */
  async function deleteTrashedFile(alanyaID, fileId) {
    const id = R.parseId(fileId);
    if (!id) throw introuvable();
    return supprimerDefinitivement(ready(), alanyaID, { fichierId: id });
  }

  /** `DELETE /api/safebox/trash/folders/:id` — supprime définitivement un dossier et son contenu. */
  async function deleteTrashedFolder(alanyaID, folderId) {
    const id = R.parseId(folderId);
    if (!id) throw introuvable();
    return supprimerDefinitivement(ready(), alanyaID, { dossierId: id });
  }

  // ── Sauvegarde automatique (lot 10) ──────────────────────────────────────
  //
  // Le téléphone calcule l'empreinte de l'original de chaque fichier ; le
  // serveur la lie au compte (`sourceFingerprint`) et la garde sur le blob.
  // Avant d'envoyer, le téléphone demande ce que le coffre a déjà : rien n'est
  // renvoyé deux fois, et ce que l'inscrit a supprimé du coffre n'y revient
  // pas (« ne plus sauvegarder », migration 111).

  const sansMigration111 = (e) => e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR';

  /**
   * Ces contenus viennent de passer à la corbeille : ceux qui ne sont plus
   * nulle part dans mon coffre ne seront plus sauvegardés.
   */
  async function retenirSuppression(conn, alanyaID, blobIds) {
    const ids = [...new Set(blobIds.map(Number).filter(Boolean))];
    if (!ids.length) return;
    try {
      await conn.query(
        `INSERT IGNORE INTO safebox_backup_skip (alanyaID, source_fp)
         SELECT DISTINCT ?, b.source_fp FROM safebox_blob b
          WHERE b.id IN (?) AND b.source_fp IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM safebox_file f
                             WHERE f.blob_id = b.id AND f.alanyaID = ? AND f.trashed_at IS NULL)`,
        [alanyaID, ids, alanyaID],
      );
    } catch (e) {
      if (!sansMigration111(e)) throw e;
    }
  }

  /** Revenus de la corbeille : ils se sauvegardent de nouveau. */
  async function oublierSuppression(conn, alanyaID, blobIds) {
    const ids = [...new Set(blobIds.map(Number).filter(Boolean))];
    if (!ids.length) return;
    try {
      await conn.query(
        `DELETE s FROM safebox_backup_skip s JOIN safebox_blob b ON b.source_fp = s.source_fp
          WHERE s.alanyaID = ? AND b.id IN (?)`,
        [alanyaID, ids],
      );
    } catch (e) {
      if (!sansMigration111(e)) throw e;
    }
  }

  /**
   * `POST /api/safebox/backup/check` — pour chaque empreinte d'original
   * (`fps`), ce que le coffre en a :
   *   saved     dans le dossier de son type (Photos, Vidéos…), rien à faire ;
   *   elsewhere seulement ailleurs (un album, Partager) — avec `link`, il est
   *             ajouté sans copie au dossier de son type et devient `saved` ;
   *   uploading un envoi est en cours (autre appareil, réinstallation) ;
   *   skip      supprimé du coffre par l'inscrit : ne plus sauvegarder ;
   *   new       à envoyer.
   * Avec saved et elsewhere, `original` : une des copies prêtes est en
   * qualité Original (11/11/2026) — l'application ne retire du téléphone
   * que ce que le coffre garde en Original.
   */
  async function backupCheck(alanyaID, body = {}) {
    ready();
    await assertSixDossiers();
    const fps = R.sourceFps(body.fps);
    const racines = await ensureAccount(alanyaID);
    const parEmpreinte = new Map(fps.map((fp) => [sourceFingerprint(alanyaID, fp, env), fp]));
    const empreintes = [...parEmpreinte.keys()];
    const results = Object.fromEntries(fps.map((fp) => [fp, { state: 'new' }]));
    let fichiers;
    try {
      [fichiers] = await db.query(
        `SELECT f.id, f.family, f.compressed, fo.root, b.id AS blob_id, b.status, b.source_fp
           FROM safebox_file f
           JOIN safebox_blob b ON b.id = f.blob_id
           JOIN safebox_folder fo ON fo.id = f.folder_id
          WHERE f.alanyaID = ? AND f.trashed_at IS NULL AND b.source_fp IN (?)
          ORDER BY f.id`,
        [alanyaID, empreintes],
      );
    } catch (e) {
      if (sansMigration111(e)) throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Coffre-fort en cours de mise à jour');
      throw e;
    }
    const [sautes] = await db.query(
      'SELECT source_fp FROM safebox_backup_skip WHERE alanyaID = ? AND source_fp IN (?)',
      [alanyaID, empreintes],
    );
    for (const x of sautes) results[parEmpreinte.get(x.source_fp)] = { state: 'skip' };
    const ailleurs = new Map();
    const originaux = new Set();
    for (const f of fichiers) {
      if (f.status === 'ready' && Number(f.compressed) === 0) originaux.add(parEmpreinte.get(f.source_fp));
    }
    for (const f of fichiers) {
      const fp = parEmpreinte.get(f.source_fp);
      const r = results[fp];
      if (f.status !== 'ready') {
        if (r.state === 'new') results[fp] = { state: 'uploading' };
      } else if (f.root === f.family) {
        results[fp] = { state: 'saved', fileId: Number(f.id) };
      } else if (r.state !== 'saved') {
        results[fp] = { state: 'elsewhere', fileId: Number(f.id) };
        ailleurs.set(fp, f);
      }
    }
    if (body.link === true) {
      for (const [fp, f] of ailleurs) {
        if (results[fp].state !== 'elsewhere') continue;
        const fileId = await tx(async (conn) => {
          // Verrou du blob : voir addToFolder.
          const [[b]] = await conn.query('SELECT status FROM safebox_blob WHERE id = ? FOR UPDATE', [f.blob_id]);
          if (!b || b.status !== 'ready') return null;
          const [[src]] = await conn.query(`${FICHIER} WHERE f.id = ?`, [f.id]);
          const [r] = await conn.query(
            `INSERT INTO safebox_file (alanyaID, folder_id, blob_id, name, ext, mime, family, original_bytes, compressed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [alanyaID, racines[src.family].id, f.blob_id, src.name, src.ext, src.mime, src.family,
              src.original_bytes, Number(src.compressed)],
          );
          return r.insertId;
        });
        if (fileId) results[fp] = { state: 'saved', fileId: Number(fileId), linked: true };
      }
    }
    for (const [fp, r] of Object.entries(results)) {
      if (r.state === 'saved' || r.state === 'elsewhere') r.original = originaux.has(fp);
    }
    return { results };
  }

  /** `POST /api/safebox/backup/skip` — « ne plus sauvegarder » ces originaux (`fps`). */
  async function backupSkip(alanyaID, body = {}) {
    ready();
    const fps = R.sourceFps(body.fps);
    try {
      await db.query(
        'INSERT IGNORE INTO safebox_backup_skip (alanyaID, source_fp) VALUES ?',
        [fps.map((fp) => [alanyaID, sourceFingerprint(alanyaID, fp, env)])],
      );
    } catch (e) {
      if (sansMigration111(e)) throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Coffre-fort en cours de mise à jour');
      throw e;
    }
    return { ok: true, skipped: fps.length };
  }

  // ── Partage entre inscrits (lots 3 et 9) ─────────────────────────────────
  //
  // Le message (type 11, utils/safeboxShareMessage.js) ne porte que le numéro
  // du partage. Tout le reste est remis ici, aux membres ACTUELS de la
  // discussion : un membre qui quitte un groupe perd l'accès. Le fichier reste
  // dans le coffre de l'expéditeur, sur son espace ; dès qu'il le met à la
  // corbeille, le partage est retiré.
  //
  // Un partage porte un fichier (`kind` « file », `file_id`) ou, depuis le
  // lot 9, un lot — un album ou une sélection — dont les éléments sont dans
  // `safebox_share_item` (migration 109). La limite de téléchargements compte
  // par partage : ce qui est téléchargé d'un même lot dans les deux heures
  // compte une fois.

  const retire = () => new SafeboxError('SAFEBOX_SHARE_REVOKED', 410, "Fichier retiré par l'expéditeur");
  const estLot = (s) => s.kind === 'batch';
  const avatar = (url) => (url && url !== 'NON DEFINI' ? url : null);

  async function estMembre(conn, conversationId, alanyaID) {
    const [r] = await conn.query(
      'SELECT 1 FROM conv_participants WHERE conversID = ? AND alanyaID = ? LIMIT 1',
      [conversationId, alanyaID],
    );
    return r.length > 0;
  }

  /**
   * Les fichiers d'un nouveau partage : un album (`folderId`), plusieurs
   * (`fileIds`) ou un seul (`fileId`). Avec `subfolders`, `fileIds` limite
   * l'album à ces fichiers (une grande liste part en plusieurs cartes) ; avec
   * `again`, ils gardent les sous-dossiers de cet envoi à moi.
   */
  async function fichiersAPartager(alanyaID, body) {
    if (body.folderId != null) {
      const dossier = await liveFolder(db, alanyaID, body.folderId);
      // Avec ses sous-dossiers (28/12/2026), quand l'application le demande.
      const entier = body.subfolders === true && await avecRecus();
      let dossiers = [];
      if (entier) {
        [dossiers] = await db.query(
          `SELECT id, parent_id, name FROM safebox_folder
            WHERE alanyaID = ? AND path LIKE CONCAT(?, '%') AND id <> ? AND trashed_at IS NULL`,
          [alanyaID, dossier.path, dossier.id],
        );
      }
      const choisis = entier && body.fileIds != null ? R.shareFileIds(body.fileIds) : null;
      const [rows] = await db.query(
        `${FICHIER} WHERE f.folder_id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
          ${choisis ? 'AND f.id IN (?)' : ''}
          ORDER BY ${await cleDeTri()} DESC LIMIT ${C.SHARE_MAX_ITEMS + 1}`,
        [[dossier.id, ...dossiers.map((d) => d.id)], alanyaID, ...(choisis ? [choisis] : [])],
      );
      // Un fichier déplacé ou jeté pendant l'envoi : on le dit, on n'envoie pas moins en silence.
      if (choisis && rows.length !== choisis.length) throw introuvable();
      if (!rows.length) throw new SafeboxError('SAFEBOX_SHARE_INVALID', 400, 'Cet album est vide');
      if (rows.length > C.SHARE_MAX_ITEMS) {
        throw new SafeboxError('SAFEBOX_SHARE_TOO_MANY', 400, `${C.SHARE_MAX_ITEMS} fichiers au plus par partage`, {
          max: C.SHARE_MAX_ITEMS,
        });
      }
      if (!entier) return { fichiers: rows, lot: true, titre: dossier.name };
      const { elements, folderCount } = R.filesByFolder(dossier.id, dossiers, rows);
      return {
        fichiers: elements.map((e) => e.fichier),
        chemins: elements.map((e) => e.chemin),
        sousDossiers: folderCount,
        lot: true,
        titre: dossier.name,
      };
    }
    if (body.fileIds != null) {
      const ids = R.shareFileIds(body.fileIds);
      const [rows] = await db.query(
        `${FICHIER} WHERE f.id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
        [ids, alanyaID],
      );
      if (rows.length !== ids.length) throw introuvable();
      const parId = new Map(rows.map((r) => [Number(r.id), r]));
      const out = { fichiers: ids.map((id) => parId.get(id)), lot: ids.length > 1, titre: null };
      const dejaEnvoye = R.parseId(body.again);
      if (!dejaEnvoye || !out.lot || !(await avecRecus())) return out;
      const [items] = await db.query(
        `SELECT i.file_id, i.folder_path FROM safebox_share_item i JOIN safebox_share s ON s.id = i.share_id
          WHERE s.id = ? AND s.sender_id = ? AND i.file_id IN (?)`,
        [dejaEnvoye, alanyaID, ids],
      );
      const chemins = new Map(items.map((i) => [Number(i.file_id), R.folderPath(i.folder_path)]));
      out.chemins = ids.map((id) => chemins.get(id) ?? []);
      out.sousDossiers = new Set(out.chemins.flatMap((c) => c.map((_, i) => JSON.stringify(c.slice(0, i + 1))))).size;
      return out;
    }
    return { fichiers: [await liveFile(db, alanyaID, body.fileId)], lot: false, titre: null };
  }

  /**
   * `POST /api/safebox/shares` — partager dans une discussion dont je suis
   * membre : un fichier (`fileId`), plusieurs (`fileIds`, avec un `title`) ou
   * un album (`folderId` : ses fichiers ; avec `subfolders`, ses
   * sous-dossiers aussi, qui arrivent tels quels). Un seul
   * fichier fait un partage simple, que les anciennes applications lisent.
   * `cover` : mes fichiers des quatre premiers éléments, d'où l'application
   * tire les mini-images floues du message.
   */
  async function createShare(alanyaID, body = {}) {
    ready();
    const conv = R.parseId(body.conversationId);
    if (!conv) throw introuvable();
    const { fichiers, lot, titre, chemins = null, sousDossiers = 0 } = await fichiersAPartager(alanyaID, body);
    if (!(await estMembre(db, conv, alanyaID))) throw introuvable();
    // « Empêcher l'enregistrement » (22/12/2026) : choisi ici, jamais modifié.
    const noSave = body.noSave === true;
    if (!lot) {
      const f = fichiers[0];
      const [r] = await db.query(
        `INSERT INTO safebox_share (file_id, conversation_id, sender_id, name, mime, family, plain_bytes, no_save)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [f.id, conv, alanyaID, f.name, f.mime, f.family, Number(f.plain_bytes), noSave ? 1 : 0],
      );
      return {
        shareId: r.insertId,
        kind: 'file',
        name: f.name,
        mime: f.mime,
        family: f.family,
        plainBytes: Number(f.plain_bytes),
        count: 1,
        families: null,
        meta: await metaDe(f.blob_id),
        cover: [Number(f.id)],
        noSave,
      };
    }
    const resume = R.batchSummary(fichiers);
    const nom = body.title != null ? R.normalizeTitle(body.title, C.FILE_NAME_MAX) : (titre || fichiers[0].name);
    const shareId = await tx(async (conn) => {
      const [r] = await conn.query(
        `INSERT INTO safebox_share (file_id, kind, conversation_id, sender_id, name, mime, family, plain_bytes, item_count, families, no_save)
         VALUES (NULL, 'batch', ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        [conv, alanyaID, nom, resume.family, resume.plainBytes, resume.count, JSON.stringify(resume.families), noSave ? 1 : 0],
      );
      await conn.query(
        'INSERT INTO safebox_share_item (share_id, position, file_id, name, mime, family, plain_bytes) VALUES ?',
        [fichiers.map((f, i) => [r.insertId, i, f.id, f.name, f.mime, f.family, Number(f.plain_bytes)])],
      );
      if (sousDossiers) {
        await conn.query('UPDATE safebox_share SET folder_count = ? WHERE id = ?', [sousDossiers, r.insertId]);
        const parChemin = new Map();
        chemins.forEach((c, i) => {
          if (!c.length) return;
          const k = JSON.stringify(c);
          if (!parChemin.has(k)) parChemin.set(k, []);
          parChemin.get(k).push(i);
        });
        for (const [k, positions] of parChemin) {
          await conn.query(
            'UPDATE safebox_share_item SET folder_path = CAST(? AS JSON) WHERE share_id = ? AND position IN (?)',
            [k, r.insertId, positions],
          );
        }
      }
      return r.insertId;
    });
    return {
      shareId,
      kind: 'batch',
      name: nom,
      mime: null,
      family: resume.family,
      plainBytes: resume.plainBytes,
      count: resume.count,
      families: resume.families,
      folderCount: sousDossiers,
      meta: null,
      cover: fichiers.slice(0, 4).map((f) => Number(f.id)),
      noSave,
    };
  }

  /**
   * Le partage si le demandeur est membre de sa discussion (sinon 404), et,
   * pour un fichier seul, celui de l'expéditeur s'il est encore disponible
   * (hors corbeille, partage non retiré).
   */
  async function partageVisible(alanyaID, shareId) {
    const id = R.parseId(shareId);
    if (!id) throw introuvable();
    const [[s]] = await db.query(
      `SELECT s.* FROM safebox_share s
         JOIN conv_participants cp ON cp.conversID = s.conversation_id AND cp.alanyaID = ?
        WHERE s.id = ?`,
      [alanyaID, id],
    );
    if (!s) throw introuvable();
    let fichier = null;
    if (s.file_id && !s.revoked_at) {
      const [[f]] = await db.query(
        `${FICHIER} WHERE f.id = ? AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
        [s.file_id, s.sender_id],
      );
      fichier = f || null;
    }
    return { s, fichier };
  }

  /**
   * Les éléments d'un lot dans l'ordre, après la position `apres`, chacun avec
   * le fichier de l'expéditeur s'il est encore disponible (null sinon, et
   * pour tous quand le partage est retiré).
   */
  async function elementsDu(s, { apres = -1, limite = C.SHARE_MAX_ITEMS } = {}) {
    const [items] = await db.query(
      'SELECT * FROM safebox_share_item WHERE share_id = ? AND position > ? ORDER BY position LIMIT ?',
      [s.id, apres, limite],
    );
    const ids = s.revoked_at ? [] : items.map((i) => i.file_id).filter(Boolean);
    const vivants = new Map();
    if (ids.length) {
      const [rows] = await db.query(
        `${FICHIER} WHERE f.id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
        [ids, s.sender_id],
      );
      for (const f of rows) vivants.set(Number(f.id), f);
    }
    return items.map((item) => ({ item, fichier: vivants.get(Number(item.file_id)) ?? null }));
  }

  /** Un élément d'un lot (404 s'il n'en fait pas partie), et son fichier s'il est disponible. */
  async function elementDuLot(s, itemId) {
    const id = R.parseId(itemId);
    if (!id) {
      throw new SafeboxError('SAFEBOX_SHARE_ITEM_REQUIRED', 400, 'Mettez à jour AlanyaBox pour ouvrir ce partage');
    }
    const [[item]] = await db.query('SELECT * FROM safebox_share_item WHERE id = ? AND share_id = ?', [id, s.id]);
    if (!item) throw introuvable();
    if (s.revoked_at || !item.file_id) return null;
    const [[f]] = await db.query(
      `${FICHIER} WHERE f.id = ? AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
      [item.file_id, s.sender_id],
    );
    return f || null;
  }

  /** Mes fichiers (hors corbeille) qui désignent ces contenus : blob → fichier. */
  async function mesContenus(alanyaID, blobIds) {
    const ids = [...new Set(blobIds.map(Number).filter(Boolean))];
    const out = new Map();
    if (!ids.length) return out;
    const [rows] = await db.query(
      'SELECT MIN(id) AS id, blob_id FROM safebox_file WHERE alanyaID = ? AND blob_id IN (?) AND trashed_at IS NULL GROUP BY blob_id',
      [alanyaID, ids],
    );
    for (const r of rows) out.set(Number(r.blob_id), Number(r.id));
    return out;
  }

  const shareShape = (s, disponible, extra = {}) => ({
    id: Number(s.id),
    conversationId: Number(s.conversation_id),
    senderId: Number(s.sender_id),
    kind: estLot(s) ? 'batch' : 'file',
    name: s.name,
    mime: s.mime,
    family: s.family,
    plainBytes: Number(s.plain_bytes),
    count: estLot(s) ? Number(s.item_count) : 1,
    families: estLot(s) ? R.normalizeFamilies(s.families) : null,
    folderCount: Number(s.folder_count || 0),
    createdAt: s.created_at,
    available: Boolean(disponible),
    // Retiré par l'expéditeur (« Retirer le partage », lot 9) ou par la
    // modération ; mis à la corbeille, le fichier rend seulement `available` faux.
    removedByModeration: Boolean(s.revoked_at) && s.revoked_by !== 'sender',
    revokedBySender: Boolean(s.revoked_at) && s.revoked_by === 'sender',
    // Sans enregistrement (migration 128) : pas de « Garder dans mon coffre »,
    // pas de « Télécharger » des photos et vidéos chez le destinataire.
    noSave: Boolean(Number(s.no_save || 0)),
    ...extra,
  });

  /**
   * Un élément tel que l'écran ouvert depuis la carte l'affiche, clé comprise
   * (le demandeur est membre de la discussion). `id` 0 désigne le fichier
   * d'un partage simple.
   */
  async function elementShape(storage, { item, fichier: f }, details, miens) {
    const out = {
      id: Number(item.id),
      position: Number(item.position),
      name: item.name,
      ext: R.extensionOf(item.name),
      mime: item.mime,
      family: item.family,
      plainBytes: Number(item.plain_bytes),
      available: Boolean(f),
      // Sous-dossiers de l'envoi : ["Gospel"] ; vide, directement dedans.
      path: R.folderPath(item.folder_path),
    };
    if (!f) return out;
    const d = details.get(Number(f.blob_id));
    out.storedBytes = taille(f);
    out.quality = R.qualityName(f.compressed);
    out.meta = d?.meta ?? null;
    out.lost = Boolean(d?.lostAt);
    out.key = unwrapFileKey(f.wrapped_key, f.blob_id, env).toString('base64');
    out.previewUrl = Number(f.preview_bytes) > 0
      ? await storage.downloadUrl(R.previewKey(f.prefix), C.PREVIEW_URL_TTL_S)
      : null;
    out.savedFileId = miens.get(Number(f.blob_id)) ?? null;
    return out;
  }

  /** Le fichier d'un partage simple, vu comme l'élément 0. */
  const elementSimple = (s, fichier) => ({
    item: { id: 0, position: 0, name: s.name, mime: s.mime, family: s.family, plain_bytes: s.plain_bytes },
    fichier,
  });

  async function elementsShape(storage, alanyaID, elements) {
    const blobs = elements.filter((e) => e.fichier).map((e) => e.fichier.blob_id);
    const details = await detailsDe(blobs);
    const miens = await mesContenus(alanyaID, blobs);
    return Promise.all(elements.map((e) => elementShape(storage, e, details, miens)));
  }

  async function expediteurDe(s) {
    const [[u]] = await db.query('SELECT nom, pseudo, avatar_url FROM users WHERE alanyaID = ?', [s.sender_id]);
    return { id: Number(s.sender_id), name: u ? (u.nom || u.pseudo || null) : null, avatarUrl: avatar(u?.avatar_url) };
  }

  /** Les contenus d'un partage (fichier seul ou éléments d'un lot), tant que les fichiers existent. */
  async function blobsDu(s) {
    const [rows] = estLot(s)
      ? await db.query(
        `SELECT DISTINCT f.blob_id FROM safebox_share_item i JOIN safebox_file f ON f.id = i.file_id
          WHERE i.share_id = ?`,
        [s.id],
      )
      : await db.query('SELECT blob_id FROM safebox_file WHERE id = ?', [s.file_id || 0]);
    return rows.map((r) => Number(r.blob_id));
  }

  /**
   * Le suivi chez l'expéditeur : chaque membre actuel de la discussion (sauf
   * lui), et s'il a gardé le contenu dans son coffre, l'a téléchargé, ou pas
   * encore.
   */
  async function suiviDu(s) {
    const [membres] = await db.query(
      `SELECT u.alanyaID, u.nom, u.pseudo, u.avatar_url
         FROM conv_participants cp JOIN users u ON u.alanyaID = cp.alanyaID
        WHERE cp.conversID = ? AND cp.alanyaID <> ?
        ORDER BY u.nom, u.alanyaID`,
      [s.conversation_id, s.sender_id],
    );
    const recus = new Map();
    try {
      const [rows] = await db.query('SELECT alanyaID, received_at FROM safebox_share_recipient WHERE share_id = ?', [s.id]);
      for (const r of rows) recus.set(Number(r.alanyaID), r.received_at);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    const gardes = new Set();
    const blobs = await blobsDu(s);
    if (blobs.length && membres.length) {
      const [rows] = await db.query(
        'SELECT DISTINCT alanyaID FROM safebox_file WHERE blob_id IN (?) AND alanyaID IN (?) AND trashed_at IS NULL',
        [blobs, membres.map((m) => m.alanyaID)],
      );
      for (const r of rows) gardes.add(Number(r.alanyaID));
    }
    return membres.map((m) => {
      const id = Number(m.alanyaID);
      return {
        alanyaID: id,
        name: m.nom || m.pseudo || null,
        avatarUrl: avatar(m.avatar_url),
        state: gardes.has(id) ? 'saved' : recus.has(id) ? 'downloaded' : 'pending',
        at: recus.get(id) ?? null,
      };
    });
  }

  const resumeSuivi = (membres) => ({
    members: membres.length,
    downloaded: membres.filter((m) => m.state === 'downloaded').length,
    saved: membres.filter((m) => m.state === 'saved').length,
  });

  /**
   * `GET /api/safebox/shares/:id` — la carte du message : état, expéditeur,
   * aperçu et clé (membres seulement). Un lot rend les quatre premiers
   * éléments disponibles (`cover`, la mosaïque) ; l'expéditeur reçoit en plus
   * le résumé du suivi (`tracking`, « téléchargé par 2 sur 7 ») et ses
   * fichiers encore disponibles (`fileIds`, pour « Envoyer ailleurs »).
   */
  /** Ce qui reste des N téléchargements du jour de ce partage, ou null sans limite. */
  async function telechargementsRestants(shareId, alanyaID) {
    const limite = shareDownloadsLimit(await getSettings());
    if (limite == null) return null;
    const [[r]] = await db.query(
      'SELECT COUNT(*) AS n FROM safebox_share_download WHERE share_id = ? AND alanyaID = ? AND created_at >= ?',
      [shareId, alanyaID, doualaDay().start],
    );
    return Math.max(0, limite - Number(r.n));
  }

  async function shareInfo(alanyaID, shareId) {
    const storage = ready();
    const { s, fichier } = await partageVisible(alanyaID, shareId);
    const expediteur = Number(s.sender_id) === Number(alanyaID);
    const extra = { isSender: expediteur, sender: await expediteurDe(s) };
    if (expediteur) extra.tracking = resumeSuivi(await suiviDu(s));
    // Téléchargements qui restent aujourd'hui (21/12/2026) ; null sans limite.
    if (!expediteur) extra.downloadsLeft = await telechargementsRestants(s.id, alanyaID);
    if (estLot(s)) {
      const dispo = (await elementsDu(s)).filter((e) => e.fichier);
      extra.availableCount = dispo.length;
      if (expediteur) extra.fileIds = dispo.map((e) => Number(e.fichier.id));
      extra.cover = await elementsShape(storage, alanyaID, dispo.slice(0, 4));
      if (dispo.length) {
        // Par élément : une chanson présente dans deux listes compte deux fois
        // des deux côtés.
        const miens = await mesContenus(alanyaID, dispo.map((e) => e.fichier.blob_id));
        extra.savedCount = dispo.filter((e) => miens.has(Number(e.fichier.blob_id))).length;
      }
      return shareShape(s, dispo.length > 0, extra);
    }
    if (expediteur) extra.fileIds = fichier ? [Number(fichier.id)] : [];
    if (fichier) {
      extra.storedBytes = taille(fichier);
      extra.quality = R.qualityName(fichier.compressed);
      extra.key = unwrapFileKey(fichier.wrapped_key, fichier.blob_id, env).toString('base64');
      extra.previewUrl = Number(fichier.preview_bytes) > 0
        ? await storage.downloadUrl(R.previewKey(fichier.prefix), C.PREVIEW_URL_TTL_S)
        : null;
      extra.savedFileId = (await mesContenus(alanyaID, [fichier.blob_id])).get(Number(fichier.blob_id)) ?? null;
      const d = (await detailsDe([fichier.blob_id])).get(Number(fichier.blob_id));
      extra.meta = d?.meta ?? null;
      extra.lost = Boolean(d?.lostAt);
    }
    return shareShape(s, fichier, extra);
  }

  /**
   * `GET /api/safebox/shares/:id/items` — les éléments, par pages de 100
   * (curseur : la position du dernier). Un partage simple rend son fichier
   * comme élément 0.
   */
  async function shareItems(alanyaID, shareId, { cursor } = {}) {
    const storage = ready();
    const { s, fichier } = await partageVisible(alanyaID, shareId);
    const n = Number(cursor);
    const apres = cursor != null && cursor !== '' && Number.isSafeInteger(n) && n >= 0 ? n : -1;
    let elements;
    if (estLot(s)) elements = await elementsDu(s, { apres, limite: C.PAGE_SIZE });
    else elements = apres < 0 ? [elementSimple(s, fichier)] : [];
    return {
      items: await elementsShape(storage, alanyaID, elements),
      nextCursor: estLot(s) && elements.length === C.PAGE_SIZE
        ? Number(elements[elements.length - 1].item.position)
        : null,
    };
  }

  /**
   * `GET /api/safebox/shares/:id/download` — clé et adresses de tous les
   * blocs ; pour un lot, ceux de l'élément `item`. Un téléchargement compte
   * une fois par partage et par fenêtre de deux heures : renouveler les
   * adresses d'un gros fichier, ou prendre un autre élément du même lot, ne
   * coûte rien. L'expéditeur n'est jamais limité.
   *
   * Budget de sortie (13/12/2026, egress.js) : octets servis par fichier et
   * par expéditeur sur 24 h ; au-delà, 429 SAFEBOX_FILE_EGRESS_LIMIT ou
   * SAFEBOX_SENDER_EGRESS_LIMIT avec `retryAt`.
   */
  async function shareDownload(alanyaID, shareId, query = {}) {
    const storage = ready();
    const { s, fichier } = await partageVisible(alanyaID, shareId);
    // Partage sans enregistrement : seules les applications qui respectent
    // la règle (niveau 3, 24/12/2026) en reçoivent le contenu ; une plus
    // ancienne proposerait encore « Télécharger ». Le contrôleur donne
    // toujours le niveau (0 sans en-tête) ; null seulement pour un appel interne.
    if (Number(s.no_save || 0) && Number(s.sender_id) !== Number(alanyaID)
        && query.niveau != null && Number(query.niveau) < C.NIVEAU_APP_SANS_ENREGISTREMENT) {
      throw new SafeboxError('SAFEBOX_SHARE_UPDATE_REQUIRED', 403, 'Mettez à jour AlanyaBox pour ouvrir ce partage',
        { niveauMin: C.NIVEAU_APP_SANS_ENREGISTREMENT });
    }
    const cible = estLot(s) ? await elementDuLot(s, query.item) : fichier;
    if (!cible) throw retire();
    // Le plan d'abord : un fichier perdu chez MEGA ne doit rien coûter.
    const plan = await planDeTelechargement(storage, cible);
    const settings = await getSettings();
    const personalQuotaBytes = await quotaFor(alanyaID, settings);
    const effects = newEgressEffects();
    if (Number(s.sender_id) === Number(alanyaID)) {
      // L'expéditeur rouvre son propre partage : jamais son budget d'expéditeur.
      // Budget personnel seulement s'il a déposé le fichier ; s'il repartage une
      // copie gardée, aussi celui du fichier, comme depuis son coffre.
      const [[b]] = await db.query('SELECT alanyaID FROM safebox_blob WHERE id = ?', [cible.blob_id]);
      await tx(async (conn) => {
        await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
        await chargeEgress(conn, {
          alanyaID, blob: cible, settings, personalQuotaBytes, shareId: Number(s.id),
          own: Number(b?.alanyaID) === Number(alanyaID), effects,
        });
      });
    } else {
      const senderPlus = Boolean((await espace(Number(s.sender_id), settings)).plus);
      await tx(async (conn) => {
        // Verrou de l'expéditeur : deux demandes simultanées ne dépassent pas
        // son budget, et ne comptent qu'une fois dans les chiffres de l'admin.
        // Le jour et le mois du destinataire sont verrouillés par chargeEgress
        // (sa ligne du mois, migration 123).
        await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [s.sender_id]);
        // Un téléchargement par partage et par 2 h : une reprise ne compte pas.
        const [recent] = await conn.query(
          `SELECT 1 FROM safebox_share_download
            WHERE share_id = ? AND alanyaID = ? AND created_at > DATE_SUB(NOW(), INTERVAL 2 HOUR) LIMIT 1`,
          [s.id, alanyaID],
        );
        // De retour le 21/12/2026 : N téléchargements par personne et par jour
        // (minuit à Douala) pour un même partage.
        const limite = shareDownloadsLimit(settings);
        if (!recent.length && limite != null) {
          const jour = doualaDay();
          const [[c]] = await conn.query(
            'SELECT COUNT(*) AS n FROM safebox_share_download WHERE share_id = ? AND alanyaID = ? AND created_at >= ?',
            [s.id, alanyaID, jour.start],
          );
          if (Number(c.n) >= limite) {
            throw new SafeboxError('SAFEBOX_DOWNLOAD_LIMIT', 429,
              `Vous avez déjà téléchargé ce partage ${limite} fois aujourd'hui, réessayez après minuit`,
              { limit: limite, retryAt: jour.end.toISOString() });
          }
        }
        await chargeEgress(conn, {
          alanyaID, blob: cible, senderId: Number(s.sender_id), senderPlus, shareId: Number(s.id), settings,
          personalQuotaBytes, effects,
        });
        if (recent.length) return;
        await conn.query('INSERT INTO safebox_share_download (share_id, alanyaID) VALUES (?, ?)', [s.id, alanyaID]);
      });
      await noterDestinataire(s.id, alanyaID);
    }
    await applyEgressEffects(db, effects, { notify });
    // Rien du coffre de l'expéditeur (numéro de fichier, dossier) ne sort.
    plan.file = { ...plan.file, id: null, folderId: null };
    return { share: shareShape(s, true), ...plan };
  }

  /**
   * `POST /api/safebox/shares/:id/save` — garder dans mon coffre. Rien n'est
   * copié chez MEGA : mon fichier désigne les mêmes blocs. Il compte pourtant
   * dans mon espace, et survit au retrait par l'expéditeur. Pour un lot :
   * l'élément `itemId`, ou, sans lui, le lot entier (ou ses `itemIds`) en
   * dossier. `into: 'recus'` (28/12/2026) : dans Reçus ; une application plus
   * ancienne ne le demande pas, et range selon le type ou dans Albums.
   */
  async function saveShare(alanyaID, shareId, body = {}) {
    const storage = ready();
    const settings = await getSettings();
    const { s, fichier } = await partageVisible(alanyaID, shareId);
    // L'expéditeur l'a envoyé sans enregistrement : rien ne se garde, quel que
    // soit le type du fichier (décision du 22/12/2026). L'expéditeur lui-même
    // a déjà le fichier.
    if (Number(s.no_save || 0) && Number(s.sender_id) !== Number(alanyaID)) {
      throw new SafeboxError('SAFEBOX_SHARE_NO_SAVE', 403, "L'expéditeur a empêché l'enregistrement de ce partage");
    }
    // Garder, c'est ajouter à mon coffre (et à mon espace) : refusé en lecture
    // seule, un fichier comme un lot. Télécharger le partage reste permis.
    if (!(await canAdd(alanyaID))) throw lectureSeule();
    if (estLot(s) && body.itemId == null) return garderLeLot(alanyaID, s, settings, body);
    const cible = estLot(s) ? await elementDuLot(s, body.itemId) : fichier;
    if (!cible) throw retire();
    const quotaBytes = await quotaFor(alanyaID, settings);
    const racines = await ensureAccount(alanyaID);
    const id = await tx(async (conn) => {
      await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      const [[deja]] = await conn.query(
        'SELECT id FROM safebox_file WHERE alanyaID = ? AND blob_id = ? AND trashed_at IS NULL LIMIT 1',
        [alanyaID, cible.blob_id],
      );
      if (deja) return Number(deja.id);
      const recus = body.into === C.RECEIVED_ROOT && body.folderId == null ? racines[C.RECEIVED_ROOT] : null;
      const dossier = await liveFolder(conn, alanyaID, body.folderId ?? (recus ?? racines[cible.family]).id);
      if (!R.acceptsFamily(dossier.root, cible.family)) {
        throw new SafeboxError('SAFEBOX_WRONG_FAMILY', 400, "Ce dossier n'accepte pas ce type de fichier", { expectedRoot: cible.family });
      }
      // Verrou du blob, puis son état : une purge ne peut pas l'emporter
      // pendant qu'on le désigne (voir markIfOrphan dans purge.js).
      const [[b]] = await conn.query('SELECT status FROM safebox_blob WHERE id = ? FOR UPDATE', [cible.blob_id]);
      if (!b || b.status !== 'ready') throw retire();
      const { usedBytes } = await usageOf(conn, alanyaID);
      const ajout = taille(cible);
      if (!R.fitsQuota({ usedBytes, quotaBytes, addBytes: ajout })) {
        throw new SafeboxError('SAFEBOX_QUOTA_EXCEEDED', 409, 'Espace du coffre insuffisant', {
          usedBytes, quotaBytes, neededBytes: ajout,
        });
      }
      const [r] = await conn.query(
        `INSERT INTO safebox_file (alanyaID, folder_id, blob_id, name, ext, mime, family, original_bytes, compressed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [alanyaID, dossier.id, cible.blob_id, cible.name, cible.ext, cible.mime, cible.family,
          cible.original_bytes, Number(cible.compressed)],
      );
      if (recus) await conn.query('UPDATE safebox_file SET share_id = ? WHERE id = ?', [s.id, r.insertId]);
      return r.insertId;
    });
    if (Number(s.sender_id) !== Number(alanyaID)) await noterDestinataire(s.id, alanyaID);
    const garde = await fileShape(await liveFile(db, alanyaID, id), storage);
    // Où il est : déjà dans mon coffre, il est resté là où je l'avais rangé.
    const [[ou]] = await db.query('SELECT root FROM safebox_folder WHERE id = ?', [garde.folderId]);
    return { ...garde, folderRoot: ou?.root ?? null };
  }

  /**
   * Un lot gardé devient un dossier au nom du lot, avec chaque élément encore
   * disponible (ou seulement `itemIds`), dans ses sous-dossiers et dans
   * l'ordre de l'expéditeur. L'espace ne compte que les contenus que je
   * n'avais pas déjà.
   *
   * Dans Reçus (`into`), garder la suite du même envoi complète le dossier
   * déjà gardé, où qu'il soit rangé. Sans `into`, un album dans Albums,
   * « Kribi 2026 (2) » si le nom est pris.
   */
  async function garderLeLot(alanyaID, s, settings, body = {}) {
    const tous = (await elementsDu(s)).filter((e) => e.fichier);
    let elements = tous;
    if (!elements.length) throw retire();
    if (body.itemIds != null) {
      const voulus = new Set(R.shareFileIds(body.itemIds));
      elements = elements.filter((e) => voulus.has(Number(e.item.id)));
      if (!elements.length) throw introuvable();
    }
    const quotaBytes = await quotaFor(alanyaID, settings);
    const racines = await ensureAccount(alanyaID);
    const recus = body.into === C.RECEIVED_ROOT ? racines[C.RECEIVED_ROOT] : null;
    const cle = await cleDeTri();
    const { dossierId, ajoutes } = await tx(async (conn) => {
      await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      const [[n]] = await conn.query(
        'SELECT COUNT(*) AS n FROM safebox_folder WHERE alanyaID = ? AND parent_id IS NOT NULL',
        [alanyaID],
      );
      let nbDossiers = Number(n.n);
      const creer = async (parent, nom) => {
        if (nbDossiers >= settings.maxFolders) {
          throw new SafeboxError('SAFEBOX_FOLDER_LIMIT', 409, 'Trop de dossiers', { maxFolders: settings.maxFolders });
        }
        nbDossiers += 1;
        const [r] = await conn.query(
          'INSERT INTO safebox_folder (alanyaID, parent_id, root, name, depth) VALUES (?, ?, ?, ?, ?)',
          [alanyaID, parent.id, parent.root, nom, Number(parent.depth) + 1],
        );
        const path = R.childPath(parent.path, r.insertId);
        await conn.query('UPDATE safebox_folder SET path = ? WHERE id = ?', [path, r.insertId]);
        return { id: Number(r.insertId), root: parent.root, path, depth: Number(parent.depth) + 1 };
      };

      let dossier = null;
      if (recus) {
        const [deja] = await conn.query(
          `SELECT id, root, path, depth FROM safebox_folder
            WHERE alanyaID = ? AND share_id = ? AND trashed_at IS NULL ORDER BY id`,
          [alanyaID, s.id],
        );
        dossier = deja.find((d) => elements.every((e) => R.acceptsFamily(d.root, e.fichier.family))) ?? null;
      }
      if (!dossier) {
        const parent = await liveFolder(conn, alanyaID, (recus ?? racines.albums).id);
        const base = R.normalizeName([...s.name].slice(0, C.FOLDER_NAME_MAX).join(''), C.FOLDER_NAME_MAX);
        dossier = await creer(parent, R.freeName(base, await siblingNames(conn, parent.id), C.FOLDER_NAME_MAX));
        if (recus) await conn.query('UPDATE safebox_folder SET share_id = ? WHERE id = ?', [s.id, dossier.id]);
      }

      // Les sous-dossiers, créés au besoin. Trop profond : le dernier niveau permis.
      const places = new Map([['[]', dossier]]);
      const dossierPour = async (chemin) => {
        const cleChemin = JSON.stringify(chemin);
        if (places.has(cleChemin)) return places.get(cleChemin);
        const parent = await dossierPour(chemin.slice(0, -1));
        const nom = chemin[chemin.length - 1];
        const [[existe]] = await conn.query(
          'SELECT id, root, path, depth FROM safebox_folder WHERE parent_id = ? AND name = ? AND trashed_at IS NULL LIMIT 1',
          [parent.id, nom],
        );
        const d = existe ?? await creer(parent, nom);
        places.set(cleChemin, d);
        return d;
      };
      const niveaux = Math.max(0, settings.maxDepth - Number(dossier.depth));

      // Verrou des blobs : voir saveShare.
      const blobs = [...new Set(elements.map((e) => Number(e.fichier.blob_id)))];
      const [etats] = await conn.query('SELECT id, status FROM safebox_blob WHERE id IN (?) FOR UPDATE', [blobs]);
      const prets = new Set(etats.filter((b) => b.status === 'ready').map((b) => Number(b.id)));
      if (!prets.size) throw retire();
      const { usedBytes: avant } = await usageOf(conn, alanyaID);
      const presents = new Set();
      if (recus) {
        const [la] = await conn.query(
          `SELECT f.folder_id, f.blob_id FROM safebox_file f JOIN safebox_folder d ON d.id = f.folder_id
            WHERE f.alanyaID = ? AND d.path LIKE CONCAT(?, '%') AND f.trashed_at IS NULL`,
          [alanyaID, dossier.path],
        );
        for (const f of la) presents.add(`${Number(f.folder_id)}|${Number(f.blob_id)}`);
      }
      // D'abord les sous-dossiers, dans l'ordre ; puis les fichiers, du dernier
      // au premier : un dossier montre le plus récent en tête, l'ordre de
      // l'expéditeur est donc gardé.
      const ranges = [];
      for (const { item, fichier: f } of elements) {
        if (!prets.has(Number(f.blob_id))) continue;
        ranges.push({ f, d: await dossierPour(R.folderPath(item.folder_path).slice(0, niveaux)) });
      }
      const dejaLa = presents.size > 0;
      let nb = 0;
      for (const { f, d } of ranges.reverse()) {
        const blob = Number(f.blob_id);
        // Un même contenu une fois par dossier : une chanson peut être dans deux listes.
        const k = `${Number(d.id)}|${blob}`;
        if (presents.has(k)) continue;
        presents.add(k);
        nb += 1;
        await conn.query(
          `INSERT INTO safebox_file (alanyaID, folder_id, blob_id, name, ext, mime, family, original_bytes, compressed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [alanyaID, d.id, blob, f.name, f.ext, f.mime, f.family, f.original_bytes, Number(f.compressed)],
        );
      }
      // Une liste complétée : ses morceaux reprennent l'ordre de l'expéditeur.
      if (dejaLa && nb && ordreConnu) {
        const voulus = new Map();
        for (const { item, fichier: f } of tous) {
          const d = places.get(JSON.stringify(R.folderPath(item.folder_path).slice(0, niveaux)));
          if (!d) continue;
          if (!voulus.has(Number(d.id))) voulus.set(Number(d.id), []);
          voulus.get(Number(d.id)).push(Number(f.blob_id));
        }
        await remettreDansLOrdre(conn, alanyaID, cle, voulus);
      }
      const { usedBytes: apres } = await usageOf(conn, alanyaID);
      if (!R.fitsQuota({ usedBytes: avant, quotaBytes, addBytes: apres - avant })) {
        throw new SafeboxError('SAFEBOX_QUOTA_EXCEEDED', 409, 'Espace du coffre insuffisant', {
          usedBytes: avant, quotaBytes, neededBytes: apres - avant,
        });
      }
      return { dossierId: dossier.id, ajoutes: nb };
    });
    if (Number(s.sender_id) !== Number(alanyaID)) await noterDestinataire(s.id, alanyaID);
    const [[garde]] = await db.query(
      'SELECT id, parent_id, root, name, depth, created_at, updated_at FROM safebox_folder WHERE id = ?',
      [dossierId],
    );
    return { folder: folderShape(garde), files: ajoutes };
  }

  /**
   * Classe les fichiers de chaque dossier selon [voulus] (dossier → contenus,
   * dans l'ordre). Ils se partagent les clés qu'ils avaient déjà : ce que
   * l'inscrit a mis d'autre dans le dossier ne bouge pas.
   */
  async function remettreDansLOrdre(conn, alanyaID, cle, voulus) {
    const [rows] = await conn.query(
      `SELECT f.id, f.folder_id, f.blob_id, ${cle} AS cle FROM safebox_file f
        WHERE f.folder_id IN (?) AND f.alanyaID = ? AND f.trashed_at IS NULL ORDER BY cle DESC`,
      [[...voulus.keys()], alanyaID],
    );
    const changes = [];
    for (const [dossier, blobs] of voulus) {
      const rang = new Map();
      for (const b of blobs) if (!rang.has(b)) rang.set(b, rang.size);
      const ici = rows.filter((f) => Number(f.folder_id) === dossier && rang.has(Number(f.blob_id)));
      const cles = ici.map((f) => Number(f.cle));
      // Tri stable : deux fois le même contenu garde l'ordre d'avant.
      [...ici].sort((a, b) => rang.get(Number(a.blob_id)) - rang.get(Number(b.blob_id)))
        .forEach((f, i) => { if (Number(f.cle) !== cles[i]) changes.push([Number(f.id), cles[i]]); });
    }
    if (!changes.length) return;
    await conn.query(
      `UPDATE safebox_file SET updated_at = updated_at, sort_key = CASE id ${'WHEN ? THEN ? '.repeat(changes.length)}END
        WHERE id IN (?) AND alanyaID = ?`,
      [...changes.flat(), changes.map(([id]) => id), alanyaID],
    );
  }

  /**
   * `GET /api/safebox/shares/received` — l'onglet « Reçus » : ce qu'on m'a
   * envoyé par le coffre, toutes discussions confondues (celles dont je suis
   * membre aujourd'hui), du plus récent au plus ancien. Chaque partage vient
   * avec son expéditeur, l'aperçu de son premier élément disponible, et ce
   * que j'en ai fait (téléchargé, gardé).
   *
   * `pending` (28/12/2026) : « Pas encore gardés » — seulement ce qui est
   * encore disponible et pas entièrement dans mon coffre. Un envoi sans
   * enregistrement y reste : il ne se garde pas.
   */
  async function receivedShares(alanyaID, { cursor, pending = false } = {}) {
    if (!pending) return pageDeRecus(alanyaID, cursor);
    const shares = [];
    let suite = cursor;
    // Une page peut être toute gardée : on continue, sans tout parcourir.
    for (let i = 0; i < 6; i += 1) {
      const page = await pageDeRecus(alanyaID, suite);
      shares.push(...page.shares.filter((s) => s.available && !(s.availableCount > 0 && s.savedCount >= s.availableCount)));
      suite = page.nextCursor;
      if (!suite || shares.length >= C.RECEIVED_PAGE_SIZE / 2) break;
    }
    return { shares, nextCursor: suite ?? null };
  }

  /** Pour chaque lot reçu : ses contenus encore disponibles, et ceux que j'ai déjà. */
  async function gardesDesLots(alanyaID, shares) {
    const ids = shares.filter((s) => estLot(s) && !s.revoked_at).map((s) => s.id);
    const out = new Map();
    if (!ids.length) return out;
    const [rows] = await db.query(
      `SELECT i.share_id, COUNT(DISTINCT f.blob_id) AS dispo, COUNT(DISTINCT m.blob_id) AS gardes
         FROM safebox_share_item i
         JOIN safebox_share s ON s.id = i.share_id
         JOIN safebox_file f ON f.id = i.file_id AND f.alanyaID = s.sender_id AND f.trashed_at IS NULL
         JOIN safebox_blob b ON b.id = f.blob_id AND b.status = 'ready'
         LEFT JOIN safebox_file m ON m.blob_id = f.blob_id AND m.alanyaID = ? AND m.trashed_at IS NULL
        WHERE i.share_id IN (?) GROUP BY i.share_id`,
      [alanyaID, ids],
    );
    for (const r of rows) out.set(Number(r.share_id), { availableCount: Number(r.dispo), savedCount: Number(r.gardes) });
    return out;
  }

  async function pageDeRecus(alanyaID, cursor) {
    const storage = ready();
    const avant = R.parseId(cursor);
    const [rows] = await db.query(
      `SELECT s.*, u.nom AS sender_nom, u.pseudo AS sender_pseudo, u.avatar_url AS sender_avatar
         FROM safebox_share s
         JOIN conv_participants cp ON cp.conversID = s.conversation_id AND cp.alanyaID = ?
         JOIN users u ON u.alanyaID = s.sender_id
        WHERE s.sender_id <> ? ${avant ? 'AND s.id < ?' : ''}
        ORDER BY s.id DESC LIMIT ${C.RECEIVED_PAGE_SIZE}`,
      avant ? [alanyaID, alanyaID, avant] : [alanyaID, alanyaID],
    );
    const recus = new Map();
    if (rows.length) {
      try {
        const [r] = await db.query(
          'SELECT share_id, received_at FROM safebox_share_recipient WHERE alanyaID = ? AND share_id IN (?)',
          [alanyaID, rows.map((s) => s.id)],
        );
        for (const x of r) recus.set(Number(x.share_id), x.received_at);
      } catch (e) {
        if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
      }
    }
    const gardes = await gardesDesLots(alanyaID, rows);
    const shares = [];
    for (const s of rows) {
      let premier = null;
      if (!s.revoked_at) {
        if (estLot(s)) {
          const [[f]] = await db.query(
            `${FICHIER} JOIN safebox_share_item i ON i.file_id = f.id
              WHERE i.share_id = ? AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
              ORDER BY i.position LIMIT 1`,
            [s.id, s.sender_id],
          );
          premier = f || null;
        } else if (s.file_id) {
          const [[f]] = await db.query(
            `${FICHIER} WHERE f.id = ? AND f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'`,
            [s.file_id, s.sender_id],
          );
          premier = f || null;
        }
      }
      const extra = {
        isSender: false,
        sender: { id: Number(s.sender_id), name: s.sender_nom || s.sender_pseudo || null, avatarUrl: avatar(s.sender_avatar) },
        receivedAt: recus.get(Number(s.id)) ?? null,
        cover: null,
        savedFileId: null,
        ...gardes.get(Number(s.id)),
      };
      if (premier) {
        const element = { item: { id: 0, position: 0, name: premier.name, mime: premier.mime, family: premier.family, plain_bytes: premier.plain_bytes }, fichier: premier };
        [extra.cover] = await elementsShape(storage, alanyaID, [element]);
        if (!estLot(s)) {
          extra.savedFileId = extra.cover.savedFileId;
          extra.availableCount = 1;
          extra.savedCount = extra.savedFileId ? 1 : 0;
          extra.quality = extra.cover.quality;
          extra.meta = extra.cover.meta;
        }
      }
      shares.push(shareShape(s, premier, extra));
    }
    return {
      shares,
      nextCursor: rows.length === C.RECEIVED_PAGE_SIZE ? Number(rows[rows.length - 1].id) : null,
    };
  }

  /** `GET /api/safebox/shares/:id/recipients` — le suivi, pour l'expéditeur seul. */
  async function shareRecipients(alanyaID, shareId) {
    const { s } = await partageVisible(alanyaID, shareId);
    if (Number(s.sender_id) !== Number(alanyaID)) throw introuvable();
    const membres = await suiviDu(s);
    return { members: membres, tracking: resumeSuivi(membres) };
  }

  /**
   * `POST /api/safebox/shares/:id/revoke` — « Retirer le partage » : la carte
   * affiche « Fichier retiré par l'expéditeur », le fichier reste dans son
   * coffre. Les copies déjà gardées par les destinataires restent chez eux.
   */
  async function revokeShare(alanyaID, shareId) {
    const id = R.parseId(shareId);
    if (!id) throw introuvable();
    const [[s]] = await db.query('SELECT id, revoked_at FROM safebox_share WHERE id = ? AND sender_id = ?', [id, alanyaID]);
    if (!s) throw introuvable();
    if (!s.revoked_at) {
      await db.query(
        "UPDATE safebox_share SET revoked_at = NOW(), revoked_by = 'sender' WHERE id = ? AND revoked_at IS NULL",
        [id],
      );
    }
    return { id, revoked: true };
  }

  // ── Surplus après la nouvelle grille (lot 5, migration 131) ─────────────

  /**
   * Le passage de nuit (purge `safebox`) : un coffre qui dépasse son espace
   * (l'offre gratuite passée de 10 Go à 1 Go, 23/12/2026) reçoit une date de
   * suppression du surplus à 60 jours, avec une notification ; puis des
   * rappels à 30, 7 et 1 jour ; à la date, les fichiers en trop partent
   * (même ordre que la fin d'Alanya Plus : envois, corbeille, puis les plus
   * récents). Repasser sous son espace (place libérée, offre prise) annule
   * tout. Les abonnés et les admins ne sont pas concernés, ni un abonnement
   * fini dont la purge (30 jours) est déjà prévue (billing/featurePurge.js).
   */
  const SURPLUS_JOURS = 60;
  const RAPPELS_SURPLUS = [30, 7, 1];
  const JOUR_MS = 24 * 60 * 60 * 1000;

  function texteSurplus({ joursRestants, usedBytes, quotaBytes, purgeAt, supprime = false }) {
    const R2 = require('./egress');
    const espaceTxt = R2.octetsLisibles(quotaBytes);
    if (supprime) {
      return {
        title: 'Coffre-fort : fichiers en trop supprimés',
        body: `Votre coffre dépassait votre espace de ${espaceTxt} : les fichiers les plus récents en trop ont été supprimés.`,
      };
    }
    const quand = joursRestants <= 1 ? 'demain' : `dans ${joursRestants} jours`;
    const date = new Date(purgeAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', timeZone: 'Africa/Douala' });
    if (joursRestants >= SURPLUS_JOURS) {
      return {
        title: 'Coffre-fort : votre espace est maintenant de ' + espaceTxt,
        body: `Votre coffre contient ${R2.octetsLisibles(usedBytes)}. Libérez de la place ou choisissez une offre avant le ${date} : `
          + 'après cette date, les fichiers les plus récents en trop seront supprimés. En attendant, vous ne pouvez plus rien ajouter.',
      };
    }
    return {
      title: `Coffre-fort : les fichiers en trop seront supprimés ${quand}`,
      body: `Votre coffre contient ${R2.octetsLisibles(usedBytes)} pour un espace de ${espaceTxt}. `
        + `Libérez de la place ou choisissez une offre avant le ${date}.`,
    };
  }

  async function surplusSweep({ now = new Date() } = {}) {
    const settings = await getSettings();
    let candidats;
    try {
      // Les coffres qui peuvent dépasser l'offre gratuite, et ceux dont une
      // date est déjà posée (à retirer s'ils sont repassés dessous).
      [candidats] = await db.query(
        `SELECT a.alanyaID, a.surplus_purge_at, a.surplus_reminded
           FROM safebox_account a
           LEFT JOIN (SELECT d.alanyaID, SUM(d.t) AS octets
                        FROM (SELECT DISTINCT f.alanyaID, b.id, b.stored_bytes + b.preview_bytes AS t
                                FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id) d
                       GROUP BY d.alanyaID) u ON u.alanyaID = a.alanyaID
          WHERE a.surplus_purge_at IS NOT NULL OR COALESCE(u.octets, 0) > ?`,
        [settings.baseQuotaBytes],
      );
    } catch (e) {
      if (e.code === 'ER_BAD_FIELD_ERROR' || e.code === 'ER_NO_SUCH_TABLE') return { ignore: 'migration 131 non appliquée' };
      throw e;
    }
    const bilan = { dates: 0, rappels: 0, purges: 0, annules: 0, fichiers: 0 };
    for (const c of candidats) {
      const id = Number(c.alanyaID);
      const sonEspace = await espace(id, settings);
      const { usedBytes } = await usageOf(db, id);
      const effacer = () => db.query(
        'UPDATE safebox_account SET surplus_purge_at = NULL, surplus_reminded = NULL WHERE alanyaID = ?', [id],
      );
      if (usedBytes <= sonEspace.quotaBytes || sonEspace.plus) {
        if (c.surplus_purge_at) {
          await effacer();
          bilan.annules += 1;
        }
        continue;
      }
      // Un abonnement fini a déjà sa purge à 30 jours : on ne double pas.
      try {
        const [[sub]] = await db.query(
          'SELECT purge_after, purged_at FROM subscriber WHERE alanyaID = ? AND purge_after > ? AND purged_at IS NULL',
          [id, now],
        );
        if (sub) continue;
      } catch (e) {
        if (e.code !== 'ER_NO_SUCH_TABLE' && e.code !== 'ER_BAD_FIELD_ERROR') throw e;
      }
      const prevenir = async (texte) => {
        if (!notify) return;
        try {
          await notify(id, { type: 'safebox_surplus', ...texte });
        } catch (e) {
          console.warn('[Coffre] rappel de surplus non envoyé :', e.message);
        }
      };
      if (!c.surplus_purge_at) {
        const purgeAt = new Date(now.getTime() + SURPLUS_JOURS * JOUR_MS);
        await db.query(
          'UPDATE safebox_account SET surplus_purge_at = ?, surplus_reminded = ? WHERE alanyaID = ?',
          [purgeAt, SURPLUS_JOURS, id],
        );
        bilan.dates += 1;
        await prevenir(texteSurplus({ joursRestants: SURPLUS_JOURS, usedBytes, quotaBytes: sonEspace.quotaBytes, purgeAt }));
        continue;
      }
      const purgeAt = new Date(c.surplus_purge_at);
      const joursRestants = Math.ceil((purgeAt.getTime() - now.getTime()) / JOUR_MS);
      if (joursRestants <= 0) {
        const r = await purgeExcess(id);
        await effacer();
        bilan.purges += 1;
        bilan.fichiers += r.files;
        if (r.files > 0) await prevenir(texteSurplus({ supprime: true, quotaBytes: sonEspace.quotaBytes }));
        continue;
      }
      // Le plus proche des rappels atteints, une seule fois.
      const deja = c.surplus_reminded == null ? Infinity : Number(c.surplus_reminded);
      const rappel = RAPPELS_SURPLUS.filter((j) => joursRestants <= j && j < deja).pop();
      if (rappel != null) {
        await db.query('UPDATE safebox_account SET surplus_reminded = ? WHERE alanyaID = ?', [rappel, id]);
        bilan.rappels += 1;
        await prevenir(texteSurplus({ joursRestants, usedBytes, quotaBytes: sonEspace.quotaBytes, purgeAt }));
      }
    }
    return bilan;
  }

  /** La date de suppression du surplus de ce coffre, ou null (migration 131). */
  async function surplusPurgeAt(alanyaID) {
    try {
      const [[a]] = await db.query('SELECT surplus_purge_at FROM safebox_account WHERE alanyaID = ?', [alanyaID]);
      return a?.surplus_purge_at ? new Date(a.surplus_purge_at).toISOString() : null;
    } catch (e) {
      if (e.code === 'ER_BAD_FIELD_ERROR') return null;
      throw e;
    }
  }

  // ── Fin d'Alanya Plus (lot 4) ────────────────────────────────────────────

  /**
   * Supprime ce qui dépasse l'espace du compte, 30 jours après la fin d'Alanya
   * Plus (appelé par billing/featurePurge.js). Dans l'ordre : envois en cours,
   * corbeille, puis les fichiers les plus RÉCENTS d'abord (décision du
   * 15/10/2026). Les blocs partent chez MEGA par le ramassage des orphelins ;
   * un fichier qu'un destinataire a enregistré dans son coffre reste chez lui.
   */
  async function purgeExcess(alanyaID) {
    const storage = keyConfigured(env) ? getStorage() : null;
    if (!storage) return { files: 0, bytes: 0 };
    const settings = await getSettings();
    const sonEspace = await espace(alanyaID, settings);
    if (sonEspace.plus) return { files: 0, bytes: 0 };
    const blobIds = new Set();
    let fichiers = 0;
    let octets = 0;
    await tx(async (conn) => {
      const [compte] = await conn.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
      if (!compte.length) return;
      let { usedBytes } = await usageOf(conn, alanyaID);
      if (usedBytes <= sonEspace.quotaBytes) return;
      const supprimer = async (rows) => {
        if (!rows.length) return;
        await conn.query('DELETE FROM safebox_file WHERE id IN (?)', [rows.map((r) => r.id)]);
        for (const r of rows) {
          fichiers += 1;
          // Un contenu à plusieurs endroits ne compte qu'une fois.
          if (blobIds.has(Number(r.blob_id))) continue;
          blobIds.add(Number(r.blob_id));
          octets += Number(r.t);
        }
      };
      const [enCours] = await conn.query(
        `SELECT f.id, f.blob_id, b.stored_bytes + b.preview_bytes AS t
           FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
          WHERE f.alanyaID = ? AND (b.status = 'pending' OR f.trashed_at IS NOT NULL)`,
        [alanyaID],
      );
      await supprimer(enCours);
      await conn.query(
        'DELETE FROM safebox_folder WHERE alanyaID = ? AND trashed_at IS NOT NULL AND trashed_by_folder IS NULL',
        [alanyaID],
      );
      ({ usedBytes } = await usageOf(conn, alanyaID));
      // Par contenu, le plus récent d'abord : un contenu à plusieurs endroits
      // ne libère sa place que lorsque tous ses exemplaires partent.
      while (usedBytes > sonEspace.quotaBytes) {
        const [lot] = await conn.query(
          `SELECT f.blob_id, b.stored_bytes + b.preview_bytes AS t, MAX(f.created_at) AS recent, MAX(f.id) AS dernier
             FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
            WHERE f.alanyaID = ? AND f.trashed_at IS NULL AND b.status = 'ready'
            GROUP BY f.blob_id
            ORDER BY recent DESC, dernier DESC LIMIT 200`,
          [alanyaID],
        );
        if (!lot.length) break;
        const partants = [];
        for (const r of lot) {
          if (usedBytes <= sonEspace.quotaBytes) break;
          partants.push(Number(r.blob_id));
          usedBytes -= Number(r.t);
        }
        const [exemplaires] = await conn.query(
          `SELECT f.id, f.blob_id, b.stored_bytes + b.preview_bytes AS t
             FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
            WHERE f.alanyaID = ? AND f.blob_id IN (?) AND f.trashed_at IS NULL`,
          [alanyaID, partants],
        );
        await supprimer(exemplaires);
      }
    });
    if (blobIds.size) {
      await collectOrphans(db, storage, { blobIds: [...blobIds] })
        .catch((e) => console.error('[Coffre] ménage après dépassement :', e.message));
    }
    return { files: fichiers, bytes: octets };
  }

  // ── Modération d'un fichier signalé (décision du 18/10/2026, point 7) ───

  /**
   * Le partage et ses contenus, corbeille comprise, sans contrôle
   * d'appartenance : admin seulement. Pour un lot, `fichier` est le premier
   * élément qui a un aperçu (ce que voit la modération) et `blobIds` tous ses
   * contenus.
   */
  async function partagePourModeration(shareId) {
    const id = R.parseId(shareId);
    if (!id) throw introuvable();
    const [[s]] = await db.query('SELECT * FROM safebox_share WHERE id = ?', [id]);
    if (!s) throw introuvable();
    let fichiers = [];
    if (estLot(s)) {
      [fichiers] = await db.query(
        `${FICHIER} JOIN safebox_share_item i ON i.file_id = f.id WHERE i.share_id = ? ORDER BY i.position`,
        [s.id],
      );
    } else if (s.file_id) {
      [fichiers] = await db.query(`${FICHIER} WHERE f.id = ?`, [s.file_id]);
    }
    const fichier = fichiers.find((f) => Number(f.preview_bytes) > 0) || fichiers[0] || null;
    return { s, fichier, blobIds: [...new Set(fichiers.map((f) => Number(f.blob_id)))] };
  }

  /**
   * Partages actifs qui portent l'un de ces contenus, seul ou dans un lot
   * (un destinataire a pu le renvoyer).
   */
  const PARTAGES_DES_CONTENUS = `SELECT sh.id FROM safebox_share sh JOIN safebox_file f ON f.id = sh.file_id
                                  WHERE f.blob_id IN (?) AND sh.revoked_at IS NULL
                                 UNION
                                 SELECT sh.id FROM safebox_share sh
                                   JOIN safebox_share_item i ON i.share_id = sh.id
                                   JOIN safebox_file f ON f.id = i.file_id
                                  WHERE f.blob_id IN (?) AND sh.revoked_at IS NULL`;

  /**
   * A — ce que voit la modération : le partage, son état, jusqu'où le contenu
   * s'est répandu, et son aperçu déchiffré par le serveur (quelques dizaines
   * de Ko, jamais le fichier lui-même). Un lot montre son premier aperçu.
   */
  async function moderationView(shareId) {
    const { s, fichier, blobIds } = await partagePourModeration(shareId);
    const out = {
      id: Number(s.id),
      conversationId: Number(s.conversation_id),
      senderId: Number(s.sender_id),
      kind: estLot(s) ? 'batch' : 'file',
      count: estLot(s) ? Number(s.item_count) : 1,
      name: s.name,
      mime: s.mime,
      family: s.family,
      plainBytes: Number(s.plain_bytes),
      createdAt: s.created_at,
      revokedAt: s.revoked_at,
      fileDeleted: !fichier,
      trashed: Boolean(fichier?.trashed_at),
      vaults: 0,
      activeShares: 0,
      recipients: null,
      preview: null,
      previewError: false,
    };
    if (!fichier) return out;
    const [[c]] = await db.query('SELECT COUNT(DISTINCT alanyaID) AS n FROM safebox_file WHERE blob_id IN (?)', [blobIds]);
    out.vaults = Number(c.n);
    const [[p]] = await db.query(`SELECT COUNT(*) AS n FROM (${PARTAGES_DES_CONTENUS}) x`, [blobIds, blobIds]);
    out.activeShares = Number(p.n);
    try {
      const [[r]] = await db.query(
        `SELECT COUNT(DISTINCT r.alanyaID) AS n FROM safebox_share_recipient r
          WHERE r.share_id IN (
            SELECT sh.id FROM safebox_share sh JOIN safebox_file f ON f.id = sh.file_id WHERE f.blob_id IN (?)
            UNION
            SELECT i.share_id FROM safebox_share_item i JOIN safebox_file f ON f.id = i.file_id WHERE f.blob_id IN (?))`,
        [blobIds, blobIds],
      );
      out.recipients = Number(r.n);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    if (Number(fichier.preview_bytes) > 0 && fichier.status === 'ready' && fichier.wrapped_key) {
      try {
        const chiffre = await ready().getSmall(R.previewKey(fichier.prefix), C.MAX_PREVIEW_BYTES + 64);
        const clair = decryptPreview(unwrapFileKey(fichier.wrapped_key, fichier.blob_id, env), chiffre);
        const type = imageMime(clair);
        if (type) out.preview = `data:${type};base64,${clair.toString('base64')}`;
      } catch (e) {
        console.error(`[Coffre] aperçu du partage ${s.id} illisible pour la modération :`, e.message);
        out.previewError = true;
      }
    }
    return out;
  }

  /**
   * B — retire tous les partages actifs de ces contenus, quel que soit celui
   * qui les a envoyés, seuls ou dans un lot. Les copies déjà gardées dans des
   * coffres restent : c'est C qui les efface.
   */
  async function moderationRevoke(shareId) {
    const { s, blobIds } = await partagePourModeration(shareId);
    let n = 0;
    if (blobIds.length) {
      const [ids] = await db.query(PARTAGES_DES_CONTENUS, [blobIds, blobIds]);
      if (ids.length) {
        const [r] = await db.query(
          "UPDATE safebox_share SET revoked_at = NOW(), revoked_by = 'moderation' WHERE id IN (?) AND revoked_at IS NULL",
          [ids.map((x) => x.id)],
        );
        n += r.affectedRows;
      }
    }
    const [r2] = await db.query(
      "UPDATE safebox_share SET revoked_at = NOW(), revoked_by = 'moderation' WHERE id = ? AND revoked_at IS NULL",
      [s.id],
    );
    return { revoked: n + r2.affectedRows };
  }

  /**
   * C — supprime le contenu partout (chaque élément, pour un lot) : le coffre
   * de l'expéditeur, les copies gardées par d'autres, puis les blocs chez
   * MEGA. Irréversible. Les partages sont retirés d'abord : plus aucun
   * « Garder dans mon coffre » ne peut désigner ces blobs pendant la
   * suppression.
   */
  async function moderationDelete(shareId) {
    const storage = ready();
    const { blobIds } = await partagePourModeration(shareId);
    const { revoked } = await moderationRevoke(shareId);
    if (!blobIds.length) return { revoked, files: 0, vaults: 0, megaDeleted: false };
    const [[c]] = await db.query(
      'SELECT COUNT(*) AS n, COUNT(DISTINCT alanyaID) AS comptes FROM safebox_file WHERE blob_id IN (?)',
      [blobIds],
    );
    await db.query('DELETE FROM safebox_file WHERE blob_id IN (?)', [blobIds]);
    const ramassage = await collectOrphans(db, storage, { blobIds });
    return { revoked, files: Number(c.n), vaults: Number(c.comptes), megaDeleted: ramassage.supprimes === blobIds.length };
  }

  /**
   * Les offres en vente, dans l'ordre d'affichage. Sans la table `plan`
   * (abonnement pas installé) : aucune. Sans la colonne de la migration 129 :
   * la taille maximale d'un fichier de Plus pour toutes.
   */
  async function offresEnVente(settings) {
    let rows;
    try {
      [rows] = await db.query(
        `SELECT code, name_i18n, safebox_bytes, safebox_max_file_bytes, price_amount, currency,
                duration_months, is_recommended AS recommande
           FROM plan WHERE is_active = 1 ORDER BY sort_order ASC, id ASC`,
      );
    } catch (e) {
      if (e.code === 'ER_NO_SUCH_TABLE') return [];
      if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
      // Avant la migration 131 (« Recommandé ») ou la 129 (taille par offre).
      [rows] = await db.query(
        `SELECT code, name_i18n, safebox_bytes, NULL AS safebox_max_file_bytes, price_amount, currency,
                duration_months, is_featured AS recommande
           FROM plan WHERE is_active = 1 ORDER BY sort_order ASC, id ASC`,
      );
    }
    const nom = (v) => {
      if (v == null || typeof v === 'object') return v ?? null;
      try { return JSON.parse(v); } catch { return null; }
    };
    return rows.map((p) => ({
      code: p.code,
      name: nom(p.name_i18n),
      safeboxBytes: p.safebox_bytes == null ? null : Number(p.safebox_bytes),
      maxFileBytes: p.safebox_max_file_bytes == null
        ? Math.max(settings.maxFileBytes, settings.maxFileBytesPlus)
        : Number(p.safebox_max_file_bytes),
      price: Number(p.price_amount),
      currency: p.currency,
      durationMonths: Number(p.duration_months),
      recommended: Number(p.recommande) === 1,
    }));
  }

  /**
   * `GET /api/safebox/plans` — « Mon abonnement » (22/12/2026) : l'offre de
   * l'inscrit (ce que son coffre a vraiment : espace, taille d'un fichier,
   * téléchargements du mois ; la fin de sa période), l'offre gratuite, et les
   * offres en vente, que l'application montre sans bouton. Le rappel 7 jours
   * avant la fin est calculé par l'application depuis `endsAt` ; la
   * notification vient de l'abonnement (`plan.reminder_days`).
   */
  async function plans(alanyaID) {
    const settings = await getSettings();
    const [sp, abonnement, offres] = await Promise.all([
      espace(alanyaID, settings),
      subscriptionOf(alanyaID).catch(() => null),
      offresEnVente(settings),
    ]);
    const payant = Boolean(sp.plus);
    const code = payant ? abonnement?.plan ?? null : null;
    const offre = code ? offres.find((o) => o.code === code) : null;
    return {
      current: {
        plan: code,
        name: offre?.name ?? null,
        free: !payant,
        team: Boolean(abonnement?.exempt) && !code,
        quotaBytes: sp.quotaBytes,
        maxFileBytes: sp.maxFileBytes,
        monthlyBytes: monthlyEgressLimit(sp.quotaBytes, settings),
        endsAt: code ? abonnement?.endsAt ?? null : null,
        autoRenew: code ? Boolean(abonnement?.autoRenew) : false,
      },
      free: { quotaBytes: settings.baseQuotaBytes, maxFileBytes: settings.maxFileBytes },
      plans: offres,
    };
  }

  return {
    plans,
    surplusSweep,
    overview,
    listFolder,
    listFolderFiles,
    recentAlbums,
    createFolder,
    updateFolder,
    trashFolder,
    restoreFolder,
    updateFile,
    trashFile,
    restoreFile,
    addToFolder,
    downloadFile,
    usage,
    largestFiles,
    createShare,
    shareInfo,
    shareItems,
    shareDownload,
    saveShare,
    receivedShares,
    shareRecipients,
    revokeShare,
    backupCheck,
    backupSkip,
    purgeExcess,
    moderationView,
    moderationRevoke,
    moderationDelete,
    setNoteText,
    reserveNoteAudio,
    completeNoteAudio,
    deleteNoteAudio,
    reserveUpload,
    uploadUrls,
    uploadStatus,
    completeUpload,
    cancelUpload,
    listTrash,
    emptyTrash,
    deleteTrashedFile,
    deleteTrashedFolder,
    // Pour les tests.
    ensureAccount,
    usageOf: (alanyaID) => usageOf(db, alanyaID),
  };
}

let _service = null;
function safeboxService() {
  if (!_service) _service = createSafeboxService();
  return _service;
}

module.exports = { createSafeboxService, safeboxService };
