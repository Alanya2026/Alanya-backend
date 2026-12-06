/**
 * E-mail obligatoire à l'inscription (migration 117) : la garde de `register`,
 * la lecture publique `GET /api/auth/register-config`, et l'interrupteur côté
 * administration.
 *
 * Faux pool et faux services injectés dans `require.cache` avant le chargement
 * des contrôleurs (modèle de `authDeviceBinding.test.js`). Aucune base : la
 * migration 117 s'applique à la main, ce test doit passer avant comme après.
 *
 * Ce qu'il prouve :
 *
 *  1. Interrupteur éteint — un compte sans e-mail passe la garde, comme avant.
 *  2. Interrupteur allumé — sans e-mail (ou e-mail blanc) : 400 EMAIL_REQUIRED,
 *     et aucune requête sur `users`.
 *  3. Interrupteur allumé — avec e-mail : la garde laisse passer, les contrôles
 *     habituels suivent (ici : adresse déjà prise → 409).
 *  4. `register-config` dit ce que la garde appliquera.
 *  5. Back-office : booléens stricts, champ par champ ; un PUT sur l'e-mail ne
 *     touche pas au verrou ; la réponse porte les deux interrupteurs.
 */
process.env.JWT_SECRET = 'secret-de-test-authEmailObligatoire';

const assert = require('assert');

/* ── Faux pool : répond selon la requête ───────────────────────────────── */
const dbPath = require.resolve('../config/db');
let requetes = [];
let emailDejaPris = false;

const fakePool = {
  execute: async (sql, params) => {
    const texte = sql.replace(/\s+/g, ' ').trim();
    requetes.push({ sql: texte, params });
    if (/^SELECT alanyaID FROM users WHERE email = \?/.test(texte)) {
      return [emailDejaPris ? [{ alanyaID: 3 }] : [], []];
    }
    // Pays inconnu : arrête `register` juste après la garde, avant tout INSERT.
    if (/FROM pays/.test(texte)) return [[], []];
    return [[], []];
  },
};
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true, exports: fakePool, paths: [], children: [],
};

/* ── Les interrupteurs, pilotés par le test ────────────────────────────── */
const reglagesPath = require.resolve('../services/securitySettingsService');
let emailExige = false;
let ligne = { id: 1, device_binding_enabled: 1, updated_at: new Date('2026-12-06T08:00:00Z') };
let ecritures = [];
require.cache[reglagesPath] = {
  id: reglagesPath, filename: reglagesPath, loaded: true, paths: [], children: [],
  exports: {
    isDeviceBindingEnabled: async () => false,
    isSignupEmailRequired: async () => emailExige,
    getSecuritySettings: async () => ({ ...ligne }),
    invalidateSecuritySettings: () => {},
    setDeviceBindingEnabled: async () => {},
    setSecuritySettings: async (patch) => {
      ecritures.push(patch);
      if (patch.deviceBindingEnabled !== undefined) ligne.device_binding_enabled = patch.deviceBindingEnabled ? 1 : 0;
      if (patch.signupEmailRequired !== undefined) ligne.signup_email_required = patch.signupEmailRequired ? 1 : 0;
      return { ...ligne };
    },
  },
};

/* ── Hors sujet ici : numéros, courriel ────────────────────────────────── */
const numerosPath = require.resolve('../services/alanyaPhoneService');
require.cache[numerosPath] = {
  id: numerosPath, filename: numerosPath, loaded: true, paths: [], children: [],
  exports: { generateUniquePhone: async () => '12345678' },
};
const mailPath = require.resolve('../services/mailService');
require.cache[mailPath] = {
  id: mailPath, filename: mailPath, loaded: true, paths: [], children: [],
  exports: { sendMail: async () => {}, renderHtmlEmail: () => '', escapeHtml: (s) => s, defaultFrom: () => undefined },
};

const { register, getRegisterConfig } = require('./authCustomController');
const admin = require('./admin/securitySettings');

function fausseReponse() {
  return {
    code: 200,
    corps: null,
    status(c) { this.code = c; return this; },
    json(o) { this.corps = o; return this; },
  };
}

const requete = (body) => ({
  body,
  headers: { 'user-agent': 'Dart/3.0 (dart:io)' },
  ip: '10.0.0.1',
  app: { get: () => null },
});

const appeler = async (handler, body) => {
  requetes = [];
  ecritures = [];
  const res = fausseReponse();
  await handler(requete(body), res);
  return res;
};

const INSCRIPTION = {
  password: 'mot-de-passe-1',
  nom: 'Awa Ndiaye',
  pseudo: 'awa',
  idPays: 999,
  device_ID: 'appareil-1',
  hardware_id: 'materiel-1',
};

const toucheUsers = () => requetes.some((r) => /\busers\b/.test(r.sql));

async function main() {
  /* 1. Interrupteur éteint : sans e-mail, on passe la garde ─────────────── */
  emailExige = false;
  let res = await appeler(register, { ...INSCRIPTION });
  assert.strictEqual(res.corps.code, 'INVALID_COUNTRY', 'sans e-mail, interrupteur éteint : la garde laisse passer');

  /* 2. Interrupteur allumé : sans e-mail, refus avant toute requête users ── */
  emailExige = true;
  res = await appeler(register, { ...INSCRIPTION });
  assert.strictEqual(res.code, 400);
  assert.deepStrictEqual(res.corps, { error: 'Adresse e-mail requise', code: 'EMAIL_REQUIRED' });
  assert.ok(!toucheUsers(), 'aucune requête sur users');

  res = await appeler(register, { ...INSCRIPTION, email: '   ' });
  assert.strictEqual(res.corps.code, 'EMAIL_REQUIRED', 'un e-mail blanc ne compte pas');

  // Les contrôles gratuits restent devant : un mot de passe manquant reste
  // signalé comme tel, interrupteur allumé ou non.
  res = await appeler(register, { ...INSCRIPTION, password: undefined });
  assert.strictEqual(res.corps.code, 'PASSWORD_REQUIRED');

  /* 3. Interrupteur allumé : avec e-mail, les contrôles habituels suivent ── */
  emailDejaPris = true;
  res = await appeler(register, { ...INSCRIPTION, email: 'Awa@Example.com' });
  assert.strictEqual(res.code, 409);
  assert.strictEqual(res.corps.code, 'EMAIL_TAKEN');
  emailDejaPris = false;

  res = await appeler(register, { ...INSCRIPTION, email: 'pas-une-adresse' });
  assert.strictEqual(res.corps.code, 'INVALID_EMAIL');

  res = await appeler(register, { ...INSCRIPTION, email: 'awa@example.com' });
  assert.strictEqual(res.corps.code, 'INVALID_COUNTRY', 'adresse valide et libre : la garde laisse passer');

  /* 4. register-config dit ce que la garde appliquera ────────────────────── */
  emailExige = true;
  res = await appeler(getRegisterConfig, undefined);
  assert.deepStrictEqual(res.corps, { emailRequired: true });
  emailExige = false;
  res = await appeler(getRegisterConfig, undefined);
  assert.deepStrictEqual(res.corps, { emailRequired: false });

  /* 5. Back-office ───────────────────────────────────────────────────────── */
  // Base sans la colonne 117 : la réponse dit « facultatif », pas `undefined`.
  res = await appeler(admin.getSecuritySettings, undefined);
  assert.strictEqual(res.corps.deviceBindingEnabled, true);
  assert.strictEqual(res.corps.signupEmailRequired, false);

  res = await appeler(admin.updateSecuritySettings, {});
  assert.strictEqual(res.code, 400);
  assert.strictEqual(res.corps.code, 'INVALID_SECURITY_SETTING');
  assert.strictEqual(ecritures.length, 0);

  res = await appeler(admin.updateSecuritySettings, { signupEmailRequired: 'true' });
  assert.strictEqual(res.code, 400, 'une chaîne « true » n\'est pas un booléen');
  assert.strictEqual(ecritures.length, 0);

  res = await appeler(admin.updateSecuritySettings, { signupEmailRequired: true });
  assert.strictEqual(res.code, 200);
  assert.deepStrictEqual(ecritures, [{ signupEmailRequired: true }], 'le verrou n\'est pas nommé');
  assert.strictEqual(res.corps.signupEmailRequired, true);
  assert.strictEqual(res.corps.deviceBindingEnabled, true, 'le verrou est inchangé');

  res = await appeler(admin.updateSecuritySettings, { signupEmailRequired: false });
  assert.strictEqual(res.corps.signupEmailRequired, false, 'et revient en arrière');

  // L'ancien appel du back-office (verrou seul) marche toujours.
  res = await appeler(admin.updateSecuritySettings, { deviceBindingEnabled: false });
  assert.deepStrictEqual(ecritures, [{ deviceBindingEnabled: false }]);
  assert.strictEqual(res.corps.deviceBindingEnabled, false);

  console.log('✓ authEmailObligatoire : garde de register, register-config, interrupteur admin');
}

main().catch((e) => {
  console.error('authEmailObligatoire.test.js ÉCHEC :', e);
  process.exit(1);
});
