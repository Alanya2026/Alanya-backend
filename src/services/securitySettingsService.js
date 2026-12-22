/**
 * Les interrupteurs d'accès : verrouillage d'appareil (migration 084) et
 * e-mail obligatoire à l'inscription (migration 117). Lecture en cache court,
 * écriture qui invalide le cache.
 *
 * Une seule ligne (`security_settings`, id = 1, migration 084). Même patron que
 * `src/services/billing/settings.js` : la connexion lit ce réglage à chaque
 * tentative, une requête par login serait du gaspillage pour une valeur qui ne
 * change qu'une fois par an.
 *
 * ── Le délai de propagation est assumé ──
 *
 * Le cache vit dans le processus : la bascule faite depuis le back-office est
 * immédiate sur l'instance qui l'exécute, et visible des autres au plus tard 30
 * secondes après. C'est déjà ce que fait l'interrupteur du payant. L'écran de
 * réglages le dit à l'administrateur, sans quoi il croirait la bascule perdue.
 *
 * ── Une base incomplète ne verrouille personne ──
 *
 * Si la table manque (migration non jouée) ou si la lecture échoue, on rend 0 :
 * le verrou reste inerte. Le contraire — refuser par défaut — transformerait un
 * oubli de déploiement en mise à la porte de tous les utilisateurs, y compris
 * de ceux qui n'auraient aucun moyen de revenir.
 */

const pool = require('../config/db');

const TTL_MS = 30_000;
let _cache = null;

/**
 * Valeurs des migrations 084 et 117, si la ligne, la table ou une colonne
 * manque : `SELECT *` sur une base sans la 117 rend une ligne sans
 * `signup_email_required`, que ce défaut complète.
 */
const DEFAULTS = Object.freeze({
  id: 1,
  device_binding_enabled: 0,
  signup_email_required: 0,
  app_niveau_min: 0,
  app_maj_url: null,
  updated_at: null,
});

/** Champ de l'API → colonne SQL. La conversion vit ici et dans le contrôleur. */
const COLONNES = Object.freeze({
  deviceBindingEnabled: 'device_binding_enabled',
  signupEmailRequired: 'signup_email_required',
});

/** Réglages qui ne sont pas des interrupteurs (migration 127). */
const COLONNES_VALEURS = Object.freeze({
  appNiveauMin: 'app_niveau_min',
  appMajUrl: 'app_maj_url',
});

/**
 * Réglage global, en cache 30 s par instance.
 * @returns {Promise<{id:number, device_binding_enabled:number, updated_at:Date|null}>}
 */
async function getSecuritySettings() {
  if (_cache && Date.now() - _cache.at < TTL_MS) return _cache.value;

  let row = null;
  try {
    const [rows] = await pool.execute('SELECT * FROM security_settings WHERE id = 1');
    row = rows[0] || null;
  } catch (error) {
    // Le repli est mis en cache lui aussi : sur une base sans la table, sans
    // cela, chaque connexion referait la requête et réécrirait cet
    // avertissement dans les journaux.
    console.warn('[securitySettings] lecture impossible, verrou inactif :', error.message);
    _cache = { at: Date.now(), value: { ...DEFAULTS } };
    return _cache.value;
  }

  const value = row ? { ...DEFAULTS, ...row } : { ...DEFAULTS };
  _cache = { at: Date.now(), value };
  return value;
}

function invalidateSecuritySettings() {
  _cache = null;
}

/**
 * Le verrou est-il armé ? Seule question que se pose la garde de `login`.
 * @returns {Promise<boolean>}
 */
async function isDeviceBindingEnabled() {
  const settings = await getSecuritySettings();
  return Number(settings.device_binding_enabled) === 1;
}

/**
 * Faut-il une adresse e-mail pour créer un compte ? Seule question que se pose
 * `register`, et ce que l'écran d'inscription demande avant de s'afficher.
 * @returns {Promise<boolean>}
 */
async function isSignupEmailRequired() {
  const settings = await getSecuritySettings();
  return Number(settings.signup_email_required) === 1;
}

/**
 * Écrit un ou plusieurs interrupteurs en une seule requête.
 *
 * INSERT ... ON DUPLICATE KEY UPDATE et non UPDATE seul : la ligne est posée
 * par la migration, mais un réglage de sécurité qui échouerait silencieusement
 * parce qu'une ligne manque n'est pas un réglage. Seules les colonnes reçues
 * sont nommées : basculer l'un ne réécrit pas l'autre.
 *
 * L'erreur n'est pas rattrapée ici, contrairement à la lecture : une écriture
 * qui n'a pas eu lieu doit remonter à l'administrateur, pas se taire. C'est
 * aussi ce qui signale une migration 117 non jouée (« Unknown column »).
 *
 * @param {{deviceBindingEnabled?: boolean, signupEmailRequired?: boolean}} patch
 */
async function setSecuritySettings(patch) {
  const colonnes = [];
  const valeurs = [];
  for (const [champ, colonne] of Object.entries(COLONNES)) {
    if (typeof patch[champ] !== 'boolean') continue;
    colonnes.push(colonne);
    valeurs.push(patch[champ] ? 1 : 0);
  }
  // Valeurs déjà validées par le contrôleur : entier ≥ 0, lien ou null.
  for (const [champ, colonne] of Object.entries(COLONNES_VALEURS)) {
    if (patch[champ] === undefined) continue;
    colonnes.push(colonne);
    valeurs.push(patch[champ]);
  }
  if (colonnes.length === 0) throw new Error('Aucun réglage de sécurité à écrire');

  const marques = colonnes.map(() => '?').join(', ');
  const majs = colonnes.map((c) => `${c} = VALUES(${c})`).join(', ');
  await pool.execute(
    `INSERT INTO security_settings (id, ${colonnes.join(', ')}) VALUES (1, ${marques})
     ON DUPLICATE KEY UPDATE ${majs}`,
    valeurs,
  );
  invalidateSecuritySettings();
  return getSecuritySettings();
}

/**
 * Arme ou désarme le verrou d'appareil.
 * @param {boolean} enabled
 */
async function setDeviceBindingEnabled(enabled) {
  return setSecuritySettings({ deviceBindingEnabled: !!enabled });
}

module.exports = {
  getSecuritySettings,
  invalidateSecuritySettings,
  isDeviceBindingEnabled,
  isSignupEmailRequired,
  setDeviceBindingEnabled,
  setSecuritySettings,
};
