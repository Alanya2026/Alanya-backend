/**
 * L'offre publique (GET /api/billing/public-offer, sans authentification) :
 * toute la grille vendue, Découverte comprise (lot 4, 31/12/2026).
 *
 * Mêmes sources, même ordre et mêmes informations que les offres du site
 * (site/contenuSite.js, `offres`) : les offres actives et payantes du
 * catalogue, par `sort_order` puis numéro, avec leur espace, leur plus gros
 * fichier, leurs marques « mise en avant » et « recommandée » et leurs
 * fonctionnalités ; Découverte, telle que l'essai (billing_settings.trial_days)
 * et le coffre gratuit (safebox_settings) la définissent. Une offre désactivée
 * (is_active = 0) n'y paraît jamais.
 *
 * `model` et `plan` (l'offre mise en avant, getSalePlan) restent ceux d'avant,
 * pour qui les lit déjà. Champs nommés comme ceux de GET /api/billing/offer ;
 * noms et descriptions en i18n ({ fr, en, zh }), comme `plan.name`.
 */

const { listPlans, listFeatures, getPlan } = require('./catalog');
const { getBillingSettings } = require('./settings');
const { getSalePlan } = require('./activationCodes');
const { billingModel } = require('./rules');
const { getSafeboxSettings } = require('../safebox/settings');

/** Le nom de Découverte, comme dans l'application (safeboxSubscriptionFreeName). */
const NOM_DECOUVERTE = Object.freeze({ fr: 'Découverte', en: 'Discovery', zh: '体验版' });

const octets = (v) => (v == null ? null : Number(v));

/** Les champs historiques de `plan`. */
const fiche = (p) => ({
  code: p.code,
  name: p.name_i18n,
  durationMonths: Number(p.duration_months),
  price: Number(p.price_amount),
  currency: p.currency,
});

/**
 * La réponse, à partir de ce que lit `lireOffrePublique` (sans base : testée
 * seule). `plans` : listPlans({ activeOnly: true }) ; `features` :
 * listFeatures() ; `safebox` : getSafeboxSettings().
 */
function offrePublique({
  settings, salePlan = null, plans = [], features = [], safebox = {},
}) {
  // Sans valeur propre, ce que le coffre accorde vraiment : mêmes replis que
  // le site (site/contenuSite.js, offrePayante), pour ne jamais diverger.
  const base = Number(safebox.baseQuotaBytes) || null;
  const fichierAbonne = Math.max(
    Number(safebox.maxFileBytes) || 0,
    Number(safebox.maxFileBytesPlus) || 0,
  ) || null;
  const payantes = plans
    .filter((p) => Number(p.is_active) === 1 && Number(p.price_amount) > 0)
    .map((p) => ({
      ...fiche(p),
      safeboxBytes: octets(p.safebox_bytes) ?? base,
      maxFileBytes: octets(p.safebox_max_file_bytes) ?? fichierAbonne,
      featured: Number(p.is_featured) === 1,
      recommended: Number(p.is_recommended) === 1,
      features: [...(p.features || [])].sort(),
    }));
  const utilisees = new Set(payantes.flatMap((o) => o.features));
  const jours = Number(settings?.trial_days) || 0;
  return {
    model: billingModel(settings),
    plan: salePlan ? fiche(salePlan) : null,
    discovery: {
      name: NOM_DECOUVERTE,
      days: jours,
      months: Math.round(jours / 30),
      safeboxBytes: Number(safebox.baseQuotaBytes) || null,
      maxFileBytes: Number(safebox.maxFileBytes) || null,
    },
    plans: payantes,
    features: features
      .filter((f) => utilisees.has(f.code))
      .map((f) => ({ code: f.code, name: f.name_i18n, description: f.description_i18n })),
  };
}

async function lireOffrePublique() {
  const [settings, sale, plans, features, safebox] = await Promise.all([
    getBillingSettings(),
    getSalePlan(),
    listPlans({ activeOnly: true }),
    listFeatures(),
    getSafeboxSettings(),
  ]);
  const salePlan = sale ? await getPlan(sale.id) : null;
  return offrePublique({
    settings, salePlan, plans, features, safebox,
  });
}

module.exports = { offrePublique, lireOffrePublique, NOM_DECOUVERTE };
