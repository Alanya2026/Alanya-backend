/**
 * Contenu du site, sans base — `node src/services/site/contenuSite.test.js`.
 * Les formats affichés sur le site (prix, tailles, dates) et la vérification
 * des réglages. Le parcours complet est dans site.db.test.js.
 */
const assert = require('assert');
const { taille, prix, enumerer, dateFr, jetonsDe, offrePayante } = require('./contenuSite');
const { normaliser } = require('./reglages');

let ok = 0;
const test = (nom, fn) => {
  try {
    fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.message}`);
    process.exitCode = 1;
  }
};

const Gio = 1024 ** 3;
const Mio = 1024 ** 2;

test('tailles', () => {
  assert.strictEqual(taille(Gio), '1 Go');
  assert.strictEqual(taille(25 * Gio), '25 Go');
  assert.strictEqual(taille(1.5 * Gio), '1,5 Go');
  assert.strictEqual(taille(300 * Mio), '300 Mo');
  assert.strictEqual(taille(null), null);
  assert.strictEqual(taille(0), null);
});

test('prix en FCFA', () => {
  assert.strictEqual(prix(3800), '3 800 FCFA');
  assert.strictEqual(prix(20000, 'XOF'), '20 000 FCFA');
  assert.strictEqual(prix(1000000), '1 000 000 FCFA');
  assert.strictEqual(prix(500, 'EUR'), '500 EUR');
});

test('énumération à la française', () => {
  assert.strictEqual(enumerer(['a']), 'a');
  assert.strictEqual(enumerer(['a', 'b']), 'a ou b');
  assert.strictEqual(enumerer(['a', 'b', 'c']), 'a, b ou c');
  assert.strictEqual(enumerer([]), '');
});

test('date de mise à jour, heure du Cameroun', () => {
  assert.strictEqual(dateFr('2026-12-31T12:00:00Z'), '31 décembre 2026');
  // 23 h 30 UTC le 31/12 : déjà le 1er janvier à Douala (UTC+1).
  assert.strictEqual(dateFr('2026-12-31T23:30:00Z'), '1 janvier 2027');
});

test('jetons : l\'adresse est échappée, les offres sans taille sont omises', () => {
  const j = jetonsDe({
    reglages: { support_email: 'a&b@exemple.com' },
    offres: {
      decouverte: { nom: 'Découverte', fichierMax: 300 * Mio },
      payantes: [
        { nom: 'Impulsion', prix: 3800, devise: 'XAF', octets: 25 * Gio, fichierMax: Gio },
        { nom: 'Sans taille', prix: 5000, devise: 'XAF', octets: null, fichierMax: null },
      ],
    },
  });
  assert.strictEqual(j.support.html, '<a href="mailto:a&amp;b@exemple.com">a&amp;b@exemple.com</a>');
  assert.strictEqual(j.tailles_max.texte, '300 Mo avec Découverte, 1 Go avec Impulsion');
  assert.strictEqual(j.prix_offres.texte, '3 800 FCFA (Impulsion, 25 Go) ou 5 000 FCFA (Sans taille)');
});

test('offre payante : marques du back-office, et toujours un espace et une taille de fichier', () => {
  const coffre = { baseQuotaBytes: Gio, maxFileBytes: 300 * Mio, maxFileBytesPlus: 2 * Gio };
  const plan = {
    code: 'confort_annuel', name_i18n: { fr: 'Confort' }, price_amount: 12000, currency: 'XAF', duration_months: 12,
    safebox_bytes: 100 * Gio, safebox_max_file_bytes: 4 * Gio, is_featured: 0, is_recommended: 1, features: ['hd', 'send'],
  };
  assert.deepStrictEqual(offrePayante(plan, coffre), {
    code: 'confort_annuel', nom: 'Confort', prix: 12000, devise: 'XAF', mois: 12,
    octets: 100 * Gio, fichierMax: 4 * Gio, vedette: false, recommandee: true, fonctions: ['hd', 'send'],
  });
  // Champs vidés dans le back-office : le site (rendu.py) refuserait null et
  // garderait ses anciennes pages. Ce que le coffre accorde vraiment, à la place.
  const vide = offrePayante({ ...plan, safebox_bytes: null, safebox_max_file_bytes: null }, coffre);
  assert.strictEqual(vide.octets, Gio, 'l\'espace de base');
  assert.strictEqual(vide.fichierMax, 2 * Gio, 'la taille « avec abonnement » des réglages du coffre');
  assert.strictEqual(offrePayante({ ...plan, safebox_max_file_bytes: null }, { ...coffre, maxFileBytesPlus: 0 }).fichierMax, 300 * Mio);
});

test('réglages : types vérifiés', () => {
  assert.strictEqual(normaliser('support_email', ' Aide@Exemple.COM '), 'aide@exemple.com');
  assert.strictEqual(normaliser('achat_ouvert', true), '1');
  assert.strictEqual(normaliser('achat_ouvert', 0), '0');
  assert.strictEqual(normaliser('lien_play', ''), '');
  assert.strictEqual(normaliser('lien_play', 'https://play.google.com/store/apps/details?id=com.alanyabox.com'),
    'https://play.google.com/store/apps/details?id=com.alanyabox.com');
  const refus = (cle, v, code) => assert.throws(() => normaliser(cle, v), (e) => e.code === code, `${cle}=${v}`);
  refus('support_email', 'pas-une-adresse', 'SITE_REGLAGE_INVALIDE');
  refus('support_email', 42, 'SITE_REGLAGE_INVALIDE');
  refus('achat_ouvert', 'oui', 'SITE_REGLAGE_INVALIDE');
  refus('lien_play', 'http://exemple.com', 'SITE_REGLAGE_INVALIDE');
  refus('lien_play', 'javascript:alert(1)', 'SITE_REGLAGE_INVALIDE');
  refus('lien_play', 'https://exemple.com/"x', 'SITE_REGLAGE_INVALIDE');
  refus('inconnu', 'x', 'SITE_REGLAGE_INCONNU');
});

if (!process.exitCode) console.log(`✓ contenu du site : ${ok} tests`);
