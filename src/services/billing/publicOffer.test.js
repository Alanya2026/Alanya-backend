/**
 * L'offre publique (GET /api/billing/public-offer) : toute la grille, dans
 * l'ordre du site, jamais une offre désactivée, et les champs d'avant
 * inchangés — `npm run test:billing`, sans base (catalogue et réglages
 * remplacés par des doubles). Contre une vraie base, comparée au contenu du
 * site : publicOffer.db.test.js.
 */

const assert = require('assert');

// ── Doubles des sources, avant tout chargement ──────────────────────────────
const appels = { listPlans: [], getPlan: [] };
const sources = {
  settings: { paid_enabled: 1, model: 2, trial_days: 90 },
  sale: { id: 2 },
  plans: [],
  features: [],
  safebox: { baseQuotaBytes: 1024 ** 3, maxFileBytes: 300 * 1024 ** 2 },
};
const doubler = (chemin, exports) => {
  const p = require.resolve(chemin);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
doubler('./catalog', {
  listPlans: async (o) => { appels.listPlans.push(o); return sources.plans; },
  listFeatures: async () => sources.features,
  getPlan: async (id) => { appels.getPlan.push(id); return sources.plans.find((p) => p.id === id) || null; },
});
doubler('./settings', { getBillingSettings: async () => sources.settings });
doubler('./activationCodes', { getSalePlan: async () => sources.sale });
doubler('../safebox/settings', { getSafeboxSettings: async () => sources.safebox });

const { offrePublique, lireOffrePublique } = require('./publicOffer');

const Gio = 1024 ** 3;
const nom = (n) => ({ fr: n, en: n, zh: n });
/** Une ligne de listPlans, comme la grille du 31/12/2026. */
const offre = (id, code, n, prix, o = {}) => ({
  id,
  code,
  name_i18n: nom(n),
  duration_months: 12,
  price_amount: String(prix), // DECIMAL : une chaîne
  currency: 'XAF',
  safebox_bytes: o.go == null ? null : String(o.go * Gio),
  safebox_max_file_bytes: o.max == null ? null : String(o.max * Gio),
  is_active: o.active === false ? 0 : 1,
  is_featured: o.vedette ? 1 : 0,
  is_recommended: o.recommandee ? 1 : 0,
  features: o.fonctions || ['translation', 'list_ringtones'],
});
const GRILLE = [
  offre(1, 'plus_mensuel', 'Mensuel', 250, { go: 25, active: false }),
  offre(4, 'impulsion_annuel', 'Impulsion', 3800, { go: 25, max: 1 }),
  offre(2, 'plus_annuel', 'Essentiel', 6500, { go: 50, max: 2, vedette: true }),
  offre(5, 'confort_annuel', 'Confort', 12000, { go: 100, max: 4, recommandee: true }),
  offre(6, 'business_annuel', 'Elite', 20000, { go: 200, max: 5 }),
  offre(7, 'elite_annuel', 'Élite', 35000, { go: 500, max: 10, active: false }),
  offre(8, 'gratuit', 'Gratuit', 0, { fonctions: ['hd_calls'] }),
];
const FONCTIONS = [
  { code: 'hd_calls', name_i18n: nom('Appels HD'), description_i18n: nom('720p') },
  { code: 'translation', name_i18n: nom('Traduction'), description_i18n: nom('Messages traduits') },
  { code: 'list_ringtones', name_i18n: nom('Sonneries'), description_i18n: nom('Par liste') },
];

let ok = 0;
const etapes = [];
const test = (n, fn) => etapes.push([n, fn]);

test('toute la grille active et payante, dans l\'ordre du catalogue ; jamais une offre désactivée', () => {
  const r = offrePublique({ settings: sources.settings, plans: GRILLE, features: FONCTIONS, safebox: sources.safebox });
  assert.deepStrictEqual(r.plans.map((p) => p.code), ['impulsion_annuel', 'plus_annuel', 'confort_annuel', 'business_annuel']);
  assert.ok(!JSON.stringify(r).includes('elite_annuel') && !JSON.stringify(r).includes('plus_mensuel'));
});

test('chaque offre : prix, durée, espace, plus gros fichier, marques et fonctionnalités triées', () => {
  const r = offrePublique({ settings: sources.settings, plans: GRILLE, features: FONCTIONS, safebox: sources.safebox });
  assert.deepStrictEqual(r.plans[1], {
    code: 'plus_annuel',
    name: nom('Essentiel'),
    durationMonths: 12,
    price: 6500,
    currency: 'XAF',
    safeboxBytes: 50 * Gio,
    maxFileBytes: 2 * Gio,
    featured: true,
    recommended: false,
    features: ['list_ringtones', 'translation'],
  });
  assert.strictEqual(r.plans[2].recommended, true);
  const sansTaille = offrePublique({ settings: sources.settings, plans: [offre(9, 'x', 'X', 100)] });
  assert.strictEqual(sansTaille.plans[0].safeboxBytes, null, 'sans réglages du coffre : rien à reprendre');
  assert.strictEqual(sansTaille.plans[0].maxFileBytes, null);
  const repli = offrePublique({
    settings: sources.settings,
    plans: [offre(9, 'x', 'X', 100)],
    safebox: { baseQuotaBytes: Gio, maxFileBytes: 300 * 1024 ** 2, maxFileBytesPlus: 2 * Gio },
  });
  assert.strictEqual(repli.plans[0].safeboxBytes, Gio, 'comme le site : espace de base du coffre');
  assert.strictEqual(repli.plans[0].maxFileBytes, 2 * Gio, 'comme le site : taille « avec abonnement »');
});

test('Découverte : jours et mois de l\'essai, espace et plus gros fichier du coffre gratuit', () => {
  const r = offrePublique({ settings: sources.settings, plans: GRILLE, safebox: sources.safebox });
  assert.deepStrictEqual(r.discovery, {
    name: { fr: 'Découverte', en: 'Discovery', zh: '体验版' },
    days: 90,
    months: 3,
    safeboxBytes: Gio,
    maxFileBytes: 300 * 1024 ** 2,
  });
});

test('fonctionnalités : celles des offres payantes, dans l\'ordre du catalogue, en i18n', () => {
  const r = offrePublique({ settings: sources.settings, plans: GRILLE, features: FONCTIONS });
  assert.deepStrictEqual(r.features, [
    { code: 'translation', name: nom('Traduction'), description: nom('Messages traduits') },
    { code: 'list_ringtones', name: nom('Sonneries'), description: nom('Par liste') },
  ]);
});

test('champs d\'avant inchangés : model, et plan avec ses seuls cinq champs', async () => {
  sources.plans = GRILLE;
  sources.features = FONCTIONS;
  const r = await lireOffrePublique();
  assert.strictEqual(r.model, 2);
  assert.deepStrictEqual(r.plan, {
    code: 'plus_annuel', name: nom('Essentiel'), durationMonths: 12, price: 6500, currency: 'XAF',
  });
  assert.deepStrictEqual(appels.listPlans, [{ activeOnly: true }], 'seulement les offres actives');
  assert.deepStrictEqual(appels.getPlan, [2], 'l\'offre mise en avant, comme avant');
  assert.deepStrictEqual(Object.keys(r), ['model', 'plan', 'discovery', 'plans', 'features']);

  sources.sale = null;
  sources.settings = {};
  const vide = await lireOffrePublique();
  assert.strictEqual(vide.plan, null, 'rien en vente : plan nul, comme avant');
  assert.strictEqual(vide.model, 1, 'sans réglage : régime Alanya Plus, comme avant');
  assert.strictEqual(vide.discovery.days, 0);
});

(async () => {
  for (const [n, fn] of etapes) {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${n}\n`, e);
      process.exit(1);
    }
  }
  console.log(`publicOffer : ${ok}/${etapes.length} tests passés`);
  process.exit(0);
})();
