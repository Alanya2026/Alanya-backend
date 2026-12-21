/**
 * `node src/services/safebox/storage.test.js` — client MEGA S4 du coffre, sur
 * un faux client S3 : aucune requête ne part.
 */

const assert = require('assert');
const {
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const {
  createStorage, configFrom, createRouter, r2ConfigFrom, providerOf,
} = require('./storage');

let ok = 0;
const test = async (nom, fn) => {
  try {
    await fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};

/** Faux bucket : des objets en mémoire, des pages de `page` objets. */
function fauxClient({ objets = [], page = 1000, refuseGroupe = false } = {}) {
  const contenu = new Map(objets.map((o) => [o.key, o.size]));
  const appels = [];
  return {
    contenu,
    appels,
    async send(cmd) {
      appels.push(cmd.constructor.name);
      if (cmd instanceof ListObjectsV2Command) {
        const cles = [...contenu.keys()].filter((k) => k.startsWith(cmd.input.Prefix)).sort();
        const debut = cmd.input.ContinuationToken ? Number(cmd.input.ContinuationToken) : 0;
        const tranche = cles.slice(debut, debut + page);
        const suite = debut + page < cles.length;
        return {
          Contents: tranche.map((k) => ({ Key: k, Size: contenu.get(k) })),
          IsTruncated: suite,
          NextContinuationToken: suite ? String(debut + page) : undefined,
        };
      }
      if (cmd instanceof DeleteObjectsCommand) {
        if (refuseGroupe) throw Object.assign(new Error('NotImplemented'), { name: 'NotImplemented' });
        for (const o of cmd.input.Delete.Objects) contenu.delete(o.Key);
        return {};
      }
      if (cmd instanceof DeleteObjectCommand) {
        contenu.delete(cmd.input.Key);
        return {};
      }
      throw new Error(`commande inattendue ${cmd.constructor.name}`);
    },
  };
}

(async () => {
  await test('adresse d\'envoi : taille exacte signée', async () => {
    let vu;
    const storage = createStorage({
      client: fauxClient(),
      bucket: 'safebox',
      sign: async (client, cmd, opts) => { vu = { cmd, opts }; return 'https://signee'; },
    });
    assert.strictEqual(await storage.uploadUrl('u/t/f/00001', 1234, 60), 'https://signee');
    assert.ok(vu.cmd instanceof PutObjectCommand);
    assert.deepStrictEqual(vu.cmd.input, { Bucket: 'safebox', Key: 'u/t/f/00001', ContentLength: 1234 });
    assert.ok(vu.opts.signableHeaders.has('content-length'));
    assert.strictEqual(vu.opts.expiresIn, 60);
  });

  await test('liste : toutes les pages, rien hors du préfixe', async () => {
    const objets = [];
    for (let n = 1; n <= 5; n += 1) objets.push({ key: `u/t/a/0000${n}`, size: n });
    objets.push({ key: 'u/t/b/00001', size: 9 });
    const storage = createStorage({ client: fauxClient({ objets, page: 2 }), bucket: 'safebox' });
    const l = await storage.list('u/t/a/');
    assert.deepStrictEqual(l.map((o) => o.size), [1, 2, 3, 4, 5]);
  });

  await test('suppression d\'un préfixe : groupée, le reste intact', async () => {
    const client = fauxClient({ objets: [
      { key: 'u/t/a/00001', size: 1 }, { key: 'u/t/a/apercu', size: 1 }, { key: 'u/t/b/00001', size: 1 },
    ] });
    const storage = createStorage({ client, bucket: 'safebox' });
    assert.strictEqual(await storage.removePrefix('u/t/a/'), 2);
    assert.deepStrictEqual([...client.contenu.keys()], ['u/t/b/00001']);
    assert.ok(client.appels.includes('DeleteObjectsCommand'));
  });

  await test('suppression groupée refusée par S4 : un par un', async () => {
    const client = fauxClient({ refuseGroupe: true, objets: [{ key: 'u/t/a/00001', size: 1 }, { key: 'u/t/a/00002', size: 1 }] });
    const storage = createStorage({ client, bucket: 'safebox' });
    assert.strictEqual(await storage.removePrefix('u/t/a/'), 2);
    assert.strictEqual(client.contenu.size, 0);
    assert.strictEqual(client.appels.filter((a) => a === 'DeleteObjectCommand').length, 2);
  });

  await test('réglages : point d\'accès complété, région tirée du point d\'accès', async () => {
    assert.strictEqual(configFrom({}), null);
    const cfg = configFrom({
      MEGA_S4_ENDPOINT: 's3.eu-luxembourg-1.megas4.com',
      MEGA_S4_BUCKET: 'safebox', MEGA_S4_KEY_ID: 'k', MEGA_S4_SECRET: 's',
    });
    assert.strictEqual(cfg.endpoint, 'https://s3.eu-luxembourg-1.megas4.com');
    assert.strictEqual(cfg.region, 'eu-luxembourg-1');
    assert.strictEqual(configFrom({ ...cfg, MEGA_S4_ENDPOINT: 'x', MEGA_S4_BUCKET: '' }), null);
  });

  // ── Aiguilleur MEGA / Cloudflare (21/12/2026) ─────────────────────────────
  function fauxStore(nom) {
    const objets = new Map();
    const appels = [];
    return {
      objets,
      appels,
      uploadUrl: async (key) => { appels.push(['up', key]); return `https://${nom}/put/${key}`; },
      downloadUrl: async (key) => { appels.push(['get', key]); return `https://${nom}/get/${key}`; },
      getSmall: async (key) => { appels.push(['small', key]); return Buffer.from(nom); },
      list: async (prefix) => [...objets].filter(([k]) => k.startsWith(prefix)).map(([key, size]) => ({ key, size })),
      listPage: async (prefix) => ({
        objects: [...objets].filter(([k]) => k.startsWith(prefix)).map(([key, size]) => ({ key, size })),
        next: undefined,
      }),
      removeKeys: async (keys) => { appels.push(['rm', keys]); for (const k of keys) objets.delete(k); },
      removePrefix: async (prefix) => { appels.push(['rmp', prefix]); return 0; },
    };
  }

  await test('aiguilleur : la marque r2: envoie chez Cloudflare, sans être écrite chez lui', async () => {
    const mega = fauxStore('mega');
    const r2 = fauxStore('r2');
    const st = createRouter({ mega, r2 });
    assert.strictEqual(await st.uploadUrl('u/a/b/00001', 10, 60), 'https://mega/put/u/a/b/00001');
    assert.strictEqual(await st.uploadUrl('r2:u/a/b/00001', 10, 60), 'https://r2/put/u/a/b/00001');
    assert.strictEqual(await st.downloadUrl('r2:u/a/b/apercu', 60), 'https://r2/get/u/a/b/apercu');
    assert.strictEqual(String(await st.getSmall('r2:u/a/b/apercu', 10)), 'r2');
    await st.removePrefix('r2:u/a/b/');
    assert.deepStrictEqual(r2.appels.at(-1), ['rmp', 'u/a/b/']);
    assert.strictEqual(providerOf('r2:u/x/'), 'r2');
    assert.strictEqual(providerOf('u/x/'), 'mega');
  });

  await test('aiguilleur : les listes rendent les clés marquées, la suppression groupe par fournisseur', async () => {
    const mega = fauxStore('mega');
    const r2 = fauxStore('r2');
    mega.objets.set('u/a/m/00001', 5);
    r2.objets.set('u/a/c/00001', 7);
    const st = createRouter({ mega, r2 });
    assert.deepStrictEqual((await st.list('r2:u/a/c/')).map((o) => o.key), ['r2:u/a/c/00001']);
    assert.deepStrictEqual((await st.listPage('r2:u/', undefined)).objects.map((o) => o.key), ['r2:u/a/c/00001']);
    assert.deepStrictEqual((await st.listPage('u/', undefined)).objects.map((o) => o.key), ['u/a/m/00001']);
    await st.removeKeys(['u/a/m/00001', 'r2:u/a/c/00001']);
    assert.strictEqual(mega.objets.size, 0);
    assert.strictEqual(r2.objets.size, 0);
    assert.deepStrictEqual(st.roots(), ['u/', 'r2:u/']);
  });

  await test('aiguilleur : Cloudflare non configuré → 503, et une seule racine à relire', async () => {
    const st = createRouter({ mega: fauxStore('mega'), r2: null });
    assert.strictEqual(st.configured('r2'), false);
    assert.deepStrictEqual(st.roots(), ['u/']);
    await assert.rejects(st.downloadUrl('r2:u/a/b/00001', 60), (e) => e.code === 'SAFEBOX_UNAVAILABLE' && e.status === 503);
  });

  await test('Cloudflare du coffre : ses propres réglages, jamais ceux des médias (R2_*)', async () => {
    assert.strictEqual(r2ConfigFrom({ R2_ENDPOINT: 'x', R2_BUCKET: 'alanyaprivate', R2_KEY_ID: 'k', R2_APP_KEY: 's' }), null);
    const cfg = r2ConfigFrom({
      SAFEBOX_R2_ENDPOINT: 'abc.r2.cloudflarestorage.com/', SAFEBOX_R2_BUCKET: 'coffre',
      SAFEBOX_R2_KEY_ID: 'k', SAFEBOX_R2_SECRET: 's',
    });
    assert.strictEqual(cfg.endpoint, 'https://abc.r2.cloudflarestorage.com');
    assert.strictEqual(cfg.region, 'auto');
  });

  console.log(`safebox/storage : ${ok} tests passés`);
})();
