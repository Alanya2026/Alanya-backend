/**
 * Budget de sortie — règles pures et comptage avec une base simulée.
 * `node src/services/safebox/egress.test.js` (fait partie de `npm run test:safebox`).
 */

const assert = require('assert');
const {
  fileEgressLimit, senderEgressLimit, personalEgressLimit, monthlyEgressLimit, shareDownloadsLimit, alertLevel,
  egressDecision, chargeEgress, newEgressEffects, _oublierMigration, doualaDay, doualaMonth, parsePeriod,
  alertMessage, octetsLisibles,
} = require('./egress');

const Gio = 1024 ** 3;
const Mio = 1024 ** 2;
const reglages = {
  egressFileFactor: 10,
  egressFileFloorBytes: 2 * Gio,
  egressSenderDailyBytes: 10 * Gio,
  egressSenderDailyBytesPlus: 50 * Gio,
  egressPersonalQuotaFactor: 3,
  egressMonthlyFactor: 3,
  shareDownloadsPerDay: 3,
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
  function fausseBase({ absente = false, m119 = true, m123 = false, m132 = false } = {}) {
    _oublierMigration();
    const lignes = [];
    const mois = new Map();
    const jours = new Map();
    const now = Date.now();
    return {
      lignes,
      mois,
      jours,
      query: async (sql, p) => {
        if (sql.includes('information_schema.TABLES')) return [[{ n: m123 ? 1 : 0 }]];
        if (sql.includes("COLUMN_NAME = 'free'")) return [[{ n: m132 ? 1 : 0 }]];
        if (sql.includes('information_schema')) return [[{ n: m119 ? 1 : 0 }]];
        if (absente) throw Object.assign(new Error('absente'), { code: 'ER_NO_SUCH_TABLE' });
        // Migration 123 : les compteurs du mois et du jour.
        const cle = `${p?.[0]}|${p?.[1]}`;
        if (sql.startsWith('INSERT IGNORE INTO safebox_egress_month')) {
          if (!mois.has(cle)) mois.set(cle, { own_bytes: 0, received_bytes: 0, kept_bytes: 0, alert_level: 0, music_free_bytes: 0 });
          return [{}];
        }
        if (sql.startsWith('SELECT own_bytes, received_bytes, kept_bytes, alert_level') && sql.includes('FROM safebox_egress_month')) {
          return [[mois.get(cle)].filter(Boolean)];
        }
        if (sql.startsWith('UPDATE safebox_egress_month SET alert_level')) {
          mois.get(`${p[1]}|${p[2]}`).alert_level = p[0];
          return [{}];
        }
        if (sql.startsWith('UPDATE safebox_egress_month SET')) {
          const col = /SET (\w+) =/.exec(sql)[1];
          mois.get(`${p[1]}|${p[2]}`)[col] += p[0];
          return [{}];
        }
        if (sql.startsWith('INSERT INTO safebox_egress_day')) {
          const col = /day, (\w+)\)/.exec(sql)[1];
          const j = jours.get(cle) || { own_bytes: 0, received_bytes: 0, kept_bytes: 0 };
          j[col] += p[2];
          jours.set(cle, j);
          return [{}];
        }
        const dans = (l, h) => now - l.at < h * 3600_000;
        if (sql.startsWith('SELECT 1 FROM safebox_egress')) {
          const [qui, blob] = p;
          return [lignes.filter((l) => l.alanyaID === qui && l.blob === blob && dans(l, 2)).slice(0, 1)];
        }
        if (sql.startsWith('INSERT INTO safebox_egress') && sql.includes(', free)')) {
          // Musique offerte (migration 132) : (blob, qui, partage, octets).
          lignes.push({ blob: p[0], alanyaID: p[1], sender: null, own: true, bytes: p[3], free: true, at: now });
          return [{ insertId: lignes.length }];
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
        else if (sql.includes('alanyaID = ?')) par = (l) => l.alanyaID === p[0] && (!sql.includes('free = 0') || !l.free);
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

  await cas('heure de Douala : jour et mois, remise à zéro à minuit (UTC+1)', () => {
    const j = doualaDay(new Date('2026-12-21T23:30:00Z')); // 00:30 à Douala, le 22
    assert.strictEqual(j.day, '2026-12-22');
    assert.strictEqual(j.start.toISOString(), '2026-12-21T23:00:00.000Z');
    assert.strictEqual(j.end.toISOString(), '2026-12-22T23:00:00.000Z');
    const m = doualaMonth(new Date('2026-12-31T23:30:00Z')); // déjà janvier à Douala
    assert.strictEqual(m.period, '2027-01');
    assert.strictEqual(m.start.toISOString(), '2026-12-31T23:00:00.000Z');
    assert.strictEqual(m.end.toISOString(), '2027-01-31T23:00:00.000Z');
    assert.strictEqual(doualaMonth(new Date('2026-12-31T22:59:00Z')).period, '2026-12');
    assert.strictEqual(parsePeriod('2026-02').end.toISOString(), '2026-02-28T23:00:00.000Z');
    assert.strictEqual(parsePeriod('2026-13'), null);
    assert.strictEqual(parsePeriod('26-1'), null);
  });

  await cas('limite du mois : 3 fois l\'espace offert, 0 = sans limite ; 3 téléchargements par partage', () => {
    assert.strictEqual(monthlyEgressLimit(Gio, reglages), 3 * Gio);
    assert.strictEqual(monthlyEgressLimit(25 * Gio, reglages), 75 * Gio);
    assert.strictEqual(monthlyEgressLimit(Gio, { ...reglages, egressMonthlyFactor: 0 }), null);
    assert.strictEqual(shareDownloadsLimit(reglages), 3);
    assert.strictEqual(shareDownloadsLimit({ ...reglages, shareDownloadsPerDay: 0 }), null);
  });

  await cas('paliers d\'alerte et texte : 80 %, 100 %', () => {
    assert.strictEqual(alertLevel(79, 100), 0);
    assert.strictEqual(alertLevel(80, 100), 80);
    assert.strictEqual(alertLevel(100, 100), 100);
    assert.strictEqual(alertLevel(5, null), 0);
    assert.strictEqual(octetsLisibles(2.4 * Gio), '2,4 Go');
    assert.strictEqual(octetsLisibles(350 * Mio), '350 Mo');
    const fin = doualaMonth(new Date('2026-12-21T12:00:00Z')).end;
    assert.match(alertMessage({ level: 80, usedBytes: 2.4 * Gio, limitBytes: 3 * Gio, resetsAt: fin }).body,
      /^2,4 Go téléchargés sur 3 Go ce mois-ci\. Le compteur se réinitialise le 1er janvier\.$/);
    assert.match(alertMessage({ level: 100, usedBytes: 3 * Gio, limitBytes: 3 * Gio, resetsAt: fin }).body,
      /le 1er janvier\. Vos propres fichiers restent disponibles\.$/);
  });

  await cas('mois (migration 123) : reçus bloqués à la limite, ses fichiers jamais ; alertes une fois', async () => {
    const db = fausseBase({ m123: true });
    // Espace 1 Gio, 5 Gio par mois ; pas de limite du jour ni par fichier, pour isoler le mois.
    const r = { ...reglages, egressMonthlyFactor: 5, egressPersonalQuotaFactor: 0, egressFileFactor: 0, egressSenderDailyBytes: 0 };
    const effets = newEgressEffects();
    const recu = (i) => chargeEgress(db, {
      alanyaID: 4, blob: { blob_id: 500 + i, stored_bytes: Gio }, senderId: 9, personalQuotaBytes: Gio, settings: r, effects: effets,
    });
    for (let i = 0; i < 5; i += 1) assert.strictEqual(await recu(i), 'counted');
    assert.deepStrictEqual(effets.alerts.map((a) => a.level), [80, 100], 'une alerte par palier');
    assert.strictEqual(effets.readByOthers.length, 5);
    assert.strictEqual(effets.readByOthers[0].alanyaID, 9, 'lus par d\'autres : chez l\'expéditeur');
    await assert.rejects(recu(9), (e) => e.code === 'SAFEBOX_MONTHLY_EGRESS_LIMIT' && e.status === 429
      && e.extra.limitBytes === 5 * Gio && e.extra.usedBytes === 5 * Gio
      && e.extra.resetsAt === doualaMonth().end.toISOString());
    // Une copie gardée aussi est bloquée ; son propre fichier passe et compte.
    await assert.rejects(chargeEgress(db, {
      alanyaID: 4, blob: { blob_id: 600, stored_bytes: Gio }, personalQuotaBytes: Gio, settings: r,
    }), (e) => e.code === 'SAFEBOX_MONTHLY_EGRESS_LIMIT');
    assert.strictEqual(await chargeEgress(db, {
      alanyaID: 4, blob: { blob_id: 700, stored_bytes: Gio }, own: true, personalQuotaBytes: Gio, settings: r, effects: effets,
    }), 'counted');
    const ligne = db.mois.get(`4|${doualaMonth().period}`);
    assert.deepStrictEqual([ligne.received_bytes, ligne.own_bytes, ligne.kept_bytes], [5 * Gio, Gio, 0]);
    assert.strictEqual(effets.alerts.length, 2, 'pas de seconde alerte à 100 %');
    assert.strictEqual(db.jours.get(`4|${doualaDay().day}`).received_bytes, 5 * Gio);
  });

  await cas('mois : une copie gardée compte dans « copies gardées »', async () => {
    const db = fausseBase({ m123: true });
    assert.strictEqual(await chargeEgress(db, { alanyaID: 8, blob: video, personalQuotaBytes: Gio, settings: reglages }), 'counted');
    assert.strictEqual(db.mois.get(`8|${doualaMonth().period}`).kept_bytes, Gio);
  });

  await cas('limite du jour : refus jusqu\'à minuit (Douala)', async () => {
    const db = fausseBase();
    const un = { ...reglages, egressPersonalQuotaFactor: 1, egressFileFactor: 0 };
    assert.strictEqual(await chargeEgress(db, { alanyaID: 3, blob: video, own: true, personalQuotaBytes: Gio, settings: un }), 'counted');
    await assert.rejects(
      chargeEgress(db, { alanyaID: 3, blob: { blob_id: 8, stored_bytes: Gio }, own: true, personalQuotaBytes: Gio, settings: un }),
      (e) => e.code === 'SAFEBOX_PERSONAL_EGRESS_LIMIT' && e.extra.retryAt === doualaDay().end.toISOString(),
    );
  });

  await cas('musique (migration 132) : sa musique sous la franchise ne compte nulle part, au-delà si', async () => {
    const db = fausseBase({ m123: true, m132: true });
    // Limite du jour d'1 Gio, franchise de 2 Gio : deux morceaux d'1 Gio passent sans compter.
    const r = { ...reglages, egressPersonalQuotaFactor: 1, egressMonthlyFactor: 3, egressFileFactor: 0, egressMusicFreeBytes: 2 * Gio };
    const morceau = (i) => chargeEgress(db, {
      alanyaID: 5, blob: { blob_id: 900 + i, stored_bytes: Gio }, own: true, music: true, personalQuotaBytes: Gio, settings: r,
    });
    assert.strictEqual(await morceau(1), 'free');
    assert.strictEqual(await morceau(2), 'free', 'la limite du jour ignore la musique offerte');
    let ligne = db.mois.get(`5|${doualaMonth().period}`);
    assert.deepStrictEqual([ligne.own_bytes, ligne.music_free_bytes], [0, 2 * Gio]);
    assert.strictEqual(db.jours.get(`5|${doualaDay().day}`), undefined, 'rien dans le compteur du jour');
    // Réécouté dans les 2 heures : gratuit, sans user la franchise.
    assert.strictEqual(await morceau(1), 'free');
    assert.strictEqual(db.mois.get(`5|${doualaMonth().period}`).music_free_bytes, 2 * Gio);
    // Le troisième dépasse la franchise : il compte, comme son propre fichier.
    assert.strictEqual(await morceau(3), 'counted');
    ligne = db.mois.get(`5|${doualaMonth().period}`);
    assert.deepStrictEqual([ligne.own_bytes, ligne.music_free_bytes], [Gio, 2 * Gio]);
    // Et la limite du jour reprend : un quatrième est refusé jusqu'à minuit.
    await assert.rejects(morceau(4), (e) => e.code === 'SAFEBOX_PERSONAL_EGRESS_LIMIT');
  });

  await cas('musique : pas de franchise pour une copie gardée, sans la 132, ni à 0', async () => {
    const r = { ...reglages, egressPersonalQuotaFactor: 0, egressFileFactor: 0, egressMusicFreeBytes: 2 * Gio };
    let db = fausseBase({ m123: true, m132: true });
    assert.strictEqual(await chargeEgress(db, {
      alanyaID: 6, blob: { blob_id: 950, stored_bytes: Gio }, music: true, personalQuotaBytes: Gio, settings: r,
    }), 'counted', 'copie gardée dans Musique');
    assert.strictEqual(db.mois.get(`6|${doualaMonth().period}`).kept_bytes, Gio);
    db = fausseBase({ m123: true });
    assert.strictEqual(await chargeEgress(db, {
      alanyaID: 6, blob: { blob_id: 951, stored_bytes: Gio }, own: true, music: true, personalQuotaBytes: Gio, settings: r,
    }), 'counted', 'sans la migration 132');
    db = fausseBase({ m123: true, m132: true });
    assert.strictEqual(await chargeEgress(db, {
      alanyaID: 6, blob: { blob_id: 952, stored_bytes: Gio }, own: true, music: true, personalQuotaBytes: Gio,
      settings: { ...r, egressMusicFreeBytes: 0 },
    }), 'counted', 'franchise à 0');
  });

  await cas('sans la migration 118 : aucune limite, aucune erreur', async () => {
    assert.strictEqual(await chargeEgress(fausseBase({ absente: true }), { alanyaID: 1, blob: video, senderId: 2, settings: reglages }), 'off');
  });

  console.log(`egress.test : ${n} cas réussis`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
