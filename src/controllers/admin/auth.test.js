/**
 * Connexion au panneau d'administration — `node src/controllers/admin/auth.test.js`.
 *
 * Faux pool injecté dans `require.cache` : aucune base.
 *
 * Ce qu'il prouve :
 *
 *  1. Sans le bon mot de passe, un e-mail inconnu, un compte sans droit
 *     d'accès et un compte banni répondent tous 401 INVALID_CREDENTIALS :
 *     la réponse ne dit plus si le compte existe ni s'il a accès au panneau.
 *  2. Le mot de passe est comparé même quand le compte n'existe pas (le temps
 *     de réponse ne trahit pas l'e-mail).
 *  3. Avec le bon mot de passe : banni → 403, sans accès → 403, admin → 200.
 *  4. Le limiteur par e-mail coupe au 6e échec sur un compte, sans gêner un
 *     autre compte ; une connexion réussie ne compte pas.
 */
process.env.JWT_SECRET = 'secret-de-test-admin-auth';
process.env.JWT_REFRESH_SECRET = 'secret-de-test-admin-auth-refresh';

const assert = require('assert');
const http = require('http');
const bcrypt = require('bcryptjs');

const MDP = 'bon-mot-de-passe';
const HASH = bcrypt.hashSync(MDP, 4);
const COMPTES = {
  'admin@exemple.test': { alanyaID: 1, type_compte: 2, exclus: 0 },
  'membre@exemple.test': { alanyaID: 2, type_compte: 0, exclus: 0 },
  'banni@exemple.test': { alanyaID: 3, type_compte: 2, exclus: 1 },
};

const dbPath = require.resolve('../../config/db');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  paths: [],
  children: [],
  exports: {
    execute: async (_sql, [email]) => {
      const c = COMPTES[email];
      if (!c) return [[], []];
      return [[{
        ...c, nom: 'N', pseudo: 'p', alanyaPhone: '1', email, password: HASH, avatar_url: null,
      }], []];
    },
  },
};

let comparaisons = 0;
const compareOrigine = bcrypt.compare;
bcrypt.compare = (...args) => {
  comparaisons += 1;
  return compareOrigine(...args);
};

const express = require('express');
const { adminLogin } = require('./auth');
const { adminLoginIpLimiter, adminLoginEmailLimiter } = require('../../middleware/rateLimiter');

const app = express();
app.use(express.json());
app.post('/login', adminLoginIpLimiter, adminLoginEmailLimiter, adminLogin);

function poster(port, corps) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(corps);
    const req = http.request({
      port, path: '/login', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let texte = '';
      res.on('data', (c) => { texte += c; });
      res.on('end', () => resolve({ statut: res.statusCode, corps: JSON.parse(texte || '{}') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

(async () => {
  const serveur = app.listen(0);
  const { port } = serveur.address();
  let ok = 0;
  const test = async (nom, fn) => {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${nom}\n  ${e.message}`);
      process.exitCode = 1;
    }
  };

  try {
    await test('sans le bon mot de passe, tout répond 401 INVALID_CREDENTIALS', async () => {
      for (const email of ['inconnu@exemple.test', 'membre@exemple.test', 'banni@exemple.test', 'admin@exemple.test']) {
        const r = await poster(port, { email, password: 'faux' });
        assert.strictEqual(r.statut, 401, email);
        assert.strictEqual(r.corps.code, 'INVALID_CREDENTIALS', email);
      }
    });

    await test('le mot de passe est comparé même pour un e-mail inconnu', async () => {
      comparaisons = 0;
      await poster(port, { email: 'personne@exemple.test', password: 'x' });
      assert.strictEqual(comparaisons, 1);
    });

    await test('bon mot de passe : banni 403, sans accès 403, admin 200', async () => {
      const banni = await poster(port, { email: 'banni@exemple.test', password: MDP });
      assert.strictEqual(banni.statut, 403);
      assert.strictEqual(banni.corps.code, 'ACCOUNT_BANNED');
      const membre = await poster(port, { email: 'membre@exemple.test', password: MDP });
      assert.strictEqual(membre.statut, 403);
      assert.strictEqual(membre.corps.code, 'INSUFFICIENT_ROLE');
      const admin = await poster(port, { email: 'Admin@Exemple.test ', password: MDP });
      assert.strictEqual(admin.statut, 200);
      assert.ok(admin.corps.accessToken);
    });

    await test('corps incomplet : 400', async () => {
      const r = await poster(port, { email: 'admin@exemple.test' });
      assert.strictEqual(r.statut, 400);
    });

    await test('6e échec sur un même compte : 429, un autre compte passe encore', async () => {
      const cible = 'cible@exemple.test';
      for (let i = 0; i < 5; i += 1) {
        const r = await poster(port, { email: cible, password: `essai-${i}` });
        assert.strictEqual(r.statut, 401, `essai ${i + 1}`);
      }
      const bloque = await poster(port, { email: cible.toUpperCase(), password: 'encore' });
      assert.strictEqual(bloque.statut, 429);
      assert.strictEqual(bloque.corps.code, 'RATE_LIMITED');
      const autre = await poster(port, { email: 'autre@exemple.test', password: 'faux' });
      assert.strictEqual(autre.statut, 401);
    });

    await test('une connexion réussie ne consomme pas le quota', async () => {
      // admin@ a déjà 1 échec (premier test) et 1 réussite.
      for (let i = 0; i < 3; i += 1) {
        assert.strictEqual((await poster(port, { email: 'admin@exemple.test', password: MDP })).statut, 200);
      }
      assert.strictEqual((await poster(port, { email: 'admin@exemple.test', password: 'faux' })).statut, 401);
    });
  } finally {
    serveur.close();
  }
  if (!process.exitCode) console.log(`✓ connexion admin : ${ok} tests`);
})();
