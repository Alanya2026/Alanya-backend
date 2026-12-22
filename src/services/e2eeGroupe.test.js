// Règles du chiffrement des groupes, sans base. Voir services/e2eeGroupe.js.
const assert = require('assert');
const { motifNonActivable, CAPACITE_GROUPES } = require('./e2eeGroupe');
const { normaliseChiffre, EnveloppeInvalide } = require('../utils/messageEnvelopes');

const membres = [{ alanyaID: 1, accountType: 0 }, { alanyaID: 2, accountType: 0 }];
const app = (id, alanyaID, capacite = CAPACITE_GROUPES) => ({ appareilId: id, alanyaID, identityKey: 'x', capacite });
const ok = [app(10, 1), app(20, 2)];

assert.strictEqual(motifNonActivable({ role: 1, membres, appareils: ok }), null);
assert.strictEqual(motifNonActivable({ role: 2, membres, appareils: ok }), null);
// Chiffrement automatique : un simple membre active aussi.
assert.strictEqual(motifNonActivable({ role: 0, membres, appareils: ok }), null);
assert.strictEqual(motifNonActivable({ role: 1, membres: membres.slice(0, 1), appareils: ok }), 'PAS_ASSEZ_DE_MEMBRES');
assert.strictEqual(motifNonActivable({ role: 1, membres, appareils: [app(10, 1)] }), 'AUCUN_APPAREIL');
assert.strictEqual(motifNonActivable({ role: 1, membres, appareils: [app(10, 1), app(20, 2, null)] }), 'APPAREIL_SANS_CLES');
assert.strictEqual(motifNonActivable({ role: 1, membres, appareils: [app(10, 1), app(20, 2, 2)] }), 'CAPACITE_INSUFFISANTE');
assert.strictEqual(motifNonActivable({
  role: 1, membres: [membres[0], { alanyaID: 2, accountType: 1 }], appareils: ok,
}), 'COMPTE_NON_PERSONNEL');

// Le corps de groupe : un seul chiffré, la version, aucune enveloppe.
const b64 = (n) => Buffer.alloc(n, 7).toString('base64');
const g = normaliseChiffre({ body: { ct: b64(120), nonce: b64(12), cleVersion: 3 } }, 55);
assert.deepStrictEqual(g.groupe, { version: 3 });
assert.strictEqual(g.enveloppes.length, 0);
assert.strictEqual(g.emetteurAppareilId, 55);

const refus = (data, emetteur = 55) => {
  try { normaliseChiffre(data, emetteur); } catch (e) {
    assert.ok(e instanceof EnveloppeInvalide); return e.code;
  }
  return null;
};
assert.strictEqual(refus({ body: { ct: b64(120), nonce: b64(12), cleVersion: 0 } }), 'E2EE_CLE_VERSION');
assert.strictEqual(refus({ body: { ct: b64(120), nonce: b64(11), cleVersion: 1 } }), 'E2EE_NONCE_TAILLE');
assert.strictEqual(refus({ body: { ct: '', nonce: b64(12), cleVersion: 1 } }), 'E2EE_CORPS_MANQUANT');
assert.strictEqual(refus({ body: { ct: b64(120), nonce: b64(12), cleVersion: 1 } }, null), 'E2EE_APPAREIL_INCONNU');
assert.strictEqual(refus({
  body: { ct: b64(120), nonce: b64(12), cleVersion: 1 },
  envelopes: [{ appareilId: 1, header: 'x', envType: 2, wrappedKey: b64(40) }],
}), 'E2EE_ENVELOPPE_TYPE');

// Qui distribue la clé aux autres : un administrateur, ou celui qui a créé
// une version (le membre qui a activé). Les autres, non.
(async () => {
  const { peutDistribuer } = require('./e2eeGroupe');
  const createurs = new Set([7]);
  const conn = { execute: async (sql, [, alanyaID]) => [createurs.has(alanyaID) ? [{ 1: 1 }] : [], []] };
  assert.strictEqual(await peutDistribuer(5, 3, 1, conn), true, 'administrateur');
  assert.strictEqual(await peutDistribuer(5, 7, 0, conn), true, 'membre qui a activé');
  assert.strictEqual(await peutDistribuer(5, 8, 0, conn), false, 'simple membre');
  console.log('e2eeGroupe.test.js : OK');
})().catch((e) => { console.error(e); process.exit(1); });
