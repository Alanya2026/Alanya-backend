/**
 * Adresse de support des pages du serveur (lot 7) —
 * `node src/controllers/legalSupport.test.js`.
 *
 * Les pages légales (/, /legal/…) et de téléchargement (/android, /coffre)
 * affichent l'adresse du réglage support_email du site (back-office), plus une
 * constante. Seule la base est doublée. Éprouve : l'adresse du réglage sur
 * chaque page, la minute de garde, le défaut quand la table est vide, la
 * dernière adresse lue (sinon le défaut) quand la base est en panne, et le
 * pied de page sans ville.
 *
 * Aucune adresse réelle ici : le défaut est comparé à la constante importée.
 */
const assert = require('assert');
const path = require('path');

const resolu = (rel) => require.resolve(path.join(__dirname, rel));
const remplace = (rel, exports) => {
  require.cache[resolu(rel)] = { id: resolu(rel), filename: resolu(rel), loaded: true, exports };
};

const etat = { valeur: 'aide@exemple.test', panne: false, requetes: 0 };
remplace('../config/db', {
  execute: async (sql) => {
    if (!/FROM site_reglage/.test(sql)) throw new Error(`requête inattendue : ${sql}`);
    etat.requetes += 1;
    if (etat.panne) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3306'), { code: 'ECONNREFUSED' });
    return [etat.valeur
      ? [{ cle: 'support_email', valeur: etat.valeur, updated_by: 1, updated_at: new Date() }]
      : []];
  },
});

const legal = require('./legalController');
const { showAndroidPage } = require('./androidDownloadController');
const { showDesktopPage } = require('./desktopDownloadController');

const { SUPPORT, adresseSupport, oublierSupport } = legal;

const fauxRes = () => ({
  corps: null,
  entetes: {},
  set(k, v) { this.entetes[k] = v; return this; },
  type() { return this; },
  send(c) { this.corps = c; return this; },
});

const rendre = async (handler, query = {}) => {
  const res = fauxRes();
  let erreur = null;
  await handler({ query, headers: {} }, res, (e) => { erreur = e; });
  if (erreur) throw erreur;
  assert.ok(typeof res.corps === 'string', 'page envoyée');
  return res.corps;
};

const PAGES = {
  accueil: legal.showHome,
  confidentialite: legal.showPrivacy,
  conditions: legal.showTerms,
  licences: legal.showLicenses,
  android: showAndroidPage,
  coffre: showDesktopPage,
};

const reinit = (patch = {}) => {
  Object.assign(etat, { valeur: 'aide@exemple.test', panne: false, requetes: 0 }, patch);
  oublierSupport();
};

const sansBruit = async (fn) => {
  const w = console.warn; console.warn = () => {};
  try { return await fn(); } finally { console.warn = w; }
};

let ok = 0;
const test = async (nom, fn) => {
  try {
    await fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};

(async () => {
  assert.ok(SUPPORT && SUPPORT !== 'aide@exemple.test', 'défaut importé, distinct du réglage du test');

  await test('chaque page affiche l\'adresse du réglage, plus la constante', async () => {
    reinit();
    for (const [nom, handler] of Object.entries(PAGES)) {
      for (const lang of ['fr', 'en']) {
        const html = await rendre(handler, { lang });
        assert.ok(html.includes('<a href="mailto:aide@exemple.test">aide@exemple.test</a>'), `${nom} ${lang} : adresse du réglage`);
        assert.ok(!html.includes(SUPPORT), `${nom} ${lang} : plus la constante`);
      }
    }
  });

  await test('politique : l\'adresse du réglage aussi dans le texte (contact)', async () => {
    reinit();
    const fr = await rendre(legal.showPrivacy, { lang: 'fr' });
    const pied = fr.slice(fr.indexOf('<footer>'));
    assert.ok(fr.slice(0, fr.indexOf('<footer>')).includes('mailto:aide@exemple.test'), 'dans le corps, pas seulement le pied');
    assert.ok(pied.includes('mailto:aide@exemple.test'));
  });

  await test('pied de page : sans ville', async () => {
    reinit();
    for (const [nom, handler] of Object.entries(PAGES)) {
      for (const lang of ['fr', 'en']) {
        const html = await rendre(handler, { lang });
        const pied = html.match(/<footer>[\s\S]*?<\/footer>/);
        assert.ok(pied, `${nom} ${lang} : pied présent`);
        assert.ok(!/Yaound/.test(pied[0]), `${nom} ${lang} : pas de ville dans le pied`);
      }
    }
  });

  await test('gardée une minute : une seule lecture, puis relue', async () => {
    reinit();
    const t0 = Date.now();
    assert.strictEqual(await adresseSupport({ maintenant: t0 }), 'aide@exemple.test');
    etat.valeur = 'nouvelle@exemple.test';
    assert.strictEqual(await adresseSupport({ maintenant: t0 + 59_000 }), 'aide@exemple.test', 'encore gardée');
    assert.strictEqual(etat.requetes, 1);
    assert.strictEqual(await adresseSupport({ maintenant: t0 + 61_000 }), 'nouvelle@exemple.test', 'relue après la minute');
    assert.strictEqual(etat.requetes, 2);
  });

  await test('table vide : le défaut du réglage', async () => {
    reinit({ valeur: null });
    const html = await rendre(legal.showTerms);
    assert.ok(html.includes(`mailto:${SUPPORT}`));
  });

  await test('base en panne sans lecture préalable : le défaut, sans attendre la base à chaque page', async () => {
    reinit({ panne: true });
    for (const handler of Object.values(PAGES)) {
      const html = await sansBruit(() => rendre(handler));
      assert.ok(html.includes(`mailto:${SUPPORT}`));
    }
    assert.strictEqual(etat.requetes, 1, 'la panne est gardée une minute elle aussi');
  });

  await test('base en panne après une lecture : la dernière adresse lue', async () => {
    reinit();
    const t0 = Date.now();
    assert.strictEqual(await adresseSupport({ maintenant: t0 }), 'aide@exemple.test');
    etat.panne = true;
    assert.strictEqual(await sansBruit(() => adresseSupport({ maintenant: t0 + 61_000 })), 'aide@exemple.test');
    etat.panne = false;
    etat.valeur = 'retour@exemple.test';
    assert.strictEqual(await adresseSupport({ maintenant: t0 + 123_000 }), 'retour@exemple.test', 'base revenue : relue');
  });

  await test('erreur de rendu : remise à next, jamais une promesse rejetée', async () => {
    reinit();
    const res = fauxRes();
    res.send = () => { throw new Error('rendu cassé'); };
    for (const handler of Object.values(PAGES)) {
      let recu = null;
      await handler({ query: {}, headers: {} }, res, (e) => { recu = e; });
      assert.ok(recu && /rendu cassé/.test(recu.message));
    }
  });

  if (!process.exitCode) console.log(`✓ adresse de support des pages : ${ok} tests`);
})().catch((e) => { console.error(e); process.exit(1); });
