/**
 * Logiciel qui porte une session (`appareils.client`, migration 126).
 *
 *   messagerie = l'application Alanya ;
 *   coffre     = le Coffre-fort de bureau, sans messagerie : il ne compte pas
 *                pour le chiffrement et n'est pas concerné par la version
 *                minimale de l'application.
 *
 * Module sans dépendance : la connexion, la socket et le registre des
 * appareils s'en servent sans se charger les uns les autres.
 */
const CLIENT_MESSAGERIE = 'messagerie';
const CLIENT_COFFRE = 'coffre';
const VALID_CLIENTS = new Set([CLIENT_MESSAGERIE, CLIENT_COFFRE]);
// Seule application de bureau distribuée : le Coffre. Un Coffre qui ne
// déclare pas `client` (versions d'avant la 126) se reconnaît à sa plateforme.
const PLATEFORMES_COFFRE = new Set(['windows', 'linux']);

/**
 * Le client d'une session : celui déclaré s'il est connu, sinon déduit de la
 * plateforme. Jamais d'erreur : une valeur inconnue vaut l'absence.
 */
function normalizeClient(client, platform) {
  const v = String(client || '').trim().toLowerCase();
  if (VALID_CLIENTS.has(v)) return v;
  const p = String(platform || '').trim().toLowerCase();
  return PLATEFORMES_COFFRE.has(p) ? CLIENT_COFFRE : CLIENT_MESSAGERIE;
}

module.exports = { CLIENT_MESSAGERIE, CLIENT_COFFRE, normalizeClient };
