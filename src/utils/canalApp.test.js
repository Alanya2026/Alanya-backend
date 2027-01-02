/**
 * `node src/utils/canalApp.test.js`
 *
 * Canal de l'application (01/01/2027) : une version des stores se reconnaît à
 * son en-tête, son compte est noté une fois, elle n'a jamais accès aux
 * paiements dans l'application et se met à jour par son store.
 */
const assert = require('assert');

// Base simulée : on voit les écritures, on choisit la lecture.
const chemin = require.resolve('../config/db');
const ecritures = [];
let lecture = { app_store: 0 };
let panne = false;
require.cache[chemin] = {
  id: chemin,
  filename: chemin,
  loaded: true,
  paths: [],
  children: [],
  exports: {
    execute: async (sql, params) => {
      if (panne) throw new Error('base en panne');
      if (/^UPDATE users SET app_store = 1/.test(sql)) {
        ecritures.push(params);
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT app_store FROM users/.test(sql)) return [[lecture]];
      throw new Error(`requête inattendue : ${sql}`);
    },
  },
};

const canal = require('./canalApp');

const req = (valeur, alanyaID = 7) => ({ headers: valeur === undefined ? {} : { 'x-alanya-canal': valeur }, user: { alanyaID } });
const attendre = () => new Promise((r) => { setImmediate(r); });

(async () => {
  // Lecture : l'en-tête, en minuscules ; tout le reste est l'APK du site.
  assert.strictEqual(canal.canalDeRequete(req('play')), 'play');
  assert.strictEqual(canal.canalDeRequete(req(' AppStore ')), 'appstore');
  assert.strictEqual(canal.canalDeRequete(req(undefined)), 'apk', 'ancienne application : APK du site');
  assert.strictEqual(canal.canalDeRequete(req('fdroid')), 'apk', 'canal inconnu : APK du site');
  assert.strictEqual(canal.canalDeRequete({}), 'apk');
  assert.strictEqual(canal.estStore('play'), true);
  assert.strictEqual(canal.estStore('appstore'), true);
  assert.strictEqual(canal.estStore('apk'), false);

  // Fiche du store pour la mise à jour.
  assert.strictEqual(canal.lienStore('play'), 'https://play.google.com/store/apps/details?id=com.alanyabox.com');
  assert.strictEqual(canal.lienStore('apk'), null);
  delete process.env.APPSTORE_URL;
  assert.strictEqual(canal.lienStore('appstore'), null);
  process.env.APPSTORE_URL = 'http://apps.apple.com/app/id1';
  assert.strictEqual(canal.lienStore('appstore'), null, 'jamais une adresse http');
  process.env.APPSTORE_URL = 'https://apps.apple.com/app/id1';
  assert.strictEqual(canal.lienStore('appstore'), 'https://apps.apple.com/app/id1');

  // Garde des paiements dans l'application.
  const reponse = () => ({
    statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
  });
  for (const c of ['play', 'appstore']) {
    const res = reponse();
    let suite = false;
    canal.refuserAchatStore(req(c), res, () => { suite = true; });
    assert.strictEqual(suite, false, `${c} : refusé`);
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.body.code, 'ACHAT_STORE');
  }
  for (const c of [undefined, 'apk']) {
    let suite = false;
    canal.refuserAchatStore(req(c), reponse(), () => { suite = true; });
    assert.strictEqual(suite, true, `${c ?? 'sans canal'} : l'APK du site paie comme avant`);
  }

  // Le compte des stores est noté une fois ; l'APK ne note rien.
  canal.noterCanal(req('apk', 11));
  canal.noterCanal(req(undefined, 11));
  await attendre();
  assert.deepStrictEqual(ecritures, [], 'APK : aucune écriture');
  canal.noterCanal(req('play', 12));
  canal.noterCanal(req('play', 12));
  canal.noterCanal(req('appstore', 12));
  await attendre();
  assert.deepStrictEqual(ecritures, [[12]], 'une seule écriture par compte');
  canal.noterCanal({ headers: { 'x-alanya-canal': 'play' } });
  await attendre();
  assert.strictEqual(ecritures.length, 1, 'sans compte : rien');

  // Base en panne : la requête passe, et on réessaiera la prochaine fois.
  panne = true;
  canal.noterCanal(req('play', 13));
  await attendre();
  await attendre();
  assert.strictEqual(canal._notes.has(13), false, 'échec : le compte n\'est pas tenu pour noté');
  panne = false;
  canal.noterCanal(req('play', 13));
  await attendre();
  assert.deepStrictEqual(ecritures[ecritures.length - 1], [13]);

  // Lecture du drapeau ; sans la colonne (base en panne ou 141 absente) : non.
  lecture = { app_store: 1 };
  assert.strictEqual(await canal.compteStore(12), true);
  lecture = { app_store: 0 };
  assert.strictEqual(await canal.compteStore(12), false);
  lecture = undefined;
  assert.strictEqual(await canal.compteStore(99), false, 'compte inconnu');
  panne = true;
  assert.strictEqual(await canal.compteStore(12), false);
  panne = false;

  console.log('canalApp.test.js OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
