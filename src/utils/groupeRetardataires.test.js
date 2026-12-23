// Membres en retard d'un groupe chiffré : remplacement et émissions, sans base.
const assert = require('assert');
const { remplacement, emettreGroupeChiffre, TEXTE_REMPLACEMENT } = require('./groupeRetardataires');

// Le remplacement : texte en clair, ni média, ni citation, ni corps.
const msg = {
  msgID: 9, conversationID: 772, senderID: 10, type: 1, content: null,
  mediaUrl: '/uploads/a.jpg', mediaName: 'a.jpg', mediaThumb: 'xx', replyToID: 4,
  replyToContent: 'cité', enc_version: 1, encVersion: 1, isViewOnce: 1,
  body: { ct: 'c', nonce: 'n', cleVersion: 2 }, envelope: { appareilId: 1 },
};
const r = remplacement(msg);
assert.strictEqual(r.content, TEXTE_REMPLACEMENT);
assert.strictEqual(r.type, 0);
assert.strictEqual(r.mediaUrl, null);
assert.strictEqual(r.mediaThumb, null);
assert.strictEqual(r.replyToID, null);
assert.strictEqual(r.replyToContent, null);
assert.strictEqual(r.enc_version, 0);
assert.strictEqual(r.encVersion, 0);
assert.strictEqual(r.e2eeRemplace, 1);
assert.strictEqual(r.body, undefined);
assert.strictEqual(r.envelope, undefined);
assert.strictEqual(r.msgID, 9);
assert.strictEqual(msg.body.cleVersion, 2, 'le message d’origine n’est pas touché');

// Émissions : faux `io` qui note salons, exclusions et charges.
function fauxIo() {
  const vus = [];
  const op = (to = [], sauf = []) => ({
    to: (s) => op([...to, ...[].concat(s)], sauf),
    except: (s) => op(to, [...sauf, ...[].concat(s)]),
    emit: (ev, charge) => vus.push({ to, sauf, ev, charge }),
  });
  return { io: op(), vus };
}

// 10 a un appareil à jour (1) et un vieux ; 20 un appareil à jour (2) ; 30 aucun.
const prets = new Map([[1, 10], [2, 20]]);
{
  const { io, vus } = fauxIo();
  emettreGroupeChiffre(io, { comptes: [20, 30], prets, evenement: 'message:received', charge: msg });
  assert.strictEqual(vus.length, 2);
  assert.deepStrictEqual(vus[0].to, ['appareil_2'], 'le corps seulement aux appareils à jour des comptes visés');
  assert.ok(vus[0].charge.body);
  assert.deepStrictEqual(vus[1].to, ['user_20', 'user_30']);
  assert.deepStrictEqual(vus[1].sauf, ['appareil_2']);
  assert.strictEqual(vus[1].charge.content, TEXTE_REMPLACEMENT);
  assert.strictEqual(vus[1].charge.body, undefined);
}
{
  // L'expéditeur : ses seuls appareils, jamais ceux des destinataires.
  const { io, vus } = fauxIo();
  emettreGroupeChiffre(io, { comptes: [10], prets, evenement: 'message:sent', charge: msg });
  assert.deepStrictEqual(vus[0].to, ['appareil_1']);
  assert.deepStrictEqual(vus[1].to, ['user_10']);
  assert.deepStrictEqual(vus[1].sauf, ['appareil_1']);
}
{
  // Personne à jour : tout le monde reçoit le remplacement.
  const { io, vus } = fauxIo();
  emettreGroupeChiffre(io, { comptes: [30], prets, evenement: 'message:received', charge: msg });
  assert.strictEqual(vus.length, 1);
  assert.deepStrictEqual(vus[0].to, ['user_30']);
  assert.strictEqual(vus[0].charge.content, TEXTE_REMPLACEMENT);
}

console.log('groupeRetardataires.test.js : OK');
