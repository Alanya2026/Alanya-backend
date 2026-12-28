/**
 * `node src/services/safebox/rules.test.js` — règles du coffre-fort, sans base
 * ni réseau.
 */

const assert = require('assert');
const R = require('./rules');
const { SafeboxError } = require('./errors');
const { DEFAULT_EXTENSIONS, Mio, Gio } = require('../../constants/safebox');

let ok = 0;
const test = (nom, fn) => {
  try {
    fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};
const refuse = (fn, code) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof SafeboxError, `SafeboxError attendue, reçu ${e}`);
    assert.strictEqual(e.code, code);
    return e;
  }
  throw new Error(`${code} attendu, rien levé`);
};

const EXT = R.extensionsFrom(null);

test('nom : bords retirés, forme Unicode normalisée', () => {
  assert.strictEqual(R.normalizeName('  Mariage  ', 80), 'Mariage');
  // « É » et « é » écrits en deux points de code (lettre + accent) deviennent un seul.
  assert.strictEqual(R.normalizeName('E\u0301te\u0301', 80), '\u00c9t\u00e9');
});

test('nom : vide, « . », « .. », séparateurs et contrôles refusés', () => {
  for (const n of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a\nb', 'a\u0000b', null, 42]) {
    refuse(() => R.normalizeName(n, 80), 'SAFEBOX_INVALID_NAME');
  }
});

test('nom : longueur comptée en caractères, pas en octets', () => {
  assert.strictEqual(R.normalizeName('é'.repeat(80), 80).length, 80);
  const e = refuse(() => R.normalizeName('a'.repeat(81), 80), 'SAFEBOX_INVALID_NAME');
  assert.strictEqual(e.extra.max, 80);
});

test('extension : minuscules, sans point ; aucune pour un fichier caché ou douteux', () => {
  assert.strictEqual(R.extensionOf('Photo.JPG'), 'jpg');
  assert.strictEqual(R.extensionOf('archive.tar.gz'), 'gz');
  assert.strictEqual(R.extensionOf('.profil'), '');
  assert.strictEqual(R.extensionOf('sans-extension'), '');
  assert.strictEqual(R.extensionOf('fin.'), '');
  assert.strictEqual(R.extensionOf('x.extensiontroplongue'), '');
  assert.strictEqual(R.extensionOf('x.é'), '');
});

test('famille : par extension (décision du 15/10/2026)', () => {
  assert.strictEqual(R.familyOf('jpg', EXT), 'photos');
  assert.strictEqual(R.familyOf('heic', EXT), 'photos');
  assert.strictEqual(R.familyOf('mp4', EXT), 'videos');
  assert.strictEqual(R.familyOf('opus', EXT), 'audios');
  assert.strictEqual(R.familyOf('pdf', EXT), 'documents');
  // Un scan en .tiff est un document, pas une photo.
  assert.strictEqual(R.familyOf('tiff', EXT), 'documents');
  // 07/12/2026 : des films rangés en documents, jamais compressés.
  for (const ext of ['mkv', 'wmv', 'flv', 'mpg', 'mpeg', 'mts', 'm2ts', 'vob']) {
    assert.strictEqual(R.familyOf(ext, EXT), 'videos', ext);
  }
  // « ts » est aussi du code (TypeScript) : reste un document.
  assert.strictEqual(R.familyOf('ts', EXT), 'documents');
  // Inconnue ou absente : documents.
  assert.strictEqual(R.familyOf('xyz', EXT), 'documents');
  assert.strictEqual(R.familyOf('', EXT), 'documents');
});

test('renommer : même extension toujours permis, même si les listes ont changé (07/12/2026)', () => {
  // Un .wmv déposé quand c'était un document : renommé, il reste un document.
  assert.deepStrictEqual(R.assertRename('documents', 'wmv', 'Mariage 2019.wmv', EXT), { ext: 'wmv', famille: 'documents' });
  assert.deepStrictEqual(R.assertRename('documents', null, 'LISEZMOI', EXT), { ext: '', famille: 'documents' });
  // Changer d'extension : la famille doit suivre.
  refuse(() => R.assertRename('documents', 'wmv', 'film.mp4', EXT), 'SAFEBOX_WRONG_FAMILY');
  assert.deepStrictEqual(R.assertRename('videos', 'mkv', 'film.mp4', EXT), { ext: 'mp4', famille: 'videos' });
  refuse(() => R.assertRename('photos', 'jpg', 'photo.pdf', EXT), 'SAFEBOX_WRONG_FAMILY');
});

test('famille : un fichier dans le mauvais dossier est refusé, avec le bon dossier', () => {
  assert.deepStrictEqual(R.assertFamily('photos', 'carte.jpg', EXT), { ext: 'jpg', famille: 'photos' });
  const e = refuse(() => R.assertFamily('photos', 'acte.pdf', EXT), 'SAFEBOX_WRONG_FAMILY');
  assert.strictEqual(e.extra.expectedRoot, 'documents');
  refuse(() => R.assertFamily('documents', 'photo.jpg', EXT), 'SAFEBOX_WRONG_FAMILY');
  assert.strictEqual(R.assertFamily('documents', 'LISEZMOI', EXT).famille, 'documents');
});

test('six dossiers (24/10/2026) : Albums et Partager acceptent tout, avec la famille du fichier', () => {
  assert.deepStrictEqual(R.assertFamily('albums', 'acte.pdf', EXT), { ext: 'pdf', famille: 'documents' });
  assert.deepStrictEqual(R.assertFamily('albums', 'plage.heic', EXT), { ext: 'heic', famille: 'photos' });
  assert.deepStrictEqual(R.assertFamily('partager', 'chantier.zip', EXT), { ext: 'zip', famille: 'documents' });
  assert.deepStrictEqual(R.assertFamily('partager', 'mariage.mp4', EXT), { ext: 'mp4', famille: 'videos' });
  assert.strictEqual(R.acceptsFamily('albums', 'videos'), true);
  assert.strictEqual(R.acceptsFamily('partager', 'audios'), true);
  assert.strictEqual(R.acceptsFamily('photos', 'videos'), false);
  assert.strictEqual(R.acceptsFamily('videos', 'videos'), true);
  // Musique (lot 4) : l'audio seulement.
  assert.strictEqual(R.acceptsFamily('musique', 'audios'), true);
  for (const f of ['photos', 'videos', 'documents']) assert.strictEqual(R.acceptsFamily('musique', f), false);
  assert.deepStrictEqual(R.assertFamily('musique', 'chant.mp3', EXT), { ext: 'mp3', famille: 'audios' });
  // Un nom de dossier n'est pas une famille : « albums » ne sort jamais de familyOf.
  for (const ext of ['jpg', 'mp4', 'mp3', 'pdf', 'xyz', '']) {
    assert.ok(['photos', 'videos', 'audios', 'documents'].includes(R.familyOf(ext, EXT)));
  }
});

test('extensions : surcharge par famille, les autres gardent celles du code', () => {
  const e = R.extensionsFrom({ photos: ['.JPG', 'png', 'n\'importe quoi'] });
  assert.deepStrictEqual(e.photos, ['jpg', 'png']);
  assert.deepStrictEqual(e.videos, [...DEFAULT_EXTENSIONS.videos]);
  // JSON lu tel quel en base, ou illisible.
  assert.deepStrictEqual(R.extensionsFrom('{"audios":["mp3"]}').audios, ['mp3']);
  assert.deepStrictEqual(R.extensionsFrom('pas du json').audios, [...DEFAULT_EXTENSIONS.audios]);
  // Une liste vide ne vide pas la famille.
  assert.deepStrictEqual(R.extensionsFrom({ photos: [] }).photos, [...DEFAULT_EXTENSIONS.photos]);
  // Une liste réglée sous un nom de dossier (« albums ») ne sert à rien.
  assert.strictEqual(R.extensionsFrom({ albums: ['jpg'] }).albums, undefined);
});

test('tailles : taille chiffrée cohérente avec la taille en clair', () => {
  const t = R.validateSizes({ size: 1_000_100, plainSize: 1_000_000, previewSize: 40_000 }, { maxFileBytes: Gio });
  assert.deepStrictEqual(t, { size: 1_000_100, plainSize: 1_000_000, previewSize: 40_000, originalSize: null });
  // Chaînes de chiffres acceptées (corps JSON mal typé par un client).
  assert.strictEqual(R.validateSizes({ size: '10', plainSize: '10' }, { maxFileBytes: Gio }).size, 10);
  refuse(() => R.validateSizes({ size: 900, plainSize: 1000 }, { maxFileBytes: Gio }), 'SAFEBOX_INVALID_SIZE');
  refuse(() => R.validateSizes({ size: 10 * Mio, plainSize: Mio }, { maxFileBytes: Gio }), 'SAFEBOX_INVALID_SIZE');
  refuse(() => R.validateSizes({ size: 0, plainSize: 0 }, { maxFileBytes: Gio }), 'SAFEBOX_INVALID_SIZE');
  refuse(() => R.validateSizes({ size: 1.5, plainSize: 1 }, { maxFileBytes: Gio }), 'SAFEBOX_INVALID_SIZE');
  refuse(() => R.validateSizes({ size: 10, plainSize: 10, previewSize: 300 * 1024 }, { maxFileBytes: Gio }), 'SAFEBOX_INVALID_SIZE');
});

test('tailles : 1 Go en clair passe, malgré le surcoût du chiffrement ; au-delà, 413', () => {
  assert.strictEqual(R.validateSizes({ size: Gio + 16 * 1024, plainSize: Gio }, { maxFileBytes: Gio }).plainSize, Gio);
  const e = refuse(() => R.validateSizes({ size: Gio + 2, plainSize: Gio + 1 }, { maxFileBytes: Gio }), 'SAFEBOX_FILE_TOO_LARGE');
  assert.strictEqual(e.status, 413);
  assert.strictEqual(e.extra.maxBytes, Gio);
});

test('format de chiffrement', () => {
  assert.strictEqual(R.validateCipherFormat(' E2C1 '), 'E2C1');
  refuse(() => R.validateCipherFormat(''), 'SAFEBOX_INVALID_CIPHER');
  refuse(() => R.validateCipherFormat('a b'), 'SAFEBOX_INVALID_CIPHER');
});

test('blocs : nombre, taille du dernier, noms', () => {
  const bloc = 8 * Mio;
  assert.strictEqual(R.blockCount(1, bloc), 1);
  assert.strictEqual(R.blockCount(bloc, bloc), 1);
  assert.strictEqual(R.blockCount(bloc + 1, bloc), 2);
  assert.strictEqual(R.blockCount(Gio, bloc), 128);
  const geo = { size: 2 * bloc + 5, blockSize: bloc, count: 3 };
  assert.strictEqual(R.blockSizeOf(1, geo), bloc);
  assert.strictEqual(R.blockSizeOf(3, geo), 5);
  assert.throws(() => R.blockSizeOf(4, geo), RangeError);
  assert.strictEqual(R.blockKey('u/abc/x/', 7), 'u/abc/x/00007');
  assert.strictEqual(R.blockNumberOf('u/abc/x/', 'u/abc/x/00007'), 7);
  assert.strictEqual(R.blockNumberOf('u/abc/x/', 'u/abc/x/apercu'), null);
  assert.strictEqual(R.blockNumberOf('u/abc/x/', 'u/abc/y/00001'), null);
});

test('blocs : un bloc de mauvaise taille compte comme manquant', () => {
  const p = 'u/t/f/';
  const geo = { prefix: p, size: 25, blockSize: 10, count: 3, previewSize: 4 };
  const etat = R.compareBlocks([
    { key: `${p}00001`, size: 10 },
    { key: `${p}00002`, size: 9 }, // tronqué
    { key: `${p}00003`, size: 5 },
    { key: `${p}00004`, size: 10 }, // hors plan
    { key: `${p}apercu`, size: 4 },
  ], geo);
  assert.deepStrictEqual(etat, { recus: [1, 3], manquants: [2], apercuManquant: false });
  assert.strictEqual(R.compareBlocks([], geo).apercuManquant, true);
  assert.strictEqual(R.compareBlocks([], { ...geo, previewSize: 0 }).apercuManquant, false);
});

test('ascendance des dossiers', () => {
  assert.strictEqual(R.childPath('/1/', 5), '/1/5/');
  assert.ok(R.isWithin('/1/5/9/', '/1/5/'));
  assert.ok(R.isWithin('/1/5/', '/1/5/'));
  // /1/50/ n'est pas sous /1/5/ : la barre finale l'empêche.
  assert.ok(!R.isWithin('/1/50/', '/1/5/'));
});

test('nom libre : « (2) », extension gardée, casse ignorée', () => {
  assert.strictEqual(R.freeName('Mariage', [], 80), 'Mariage');
  assert.strictEqual(R.freeName('Mariage', ['mariage'], 80), 'Mariage (2)');
  assert.strictEqual(R.freeName('Mariage', ['Mariage', 'Mariage (2)'], 80), 'Mariage (3)');
  assert.strictEqual(R.freeName('photo.jpg', ['photo.jpg'], 180), 'photo (2).jpg');
  const long = 'a'.repeat(80);
  assert.strictEqual([...R.freeName(long, [long], 80)].length, 80);
});

test('identifiants et clé de fichier', () => {
  assert.strictEqual(R.parseId('12'), 12);
  assert.strictEqual(R.parseId(12), 12);
  for (const v of ['0', '-1', '1.5', 'abc', '', null, undefined]) assert.strictEqual(R.parseId(v), null);
  const cle = Buffer.alloc(32, 7);
  assert.ok(R.decodeFileKey(cle.toString('base64')).equals(cle));
  assert.ok(R.decodeFileKey(cle.toString('base64url')).equals(cle));
  refuse(() => R.decodeFileKey(Buffer.alloc(16).toString('base64')), 'SAFEBOX_INVALID_KEY');
  refuse(() => R.decodeFileKey('pas une clé !'), 'SAFEBOX_INVALID_KEY');
});

test('espace : la réservation doit tenir', () => {
  assert.ok(R.fitsQuota({ usedBytes: 9 * Gio, quotaBytes: 10 * Gio, addBytes: Gio }));
  assert.ok(!R.fitsQuota({ usedBytes: 9 * Gio, quotaBytes: 10 * Gio, addBytes: Gio + 1 }));
});

test('format choisi (24/10/2026) : Original, HD, Compressé dans la colonne compressed', () => {
  assert.strictEqual(R.qualityCode({ quality: 'original' }), 0);
  assert.strictEqual(R.qualityCode({ quality: 'hd' }), 2);
  assert.strictEqual(R.qualityCode({ quality: 'compressed' }), 3);
  // Ancien client : seulement compressed.
  assert.strictEqual(R.qualityCode({ compressed: true }), 1);
  assert.strictEqual(R.qualityCode({}), 0);
  assert.strictEqual(R.qualityCode({ quality: 'toString' }), 0, 'pas une clé héritée');
  assert.deepStrictEqual([0, 1, 2, 3, null].map(R.qualityName), ['original', 'hd', 'hd', 'compressed', 'original']);
});

test('détails de la carte : seulement ce qui est attendu, dans les bornes', () => {
  assert.deepStrictEqual(
    R.normalizeMeta({ durationMs: 767000, width: 1920, height: 1080, pages: 4, title: '  Ma\u0007   chanson ', artist: 'X', autre: 1 }),
    { durationMs: 767000, width: 1920, height: 1080, pages: 4, title: 'Ma chanson', artist: 'X' },
  );
  assert.deepStrictEqual(R.normalizeMeta('{"pages":12}'), { pages: 12 }, 'relu depuis la colonne JSON');
  assert.deepStrictEqual(R.normalizeMeta({ width: 1920 }), null, 'une définition va par paire');
  assert.strictEqual(R.normalizeMeta({ durationMs: -1, pages: 1.5, title: '   ' }), null);
  assert.strictEqual(R.normalizeMeta({ durationMs: 8 * 86_400_000 }), null);
  assert.strictEqual([...R.normalizeMeta({ title: 'é'.repeat(300) }).title].length, 120);
  for (const v of [null, undefined, 'pas du json', '[1]', [1], 3]) assert.strictEqual(R.normalizeMeta(v), null);
  // Format d'une vidéo (24/10/2026) : seulement H.264 ou H.265.
  assert.deepStrictEqual(R.normalizeMeta({ durationMs: 1000, codec: 'hevc' }), { durationMs: 1000, codec: 'hevc' });
  assert.strictEqual(R.normalizeMeta({ codec: 'vp9' }), null);
  // Dossier d'origine sur le téléphone (lot 10).
  assert.deepStrictEqual(R.normalizeMeta({ source: '  WhatsApp\u0007 Images ' }), { source: 'WhatsApp Images' });
});

test('commentaire d\'une photo : 200 caractères, 5 minutes', () => {
  assert.strictEqual(R.normalizeNoteText('  Mariage\r\nde Paul\u0007 '), 'Mariage\nde Paul');
  for (const v of [null, undefined, '', '   ']) assert.strictEqual(R.normalizeNoteText(v), null);
  assert.strictEqual([...R.normalizeNoteText('😀'.repeat(200))].length, 200, 'un émoji compte pour un caractère');
  refuse(() => R.normalizeNoteText('é'.repeat(201)), 'SAFEBOX_NOTE_TOO_LONG');
  refuse(() => R.normalizeNoteText(42), 'SAFEBOX_INVALID_NOTE');
  assert.deepStrictEqual(R.validateNoteAudio({ size: 1016, plainSize: 1000, durationMs: 300_000 }), { size: 1016, plainSize: 1000, durationMs: 300_000 });
  refuse(() => R.validateNoteAudio({ size: 1016, plainSize: 1000, durationMs: 302_000 }), 'SAFEBOX_NOTE_TOO_LONG');
  refuse(() => R.validateNoteAudio({ size: 7 * Mio, plainSize: 7 * Mio - 200, durationMs: 1000 }), 'SAFEBOX_NOTE_TOO_LONG');
  refuse(() => R.validateNoteAudio({ size: 10, plainSize: 1000, durationMs: 1000 }), 'SAFEBOX_INVALID_SIZE');
  refuse(() => R.validateNoteAudio({}), 'SAFEBOX_INVALID_SIZE');
});

test('partage en lot : fichiers distincts, 500 au plus (lot 9)', () => {
  assert.deepStrictEqual(R.shareFileIds([3, '7', 3, 5]), [3, 7, 5], 'doublons retirés, ordre gardé');
  for (const v of [null, undefined, [], [0], ['x'], [1, -2], '1,2']) refuse(() => R.shareFileIds(v), 'SAFEBOX_SHARE_INVALID');
  assert.strictEqual(R.shareFileIds(Array.from({ length: 500 }, (_, i) => i + 1)).length, 500);
  refuse(() => R.shareFileIds(Array.from({ length: 501 }, (_, i) => i + 1)), 'SAFEBOX_SHARE_TOO_MANY');
});

test('carte d\'un lot : nombre par type, type le plus nombreux, taille totale', () => {
  const f = (family, plain_bytes) => ({ family, plain_bytes });
  assert.deepStrictEqual(
    R.batchSummary([f('photos', 10), f('videos', 100), f('videos', '200'), f('documents', 5)]),
    { families: { photos: 1, videos: 2, documents: 1 }, family: 'videos', plainBytes: 315, count: 4 },
  );
  assert.strictEqual(R.batchSummary([f('documents', 1), f('photos', 1)]).family, 'photos', 'égalité : ordre des types');
  assert.deepStrictEqual(R.normalizeFamilies('{"photos":35,"videos":6,"pirate":3,"audios":0}'), { photos: 35, videos: 6 });
  assert.deepStrictEqual(R.normalizeFamilies({ documents: 1 }), { documents: 1 });
  for (const v of [null, undefined, 'pas du json', '[1]', {}, { photos: -1 }, { videos: 1.5 }]) {
    assert.strictEqual(R.normalizeFamilies(v), null);
  }
});

test('empreinte de l\'original (lot 10) : 64 caractères hexadécimaux', () => {
  const fp = 'AB'.repeat(32);
  assert.strictEqual(R.normalizeSourceFp(fp), 'ab'.repeat(32), 'en minuscules');
  for (const v of [null, undefined, '']) assert.strictEqual(R.normalizeSourceFp(v), null);
  for (const v of ['ab', 'g'.repeat(64), 42, 'a'.repeat(65)]) refuse(() => R.normalizeSourceFp(v), 'SAFEBOX_INVALID_FINGERPRINT');
  assert.deepStrictEqual(R.sourceFps([fp, fp.toLowerCase()]), ['ab'.repeat(32)], 'doublons retirés');
  for (const v of [null, [], [''], 'x']) refuse(() => R.sourceFps(v), 'SAFEBOX_INVALID_FINGERPRINT');
  const trop = Array.from({ length: 501 }, (_, i) => i.toString(16).padStart(64, '0'));
  refuse(() => R.sourceFps(trop), 'SAFEBOX_INVALID_FINGERPRINT');
});

test('Reçus (28/12/2026) : tout y va', () => {
  for (const f of ['photos', 'videos', 'audios', 'documents']) assert.strictEqual(R.acceptsFamily('recus', f), true);
});

test('chemin de sous-dossiers relu en base : des noms, ou rien', () => {
  assert.deepStrictEqual(R.folderPath('["Gospel","Live"]'), ['Gospel', 'Live']);
  assert.deepStrictEqual(R.folderPath(['Gospel']), ['Gospel'], 'déjà décodé par le pilote');
  for (const v of [null, undefined, '', 'pas du JSON', '{}', [1, '', null]]) assert.deepStrictEqual(R.folderPath(v), []);
});

test("un dossier envoyé avec ses sous-dossiers : l'ordre affiché, les vides ne comptent pas", () => {
  const dossiers = [
    { id: 3, parent_id: 1, name: 'zouk' },
    { id: 2, parent_id: 1, name: 'Étoiles' },
    { id: 4, parent_id: 2, name: 'Live' },
    { id: 5, parent_id: 1, name: 'Vide' },
  ];
  const fichiers = [
    { id: 10, folder_id: 3 }, { id: 11, folder_id: 1 }, { id: 12, folder_id: 4 }, { id: 13, folder_id: 1 },
  ];
  const r = R.filesByFolder(1, dossiers, fichiers);
  assert.deepStrictEqual(r.elements.map((e) => [e.fichier.id, e.chemin]), [
    [11, []], [13, []], [12, ['Étoiles', 'Live']], [10, ['zouk']],
  ]);
  assert.strictEqual(r.folderCount, 3, 'Étoiles compte : il contient Live');
});

console.log(`safebox/rules : ${ok} tests passés`);
