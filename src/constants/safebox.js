/**
 * Coffre-fort (`safebox`) — constantes et valeurs par défaut.
 *
 * Conception : docs/conception/coffre-fort.html. Les valeurs réglables par
 * l'admin vivent dans `safebox_settings` (migration 101) ; celles-ci servent
 * quand la ligne manque, et de bornes.
 */

const Kio = 1024;
const Mio = 1024 * Kio;
const Gio = 1024 * Mio;

/** Les quatre types de fichiers (la famille), décidés par l'extension. */
const FAMILIES = Object.freeze(['photos', 'videos', 'audios', 'documents']);

/**
 * Les six dossiers racines, dans l'ordre d'affichage (décision du
 * 24/10/2026, migration 108). Les quatre premiers portent le nom d'une
 * famille et n'acceptent qu'elle : ils se remplissent depuis le téléphone.
 * Albums et Partager se remplissent à la main et acceptent tout.
 */
const OPEN_ROOTS = Object.freeze(['albums', 'partager']);
/**
 * Musique (lot 4, 22/12/2026, migration 130) : un 7e dossier, rempli à la
 * main, qui n'accepte que l'audio et se joue comme une liste de lecture.
 * Audios garde les vocaux des discussions.
 */
const MUSIC_ROOT = 'musique';
/**
 * Reçus (28/12/2026, migration 133) : un 8e dossier, où arrive ce que l'on
 * garde d'un envoi. Il accepte tout ; on range ensuite où l'on veut.
 */
const RECEIVED_ROOT = 'recus';
const ROOTS = Object.freeze([...FAMILIES, MUSIC_ROOT, ...OPEN_ROOTS, RECEIVED_ROOT]);
/** Les racines d'avant la migration 133, sans Reçus. */
const ROOTS_SANS_RECUS = Object.freeze(ROOTS.filter((r) => r !== RECEIVED_ROOT));
/** Les racines d'avant la migration 130, sans Musique. */
const ROOTS_SANS_MUSIQUE = Object.freeze(ROOTS_SANS_RECUS.filter((r) => r !== MUSIC_ROOT));

/**
 * Extensions acceptées par famille (décision du 15/10/2026 : la famille se
 * décide par l'extension). « documents » accepte en plus toute extension
 * absente des trois premières listes, et les fichiers sans extension.
 */
const DEFAULT_EXTENSIONS = Object.freeze({
  photos: Object.freeze(['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif']),
  // wmv à vob : ajoutés le 07/12/2026 (films rangés en documents, jamais
  // compressés). Pas « ts » : c'est aussi un fichier de code (TypeScript).
  videos: Object.freeze(['mp4', 'mov', 'm4v', 'mkv', '3gp', 'webm', 'avi',
    'wmv', 'flv', 'mpg', 'mpeg', 'mts', 'm2ts', 'vob']),
  audios: Object.freeze(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'amr']),
  documents: Object.freeze([
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
    'txt', 'csv', 'rtf', 'zip', 'rar', '7z', 'apk', 'tif', 'tiff', 'bmp', 'svg',
  ]),
});

/** Valeurs de la migration 101, si la ligne `safebox_settings` manque. */
const DEFAULT_SETTINGS = Object.freeze({
  base_quota_bytes: Gio,
  max_file_bytes: 1 * Gio,
  max_file_bytes_plus: 1 * Gio,
  max_depth: 5,
  max_folders: 500,
  // Budget de sortie (migration 118) : voir services/safebox/egress.js.
  egress_file_factor: 10,
  egress_file_floor_bytes: 2 * Gio,
  // Éteint le 21/12/2026 (migration 123) : on compte chez celui qui télécharge.
  egress_sender_daily_bytes: 0,
  egress_sender_daily_bytes_plus: 0,
  egress_personal_quota_factor: 3, // migration 119 : par jour, depuis minuit à Douala
  egress_monthly_factor: 3, // migration 123 : par mois calendaire
  share_downloads_per_day: 3, // migration 102 : par personne et par partage
  // Migration 132 : sa propre musique écoutée sans compter, jusqu'à 500 Mo par mois.
  egress_music_free_bytes: 500 * Mio,
  // Fournisseur des nouveaux fichiers (migration 121) : voir storage.js.
  storage_mode: 'mega',
  storage_r2_percent: 50,
  storage_mega_cap_bytes: 0,
  storage_r2_cap_bytes: 0,
  extensions: null,
  last_reconcile_at: null,
});

/**
 * Taille d'un bloc chez MEGA. Le lot 0 (15/10/2026) a écarté l'envoi en
 * morceaux de S3 : une coupure y fait parfois abandonner l'envoi entier. Un
 * fichier est donc rangé en blocs indépendants, un objet S4 chacun ; une
 * coupure ne coûte que le bloc en cours.
 */
const BLOCK_BYTES = 8 * Mio;

/** Plus gros aperçu chiffré accepté (une image d'environ 480 px). */
const MAX_PREVIEW_BYTES = 256 * Kio;

/**
 * Surcoût toléré entre la taille d'origine et la taille stockée : le
 * chiffrement par blocs ajoute 16 octets par bloc chiffré et un en-tête.
 */
const CIPHER_OVERHEAD_RATIO = 0.01;
const CIPHER_OVERHEAD_FLOOR = 64 * Kio;

/** Durée de validité des adresses signées. */
const UPLOAD_URL_TTL_S = 24 * 60 * 60;
const DOWNLOAD_URL_TTL_S = 15 * 60;
const PREVIEW_URL_TTL_S = 60 * 60;

/** Adresses d'envoi rendues en une réponse ; les suivantes se demandent. */
const BLOCK_URLS_PER_CALL = 64;

const FOLDER_NAME_MAX = 80;
const FILE_NAME_MAX = 180;
const PAGE_SIZE = 100;

/**
 * Éléments d'un partage en lot (un album, une sélection), lot 9. Au-delà,
 * l'expéditeur envoie en plusieurs fois.
 */
const SHARE_MAX_ITEMS = 500;

/** Partages par page de l'onglet « Reçus ». */
const RECEIVED_PAGE_SIZE = 30;

/** Empreintes vérifiées en une demande par la sauvegarde automatique (lot 10). */
const BACKUP_CHECK_MAX = 500;

/**
 * Commentaire d'une photo (décision du 18/10/2026) : 200 caractères de texte,
 * 5 minutes d'audio. L'application enregistre en AAC mono ~64 kbit/s, soit
 * environ 2,4 Mo pour 5 minutes ; 6 Mio laissent la marge d'un débit plus haut.
 */
const NOTE_TEXT_MAX = 200;
const NOTE_AUDIO_MAX_MS = 5 * 60 * 1000;
const NOTE_AUDIO_MAX_BYTES = 6 * Mio;

/**
 * Niveau de l'application (`kNiveauApp`) qui respecte les partages sans
 * enregistrement (24/12/2026) : en dessous, le contenu d'un tel partage n'est
 * pas servi au destinataire — l'application proposerait encore de le garder.
 */
const NIVEAU_APP_SANS_ENREGISTREMENT = 3;

module.exports = {
  NIVEAU_APP_SANS_ENREGISTREMENT,
  Kio,
  Mio,
  Gio,
  FAMILIES,
  OPEN_ROOTS,
  MUSIC_ROOT,
  RECEIVED_ROOT,
  ROOTS,
  ROOTS_SANS_RECUS,
  ROOTS_SANS_MUSIQUE,
  DEFAULT_EXTENSIONS,
  DEFAULT_SETTINGS,
  BLOCK_BYTES,
  MAX_PREVIEW_BYTES,
  CIPHER_OVERHEAD_RATIO,
  CIPHER_OVERHEAD_FLOOR,
  UPLOAD_URL_TTL_S,
  DOWNLOAD_URL_TTL_S,
  PREVIEW_URL_TTL_S,
  BLOCK_URLS_PER_CALL,
  FOLDER_NAME_MAX,
  FILE_NAME_MAX,
  PAGE_SIZE,
  SHARE_MAX_ITEMS,
  RECEIVED_PAGE_SIZE,
  BACKUP_CHECK_MAX,
  NOTE_TEXT_MAX,
  NOTE_AUDIO_MAX_MS,
  NOTE_AUDIO_MAX_BYTES,
};
