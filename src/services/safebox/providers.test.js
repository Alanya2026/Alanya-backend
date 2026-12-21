/**
 * Choix du fournisseur des nouveaux fichiers du coffre — règles pures.
 * `node src/services/safebox/providers.test.js` (fait partie de `npm run test:safebox`).
 */

const assert = require('assert');
const { accountSlot, preferredProvider, chooseProvider, needsUsage } = require('./providers');
const { normalize } = require('./settings');

const Gio = 1024 ** 3;
let ok = 0;
const test = (nom, fn) => {
  try {
    fn();
    ok += 1;
    console.log(`  ✓ ${nom}`);
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};
const reglages = (r) => normalize(r);

test('par défaut (sans la migration 121) : tout chez MEGA', () => {
  const s = reglages({});
  assert.strictEqual(s.storageMode, 'mega');
  assert.strictEqual(chooseProvider({ alanyaID: 1, addBytes: 10, settings: s, r2Ready: true }), 'mega');
});

test('Cloudflare sans ses clés : jamais choisi, quel que soit le réglage', () => {
  for (const mode of ['r2', 'split']) {
    const s = reglages({ storage_mode: mode, storage_r2_percent: 100 });
    for (let id = 1; id <= 50; id += 1) {
      assert.strictEqual(chooseProvider({ alanyaID: id, addBytes: 10, settings: s, r2Ready: false }), 'mega');
    }
  }
});

test('tout chez Cloudflare quand il est configuré', () => {
  const s = reglages({ storage_mode: 'r2' });
  assert.strictEqual(chooseProvider({ alanyaID: 7, addBytes: 10, settings: s, r2Ready: true }), 'r2');
});

test('répartir : un compte reste toujours chez le même fournisseur', () => {
  const s = reglages({ storage_mode: 'split', storage_r2_percent: 50 });
  for (let id = 1; id <= 200; id += 1) {
    const a = preferredProvider(id, s, true);
    assert.strictEqual(preferredProvider(id, s, true), a);
    assert.strictEqual(a, accountSlot(id) < 50 ? 'r2' : 'mega');
  }
});

test('répartir : la part de Cloudflare suit le pourcentage', () => {
  const compter = (pct) => {
    const s = reglages({ storage_mode: 'split', storage_r2_percent: pct });
    let n = 0;
    for (let id = 1; id <= 5000; id += 1) if (preferredProvider(id, s, true) === 'r2') n += 1;
    return n / 5000;
  };
  assert.strictEqual(compter(0), 0);
  assert.strictEqual(compter(100), 1);
  assert.ok(Math.abs(compter(30) - 0.3) < 0.03, `≈ 30 % attendu, ${compter(30)}`);
});

test('plafond atteint : l\'autre fournisseur prend la main', () => {
  const s = reglages({ storage_mode: 'r2', storage_r2_cap_bytes: 10 * Gio });
  assert.ok(needsUsage(s));
  assert.strictEqual(chooseProvider({ alanyaID: 1, addBytes: Gio, settings: s, r2Ready: true, usage: { mega: 0, r2: 9 * Gio } }), 'r2');
  assert.strictEqual(chooseProvider({ alanyaID: 1, addBytes: Gio + 1, settings: s, r2Ready: true, usage: { mega: 0, r2: 9 * Gio } }), 'mega');
});

test('les deux pleins : refus 503 SAFEBOX_STORAGE_FULL', () => {
  const s = reglages({ storage_mode: 'mega', storage_mega_cap_bytes: Gio, storage_r2_cap_bytes: Gio });
  assert.throws(
    () => chooseProvider({ alanyaID: 1, addBytes: 10, settings: s, r2Ready: true, usage: { mega: Gio, r2: Gio } }),
    (e) => e.code === 'SAFEBOX_STORAGE_FULL' && e.status === 503,
  );
  // MEGA plein, Cloudflare non configuré : refus aussi, rien ne part chez Cloudflare.
  assert.throws(
    () => chooseProvider({ alanyaID: 1, addBytes: 10, settings: s, r2Ready: false, usage: { mega: Gio, r2: 0 } }),
    (e) => e.code === 'SAFEBOX_STORAGE_FULL',
  );
});

test('sans plafond, pas de lecture des volumes', () => {
  assert.strictEqual(needsUsage(reglages({ storage_mode: 'split' })), false);
});

console.log(`safebox/providers : ${ok} tests passés`);
