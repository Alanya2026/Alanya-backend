/**
 * Applique une migration sur la base de production EN PASSANT PAR LE SERVEUR
 * BACKEND, en une commande lancée depuis son poste :
 *
 *   node scripts/maintenance/migration-distante.js migrations/101_safebox.sql \
 *     | ssh ubuntu@private.alanya.cloud 'cd ~/Alanya-backend && node -'
 *
 * Toujours vers private.alanya.cloud, jamais vers www.alanya237.com : depuis la
 * bascule du 27/12/2026, www mène à l'ancien VPS (tuiles et relais), dont le
 * `.env` vise l'ancienne base, périmée. La migration y serait appliquée en
 * silence, et pas en prod. Le programme refuse donc de tourner si DB_HOST
 * n'est pas une adresse privée (la base de prod n'écoute que sur WireGuard).
 *
 * Pourquoi passer par le serveur : la base n'est joignable que par lui. Ce
 * script ne se connecte à rien : il écrit sur sa sortie un petit programme
 * Node qui contient le SQL de la migration. Le serveur l'exécute avec `mysql2`
 * et les identifiants de SON `.env`. Aucun fichier copié, rien à installer.
 *
 * Le programme affiche ensuite, pour chaque table que la migration crée, si
 * elle existe bien. Une migration écrite pour être rejouée (CREATE TABLE IF
 * NOT EXISTS, INSERT IGNORE) peut être relancée sans risque.
 */

const fs = require('fs');
const path = require('path');

const fichier = process.argv[2];
if (!fichier || !fs.existsSync(fichier)) {
  console.error('Usage : node scripts/maintenance/migration-distante.js migrations/<fichier>.sql | ssh ubuntu@private.alanya.cloud \'cd ~/Alanya-backend && node -\'');
  process.exit(1);
}

const sql = fs.readFileSync(fichier, 'utf8');
// Le nom doit être suivi de sa parenthèse : « CREATE TABLE IF NOT EXISTS » cité
// dans un commentaire ne compte pas.
const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+`?([A-Za-z0-9_]+)`?\s*\(/gi)].map((m) => m[1]);

// Le programme exécuté sur le VPS. Il ne reçoit rien d'autre que ce texte.
process.stdout.write(`
require('dotenv').config({ quiet: true });
const mysql = require('mysql2/promise');
// La base de prod n'écoute que sur WireGuard, à une adresse privée. Un DB_HOST
// public est celui de l'ancienne base (ancien VPS) : refus plutôt qu'une
// migration appliquée au mauvais endroit.
const hote = process.env.DB_HOST || '';
const octet2 = Number(hote.split('.')[1]);
const prive = hote === 'localhost' || hote.startsWith('10.') || hote.startsWith('127.')
  || hote.startsWith('192.168.') || (hote.startsWith('172.') && octet2 >= 16 && octet2 <= 31);
if (!prive) {
  console.error("✗ refus : DB_HOST " + hote + " n'est pas la base de prod (adresse privée attendue). Lancer vers ubuntu@private.alanya.cloud.");
  process.exit(1);
}
const SQL = ${JSON.stringify(sql)};
const TABLES = ${JSON.stringify(tables)};
(async () => {
  const c = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME, multipleStatements: true,
  });
  try {
    console.log('Base : ' + process.env.DB_NAME + ' sur ' + process.env.DB_HOST + ' — migration ${path.basename(fichier)}');
    await c.query(SQL);
    console.log('✓ migration appliquée');
    for (const t of TABLES) {
      const [r] = await c.query(
        'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [t]);
      console.log((r[0].n ? '✓ ' : '✗ ') + t + (r[0].n ? '' : ' ABSENTE'));
    }
  } finally {
    await c.end();
  }
})().catch((e) => { console.error('✗ échec : ' + e.message); process.exit(1); });
`);
