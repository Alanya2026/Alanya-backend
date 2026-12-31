const assert = require('assert');
const { guardDisplayNames, isReservedBrand } = require('./displayNameGuard');
const { ACCOUNT_TYPE } = require('../constants/accountTypes');

assert.strictEqual(isReservedBrand('alanya'), true);
assert.strictEqual(isReservedBrand('alanya support'), true);

const blocked = guardDisplayNames({ nom: 'Alanya', pseudo: 'user', accountType: ACCOUNT_TYPE.PERSONNEL });
assert.strictEqual(blocked.ok, false);

const official = guardDisplayNames({
  nom: 'Alanya',
  pseudo: 'Alanya News',
  accountType: ACCOUNT_TYPE.OFFICIEL,
  allowOfficialBrandName: true,
});
assert.strictEqual(official.ok, true);

const ok = guardDisplayNames({ nom: 'Chris', pseudo: 'chris42', accountType: 0 });
assert.strictEqual(ok.ok, true);

// ── AlanyaBox (31/12/2026) : le nouveau nom, réservé comme l'ancien ──
const { normalizeForGuard } = require('./displayNameGuard');
for (const nom of ['AlanyaBox', 'alanyabox', 'Alanya Box', 'ALANYA  BOX', 'AlanyaBox Support',
  'AlanyaBox News Cameroun', 'AlanyaBоx' /* о cyrillique */, 'ＡｌａｎｙａＢｏｘ' /* pleine chasse */]) {
  assert.strictEqual(isReservedBrand(normalizeForGuard(nom)), true, `« ${nom} » doit être réservé`);
  const refus = guardDisplayNames({ nom, pseudo: 'user', accountType: ACCOUNT_TYPE.PERSONNEL });
  assert.strictEqual(refus.ok, false, `« ${nom} » refusé à un compte personnel`);
  assert.strictEqual(refus.code, 'RESERVED_BRAND_NAME');
}
const pseudoPris = guardDisplayNames({ nom: 'Chris', pseudo: 'alanyabox', accountType: ACCOUNT_TYPE.PERSONNEL });
assert.strictEqual(pseudoPris.ok, false, 'le pseudo aussi');
assert.strictEqual(pseudoPris.field, 'pseudo');

const officielBox = guardDisplayNames({
  nom: 'AlanyaBox',
  pseudo: 'AlanyaBox News',
  accountType: ACCOUNT_TYPE.OFFICIEL,
});
assert.strictEqual(officielBox.ok, true, 'le compte officiel peut s\'appeler AlanyaBox');

// Un nom qui ne fait que contenir la marque reste libre, comme avant.
for (const nom of ['Fan de AlanyaBox', 'Alanyaboxeur', 'Boxe Alanya']) {
  assert.strictEqual(guardDisplayNames({ nom, pseudo: 'user', accountType: 0 }).ok, true, `« ${nom} » libre`);
}

console.log('displayNameGuard.test.js OK');
