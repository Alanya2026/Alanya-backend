/**
 * Pages légales — `node src/controllers/legalController.test.js`.
 *
 * Google compare ces pages à l'écran OAuth et au comportement de l'app.
 * Une régression ici (scope Drive disparu, accueil sans lien vers la
 * politique, page non indexable) ferait échouer la vérification de marque.
 */

const assert = require('assert');
const path = require('path');

// Base doublée : l'adresse de support vient du réglage du site (table vide =
// valeur par défaut). Aucune connexion, même lancé depuis un dossier avec .env.
const db = require.resolve(path.join(__dirname, '../config/db'));
require.cache[db] = { id: db, filename: db, loaded: true, exports: { execute: async () => [[]] } };

const {
  showHome,
  showPrivacy,
  showTerms,
  showLicenses,
  langueDe,
} = require('./legalController');

let ok = 0;
const tests = [];
const test = (nom, fn) => tests.push([nom, fn]);

function fauxReq({ query = {}, headers = {} } = {}) {
  return { query, headers };
}

function fauxRes() {
  return {
    typeVal: null,
    corps: null,
    headers: {},
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    type(t) {
      this.typeVal = t;
      return this;
    },
    send(c) {
      this.corps = c;
      return this;
    },
  };
}

const rendre = async (handler, req) => {
  const res = fauxRes();
  await handler(req, res, (e) => { throw e; });
  return res;
};

test('langueDe : query lang=en l\'emporte sur Accept-Language', () => {
  assert.strictEqual(
    langueDe(fauxReq({ query: { lang: 'en' }, headers: { 'accept-language': 'fr' } })),
    'en',
  );
});

test('langueDe : valeur inconnue retombe sur fr', () => {
  assert.strictEqual(langueDe(fauxReq({ query: { lang: 'zh' } })), 'fr');
});

test('accueil FR décrit Alanya et pointe vers confidentialité et conditions', async () => {
  const res = await rendre(showHome, fauxReq());
  assert.strictEqual(res.typeVal, 'html');
  assert.match(res.corps, /Alanya/);
  assert.match(res.corps, /\/legal\/privacy/);
  assert.match(res.corps, /\/legal\/terms/);
  assert.match(res.corps, /Google Drive/);
  assert.doesNotMatch(res.corps, /noindex/);
});

test('accueil EN est servi pour lang=en', async () => {
  const res = await rendre(showHome, fauxReq({ query: { lang: 'en' } }));
  assert.match(res.corps, /privacy policy/);
  assert.match(res.corps, /lang="en"/);
});

test('politique : scope drive.file, dossier Alanya, pas de bout en bout', async () => {
  const res = await rendre(showPrivacy, fauxReq());
  assert.match(res.corps, /googleapis\.com\/auth\/drive\.file/);
  assert.match(res.corps, /drive\.file/);
  assert.match(res.corps, />Alanya</);
  assert.match(res.corps, /bout en bout/);
  assert.match(res.corps, /Limited Use/);
  assert.match(res.corps, /alanyapro64@gmail\.com/);
  assert.match(res.corps, /AES-256-GCM/);
});

test('politique EN reprend le même contrat Drive', async () => {
  const res = await rendre(showPrivacy, fauxReq({ query: { lang: 'en' } }));
  assert.match(res.corps, /googleapis\.com\/auth\/drive\.file/);
  assert.match(res.corps, /end-to-end/);
  assert.match(res.corps, /Limited Use/);
});

test('conditions et licences répondent en HTML public', async () => {
  for (const h of [showTerms, showLicenses]) {
    const res = await rendre(h, fauxReq());
    assert.strictEqual(res.typeVal, 'html');
    assert.strictEqual(res.headers['Cache-Control'], 'public, max-age=3600');
    assert.match(res.corps, /Alanya/);
  }
});

(async () => {
  for (const [nom, fn] of tests) {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${nom}\n  ${e.message}`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    console.log(`legalController.test.js ${ok} ok`);
  }
})();
