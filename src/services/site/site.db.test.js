/**
 * Le contenu du site contre une VRAIE base — `npm run test:site:db`.
 *
 * ⚠ Le .env de ce dépôt vise la base de production. Ce test refuse de tourner
 * ailleurs que sur une base jetable : DB_HOST local, DB_NAME finissant par
 * `_test`. Il crée lui-même ce qu'il lui faut (users, plan, feature,
 * plan_feature, billing_settings réduits), puis applique la migration 137.
 * Base jetable (MySQL 8, dossier temporaire D) :
 *   mysqld --no-defaults --initialize-insecure --datadir=D/data
 *   cd D && mysqld --no-defaults --datadir=D/data --socket=m.sock \
 *     --port=33071 --bind-address=127.0.0.1 --mysqlx=OFF &
 *   mysql --no-defaults -h127.0.0.1 -P33071 -uroot -e "CREATE DATABASE site_test"
 *   DB_HOST=127.0.0.1 DB_PORT=33071 DB_USER=root DB_PASSWORD= \
 *     DB_NAME=site_test npm run test:site:db
 *
 * Ce qu'il prouve :
 *  1. La migration reprend le contenu des pages : 30 questions, 5 thèmes,
 *     3 documents ; les jetons suivent le catalogue et les réglages.
 *  2. GET /api/site/contenu : ETag stable, 304 sur If-None-Match.
 *  3. Réglages : vérifiés, écrits ensemble ou pas du tout.
 *  4. Questions : un texte qui ne se rend pas proprement est refusé.
 *  5. Documents : brouillon, publication (version n + 1), historique intact,
 *     deux publications simultanées ne prennent pas le même numéro.
 */

const hote = process.env.DB_HOST || '';
const base = process.env.DB_NAME || '';
if (!/^(127\.0\.0\.1|localhost)$/.test(hote) || !/_test$/.test(base)) {
  console.error(
    `✗ site.db.test : refusé sur ${hote || '?'}/${base || '?'}. `
    + 'Lancer avec DB_HOST=127.0.0.1 et DB_NAME=<base>_test (une base jetable, jamais la production).',
  );
  process.exit(1);
}

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');

// Fiches des applications, comme les workflows les déposent.
const dossierFichiers = fs.mkdtempSync(path.join(os.tmpdir(), 'site-test-'));
process.env.DESKTOP_DOWNLOADS_DIR = dossierFichiers;
const SHA = 'a'.repeat(64);
fs.writeFileSync(path.join(dossierFichiers, 'android.json'), JSON.stringify({
  date: '2026-12-31',
  arm64: { file: 'AlanyaBox-1.0.0-33-arm64.apk', bytes: 112197632, sha256: SHA },
  universel: { file: 'AlanyaBox-1.0.0-33.apk', bytes: 264241152, sha256: SHA },
}));
fs.writeFileSync(path.join(dossierFichiers, 'version.json'), JSON.stringify({
  version: '1.5.0',
  date: '2026-12-28',
  windows: { file: 'AlanyaCoffre-Setup-1.5.0.exe', bytes: 26214400, sha256: SHA },
}));

const pool = require('../../config/db');
const { SUPPORT } = require('../../controllers/legalController');
const { contenuPublic, invaliderContenu } = require('./contenuSite');
const site = require('./adminSite');
const { invalidateBillingSettings } = require('../billing/settings');

const Gio = 1024 ** 3;
const Mio = 1024 ** 2;
const NBSP = '\u00a0';
const FINE = '\u202f';

async function preparer() {
  const c = await mysql.createConnection({
    host: hote,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: base,
    multipleStatements: true,
  });
  await c.query(`
    SET FOREIGN_KEY_CHECKS = 0;
    DROP TABLE IF EXISTS site_document_version, site_document, site_question, site_theme, site_reglage,
      plan_feature, plan, feature, billing_settings, users;
    SET FOREIGN_KEY_CHECKS = 1;
    CREATE TABLE users (alanyaID INT NOT NULL PRIMARY KEY) ENGINE=InnoDB;
    INSERT INTO users VALUES (10), (11);
    CREATE TABLE feature (
      code VARCHAR(40) PRIMARY KEY, name_i18n JSON NOT NULL, description_i18n JSON NULL,
      is_paid TINYINT NOT NULL DEFAULT 1, is_available TINYINT NOT NULL DEFAULT 1, sort_order SMALLINT NOT NULL DEFAULT 0);
    CREATE TABLE plan (
      id INT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(40) NOT NULL UNIQUE, name_i18n JSON NOT NULL,
      duration_months TINYINT NOT NULL, price_amount INT NOT NULL, currency CHAR(3) NOT NULL DEFAULT 'XAF',
      reminder_days SMALLINT NOT NULL DEFAULT 7, is_active TINYINT NOT NULL DEFAULT 1,
      is_featured TINYINT NOT NULL DEFAULT 0, is_recommended TINYINT NOT NULL DEFAULT 0,
      sort_order SMALLINT NOT NULL DEFAULT 0, safebox_bytes BIGINT NULL, safebox_max_file_bytes BIGINT NULL);
    CREATE TABLE plan_feature (plan_id INT NOT NULL, feature_code VARCHAR(40) NOT NULL, PRIMARY KEY (plan_id, feature_code));
    CREATE TABLE billing_settings (id INT PRIMARY KEY, paid_enabled TINYINT NOT NULL DEFAULT 1,
      model TINYINT NOT NULL DEFAULT 2, trial_days INT NOT NULL DEFAULT 90);
    INSERT INTO billing_settings (id, trial_days) VALUES (1, 90);
    INSERT INTO feature (code, name_i18n, sort_order) VALUES
      ('send', '{"fr": "Envoyer des messages"}', 1), ('hd', '{"fr": "Vidéo HD"}', 2), ('inutilisee', '{"fr": "Jamais vendue"}', 3);
    INSERT INTO plan (code, name_i18n, duration_months, price_amount, is_active, is_recommended, sort_order, safebox_bytes, safebox_max_file_bytes) VALUES
      ('plus_mensuel', '{"fr": "Mensuel"}', 1, 250, 0, 0, 10, ${25 * Gio}, NULL),
      ('impulsion_annuel', '{"fr": "Impulsion"}', 12, 3800, 1, 0, 20, ${25 * Gio}, ${Gio}),
      ('plus_annuel', '{"fr": "Essentiel"}', 12, 6500, 1, 0, 30, ${50 * Gio}, ${2 * Gio}),
      ('confort_annuel', '{"fr": "Confort"}', 12, 12000, 1, 1, 40, ${100 * Gio}, ${4 * Gio}),
      ('business_annuel', '{"fr": "Elite"}', 12, 20000, 1, 0, 50, ${200 * Gio}, ${5 * Gio});
    INSERT INTO plan_feature VALUES (2, 'send'), (3, 'send'), (4, 'send'), (4, 'hd'), (5, 'send'), (5, 'hd');
  `);
  await c.query(fs.readFileSync(path.join(__dirname, '../../../migrations/137_contenu_site.sql'), 'utf8'));
  // Rejouée : sans effet.
  await c.query(fs.readFileSync(path.join(__dirname, '../../../migrations/137_contenu_site.sql'), 'utf8'));
  await c.end();
}

function obtenir(port, entetes = {}) {
  return new Promise((resolve, reject) => {
    http.get({ port, path: '/api/site/contenu', headers: entetes }, (res) => {
      let corps = '';
      res.on('data', (x) => { corps += x; });
      res.on('end', () => resolve({ statut: res.statusCode, etag: res.headers.etag, corps }));
    }).on('error', reject);
  });
}

async function refuse(promesse, code) {
  await assert.rejects(promesse, (e) => {
    assert.strictEqual(e.code, code, `${e.code} au lieu de ${code} (${e.message})`);
    return true;
  });
}

const frais = async () => {
  invaliderContenu();
  return (await contenuPublic()).contenu;
};

(async () => {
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

  await preparer();
  invalidateBillingSettings();

  await test('la migration reprend le contenu des pages', async () => {
    const c = await frais();
    assert.strictEqual(c.schema, 1);
    assert.strictEqual(c.questions.accueil.length, 5);
    assert.strictEqual(c.questions.offres.length, 6);
    assert.deepStrictEqual(c.questions.aide.map((t) => t.cle), ['demarrer', 'messages', 'coffre', 'offres', 'compte']);
    assert.strictEqual(c.questions.aide.reduce((n, t) => n + t.questions.length, 0), 19);
    assert.deepStrictEqual(Object.keys(c.documents), ['conditions', 'confidentialite', 'licences']);
    assert.strictEqual(c.documents.confidentialite.sections.length, 14);
    assert.strictEqual(c.documents.conditions.sections.length, 14);
    assert.strictEqual(c.documents.confidentialite.version, 1);
    assert.ok(c.documents.confidentialite.sousTitreHtml.includes(`Dernière mise à jour${NBSP}: 31 décembre 2026`),
      c.documents.confidentialite.sousTitreHtml.join(' | '));
    assert.ok(c.documents.confidentialite.html.startsWith('<p class="intro">'));
    assert.ok(c.documents.conditions.html.includes('<h2 id="remboursement">'));
  });

  await test('offres : catalogue actif, Découverte depuis l\'essai et le coffre gratuit', async () => {
    const { offres } = await frais();
    assert.deepStrictEqual(offres.payantes.map((o) => o.code), ['impulsion_annuel', 'plus_annuel', 'confort_annuel', 'business_annuel']);
    assert.deepStrictEqual(offres.payantes.map((o) => o.prix), [3800, 6500, 12000, 20000]);
    assert.strictEqual(offres.payantes[2].recommandee, true);
    assert.deepStrictEqual(offres.payantes[3].fonctions, ['hd', 'send']);
    assert.deepStrictEqual(offres.fonctions.map((f) => f.code), ['send', 'hd'], 'seulement les fonctions vendues');
    assert.strictEqual(offres.decouverte.mois, 3);
    assert.ok(offres.decouverte.octets > 0);
  });

  await test('les jetons suivent le catalogue et les réglages', async () => {
    const c = await frais();
    const reponse = (page, debut) => {
      const qs = page === 'aide' ? c.questions.aide.flatMap((t) => t.questions) : c.questions[page];
      return qs.find((q) => q.question.startsWith(debut)).reponseHtml;
    };
    assert.ok(reponse('aide', 'Combien coûte').includes(`3${FINE}800${NBSP}FCFA, 6${FINE}500${NBSP}FCFA, 12${FINE}000${NBSP}FCFA ou 20${FINE}000${NBSP}FCFA`));
    assert.ok(reponse('accueil', 'Combien coûte').includes(`12${FINE}000${NBSP}FCFA (Confort, 100${NBSP}Go)`));
    assert.ok(reponse('aide', 'Quelle est la taille').includes(`1${NBSP}Go avec Impulsion, 2${NBSP}Go avec Essentiel, 4${NBSP}Go avec Confort, 5${NBSP}Go avec Elite`));
    assert.ok(c.documents.confidentialite.contactHtml.includes(`mailto:${SUPPORT}`), 'adresse par défaut');
    assert.strictEqual(c.reglages.supportEmail, SUPPORT);
    assert.strictEqual(c.reglages.achatOuvert, false);
  });

  await test('applications : versions lues dans les fiches des workflows', async () => {
    const { applications } = await frais();
    assert.strictEqual(applications.android.version, '1.0.0-33');
    assert.strictEqual(applications.android.principal.chemin, '/android/fichiers/AlanyaBox-1.0.0-33-arm64.apk');
    assert.strictEqual(applications.android.secours.fichier, 'AlanyaBox-1.0.0-33.apk');
    assert.strictEqual(applications.pc.version, '1.5.0');
    assert.strictEqual(applications.pc.windows.chemin, '/coffre/files/AlanyaCoffre-Setup-1.5.0.exe');
    assert.strictEqual(applications.pc.deb, null);
  });

  await test('GET /api/site/contenu : 200 avec ETag, puis 304', async () => {
    const express = require('express');
    const app = express();
    app.use('/api/site', require('../../routes/site'));
    const serveur = app.listen(0);
    try {
      const { port } = serveur.address();
      invaliderContenu();
      const a = await obtenir(port);
      assert.strictEqual(a.statut, 200);
      assert.match(a.etag, /^"[0-9a-f]{32}"$/);
      assert.strictEqual(JSON.parse(a.corps).schema, 1);
      invaliderContenu();
      const b = await obtenir(port, { 'If-None-Match': a.etag });
      assert.strictEqual(b.statut, 304, 'contenu inchangé, même ETag après reconstruction');
      assert.strictEqual(b.corps, '');
    } finally {
      serveur.close();
    }
  });

  await test('réglages : vérifiés, écrits ensemble ou pas du tout', async () => {
    await refuse(site.ecrireReglages({ support_email: 'pas une adresse' }, 10), 'SITE_REGLAGE_INVALIDE');
    await refuse(site.ecrireReglages({ inconnu: 'x' }, 10), 'SITE_REGLAGE_INCONNU');
    await refuse(site.ecrireReglages({ support_email: 'aide@exemple.com', lien_play: 'http://exemple.com' }, 10), 'SITE_REGLAGE_INVALIDE');
    assert.strictEqual((await frais()).reglages.supportEmail, SUPPORT, 'rien d\'écrit au refus');
    const etagAvant = (await contenuPublic()).etag;
    const r = await site.ecrireReglages({ support_email: ' Aide@Exemple.com ', achat_ouvert: true }, 10);
    assert.strictEqual(r.find((x) => x.cle === 'support_email').valeur, 'aide@exemple.com');
    const c = (await contenuPublic()).contenu; // le back-office a vidé le cache
    assert.strictEqual(c.reglages.supportEmail, 'aide@exemple.com');
    assert.strictEqual(c.reglages.achatOuvert, true);
    assert.ok(c.documents.conditions.contactHtml.includes('mailto:aide@exemple.com'));
    assert.notStrictEqual((await contenuPublic()).etag, etagAvant);
  });

  await test('questions : refus d\'un texte cassé, création, masquage, ancre unique, suppression', async () => {
    await refuse(site.creerQuestion({ page: 'aide', question: 'Sans thème ?', reponse: 'Oui.' }, 10), 'SITE_CHAMP_INVALIDE');
    await refuse(site.creerQuestion({ page: 'blog', question: 'Page ?', reponse: 'Non.' }, 10), 'SITE_CHAMP_INVALIDE');
    await refuse(site.creerQuestion({ page: 'offres', question: 'Lien ?', reponse: '[ici](javascript:alert(1))' }, 10), 'SITE_TEXTE_INVALIDE');
    await refuse(site.creerQuestion({ page: 'offres', question: 'Jeton ?', reponse: 'Voir {inconnu}.' }, 10), 'SITE_TEXTE_INVALIDE');
    const q = await site.creerQuestion({
      page: 'offres', theme: 'demarrer', question: 'Puis-je offrir une offre ?', reponse: 'Oui : saisissez l\'ID AlanyaBox du bénéficiaire. Questions : {support}.', ordre: 70,
    }, 10);
    assert.strictEqual(q.theme, null, 'hors de l\'aide, pas de thème');
    let c = await frais();
    assert.strictEqual(c.questions.offres.at(-1).question, 'Puis-je offrir une offre ?');
    assert.ok(c.questions.offres.at(-1).reponseHtml.includes('mailto:aide@exemple.com'));
    await site.modifierQuestion(q.id, { publiee: false }, 11);
    c = await frais();
    assert.strictEqual(c.questions.offres.length, 6, 'masquée');
    await refuse(site.modifierQuestion(q.id, { page: 'aide', theme: 'compte', ancre: 'supprimer' }, 10), 'SITE_ANCRE_PRISE');
    await site.modifierQuestion(q.id, { page: 'aide', theme: 'compte', ancre: 'offrir', publiee: true }, 10);
    c = await frais();
    assert.ok(c.questions.aide.find((t) => t.cle === 'compte').questions.some((x) => x.ancre === 'offrir'));
    await site.supprimerQuestion(q.id);
    await refuse(site.supprimerQuestion(q.id), 'SITE_QUESTION_INTROUVABLE');
    await refuse(site.modifierQuestion(99999, { publiee: false }, 10), 'SITE_QUESTION_INTROUVABLE');
  });

  await test('thèmes : icône de la planche, titre rendu', async () => {
    await refuse(site.modifierTheme('demarrer', { icone: 'licorne' }), 'SITE_CHAMP_INVALIDE');
    await site.modifierTheme('demarrer', { titre: 'Bien démarrer', ordre: 5 });
    assert.strictEqual((await frais()).questions.aide[0].titre, 'Bien démarrer');
    await refuse(site.modifierTheme('inconnu', { titre: 'x' }), 'SITE_THEME_INTROUVABLE');
  });

  await test('documents : brouillon, publication, historique intact', async () => {
    const etat = await site.etatAdmin();
    const conditions = etat.documents.find((d) => d.cle === 'conditions');
    assert.strictEqual(conditions.versionPubliee, 1);
    assert.strictEqual(conditions.brouillon, null);
    const v1 = await site.lireVersion('conditions', 1);
    await refuse(site.publier('conditions', {}, 10), 'SITE_SANS_BROUILLON');
    await refuse(site.enregistrerBrouillon('conditions', { ...v1, sousTitre: v1.sousTitre, contenu: `${v1.contenu}\n\n## Bis {#paiement}` }, 10), 'SITE_TEXTE_INVALIDE');
    await refuse(site.enregistrerBrouillon('inconnu', { titre: 'Titre', contenu: 'x' }, 10), 'SITE_DOCUMENT_INTROUVABLE');
    const nouveau = v1.contenu.replace('## 6. Paiement et code d\'activation {#paiement}', '## 6. Paiement {#paiement}');
    assert.notStrictEqual(nouveau, v1.contenu);
    await site.enregistrerBrouillon('conditions', { titre: v1.titre, sousTitre: v1.sousTitre, contenu: nouveau, contact: v1.contact }, 11);
    assert.strictEqual((await frais()).documents.conditions.version, 1, 'le brouillon ne se voit pas');
    const { numero } = await site.publier('conditions', { note: 'Achat lié au compte' }, 10);
    assert.strictEqual(numero, 2);
    const c = await frais();
    assert.strictEqual(c.documents.conditions.version, 2);
    assert.ok(c.documents.conditions.html.includes('<h2 id="paiement">6. Paiement</h2>'));
    assert.notStrictEqual(c.documents.conditions.publieLe, '2026-12-31T12:00:00.000Z', 'date de la version 2, pas de la 1');
    const ancienne = await site.lireVersion('conditions', 1);
    assert.strictEqual(ancienne.contenu, v1.contenu, 'la version 1 ne bouge pas');
    assert.ok(ancienne.rendu.html.includes('6. Paiement et code d\'activation'));
    const apres = (await site.etatAdmin()).documents.find((d) => d.cle === 'conditions');
    assert.deepStrictEqual(apres.versions.map((v) => v.numero), [2, 1]);
    assert.strictEqual(apres.versions[0].note, 'Achat lié au compte');
    assert.strictEqual(apres.brouillon, null);
  });

  await test('deux publications simultanées : un seul numéro, l\'autre sans brouillon', async () => {
    const v2 = await site.lireVersion('licences', 1);
    await site.enregistrerBrouillon('licences', { titre: v2.titre, sousTitre: v2.sousTitre, contenu: `${v2.contenu}\n\nAjout.`, contact: v2.contact }, 10);
    const issues = await Promise.allSettled([
      site.publier('licences', {}, 10),
      site.publier('licences', {}, 11),
    ]);
    const reussies = issues.filter((i) => i.status === 'fulfilled');
    assert.strictEqual(reussies.length, 1, JSON.stringify(issues.map((i) => i.reason?.code ?? i.value)));
    assert.strictEqual(reussies[0].value.numero, 2);
    assert.strictEqual(issues.find((i) => i.status === 'rejected').reason.code, 'SITE_SANS_BROUILLON');
  });

  await test('abandonner un brouillon', async () => {
    const v = await site.lireVersion('confidentialite', 1);
    await site.enregistrerBrouillon('confidentialite', { titre: v.titre, sousTitre: v.sousTitre, contenu: v.contenu, contact: v.contact }, 10);
    await site.abandonnerBrouillon('confidentialite');
    const d = (await site.etatAdmin()).documents.find((x) => x.cle === 'confidentialite');
    assert.strictEqual(d.brouillon, null);
    assert.strictEqual(d.versionPubliee, 1);
  });

  await test('aperçu : le HTML du site et les erreurs', async () => {
    const a = await site.apercu({ texte: 'Écrire à {support}, voir [la page](offres).' });
    assert.deepStrictEqual(a.erreurs, []);
    assert.ok(a.html.includes('<a href="/offres">'));
    const b = await site.apercu({ texte: '[x](javascript:alert(1)) {inconnu}' });
    assert.strictEqual(b.erreurs.length, 2);
    const d = await site.apercu({ type: 'document', document: { titre: 'Essai', sousTitre: 'Mise à jour : {maj}', contenu: 'Chapeau.\n\n## Un {#un}\n\nTexte.' } });
    assert.deepStrictEqual(d.erreurs, []);
    assert.strictEqual(d.rendu.sections[0].ancre, 'un');
  });

  await pool.end();
  fs.rmSync(dossierFichiers, { recursive: true, force: true });
  if (!process.exitCode) console.log(`✓ contenu du site (base réelle) : ${ok} tests`);
})().catch(async (e) => {
  console.error(e);
  process.exitCode = 1;
  await pool.end().catch(() => {});
});
