/**
 * Le reçu d'un achat du site, envoyé à l'adresse laissée par l'acheteur.
 *
 * Une fois au plus : `receipt_sent_at` est posé AVANT l'envoi. Un envoi qui
 * échoue n'est pas retenté — le paiement est acquis, le reçu se redemande au
 * support avec la référence.
 */

const pool = require('../../config/db');
const { sendMail, renderHtmlEmail, escapeHtml } = require('../mailService');
const { fmtDay } = require('../billing/billingTexts');
const { lireReglages } = require('./reglages');
const { masquerNom } = require('./achatRegles');

const prix = (montant, devise) => `${Number(montant).toLocaleString('fr-FR').replace(/\s/g, '\u202f')} ${devise === 'XAF' ? 'FCFA' : devise}`;

function nomOffre(r) {
  let noms = r.name_i18n;
  if (typeof noms === 'string') {
    try {
      noms = JSON.parse(noms);
    } catch {
      noms = null;
    }
  }
  return noms?.fr || r.plan_code;
}

/** Le contenu du reçu, sans rien envoyer (testé à part). */
function composerRecu(r, support) {
  const offre = `${nomOffre(r)} (${Number(r.duration_months) === 12 ? '1 an' : `${r.duration_months} mois`})`;
  const pour = masquerNom(r.nom) || 'le compte choisi';
  const lignes = [
    ['Offre', offre],
    ['Montant', prix(r.amount, r.currency)],
    ['Pour', pour],
    ['Actif jusqu\'au', fmtDay(r.ends_at)],
    ['Payé le', fmtDay(r.confirmed_at)],
    ['Référence', r.public_ref],
  ];
  const subject = `Reçu de votre achat AlanyaBox — ${r.public_ref}`;
  const text = `Merci pour votre achat sur alanyabox.com.\n\n${lignes.map(([k, v]) => `${k} : ${v}`).join('\n')}\n\n`
    + `L'abonnement est lié au compte : il n'y a rien à saisir dans l'application.\n`
    + (support ? `Une question ? Écrivez à ${support} en donnant la référence.\n` : '');
  const html = renderHtmlEmail({
    title: subject,
    preheader: `${offre} — ${prix(r.amount, r.currency)}`,
    eyebrow: 'AlanyaBox',
    heading: 'Merci pour votre achat',
    bodyHtml: `
      <p>Votre paiement sur alanyabox.com est confirmé.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:12px 0">
        ${lignes.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#6b7280">${escapeHtml(k)}</td><td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`).join('\n        ')}
      </table>
      <p>L'abonnement est lié au compte : il n'y a rien à saisir dans l'application.</p>
      ${support ? `<p>Une question ? Écrivez à ${escapeHtml(support)} en donnant la référence.</p>` : ''}`,
    accent: '#1f2937',
  });
  return { subject, text, html };
}

/** @returns {Promise<boolean>} vrai si un reçu est parti */
async function envoyerRecu(paymentId) {
  const [[r]] = await pool.execute(
    `SELECT sp.public_ref, sp.receipt_email, p.amount, p.currency, p.confirmed_at,
            pl.code AS plan_code, pl.name_i18n, pl.duration_months, u.nom, per.ends_at
       FROM site_purchase sp
       JOIN payment p ON p.id = sp.payment_id
       JOIN plan pl ON pl.id = p.plan_id
       LEFT JOIN users u ON u.alanyaID = p.alanyaID
       LEFT JOIN subscription_period per ON per.payment_id = p.id
      WHERE sp.payment_id = ?`,
    [paymentId],
  );
  if (!r?.receipt_email || !r.ends_at) return false;
  const [marque] = await pool.execute(
    'UPDATE site_purchase SET receipt_sent_at = NOW() WHERE payment_id = ? AND receipt_sent_at IS NULL',
    [paymentId],
  );
  if (marque.affectedRows !== 1) return false;
  const { support_email: support } = await lireReglages();
  await sendMail({ to: r.receipt_email, ...composerRecu(r, support) });
  return true;
}

/** L'adresse du reçu se garde 12 mois après l'achat (politique de confidentialité, § 11). */
const GARDE_ADRESSE_MOIS = 12;

/**
 * Efface l'adresse du reçu des achats de plus de 12 mois, payés ou non ; le
 * reste de l'achat demeure. Appelé chaque heure par le balayage de
 * l'abonnement, par lots : le passage suivant reprend la suite.
 *
 * @returns {Promise<number>} le nombre d'adresses effacées
 */
async function effacerAdressesRecus() {
  const [r] = await pool.execute(
    `UPDATE site_purchase SET receipt_email = NULL
      WHERE receipt_email IS NOT NULL AND created_at < NOW() - INTERVAL ${GARDE_ADRESSE_MOIS} MONTH
      LIMIT 500`,
  );
  if (r.affectedRows) {
    console.log(`[achat] ${r.affectedRows} adresse(s) de reçu effacée(s), achats de plus de ${GARDE_ADRESSE_MOIS} mois`);
  }
  return r.affectedRows;
}

module.exports = { envoyerRecu, composerRecu, effacerAdressesRecus, GARDE_ADRESSE_MOIS };
