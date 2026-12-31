/**
 * Page de téléchargement du coffre de bureau —
 * `node src/controllers/desktopDownloadController.test.js`.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'coffre-dl-'));
process.env.DESKTOP_DOWNLOADS_DIR = dossier;
// Base doublée : l'adresse de support des pages vient du réglage du site
// (table vide = valeur par défaut). Aucune connexion.
const db = require.resolve(path.join(__dirname, '../config/db'));
require.cache[db] = { id: db, filename: db, loaded: true, exports: { execute: async () => [[]] } };
const { showDesktopPage, showVersion, sendFile, valider } = require('./desktopDownloadController');
const { showAndroidPage, sendApkFile } = require('./androidDownloadController');
const { validerApk } = require('../utils/androidApk');
const { boutonsStore } = require('../utils/landingPage');

let ok = 0;
const tests = [];
const test = (nom, fn) => tests.push([nom, fn]);

const fauxRes = () => ({
  code: 200,
  corps: null,
  json_: null,
  envoi: null,
  headers: {},
  set(k, v) { this.headers[k] = v; return this; },
  type() { return this; },
  status(c) { this.code = c; return this; },
  send(c) { this.corps = c; return this; },
  json(j) { this.json_ = j; return this; },
  download(p, nom) { this.envoi = { p, nom }; return this; },
});
// Les pages (showDesktopPage, showAndroidPage) sont asynchrones : on attend
// toujours, les autres handlers rendent la main tout de suite.
const appeler = async (h, req) => {
  const res = fauxRes();
  await h({ query: {}, headers: {}, params: {}, ...req }, res, (e) => { throw e; });
  return res;
};

const ecrireVersion = (j) => {
  const f = path.join(dossier, 'version.json');
  fs.writeFileSync(f, JSON.stringify(j));
  // mtime différent à chaque écriture : le cache relit.
  const t = new Date(Date.now() + Math.floor(Math.random() * 1e6));
  fs.utimesSync(f, t, t);
};

test('sans version publiée : « bientôt disponible », version.json en 404', async () => {
  const page = await appeler(showDesktopPage, {});
  assert.match(page.corps, /Bientôt disponible/);
  assert.match(page.corps, /Lier un nouvel appareil/);
  assert.strictEqual((await appeler(showVersion, {})).code, 404);
});

const VERSION = {
  version: '1.0.0',
  date: '2026-11-13',
  notes: { fr: 'Première version.', en: 'First release.' },
  windows: { file: 'AlanyaCoffre-Setup-1.0.0.exe', bytes: 25 * 1024 * 1024, sha256: 'a'.repeat(64) },
  deb: { file: 'alanya-coffre_1.0.0_amd64.deb', bytes: 9 * 1024 * 1024, sha256: 'b'.repeat(64) },
  appimage: { file: 'AlanyaCoffre-1.0.0.AppImage', bytes: 30 * 1024 * 1024, sha256: 'c'.repeat(64) },
};

test('avec une version : boutons, tailles, SmartScreen expliqué, en français et en anglais', async () => {
  ecrireVersion(VERSION);
  const fr = (await appeler(showDesktopPage, {})).corps;
  assert.match(fr, /href="\/coffre\/files\/AlanyaCoffre-Setup-1\.0\.0\.exe"/);
  assert.match(fr, /Télécharger pour Windows · 25 Mo/);
  assert.match(fr, /Exécuter quand même/);
  assert.match(fr, /Version 1\.0\.0 · 2026-11-13/);
  const en = (await appeler(showDesktopPage, { query: { lang: 'en' } })).corps;
  assert.match(en, /Download for Windows · 25 MB/);
  assert.match(en, /Run anyway/);
  assert.strictEqual((await appeler(showVersion, {})).json_.version, '1.0.0');
});

test('seuls les fichiers annoncés se téléchargent', async () => {
  ecrireVersion(VERSION);
  const bon = await appeler(sendFile, { params: { nom: 'alanya-coffre_1.0.0_amd64.deb' } });
  assert.strictEqual(bon.envoi.p, path.join(dossier, 'alanya-coffre_1.0.0_amd64.deb'));
  for (const nom of ['version.json', '../server.js', '..', 'autre.exe', '.env']) {
    assert.strictEqual((await appeler(sendFile, { params: { nom } })).code, 404, nom);
  }
});

test('un version.json piégé est assaini', async () => {
  const v = valider({ ...VERSION, windows: { file: '../../.env', bytes: 1 }, notes: { fr: '<script>x</script>' } });
  assert.strictEqual(v.windows, null);
  ecrireVersion({ ...VERSION, notes: { fr: '<script>alert(1)</script>' } });
  const page = (await appeler(showDesktopPage, {})).corps;
  assert.doesNotMatch(page, /<script>alert/);
  assert.strictEqual(valider({ version: '1.0' }), null);
});

const ecrireApk = (j) => {
  const f = path.join(dossier, 'android.json');
  fs.writeFileSync(f, JSON.stringify(j));
  const t = new Date(Date.now() + Math.floor(Math.random() * 1e6));
  fs.utimesSync(f, t, t);
};

test('sans APK publié : page « bientôt », ni partie Android sur /coffre', async () => {
  ecrireVersion(VERSION);
  assert.doesNotMatch((await appeler(showDesktopPage, {})).corps, /Sur le téléphone Android/);
  const page = (await appeler(showAndroidPage, {})).corps;
  assert.match(page, /AlanyaBox pour Android/);
  assert.match(page, /Bientôt disponible/);
  assert.doesNotMatch(page, /android\/fichiers/);
  assert.strictEqual((await appeler(sendApkFile, { params: { nom: 'AlanyaBox-1.0.0-26.apk' } })).code, 404);
  // Pages des liens partagés : le bouton Android mène toujours à la page
  // /android du site (lot 7), qui dit elle-même « bientôt » ou propose l'APK.
  assert.match(boutonsStore(), /href="https:\/\/alanyabox\.com\/android">.*Télécharger sur Android/);
});

const Mo = 1024 * 1024;
const APK = {
  date: '2026-12-23',
  arm64: { file: 'AlanyaBox-1.0.0-26-arm64.apk', bytes: 105 * Mo, sha256: 'd'.repeat(64) },
  universel: { file: 'AlanyaBox-1.0.0-26.apk', bytes: 251 * Mo, sha256: 'e'.repeat(64) },
};

test('/android est une page : bouton arm64, secours universel, étapes, en deux langues', async () => {
  ecrireApk(APK);
  const fr = (await appeler(showAndroidPage, {})).corps;
  assert.match(fr, /href="\/android\/fichiers\/AlanyaBox-1\.0\.0-26-arm64\.apk" download>/);
  assert.match(fr, /Télécharger pour Android<small>105 Mo<\/small>/);
  assert.match(fr, /Si l&#39;installation ne marche pas, téléchargez cette version :/);
  assert.match(fr, /href="\/android\/fichiers\/AlanyaBox-1\.0\.0-26\.apk" download>.*Télécharger <span class="apk-taille">·\u00a0251\u00a0Mo/s);
  assert.match(fr, /Mise à jour du 23 décembre 2026/);
  assert.match(fr, /«\u00a0Installer quand même\u00a0»/);
  assert.match(fr, /AlanyaBox-1\.0\.0-26-arm64\.apk<br><code>d{64}/);
  assert.doesNotMatch(fr, /version complète|universel|arm64 /i);
  const en = (await appeler(showAndroidPage, { query: { lang: 'en' } })).corps;
  assert.match(en, /Download for Android<small>105 MB<\/small>/);
  assert.match(en, /If it doesn&#39;t install, download this version:/);
  assert.match(en, /Updated 23 December 2026/);
  // /coffre renvoie vers la page, sans téléchargement direct.
  const coffre = (await appeler(showDesktopPage, {})).corps;
  assert.match(coffre, /href="\/android\?lang=fr">Aller à la page Android/);
  assert.doesNotMatch(coffre, /\.apk/);
  assert.match(boutonsStore(), /href="https:\/\/alanyabox\.com\/android">.*Télécharger sur Android/);
});

test('seuls les APK annoncés se téléchargent, sous leur nom', async () => {
  ecrireApk(APK);
  for (const f of [APK.arm64, APK.universel]) {
    const r = await appeler(sendApkFile, { params: { nom: f.file } });
    assert.deepStrictEqual(r.envoi, { p: path.join(dossier, f.file), nom: f.file });
  }
  for (const nom of ['android.json', '../server.js', 'AlanyaBox-1.0.0-25.apk', '.env', 'x.exe']) {
    assert.strictEqual((await appeler(sendApkFile, { params: { nom } })).code, 404, nom);
  }
  // Les APK ne passent pas par /coffre/files, réservé aux fichiers du PC.
  assert.strictEqual((await appeler(sendFile, { params: { nom: APK.arm64.file } })).code, 404);
});

test("ancienne fiche (un seul APK) : un seul bouton, sans secours", async () => {
  ecrireApk({ date: '2026-12-23', file: 'AlanyaBox-1.0.0-25.apk', bytes: 251 * Mo, sha256: 'f'.repeat(64) });
  const page = (await appeler(showAndroidPage, {})).corps;
  assert.match(page, /href="\/android\/fichiers\/AlanyaBox-1\.0\.0-25\.apk" download>/);
  assert.doesNotMatch(page, /class="apk-secours"/);
  assert.ok((await appeler(sendApkFile, { params: { nom: 'AlanyaBox-1.0.0-25.apk' } })).envoi);
});

test('un android.json piégé est refusé', async () => {
  assert.strictEqual(validerApk({ file: '../../.env' }), null);
  assert.strictEqual(validerApk({ file: 'x.exe' }), null);
  assert.strictEqual(validerApk({ arm64: { file: '../x.apk' }, universel: null }), null);
  const sansSecours = validerApk({ arm64: APK.arm64, universel: { file: '../../.env' } });
  assert.strictEqual(sansSecours.principal.file, APK.arm64.file);
  assert.strictEqual(sansSecours.secours, null);
  assert.strictEqual(validerApk({ ...APK, arm64: { ...APK.arm64, sha256: 'zz' } }).principal.sha256, null);
  ecrireApk({ file: '../server.js' });
  assert.strictEqual((await appeler(sendApkFile, { params: { nom: '../server.js' } })).code, 404);
  assert.match((await appeler(showAndroidPage, {})).corps, /Bientôt disponible/);
  ecrireApk({ ...APK, date: '<script>' });
  assert.doesNotMatch((await appeler(showAndroidPage, {})).corps, /<script>/);
});

(async () => {
  for (const [nom, fn] of tests) {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${nom}\n  ${e.stack}`);
      process.exitCode = 1;
    }
  }
  fs.rmSync(dossier, { recursive: true, force: true });
  console.log(`${ok} tests réussis`);
})();
