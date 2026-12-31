/**
 * Les offres dans le back-office (lot 5 du site, 31/12/2026), sans base —
 * `node src/controllers/admin/billingPlans.test.js`.
 *
 * Faux pool et faux contenu du site injectés dans `require.cache` avant le
 * chargement du contrôleur (modèle de authEmailObligatoire.test.js). Le faux
 * pool tient la table `plan` en mémoire et applique les quelques écritures
 * du catalogue : on lit l'état qui en résulte, pas seulement les requêtes.
 *
 * Ce qu'il prouve :
 *  1. « Recommandé » et l'offre des codes : une seule offre à la fois. En
 *     prendre une la retire aux autres, dans la même transaction ; une marque
 *     déjà portée et renvoyée ne touche à rien d'autre ; une offre retirée de
 *     la vente ne la reçoit pas, et ne la garde pas : la retirer de la vente
 *     exige de lui ôter ses marques dans la même demande.
 *  2. Taille maximale d'un fichier et ordre d'affichage : écrits tels que
 *     validés ; un code d'offre ne se renomme pas.
 *  3. Le contenu du site (GET /api/site/contenu) est vidé après chaque
 *     écriture réussie du catalogue, jamais après un refus.
 */

const assert = require('assert');

const Gio = 1024 ** 3;

/* ── La table plan, en mémoire ─────────────────────────────────────────── */
let plans;
let journal;
const remettre = () => {
  plans = [
    { id: 2, code: 'plus_annuel', duration_months: 12, reminder_days: 7, is_active: 1, is_featured: 1, is_recommended: 0, sort_order: 30, safebox_max_file_bytes: 2 * Gio },
    { id: 4, code: 'impulsion_annuel', duration_months: 12, reminder_days: 7, is_active: 1, is_featured: 0, is_recommended: 0, sort_order: 20, safebox_max_file_bytes: Gio },
    { id: 5, code: 'confort_annuel', duration_months: 12, reminder_days: 7, is_active: 1, is_featured: 0, is_recommended: 1, sort_order: 40, safebox_max_file_bytes: 4 * Gio },
    { id: 7, code: 'elite_annuel', duration_months: 12, reminder_days: 7, is_active: 0, is_featured: 0, is_recommended: 0, sort_order: 60, safebox_max_file_bytes: 10 * Gio },
  ].map((p) => ({ ...p, name_i18n: { fr: p.code, en: p.code }, price_amount: 1000, currency: 'XAF' }));
  journal = [];
};
const plan = (code) => plans.find((p) => p.code === code);

/** Applique une écriture du catalogue à la table en mémoire. */
function ecrire(sql, params, enTransaction) {
  journal.push({ sql, params, enTransaction });
  let m = /^UPDATE plan SET (\w+) = 0, updated_by = \? WHERE id <> \? AND \1 = 1$/.exec(sql);
  if (m) {
    const [, col] = m;
    const [, id] = params;
    let n = 0;
    for (const p of plans) if (p.id !== id && p[col] === 1) { p[col] = 0; n += 1; }
    return [{ affectedRows: n }];
  }
  m = /^UPDATE plan SET (.+), updated_by = \? WHERE id = \?$/.exec(sql);
  if (m) {
    const cols = m[1].split(', ').map((c) => c.replace(' = ?', ''));
    const p = plans.find((x) => x.id === params[params.length - 1]);
    cols.forEach((c, i) => { p[c] = params[i]; });
    return [{ affectedRows: 1 }];
  }
  m = /^INSERT INTO plan \((.+), updated_by\) VALUES/.exec(sql);
  if (m) {
    const cols = m[1].split(', ');
    const id = Math.max(...plans.map((p) => p.id)) + 1;
    const p = { id, is_active: 1, is_featured: 0, is_recommended: 0, sort_order: 0 };
    cols.forEach((c, i) => { p[c] = c === 'name_i18n' ? JSON.parse(params[i]) : params[i]; });
    plans.push(p);
    return [{ insertId: id, affectedRows: 1 }];
  }
  if (/^(DELETE FROM|INSERT INTO) plan_feature/.test(sql)) return [{ affectedRows: 0 }];
  if (/^UPDATE feature SET/.test(sql)) return [{ affectedRows: params[params.length - 1] === 'inconnue' ? 0 : 1 }];
  throw new Error(`requête inattendue : ${sql}`);
}

function lire(sql, params) {
  if (/^SELECT \* FROM plan WHERE id = \?$/.test(sql)) {
    const p = plans.find((x) => x.id === params[0]);
    return [p ? [{ ...p }] : []];
  }
  if (/^SELECT \* FROM plan/.test(sql)) {
    return [[...plans].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map((p) => ({ ...p }))];
  }
  if (/FROM feature/.test(sql)) return [[{ code: 'send', name_i18n: { fr: 'Envoyer' }, is_paid: 1, is_available: 1, sort_order: 1 }]];
  if (/FROM plan_feature/.test(sql)) return [[]];
  return null;
}

const net = (sql) => sql.replace(/\s+/g, ' ').trim();
const fakePool = {
  execute: async (sql, params = []) => lire(net(sql), params) ?? ecrire(net(sql), params, false),
  query: async (sql, params = []) => lire(net(sql), params) ?? ecrire(net(sql), params, false),
  getConnection: async () => {
    let ouverte = false;
    const conn = {
      beginTransaction: async () => { ouverte = true; journal.push({ sql: 'BEGIN' }); },
      commit: async () => { ouverte = false; journal.push({ sql: 'COMMIT' }); },
      rollback: async () => { ouverte = false; journal.push({ sql: 'ROLLBACK' }); },
      release: () => {},
      execute: async (sql, params = []) => lire(net(sql), params) ?? ecrire(net(sql), params, ouverte),
      query: async (sql, params = []) => lire(net(sql), params) ?? ecrire(net(sql), params, ouverte),
    };
    return conn;
  },
};
const dbPath = require.resolve('../../config/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool, paths: [], children: [] };

/* ── Le contenu du site : on compte les invalidations ──────────────────── */
let invalidations = 0;
const contenuPath = require.resolve('../../services/site/contenuSite');
require.cache[contenuPath] = {
  id: contenuPath, filename: contenuPath, loaded: true, paths: [], children: [],
  exports: { invaliderContenu: () => { invalidations += 1; } },
};

const { createBillingPlan, updateBillingPlan, updateBillingFeature } = require('./billing');
const { marquesPrises } = require('../../services/billing/catalog');

/** Appelle un contrôleur comme Express, et rend { status, body }. */
async function appeler(controleur, { params = {}, body = {} } = {}) {
  const sortie = { status: 200, body: null };
  const res = {
    status(s) { sortie.status = s; return this; },
    json(b) { sortie.body = b; return this; },
  };
  await controleur({ params, body, user: { alanyaID: 99 } }, res);
  return sortie;
}

let ok = 0;
const test = async (nom, fn) => {
  remettre();
  invalidations = 0;
  try {
    await fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};

(async () => {
  await test('marques : seules celles que la demande donne comptent', async () => {
    const confort = plan('confort_annuel');
    assert.deepStrictEqual(marquesPrises({ is_recommended: 1 }, plan('impulsion_annuel')), ['is_recommended']);
    assert.deepStrictEqual(marquesPrises({ is_recommended: 1 }, confort), [], 'déjà recommandée : rien à retirer ailleurs');
    assert.deepStrictEqual(marquesPrises({ is_recommended: 0, is_featured: 0 }, confort), []);
    assert.deepStrictEqual(marquesPrises({ is_featured: 1, is_recommended: 1 }), ['is_featured', 'is_recommended'], 'création');
    assert.throws(() => marquesPrises({ is_recommended: 1 }, plan('elite_annuel')), /retirée de la vente/);
    assert.throws(() => marquesPrises({ is_featured: 1, is_active: 0 }, plan('impulsion_annuel')), /codes/);
    assert.deepStrictEqual(marquesPrises({ is_recommended: 1, is_active: 1 }, plan('elite_annuel')), ['is_recommended'],
      'remise en vente et recommandée du même geste');
    assert.throws(() => marquesPrises({ is_active: 0 }, confort), /recommandée : retirez-lui la marque/);
    assert.throws(() => marquesPrises({ is_active: 0, is_recommended: 1 }, confort), /avant de la retirer de la vente/);
    assert.throws(() => marquesPrises({ is_active: false, is_recommended: 0 }, plan('plus_annuel')), /codes/,
      'la marque des codes compte aussi');
    assert.deepStrictEqual(marquesPrises({ is_active: 0, is_recommended: 0 }, confort), [], 'marque ôtée du même geste');
    assert.deepStrictEqual(marquesPrises({ is_active: 0 }, plan('impulsion_annuel')), [], 'sans marque : libre');
  });

  await test('recommander une offre la retire à l\'autre, dans la même transaction', async () => {
    const r = await appeler(updateBillingPlan, { params: { id: '4' }, body: { is_recommended: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(plan('impulsion_annuel').is_recommended, 1);
    assert.strictEqual(plan('confort_annuel').is_recommended, 0, 'une seule offre recommandée');
    assert.strictEqual(plans.filter((p) => p.is_recommended === 1).length, 1);
    const retrait = journal.find((j) => /WHERE id <> \?/.test(j.sql));
    assert.ok(retrait?.enTransaction, 'retirée dans la transaction de la modification');
    assert.deepStrictEqual(retrait.params, [99, 4], 'l\'auteur est noté sur l\'offre qui perd la marque');
    assert.strictEqual(r.body.plan.is_recommended, 1, 'la réponse porte la marque');
    assert.strictEqual(invalidations, 1, 'le site reprend l\'offre recommandée');
  });

  await test('l\'offre des codes : une seule aussi', async () => {
    const r = await appeler(updateBillingPlan, { params: { id: '5' }, body: { is_featured: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(plan('confort_annuel').is_featured, 1);
    assert.strictEqual(plan('plus_annuel').is_featured, 0);
  });

  await test('une marque renvoyée telle quelle ne touche pas aux autres offres', async () => {
    const r = await appeler(updateBillingPlan, { params: { id: '5' }, body: { is_recommended: true, price_amount: 12000 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(journal.some((j) => /WHERE id <> \?/.test(j.sql)), false);
    assert.strictEqual(plan('confort_annuel').price_amount, 12000);
  });

  await test('une offre retirée de la vente ne prend pas la marque : refus, rien d\'écrit, site intact', async () => {
    const r = await appeler(updateBillingPlan, { params: { id: '7' }, body: { is_recommended: true } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'INVALID_PLAN');
    assert.strictEqual(plan('confort_annuel').is_recommended, 1);
    assert.strictEqual(journal.filter((j) => j.sql.startsWith('UPDATE')).length, 0);
    assert.strictEqual(invalidations, 0);
  });

  await test('retirer de la vente l\'offre recommandée : refus, sauf à lui ôter la marque du même geste', async () => {
    const refus = await appeler(updateBillingPlan, { params: { id: '5' }, body: { is_active: false } });
    assert.strictEqual(refus.status, 400, JSON.stringify(refus.body));
    assert.strictEqual(refus.body.code, 'INVALID_PLAN');
    assert.strictEqual(plan('confort_annuel').is_active, 1);
    assert.strictEqual(journal.filter((j) => j.sql.startsWith('UPDATE')).length, 0, 'rien d\'écrit');
    assert.strictEqual(invalidations, 0);
    const r = await appeler(updateBillingPlan, { params: { id: '5' }, body: { is_active: false, is_recommended: false } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([plan('confort_annuel').is_active, plan('confort_annuel').is_recommended], [0, 0]);
    assert.strictEqual(journal.some((j) => /WHERE id <> \?/.test(j.sql)), false, 'aucune autre offre touchée');
    assert.strictEqual(invalidations, 1);
  });

  await test('taille maximale d\'un fichier et ordre d\'affichage : écrits', async () => {
    const r = await appeler(updateBillingPlan, { params: { id: '4' }, body: { safebox_max_file_bytes: String(1.5 * Gio), sort_order: 45 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(plan('impulsion_annuel').safebox_max_file_bytes, 1.5 * Gio);
    assert.strictEqual(plan('impulsion_annuel').sort_order, 45);
    const vide = await appeler(updateBillingPlan, { params: { id: '4' }, body: { safebox_max_file_bytes: null } });
    assert.strictEqual(vide.status, 200);
    assert.strictEqual(plan('impulsion_annuel').safebox_max_file_bytes, null);
    const refus = await appeler(updateBillingPlan, { params: { id: '4' }, body: { safebox_max_file_bytes: 1000 } });
    assert.strictEqual(refus.status, 400);
    assert.strictEqual(invalidations, 2, 'deux écritures, deux invalidations ; le refus n\'en fait pas');
  });

  await test('un code d\'offre ne se renomme pas', async () => {
    const r = await appeler(updateBillingPlan, { params: { id: '5' }, body: { code: 'confort_v2' } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'FIELD_IMMUTABLE');
    assert.strictEqual(plan('confort_annuel').code, 'confort_annuel');
    assert.strictEqual(invalidations, 0);
  });

  await test('offre créée recommandée : elle prend la marque, le site est vidé', async () => {
    const r = await appeler(createBillingPlan, {
      body: {
        code: 'famille_annuel', name_i18n: { fr: 'Famille', en: 'Family' }, duration_months: 12, price_amount: 30000,
        reminder_days: 7, is_recommended: true, safebox_max_file_bytes: 8 * Gio, sort_order: 55,
      },
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(plan('famille_annuel').is_recommended, 1);
    assert.strictEqual(plan('confort_annuel').is_recommended, 0);
    assert.ok(journal.find((j) => /WHERE id <> \?/.test(j.sql))?.enTransaction);
    assert.strictEqual(invalidations, 1);
  });

  await test('fonctionnalité renommée : le site est vidé aussi', async () => {
    const r = await appeler(updateBillingFeature, { params: { code: 'send' }, body: { name_i18n: { fr: 'Écrire', en: 'Write' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(invalidations, 1);
    const inconnue = await appeler(updateBillingFeature, { params: { code: 'inconnue' }, body: { is_paid: true } });
    assert.strictEqual(inconnue.status, 404);
    assert.strictEqual(invalidations, 1);
  });

  if (!process.exitCode) console.log(`✓ offres du back-office : ${ok} tests`);
})();
