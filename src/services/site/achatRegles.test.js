/**
 * Règles de l'achat sur le site — `node src/services/site/achatRegles.test.js`.
 */
const assert = require('assert');
const {
  REF, nouvelleReference, referenceValide, idCandidats, masquerNom, emailRecu,
  statutPublic, motifPublic, fournisseurSite, refusAchat, achatPossible, argentReelSite,
  adressesAchat, pageRetour,
} = require('./achatRegles');
const { adresseVisiteur } = require('../../middleware/siteAchatLimiter');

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

test('référence : AB et 18 symboles de Crockford, jamais deux fois la même', () => {
  const vues = new Set();
  for (let i = 0; i < 2000; i++) {
    const r = nouvelleReference();
    assert.ok(REF.test(r), r);
    assert.strictEqual(r.length, 20);
    assert.ok(!/[ILOU]/.test(r.slice(2)), r);
    vues.add(r);
  }
  assert.strictEqual(vues.size, 2000);
  // Déterministe pour des octets donnés : tous les bits comptent.
  assert.strictEqual(nouvelleReference(Buffer.alloc(12)), `AB${'0'.repeat(18)}`);
  assert.strictEqual(nouvelleReference(Buffer.alloc(12, 0xff)), `AB${'Z'.repeat(18)}`);
});

test('référence : forme vérifiée avant toute lecture en base', () => {
  assert.ok(referenceValide(nouvelleReference()));
  for (const r of ['', 'AB', 'ab0000000000000000000', `AB${'0'.repeat(17)}`, `AB${'0'.repeat(19)}`,
    `AB${'I'.repeat(18)}`, `XY${'0'.repeat(18)}`, "AB000000000000000' OR 1", null, 42]) {
    assert.strictEqual(referenceValide(r), false, String(r));
  }
});

test('ID : chiffres seulement, comme à la connexion', () => {
  assert.deepStrictEqual(idCandidats('12 34 56 78'), ['12345678']);
  assert.deepStrictEqual(idCandidats(' 12-34-56-78 '), ['12345678']);
  assert.deepStrictEqual(idCandidats(12345678), ['12345678']);
  assert.deepStrictEqual(idCandidats('123'), ['123'], 'ID court (3 chiffres)');
  for (const v of ['', '12', 'abc', '1'.repeat(14), null, undefined]) {
    assert.deepStrictEqual(idCandidats(v), [], String(v));
  }
});

test('ID : un ancien ID complété de zéros à l\'affichage est retrouvé', () => {
  assert.deepStrictEqual(idCandidats('00 12 34 56'), ['00123456', '0123456', '123456']);
  assert.deepStrictEqual(idCandidats('01234567'), ['01234567', '1234567']);
  assert.deepStrictEqual(idCandidats('000 12345'), ['00012345', '0012345', '012345', '12345']);
});

test('nom masqué : de quoi reconnaître un proche, pas plus', () => {
  assert.strictEqual(masquerNom('Chris Manuel'), 'Ch*** M***.');
  assert.strictEqual(masquerNom('  Chris   Manuel  '), 'Ch*** M***.');
  assert.strictEqual(masquerNom('Jean Paul Mbarga'), 'Je*** M***.', 'les mots du milieu ne paraissent pas');
  assert.strictEqual(masquerNom('Chris'), 'Ch***');
  assert.strictEqual(masquerNom('Ali'), 'A***', 'un nom court ne garde qu\'une lettre');
  assert.strictEqual(masquerNom('Éloïse Ngo'), 'Él*** N***.');
  assert.strictEqual(masquerNom('😀😀😀😀 Zo'), '😀😀*** Z***.', 'caractères hors du plan de base');
  assert.strictEqual(masquerNom(''), null);
  assert.strictEqual(masquerNom(null), null);
});

test('e-mail du reçu : facultatif, vérifié s\'il est donné', () => {
  assert.deepStrictEqual(emailRecu(undefined), { ok: true, email: null });
  assert.deepStrictEqual(emailRecu('  '), { ok: true, email: null });
  assert.deepStrictEqual(emailRecu(' Ami@Exemple.CM '), { ok: true, email: 'ami@exemple.cm' });
  for (const v of ['ami', 'ami@', 'ami@exemple', 'a b@exemple.cm', '<a@b.cm>', 42, {}, `${'a'.repeat(250)}@b.cm`]) {
    assert.strictEqual(emailRecu(v).ok, false, String(v));
  }
});

test('statut et motif montrés à l\'acheteur', () => {
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(statutPublic),
    ['en_attente', 'en_attente', 'reussi', 'echoue', 'expire', 'rembourse']);
  assert.strictEqual(motifPublic('INSUFFICIENT_FUNDS'), 'Solde insuffisant : rien n\'a été débité.');
  assert.strictEqual(motifPublic('PROVIDER_FAILED'), 'Le paiement n\'a pas abouti.');
  assert.strictEqual(motifPublic(null), 'Le paiement n\'a pas abouti.');
});

test('fournisseur : CinetPay dès que ses deux clés sont posées', () => {
  assert.strictEqual(fournisseurSite({}), 'simulated');
  assert.strictEqual(fournisseurSite({ CINETPAY_API_KEY: 'sk_test_x' }), 'simulated');
  assert.strictEqual(fournisseurSite({ CINETPAY_API_KEY: 'sk_test_x', CINETPAY_API_PASSWORD: ' ' }), 'simulated');
  assert.strictEqual(fournisseurSite({ CINETPAY_API_KEY: 'sk_test_x', CINETPAY_API_PASSWORD: 'p' }), 'cinetpay');
});

test('argent réel : clé de production ET adresse de production', () => {
  const cinetpay = require('../payments/providers/cinetpay');
  assert.strictEqual(argentReelSite(cinetpay, {}), false);
  assert.strictEqual(argentReelSite(cinetpay, { CINETPAY_API_KEY: 'sk_test_x', CINETPAY_API_PASSWORD: 'p' }), false);
  assert.strictEqual(argentReelSite(cinetpay, { CINETPAY_API_KEY: 'sk_live_x', CINETPAY_API_PASSWORD: 'p' }), true);
  assert.strictEqual(argentReelSite(cinetpay, {
    CINETPAY_API_KEY: 'sk_live_x', CINETPAY_API_PASSWORD: 'p', CINETPAY_BASE_URL: 'https://api.cinetpay.net',
  }), false, 'clé de production vers le bac à sable');
});

test('ouverture : fermé pour tous sauf les testeurs ; en production, argent réel exigé', () => {
  const prod = { NODE_ENV: 'production' };
  const dev = { NODE_ENV: 'development' };
  assert.strictEqual(refusAchat({ ouvert: false, testeur: false, argentReel: true }, prod), 'ACHAT_FERME');
  assert.strictEqual(refusAchat({ ouvert: false, testeur: false, argentReel: false }, dev), 'ACHAT_FERME');
  assert.strictEqual(refusAchat({ ouvert: true, testeur: false, argentReel: false }, prod), 'ACHAT_INDISPONIBLE',
    'le simulateur ou le bac à sable ne vendent rien en production');
  assert.strictEqual(refusAchat({ ouvert: true, testeur: false, argentReel: true }, prod), null);
  assert.strictEqual(refusAchat({ ouvert: true, testeur: false, argentReel: false }, dev), null);
  assert.strictEqual(refusAchat({ ouvert: false, testeur: true, argentReel: false }, prod), null,
    'un testeur essaie le parcours en production, achat fermé');
  assert.strictEqual(achatPossible({ argentReel: false }, prod), false);
  assert.strictEqual(achatPossible({ argentReel: false }, dev), true);
});

test('adresses : tout passe par le site, 120 caractères au plus pour CinetPay', () => {
  const ref = nouvelleReference();
  const a = adressesAchat(ref, 'cinetpay', { SITE_PUBLIC_URL: 'https://alanyabox.com/' });
  assert.strictEqual(a.retour, `https://alanyabox.com/api/site/achats/${ref}/retour`);
  assert.strictEqual(a.notification, 'https://alanyabox.com/api/payments/webhook/cinetpay');
  assert.strictEqual(a.page, `https://alanyabox.com/paiement?ref=${ref}`);
  for (const u of [a.retour, a.notification]) assert.ok(u.length <= 120, u);
  assert.strictEqual(pageRetour('pas une référence', {}), 'https://alanyabox.com/paiement');
});

test('adresse du visiteur : l\'en-tête du relais ne compte qu\'avec le secret', () => {
  const secret = 's'.repeat(40);
  const req = (h, ip = '10.0.0.9') => ({ ip, get: (n) => h[n.toLowerCase()] });
  const env = { SITE_RELAY_SECRET: secret };
  assert.strictEqual(adresseVisiteur(req({ 'x-site-relay': secret, 'x-site-client-ip': '41.202.1.2' }), env), '41.202.1.2');
  assert.strictEqual(adresseVisiteur(req({ 'x-site-relay': 'faux', 'x-site-client-ip': '41.202.1.2' }), env), '10.0.0.9');
  assert.strictEqual(adresseVisiteur(req({ 'x-site-client-ip': '41.202.1.2' }), env), '10.0.0.9', 'sans secret');
  assert.strictEqual(adresseVisiteur(req({ 'x-site-relay': secret, 'x-site-client-ip': 'pas une ip' }), env), '10.0.0.9');
  assert.strictEqual(adresseVisiteur(req({ 'x-site-relay': 'court', 'x-site-client-ip': '41.202.1.2' }), { SITE_RELAY_SECRET: 'court' }),
    '10.0.0.9', 'un secret de moins de 32 caractères ne vaut rien');
  assert.strictEqual(adresseVisiteur(req({ 'x-site-relay': secret, 'x-site-client-ip': '2c0f:f5c0::1' }), env), '2c0f:f5c0::1');
});

if (!process.exitCode) console.log(`✓ achat du site, règles : ${ok} tests`);
