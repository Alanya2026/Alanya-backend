/**
 * Code PIN du coffre-fort (21/12/2026, migration 124).
 *
 * Facultatif, 6 chiffres, activé par l'inscrit. Le coffre n'est pas chiffré
 * de bout en bout (les clés sont chez le serveur) : le PIN ne protège aucune
 * clé, c'est un verrou d'accès que le SERVEUR fait respecter. Un appareil
 * déverrouillé reçoit un jeton signé (en-tête `X-Safebox-Unlock`) lié au
 * compte, à l'appareil et à la version du PIN, valable 5 minutes et
 * renouvelé tant que le coffre sert. Changer le PIN (ou le retirer) annule
 * tous les déverrouillages en cours.
 *
 * Essais ratés : 5, puis 15 min d'attente, puis 30, 60, 120, 240 ; au 10e,
 * seul le code reçu par e-mail débloque. PIN oublié : un code à 6 chiffres par
 * e-mail, 10 minutes, 5 essais, 3 envois par heure, gardé haché.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pool = require('../../config/db');
const { SafeboxError } = require('./errors');

const UNLOCK_MS = 5 * 60_000;
/** Renouvelé dès qu'il reste moins de 4 minutes : un appel par minute suffit à le garder. */
const RENOUVELER_SOUS_MS = 4 * 60_000;
const ESSAIS_AVANT_ATTENTE = 5;
const ESSAIS_AVANT_EMAIL = 10;
const CODE_MS = 10 * 60_000;
const CODE_ESSAIS = 5;
const CODE_ENVOIS_PAR_HEURE = 3;
const BCRYPT_ROUNDS = 10;
/** Demande d'aide (migration 125) : retrait possible après 24 h, valable 7 jours. */
const AIDE_DELAI_MS = 24 * 3600_000;
const AIDE_DUREE_MS = 7 * 24 * 3600_000;
const AIDE_MESSAGE_MAX = 500;

// ── Règles pures ─────────────────────────────────────────────────────────────

/** Six chiffres, ni plus ni moins. */
function isValidPin(pin) {
  return typeof pin === 'string' && /^\d{6}$/.test(pin);
}

/**
 * Après le `failed`-ième essai raté d'affilée : rien, une attente, ou le code
 * e-mail seulement. 5 → 15 min, 6 → 30, 7 → 60, 8 → 120, 9 → 240, 10 → e-mail.
 */
function lockAfterFailure(failed, now = new Date()) {
  if (failed >= ESSAIS_AVANT_EMAIL) return { emailOnly: true, lockedUntil: null };
  if (failed < ESSAIS_AVANT_ATTENTE) return { emailOnly: false, lockedUntil: null };
  const minutes = 15 * 2 ** (failed - ESSAIS_AVANT_ATTENTE);
  // À la seconde (DATETIME n'a pas de millisecondes), arrondie vers le haut.
  return { emailOnly: false, lockedUntil: new Date(Math.ceil((now.getTime() + minutes * 60_000) / 1000) * 1000) };
}

/** Essais avant la prochaine attente (0 dès qu'on est dans les attentes). */
function attemptsLeft(failed) {
  return Math.max(0, ESSAIS_AVANT_ATTENTE - failed);
}

/** « cl••••••@exemple.cm » : de quoi reconnaître son adresse, pas la lire. */
function maskEmail(email) {
  const e = String(email || '').trim();
  const at = e.lastIndexOf('@');
  if (at < 1) return null;
  const local = e.slice(0, at);
  const garde = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${garde}${'•'.repeat(Math.max(3, local.length - garde.length))}${e.slice(at)}`;
}

const b64 = (buf) => Buffer.from(buf).toString('base64url');

/** La clé des jetons et des codes, tirée de SAFEBOX_KEY (ou JWT_SECRET). */
function secretFrom(env) {
  const base = env.SAFEBOX_KEY || env.JWT_SECRET || '';
  if (!base) throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Coffre-fort indisponible');
  return crypto.createHmac('sha256', base).update('alanya-safebox-pin-v1').digest();
}

/** Jeton de déverrouillage : charge utile + signature HMAC. */
function signUnlock({ alanyaID, appareilId, pinVersion, expiresAt }, secret) {
  const charge = b64(JSON.stringify({
    a: Number(alanyaID), d: Number(appareilId) || 0, v: Number(pinVersion), e: expiresAt.getTime(),
  }));
  const sig = b64(crypto.createHmac('sha256', secret).update(charge).digest());
  return `${charge}.${sig}`;
}

/** La charge utile d'un jeton bien signé, ou null. N'en vérifie pas le contenu. */
function readUnlock(token, secret) {
  if (typeof token !== 'string' || token.length > 400) return null;
  const [charge, sig] = token.split('.');
  if (!charge || !sig) return null;
  const attendue = crypto.createHmac('sha256', secret).update(charge).digest();
  const recue = Buffer.from(sig, 'base64url');
  if (recue.length !== attendue.length || !crypto.timingSafeEqual(recue, attendue)) return null;
  try {
    const p = JSON.parse(Buffer.from(charge, 'base64url').toString('utf8'));
    return typeof p === 'object' && p ? p : null;
  } catch {
    return null;
  }
}

/** Le jeton vaut-il pour ce compte, cet appareil, cette version, maintenant ? */
function unlockMatches(p, { alanyaID, appareilId, pinVersion, now = new Date() }) {
  return Boolean(p)
    && p.a === Number(alanyaID)
    && p.d === (Number(appareilId) || 0)
    && p.v === Number(pinVersion)
    && Number(p.e) > now.getTime();
}

function hashCode(secret, alanyaID, code) {
  return crypto.createHmac('sha256', secret).update(`${alanyaID}:${code}`).digest('hex');
}

const egaux = (a, b) => {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

// ── Le service ───────────────────────────────────────────────────────────────

const absente = (e) => e && e.code === 'ER_NO_SUCH_TABLE';

async function envoyerParDefaut({ to, subject, text, html }) {
  const { sendMail } = require('../mailService');
  await sendMail({ to, subject, text, html });
}

/** Une notification à tous les appareils de l'inscrit (texte composé ici). */
async function notifierParDefaut(alanyaID, { type, title, body }) {
  const { sendToUser } = require('../notificationService');
  const { buildBillingPayload } = require('../../notifications/notificationContract');
  await sendToUser(alanyaID, buildBillingPayload({ type, title, body, deeplink: 'alanya://safebox' }));
}

function createPinService({
  db = pool,
  env = process.env,
  sendMail = envoyerParDefaut,
  notify = process.env.NODE_ENV === 'test' ? null : notifierParDefaut,
  supportEmail = env.SUPPORT_EMAIL || null,
  now = () => new Date(),
} = {}) {
  async function tx(fn) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const r = await fn(conn);
      await conn.commit();
      return r;
    } catch (e) {
      try { await conn.rollback(); } catch { /* déjà perdue */ }
      throw e;
    } finally {
      conn.release();
    }
  }

  const sansMigration = () => new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Code PIN indisponible (migration 124)');

  async function ligne(conn, alanyaID, { lock = false } = {}) {
    try {
      const [[r]] = await conn.query(`SELECT * FROM safebox_pin WHERE alanyaID = ?${lock ? ' FOR UPDATE' : ''}`, [alanyaID]);
      return r || null;
    } catch (e) {
      if (absente(e)) throw sansMigration();
      throw e;
    }
  }

  function jeton(user, pinVersion) {
    const expiresAt = new Date(now().getTime() + UNLOCK_MS);
    return {
      unlockToken: signUnlock({ alanyaID: user.alanyaID, appareilId: user.appareilId, pinVersion, expiresAt }, secretFrom(env)),
      expiresAt: expiresAt.toISOString(),
    };
  }

  const etatDe = (r, user) => ({
    enabled: Boolean(r),
    email: maskEmail(user.email),
    hasEmail: Boolean(maskEmail(user.email)),
    lockedUntil: r?.locked_until && new Date(r.locked_until) > now() ? new Date(r.locked_until).toISOString() : null,
    emailOnly: Boolean(r?.email_only),
    attemptsLeft: r ? attemptsLeft(Number(r.failed_count)) : null,
  });

  /** Refuse si une attente court ou si seul l'e-mail débloque. */
  function bloque(r) {
    if (r.email_only) {
      return new SafeboxError('SAFEBOX_PIN_BLOCKED', 423,
        'Trop d\'essais : utilisez « Code PIN oublié » pour recevoir un code par e-mail',
        { emailOnly: true, lockedUntil: null });
    }
    if (r.locked_until && new Date(r.locked_until) > now()) {
      return new SafeboxError('SAFEBOX_PIN_BLOCKED', 423, 'Trop d\'essais, patientez avant de réessayer',
        { emailOnly: false, lockedUntil: new Date(r.locked_until).toISOString() });
    }
    return null;
  }

  /**
   * Vérifie `pin` contre la ligne verrouillée : un succès remet les essais à
   * zéro, un échec en ajoute un (et peut-être une attente) puis lève.
   */
  async function verifier(conn, r, pin) {
    const b = bloque(r);
    if (b) throw b;
    if (!isValidPin(pin)) throw new SafeboxError('SAFEBOX_PIN_INVALID', 400, 'Le code PIN fait 6 chiffres');
    if (await bcrypt.compare(pin, r.pin_hash)) {
      if (Number(r.failed_count) || r.locked_until) {
        await conn.query('UPDATE safebox_pin SET failed_count = 0, locked_until = NULL WHERE alanyaID = ?', [r.alanyaID]);
      }
      return;
    }
    const rate = Number(r.failed_count) + 1;
    const suite = lockAfterFailure(rate, now());
    await conn.query(
      'UPDATE safebox_pin SET failed_count = ?, locked_until = ?, email_only = ? WHERE alanyaID = ?',
      [rate, suite.lockedUntil, suite.emailOnly ? 1 : 0, r.alanyaID],
    );
    // L'échec doit rester écrit : la transaction est validée avant de lever.
    const err = new SafeboxError('SAFEBOX_PIN_WRONG', 403, 'Code PIN incorrect', {
      attemptsLeft: attemptsLeft(rate),
      lockedUntil: suite.lockedUntil ? suite.lockedUntil.toISOString() : null,
      emailOnly: suite.emailOnly,
    });
    err.commit = true;
    throw err;
  }

  /** Une transaction dont une erreur marquée `commit` est validée quand même. */
  async function txValidee(fn) {
    let differee = null;
    const r = await tx(async (conn) => {
      try {
        return await fn(conn);
      } catch (e) {
        if (!e.commit) throw e;
        differee = e;
        return null;
      }
    });
    if (differee) throw differee;
    return r;
  }

  const introuvable = () => new SafeboxError('SAFEBOX_PIN_NOT_SET', 404, 'Aucun code PIN sur ce coffre');

  /** Ne lève jamais : un message qui ne part pas ne défait pas l'action. */
  async function prevenir(alanyaID, message) {
    if (!notify) return;
    try {
      await notify(alanyaID, message);
    } catch (e) {
      console.error(`[Coffre] notification ${message.type} → ${alanyaID} :`, e.message);
    }
  }

  /** La demande d'aide ouverte (non annulée, non traitée, non périmée), ou null. */
  async function aideOuverte(conn, alanyaID, { lock = false } = {}) {
    try {
      const [[r]] = await conn.query(
        `SELECT * FROM safebox_pin_help
          WHERE alanyaID = ? AND status = 'pending' AND expires_at > ?
          ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
        [alanyaID, now()],
      );
      return r || null;
    } catch (e) {
      if (absente(e)) return null;
      throw e;
    }
  }

  /** L'inscrit s'en est sorti seul (code e-mail, PIN retiré) : la demande d'aide n'a plus d'objet. */
  async function fermerAide(conn, alanyaID) {
    try {
      await conn.query(
        "UPDATE safebox_pin_help SET status = 'cancelled', cancelled_at = ? WHERE alanyaID = ? AND status = 'pending'",
        [now(), alanyaID],
      );
    } catch (e) {
      if (!absente(e)) throw e;
    }
  }

  const aideShape = (r) => (r ? {
    id: Number(r.id),
    createdAt: new Date(r.created_at).toISOString(),
    availableAt: new Date(r.available_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
  } : null);

  return {
    /** `GET /api/safebox/pin` ; `help` : la demande d'aide en cours, s'il y en a une. */
    async status(user) {
      const r = await ligne(db, user.alanyaID);
      return { ...etatDe(r, user), help: r ? aideShape(await aideOuverte(db, user.alanyaID)) : null };
    },

    /**
     * `POST /api/safebox/pin/help` — « Je n'ai plus accès à mon e-mail » : une
     * demande d'aide à l'administrateur. Retrait possible dans 24 h ; tous les
     * appareils de l'inscrit sont prévenus et peuvent l'annuler. Une demande
     * déjà ouverte est rendue telle quelle.
     */
    async requestHelp(user, { message } = {}) {
      const texte = typeof message === 'string' ? message.trim().slice(0, AIDE_MESSAGE_MAX) : '';
      const r = await ligne(db, user.alanyaID);
      if (!r) throw introuvable();
      const existante = await aideOuverte(db, user.alanyaID);
      if (existante) return aideShape(existante);
      const t = now();
      let id;
      try {
        const [res] = await db.query(
          'INSERT INTO safebox_pin_help (alanyaID, message, created_at, available_at, expires_at) VALUES (?, ?, ?, ?, ?)',
          [user.alanyaID, texte || null, t, new Date(t.getTime() + AIDE_DELAI_MS), new Date(t.getTime() + AIDE_DUREE_MS)],
        );
        id = res.insertId;
      } catch (e) {
        if (absente(e)) throw new SafeboxError('SAFEBOX_UNAVAILABLE', 503, 'Demande d\'aide indisponible (migration 125)');
        throw e;
      }
      const [[cree]] = await db.query('SELECT * FROM safebox_pin_help WHERE id = ?', [id]);
      await prevenir(user.alanyaID, {
        type: 'safebox_pin_help',
        title: 'Demande de retrait de votre code PIN',
        body: 'Une demande d\'aide pour retirer le code PIN de votre coffre a été faite. Si ce n\'est pas vous, ouvrez le coffre et annulez-la.',
      });
      if (supportEmail) {
        try {
          await sendMail(courrierSupport({ to: supportEmail, alanyaID: user.alanyaID, message: texte, disponible: new Date(cree.available_at) }));
        } catch (e) {
          console.error('[Coffre] e-mail au support (demande d\'aide) :', e.message);
        }
      }
      return aideShape(cree);
    },

    /** `DELETE /api/safebox/pin/help` — « Ce n'est pas moi » : annuler la demande. */
    async cancelHelp(user) {
      try {
        const [r] = await db.query(
          "UPDATE safebox_pin_help SET status = 'cancelled', cancelled_at = ? WHERE alanyaID = ? AND status = 'pending'",
          [now(), user.alanyaID],
        );
        return { cancelled: r.affectedRows > 0 };
      } catch (e) {
        if (absente(e)) return { cancelled: false };
        throw e;
      }
    },

    /** `POST /api/safebox/pin` — l'activer ; l'appareil reste déverrouillé. */
    async enable(user, { pin } = {}) {
      if (!maskEmail(user.email)) {
        throw new SafeboxError('SAFEBOX_PIN_EMAIL_REQUIRED', 409,
          'Ajoutez une adresse e-mail à votre compte pour pouvoir récupérer votre code PIN');
      }
      if (!isValidPin(pin)) throw new SafeboxError('SAFEBOX_PIN_INVALID', 400, 'Le code PIN fait 6 chiffres');
      const hash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
      try {
        await db.query('INSERT INTO safebox_pin (alanyaID, pin_hash) VALUES (?, ?)', [user.alanyaID, hash]);
      } catch (e) {
        if (absente(e)) throw sansMigration();
        if (e.code === 'ER_DUP_ENTRY') throw new SafeboxError('SAFEBOX_PIN_EXISTS', 409, 'Un code PIN protège déjà ce coffre');
        throw e;
      }
      return { ...etatDe({ failed_count: 0 }, user), ...jeton(user, 1) };
    },

    /** `POST /api/safebox/pin/unlock`. */
    async unlock(user, { pin } = {}) {
      return txValidee(async (conn) => {
        const r = await ligne(conn, user.alanyaID, { lock: true });
        if (!r) throw introuvable();
        await verifier(conn, r, pin);
        return jeton(user, r.pin_version);
      });
    },

    /** `POST /api/safebox/pin/renew` — le verrou a déjà vérifié le jeton. */
    async renew(user) {
      const r = await ligne(db, user.alanyaID);
      if (!r) return { unlockToken: null, expiresAt: null };
      return jeton(user, r.pin_version);
    },

    /** `PUT /api/safebox/pin` — changer ; les autres appareils se reverrouillent. */
    async change(user, { oldPin, newPin } = {}) {
      if (!isValidPin(newPin)) throw new SafeboxError('SAFEBOX_PIN_INVALID', 400, 'Le code PIN fait 6 chiffres');
      const hash = await bcrypt.hash(newPin, BCRYPT_ROUNDS);
      return txValidee(async (conn) => {
        const r = await ligne(conn, user.alanyaID, { lock: true });
        if (!r) throw introuvable();
        await verifier(conn, r, oldPin);
        await conn.query('UPDATE safebox_pin SET pin_hash = ?, pin_version = pin_version + 1 WHERE alanyaID = ?',
          [hash, user.alanyaID]);
        return jeton(user, Number(r.pin_version) + 1);
      });
    },

    /** `DELETE /api/safebox/pin` — le retirer, avec le PIN. */
    async disable(user, { pin } = {}) {
      return txValidee(async (conn) => {
        const r = await ligne(conn, user.alanyaID, { lock: true });
        if (!r) throw introuvable();
        await verifier(conn, r, pin);
        await conn.query('DELETE FROM safebox_pin WHERE alanyaID = ?', [user.alanyaID]);
        await fermerAide(conn, user.alanyaID);
        return { enabled: false };
      });
    },

    /** `POST /api/safebox/pin/forgot` — un code par e-mail. */
    async forgot(user) {
      const email = String(user.email || '').trim();
      if (!maskEmail(email)) {
        throw new SafeboxError('SAFEBOX_PIN_EMAIL_REQUIRED', 409, 'Aucune adresse e-mail sur ce compte : contactez l\'administrateur');
      }
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      const t = now();
      const expire = new Date(t.getTime() + CODE_MS);
      await tx(async (conn) => {
        const r = await ligne(conn, user.alanyaID, { lock: true });
        if (!r) throw introuvable();
        const debut = r.reset_window_start ? new Date(r.reset_window_start) : null;
        const dansLHeure = debut && t.getTime() - debut.getTime() < 3600_000;
        const envois = dansLHeure ? Number(r.reset_sent_count) : 0;
        if (envois >= CODE_ENVOIS_PAR_HEURE) {
          throw new SafeboxError('SAFEBOX_PIN_CODE_LIMIT', 429, 'Trop de codes demandés, réessayez plus tard',
            { retryAt: new Date(debut.getTime() + 3600_000).toISOString() });
        }
        await conn.query(
          `UPDATE safebox_pin SET reset_code_hash = ?, reset_code_expires_at = ?, reset_attempts = 0,
                  reset_sent_count = ?, reset_window_start = ? WHERE alanyaID = ?`,
          [hashCode(secretFrom(env), user.alanyaID, code), expire, envois + 1, dansLHeure ? debut : t, user.alanyaID],
        );
      });
      await sendMail(courrierCode({ to: email, code }));
      return { email: maskEmail(email), expiresAt: expire.toISOString() };
    },

    /** `POST /api/safebox/pin/reset` — le code reçu, puis un nouveau PIN. */
    async reset(user, { code, newPin } = {}) {
      if (!isValidPin(newPin)) throw new SafeboxError('SAFEBOX_PIN_INVALID', 400, 'Le code PIN fait 6 chiffres');
      const hash = await bcrypt.hash(newPin, BCRYPT_ROUNDS);
      const r = await txValidee(async (conn) => {
        const l = await ligne(conn, user.alanyaID, { lock: true });
        if (!l) throw introuvable();
        if (!l.reset_code_hash || !l.reset_code_expires_at || new Date(l.reset_code_expires_at) <= now()
            || Number(l.reset_attempts) >= CODE_ESSAIS) {
          throw new SafeboxError('SAFEBOX_PIN_CODE_EXPIRED', 410, 'Ce code n\'est plus valable, demandez-en un nouveau');
        }
        if (!/^\d{6}$/.test(String(code ?? '')) || !egaux(hashCode(secretFrom(env), user.alanyaID, String(code)), l.reset_code_hash)) {
          const essais = Number(l.reset_attempts) + 1;
          await conn.query('UPDATE safebox_pin SET reset_attempts = ? WHERE alanyaID = ?', [essais, user.alanyaID]);
          const err = new SafeboxError('SAFEBOX_PIN_CODE_WRONG', 400, 'Code incorrect',
            { attemptsLeft: Math.max(0, CODE_ESSAIS - essais) });
          err.commit = true;
          throw err;
        }
        await conn.query(
          `UPDATE safebox_pin SET pin_hash = ?, pin_version = pin_version + 1, failed_count = 0, locked_until = NULL,
                  email_only = 0, reset_code_hash = NULL, reset_code_expires_at = NULL, reset_attempts = 0
            WHERE alanyaID = ?`,
          [hash, user.alanyaID],
        );
        await fermerAide(conn, user.alanyaID);
        return jeton(user, Number(l.pin_version) + 1);
      });
      try {
        await sendMail(courrierChange({ to: String(user.email).trim() }));
      } catch (e) {
        console.error('[Coffre] e-mail de confirmation du PIN :', e.message);
      }
      return r;
    },

    /**
     * Le verrou d'une route : `open` sans PIN, `unlocked` avec un jeton
     * valable (et `renewed` s'il faut le prolonger), sinon `locked`.
     */
    async check(user, token) {
      let r;
      try {
        [[r]] = await db.query('SELECT pin_version FROM safebox_pin WHERE alanyaID = ?', [user.alanyaID]);
      } catch (e) {
        if (absente(e)) return { state: 'open' };
        throw e;
      }
      if (!r) return { state: 'open' };
      const secret = secretFrom(env);
      const p = readUnlock(token, secret);
      const t = now();
      if (!unlockMatches(p, { alanyaID: user.alanyaID, appareilId: user.appareilId, pinVersion: r.pin_version, now: t })) {
        return { state: 'locked' };
      }
      if (Number(p.e) - t.getTime() < RENOUVELER_SOUS_MS) return { state: 'unlocked', renewed: jeton(user, r.pin_version) };
      return { state: 'unlocked' };
    },

    /**
     * Super-admin : retirer le PIN d'un inscrit, SEULEMENT s'il l'a demandé
     * depuis son application (demande ouverte, vieille d'au moins 24 h).
     */
    async adminDisable(alanyaID, { adminId = null } = {}) {
      const r = await tx(async (conn) => {
        const aide = await aideOuverte(conn, alanyaID, { lock: true });
        if (!aide) {
          throw new SafeboxError('SAFEBOX_PIN_HELP_REQUIRED', 409,
            'L\'inscrit n\'a pas demandé d\'aide depuis son application');
        }
        if (new Date(aide.available_at) > now()) {
          throw new SafeboxError('SAFEBOX_PIN_HELP_TOO_EARLY', 409, 'Le retrait n\'est possible que 24 heures après la demande',
            { availableAt: new Date(aide.available_at).toISOString() });
        }
        const [n] = await conn.query('DELETE FROM safebox_pin WHERE alanyaID = ?', [alanyaID]);
        await conn.query("UPDATE safebox_pin_help SET status = 'done', handled_by = ?, handled_at = ? WHERE id = ?",
          [adminId, now(), aide.id]);
        return n.affectedRows > 0;
      });
      if (!r) return { disabled: false };
      await prevenir(alanyaID, {
        type: 'safebox_pin_removed',
        title: 'Code PIN du coffre retiré',
        body: 'À votre demande, l\'administrateur a retiré le code PIN de votre coffre. Vous pouvez en choisir un nouveau dans les réglages du coffre.',
      });
      const [[u]] = await db.query('SELECT email FROM users WHERE alanyaID = ?', [alanyaID]);
      if (maskEmail(u?.email)) {
        try {
          await sendMail(courrierRetrait({ to: String(u.email).trim() }));
        } catch (e) {
          console.error('[Coffre] e-mail du retrait du PIN :', e.message);
        }
      }
      return { disabled: true };
    },

    /**
     * Pour la fiche admin : RIEN sans demande d'aide ouverte (décision du
     * 21/12/2026) ; avec une demande, elle et l'état du code.
     */
    async adminStatus(alanyaID) {
      const aide = await aideOuverte(db, alanyaID);
      if (!aide) return null;
      const [[r]] = await db.query('SELECT failed_count, locked_until, email_only FROM safebox_pin WHERE alanyaID = ?', [alanyaID]);
      return {
        enabled: Boolean(r),
        failedCount: r ? Number(r.failed_count) : 0,
        lockedUntil: r?.locked_until && new Date(r.locked_until) > now() ? new Date(r.locked_until).toISOString() : null,
        emailOnly: Boolean(r?.email_only),
        help: { ...aideShape(aide), message: aide.message || null },
      };
    },

    /** Les demandes d'aide ouvertes, pour la page Coffre-fort de l'admin. */
    async adminHelpRequests() {
      try {
        const [rows] = await db.query(
          `SELECT h.*, u.nom, u.alanyaPhone FROM safebox_pin_help h JOIN users u ON u.alanyaID = h.alanyaID
            WHERE h.status = 'pending' AND h.expires_at > ?
            ORDER BY h.created_at`,
          [now()],
        );
        return rows.map((h) => ({
          ...aideShape(h),
          alanyaID: Number(h.alanyaID),
          name: h.nom ?? null,
          phone: h.alanyaPhone ?? null,
          message: h.message || null,
        }));
      } catch (e) {
        if (absente(e)) return null;
        throw e;
      }
    },
  };
}

// ── Les courriers ────────────────────────────────────────────────────────────

function enveloppe({ to, subject, heading, intro, bodyHtml, text }) {
  const { renderHtmlEmail, escapeHtml } = require('../mailService');
  return {
    to,
    subject,
    text,
    html: renderHtmlEmail({
      title: subject, preheader: intro, eyebrow: process.env.APP_NAME || 'AlanyaBox', heading,
      intro: escapeHtml(intro), bodyHtml,
    }),
  };
}

function courrierCode({ to, code }) {
  const { escapeHtml } = require('../mailService');
  const intro = 'Voici le code pour choisir un nouveau code PIN pour votre coffre-fort.';
  return enveloppe({
    to,
    subject: 'Votre code pour le coffre-fort AlanyaBox',
    heading: 'Code PIN oublié',
    intro,
    bodyHtml: `
      <p style="text-align:center;margin:8px 0 22px 0;"><span class="code">${escapeHtml(code)}</span></p>
      <p style="margin-top:0;">Ce code expire dans 10 minutes.</p>
      <p>Si vous n'avez rien demandé, ignorez ce courriel : votre code PIN ne change pas.</p>
      <p>Ne partagez jamais ce code avec qui que ce soit.</p>`,
    text: `Bonjour,\n\n${intro}\n\nVotre code : ${code}\nCe code est valable pendant 10 minutes.\n\n`
      + 'Si vous n\'avez rien demandé, ignorez ce message : votre code PIN ne change pas.\n'
      + 'Ne partagez jamais ce code avec qui que ce soit.',
  });
}

function courrierChange({ to }) {
  const intro = 'Le code PIN de votre coffre-fort vient d\'être changé avec un code reçu par e-mail.';
  return enveloppe({
    to,
    subject: 'Le code PIN de votre coffre-fort a changé',
    heading: 'Nouveau code PIN',
    intro,
    bodyHtml: '<p>Si ce n\'est pas vous, changez le mot de passe de votre adresse e-mail et contactez le support.</p>',
    text: `Bonjour,\n\n${intro}\n\nSi ce n'est pas vous, changez le mot de passe de votre adresse e-mail et contactez le support.`,
  });
}

function courrierSupport({ to, alanyaID, message, disponible }) {
  const { escapeHtml } = require('../mailService');
  const quand = disponible.toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Douala' });
  const intro = `L'inscrit n° ${alanyaID} demande de l'aide : il a oublié le code PIN de son coffre et n'a plus accès à son e-mail.`;
  return enveloppe({
    to,
    subject: `Coffre-fort : demande d'aide de l'inscrit n° ${alanyaID}`,
    heading: 'Demande d\'aide (code PIN)',
    intro,
    bodyHtml: `
      ${message ? `<p>Son message : « ${escapeHtml(message)} »</p>` : ''}
      <p>Le retrait sera possible à partir du ${escapeHtml(quand)} (heure de Douala), depuis sa fiche dans l'administration.</p>
      <p><strong>Vérifiez son identité avant de retirer le code</strong> : appelez le numéro du compte et posez des questions que seul le titulaire connaît.</p>`,
    text: `${intro}\n\n${message ? `Son message : « ${message} »\n\n` : ''}`
      + `Le retrait sera possible à partir du ${quand} (heure de Douala), depuis sa fiche dans l'administration.\n\n`
      + 'Vérifiez son identité avant de retirer le code : appelez le numéro du compte et posez des questions que seul le titulaire connaît.',
  });
}

function courrierRetrait({ to }) {
  const intro = 'À votre demande, l\'administrateur a retiré le code PIN de votre coffre-fort.';
  return enveloppe({
    to,
    subject: 'Le code PIN de votre coffre-fort a été retiré',
    heading: 'Code PIN retiré',
    intro,
    bodyHtml: '<p>Votre coffre s\'ouvre de nouveau sans code. Vous pouvez en choisir un nouveau dans les réglages du coffre. Si vous n\'avez rien demandé, contactez le support.</p>',
    text: `Bonjour,\n\n${intro}\n\nVotre coffre s'ouvre de nouveau sans code. Vous pouvez en choisir un nouveau dans les réglages du coffre. Si vous n'avez rien demandé, contactez le support.`,
  });
}

let _service = null;
function pinService() {
  if (!_service) _service = createPinService();
  return _service;
}

module.exports = {
  UNLOCK_MS,
  isValidPin,
  lockAfterFailure,
  attemptsLeft,
  maskEmail,
  signUnlock,
  readUnlock,
  unlockMatches,
  createPinService,
  pinService,
};
