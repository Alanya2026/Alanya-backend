/**
 * Texte du site alanyabox.com : un Markdown restreint, rendu en HTML ici seul.
 *
 * Les questions de l'aide et les documents légaux s'écrivent dans le
 * back-office. Le texte saisi n'est jamais du HTML : tout est échappé, puis
 * seules les marques ci-dessous produisent des balises. Un compte du panneau
 * détourné ne peut donc pas glisser de script ni de faux formulaire sur le
 * site. Le site et l'aperçu du back-office reçoivent le même HTML, produit par
 * cette seule fonction.
 *
 * Blocs, séparés par une ligne vide :
 *   ## Titre {#ancre}        intertitre d'un document ; ancre facultative
 *   - élément                liste à puces (une ligne par élément ; une ligne
 *                            qui commence par deux espaces continue l'élément)
 *   1. élément               liste numérotée
 *   > [!alerte] Titre        encadré : alerte ou info, icône facultative
 *   > texte                  (« > [!info compress] Titre »)
 *   {jeton}                  seul dans son paragraphe : un bloc calculé
 *   autre texte              paragraphe ; ses lignes se joignent par une espace
 *
 * En ligne : **gras**, *italique*, `code`, [texte](lien), {jeton}.
 * Liens permis : https://…, mailto:adresse, une page du site (offres,
 * conditions#fin, /aide…) ou une ancre (#drive).
 *
 * Les jetons sont fournis par l'appelant (contenuSite.js) : {support} devient
 * l'adresse de support en lien, {prix_annuels} la liste des prix… Le texte
 * suit ainsi les réglages et les offres sans qu'on le réécrive.
 */

const INSEC = '\u00a0';
const FINE = '\u202f';

/** Pages du site, et leur adresse propre. */
const PAGES = new Map([
  ['', '/'],
  ['index', '/'],
  ['accueil', '/'],
  ['offres', '/offres'],
  ['aide', '/aide'],
  ['android', '/android'],
  ['coffre', '/coffre'],
  ['confidentialite', '/confidentialite'],
  ['conditions', '/conditions'],
  ['licences', '/licences'],
]);

/** Icônes de la planche du site (maquettes-sites/assets/icones.svg). */
const ICONES = new Set([
  'lock', 'chat', 'phone', 'video', 'route', 'pin', 'vault', 'finger', 'translate', 'shield',
  'download', 'mobile', 'laptop', 'check', 'arrow', 'users', 'image', 'music', 'file', 'wallet',
  'sync', 'eye', 'compress', 'send', 'sos', 'qr', 'menu', 'close', 'mail', 'copy', 'search',
  'checks', 'attach', 'smile', 'camera', 'mic', 'calendar', 'help', 'info', 'globe', 'key',
  'user', 'back', 'star',
]);

const ENCADRES = {
  alerte: { classe: 'encadre alerte', icone: 'sos' },
  info: { classe: 'encadre', icone: 'info' },
};

const EMAIL = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}$/i;
const ANCRE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Texte entre balises : seuls &, < et > comptent. Les apostrophes restent lisibles. */
const escTexte = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const escAttr = (s) => escTexte(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const ico = (nom) => `<svg aria-hidden="true"><use href="#i-${nom}"/></svg>`;
const losange = (nom, cls = '') => `<span class="losange${cls ? ` ${cls}` : ''}">${ico(nom)}</span>`;

/**
 * Adresse d'un lien, ou null s'il n'est pas permis.
 * « conditions.html#fin » (forme des maquettes) devient « /conditions#fin ».
 */
function cible(url) {
  const u = String(url ?? '').trim();
  if (/^https:\/\/[^\s<>"'`\\]+$/i.test(u)) return u;
  if (/^mailto:/i.test(u)) {
    const adresse = u.slice(7);
    return EMAIL.test(adresse) ? `mailto:${adresse}` : null;
  }
  if (/^#[a-z0-9-]+$/.test(u)) return u;
  const m = /^\/?([a-z]*)(?:\.html)?(#[a-z0-9-]+)?$/.exec(u);
  if (!m || !PAGES.has(m[1])) return null;
  return PAGES.get(m[1]) + (m[2] || '');
}

/** Ancre tirée d'un titre : « 3. Coffre-fort » → « 3-coffre-fort ». */
function ancreDe(titre) {
  return String(titre ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'section';
}

/** Typographie française, dans le texte seulement (comme typo() du générateur). */
function typo(html) {
  return String(html ?? '').split(/(<[^>]+>)/).map((t, i) => {
    if (i % 2 === 1 || !t.trim()) return t;
    return t
      .replace(/(\d) (?=\d{3}\b)/g, `$1${FINE}`)
      .replace(/(\d) (Go|Mo|To|Ko|FCFA|jours?|mois|ans?|heures?|minutes?|%|px|membres|stickers|pays|offres)\b/g, `$1${INSEC}$2`)
      .replace(/ ([?!;:»])/g, `${INSEC}$1`)
      .replace(/« /g, `«${INSEC}`);
  }).join('');
}

const EN_LIGNE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=\S)(.+?)(?<=\S)\*|\{([a-z_]+)\}/g;

function enLigne(texte, ctx, { profondeur = 0, dansLien = false } = {}) {
  let html = '';
  let dernier = 0;
  for (const m of String(texte).matchAll(EN_LIGNE)) {
    html += escTexte(texte.slice(dernier, m.index));
    dernier = m.index + m[0].length;
    const [tout, code, libelle, url, gras, italique, jeton] = m;
    const suite = { profondeur: profondeur + 1, dansLien };
    if (code !== undefined) {
      html += `<code>${escTexte(code)}</code>`;
    } else if (libelle !== undefined) {
      const href = dansLien ? null : cible(url);
      if (!href) {
        ctx.erreurs.push(dansLien ? `Lien dans un lien : ${url}` : `Lien refusé : ${url}`);
        html += escTexte(tout);
      } else {
        html += `<a href="${escAttr(href)}">${enLigne(libelle, ctx, { profondeur: profondeur + 1, dansLien: true })}</a>`;
      }
    } else if (gras !== undefined) {
      html += profondeur < 3 ? `<strong>${enLigne(gras, ctx, suite)}</strong>` : escTexte(tout);
    } else if (italique !== undefined) {
      html += profondeur < 3 ? `<em>${enLigne(italique, ctx, suite)}</em>` : escTexte(tout);
    } else {
      const j = ctx.jetons[jeton];
      if (j && (dansLien ? j.texte != null : j.html != null)) {
        html += dansLien ? escTexte(j.texte) : j.html;
      } else {
        ctx.erreurs.push(j?.bloc != null
          ? `Le jeton {${jeton}} doit être seul dans son paragraphe`
          : `Jeton inconnu : {${jeton}}`);
        html += escTexte(tout);
      }
    }
  }
  return html + escTexte(String(texte).slice(dernier));
}

/** Texte nu d'une ligne (pour le sommaire) : marques et liens retirés. */
function texteNu(ligne, jetons = {}) {
  return String(ligne ?? '')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\{([a-z_]+)\}/g, (t, nom) => (jetons[nom]?.texte != null ? jetons[nom].texte : t))
    .replace(/\*\*|\*|`/g, '');
}

const DEBUT_BLOC = /^(##\s|>|- |\d+\. )/;

function decouper(texte) {
  const lignes = String(texte ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocs = [];
  let i = 0;
  const items = (motif) => {
    const out = [];
    while (i < lignes.length && motif.test(lignes[i])) {
      let item = lignes[i].replace(motif, '');
      i += 1;
      while (i < lignes.length && /^ {2,}\S/.test(lignes[i])) {
        item += ` ${lignes[i].trim()}`;
        i += 1;
      }
      out.push(item.trim());
    }
    return out;
  };
  while (i < lignes.length) {
    const ligne = lignes[i];
    if (!ligne.trim()) {
      i += 1;
      continue;
    }
    const titre = /^##\s+(.+?)(?:\s+\{#([^}]*)\})?\s*$/.exec(ligne);
    if (titre) {
      blocs.push({ type: 'titre', texte: titre[1], ancre: titre[2] ?? null });
      i += 1;
    } else if (/^>/.test(ligne)) {
      const contenu = [];
      while (i < lignes.length && /^>/.test(lignes[i])) {
        contenu.push(lignes[i].replace(/^> ?/, ''));
        i += 1;
      }
      const tete = /^\[!([a-z]+)(?:\s+([a-z]+))?\]\s*(.*)$/.exec(contenu[0] || '');
      blocs.push({
        type: 'encadre',
        genre: tete ? tete[1] : 'info',
        icone: tete ? tete[2] || null : null,
        titre: tete ? tete[3].trim() : '',
        corps: (tete ? contenu.slice(1) : contenu).join('\n'),
      });
    } else if (/^- /.test(ligne)) {
      blocs.push({ type: 'liste', items: items(/^- /) });
    } else if (/^\d+\. /.test(ligne)) {
      blocs.push({ type: 'numeros', items: items(/^\d+\. /) });
    } else {
      const p = [];
      while (i < lignes.length && lignes[i].trim() && (p.length === 0 || !DEBUT_BLOC.test(lignes[i]))) {
        p.push(lignes[i].trim());
        i += 1;
      }
      blocs.push({ type: 'paragraphe', texte: p.join(' ') });
    }
  }
  return blocs;
}

/**
 * Rend un texte.
 *
 * @param {string} texte
 * @param {object} [options]
 * @param {object} [options.jetons]  { nom: { html, texte, bloc } } — HTML sûr, produit par le code
 * @param {boolean} [options.document]  intertitres et encadrés permis, premier paragraphe en chapeau
 * @returns {{ html: string, sections: {ancre: string, titre: string}[], erreurs: string[] }}
 */
function rendre(texte, { jetons = {}, document = false } = {}) {
  const ctx = { jetons, erreurs: [] };
  const sections = [];
  const ancres = new Set();
  let html = '';
  let chapeau = document;

  for (const b of decouper(texte)) {
    if (b.type === 'titre') {
      if (!document) {
        ctx.erreurs.push('Intertitre (##) réservé aux documents');
        html += `<p>${enLigne(b.texte, ctx)}</p>`;
        continue;
      }
      let ancre = b.ancre ?? ancreDe(texteNu(b.texte, jetons));
      if (!ANCRE.test(ancre)) {
        ctx.erreurs.push(`Ancre refusée : {#${ancre}} (minuscules, chiffres et tirets)`);
        ancre = ancreDe(ancre);
      }
      if (ancres.has(ancre)) ctx.erreurs.push(`Ancre en double : #${ancre}`);
      ancres.add(ancre);
      sections.push({ ancre, titre: texteNu(b.texte, jetons) });
      html += `<h2 id="${ancre}">${enLigne(b.texte, ctx)}</h2>`;
      chapeau = false;
    } else if (b.type === 'paragraphe') {
      const seul = /^\{([a-z_]+)\}$/.exec(b.texte);
      if (seul && jetons[seul[1]]?.bloc != null) {
        html += jetons[seul[1]].bloc;
      } else {
        html += `<p${chapeau ? ' class="intro"' : ''}>${enLigne(b.texte, ctx)}</p>`;
      }
      chapeau = false;
    } else if (b.type === 'liste' || b.type === 'numeros') {
      const balise = b.type === 'liste' ? 'ul' : 'ol';
      html += `<${balise}>${b.items.map((x) => `<li>${enLigne(x, ctx)}</li>`).join('')}</${balise}>`;
      chapeau = false;
    } else {
      if (!document) ctx.erreurs.push('Encadré (>) réservé aux documents');
      const genre = ENCADRES[b.genre];
      if (!genre) ctx.erreurs.push(`Encadré inconnu : [!${b.genre}] (alerte ou info)`);
      const icone = b.icone || (genre || ENCADRES.info).icone;
      if (!ICONES.has(icone)) ctx.erreurs.push(`Icône inconnue : ${icone}`);
      // Dans un encadré : paragraphes et listes seulement (ni intertitre, ni encadré).
      const interieur = rendre(b.corps, { jetons });
      ctx.erreurs.push(...interieur.erreurs);
      html += `<div class="${(genre || ENCADRES.info).classe}">${losange(ICONES.has(icone) ? icone : 'info', 'petit')}<div>`
        + `${b.titre ? `<b class="titre-encadre">${enLigne(b.titre, ctx)}</b>` : ''}${interieur.html}</div></div>`;
      chapeau = false;
    }
  }
  return { html: typo(html), sections, erreurs: [...new Set(ctx.erreurs)] };
}

/**
 * Une ligne seule, sans bloc (sous-titre, ligne de contact) : marques en
 * ligne et jetons, pas de paragraphe autour.
 */
function rendreLigne(texte, { jetons = {} } = {}) {
  const ctx = { jetons, erreurs: [] };
  const ligne = String(texte ?? '').replace(/\s*\n\s*/g, ' ').trim();
  return { html: typo(enLigne(ligne, ctx)), erreurs: [...new Set(ctx.erreurs)] };
}

module.exports = {
  rendre,
  rendreLigne,
  cible,
  ancreDe,
  typo,
  escTexte,
  escAttr,
  losange,
  PAGES,
  ICONES,
  ANCRE,
};
