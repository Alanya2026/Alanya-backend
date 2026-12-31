/** Refus métier du contenu du site : un code stable, un statut HTTP, un détail facultatif. */
class SiteError extends Error {
  constructor(code, status, message, details = undefined) {
    super(message);
    this.name = 'SiteError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

module.exports = { SiteError };
