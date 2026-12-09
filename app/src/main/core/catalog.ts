// Lokální katalog metadat chartů (SQLite přes better-sqlite3).
//
// Drží ořezaná metadata VŠECH chartů obou databází (RhythmVerse ~140k,
// Chorus Encore ~94k) v jednom DB souboru v userData. Díky tomu umí filtry,
// které živá API neumí (charter/album u obou, žánr/rok/tier u Encore) — a to
// přes CELÝ katalog, ne jen načtenou stránku. Plnění a aktualizace řeší
// `catalogsync.ts`; tenhle modul je čistá DB vrstva (schéma + upsert + dotazy).
//
// Pozn. k paměti: data NIKDY nedržíme jako JS pole v paměti (235k objektů by
// nafouklo heap o stovky MB). SQLite drží vše na disku a dotazy jedou přes
// indexy / scan v řádu ms — main proces si nechává jen prepared statements.

import Database from 'better-sqlite3'
import type {
  CatalogQuery,
  InstrumentDifficulties,
  SearchResponse,
  SongResult,
  SortDir,
  SortKey
} from '../../shared/types'
import { SORT_DEFAULT_DIR } from '../../shared/types'
import { ARTIST_SEPARATORS, artistWords, mergeKey, mergeKeyRaw, songKey } from '../../shared/songid'
import { stripRichTags } from './songmeta'

/** Zdroj řádku v katalogu. */
export type CatalogSource = 'rv' | 'en'

/** Jeden řádek pro upsert: normalizovaná píseň + identita a čas změny. */
export interface CatalogItem {
  src: CatalogSource
  /** Stabilní id v rámci zdroje (rv: file_id, en: chartId). */
  uid: string
  /** Čas poslední změny na serveru (ms epoch) — pro delta sync a sort newest. */
  modifiedMs: number
  song: SongResult
}

let db: Database.Database | null = null

/** Pořadí sloupců obtížností — sdílené mezi INSERT a rekonstrukcí. */
const DIFF_KEYS: (keyof InstrumentDifficulties)[] = [
  'guitar',
  'bass',
  'drums',
  'vocals',
  'keys',
  'proGuitar',
  'proBass',
  'proKeys',
  'guitarghl',
  'bassghl',
  'band'
]

const SCHEMA = `
CREATE TABLE IF NOT EXISTS charts (
  src TEXT NOT NULL,
  uid TEXT NOT NULL,
  key TEXT NOT NULL,
  file_id INTEGER,
  song_id INTEGER,
  title TEXT NOT NULL COLLATE NOCASE,
  artist TEXT NOT NULL COLLATE NOCASE,
  album TEXT NOT NULL COLLATE NOCASE,
  genre TEXT NOT NULL COLLATE NOCASE,
  year INTEGER,
  length_s INTEGER,
  art TEXT,
  d_guitar INTEGER, d_bass INTEGER, d_drums INTEGER, d_vocals INTEGER,
  d_keys INTEGER, d_proguitar INTEGER, d_probass INTEGER, d_prokeys INTEGER,
  d_guitarghl INTEGER, d_bassghl INTEGER, d_band INTEGER,
  expert_only INTEGER,
  levels TEXT,
  charter TEXT,
  charter_plain TEXT COLLATE NOCASE,
  merge_key TEXT NOT NULL DEFAULT '',
  norm_key TEXT NOT NULL DEFAULT '',
  host TEXT,
  gameformat TEXT,
  gameformats TEXT NOT NULL DEFAULT '[]',
  needs_conversion INTEGER NOT NULL DEFAULT 0,
  official INTEGER NOT NULL DEFAULT 0,
  download_url TEXT,
  download_page_url TEXT,
  external_url TEXT,
  drive_folder_url TEXT,
  size_bytes INTEGER,
  downloads INTEGER,
  modified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (src, uid)
);
CREATE INDEX IF NOT EXISTS idx_charts_artist ON charts(artist);
CREATE INDEX IF NOT EXISTS idx_charts_title ON charts(title);
CREATE INDEX IF NOT EXISTS idx_charts_modified ON charts(src, modified DESC);
CREATE INDEX IF NOT EXISTS idx_charts_format ON charts(src, gameformat);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS loudness (
  rel TEXT PRIMARY KEY,
  lufs REAL NOT NULL,
  peak REAL NOT NULL,
  sig TEXT NOT NULL
);
`

/** Otevře (nebo založí) katalogovou DB. Volat jednou při startu appky. */
export function initCatalog(dbPath: string): void {
  if (db) return
  const d = new Database(dbPath)
  try {
    // WAL: zápisy syncu neblokují souběžné čtecí dotazy z UI.
    d.pragma('journal_mode = WAL')
    d.pragma('synchronous = NORMAL')
    d.exec(SCHEMA)
    // Sada normalizovaných klíčů písní, které už uživatel má v knihovně — pro
    // filtr „Hide owned" napříč CELÝM katalogem (ne jen načtenou stránkou).
    // TEMP = jen pro tuto session, neukládá se do souboru katalogu; plní ji
    // renderer přes catalog:setOwned, jakmile načte owned index.
    d.exec('CREATE TEMP TABLE IF NOT EXISTS owned_keys (k TEXT PRIMARY KEY)')
    migrate(d)
  } catch (err) {
    // Poškozený soubor: spojení zavřít, jinak ho volající nesmaže (EBUSY)
    // a další initCatalog by kvůli `if (db) return` nic neudělal.
    d.close()
    throw err
  }
  db = d
}

/** Migrace starších DB (seed/katalog z předchozí verze schématu). `CREATE
 *  TABLE IF NOT EXISTS` existující tabulku nemění, takže nové sloupce se
 *  musí doplnit ručně — a dopočítat, protože upsert je plní jen u nových řádků. */
function migrate(d: Database.Database): void {
  const cols = (d.pragma('table_info(charts)') as { name: string }[]).map((c) => c.name)
  if (!cols.includes('merge_key')) {
    d.exec(`ALTER TABLE charts ADD COLUMN merge_key TEXT NOT NULL DEFAULT ''`)
  }
  if (!cols.includes('norm_key')) {
    d.exec(`ALTER TABLE charts ADD COLUMN norm_key TEXT NOT NULL DEFAULT ''`)
  }
  // Obsažené obtížnosti („emhx"). U starých řádků NULL, doplní je re-fetch
  // (DATA_VERSION 3 v catalogsync.ts) — dotazy mezitím padají zpět na expert_only.
  if (!cols.includes('levels')) d.exec(`ALTER TABLE charts ADD COLUMN levels TEXT`)
  // Indexy až TADY (ne ve SCHEMA) — na staré DB by odkazovaly na sloupec,
  // který vznikne teprve migrací o řádek výš. Pro čerstvou DB jsou no-op.
  // (merge_key, src) pokrývá NOT EXISTS sondu dedupu „Both"; `modified` bez
  // src umožňuje řadit newest-first globálně (složený (src,modified) to neumí);
  // norm_key indexuje filtr „Hide owned" (NOT EXISTS proti owned_keys).
  d.exec('CREATE INDEX IF NOT EXISTS idx_charts_mergekey_src ON charts(merge_key, src)')
  d.exec('CREATE INDEX IF NOT EXISTS idx_charts_modified_all ON charts(modified)')
  d.exec('CREATE INDEX IF NOT EXISTS idx_charts_normkey ON charts(norm_key)')
  // Přepočet klíčů. Oba jdou spočítat z už uložených sloupců → BEZ re-fetche
  // z API. mergeKey/songKey jsou JS funkce (sdílené) → řádky projít v JS; ~235k
  // řádků zabere jednotky sekund JEDNORÁZOVĚ při prvním otevření po migraci.
  //
  // merge_key / norm_key mají verze: když se změní jejich vzorec, přepočítají
  // se VŠECHNY řádky, ne jen prázdné. Jinak stačí dopočíst prázdné (typicky po
  // ALTER TABLE ADD COLUMN, kdy sloupec u existujících řádků má default '').
  const MERGE_KEY_VERSION = '2' // 1 = artist|title|charter, 2 = + podpis obtížností
  // norm_key v2 přidal: strip rich-text tagů (<color=…>Ado</color> → Ado),
  // NFD normalizaci diakritiky (Está → Esta) a unicode-aware letters (\p{L}),
  // aby písně s barevným artistem v song.ini a s accenty / kanji / cyrilicí
  // sedly na čisté klíče ze search API při „Hide owned".
  // v3: 2x Bass Pedal verze má vlastní klíč (`|2x`), viz songKey.
  const NORM_KEY_VERSION = '3'
  const metaGet = (k: string): string | undefined =>
    (d.prepare(`SELECT value v FROM meta WHERE key = ?`).get(k) as { v: string } | undefined)?.v
  const recomputeMerge = metaGet('merge_key_version') !== MERGE_KEY_VERSION
  const recomputeNorm = metaGet('norm_key_version') !== NORM_KEY_VERSION
  const where =
    recomputeMerge || recomputeNorm ? '1=1' : `merge_key = '' OR norm_key = ''`
  const missing = (d.prepare(`SELECT COUNT(*) n FROM charts WHERE ${where}`).get() as { n: number })
    .n
  if (missing > 0) {
    const rows = d
      .prepare(
        `SELECT rowid, artist, title, charter, expert_only,
          d_guitar, d_bass, d_drums, d_vocals, d_keys, d_proguitar, d_probass,
          d_prokeys, d_guitarghl, d_bassghl, d_band
         FROM charts WHERE ${where}`
      )
      .all() as Record<string, number | string | null>[]
    const upd = d.prepare('UPDATE charts SET merge_key = ?, norm_key = ? WHERE rowid = ?')
    const run = d.transaction(() => {
      for (const r of rows) {
        const tiers = [
          r.d_guitar,
          r.d_bass,
          r.d_drums,
          r.d_vocals,
          r.d_keys,
          r.d_proguitar,
          r.d_probass,
          r.d_prokeys,
          r.d_guitarghl,
          r.d_bassghl,
          r.d_band
        ] as (number | null)[]
        const artist = String(r.artist)
        const title = String(r.title)
        const charter = (r.charter as string | null) ?? null
        const eo = r.expert_only === null ? null : r.expert_only === 1
        upd.run(mergeKeyRaw(artist, title, charter, tiers, eo), songKey(artist, title), r.rowid)
      }
    })
    run()
    console.log(`[catalog] migrated keys for ${rows.length} rows`)
  }
  // Verze zapiš VŽDY (i u prázdné/čerstvé DB) — aby je nesl i přibalený seed
  // a nové instalace nemusely zbytečně přepočítávat klíče, co už jsou aktuální.
  d.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('merge_key_version', ?)`).run(
    MERGE_KEY_VERSION
  )
  d.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('norm_key_version', ?)`).run(
    NORM_KEY_VERSION
  )
}

/** Nastaví sadu vlastněných písní (normalizované songKey) pro filtr „Hide
 *  owned" napříč celým katalogem. Volá renderer přes IPC, když se owned index
 *  načte/změní. Prázdné pole = nic vlastněného. */
export function setOwnedKeys(keys: string[]): void {
  const d = need()
  const ins = d.prepare('INSERT OR IGNORE INTO owned_keys (k) VALUES (?)')
  const run = d.transaction((ks: string[]) => {
    d.exec('DELETE FROM owned_keys')
    for (const k of ks) ins.run(k)
  })
  run(keys)
  // Počty u „Hide owned" dotazů závisí na téhle sadě → zneplatnit cache.
  countCache.clear()
}

/** Jen pro čtecí vlákno (catalogworker.ts): existující katalog bez zápisu. */
export function openCatalogReader(dbPath: string): void {
  if (db) return
  const d = new Database(dbPath, { readonly: true, fileMustExist: true })
  d.exec('CREATE TEMP TABLE IF NOT EXISTS owned_keys (k TEXT PRIMARY KEY)')
  db = d
}

/** Zahodí uložené počty (čtecí vlákno, když sync v hlavním procesu zapíše data). */
export function clearCountCache(): void {
  countCache.clear()
}

let dataChanged: (() => void) | null = null
/** Upozornění, že se změnila data katalogu (pro čtecí vlákno). */
export function onCatalogDataChange(cb: () => void): void {
  dataChanged = cb
}

/** Zavře DB (při ukončení appky — ať WAL soubor korektně dosedne). Checkpoint
 *  slije WAL do hlavního souboru → po zavření zbývá jediný .db (nutné pro
 *  seed generátor, příjemné pro zálohy). */
export function closeCatalog(): void {
  if (!db) return
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch {
    /* checkpoint je best-effort */
  }
  db.close()
  db = null
}

/**
 * První spuštění: když ještě neexistuje žádná lokální DB, rozbalí PŘIBALENÝ
 * seed katalogu (gzip v resources, ~40 MB → ~140 MB) — uživatel pak nestaví
 * katalog po stránkách z API, jen delta sync dožene, co přibylo od buildu
 * instalátoru. Přes dočasný soubor + rename, ať přerušené rozbalení nenechá
 * rozbitou půlku tvářící se jako hotová DB. Chybějící seed (dev) není chyba.
 */
export async function ensureCatalogSeed(dbPath: string, seedGzPath: string): Promise<void> {
  const { existsSync, createReadStream, createWriteStream } = await import('fs')
  const { rename, rm } = await import('fs/promises')
  const { createGunzip } = await import('zlib')
  const { pipeline } = await import('stream/promises')

  if (existsSync(dbPath) || !existsSync(seedGzPath)) return
  const tmp = dbPath + '.seed'
  try {
    await pipeline(createReadStream(seedGzPath), createGunzip(), createWriteStream(tmp))
    await rename(tmp, dbPath)
    console.log('[catalog] seeded from bundled snapshot')
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    // Nevadí — bez seedu se katalog prostě postaví z API jako dřív.
    console.warn('[catalog] seed unpack failed, will build from API:', err)
  }
}

/**
 * Po aktualizaci appky, která změnila formát dat katalogu (DATA_VERSION),
 * nahradí stávající katalog přibaleným snímkem — místo ~10 min stahování
 * celého katalogu z API znovu. Snímek se použije jen když je přesně v
 * požadované verzi dat. Naměřená hlasitost písní (normalizace v přehrávači)
 * se do nového katalogu přenese. Volat PŘED initCatalog. Vrací true, když
 * výměna proběhla; jinak se katalog doplní běžným re-fetchem (backfill).
 */
export async function upgradeCatalogFromSeed(
  dbPath: string,
  seedGzPath: string,
  dataVersion: string
): Promise<boolean> {
  const { existsSync, createReadStream, createWriteStream } = await import('fs')
  const { rename, rm } = await import('fs/promises')
  const { createGunzip } = await import('zlib')
  const { pipeline } = await import('stream/promises')
  if (!existsSync(dbPath) || !existsSync(seedGzPath)) return false

  const versionOf = (d: Database.Database): string | null => {
    try {
      const r = d.prepare(`SELECT value FROM meta WHERE key = 'data_version'`).get() as
        | { value: string }
        | undefined
      return r?.value ?? null
    } catch {
      return null
    }
  }
  let current: string | null
  let fullPassPending = false
  try {
    const old = new Database(dbPath, { readonly: true, fileMustExist: true })
    current = versionOf(old)
    // Rozběhnuté přenačítání celého katalogu (kurzor 0 u hotového katalogu) —
    // typicky po střídání verzí appky. Snímek je rychlejší než ho dokončit.
    try {
      const meta = (k: string): string | undefined =>
        (old.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value
      fullPassPending = ['rv', 'en'].some((src) => meta(`full_done:${src}`) === '1' && meta(`cursor:${src}`) === '0')
    } catch {
      /* bez meta = nic rozběhnutého */
    }
    old.close()
  } catch {
    return false // nečitelná DB → řeší ji initCatalog (smaže a nahradí seedem)
  }
  if (current === dataVersion && !fullPassPending) return false

  const tmp = dbPath + '.seed'
  try {
    await pipeline(createReadStream(seedGzPath), createGunzip(), createWriteStream(tmp))
    const s = new Database(tmp)
    try {
      if (versionOf(s) !== dataVersion) {
        s.close()
        await rm(tmp, { force: true })
        return false // snímek je starší formát → doplní se z API
      }
      // Přenést naměřenou hlasitost (uživatelská data, ne katalog).
      s.prepare('ATTACH DATABASE ? AS old').run(dbPath)
      try {
        s.exec('INSERT OR REPLACE INTO loudness (rel, lufs, peak, sig) SELECT rel, lufs, peak, sig FROM old.loudness')
      } catch {
        /* starší katalog bez tabulky loudness */
      }
      s.exec('DETACH DATABASE old')
    } finally {
      if (s.open) s.close()
    }
    for (const suf of ['', '-wal', '-shm']) await rm(dbPath + suf, { force: true })
    await rename(tmp, dbPath)
    console.log(`[catalog] replaced with bundled snapshot (data ${current ?? '-'} → ${dataVersion})`)
    return true
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    console.warn('[catalog] snapshot upgrade failed, will backfill from API:', err)
    return false
  }
}

function need(): Database.Database {
  if (!db) throw new Error('Catalog DB is not initialized')
  return db
}

// ── meta ──────────────────────────────────────────────────────────────────

export function getMeta(key: string): string | null {
  const row = need().prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

export function setMeta(key: string, value: string): void {
  need().prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

export function delMeta(key: string): void {
  need().prepare('DELETE FROM meta WHERE key = ?').run(key)
}

// ── cache naměřené hlasitosti (normalizace v přehrávači) ────────────────────
// Per píseň v knihovně: integrovaná hlasitost (LUFS) + peak jejího mixu. Klíč je
// relativní cesta ke složce, `sig` hlídá, že soubory se od měření nezměnily.

export function getLoudness(rel: string): { lufs: number; peak: number; sig: string } | null {
  const row = need()
    .prepare('SELECT lufs, peak, sig FROM loudness WHERE rel = ?')
    .get(rel) as { lufs: number; peak: number; sig: string } | undefined
  return row ?? null
}

export function setLoudness(rel: string, lufs: number, peak: number, sig: string): void {
  need()
    .prepare('INSERT OR REPLACE INTO loudness (rel, lufs, peak, sig) VALUES (?, ?, ?, ?)')
    .run(rel, lufs, peak, sig)
}

// ── upsert ────────────────────────────────────────────────────────────────

const INSERT_SQL = `INSERT OR REPLACE INTO charts (
  src, uid, key, file_id, song_id, title, artist, album, genre, year,
  length_s, art,
  d_guitar, d_bass, d_drums, d_vocals, d_keys, d_proguitar, d_probass,
  d_prokeys, d_guitarghl, d_bassghl, d_band,
  expert_only, levels, charter, charter_plain, merge_key, norm_key, host, gameformat, gameformats,
  needs_conversion, official, download_url, download_page_url, external_url,
  drive_folder_url, size_bytes, downloads, modified
) VALUES (${new Array(41).fill('?').join(', ')})`

function toRow(it: CatalogItem): unknown[] {
  const s = it.song
  return [
    it.src,
    it.uid,
    s.key,
    s.fileId,
    s.songId,
    s.title,
    s.artist,
    s.album,
    s.genre,
    s.year,
    s.lengthSeconds,
    s.albumArtUrl,
    ...DIFF_KEYS.map((k) => s.difficulties[k] ?? null),
    s.expertOnly === null ? null : s.expertOnly ? 1 : 0,
    s.levels ?? null,
    s.charter,
    s.charter ? stripRichTags(s.charter) : null,
    mergeKey(s),
    songKey(s.artist, s.title),
    s.source,
    s.gameFormat,
    JSON.stringify(s.gameFormats),
    s.needsConversion ? 1 : 0,
    s.official ? 1 : 0,
    s.downloadUrl,
    s.downloadPageUrl,
    s.externalUrl,
    s.driveFolderUrl ?? null,
    s.sizeBytes,
    s.downloads,
    it.modifiedMs
  ]
}

/** Cache COUNT(*) výsledků dotazů — počty se mění jen syncem (invalidace v
 *  upsertMany). Klíč = WHERE + parametry. */
const countCache = new Map<string, number>()

/** Dávkový upsert (jedna transakce). Vrací počet zapsaných řádků. */
export function upsertMany(items: CatalogItem[]): number {
  if (items.length === 0) return 0
  countCache.clear() // data se mění → uložené počty přestávají platit
  dataChanged?.()
  const d = need()
  const stmt = d.prepare(INSERT_SQL)
  const run = d.transaction((rows: CatalogItem[]) => {
    for (const r of rows) stmt.run(...toRow(r))
  })
  run(items)
  return items.length
}

/** Počty řádků per zdroj (pro status UI). */
export function counts(): { rv: number; en: number } {
  const d = need()
  const rows = d.prepare('SELECT src, COUNT(*) n FROM charts GROUP BY src').all() as {
    src: string
    n: number
  }[]
  const out = { rv: 0, en: 0 }
  for (const r of rows) {
    if (r.src === 'rv') out.rv = r.n
    else if (r.src === 'en') out.en = r.n
  }
  return out
}

// ── dotazy ────────────────────────────────────────────────────────────────

interface ChartRow {
  src: string
  key: string
  file_id: number | null
  song_id: number | null
  title: string
  artist: string
  album: string
  genre: string
  year: number | null
  length_s: number | null
  art: string | null
  d_guitar: number | null
  d_bass: number | null
  d_drums: number | null
  d_vocals: number | null
  d_keys: number | null
  d_proguitar: number | null
  d_probass: number | null
  d_prokeys: number | null
  d_guitarghl: number | null
  d_bassghl: number | null
  d_band: number | null
  expert_only: number | null
  levels: string | null
  charter: string | null
  host: string | null
  gameformat: string | null
  gameformats: string
  needs_conversion: number
  official: number
  download_url: string | null
  download_page_url: string | null
  external_url: string | null
  drive_folder_url: string | null
  size_bytes: number | null
  downloads: number | null
  modified: number
}

function rowToSong(r: ChartRow): SongResult {
  const diffs: InstrumentDifficulties = {}
  const cols = [
    r.d_guitar,
    r.d_bass,
    r.d_drums,
    r.d_vocals,
    r.d_keys,
    r.d_proguitar,
    r.d_probass,
    r.d_prokeys,
    r.d_guitarghl,
    r.d_bassghl,
    r.d_band
  ]
  DIFF_KEYS.forEach((k, i) => {
    const v = cols[i]
    if (v !== null) diffs[k] = v
  })
  return {
    key: r.key,
    fileId: r.file_id,
    songId: r.song_id,
    title: r.title,
    artist: r.artist,
    album: r.album,
    year: r.year,
    genre: r.genre,
    lengthSeconds: r.length_s,
    albumArtUrl: r.art,
    difficulties: diffs,
    expertOnly: r.expert_only === null ? null : r.expert_only === 1,
    levels: r.levels ?? null,
    charter: r.charter,
    source: r.host,
    gameFormat: r.gameformat,
    gameFormats: JSON.parse(r.gameformats),
    needsConversion: r.needs_conversion === 1,
    official: r.official === 1,
    downloadUrl: r.download_url,
    downloadPageUrl: r.download_page_url,
    externalUrl: r.external_url,
    sizeBytes: r.size_bytes,
    downloads: r.downloads,
    driveFolderUrl: r.drive_folder_url,
    updatedMs: r.modified || null
  }
}

/** `song_length` id (RV číselník) → rozsah sekund. Hranice dle labelů
 *  („< 3 min.", „3-5", „5-7", „7-10", „10+"), polouzavřené ať se nepřekrývají. */
const LENGTH_RANGES: Record<string, [number, number | null]> = {
  short_range: [0, 180],
  medium_range: [180, 300],
  long_range: [300, 420],
  extralong_range: [420, 600],
  epic_range: [600, null]
}

/** Escapování LIKE vzoru (%, _ jsou žolíky; \ je náš escape znak). */
function likeArg(sub: string): string {
  return '%' + sub.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
}

const INST_COL: Record<string, string> = {
  guitar: 'd_guitar',
  bass: 'd_bass',
  drums: 'd_drums',
  vocals: 'd_vocals',
  keys: 'd_keys'
}

/**
 * Dotaz do katalogu. Sémanticky kopíruje živé vyhledávání (viz `search` v
 * ipc.ts) + klientské filtry z App.tsx, jen nad úplným lokálním katalogem:
 *  - database: rhythmverse/enchor = jen daný zdroj; both = oba (řazené dohromady)
 *  - system omezuje JEN rv řádky (Encore je celý CH) — stejně jako živé API
 *  - text: každé slovo musí sedět v title/artist/album (lepší než RV fulltext,
 *    který neumí „interpret + název" v jednom dotazu)
 *  - PS3 řádky v katalogu nejsou (sync je zahazuje jako živé API)
 */
export function queryCatalog(q: CatalogQuery): SearchResponse {
  const d = need()
  const where: string[] = []
  const args: unknown[] = []

  if (q.database === 'rhythmverse') {
    where.push(`src = 'rv'`)
  } else if (q.database === 'enchor') {
    where.push(`src = 'en'`)
  }

  // System filtr platí jen na rv řádky (mapa slug → gameformat ověřená živě:
  // ch → 'ch', ps → 'ps', rb3 → 'rb3*'; all → bez omezení).
  if (q.system !== 'all') {
    const fmt =
      q.system === 'rb3' ? `gameformat LIKE 'rb3%'` : `gameformat = '${q.system}'`
    where.push(`(src != 'rv' OR ${fmt})`)
  }

  const text = q.text?.trim()
  if (text) {
    for (const term of text.split(/\s+/)) {
      where.push(`(title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' OR album LIKE ? ESCAPE '\\')`)
      const arg = likeArg(term)
      args.push(arg, arg, arg)
    }
  }

  // Žánr = část textu (bez ohledu na velikost písmen). Encore má žánry jako
  // volný text ze song.ini (tisíce variant: „Funk", „Funk Rock", „Synth Funk"…),
  // RhythmVerse pevný číselník („R&B/Soul/Funk"). Přesná shoda by většinu
  // Encore chartů nenašla, takže „funk" najde všechny žánry s tímhle slovem.
  const genres = (q.genreLabels ?? []).map((g) => g.trim()).filter(Boolean)
  if (genres.length) {
    where.push(`(${genres.map(() => `genre LIKE ? ESCAPE '\\'`).join(' OR ')})`)
    args.push(...genres.map((g) => `%${g.replace(/[\\%_]/g, (c) => `\\${c}`)}%`))
  }
  if (q.year?.length) {
    const nums = q.year.map((y) => parseInt(y, 10)).filter(Number.isFinite)
    if (nums.length) {
      where.push(`year IN (${nums.map(() => '?').join(',')})`)
      args.push(...nums)
    }
  }
  if (q.decade?.length) {
    const parts: string[] = []
    for (const dec of q.decade) {
      const start = parseInt(dec, 10)
      if (!Number.isFinite(start)) continue
      parts.push('(year BETWEEN ? AND ?)')
      args.push(start, start + 9)
    }
    if (parts.length) where.push(`(${parts.join(' OR ')})`)
  }
  if (q.songLength?.length) {
    const parts: string[] = []
    for (const id of q.songLength) {
      const range = LENGTH_RANGES[id]
      if (!range) continue
      if (range[1] === null) {
        parts.push('(length_s >= ?)')
        args.push(range[0])
      } else {
        parts.push('(length_s >= ? AND length_s < ?)')
        args.push(range[0], range[1])
      }
    }
    if (parts.length) where.push(`(${parts.join(' OR ')})`)
  }

  const artist = q.artist?.trim()
  if (artist) {
    // Celé slovo / fráze v poli interpreta (viz artistWords): oddělovače → mezery,
    // obalit mezerami a hledat „ jméno ". Zdvojené mezery se slijí dvojím replace.
    let expr = 'lower(artist)'
    for (const c of ARTIST_SEPARATORS) expr = `replace(${expr}, '${c.replace(/'/g, "''")}', ' ')`
    expr = `replace(replace(${expr}, '  ', ' '), '  ', ' ')`
    where.push(`(artist = ? OR (' ' || ${expr} || ' ') LIKE ? ESCAPE '\\')`)
    args.push(artist, '%' + artistWords(artist).replace(/[\\%_]/g, (c) => '\\' + c) + '%')
  }
  const charter = q.charter?.trim()
  if (charter) {
    where.push(`charter_plain LIKE ? ESCAPE '\\'`)
    args.push(likeArg(charter))
  }
  const album = q.album?.trim()
  if (album) {
    // Část názvu alba (pole Album ve filtrech i klik na album ve výsledcích —
    // ten jde vždy spolu s interpretem, takže stejně pojmenovaná alba jiných
    // kapel nepřibudou).
    where.push(`album LIKE ? ESCAPE '\\'`)
    args.push(likeArg(album))
  }

  // Obsažené obtížnosti. `levels` = „emhx" podmnožina; NULL = neznámé (to při
  // filtru vypadne). „Expert only" u řádků bez `levels` (ještě nepřenačtené po
  // přidání sloupce) padá zpět na starší expert_only.
  if (q.reductions === 'expert') where.push(`(levels = 'x' OR (levels IS NULL AND expert_only = 1))`)
  for (const l of q.levels ?? []) {
    if (!['e', 'm', 'h', 'x'].includes(l)) continue
    where.push(`instr(levels, ?) > 0`)
    args.push(l)
  }

  // „Hide owned" napříč celým katalogem — vyřaď řádky, jejichž normalizovaný
  // klíč artist|title je v owned_keys (naplní renderer přes setOwnedKeys).
  if (q.excludeOwned) {
    where.push(`NOT EXISTS (SELECT 1 FROM owned_keys o WHERE o.k = norm_key)`)
  }

  // „Added/modified" — datum přidání/úpravy v databázi (sloupec modified).
  if (typeof q.updatedFrom === 'number') {
    where.push(`modified >= ?`)
    args.push(q.updatedFrom)
  }
  if (typeof q.updatedTo === 'number') {
    where.push(`modified <= ?`)
    args.push(q.updatedTo)
  }

  // „Direct downloads only": jen to, co jde stáhnout jedním klikem. Kopíruje
  // isAutoDownloadable/detectManualHost z rendereru — vylučuje official DLC,
  // položky bez URL a hostitele bez spolehlivého auto-stažení (MEGA/Mediafire/
  // zkracovače). Řetězce jsou konstanty (bez user vstupu → bez injection).
  // Prakticky se týká jen RhythmVerse; Encore je vždy přímé .sng (toggle je
  // proto v UI schovaný na Encore).
  if (q.directOnly) {
    const url = `COALESCE(NULLIF(download_url, ''), NULLIF(download_page_url, ''))`
    where.push(`official = 0`)
    where.push(`${url} IS NOT NULL`)
    for (const h of ['mega', 'mediafire']) {
      where.push(`LOWER(COALESCE(host, '')) NOT LIKE '%${h}%'`)
    }
    const manualUrl = [
      'mega.nz',
      'mega.co.nz',
      'mega.io',
      'mediafire.com',
      'bit.ly',
      'tinyurl.com',
      't.co',
      'goo.gl',
      'ow.ly',
      'buff.ly',
      'is.gd',
      'v.gd',
      'cutt.ly',
      'shorturl.at',
      'rb.gy'
    ]
    for (const u of manualUrl) where.push(`LOWER(${url}) NOT LIKE '%${u}%'`)
  }

  // Tier rozsah + nástroje — stejná sémantika jako klientský filtr v App.tsx:
  // vybrané nástroje musí být nacharované a v rozsahu; bez výběru nástroje při
  // zúženém rozsahu stačí JAKÝKOLI z pěti hlavních nástrojů v rozsahu.
  const min = q.diffMin ?? 0
  const max = q.diffMax ?? 6
  const narrowed = min > 0 || max < 6
  const insts = (q.instruments ?? []).map((i) => INST_COL[i]).filter(Boolean)
  if (insts.length) {
    for (const col of insts) {
      where.push(`${col} IS NOT NULL AND ${col} BETWEEN ? AND ?`)
      args.push(min, max)
    }
  } else if (narrowed) {
    const any = Object.values(INST_COL)
      .map((col) => `(${col} IS NOT NULL AND ${col} BETWEEN ? AND ?)`)
      .join(' OR ')
    for (let i = 0; i < Object.keys(INST_COL).length; i++) args.push(min, max)
    where.push(`(${any})`)
  }

  // Řazení. 'relevance' (bez uživatelské volby) = nejnovější první — stabilní
  // a smysluplný browse default. NULL hodnoty (downloads u Encore, délka…)
  // řadíme na konec, ať nezaplaví první stránky.
  const sort: SortKey = q.sort ?? 'relevance'
  const dir: SortDir = q.sortDir ?? SORT_DEFAULT_DIR[sort]
  const sql = dir === 'asc' ? 'ASC' : 'DESC'
  let orderSql: string
  switch (sort) {
    case 'title':
      orderSql = `ORDER BY title ${sql}, artist ASC`
      break
    case 'artist':
      orderSql = `ORDER BY artist ${sql}, title ASC`
      break
    case 'length':
      orderSql = `ORDER BY length_s IS NULL, length_s ${sql}, artist ASC`
      break
    case 'downloads':
      orderSql = `ORDER BY downloads IS NULL, downloads ${sql}, artist ASC`
      break
    case 'newest':
    case 'relevance':
    default:
      orderSql = `ORDER BY modified ${sort === 'relevance' ? 'DESC' : sql}, artist ASC`
      break
  }

  // „Both": stejná píseň v obou DB = jeden řádek — stejná sémantika jako
  // mergeBoth v shared/songid (klíč artist|title|charter; přednost má Encore,
  // VÝJIMKA „Most downloaded" — Encore počty stažení nemá, tak vede RV).
  // Dedup přes NOT EXISTS (řádek podřazeného zdroje se schová, když existuje
  // preferovaný se stejným merge_key) — na rozdíl od GROUP BY nemusí SQLite
  // sestavit a seřadit všechny skupiny, jen sonduje index (merge_key, src)
  // podél řazení → stránka je hotová po pár tisících sondách, ne 700 ms.
  if (q.database === 'both') {
    const prefSrc = sort === 'downloads' ? 'rv' : 'en'
    // Řádek je vidět, jen když ho žádný jiný se stejným merge_key „nepřebíjí":
    // (a) řádek preferovaného DRUHÉHO zdroje (Encore/RV pravidlo výš), nebo
    // (b) novější řádek TÉHOŽ zdroje (mergeBoth dedupuje i uvnitř zdroje —
    //     např. tentýž song ve víc RV formátech). Tiebreak rowid = determinismus.
    where.push(
      `NOT EXISTS (SELECT 1 FROM charts c2 WHERE c2.merge_key = charts.merge_key AND (
        (c2.src != charts.src AND c2.src = '${prefSrc}') OR
        (c2.src = charts.src AND (c2.modified > charts.modified OR (c2.modified = charts.modified AND c2.rowid > charts.rowid)))
      ))`
    )
  }
  const whereSqlFinal = where.length ? `WHERE ${where.join(' AND ')}` : ''

  // COUNT musí projít celou filtrovanou množinu (u „Both" s dedup sondou je to
  // znát) → malá cache; počty se mění jen syncem, který ji invaliduje.
  const countKey = JSON.stringify([whereSqlFinal, args])
  let total = countCache.get(countKey)
  if (total === undefined) {
    total = (
      d.prepare(`SELECT COUNT(*) n FROM charts ${whereSqlFinal}`).get(...args) as { n: number }
    ).n
    if (countCache.size > 200) countCache.clear()
    countCache.set(countKey, total)
  }

  const page = Math.max(1, q.page)
  const records = Math.max(1, q.records)
  const rows = d
    .prepare(`SELECT * FROM charts ${whereSqlFinal} ${orderSql} LIMIT ? OFFSET ?`)
    .all(...args, records, (page - 1) * records) as ChartRow[]

  return {
    songs: rows.map(rowToSong),
    totalFiltered: total,
    resultCount: total,
    page,
    records
  }
}

/**
 * Žánry, které se v katalogu skutečně vyskytují (obě databáze), nejčastější
 * první — pro našeptávač filtru žánru. Varianty lišící se jen velikostí
 * písmen / mezerami se sloučí pod nejčastější zápis.
 */
export function catalogGenres(limit = 400): { label: string; count: number }[] {
  if (!db) return []
  const rows = db
    .prepare(
      `SELECT trim(genre) AS g, COUNT(*) AS n FROM charts
       WHERE trim(genre) <> '' GROUP BY lower(trim(genre)) ORDER BY n DESC LIMIT ?`
    )
    .all(limit) as { g: string; n: number }[]
  return rows.map((r) => ({ label: r.g, count: r.n }))
}
