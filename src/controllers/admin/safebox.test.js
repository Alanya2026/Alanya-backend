/**
 * `node src/controllers/admin/safebox.test.js` — validation des réglages du
 * coffre-fort saisis dans l'admin, sans base.
 */

const assert = require('assert');
const { parseSafeboxSettingsPatch: lire } = require('./safebox');

const Gio = 1024 ** 3;
let ok = 0;
const test = (nom, fn) => {
  try {
    fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};

test('valeurs normales, nombres ou chaînes de chiffres', () => {
  const r = lire({ base_quota_bytes: 10 * Gio, max_file_bytes: String(Gio), max_depth: 5 });
  assert.deepStrictEqual(r, { ok: true, value: { base_quota_bytes: 10 * Gio, max_file_bytes: Gio, max_depth: 5 } });
});

test('hors bornes ou mal typées : refusées', () => {
  for (const corps of [
    { base_quota_bytes: -1 },
    { max_depth: 0 },
    { max_depth: 21 },
    { max_folders: 1.5 },
    { max_depth: 'trois' },
    { max_file_bytes: 10 }, // moins d'1 Mio
  ]) {
    assert.strictEqual(lire(corps).ok, false, JSON.stringify(corps));
  }
});

test('taille Plus jamais plus petite que la taille standard', () => {
  assert.strictEqual(lire({ max_file_bytes: 2 * Gio, max_file_bytes_plus: Gio }).ok, false);
  assert.strictEqual(lire({ max_file_bytes: Gio, max_file_bytes_plus: 2 * Gio }).ok, true);
});

test('extensions : familles connues, minuscules, sans point, sans doublon ; null = celles du code', () => {
  const r = lire({ extensions: { photos: ['.JPG', 'png', 'jpg'] } });
  assert.deepStrictEqual(r.value.extensions, { photos: ['jpg', 'png'] });
  assert.deepStrictEqual(lire({ extensions: null }).value, { extensions: null });
  // Albums et Partager sont des dossiers, pas des types de fichiers (24/10/2026).
  assert.strictEqual(lire({ extensions: { albums: ['jpg'] } }).ok, false);
  assert.strictEqual(lire({ extensions: { partager: ['jpg'] } }).ok, false);
  assert.strictEqual(lire({ extensions: { photos: ['j p g'] } }).ok, false);
  assert.strictEqual(lire({ extensions: ['jpg'] }).ok, false);
});

test('budget de sortie : 0 = sans limite, bornes, Plus jamais sous le gratuit', () => {
  const r = lire({ egress_file_factor: 0, egress_file_floor_bytes: 2 * Gio, egress_sender_daily_bytes: 10 * Gio });
  assert.deepStrictEqual(r.value, { egress_file_factor: 0, egress_file_floor_bytes: 2 * Gio, egress_sender_daily_bytes: 10 * Gio });
  assert.strictEqual(lire({ egress_file_factor: -1 }).ok, false);
  assert.strictEqual(lire({ egress_file_factor: 1001 }).ok, false);
  assert.strictEqual(lire({ egress_sender_daily_bytes: 20 * Gio, egress_sender_daily_bytes_plus: 10 * Gio }).ok, false);
  // 0 (sans limite) d'un côté : pas de comparaison.
  assert.strictEqual(lire({ egress_sender_daily_bytes: 0, egress_sender_daily_bytes_plus: 10 * Gio }).ok, true);
  assert.strictEqual(lire({ egress_sender_daily_bytes: 10 * Gio, egress_sender_daily_bytes_plus: 0 }).ok, true);
});

test('fournisseur : mega, r2 ou split ; part de Cloudflare 0 à 100 ; plafonds ≥ 0', () => {
  assert.deepStrictEqual(lire({ storage_mode: 'split', storage_r2_percent: 30 }).value, { storage_mode: 'split', storage_r2_percent: 30 });
  assert.deepStrictEqual(lire({ storage_r2_cap_bytes: 0 }).value, { storage_r2_cap_bytes: 0 });
  assert.strictEqual(lire({ storage_mode: 'backblaze' }).ok, false);
  assert.strictEqual(lire({ storage_r2_percent: 101 }).ok, false);
  assert.strictEqual(lire({ storage_mega_cap_bytes: -1 }).ok, false);
});

test('limite du mois (0 à 100 fois l\'espace) et téléchargements par partage (0 à 1 000)', () => {
  assert.deepStrictEqual(lire({ egress_monthly_factor: 3, share_downloads_per_day: '3' }).value,
    { egress_monthly_factor: 3, share_downloads_per_day: 3 });
  assert.strictEqual(lire({ egress_monthly_factor: 0 }).ok, true, '0 = sans limite');
  assert.strictEqual(lire({ egress_monthly_factor: 101 }).ok, false);
  assert.strictEqual(lire({ share_downloads_per_day: 0 }).ok, true);
  assert.strictEqual(lire({ share_downloads_per_day: 1001 }).ok, false);
  assert.strictEqual(lire({ share_downloads_per_day: 2.5 }).ok, false);
});

test('rien à modifier : refusé', () => {
  assert.strictEqual(lire({}).ok, false);
  assert.strictEqual(lire({ inconnu: 3 }).ok, false);
});

console.log(`admin/safebox : ${ok} tests passés`);
