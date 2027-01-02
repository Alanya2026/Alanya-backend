/**
 * `node src/services/billing/textesStores.test.js`
 *
 * Comptes des versions Google Play et App Store (users.app_store) : ce que le
 * serveur leur écrit ne donne ni prix, ni alanyabox.com, ni invitation à payer
 * ailleurs — notifications de l'abonnement comme annonces du compte officiel.
 * Les autres comptes reçoivent les textes de toujours.
 */
const assert = require('assert');
const path = require('path');

const simuler = (relatif, exports) => {
  const chemin = require.resolve(path.join(__dirname, relatif));
  require.cache[chemin] = {
    id: chemin, filename: chemin, loaded: true, paths: [], children: [], exports,
  };
};

// ── Simulations ────────────────────────────────────────────────────────
const comptesStores = new Set();
simuler('../../config/db', {
  execute: async (sql, params) => {
    if (/^SELECT app_store FROM users/.test(sql)) return [[{ app_store: comptesStores.has(Number(params[0])) ? 1 : 0 }]];
    if (/FROM users WHERE account_type/.test(sql)) return [[{ alanyaID: 1 }]];
    throw new Error(`requête inattendue : ${sql}`);
  },
});
const envois = [];
simuler('../notificationService', {
  sendToUser: async (alanyaID, payload) => { envois.push({ alanyaID, payload }); },
});
const publiees = [];
simuler('../broadcastService', {
  findBroadcastByClientId: async (clientId) => publiees.find((b) => b.clientId === clientId) || null,
  estimateAudience: async () => ({ count: 10 }),
  publishBroadcast: async (b) => { publiees.push(b); return { id: publiees.length }; },
});
const GRACE = new Date('2027-03-31T22:59:59Z');
const ACTIVATION = new Date('2026-12-31T10:00:00Z');
let reglages;
simuler('./settings', { getBillingSettings: async () => reglages });
simuler('./catalog', {
  listPlans: async () => [
    { code: 'impulsion_annuel', price_amount: 3800, duration_months: 12, is_active: 1 },
    { code: 'plus_annuel', price_amount: 6500, duration_months: 12, is_active: 1 },
  ],
});
simuler('./activationCodes', { getSalePlan: async () => null });

const { BILLING_MODEL } = require('../../constants/billing');
const { messages, pushBilling, texteDuCompte } = require('./billingNotify');
const { handleAnnounce, handleGraceReminder } = require('./billingJobs');

/** Ce qu'une version des stores ne doit jamais lire. */
const APPEL_ACHAT = /alanyabox\.com|renouvelez|réabonnez|abonnez-vous|activez un abonnement|dès maintenant|vous pouvez réessayer|\d[\d\s.\u202f]*\s?(F|FCFA|XAF)\b|请在|subscribe on/i;

// Chaque texte avec un appel à l'achat, dans les deux régimes.
const EXEMPLES = {
  reminder: [{ daysLeft: 3, autoRenew: false, model: BILLING_MODEL.TRIAL }, { daysLeft: 1, autoRenew: true, model: BILLING_MODEL.PLUS }, { daysLeft: 3, autoRenew: false, model: BILLING_MODEL.PLUS }],
  trialEnding: [{ daysLeft: 3, endsAt: GRACE }],
  trialEnded: [{}],
  expired: [{ purgeAfter: GRACE, model: BILLING_MODEL.TRIAL }, { purgeAfter: GRACE, model: BILLING_MODEL.PLUS }],
  purgeWarning: [{ purgeAfter: GRACE }],
  paymentSucceeded: [{ until: GRACE }],
  sitePurchaseSucceeded: [{ until: GRACE, plan: { code: 'plus_annuel', name_i18n: { fr: 'Essentiel' } } }],
  paymentFailed: [{ failureCode: 'TIMEOUT' }, { failureCode: 'AUTRE' }],
};
// Réservés aux parcours de l'APK (paiement dans l'application) : une version
// des stores n'y entre pas (routes gardées par refuserAchatStore).
const PARCOURS_APK = new Set(['renewalRequested', 'phoneChanged', 'phoneCredit']);

(async () => {
  // 1. Tout texte qui invite à payer a sa version des stores, et elle est propre.
  for (const [nom, fabrique] of Object.entries(messages)) {
    for (const args of EXEMPLES[nom] || [{}]) {
      let m;
      try {
        m = fabrique(args);
      } catch {
        continue; // exemple sans objet pour ce texte (vérification d'identité…)
      }
      if (PARCOURS_APK.has(nom)) continue;
      const appel = APPEL_ACHAT.test(`${m.title} ${m.body}`);
      if (appel) assert.ok(m.store, `${nom} ${JSON.stringify(args)} : version des stores manquante`);
      if (m.store) {
        const t = { ...m, ...m.store };
        assert.ok(!APPEL_ACHAT.test(`${t.title} ${t.body}`), `${nom} : version des stores avec appel à l'achat : ${t.body}`);
        assert.ok(t.body.length > 20, `${nom} : version des stores vide`);
      }
    }
  }
  // La version des stores garde les faits : la date de fin.
  assert.ok(messages.trialEnding({ daysLeft: 3, endsAt: GRACE }).store.body.includes('31 mars'));
  assert.ok(messages.expired({ purgeAfter: GRACE, model: BILLING_MODEL.TRIAL }).store.body.includes('31 mars'));

  // 2. Le bon texte au bon compte ; `store` ne part jamais tel quel.
  comptesStores.add(42);
  const rappel = messages.reminder({ daysLeft: 3, autoRenew: false, model: BILLING_MODEL.TRIAL });
  const pourStore = await texteDuCompte(42, rappel);
  const pourApk = await texteDuCompte(43, rappel);
  assert.ok(!APPEL_ACHAT.test(pourStore.body), pourStore.body);
  assert.ok(pourApk.body.includes('alanyabox.com'), 'APK : texte de toujours');
  assert.strictEqual(pourStore.title, rappel.title, 'même titre');
  assert.strictEqual('store' in pourStore, false);
  assert.strictEqual('store' in pourApk, false);
  const sansVariante = messages.paymentSucceeded({ until: GRACE });
  assert.deepStrictEqual(await texteDuCompte(42, sansVariante), sansVariante);

  await pushBilling(42, rappel);
  await pushBilling(43, rappel);
  const corps = (e) => JSON.stringify(e.payload);
  assert.strictEqual(envois.length, 2);
  const notifStore = envois.find((e) => e.alanyaID === 42);
  const notifApk = envois.find((e) => e.alanyaID === 43);
  assert.ok(notifStore && notifApk, 'deux comptes distincts');
  assert.ok(!APPEL_ACHAT.test(corps(notifStore)), 'notification envoyée au compte des stores sans appel à l\'achat');
  assert.ok(corps(notifApk).includes('alanyabox.com'), 'notification envoyée au compte de l\'APK inchangée');

  // 3. Annonces du compte officiel : deux versions, deux audiences.
  reglages = {
    paid_enabled: 1, model: BILLING_MODEL.TRIAL, grace_until: GRACE, activated_at: ACTIVATION,
  };
  await handleGraceReminder({ graceUntil: GRACE }, new Date('2027-03-24T08:00:00Z'));
  assert.strictEqual(publiees.length, 2, 'rappel du 24/03 : une annonce par audience');
  const [ordinaire, store] = publiees;
  assert.deepStrictEqual(ordinaire.criteria.conditions, [{ field: 'app_store', op: 'eq', value: 0 }]);
  assert.deepStrictEqual(store.criteria.conditions, [{ field: 'app_store', op: 'eq', value: 1 }]);
  assert.strictEqual(store.clientId, `${ordinaire.clientId}:store`);
  assert.ok(ordinaire.translations.fr.includes('alanyabox.com'), 'hors stores : texte de toujours');
  for (const l of ['fr', 'en', 'zh']) assert.ok(!APPEL_ACHAT.test(store.translations[l]), `stores ${l} : ${store.translations[l]}`);

  // Rejouée (reprise du travail) : rien de plus.
  await handleGraceReminder({ graceUntil: GRACE }, new Date('2027-03-24T08:05:00Z'));
  assert.strictEqual(publiees.length, 2, 'idempotente');

  await handleAnnounce({ activatedAt: ACTIVATION, graceUntil: GRACE });
  assert.strictEqual(publiees.length, 4, 'annonce du passage au payant : deux versions aussi');
  assert.ok(!APPEL_ACHAT.test(publiees[3].translations.fr));
  assert.deepStrictEqual(publiees[3].criteria.conditions, [{ field: 'app_store', op: 'eq', value: 1 }]);

  // Ancien régime (PLUS, paiement dans l'application) : pas de version des stores.
  publiees.length = 0;
  reglages = { ...reglages, model: BILLING_MODEL.PLUS, grace_until: new Date('2027-05-31T22:59:59Z') };
  await handleGraceReminder({ graceUntil: reglages.grace_until }, new Date('2027-05-24T08:00:00Z'));
  assert.strictEqual(publiees.length, 1);
  assert.deepStrictEqual(publiees[0].criteria.conditions, [{ field: 'app_store', op: 'eq', value: 0 }]);

  console.log('textesStores.test.js OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
