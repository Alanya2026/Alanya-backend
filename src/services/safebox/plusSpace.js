/**
 * Espace du coffre-fort d'un compte.
 *
 * Grille des offres (lot 5, décisions des 22 et 23/12/2026, migration 131) :
 *   1. un compte admin (type_compte 1 à 4) à qui le super-admin a donné un
 *      espace (`safebox_account.quota_override_bytes`) : cet espace, au-dessus
 *      des abonnements, et des fichiers jusqu'à 10 Go ;
 *   2. une période payée en cours : l'espace et la taille de fichier de son
 *      offre (`plan.safebox_bytes`, `plan.safebox_max_file_bytes`), QUELLE QUE
 *      SOIT la phase de l'abonnement — qui a payé a ce qu'il a payé, même
 *      pendant la période de grâce (avant le 23/12/2026, la grâce donnait à
 *      tous l'espace de base, qui faisait alors 10 Go) ;
 *   3. l'équipe sans espace donné, et le compte officiel : l'offre la plus
 *      généreuse en vente ;
 *   4. sinon l'offre gratuite (réglages du coffre : 1 Go, 300 Mo).
 *
 * Une panne de la base ou une migration absente donne l'espace de base :
 * refuser un dépôt à un abonné le temps d'une panne est un moindre mal que
 * d'offrir l'espace d'une offre à qui n'a pas payé.
 */

const pool = require('../../config/db');
const { ACCOUNT_TYPE } = require('../../constants/accountTypes');

/** Taille maximale d'un fichier pour un compte admin (la plus grande de la grille). */
const ADMIN_MAX_FILE_BYTES = 10 * 1024 ** 3;

const SQL_COMPTE = (avecEspaceDonne) => `
  SELECT u.type_compte, u.account_type,
         ${avecEspaceDonne ? '(SELECT a.quota_override_bytes FROM safebox_account a WHERE a.alanyaID = u.alanyaID)' : 'NULL'} AS override_bytes,
         (SELECT MAX(sp.ends_at) FROM subscription_period sp
           WHERE sp.alanyaID = u.alanyaID AND sp.starts_at <= ? AND sp.ends_at > ?) AS covered_until,
         (SELECT MAX(p.safebox_bytes) FROM subscription_period sp JOIN plan p ON p.id = sp.plan_id
           WHERE sp.alanyaID = u.alanyaID AND sp.starts_at <= ? AND sp.ends_at > ?) AS plan_bytes,
         (SELECT MAX(p.safebox_max_file_bytes) FROM subscription_period sp JOIN plan p ON p.id = sp.plan_id
           WHERE sp.alanyaID = u.alanyaID AND sp.starts_at <= ? AND sp.ends_at > ?) AS plan_max_file
    FROM users u WHERE u.alanyaID = ?`;

const SQL_COMPTE_AVANT_129 = `
  SELECT u.type_compte, u.account_type, NULL AS override_bytes,
         (SELECT MAX(sp.ends_at) FROM subscription_period sp
           WHERE sp.alanyaID = u.alanyaID AND sp.starts_at <= ? AND sp.ends_at > ?) AS covered_until,
         (SELECT MAX(p.safebox_bytes) FROM subscription_period sp JOIN plan p ON p.id = sp.plan_id
           WHERE sp.alanyaID = u.alanyaID AND sp.starts_at <= ? AND sp.ends_at > ?) AS plan_bytes,
         NULL AS plan_max_file
    FROM users u WHERE u.alanyaID = ?`;

/** Un compte qui ouvre l'administration (admin, super-admin, gestionnaires). */
function isStaff(typeCompte) {
  return Number(typeCompte) >= 1;
}

function createPlusSpace({
  db = pool,
  clock = () => new Date(),
} = {}) {
  /** La requête du compte, de la plus récente à la plus ancienne des migrations. */
  async function lireCompte(alanyaID, now) {
    const p = [now, now, now, now, now, now, alanyaID];
    for (const sql of [SQL_COMPTE(true), SQL_COMPTE(false)]) {
      try {
        const [[u]] = await db.query(sql, p);
        return u;
      } catch (e) {
        if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
      }
    }
    const [[u]] = await db.query(SQL_COMPTE_AVANT_129, [now, now, now, now, alanyaID]);
    return u;
  }

  /**
   * @returns {{ quotaBytes: number, maxFileBytes: number, plus: boolean, override?: boolean }}
   */
  async function spaceFor(alanyaID, settings) {
    const base = { quotaBytes: settings.baseQuotaBytes, maxFileBytes: settings.maxFileBytes, plus: false };
    const now = clock();
    try {
      const u = await lireCompte(alanyaID, now);
      if (!u) return base;
      const fichierPayant = Math.max(settings.maxFileBytes, settings.maxFileBytesPlus || 0);
      // 1. L'espace donné par le super-admin à un compte admin.
      if (isStaff(u.type_compte) && u.override_bytes != null) {
        return {
          quotaBytes: Number(u.override_bytes),
          maxFileBytes: Math.max(fichierPayant, ADMIN_MAX_FILE_BYTES),
          plus: true,
          override: true,
        };
      }
      // 2. Une période payée en cours.
      const couvert = u.covered_until && new Date(u.covered_until) > now;
      if (couvert) {
        return {
          quotaBytes: Math.max(settings.baseQuotaBytes, u.plan_bytes == null ? 0 : Number(u.plan_bytes)),
          maxFileBytes: Math.max(settings.maxFileBytes, u.plan_max_file == null ? fichierPayant : Number(u.plan_max_file)),
          plus: true,
        };
      }
      // 3. L'équipe et le compte officiel : l'offre la plus généreuse en vente.
      if (isStaff(u.type_compte) || Number(u.account_type) === ACCOUNT_TYPE.OFFICIEL) {
        let m;
        try {
          [[m]] = await db.query(
            'SELECT MAX(safebox_bytes) AS b, MAX(safebox_max_file_bytes) AS f FROM plan WHERE is_active = 1',
          );
        } catch (e) {
          if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
          [[m]] = await db.query('SELECT MAX(safebox_bytes) AS b, NULL AS f FROM plan WHERE is_active = 1');
        }
        return {
          quotaBytes: Math.max(settings.baseQuotaBytes, m?.b == null ? 0 : Number(m.b)),
          maxFileBytes: Math.max(fichierPayant, m?.f == null ? 0 : Number(m.f)),
          plus: true,
        };
      }
      return base;
    } catch (e) {
      console.warn('[Coffre] espace des offres indisponible, espace de base :', e.code || e.message);
      return base;
    }
  }

  return { spaceFor };
}

module.exports = { createPlusSpace, isStaff, ADMIN_MAX_FILE_BYTES };
