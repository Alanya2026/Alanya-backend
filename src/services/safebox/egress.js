/**
 * Limites de téléchargement du coffre-fort.
 *
 * Ce qui coûte chez le fournisseur, c'est la taille multipliée par le nombre
 * de téléchargements. Le serveur ne voit pas passer les octets (adresses
 * signées) : un téléchargement est compté quand il remet les adresses des
 * blocs. La même personne qui reprend le même contenu dans les 2 heures
 * (adresses expirées, ligne coupée, autre élément d'un lot) ne recompte pas.
 *
 * Les limites, décidées le 13/12 puis le 21/12/2026 :
 *  - par fichier (blob), sur 24 h glissantes, invisible : au plus
 *    `egressFileFactor` fois sa taille, jamais moins que le plancher. Arrête la
 *    vidéo devenue virale dans un grand groupe. Ce qu'on a déposé soi-même n'y
 *    entre pas ;
 *  - par expéditeur, sur 24 h glissantes : éteint depuis le 21/12 (0) — on
 *    compte chez celui qui télécharge. Le code reste, l'admin peut le rallumer ;
 *  - par compte et par JOUR (minuit à Douala), tout compris, ses propres
 *    fichiers aussi : `egressPersonalQuotaFactor` fois l'espace de son coffre
 *    (migration 119). Ferme le trou d'un script qui rediffuse son coffre ;
 *  - par compte et par MOIS calendaire (le 1er à minuit, Douala) :
 *    `egressMonthlyFactor` fois l'espace offert (migration 123). Ses propres
 *    fichiers y comptent mais ne sont jamais bloqués par cette limite ;
 *  - sa propre musique (dossier Musique) ne compte nulle part tant que le mois
 *    reste sous `egressMusicFreeBytes` (migration 132, 24/12/2026) ; au-delà,
 *    elle compte comme le reste.
 *  Le compteur « N téléchargements par personne et par jour pour un même
 *  partage » vit dans service.js (`share_downloads_per_day`).
 *
 * Un premier téléchargement dans une fenêtre passe toujours, même plus gros
 * que la limite : un réglage trop bas ne rend jamais un fichier illisible.
 */

const { SafeboxError } = require('./errors');

const REPRISE_HEURES = 2;

// ── L'heure de Douala (UTC+1, sans heure d'été) ─────────────────────────────

const DOUALA_MS = 3600_000;
const JOUR_MS = 24 * 3600_000;
const deux = (n) => String(n).padStart(2, '0');

/** Le jour de Douala qui contient `now` : début et fin (instants UTC), « AAAA-MM-JJ ». */
function doualaDay(now = new Date()) {
  const local = now.getTime() + DOUALA_MS;
  const debut = Math.floor(local / JOUR_MS) * JOUR_MS;
  const d = new Date(debut);
  return {
    start: new Date(debut - DOUALA_MS),
    end: new Date(debut + JOUR_MS - DOUALA_MS),
    day: `${d.getUTCFullYear()}-${deux(d.getUTCMonth() + 1)}-${deux(d.getUTCDate())}`,
  };
}

function moisDe(annee, mois) {
  return {
    start: new Date(Date.UTC(annee, mois, 1) - DOUALA_MS),
    end: new Date(Date.UTC(annee, mois + 1, 1) - DOUALA_MS),
    period: `${annee}-${deux(mois + 1)}`,
  };
}

/** Le mois de Douala qui contient `now` : début, fin (le 1er suivant à minuit), « AAAA-MM ». */
function doualaMonth(now = new Date()) {
  const l = new Date(now.getTime() + DOUALA_MS);
  return moisDe(l.getUTCFullYear(), l.getUTCMonth());
}

/** « AAAA-MM » → le mois, ou null si la forme est fausse. */
function parsePeriod(s) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(s ?? ''));
  if (!m) return null;
  const mois = Number(m[2]);
  if (mois < 1 || mois > 12) return null;
  return moisDe(Number(m[1]), mois - 1);
}

// ── Les limites ──────────────────────────────────────────────────────────────

/** Limite d'un fichier par 24 h, ou null sans limite. */
function fileEgressLimit(storedBytes, settings) {
  const facteur = Number(settings.egressFileFactor) || 0;
  if (facteur <= 0) return null;
  return Math.max(Number(settings.egressFileFloorBytes) || 0, facteur * Number(storedBytes));
}

/** Limite d'un expéditeur par 24 h, ou null sans limite. */
function senderEgressLimit(plus, settings) {
  const v = Number(plus ? settings.egressSenderDailyBytesPlus : settings.egressSenderDailyBytes) || 0;
  return v > 0 ? v : null;
}

const foisEspace = (facteur, quotaBytes) => {
  const f = Number(facteur) || 0;
  const espace = Number(quotaBytes) || 0;
  return f > 0 && espace > 0 ? f * espace : null;
};

/** Limite d'un compte par jour, ou null sans limite. */
function personalEgressLimit(quotaBytes, settings) {
  return foisEspace(settings.egressPersonalQuotaFactor, quotaBytes);
}

/** Limite d'un compte par mois, ou null sans limite. */
function monthlyEgressLimit(quotaBytes, settings) {
  return foisEspace(settings.egressMonthlyFactor, quotaBytes);
}

/** Musique offerte par mois (sa propre musique), en octets ; 0 = aucune. */
function musicFreeAllowance(settings) {
  const n = Number(settings.egressMusicFreeBytes);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Téléchargements permis par personne et par jour pour un même partage, ou null. */
function shareDownloadsLimit(settings) {
  const n = Number(settings.shareDownloadsPerDay) || 0;
  return n > 0 ? n : null;
}

/** Palier d'alerte atteint : 0, 80 ou 100. */
function alertLevel(used, limit) {
  if (limit == null || limit <= 0) return 0;
  if (used >= limit) return 100;
  if (used * 5 >= limit * 4) return 80;
  return 0;
}

/**
 * Le téléchargement de `bytes` tient-il dans `limit`, vu `used` déjà sorti ?
 * Sinon, `retryAt` : la date où assez d'anciens téléchargements auront
 * quitté la fenêtre glissante. `events` : [{ bytes, freesAt }] du plus ancien
 * au plus récent (freesAt = date du téléchargement + 24 h).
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

// ── Migrations présentes ─────────────────────────────────────────────────────

const absente = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR');
let avertie = false;

/**
 * Une migration est-elle passée ? La réponse positive est gardée ; la
 * négative est revérifiée chaque minute : appliquer la migration suffit, sans
 * redémarrer.
 */
const sondes = {
  // 119 : colonne `own` de safebox_egress.
  m119: {
    sql: `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress' AND COLUMN_NAME = 'own'`,
    oui: false,
    a: 0,
  },
  // 123 : table safebox_egress_month.
  m123: {
    sql: `SELECT COUNT(*) AS n FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress_month'`,
    oui: false,
    a: 0,
  },
  // 132 : colonne `free` de safebox_egress (musique offerte).
  m132: {
    sql: `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress' AND COLUMN_NAME = 'free'`,
    oui: false,
    a: 0,
  },
};
async function aLaMigration(conn, nom) {
  const s = sondes[nom];
  if (s.oui || Date.now() - s.a < 60_000) return s.oui;
  s.a = Date.now();
  const [[c]] = await conn.query(s.sql);
  s.oui = Number(c.n) > 0;
  return s.oui;
}

// ── Le comptage ──────────────────────────────────────────────────────────────

/** Ce que contient la colonne du compteur, selon d'où vient le fichier. */
const colonneDe = (kind) => ({ own: 'own_bytes', received: 'received_bytes', kept: 'kept_bytes' })[kind];

/**
 * Compte un téléchargement, ou le refuse (429). À appeler dans une
 * transaction qui tient déjà le verrou de l'expéditeur (safebox_account) quand
 * `senderId` est donné, ou celui du compte qui télécharge. La ligne du mois
 * de qui télécharge (migration 123) est verrouillée ici : deux demandes
 * simultanées ne dépassent ni son jour ni son mois.
 *
 * Ce qui doit se faire APRÈS la transaction (alertes, « lus par d'autres »
 * chez l'expéditeur, hors verrou pour éviter un interblocage entre deux
 * comptes qui se téléchargent l'un l'autre) est ajouté à `effects` ; le
 * passer à `applyEgressEffects` une fois la transaction validée.
 *
 * @param conn connexion de la transaction
 * @param p.alanyaID qui télécharge
 * @param p.blob { blob_id, stored_bytes }
 * @param p.senderId l'expéditeur d'un partage reçu ; null pour une copie gardée ou son propre fichier
 * @param p.senderPlus l'expéditeur a-t-il Alanya Plus
 * @param p.shareId le partage, pour l'admin
 * @param p.own le compte télécharge ce qu'il a déposé lui-même
 * @param p.music le fichier est dans son dossier Musique (franchise, migration 132)
 * @param p.personalQuotaBytes l'espace du coffre de qui télécharge
 * @param p.effects { alerts: [], readByOthers: [] }, rempli ici
 * @param p.now la date (tests)
 * @returns {'counted' | 'free' | 'off'} free : repris dans les 2 heures, ou
 *   musique offerte ; off : migration 118 absente, ou 119 absente pour son
 *   propre fichier
 */
async function chargeEgress(conn, {
  alanyaID, blob, senderId = null, senderPlus = false, shareId = null, settings,
  own = false, music = false, personalQuotaBytes = null, effects = null, now = new Date(),
}) {
  const blobId = Number(blob.blob_id);
  const bytes = Number(blob.stored_bytes);
  const kind = own ? 'own' : senderId != null ? 'received' : 'kept';
  try {
    const m119 = await aLaMigration(conn, 'm119');
    // Avant la 119, son propre fichier ne se comptait pas : rien à noter.
    if (own && !m119) return 'off';
    const m123 = m119 && await aLaMigration(conn, 'm123');
    const m132 = m123 && await aLaMigration(conn, 'm132');
    const mois = doualaMonth(now);
    const jour = doualaDay(now);
    let ligneMois = null;
    if (m123) {
      // Verrou du compte qui télécharge, même sans coffre ouvert chez lui.
      await conn.query('INSERT IGNORE INTO safebox_egress_month (alanyaID, period) VALUES (?, ?)', [alanyaID, mois.period]);
      [[ligneMois]] = await conn.query(
        `SELECT own_bytes, received_bytes, kept_bytes, alert_level${m132 ? ', music_free_bytes' : ''}
           FROM safebox_egress_month WHERE alanyaID = ? AND period = ? FOR UPDATE`,
        [alanyaID, mois.period],
      );
    }
    const [deja] = await conn.query(
      `SELECT 1 FROM safebox_egress
        WHERE alanyaID = ? AND blob_id = ? AND created_at > DATE_SUB(NOW(), INTERVAL ${REPRISE_HEURES} HOUR) LIMIT 1`,
      [alanyaID, blobId],
    );
    if (deja.length) return 'free';

    if (!own) {
      await verifierGlissant(conn, {
        limit: fileEgressLimit(bytes, settings),
        bytes,
        // Ce qu'un propriétaire retélécharge chez lui n'use pas la limite du fichier.
        where: m119 ? 'blob_id = ? AND own = 0' : 'blob_id = ?',
        param: blobId,
        code: 'SAFEBOX_FILE_EGRESS_LIMIT',
        message: "Ce fichier a été très demandé aujourd'hui, réessayez plus tard",
      });
    }
    if (senderId != null && !own) {
      await verifierGlissant(conn, {
        limit: senderEgressLimit(senderPlus, settings),
        bytes,
        where: 'sender_id = ?',
        param: senderId,
        code: 'SAFEBOX_SENDER_EGRESS_LIMIT',
        message: "Les partages de cet expéditeur ont atteint leur limite du jour, réessayez plus tard",
        plus: senderPlus,
      });
    }
    if (!m119) {
      await conn.query(
        'INSERT INTO safebox_egress (blob_id, alanyaID, sender_id, share_id, bytes) VALUES (?, ?, ?, ?, ?)',
        [blobId, alanyaID, senderId, shareId, bytes],
      );
      return 'counted';
    }

    // Sa propre musique, sous la franchise du mois : notée (reprise dans les
    // 2 heures, suivi), mais comptée nulle part. Le morceau qui la dépasse
    // compte en entier, comme tous les suivants.
    if (m132 && own && music) {
      const franchise = musicFreeAllowance(settings);
      if (franchise > 0 && Number(ligneMois.music_free_bytes) + bytes <= franchise) {
        await conn.query(
          'INSERT INTO safebox_egress (blob_id, alanyaID, sender_id, share_id, own, bytes, free) VALUES (?, ?, NULL, ?, 1, ?, 1)',
          [blobId, alanyaID, shareId, bytes],
        );
        await conn.query(
          'UPDATE safebox_egress_month SET music_free_bytes = music_free_bytes + ? WHERE alanyaID = ? AND period = ?',
          [bytes, alanyaID, mois.period],
        );
        return 'free';
      }
    }

    // Limite du jour, depuis minuit à Douala : tout compris, sauf la musique offerte.
    const limiteJour = personalEgressLimit(personalQuotaBytes, settings);
    if (limiteJour != null) {
      const [[s]] = await conn.query(
        `SELECT COALESCE(SUM(bytes), 0) AS used FROM safebox_egress
          WHERE alanyaID = ? AND created_at >= ?${m132 ? ' AND free = 0' : ''}`,
        [alanyaID, jour.start],
      );
      if (!egressDecision({ used: Number(s.used), bytes, limit: limiteJour }).ok) {
        throw new SafeboxError('SAFEBOX_PERSONAL_EGRESS_LIMIT', 429,
          "Vous avez beaucoup téléchargé aujourd'hui, réessayez après minuit",
          { limitBytes: limiteJour, usedBytes: Number(s.used), retryAt: jour.end.toISOString() });
      }
    }

    // Limite du mois : ses propres fichiers comptent, sans jamais être bloqués.
    const limiteMois = m123 ? monthlyEgressLimit(personalQuotaBytes, settings) : null;
    const utiliseMois = ligneMois
      ? Number(ligneMois.own_bytes) + Number(ligneMois.received_bytes) + Number(ligneMois.kept_bytes)
      : 0;
    if (!own && limiteMois != null && !egressDecision({ used: utiliseMois, bytes, limit: limiteMois }).ok) {
      throw new SafeboxError('SAFEBOX_MONTHLY_EGRESS_LIMIT', 429,
        'Vous avez atteint votre limite de téléchargement du mois',
        {
          limitBytes: limiteMois,
          usedBytes: utiliseMois,
          resetsAt: mois.end.toISOString(),
          retryAt: mois.end.toISOString(),
        });
    }

    await conn.query(
      'INSERT INTO safebox_egress (blob_id, alanyaID, sender_id, share_id, own, bytes) VALUES (?, ?, ?, ?, ?, ?)',
      [blobId, alanyaID, senderId, shareId, own ? 1 : 0, bytes],
    );
    if (m123) {
      const col = colonneDe(kind);
      await conn.query(`UPDATE safebox_egress_month SET ${col} = ${col} + ? WHERE alanyaID = ? AND period = ?`,
        [bytes, alanyaID, mois.period]);
      await conn.query(
        `INSERT INTO safebox_egress_day (alanyaID, day, ${col}) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE ${col} = ${col} + VALUES(${col})`,
        [alanyaID, jour.day, bytes],
      );
      const palier = alertLevel(utiliseMois + bytes, limiteMois);
      if (palier > Number(ligneMois.alert_level)) {
        await conn.query('UPDATE safebox_egress_month SET alert_level = ? WHERE alanyaID = ? AND period = ?',
          [palier, alanyaID, mois.period]);
        effects?.alerts.push({
          alanyaID, level: palier, usedBytes: utiliseMois + bytes, limitBytes: limiteMois, resetsAt: mois.end,
        });
      }
      if (kind === 'received') effects?.readByOthers.push({ alanyaID: senderId, period: mois.period, bytes });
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

async function verifierGlissant(conn, { limit, bytes, where, param, code, message, plus }) {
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

/** Un collecteur vide pour `chargeEgress`. */
const newEgressEffects = () => ({ alerts: [], readByOthers: [] });

// ── Après la transaction ─────────────────────────────────────────────────────

const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

/** « 2,4 Go », « 350 Mo » : comme l'application (1 Go = 1 024³ octets). */
function octetsLisibles(n) {
  const v = Number(n) || 0;
  const unites = [['Go', 1024 ** 3], ['Mo', 1024 ** 2], ['Ko', 1024]];
  for (const [u, t] of unites) {
    if (v >= t) {
      const x = v / t;
      const s = x >= 100 ? String(Math.round(x)) : (Math.round(x * 10) / 10).toString().replace('.', ',');
      return `${s} ${u}`;
    }
  }
  return `${v} o`;
}

/** « le 1er janvier » : le jour de Douala où le compteur se réinitialise. */
function dateDeReprise(resetsAt) {
  const l = new Date(new Date(resetsAt).getTime() + DOUALA_MS);
  const j = l.getUTCDate();
  return `le ${j === 1 ? '1er' : j} ${MOIS[l.getUTCMonth()]}`;
}

/** Le texte d'une alerte de fin de mois (composé ici : l'application peut être tuée). */
function alertMessage({ level, usedBytes, limitBytes, resetsAt }) {
  if (level >= 100) {
    return {
      title: 'Coffre-fort : limite de téléchargement du mois atteinte',
      body: `Vous pourrez de nouveau télécharger les fichiers reçus ${dateDeReprise(resetsAt)}. Vos propres fichiers restent disponibles.`,
    };
  }
  return {
    title: 'Coffre-fort : 80 % de vos téléchargements du mois',
    body: `${octetsLisibles(usedBytes)} téléchargés sur ${octetsLisibles(limitBytes)} ce mois-ci. Le compteur se réinitialise ${dateDeReprise(resetsAt)}.`,
  };
}

/**
 * Ce que `chargeEgress` a laissé pour après la transaction : « lus par
 * d'autres » chez l'expéditeur (pour information), puis les alertes. Ne lève
 * jamais : le téléchargement est déjà accordé.
 */
async function applyEgressEffects(db, effects, { notify = null } = {}) {
  if (!effects) return;
  for (const r of effects.readByOthers) {
    try {
      await db.query(
        `INSERT INTO safebox_egress_month (alanyaID, period, read_by_others_bytes) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE read_by_others_bytes = read_by_others_bytes + VALUES(read_by_others_bytes)`,
        [r.alanyaID, r.period, r.bytes],
      );
    } catch (e) {
      console.error('[Coffre] lus par d\'autres :', e.message);
    }
  }
  if (!notify) return;
  for (const a of effects.alerts) {
    try {
      await notify(a.alanyaID, { type: 'safebox_egress_alert', level: a.level, ...alertMessage(a) });
    } catch (e) {
      console.error(`[Coffre] alerte de téléchargement → ${a.alanyaID} :`, e.message);
    }
  }
}

// ── Ce que voit l'utilisateur ────────────────────────────────────────────────

/**
 * Ses téléchargements du jour et du mois, face à ses limites, pour la vue
 * d'ensemble du coffre. null quand la migration manque.
 */
async function egressSummary(conn, { alanyaID, quotaBytes, settings, now = new Date() }) {
  const jour = doualaDay(now);
  const mois = doualaMonth(now);
  const out = { month: null, day: null };
  try {
    if (await aLaMigration(conn, 'm119')) {
      const [[s]] = await conn.query(
        'SELECT COALESCE(SUM(bytes), 0) AS used FROM safebox_egress WHERE alanyaID = ? AND created_at >= ?',
        [alanyaID, jour.start],
      );
      out.day = {
        usedBytes: Number(s.used),
        limitBytes: personalEgressLimit(quotaBytes, settings),
        resetsAt: jour.end.toISOString(),
      };
    }
    if (out.day && await aLaMigration(conn, 'm123')) {
      const [[m]] = await conn.query(
        `SELECT COALESCE(SUM(own_bytes + received_bytes + kept_bytes), 0) AS used
           FROM safebox_egress_month WHERE alanyaID = ? AND period = ?`,
        [alanyaID, mois.period],
      );
      out.month = {
        usedBytes: Number(m.used),
        limitBytes: monthlyEgressLimit(quotaBytes, settings),
        resetsAt: mois.end.toISOString(),
      };
    }
  } catch (e) {
    if (!absente(e)) throw e;
  }
  return out;
}

/**
 * `GET /api/safebox/usage` — l'écran « Ma consommation » pour un mois :
 * total face à la limite, détail, jours, envois vers le coffre (hors limite)
 * et ses partages lus par d'autres (pour information). null sans la 123.
 */
async function usageReport(conn, { alanyaID, quotaBytes, settings, period = null, now = new Date() }) {
  const courant = doualaMonth(now);
  const mois = period ? parsePeriod(period) : courant;
  if (!mois) throw new SafeboxError('VALIDATION_FAILED', 400, 'period : AAAA-MM');
  if (!(await aLaMigration(conn, 'm119')) || !(await aLaMigration(conn, 'm123'))) return null;
  const m132 = await aLaMigration(conn, 'm132');
  const [[m]] = await conn.query(
    `SELECT own_bytes, received_bytes, kept_bytes, read_by_others_bytes${m132 ? ', music_free_bytes' : ''}
       FROM safebox_egress_month WHERE alanyaID = ? AND period = ?`,
    [alanyaID, mois.period],
  );
  const [jours] = await conn.query(
    `SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, own_bytes, received_bytes, kept_bytes
       FROM safebox_egress_day WHERE alanyaID = ? AND day >= ? AND day < ?
      ORDER BY day`,
    [alanyaID, `${mois.period}-01`, doualaDay(mois.end).day],
  );
  // Envois du mois vers le coffre : ce que ce compte a déposé (hors limite).
  const [[e]] = await conn.query(
    `SELECT COALESCE(SUM(stored_bytes + preview_bytes), 0) AS octets FROM safebox_blob
      WHERE alanyaID = ? AND status = 'ready' AND created_at >= ? AND created_at < ?`,
    [alanyaID, mois.start, mois.end],
  );
  const own = Number(m?.own_bytes) || 0;
  const received = Number(m?.received_bytes) || 0;
  const kept = Number(m?.kept_bytes) || 0;
  return {
    period: mois.period,
    current: mois.period === courant.period,
    factor: Number(settings.egressMonthlyFactor) || 0,
    limitBytes: monthlyEgressLimit(quotaBytes, settings),
    usedBytes: own + received + kept,
    resetsAt: mois.end.toISOString(),
    ownBytes: own,
    receivedBytes: received,
    keptBytes: kept,
    uploadBytes: Number(e.octets),
    readByOthersBytes: Number(m?.read_by_others_bytes) || 0,
    // Sa musique écoutée sans compter ce mois-ci, et la franchise (migration 132).
    musicFreeBytes: Number(m?.music_free_bytes) || 0,
    musicFreeAllowanceBytes: m132 ? musicFreeAllowance(settings) : 0,
    days: jours.map((j) => ({
      day: j.day,
      ownBytes: Number(j.own_bytes),
      receivedBytes: Number(j.received_bytes),
      keptBytes: Number(j.kept_bytes),
    })),
  };
}

/** Pour les tests : oublier ce qu'on sait des migrations. */
function _oublierMigration() {
  for (const s of Object.values(sondes)) {
    s.oui = false;
    s.a = 0;
  }
}

module.exports = {
  _oublierMigration,
  REPRISE_HEURES,
  doualaDay,
  doualaMonth,
  parsePeriod,
  fileEgressLimit,
  senderEgressLimit,
  personalEgressLimit,
  monthlyEgressLimit,
  musicFreeAllowance,
  shareDownloadsLimit,
  alertLevel,
  egressDecision,
  chargeEgress,
  newEgressEffects,
  applyEgressEffects,
  alertMessage,
  octetsLisibles,
  egressSummary,
  usageReport,
};
