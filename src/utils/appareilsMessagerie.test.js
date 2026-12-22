/**
 * `node src/utils/appareilsMessagerie.test.js`
 *
 * Le marqueur devient le filtre des Coffres ; sans la colonne (migration 126
 * non jouée), la même requête repart sans filtre au lieu d'échouer.
 */
const assert = require('assert');
const { requeteAppareilsMessagerie } = require('./appareilsMessagerie');

(async () => {
  const vus = [];
  const conn = { query: async (sql, p) => { vus.push(sql); return [[{ id: 1 }], []]; } };
  const [rows] = await requeteAppareilsMessagerie(conn, 'query', 'SELECT id FROM appareils a WHERE a.revoked_at IS NULL /*messagerie*/', []);
  assert.deepStrictEqual(rows, [{ id: 1 }]);
  assert.match(vus[0], /a\.revoked_at IS NULL AND a\.client <> 'coffre'$/);

  // Colonne absente : un seul nouvel essai, sans le filtre.
  vus.length = 0;
  const sansColonne = {
    execute: async (sql) => {
      vus.push(sql);
      if (/client/.test(sql)) { const e = new Error('Unknown column'); e.code = 'ER_BAD_FIELD_ERROR'; throw e; }
      return [[{ id: 2 }], []];
    },
  };
  const [r2] = await requeteAppareilsMessagerie(sansColonne, 'execute', 'SELECT id FROM appareils a WHERE 1 /*messagerie*/', []);
  assert.deepStrictEqual(r2, [{ id: 2 }]);
  assert.strictEqual(vus.length, 2);
  assert.doesNotMatch(vus[1], /client|messagerie/);

  // Toute autre erreur remonte.
  const panne = { query: async () => { const e = new Error('down'); e.code = 'ECONNREFUSED'; throw e; } };
  await assert.rejects(() => requeteAppareilsMessagerie(panne, 'query', 'SELECT 1 /*messagerie*/', []), /down/);

  // Une requête sans marqueur est une erreur de programmation, pas un filtre oublié en silence.
  await assert.rejects(() => requeteAppareilsMessagerie(conn, 'query', 'SELECT 1', []), /marqueur/);

  console.log('appareilsMessagerie.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
