/**
 * Appareils qui comptent pour le chiffrement : ceux qui font de la messagerie.
 *
 * Le Coffre-fort de bureau (`appareils.client = 'coffre'`, migration 126) a
 * une ligne `appareils` comme un téléphone, mais ne lit aucun message et ne
 * publiera jamais de clés. Le compter faisait échouer la règle « tous les
 * appareils actifs ont des clés » : un Coffre connecté gardait en clair toutes
 * les conversations de son propriétaire. Il ne doit pas non plus recevoir
 * d'enveloppe, ni de boîte de groupe : il ne les ouvrirait jamais.
 *
 * Les requêtes portent le marqueur `/*messagerie*\/` dans la condition de
 * jointure ou le WHERE sur `appareils a`. Il devient le filtre, ou rien si la
 * colonne n'existe pas encore (migration 126 non jouée) : le chiffrement garde
 * alors son comportement d'avant au lieu de tomber en erreur.
 */
const MARQUEUR = '/*messagerie*/';
const FILTRE = "AND a.client <> 'coffre'";

async function requeteAppareilsMessagerie(conn, methode, sql, params) {
  if (!sql.includes(MARQUEUR)) throw new Error('requête sans marqueur /*messagerie*/');
  try {
    return await conn[methode](sql.split(MARQUEUR).join(FILTRE), params);
  } catch (e) {
    if (!e || e.code !== 'ER_BAD_FIELD_ERROR') throw e;
    return conn[methode](sql.split(MARQUEUR).join(''), params);
  }
}

module.exports = { requeteAppareilsMessagerie, MARQUEUR, FILTRE };
