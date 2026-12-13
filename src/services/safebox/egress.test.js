/**
 * Budget de sortie — règles pures et comptage avec une base simulée.
 * `node src/services/safebox/egress.test.js` (fait partie de `npm run test:safebox`).
 */

const assert = require('assert');
const {
  fileEgressLimit, senderEgressLimit, personalEgressLimit, egressDecision, chargeEgress, _oublierMigration,
} = require('./egress');

const Gio = 1024 ** 3;
const Mio = 1024 ** 2;
const reglages = {
  egressFileFactor: 10,
  egressFileFloorBytes: 2 * Gio,
  egressSenderDailyBytes: 10 * Gio,
  egressSenderDailyBytesPlus: 50 * Gio,
  egressPersonalQuotaFactor: 3,
};

let n = 0;
async function cas(nom, fn) {
  await fn();
  n += 1;
  console.log(`  ✓ ${nom}`);
}

(async () => {
  await cas('budget d\'un fichier : 10 fois sa taille, jamais sous le plancher', () => {
    assert.strictEqual(fileEgressLimit(1 * Gio, reglages), 10 * Gio);
    assert.strictEqual(fileEgressLimit(3 * Mio, reglages), 2 * Gio);
    assert.strictEqual(fileEgressLimit(Gio, { ...reglages, egressFileFactor: 0 }), null);
  });

  await cas('budget d\'un expéditeur : gratuit, Plus, 0 = sans limite', () => {
    assert.strictEqual(senderEgressLimit(false, reglages), 10 * Gio);
    assert.strictEqual(senderEgressLimit(true, reglages), 50 * Gio);
    assert.strictEqual(senderEgressLimit(false, { ...reglages, egressSenderDailyBytes: 0 }), null);
  });

  await cas('budget personnel : 3 fois l\'espace, 0 = sans limite', () => {
    assert.strictEqual(personalEgressLimit(Gio, reglages), 3 * Gio);
    assert.strictEqual(personalEgressLimit(25 * Gio, reglages), 75 * Gio);
    assert.strictEqual(personalEgressLimit(Gio, { ...reglages, egressPersonalQuotaFactor: 0 }), null);
    assert.strictEqual(personalEgressLimit(0, reglages), null);
  });

  await cas('décision : passe sous la limite, refuse au-delà', () => {
    assert.ok(egressDecision({ used: 9 * Gio, bytes: Gio, limit: 10 * Gio }).ok);
    assert.ok(!egressDecision({ used: 9 * Gio + 1, bytes: Gio, limit: 10 * Gio }).ok);
    assert.ok(egressDecision({ used: 50 * Gio, bytes: Gio, limit: null }).ok);
  });

  await cas('décision : un premier téléchargement passe même plus gros que le budget', () => {
    assert.ok(egressDecision({ used: 0, bytes: 5 * Gio, limit: Gio }).ok);
    assert.ok(!egressDecision({ used: 1, bytes: 5 * Gio, limit: Gio }).ok);
  });

  await cas('décision : retryAt = quand assez d\'anciens téléchargements sortent de la fenêtre', () => {
    const t = (h) => new Date(Date.UTC(2026, 11, 14, h));
    const events = [
      { bytes: 4 * Gio, freesAt: t(1) },
      { bytes: 4 * Gio, freesAt: t(2) },
      { bytes: 2 * Gio, freesAt: t(3) },
    ];
    // 10 Gio sortis, 1 Gio de plus : il faut libérer 1 Gio, le premier suffit.
    let d = egressDecision({ used: 10 * Gio, bytes: Gio, limit: 10 * Gio, events });
    assert.strictEqual(d.retryAt.getTime(), t(1).getTime());
    // 9 Gio demandés : il faut libérer 9 Gio, donc les trois.
    d = egressDecision({ used: 10 * Gio, bytes: 9 * Gio, limit: 10 * Gio, events });
    assert.strictEqual(d.retryAt.getTime(), t(3).getTime());
  });

  // Base simulée : rend les lignes de safebox_egress filtrées comme MySQL.
  function fausseBase({ absente = false, m119 = true } = {}) {
    _oublierMigration();
    const lignes = [];
    const now = Date.now();
    return {
      lignes,
      query: async (sql, p) => {
        if (sql.includes('information_schema')) return [[{ n: m119 ? 1 : 0 }]];
        if (absente) throw Object.assign(new Error('absente'), { code: 'ER_NO_SUCH_TABLE' });
        const dans = (l, h) => now - l.at < h * 3600_000;
        if (sql.startsWith('SELECT 1 FROM safebox_egress')) {
          const [qui, blob] = p;
          return [lignes.filter((l) => l.alanyaID === qui && l.blob === blob && dans(l, 2)).slice(0, 1)];
        }
        if (sql.startsWith('INSERT INTO safebox_egress')) {
          const avecOwn = sql.includes(', own,');
          const [blob, alanyaID, sender] = p;
          lignes.push({ blob, alanyaID, sender, own: avecOwn ? p[4] === 1 : false, bytes: p[avecOwn ? 5 : 4], at: now });
          return [{ insertId: lignes.length }];
        }
        let par;
        if (sql.includes('blob_id = ?')) par = (l) => l.blob === p[0] && (!sql.includes('own = 0') || !l.own);
        else if (sql.includes('sender_id = ?')) par = (l) => l.sender === p[0];
        else if (sql.includes('alanyaID = ?')) par = (l) => l.alanyaID === p[0];
        else throw new Error(`requête inattendue : ${sql}`);
        const fen = lignes.filter((l) => par(l) && dans(l, 24));
        if (sql.includes('SUM(bytes)')) return [[{ used: fen.reduce((a, l) => a + l.bytes, 0) }]];
        if (sql.includes('freesAt')) {
          return [fen.map((l) => ({ bytes: l.bytes, freesAt: new Date(l.at + 24 * 3600_000) }))];
        }
        throw new Error(`requête inattendue : ${sql}`);
      },
    };
  }
  const video = { blob_id: 7, stored_bytes: Gio };
  const refuse = async (p, code) => {
    await assert.rejects(p, (e) => e.code === code && e.status === 429 && typeof e.extra.retryAt === 'string');
  };

  await cas('comptage : une vidéo de 1 Gio sort 10 fois par jour, pas 11', async () => {
    const db = fausseBase();
    for (let i = 1; i <= 10; i += 1) {
      assert.strictEqual(await chargeEgress(db, { alanyaID: 100 + i, blob: video, senderId: 1, settings: { ...reglages, egressSenderDailyBytes: 0 } }), 'counted');
    }
    await refuse(chargeEgress(db, { alanyaID: 200, blob: video, senderId: 1, settings: { ...reglages, egressSenderDailyBytes: 0 } }), 'SAFEBOX_FILE_EGRESS_LIMIT');
  });

  await cas('comptage : la même personne qui reprend dans les 2 h ne recompte pas', async () => {
    const db = fausseBase();
    assert.strictEqual(await chargeEgress(db, { alanyaID: 5, blob: video, senderId: 1, settings: reglages }), 'counted');
    assert.strictEqual(await chargeEgress(db, { alanyaID: 5, blob: video, senderId: 1, settings: reglages }), 'free');
    assert.strictEqual(db.lignes.length, 1);
  });

  await cas('comptage : le budget de l\'expéditeur couvre tous ses fichiers', async () => {
    const db = fausseBase();
    const sansFichier = { ...reglages, egressFileFactor: 0 };
    for (let i = 0; i < 10; i += 1) {
      await chargeEgress(db, { alanyaID: 50, blob: { blob_id: 100 + i, stored_bytes: Gio }, senderId: 1, settings: sansFichier });
    }
    await refuse(chargeEgress(db, { alanyaID: 50, blob: { blob_id: 999, stored_bytes: Gio }, senderId: 1, settings: sansFichier }), 'SAFEBOX_SENDER_EGRESS_LIMIT');
    // Avec Plus, 50 Gio : ça passe.
    assert.strictEqual(await chargeEgress(db, { alanyaID: 50, blob: { blob_id: 999, stored_bytes: Gio }, senderId: 1, senderPlus: true, settings: sansFichier }), 'counted');
    // Un autre expéditeur a son propre budget.
    assert.strictEqual(await chargeEgress(db, { alanyaID: 50, blob: { blob_id: 998, stored_bytes: Gio }, senderId: 2, settings: sansFichier }), 'counted');
  });

  await cas('comptage : une copie gardée (sans expéditeur) ne touche que le budget du fichier', async () => {
    const db = fausseBase();
    assert.strictEqual(await chargeEgress(db, { alanyaID: 9, blob: video, settings: reglages }), 'counted');
    assert.strictEqual(db.lignes[0].sender, null);
  });

  await cas('budget personnel : ses propres fichiers, 3 Gio par jour pour 1 Gio d\'espace', async () => {
    const db = fausseBase();
    for (let i = 0; i < 3; i += 1) {
      assert.strictEqual(await chargeEgress(db, { alanyaID: 4, blob: { blob_id: 300 + i, stored_bytes: Gio }, own: true, personalQuotaBytes: Gio, settings: reglages }), 'counted');
    }
    await refuse(chargeEgress(db, { alanyaID: 4, blob: { blob_id: 399, stored_bytes: Gio }, own: true, personalQuotaBytes: Gio, settings: reglages }), 'SAFEBOX_PERSONAL_EGRESS_LIMIT');
    // Les partages reçus entrent dans le même budget.
    await refuse(chargeEgress(db, { alanyaID: 4, blob: { blob_id: 398, stored_bytes: Gio }, senderId: 9, personalQuotaBytes: Gio, settings: reglages }), 'SAFEBOX_PERSONAL_EGRESS_LIMIT');
    // Avec Plus (25 Gio d'espace), 75 Gio : ça passe.
    assert.strictEqual(await chargeEgress(db, { alanyaID: 4, blob: { blob_id: 399, stored_bytes: Gio }, own: true, personalQuotaBytes: 25 * Gio, settings: reglages }), 'counted');
  });

  await cas('son propre fichier n\'use pas le budget du fichier', async () => {
    const db = fausseBase();
    const petit = { ...reglages, egressFileFactor: 1, egressFileFloorBytes: 0, egressPersonalQuotaFactor: 0 };
    // Le propriétaire le retélécharge sur deux téléphones : pas de limite du fichier.
    assert.strictEqual(await chargeEgress(db, { alanyaID: 1, blob: video, own: true, settings: petit }), 'counted');
    // Un destinataire passe encore : le budget du fichier (1 × sa taille) est intact.
    assert.strictEqual(await chargeEgress(db, { alanyaID: 2, blob: video, senderId: 1, settings: petit }), 'counted');
    await refuse(chargeEgress(db, { alanyaID: 3, blob: video, senderId: 1, settings: petit }), 'SAFEBOX_FILE_EGRESS_LIMIT');
  });

  await cas('sans la migration 119 : les limites de la 118 restent, son propre fichier n\'est pas compté', async () => {
    const db = fausseBase({ m119: false });
    assert.strictEqual(await chargeEgress(db, { alanyaID: 1, blob: video, own: true, personalQuotaBytes: Gio, settings: reglages }), 'off');
    const sansExp = { ...reglages, egressSenderDailyBytes: 0 };
    for (let i = 1; i <= 10; i += 1) {
      await chargeEgress(db, { alanyaID: 100 + i, blob: video, senderId: 1, personalQuotaBytes: Gio, settings: sansExp });
    }
    await refuse(chargeEgress(db, { alanyaID: 200, blob: video, senderId: 1, settings: sansExp }), 'SAFEBOX_FILE_EGRESS_LIMIT');
    assert.ok(db.lignes.every((l) => l.own === false));
  });

  await cas('sans la migration 118 : aucune limite, aucune erreur', async () => {
    assert.strictEqual(await chargeEgress(fausseBase({ absente: true }), { alanyaID: 1, blob: video, senderId: 2, settings: reglages }), 'off');
  });

  console.log(`egress.test : ${n} cas réussis`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
