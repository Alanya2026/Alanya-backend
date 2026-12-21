/**
 * Code PIN du coffre — règles pures et verrou des routes, sans base.
 * `node src/services/safebox/pin.test.js` (fait partie de `npm run test:safebox`).
 */

const assert = require('assert');
const crypto = require('crypto');
const {
  isValidPin, lockAfterFailure, attemptsLeft, maskEmail, signUnlock, readUnlock, unlockMatches,
} = require('./pin');
const { createSafeboxLock } = require('../../middleware/safeboxLock');

let n = 0;
async function cas(nom, fn) {
  await fn();
  n += 1;
  console.log(`  ✓ ${nom}`);
}

(async () => {
  await cas('six chiffres exactement', () => {
    assert.ok(isValidPin('012345'));
    for (const x of ['12345', '1234567', '12a456', 123456, null, ' 123456']) assert.ok(!isValidPin(x), String(x));
  });

  await cas('essais ratés : 5, puis 15, 30, 60, 120, 240 min ; au 10e, l\'e-mail seulement', () => {
    const t = new Date('2026-12-21T10:00:00Z');
    const min = (f) => (lockAfterFailure(f, t).lockedUntil ? (lockAfterFailure(f, t).lockedUntil - t) / 60_000 : null);
    assert.deepStrictEqual([1, 4].map(min), [null, null]);
    assert.deepStrictEqual([5, 6, 7, 8, 9].map(min), [15, 30, 60, 120, 240]);
    assert.deepStrictEqual(lockAfterFailure(10, t), { emailOnly: true, lockedUntil: null });
    assert.deepStrictEqual([0, 3, 5, 9].map(attemptsLeft), [5, 2, 0, 0]);
  });

  await cas('e-mail masqué', () => {
    assert.strictEqual(maskEmail('clarisse@exemple.cm'), 'cl••••••@exemple.cm');
    assert.strictEqual(maskEmail('ab@x.cm'), 'a•••@x.cm');
    assert.strictEqual(maskEmail(''), null);
    assert.strictEqual(maskEmail('pas-une-adresse'), null);
  });

  const secret = crypto.randomBytes(32);
  const dans = (ms) => new Date(Date.now() + ms);
  await cas('jeton : signé, lié au compte, à l\'appareil, à la version, daté', () => {
    const t = signUnlock({ alanyaID: 7, appareilId: 3, pinVersion: 2, expiresAt: dans(60_000) }, secret);
    const p = readUnlock(t, secret);
    assert.ok(unlockMatches(p, { alanyaID: 7, appareilId: 3, pinVersion: 2 }));
    assert.ok(!unlockMatches(p, { alanyaID: 8, appareilId: 3, pinVersion: 2 }), 'autre compte');
    assert.ok(!unlockMatches(p, { alanyaID: 7, appareilId: 4, pinVersion: 2 }), 'autre appareil');
    assert.ok(!unlockMatches(p, { alanyaID: 7, appareilId: 3, pinVersion: 3 }), 'PIN changé depuis');
    const vieux = readUnlock(signUnlock({ alanyaID: 7, appareilId: 3, pinVersion: 2, expiresAt: dans(-1) }, secret), secret);
    assert.ok(!unlockMatches(vieux, { alanyaID: 7, appareilId: 3, pinVersion: 2 }), 'périmé');
    assert.strictEqual(readUnlock(t, crypto.randomBytes(32)), null, 'autre clé');
    const [charge, sig] = t.split('.');
    const falsifie = `${Buffer.from(JSON.stringify({ a: 7, d: 3, v: 2, e: Date.now() + 1e9 })).toString('base64url')}.${sig}`;
    assert.strictEqual(readUnlock(falsifie, secret), null, 'charge modifiée');
    assert.ok(charge && readUnlock('n\'importe quoi', secret) === null);
    // Appareil inconnu (anciens jetons de session) : 0 des deux côtés.
    const sans = readUnlock(signUnlock({ alanyaID: 7, appareilId: null, pinVersion: 1, expiresAt: dans(60_000) }, secret), secret);
    assert.ok(unlockMatches(sans, { alanyaID: 7, appareilId: undefined, pinVersion: 1 }));
  });

  // Le verrou des routes, avec un faux service.
  const appel = async (etat) => {
    const verrou = createSafeboxLock({ getPinService: () => ({ check: async () => etat }) });
    const res = {
      statut: 200, corps: null, entetes: {},
      status(s) { this.statut = s; return this; },
      json(c) { this.corps = c; return this; },
      set(k, v) { this.entetes[k] = v; return this; },
    };
    let suivi = false;
    await verrou({ user: { alanyaID: 1 }, get: () => undefined }, res, () => { suivi = true; });
    return { res, suivi };
  };
  await cas('verrou : ouvert sans PIN, 423 sans jeton, jeton renouvelé dans la réponse', async () => {
    assert.ok((await appel({ state: 'open' })).suivi);
    const ferme = await appel({ state: 'locked' });
    assert.strictEqual(ferme.suivi, false);
    assert.strictEqual(ferme.res.statut, 423);
    assert.strictEqual(ferme.res.corps.code, 'SAFEBOX_LOCKED');
    const prolonge = await appel({ state: 'unlocked', renewed: { unlockToken: 'abc', expiresAt: 'demain' } });
    assert.ok(prolonge.suivi);
    assert.strictEqual(prolonge.res.entetes['X-Safebox-Unlock'], 'abc');
  });

  console.log(`pin.test : ${n} cas réussis`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
