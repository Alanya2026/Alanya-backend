/**
 * La file réduite au coffre-fort (gestionnaire du coffre, 22/12/2026) —
 * `node src/controllers/admin/reportsScope.test.js`. Sans base : seule la
 * clause WHERE est vérifiée.
 */
const assert = require('assert');
const { buildReportsWhere } = require('./reports');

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

test('la file complète ne filtre pas le type de message', () => {
  const { whereSql, params } = buildReportsWhere({});
  assert.strictEqual(whereSql, '');
  assert.deepStrictEqual(params, []);
});

test('la file du coffre ne garde que les cartes de partage (type 11), en premier', () => {
  const { whereSql, params } = buildReportsWhere({ state: 'open' }, { safeboxOnly: true });
  assert.ok(whereSql.startsWith('WHERE m.type = ?'), whereSql);
  assert.strictEqual(params[0], 11);
  assert.ok(whereSql.includes('r.state = ?'));
  assert.deepStrictEqual(params, [11, 'open']);
});

test('la recherche ne fait pas sortir du coffre', () => {
  const { whereSql, params } = buildReportsWhere({ search: 'x' }, { safeboxOnly: true });
  assert.match(whereSql, /^WHERE m\.type = \? AND \(/);
  assert.strictEqual(params[0], 11);
});

console.log(`reportsScope : ${ok} tests passés`);
