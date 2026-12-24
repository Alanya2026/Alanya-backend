/**
 * Espace d'administration du coffre-fort (lot 5) : volume stocké, coffres,
 * plus gros consommateurs, partages, et les réglages de `safebox_settings`.
 * Conception : docs/conception/coffre-fort.html, section 10.
 *
 * Deux volumes, à ne pas confondre :
 *  - `countedBytes` : ce qui compte dans les espaces des inscrits (un fichier
 *    enregistré par trois destinataires compte trois fois) ;
 *  - `megaBytes` : ce que MEGA stocke réellement (chaque blob une fois), donc
 *    ce qui est facturé.
 */

const pool = require('../../config/db');
const { fail, failInternal } = require('../../utils/apiError');
const { FAMILIES } = require('../../constants/safebox');
const { getSafeboxSettings, invalidateSafeboxSettings } = require('../../services/safebox/settings');
const { storageConfigured, r2Configured } = require('../../services/safebox/storage');
const { providerUsage } = require('../../services/safebox/providers');
const { doualaMonth, egressSummary } = require('../../services/safebox/egress');
const { createPlusSpace, isStaff } = require('../../services/safebox/plusSpace');
const { SafeboxError } = require('../../services/safebox/errors');

const Gio = 1024 ** 3;

/**
 * Corps de PUT /api/admin/safebox/settings, validé champ par champ.
 * @returns {{ ok: true, value: object } | { ok: false, message: string }}
 */
function parseSafeboxSettingsPatch(body) {
  const src = body || {};
  const value = {};
  const bornes = {
    base_quota_bytes: [0, 100 * 1024 * Gio],
    max_file_bytes: [1024 * 1024, 100 * Gio],
    max_file_bytes_plus: [1024 * 1024, 100 * Gio],
    max_depth: [1, 20],
    max_folders: [1, 100_000],
    // Budget de sortie (migration 118) ; 0 = sans limite.
    egress_file_factor: [0, 1000],
    egress_file_floor_bytes: [0, 1024 * Gio],
    egress_sender_daily_bytes: [0, 100 * 1024 * Gio],
    egress_sender_daily_bytes_plus: [0, 100 * 1024 * Gio],
    egress_personal_quota_factor: [0, 1000], // migration 119 : par jour
    egress_monthly_factor: [0, 100], // migration 123 : par mois
    egress_music_free_bytes: [0, 100 * Gio], // migration 132 : sa musique offerte par mois
    share_downloads_per_day: [0, 1000], // migration 102 : par personne et par partage
    // Fournisseurs (migration 121) ; plafonds en octets, 0 = sans plafond.
    storage_r2_percent: [0, 100],
    storage_mega_cap_bytes: [0, 1024 * 1024 * Gio],
    storage_r2_cap_bytes: [0, 1024 * 1024 * Gio],
  };
  for (const [cle, [min, max]] of Object.entries(bornes)) {
    if (src[cle] === undefined) continue;
    const n = typeof src[cle] === 'string' && /^\d+$/.test(src[cle]) ? Number(src[cle]) : src[cle];
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      return { ok: false, message: `${cle} doit être un entier entre ${min} et ${max}` };
    }
    value[cle] = n;
  }
  if (src.storage_mode !== undefined) {
    if (!['mega', 'r2', 'split'].includes(src.storage_mode)) {
      return { ok: false, message: 'storage_mode : mega, r2 ou split' };
    }
    value.storage_mode = src.storage_mode;
  }
  if (src.extensions !== undefined) {
    if (src.extensions === null) {
      value.extensions = null;
    } else if (typeof src.extensions !== 'object' || Array.isArray(src.extensions)) {
      return { ok: false, message: 'extensions : un objet { photos: [...], videos: [...], … } ou null' };
    } else {
      const propre = {};
      for (const [famille, liste] of Object.entries(src.extensions)) {
        if (!FAMILIES.includes(famille)) return { ok: false, message: `extensions : famille inconnue « ${famille} »` };
        if (!Array.isArray(liste) || liste.some((e) => typeof e !== 'string' || !/^\.?[a-z0-9]{1,10}$/i.test(e))) {
          return { ok: false, message: `extensions.${famille} : liste d'extensions (lettres et chiffres, 10 au plus)` };
        }
        propre[famille] = [...new Set(liste.map((e) => e.toLowerCase().replace(/^\./, '')))];
      }
      value.extensions = propre;
    }
  }
  if (value.max_file_bytes_plus !== undefined && value.max_file_bytes !== undefined
      && value.max_file_bytes_plus < value.max_file_bytes) {
    return { ok: false, message: 'max_file_bytes_plus ne peut pas être plus petit que max_file_bytes' };
  }
  if (value.egress_sender_daily_bytes_plus !== undefined && value.egress_sender_daily_bytes !== undefined
      && value.egress_sender_daily_bytes > 0 && value.egress_sender_daily_bytes_plus > 0
      && value.egress_sender_daily_bytes_plus < value.egress_sender_daily_bytes) {
    return { ok: false, message: 'egress_sender_daily_bytes_plus ne peut pas être plus petit que egress_sender_daily_bytes' };
  }
  if (!Object.keys(value).length) return { ok: false, message: 'Aucune modification' };
  return { ok: true, value };
}

const nombre = (v) => Number(v) || 0;

/** GET /api/admin/safebox — chiffres et réglages. */
const getSafeboxAdmin = async (req, res) => {
  try {
    const [[totaux]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM safebox_account) AS coffres,
              (SELECT COUNT(*) FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
                WHERE f.trashed_at IS NULL AND b.status = 'ready') AS fichiers,
              (SELECT COALESCE(SUM(b.stored_bytes + b.preview_bytes), 0)
                 FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id) AS compte,
              (SELECT COALESCE(SUM(b.stored_bytes + b.preview_bytes), 0)
                 FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id WHERE f.trashed_at IS NOT NULL) AS corbeille,
              (SELECT COALESCE(SUM(stored_bytes + preview_bytes), 0) FROM safebox_blob WHERE status <> 'deleting') AS mega,
              (SELECT COUNT(*) FROM safebox_blob WHERE status = 'pending') AS envois`,
    );
    const [familles] = await pool.query(
      `SELECT f.family, COUNT(*) AS fichiers, COALESCE(SUM(b.stored_bytes + b.preview_bytes), 0) AS octets
         FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
        WHERE f.trashed_at IS NULL AND b.status = 'ready'
        GROUP BY f.family`,
    );
    const [gros] = await pool.query(
      `SELECT f.alanyaID, u.nom, u.alanyaPhone, COUNT(*) AS fichiers,
              COALESCE(SUM(b.stored_bytes + b.preview_bytes), 0) AS octets
         FROM safebox_file f
         JOIN safebox_blob b ON b.id = f.blob_id
         JOIN users u ON u.alanyaID = f.alanyaID
        GROUP BY f.alanyaID, u.nom, u.alanyaPhone
        ORDER BY octets DESC
        LIMIT 20`,
    );
    // Les partages arrivent avec la migration 102 : leur absence n'empêche pas la page.
    let partages = { partages30j: 0, telechargements30j: 0 };
    try {
      const [[p]] = await pool.query(
        `SELECT (SELECT COUNT(*) FROM safebox_share WHERE created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)) AS partages30j,
                (SELECT COUNT(*) FROM safebox_share_download WHERE created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)) AS telechargements30j`,
      );
      partages = { partages30j: nombre(p.partages30j), telechargements30j: nombre(p.telechargements30j) };
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    // Octets remis aux téléchargements, budget de sortie compris (migration
    // 118). Une estimation : comptés quand les adresses sont remises. Le
    // compteur réel est celui du compte MEGA. Sans la migration, null.
    let sortie = { egress24h: null, egress30d: null };
    try {
      const [[e]] = await pool.query(
        `SELECT COALESCE(SUM(CASE WHEN created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN bytes END), 0) AS jour,
                COALESCE(SUM(bytes), 0) AS mois
           FROM safebox_egress WHERE created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)`,
      );
      sortie = { egress24h: nombre(e.jour), egress30d: nombre(e.mois) };
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    // Fichiers dont le contenu manquait chez MEGA au dernier rapprochement
    // (migration 106) : comptés, et les 50 plus récents nommés, pour prévenir
    // leurs propriétaires. Sans la migration, null.
    let perdus = null;
    try {
      const [[n]] = await pool.query(
        `SELECT COUNT(*) AS fichiers FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id
          WHERE b.lost_at IS NOT NULL`,
      );
      const [liste] = await pool.query(
        `SELECT f.id, f.name, f.family, f.alanyaID, u.nom, b.plain_bytes, b.lost_at
           FROM safebox_file f
           JOIN safebox_blob b ON b.id = f.blob_id
           LEFT JOIN users u ON u.alanyaID = f.alanyaID
          WHERE b.lost_at IS NOT NULL
          ORDER BY b.lost_at DESC, f.id DESC
          LIMIT 50`,
      );
      perdus = {
        files: nombre(n.fichiers),
        items: liste.map((l) => ({
          fileId: Number(l.id),
          name: l.name,
          family: l.family,
          alanyaID: Number(l.alanyaID),
          ownerName: l.nom,
          plainBytes: nombre(l.plain_bytes),
          lostAt: l.lost_at,
        })),
      };
    } catch (e) {
      if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
    }
    // Par fournisseur : ce qui y est stocké (le préfixe du blob le dit) et ce
    // qui en est sorti sur 30 jours (budget de sortie, migration 118).
    const usage = await providerUsage(pool);
    let sortiesParFournisseur = null;
    try {
      const [lignes] = await pool.query(
        `SELECT IF(b.prefix LIKE 'r2:%', 'r2', 'mega') AS p, COALESCE(SUM(e.bytes), 0) AS octets
           FROM safebox_egress e JOIN safebox_blob b ON b.id = e.blob_id
          WHERE e.created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)
          GROUP BY p`,
      );
      sortiesParFournisseur = { mega: 0, r2: 0 };
      for (const l of lignes) sortiesParFournisseur[l.p] = nombre(l.octets);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    // Le mois en cours (migration 123) : total, comptes qui ont reçu l'alerte
    // de 80 % ou de 100 %, et les 20 plus gros téléchargeurs. Sans la
    // migration, null.
    let mois = null;
    try {
      const { period } = doualaMonth();
      const [[t]] = await pool.query(
        `SELECT COALESCE(SUM(own_bytes + received_bytes + kept_bytes), 0) AS octets,
                COALESCE(SUM(alert_level >= 80), 0) AS a80,
                COALESCE(SUM(alert_level >= 100), 0) AS a100
           FROM safebox_egress_month WHERE period = ?`,
        [period],
      );
      const [haut] = await pool.query(
        `SELECT m.alanyaID, u.nom, u.alanyaPhone, m.own_bytes, m.received_bytes, m.kept_bytes, m.alert_level
           FROM safebox_egress_month m JOIN users u ON u.alanyaID = m.alanyaID
          WHERE m.period = ? AND m.own_bytes + m.received_bytes + m.kept_bytes > 0
          ORDER BY m.own_bytes + m.received_bytes + m.kept_bytes DESC
          LIMIT 20`,
        [period],
      );
      mois = {
        period,
        bytes: nombre(t.octets),
        accountsAt80: nombre(t.a80),
        accountsAt100: nombre(t.a100),
        topDownloaders: haut.map((h) => ({
          alanyaID: Number(h.alanyaID),
          name: h.nom,
          phone: h.alanyaPhone,
          ownBytes: nombre(h.own_bytes),
          receivedBytes: nombre(h.received_bytes),
          keptBytes: nombre(h.kept_bytes),
          bytes: nombre(h.own_bytes) + nombre(h.received_bytes) + nombre(h.kept_bytes),
          alertLevel: nombre(h.alert_level),
        })),
      };
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }
    // Demandes d'aide pour un code PIN oublié (migration 125) ; null sans elle.
    const aidesPin = await require('../../services/safebox/pin').pinService().adminHelpRequests();
    const configures = { mega: storageConfigured(process.env), r2: r2Configured(process.env) };
    const reglages = await getSafeboxSettings();
    res.json({
      totals: {
        vaults: nombre(totaux.coffres),
        files: nombre(totaux.fichiers),
        countedBytes: nombre(totaux.compte),
        trashBytes: nombre(totaux.corbeille),
        megaBytes: nombre(totaux.mega),
        pendingUploads: nombre(totaux.envois),
        shares30d: partages.partages30j,
        shareDownloads30d: partages.telechargements30j,
        lostFiles: perdus ? perdus.files : null,
        egressBytes24h: sortie.egress24h,
        egressBytes30d: sortie.egress30d,
      },
      lost: perdus ? perdus.items : null,
      egressMonth: mois,
      pinHelp: aidesPin,
      providers: Object.fromEntries(['mega', 'r2'].map((p) => [p, {
        configured: configures[p],
        bytes: usage[p].bytes,
        blobs: usage[p].blobs,
        egressBytes30d: sortiesParFournisseur ? sortiesParFournisseur[p] : null,
      }])),
      byFamily: Object.fromEntries(FAMILIES.map((r) => {
        const l = familles.find((x) => x.family === r);
        return [r, { files: nombre(l?.fichiers), bytes: nombre(l?.octets) }];
      })),
      topUsers: gros.map((g) => ({
        alanyaID: Number(g.alanyaID),
        name: g.nom,
        phone: g.alanyaPhone,
        files: nombre(g.fichiers),
        bytes: nombre(g.octets),
      })),
      settings: {
        baseQuotaBytes: reglages.baseQuotaBytes,
        maxFileBytes: reglages.maxFileBytes,
        maxFileBytesPlus: reglages.maxFileBytesPlus,
        maxDepth: reglages.maxDepth,
        maxFolders: reglages.maxFolders,
        egressFileFactor: reglages.egressFileFactor,
        egressFileFloorBytes: reglages.egressFileFloorBytes,
        egressSenderDailyBytes: reglages.egressSenderDailyBytes,
        egressSenderDailyBytesPlus: reglages.egressSenderDailyBytesPlus,
        egressPersonalQuotaFactor: reglages.egressPersonalQuotaFactor,
        egressMonthlyFactor: reglages.egressMonthlyFactor,
        egressMusicFreeBytes: reglages.egressMusicFreeBytes,
        shareDownloadsPerDay: reglages.shareDownloadsPerDay,
        storageMode: reglages.storageMode,
        storageR2Percent: reglages.storageR2Percent,
        storageMegaCapBytes: reglages.storageMegaCapBytes,
        storageR2CapBytes: reglages.storageR2CapBytes,
        extensions: reglages.extensions,
        lastReconcileAt: reglages.lastReconcileAt,
      },
    });
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return fail(res, 503, 'SAFEBOX_UNAVAILABLE', 'Coffre-fort non installé (migration 101)');
    }
    console.error('[Admin] getSafeboxAdmin :', error);
    return failInternal(res);
  }
};

/** PUT /api/admin/safebox/settings — super-admin. */
const updateSafeboxSettings = async (req, res) => {
  const parsed = parseSafeboxSettingsPatch(req.body);
  if (!parsed.ok) return fail(res, 400, 'VALIDATION_FAILED', parsed.message);
  // Verrou de Cloudflare : sans les clés d'un espace réservé au coffre sur le
  // serveur, ni « Cloudflare » ni « Répartir » ne peuvent être choisis.
  if (['r2', 'split'].includes(parsed.value.storage_mode) && !r2Configured(process.env)) {
    return fail(res, 409, 'SAFEBOX_PROVIDER_NOT_CONFIGURED',
      "Cloudflare n'est pas configuré pour le coffre : poser SAFEBOX_R2_* sur le serveur, puis redémarrer");
  }
  try {
    const cols = Object.keys(parsed.value);
    const valeurs = cols.map((c) => (c === 'extensions' && parsed.value[c] !== null
      ? JSON.stringify(parsed.value[c])
      : parsed.value[c]));
    await pool.query(
      `UPDATE safebox_settings SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_by = ? WHERE id = 1`,
      [...valeurs, req.user?.alanyaID ?? null],
    );
    invalidateSafeboxSettings();
    console.log(`[Admin] réglages du coffre modifiés par ${req.user?.email || req.user?.alanyaID} : ${cols.join(', ')}`);
    return getSafeboxAdmin(req, res);
  } catch (error) {
    if (error.code === 'ER_BAD_FIELD_ERROR') {
      return fail(res, 409, 'MIGRATION_REQUIRED', 'Appliquer les migrations 118, 119, 121, 123 et 132 avant de régler le coffre');
    }
    console.error('[Admin] updateSafeboxSettings :', error);
    return failInternal(res);
  }
};

/**
 * GET /api/admin/users/:id/safebox — le coffre d'un inscrit pour sa fiche
 * (21/12/2026) : espace offert et occupé, téléchargements du jour et du mois
 * face aux limites. Ne crée rien : un inscrit sans coffre a `vault: false`.
 */
const getUserSafebox = async (req, res) => {
  const alanyaID = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(alanyaID) || alanyaID <= 0) return fail(res, 400, 'VALIDATION_FAILED', 'id invalide');
  try {
    const [[compte]] = await pool.query('SELECT alanyaID FROM safebox_account WHERE alanyaID = ?', [alanyaID]);
    const reglages = await getSafeboxSettings();
    const espace = await createPlusSpace({ db: pool }).spaceFor(alanyaID, reglages);
    const { safeboxService } = require('../../services/safebox/service');
    const occupe = compte ? await safeboxService().usageOf(alanyaID) : null;
    const sorties = await egressSummary(pool, { alanyaID, quotaBytes: espace.quotaBytes, settings: reglages });
    // Code PIN (migration 124) ; null sans la migration.
    const pin = await require('../../services/safebox/pin').pinService().adminStatus(alanyaID);
    // Lot 5 (migration 131) : l'espace donné à un compte admin, et la date de
    // suppression du surplus ; null sans la migration.
    let donne = null;
    let surplusPurgeAt = null;
    try {
      const [[a]] = await pool.query(
        'SELECT quota_override_bytes, surplus_purge_at FROM safebox_account WHERE alanyaID = ?', [alanyaID],
      );
      donne = a?.quota_override_bytes == null ? null : Number(a.quota_override_bytes);
      surplusPurgeAt = a?.surplus_purge_at ? new Date(a.surplus_purge_at).toISOString() : null;
    } catch (e) {
      if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
    }
    let typeCompte = 0;
    try {
      const [[u]] = await pool.query('SELECT type_compte FROM users WHERE alanyaID = ?', [alanyaID]);
      typeCompte = u?.type_compte ?? 0;
    } catch (e) {
      if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
    }
    return res.json({
      vault: Boolean(compte),
      quotaBytes: espace.quotaBytes,
      plus: Boolean(espace.plus),
      // Seul un compte admin peut recevoir un espace choisi (lot 5).
      staff: isStaff(typeCompte),
      overrideBytes: donne,
      surplusPurgeAt,
      usedBytes: occupe ? occupe.usedBytes : 0,
      trashBytes: occupe ? occupe.trashBytes : 0,
      originalBytes: occupe ? occupe.originalBytes : 0,
      egress: sorties,
      pin,
    });
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return fail(res, 503, 'SAFEBOX_UNAVAILABLE', 'Coffre-fort non installé (migration 101)');
    }
    console.error('[Admin] getUserSafebox :', error);
    return failInternal(res);
  }
};

/**
 * DELETE /api/admin/users/:id/safebox/pin — super-admin (21/12/2026) et gestionnaire du coffre-fort (22/12/2026), permission `safebox.pin` : retire
 * le code PIN d'un inscrit qui n'a plus accès à son e-mail, SEULEMENT s'il l'a
 * demandé depuis son application il y a au moins 24 heures (409
 * SAFEBOX_PIN_HELP_REQUIRED, SAFEBOX_PIN_HELP_TOO_EARLY). Journalisé
 * (adminAudit) ; l'inscrit est prévenu par notification et par e-mail.
 */
const deleteUserSafeboxPin = async (req, res) => {
  const alanyaID = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(alanyaID) || alanyaID <= 0) return fail(res, 400, 'VALIDATION_FAILED', 'id invalide');
  try {
    const r = await require('../../services/safebox/pin').pinService()
      .adminDisable(alanyaID, { adminId: req.user?.alanyaID ?? req.user?.id ?? null });
    if (!r.disabled) return fail(res, 404, 'SAFEBOX_PIN_NOT_SET', 'Aucun code PIN sur ce coffre');
    console.log(`[Admin] code PIN du coffre de ${alanyaID} retiré par ${req.user?.email || req.user?.alanyaID}`);
    return res.json({ disabled: true });
  } catch (error) {
    if (error instanceof SafeboxError) return fail(res, error.status, error.code, error.message, error.extra);
    console.error('[Admin] deleteUserSafeboxPin :', error);
    return failInternal(res);
  }
};

/** Bornes de l'espace qu'un super-admin peut donner : 1 Go à 10 To. */
const ESPACE_DONNE_MIN = 1024 ** 3;
const ESPACE_DONNE_MAX = 10 * 1024 ** 4;

/**
 * PUT /api/admin/users/:id/safebox/space — { bytes } (ou null pour revenir à
 * la règle commune) : l'espace du coffre d'un COMPTE ADMIN (type_compte 1 à 4),
 * au-dessus des abonnements (lot 5, décision du 22/12/2026). Super-admin
 * (`safebox.settings`). Journalisé par adminAudit.
 */
const setUserSafeboxSpace = async (req, res) => {
  const alanyaID = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(alanyaID) || alanyaID <= 0) return fail(res, 400, 'VALIDATION_FAILED', 'id invalide');
  const brut = req.body?.bytes;
  const octets = brut === null ? null : Number(brut);
  if (octets !== null && (!Number.isSafeInteger(octets) || octets < ESPACE_DONNE_MIN || octets > ESPACE_DONNE_MAX)) {
    return fail(res, 400, 'VALIDATION_FAILED', 'Espace entre 1 Go et 10 To', { min: ESPACE_DONNE_MIN, max: ESPACE_DONNE_MAX });
  }
  try {
    const [[u]] = await pool.query('SELECT type_compte FROM users WHERE alanyaID = ?', [alanyaID]);
    if (!u) return fail(res, 404, 'USER_NOT_FOUND', 'Utilisateur introuvable');
    if (!isStaff(u.type_compte)) {
      return fail(res, 409, 'SAFEBOX_SPACE_STAFF_ONLY', "Seul un compte admin peut recevoir un espace choisi");
    }
    await pool.query('INSERT IGNORE INTO safebox_account (alanyaID) VALUES (?)', [alanyaID]);
    await pool.query('UPDATE safebox_account SET quota_override_bytes = ? WHERE alanyaID = ?', [octets, alanyaID]);
    return getUserSafebox(req, res);
  } catch (error) {
    if (error.code === 'ER_BAD_FIELD_ERROR') {
      return fail(res, 409, 'MIGRATION_REQUIRED', "Appliquer la migration 131 avant de donner un espace");
    }
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return fail(res, 503, 'SAFEBOX_UNAVAILABLE', 'Coffre-fort non installé (migration 101)');
    }
    console.error('[Admin] setUserSafeboxSpace :', error);
    return failInternal(res);
  }
};

module.exports = {
  getSafeboxAdmin, updateSafeboxSettings, parseSafeboxSettingsPatch, getUserSafebox, deleteUserSafeboxPin,
  setUserSafeboxSpace,
};
