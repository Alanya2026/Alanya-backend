/**
 * L'offre publique contre une VRAIE base, par la vraie route —
 * `npm run test:offre:db`.
 *
 * ⚠ Le .env de ce dépôt vise la base de production. Ce test refuse de tourner
 * ailleurs que sur une base locale dont le nom finit par `_test`. Il exige le
 * schéma de la prod avec ses offres (plan, plan_feature, feature),
 * `billing_settings` et les tables du site. Il désactive une offre le temps
 * d'une étape et la réactive ensuite (jamais de suppression).
 *
 *   DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root DB_PASSWORD= DB_NAME=lot4_test \
 *     npm run test:offre:db
 *
 * Ce qu'il prouve :
 *  1. GET /api/billing/public-offer rend les mêmes offres que le contenu du
 *     site (GET /api/site/contenu, `offres`) : mêmes codes dans le même ordre,
 *     mêmes prix, espaces, marques et fonctionnalités, même Découverte.
 *  2. Aucune offre désactivée n'y paraît ; en désactiver une la retire.
 *  3. `model` et `plan` sont ceux de l'ancienne réponse.
 */

const hote = process.env.DB_HOST || '';
const base = process.env.DB_NAME || '';
if (!/^(127\.0\.0\.1|localhost)$/.test(hote) || !/_test$/.test(base)) {
  console.error(
    `✗ publicOffer.db.test : refusé sur ${hote || '?'}/${base || '?'}. `
    + 'Lancer avec DB_HOST=127.0.0.1 et DB_NAME=<base>_test (une base jetable, jamais la production).',
  );
  process.exit(1);
}

const assert = require('assert');
const express = require('express');

const pool = require('../../config/db');
const { contexte } = require('../site/contenuSite');
const { getBillingSettings } = require('./settings');
const { getSalePlan } = require('./activationCodes');
const { getPlan } = require('./catalog');
const { billingModel } = require('./rules');

let serveur;
let racine;
let ok = 0;
const etapes = [];
const etape = (nom, fn) => etapes.push([nom, fn]);

async function offre() {
  const r = await fetch(`${racine}/api/billing/public-offer`);
  assert.strictEqual(r.status, 200);
  return { corps: await r.json(), cache: r.headers.get('cache-control') };
}

let desactivee = null;

etape('mêmes offres que le contenu du site : codes, ordre, prix, espaces, marques, fonctionnalités', async () => {
  const [{ corps, cache }, { offres }] = await Promise.all([offre(), contexte()]);
  assert.strictEqual(cache, 'public, max-age=60');
  assert.ok(corps.plans.length >= 2, 'la grille a plusieurs offres');
  assert.deepStrictEqual(
    corps.plans.map((p) => ({
      code: p.code,
      nom: p.name.fr || p.code,
      prix: p.price,
      devise: p.currency,
      mois: p.durationMonths,
      octets: p.safeboxBytes,
      fichierMax: p.maxFileBytes,
      vedette: p.featured,
      recommandee: p.recommended,
      fonctions: p.features,
    })),
    offres.payantes,
  );
  assert.deepStrictEqual(
    corps.features.map((f) => ({ code: f.code, nom: f.name.fr || f.code, description: f.description?.fr || '' })),
    offres.fonctions,
  );
  const d = corps.discovery;
  assert.deepStrictEqual(
    { nom: d.name.fr, jours: d.days, mois: d.months, octets: d.safeboxBytes, fichierMax: d.maxFileBytes },
    offres.decouverte,
  );
});

etape('aucune offre désactivée ; en désactiver une la retire de la réponse', async () => {
  const [inactives] = await pool.query('SELECT code FROM plan WHERE is_active = 0');
  const { corps } = await offre();
  const codes = corps.plans.map((p) => p.code);
  for (const { code } of inactives) {
    assert.ok(!codes.includes(code), `${code} est désactivée`);
    assert.notStrictEqual(corps.plan && corps.plan.code, code);
  }
  // La dernière offre payante, désactivée le temps de l'étape (réactivée au ménage).
  desactivee = codes[codes.length - 1];
  await pool.execute('UPDATE plan SET is_active = 0 WHERE code = ?', [desactivee]);
  const apres = (await offre()).corps.plans.map((p) => p.code);
  assert.deepStrictEqual(apres, codes.slice(0, -1));
  await pool.execute('UPDATE plan SET is_active = 1 WHERE code = ?', [desactivee]);
  desactivee = null;
  assert.deepStrictEqual((await offre()).corps.plans.map((p) => p.code), codes);
});

etape('model et plan : ceux de l\'ancienne réponse', async () => {
  const { corps } = await offre();
  const [settings, sale] = await Promise.all([getBillingSettings(), getSalePlan()]);
  const plan = sale ? await getPlan(sale.id) : null;
  assert.strictEqual(corps.model, billingModel(settings));
  assert.deepStrictEqual(corps.plan, plan && {
    code: plan.code,
    name: plan.name_i18n,
    durationMonths: Number(plan.duration_months),
    price: Number(plan.price_amount),
    currency: plan.currency,
  });
});

(async () => {
  const app = express();
  app.use('/api/billing', require('../../routes/billing'));
  serveur = app.listen(0, '127.0.0.1');
  await new Promise((r) => { serveur.once('listening', r); });
  racine = `http://127.0.0.1:${serveur.address().port}`;
  try {
    for (const [nom, fn] of etapes) {
      try {
        await fn();
        ok += 1;
        console.log(`  ✓ ${nom}`);
      } catch (e) {
        console.error(`✗ ${nom}\n  ${e.stack || e.message}`);
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    if (desactivee) await pool.execute('UPDATE plan SET is_active = 1 WHERE code = ?', [desactivee]);
    serveur.close();
    await pool.end();
  }
  if (!process.exitCode) console.log(`✓ offre publique, contre la base : ${ok}/${etapes.length} étapes`);
})().catch(async (e) => {
  console.error(e);
  process.exitCode = 1;
  if (serveur) serveur.close();
  await pool.end().catch(() => {});
});
