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
// Membres en retard : ils n'empêchent plus l'activation par un membre prêt.
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1)], activateur: 1 }), null);
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1), app(20, 2, null)], activateur: 1 }), null);
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1), app(20, 2, 2)], activateur: 1 }), null);
// Celui qui active, lui, doit être prêt : c'est lui qui tire la clé.
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1)], activateur: 2 }), 'AUCUN_APPAREIL');
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1), app(20, 2, null)], activateur: 2 }), 'APPAREIL_SANS_CLES');
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1), app(20, 2, 2)], activateur: 2 }), 'CAPACITE_INSUFFISANTE');
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1), app(11, 1, 2), app(20, 2)], activateur: 1 }), 'CAPACITE_INSUFFISANTE');
// Sans activateur : au moins un membre prêt.
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1, 2)] }), 'CAPACITE_INSUFFISANTE');
assert.strictEqual(motifNonActivable({ membres, appareils: [app(10, 1, 2), app(20, 2)] }), null);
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

  // Ajout à un groupe chiffré : seuls les comptes dont TOUS les téléphones
  // lisent les groupes chiffrés entrent. Coffres ignorés (filtre SQL).
  const { comptesPasPretsPourGroupe } = require('./e2eeGroupe');
  const base = (convs, appareils) => ({
    execute: async (sql, [id]) => [convs[id] ? [convs[id]] : [], []],
    query: async (sql) => {
      const filtre = /a\.client <> 'coffre'/.test(sql);
      return [appareils.filter((a) => !filtre || a.client !== 'coffre'), []];
    },
  });
  const appareils = [
    { alanyaID: 1, capacite: 3 },
    { alanyaID: 2, capacite: 3 }, { alanyaID: 2, capacite: 2 }, // un vieux téléphone
    { alanyaID: 3, capacite: null },                             // jamais publié
    { alanyaID: 5, capacite: 3 }, { alanyaID: 5, capacite: null, client: 'coffre' },
  ];
  const convs = { 9: { isGroup: 1, e2ee_since: new Date() }, 8: { isGroup: 1, e2ee_since: null } };
  const c = base(convs, appareils);
  assert.deepStrictEqual(await comptesPasPretsPourGroupe(9, [1, 2, 3, 4, 5], c), [2, 3, 4],
    '4 : aucun téléphone ; 5 : son Coffre ne compte pas');
  assert.deepStrictEqual(await comptesPasPretsPourGroupe(8, [2, 3], c), [], 'groupe en clair : rien à vérifier');
  assert.deepStrictEqual(await comptesPasPretsPourGroupe(9, [], c), []);
  console.log('e2eeGroupe.test.js : OK');
})().catch((e) => { console.error(e); process.exit(1); });
