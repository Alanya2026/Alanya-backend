const assert = require('assert');
const {
  fmtAmount, fmtDay, entryPrice, graceText, graceReminderText,
} = require('./billingTexts');

const GRACE = new Date('2026-12-31T12:00:00Z');
const langs = ['fr', 'en', 'zh'];

// ── Le prix vient du plan, jamais du texte ─────────────────────────────────
for (const model of [1, 2]) {
  for (const fn of [graceText, graceReminderText]) {
    const a = fn({ model, graceUntil: GRACE, price: 1000 });
    const b = fn({ model, graceUntil: GRACE, price: 1500 });
    for (const l of langs) {
      assert.ok(a[l].includes(fmtAmount(1000, { fr: 'fr-FR', en: 'en-GB', zh: 'zh-CN' }[l])), `${fn.name} ${model} ${l} : 1 000 F`);
      assert.ok(b[l].includes(fmtAmount(1500, { fr: 'fr-FR', en: 'en-GB', zh: 'zh-CN' }[l])), `${fn.name} ${model} ${l} : 1 500 F`);
      assert.ok(!b[l].includes(fmtAmount(1000, { fr: 'fr-FR', en: 'en-GB', zh: 'zh-CN' }[l])),
        `${fn.name} ${model} ${l} : l'ancien prix ne reste pas écrit en dur`);
      assert.ok(a[l].length > 40);
    }
  }
}

// ── La date est celle de la grâce, dans la langue ──────────────────────────
{
  const t = graceText({ model: 2, graceUntil: GRACE, price: 1000 });
  assert.ok(t.fr.includes(fmtDay(GRACE, 'fr-FR')));
  assert.ok(t.en.includes(fmtDay(GRACE, 'en-GB')));
  assert.ok(t.zh.includes(fmtDay(GRACE, 'zh-CN')));
}

// ── Chaque régime dit ce qui le concerne ───────────────────────────────────
{
  const trial = graceText({ model: 2, graceUntil: GRACE, price: 1000 });
  const plus = graceText({ model: 1, graceUntil: GRACE, price: 1000 });
  assert.ok(/messages et vos appels/.test(trial.fr), 'essai : on reçoit toujours');
  assert.ok(/envoyer des messages et appeler/.test(trial.fr), 'essai : on n\'envoie plus');
  assert.ok(/traduction/.test(plus.fr), 'régime Alanya Plus : les fonctionnalités annexes');
  assert.ok(!/traduction/.test(trial.fr), 'essai : pas de liste de fonctionnalités annexes');
  assert.ok(!/coche/.test(trial.fr));
  const rem = graceReminderText({ model: 2, graceUntil: GRACE, price: 1000 });
  assert.ok(/7 jours/.test(rem.fr) && /7 days/.test(rem.en) && /7 天/.test(rem.zh));
}

// ── Le prix annoncé : « dès » la moins chère des offres annuelles en vente ──
{
  const plan = (code, price, extra = {}) => ({
    code, price_amount: price, duration_months: 12, is_active: 1, ...extra,
  });
  // La grille du 31/12/2026, avec l'ancienne Élite désactivée.
  const grille = [
    plan('impulsion_annuel', 3800), plan('plus_annuel', 6500, { is_featured: 1 }),
    plan('confort_annuel', 12000), plan('business_annuel', 20000),
    plan('elite_annuel', 35000, { is_active: 0 }),
  ];
  assert.strictEqual(entryPrice(grille), 3800, 'la moins chère, pas l\'offre des codes');
  assert.strictEqual(entryPrice([plan('a', 900, { is_active: 0 }), plan('b', 6500)]), 6500,
    'une offre désactivée ne compte pas');
  assert.strictEqual(entryPrice([plan('m', 250, { duration_months: 1 }), plan('b', 6500)]), 6500,
    'un mensuel ne fait pas un prix « par an »');
  assert.strictEqual(entryPrice([plan('g', 0), plan('b', 6500)]), 6500, 'une offre gratuite non plus');
  assert.strictEqual(entryPrice([plan('s', '3800')]), 3800, 'la colonne arrive parfois en texte');
  assert.strictEqual(entryPrice([]), null);
  assert.strictEqual(entryPrice(undefined), null);

  const rem = graceReminderText({ model: 2, graceUntil: GRACE, price: entryPrice(grille) });
  assert.ok(rem.fr.includes(`dès ${fmtAmount(3800, 'fr-FR')} / an`), rem.fr);
  assert.ok(rem.en.includes(`from ${fmtAmount(3800, 'en-GB')} / year`), rem.en);
  assert.ok(rem.zh.includes(`每年 ${fmtAmount(3800, 'zh-CN')} 起`), rem.zh);
  // La grâce court jusqu'au dernier instant du jour : le payant vient APRÈS.
  const fin = new Date('2027-03-31T22:59:59Z'); // 31/03, 23 h 59 à Douala
  const r2 = graceReminderText({ model: 2, graceUntil: fin, price: 3800 });
  assert.ok(r2.fr.includes('après le 31 mars 2027,'), r2.fr);
  assert.ok(r2.en.includes('after 31 March 2027,'), r2.en);
  assert.ok(r2.zh.includes('2027年3月31日 之后'), r2.zh);
  const ann = graceText({ model: 2, graceUntil: GRACE, price: 3800 });
  assert.ok(ann.fr.includes(`(dès ${fmtAmount(3800, 'fr-FR')})`), ann.fr);
  assert.ok(ann.en.includes(`(from ${fmtAmount(3800, 'en-GB')})`), ann.en);
}

// ── Régime essai : où s'abonner, sans code à saisir ────────────────────────
// (l'APK du site seulement : les versions des stores ne devront pas le dire)
for (const t of [
  graceText({ model: 2, graceUntil: GRACE, price: 3800 }),
  graceReminderText({ model: 2, graceUntil: GRACE, price: 3800 }),
]) {
  for (const l of langs) assert.ok(t[l].includes('alanyabox.com'), `${l} : le site où s'abonner — ${t[l]}`);
  assert.ok(t.fr.includes('avec votre ID AlanyaBox'), t.fr);
  assert.ok(t.en.includes('with your AlanyaBox ID') && t.zh.includes('AlanyaBox ID'), t.en);
  assert.ok(!/code/i.test(t.fr) && !/code/i.test(t.en) && !t.zh.includes('代码'), `plus de code : ${t.fr}`);
}

// ── Montants ───────────────────────────────────────────────────────────────
assert.ok(/^1\s?000 F$/.test(fmtAmount(1000, 'fr-FR').replace(/[  ]/g, ' ')));
assert.strictEqual(fmtAmount(1000, 'en-GB'), '1,000 F');
assert.strictEqual(fmtAmount(999.6, 'en-GB'), '1,000 F', 'le XAF n\'a pas de sous-unité');

// Versions des stores : la date, sans prix, sans alanyabox.com, sans
// invitation à s'abonner (les versions Play et App Store ne renvoient pas au
// paiement). Chaque langue dit la même chose que l'ordinaire, moins l'achat.
{
  const { graceTextStore, graceReminderTextStore } = require('./billingTexts');
  const INTERDIT = /alanyabox\.com|abonnez|subscribe on|dès maintenant|right now|\d[\d\s,.\u202f]*\s?F\b|请在/i;
  for (const fn of [graceTextStore, graceReminderTextStore]) {
    const t = fn({ graceUntil: GRACE });
    for (const l of langs) {
      assert.ok(t[l] && t[l].length > 40, `${fn.name} ${l} présent`);
      assert.ok(!INTERDIT.test(t[l]), `${fn.name} ${l} sans achat : ${t[l]}`);
    }
    assert.ok(t.fr.includes(fmtDay(GRACE, 'fr-FR')), `${fn.name} donne la date`);
    assert.ok(/abonnement/.test(t.fr), `${fn.name} dit qu'il faudra un abonnement`);
  }
}

console.log('billingTexts.test.js OK');
