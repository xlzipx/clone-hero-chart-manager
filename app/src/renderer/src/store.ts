import { create } from 'zustand'
import type {
  AppConfig,
  CatalogStatus,
  Database,
  DownloadJob,
  FilterOptions,
  PlayerTrack,
  RhythmVerseSystem,
  SearchFilters,
  SongAudio,
  SongResult,
  SortDir,
  SortKey
} from '../../shared/types'
import { dateFilterRange } from '../../shared/types'
import type { DateFilter } from '../../shared/types'
import { SORT_DEFAULT_DIR } from '../../shared/types'
import { mergeBoth, normText, songKey } from '../../shared/songid'
import { asError, errMsg, OFFLINE_MSG, userMsg } from '../../shared/errors'
import {
  ENCORE_PER_PAGE_MAX,
  RV_CHUNK,
  RV_PAGE_CAP,
  RV_SURPRISE_MAX_PAGE,
  RV_SURPRISE_PICK,
  isAutoDownloadable,
  stripTags
} from './utils'
import { analyzeMix } from './loudness'
import type { Level } from './components/LevelsBadge'

export type { SortKey } from '../../shared/types'

/** Stav přehrávače knihovny. `order` je pořadí přehrávání (identita nebo
 *  zamíchané) — indexy do `queue`; `pos` je pozice v `order`. */
export interface PlayerState {
  active: boolean
  /** Popisek fronty (název složky), např. „1 Downloads". */
  label: string
  queue: PlayerTrack[]
  order: number[]
  pos: number
  state: 'loading' | 'playing' | 'paused'
  /** Aktuální pozice v písni (s) a její délka (s). */
  time: number
  duration: number
  /** Obal alba aktuální písně (data URI) — dohrává se líně. */
  art: string | null
  shuffle: boolean
  repeat: 'off' | 'all' | 'one'
  /** Hlasitost 0..1 (drží se i mezi skladbami). */
  volume: number
  /** Vyrovnávat hlasitost mezi skladbami (EBU R128, konstantní gain). */
  normalize: boolean
  /** Řazení fronty: `index` = pořadí ze složky (výchozí), jinak podle názvu/umělce. */
  sortBy: 'index' | 'title' | 'artist'
  sortDir: 'asc' | 'desc'
}

const INITIAL_PLAYER: PlayerState = {
  active: false,
  label: '',
  queue: [],
  order: [],
  pos: 0,
  state: 'paused',
  time: 0,
  duration: 0,
  art: null,
  shuffle: false,
  repeat: 'off',
  volume: 1,
  normalize: true,
  sortBy: 'index',
  sortDir: 'asc'
}

interface AppState {
  query: string
  database: Database
  system: RhythmVerseSystem
  page: number
  records: number
  results: SongResult[]
  totalFiltered: number
  /** Počet do labelu „results found" (u „Both" = součet obou katalogů; jinak = totalFiltered). */
  resultCount: number
  loading: boolean
  error: string | null
  selectedIndex: number
  jobs: Record<string, DownloadJob>
  /** klíče písní, na které byl spuštěn download (pro UI stav tlačítka) */
  enqueuedKeys: Record<string, string> // songKey -> jobId
  config: AppConfig | null
  showSettings: boolean
  showLibrary: boolean
  /** „Fix it": rozbitá složka z Library, pro kterou se v Search hledá náhrada. */
  fixTarget: { rel: string; name: string; artist: string; title: string } | null
  /** Rozjeté náhrady: id stahování → rozbitá složka, kterou po dokončení nahradí. */
  fixJobs: Record<string, { rel: string; name: string; bulk?: boolean }>
  /** Okno hromadné opravy: rozbité složky, ke kterým se hledá náhrada. */
  bulkFix: { rel: string; name: string }[] | null
  /** Průběh hromadné opravy (pro řádek v knihovně). */
  bulkRun: { total: number; ok: number; failed: number } | null
  /** Krátká zpráva o výsledku opravy (zobrazí se v pruhu nad hledáním). */
  fixNotice: string | null
  /** Hledání „Fix it" nenašlo interpreta, ukazují se všechny verze názvu. */
  fixLoose: boolean
  /** Složka opravené písně (pro „Show in library" ve zprávě o dokončení). */
  fixDoneRel: string | null
  /** Cíl pro „In library": relativní cesty (k Songs) kopií písně k odhalení v Library
   *  Manageru. null = manager otevřen normálně (kořen). Víc cest = duplikáty. */
  libraryReveal: string[] | null
  showWhatsNew: boolean
  /** Verze, ze které uživatel updatoval — changelog pak ukáže vše novější. null = ruční otevření (posledních N). */
  whatsNewSince: string | null
  /** Otevřený modal „Import playlist" (Spotify → charty). */
  showPlaylistImport: boolean
  /** Otevřené okno „About" (klik na logo v titlebaru). */
  showAbout: boolean

  // Filtr podle nástroje (id nástroje, který musí být zahraný)
  instrumentFilters: string[]
  // Filtr obtížnosti (0–6) aplikovaný na vybrané nástroje
  diffMin: number
  diffMax: number
  // Zpřesňující filtry přes načtené výsledky (contains, case-insensitive)
  charterFilter: string
  albumFilter: string
  /** Přesný interpret (klik na jméno ve výsledcích); prázdné = vypnuto. */
  artistFilter: string
  /** „Added/modified" — kdy chart v databázi přibyl nebo byl upraven. */
  dateFilter: DateFilter
  setDateFilter: (f: DateFilter) => void
  // „Expert only": 'any' = bez omezení, 'expert' = jen charty bez nižších obtížností
  reductions: 'any' | 'expert'
  /** Obsažené obtížnosti: chart musí mít všechny vybrané (Easy … Expert). */
  levelFilter: Level[]
  // Jen přímo stažitelné (skryje official DLC a MEGA/Mediafire) — týká se hlavně RhythmVerse
  directOnly: boolean
  // „Už mám v knihovně" — normalizované klíče písní + přepínač skrytí
  ownedKeys: Set<string>
  hideOwned: boolean
  // Řazení výsledků
  sort: SortKey
  /** Směr řazení. Výchozí je odvozen z klíče (SORT_DEFAULT_DIR); uživatel ho
   *  může přepnout šipkou nezávisle na klíči. */
  sortDir: SortDir
  /** true = uživatel sort AKTIVNĚ zvolil z menu; false = jede výchozí a tlačítko
   *  má stále ukazovat „Sort by" místo konkrétní volby. */
  sortTouched: boolean

  // ── „Surprise me" ────────────────────────────────────────────────────────
  /** Zobrazuje se právě jedna náhodně vylosovaná písnička? Jakékoli běžné
   *  hledání/procházení tento režim zruší. */
  surprise: boolean

  // Oficiální DLC – dotaz na otevření obchodu
  marketplacePrompt: SongResult | null

  // Výběr cílové podsložky při stahování
  pendingSong: SongResult | null
  folders: string[]
  /** Počty písní v nabízených složkách (dotahují se na pozadí; prázdné = ještě nedorazily). */
  folderCounts: Record<string, number>
  foldersLoading: boolean
  lastSubfolder: string

  // Multi-select (hromadné stažení) — klíče vybraných písní + čekající dávka.
  selectedKeys: string[]
  /** Písně k vybraným klíčům — výběr přežije přechod na jinou stránku, kde
   *  už píseň v `results` není (hromadné stažení ji potřebuje celou). */
  selectedSongs: Record<string, SongResult>
  /** Převod Rock Band chartu zvolený u konkrétní písně (menu v hledání);
   *  písně bez záznamu se řídí nastavením `rbFormat`. Jen pro toto spuštění. */
  rbChoice: Record<string, 'convert' | 'original'>
  setRbChoice: (keys: string[], value: 'convert' | 'original') => void
  pendingBatch: SongResult[] | null
  // Hromadný lokální drop (víc souborů / složka) — čeká na výběr cílové složky.
  pendingLocalBatch: string[] | null

  // Klíč aktuálně otevřeného ⋮ menu (jen jedno najednou).
  openRowMenu: string | null

  // Drop zone — lokální soubor čekající na potvrzení (artist/title/subfolder).
  pendingLocal: {
    path: string
    fileName: string
    suggestedArtist: string
    suggestedTitle: string
  } | null

  // ── „Deep scan" ──────────────────────────────────────────────────────
  // Server neumí filtrovat podle nástroje/obtížnosti. Při zapnutém filtru se
  // proto stáhnou VŠECHNY stránky dotazu (do stropu), filtruje a stránkuje se
  // LOKÁLNĚ — shody jdou souvisle za sebou a počty stránek/výsledků sedí.
  deep: boolean
  deepSongs: SongResult[]
  deepScannedPages: number
  deepTotalPages: number
  deepLoading: boolean
  /** Dotaz měl víc stránek než strop — prohledán jen začátek (obří katalogy). */
  deepCapHit: boolean

  // ── Advanced filtry / browse ─────────────────────────────────────────────
  /** Serverové filtry z advanced panelu (žánr, rok, délka). Instrument se bere
   *  z `instrumentFilters`. Prázdné = běžné hledání (žádný browse). */
  filters: SearchFilters
  /** Volby do dropdownů (RhythmVerse číselník); null dokud se nenačtou. */
  filterOptions: FilterOptions | null
  /** Je advanced panel otevřený? */
  showFilters: boolean
  /** Stav lokálního katalogu metadat (null dokud nedorazí první status). */
  catalogStatus: CatalogStatus | null
  /** Napojí odběr stavu katalogu (volat jednou při mountu App). */
  /** Odběr stavu katalogu; Promise se splní, jakmile je znám úvodní stav. */
  watchCatalog: () => Promise<void>

  // ── Zvuková ukázka (poslech před stažením) ───────────────────────────────
  /** Klíč písně, jejíž ukázka je právě aktivní (načítá se / hraje). */
  previewKey: string | null
  previewState: 'idle' | 'loading' | 'playing' | 'unavailable' | 'error'
  /** „Interpret - Název", co se reálně spárovalo (pro popisek). */
  previewLabel: string | null
  /** Přehraje / zastaví 30s ukázku dané písně (lazy — stáhne se až na klik). */
  togglePreview: (song: SongResult) => Promise<void>
  /**
   * Ukázka písně, kterou už máme v knihovně — hraje SKUTEČNÝ zvuk chartu
   * (u stopově dělených se všechny stopy pustí naráz). `key` odlišuje tlačítka
   * mezi sebou, `folderAbs` je složka písně.
   */
  toggleLocalPreview: (key: string, rel: string) => Promise<void>
  stopPreview: () => void

  // ── Přehrávač knihovny („Listen as a playlist") ──────────────────────────
  /** Stav plnohodnotného přehrávače (fronta písní z knihovny, celé skladby). */
  player: PlayerState
  /** Naplní frontu VŠEMI písněmi pod danou složkou a spustí přehrávání. */
  playFolder: (rel: string, label: string) => Promise<void>
  /** Více písní / složek z Library naráz, v daném pořadí, jako jedna fronta. */
  playFolders: (rels: string[], label: string) => Promise<void>
  /** Naplní frontu písněmi setlistu (jen nalezenými) a spustí přehrávání. */
  playPlaylist: (name: string, label: string) => Promise<void>
  /** Přehraje písničku na dané POZICI ve frontě (index do `order`). */
  playerPlayPos: (pos: number) => Promise<void>
  /** Pauza / pokračování aktuální písně. */
  playerToggle: () => void
  /** Jen pauza (bez pokračování) — volá se, když se spustí ukázka. */
  playerPause: () => void
  playerNext: () => void
  /** Předchozí: do 3 s od začátku skočí na předchozí, jinak restartuje aktuální. */
  playerPrev: () => void
  /** Přetočí aktuální píseň na zlomek délky (0..1). */
  playerSeek: (frac: number) => void
  playerToggleShuffle: () => void
  /** Seřadí frontu podle sloupce (# / title / artist); stejný sloupec podruhé obrátí směr. */
  playerSortQueue: (col: 'index' | 'title' | 'artist') => void
  playerCycleRepeat: () => void
  /** Nastaví hlasitost 0..1 (propíše se na všechny hrající stopy). */
  playerSetVolume: (v: number) => void
  /** Zapne/vypne vyrovnávání hlasitosti mezi skladbami (EBU R128, konstantní gain). */
  playerToggleNormalize: () => void
  playerClose: () => void
  /** Před smazáním / přesunem / přejmenováním: zastaví přehrávač a náhled,
   *  pokud hrají píseň z některé z daných složek (jinak drží soubor otevřený). */
  releaseFiles: (rels: string[]) => void

  setQuery: (q: string) => void
  /** Ukáže všechny charty daného interpreta (klik na jméno ve výsledcích). */
  searchArtist: (artist: string) => void
  /** Charty z daného alba daného interpreta (klik na album ve výsledcích). */
  searchAlbum: (artist: string, album: string) => void
  /** Všechny charty daného chartera (klik na chartera ve výsledcích). */
  searchCharter: (charter: string) => void
  setDatabase: (d: Database) => void
  setSystem: (s: RhythmVerseSystem) => void
  toggleInstrumentFilter: (id: string) => void
  setDiffRange: (min: number, max: number) => void
  setCharterFilter: (v: string) => void
  setArtistFilter: (v: string) => void
  setAlbumFilter: (v: string) => void
  setReductions: (v: 'any' | 'expert') => void
  setLevelFilter: (v: Level[]) => void
  setDirectOnly: (v: boolean) => void
  setHideOwned: (v: boolean) => void
  loadOwnedKeys: () => Promise<void>
  setSort: (s: SortKey) => void
  setSortDir: (d: SortDir) => void
  /** „Surprise me" — vylosuje JEDNU náhodnou písničku z celého právě prohlíženého
   *  výběru (respektuje filtr nástroje) a zobrazí ji. */
  surpriseMe: () => void
  clearFilters: () => void
  // ── Advanced filtry ──
  /** Nastaví jeden filtr advanced panelu a hned přenačte výsledky (auto-apply). */
  setFilter: (key: keyof SearchFilters, values: string[]) => void
  /** Lazy načtení voleb filtrů z RhythmVerse číselníku (jednou). */
  loadFilterOptions: () => Promise<void>
  setShowFilters: (v: boolean) => void
  setSelectedIndex: (i: number) => void
  setShowSettings: (v: boolean) => void
  setShowLibrary: (v: boolean) => void
  /** Přepne na Search s dotazem na píseň a další stažení nahradí rozbitou složku. */
  startFix: (rel: string, name: string, artist: string, title: string) => void
  cancelFix: () => void
  openBulkFix: (items: { rel: string; name: string }[]) => void
  closeBulkFix: () => void
  /** Zařadí náhrady rozbitých složek; každá po stažení svou složku nahradí. */
  startBulkFix: (pairs: { rel: string; name: string; song: SongResult }[]) => Promise<void>
  dismissBulkRun: () => void
  dismissFixNotice: () => void
  /** Otevře Library rovnou na dané písni (kopiích) a vybere ji. */
  openLibraryAt: (rels: string[]) => void
  setShowWhatsNew: (v: boolean) => void
  /** Otevře „What's new". `since` = z jaké verze uživatel přišel (null/nezadáno = posledních N). */
  openWhatsNew: (since?: string | null) => void
  setShowPlaylistImport: (v: boolean) => void
  setShowAbout: (v: boolean) => void
  doSearch: (page?: number) => Promise<void>
  /** Přepne stránku: v deep režimu lokálně, jinak server dotazem. */
  goToPage: (p: number) => void
  /** Spustí hledání konkrétního termínu (discovery chip). */
  pickSearch: (term: string) => Promise<void>
  openDownload: (song: SongResult) => Promise<void>
  confirmDownload: (subfolder: string) => Promise<void>
  cancelDownload: () => void
  // Multi-select
  toggleSelected: (key: string) => void
  setSelection: (keys: string[]) => void
  clearSelection: () => void
  openBatchDownload: (songs: SongResult[]) => Promise<void>
  confirmBatchDownload: (subfolder: string) => Promise<void>
  cancelBatchDownload: () => void
  // Hromadný lokální drop
  openLocalBatch: (paths: string[]) => Promise<void>
  confirmLocalBatch: (subfolder: string) => Promise<void>
  cancelLocalBatch: () => void
  openMarketplace: (song: SongResult) => void
  closeMarketplace: () => void
  setOpenRowMenu: (key: string | null) => void
  openLocalDrop: (path: string, fileName: string) => Promise<void>
  cancelLocalDrop: () => void
  confirmLocalDrop: (
    artist: string,
    title: string,
    subfolder: string
  ) => Promise<void>
  applyJobUpdate: (job: DownloadJob) => void
  clearFinishedJobs: () => Promise<void>
  cancelJob: (id: string) => Promise<void>
  cancelAllJobs: () => Promise<void>
  loadConfig: () => Promise<void>
  saveConfig: (patch: Partial<AppConfig>) => Promise<void>
  /** Hlasitost ukázek hned (i rozehrané), bez uložení — ukládá Nastavení. */
  applyPreviewVolume: (v: number) => void
}

/** Známé suffixy a tagy v názvech souborů z kolovacích chartingových komunit. */
const NAME_TAG = /[_\s.-]?(?:PS|CH|RB|RB1|RB2|RB3|RB4|PS3|PS4|XBOX|Wii|Chart|v\d+|final|fixed|update|updated)$/i

/** "LostInTheEcho_PS.rar" → { artist: '', title: 'Lost In The Echo' } */
function parseFileName(fileName: string): { artist: string; title: string } {
  // Strip extension.
  let base = fileName.replace(/\.[^.]+$/, '')
  // Strip známé tagy (může jich být víc za sebou: "_PS_v2").
  let prev = ''
  while (prev !== base) {
    prev = base
    base = base.replace(NAME_TAG, '')
  }
  // Pokud je tam " - ", split na artist+title; jinak title = vše, artist = ''.
  const dashIdx = base.indexOf(' - ')
  let artist = ''
  let title = base
  if (dashIdx > 0 && dashIdx < base.length - 3) {
    artist = base.slice(0, dashIdx)
    title = base.slice(dashIdx + 3)
  }
  return { artist: humanize(artist), title: humanize(title) }
}

/** Normalizace pro fuzzy porovnání: lowercase, jen písmena a číslice. */
function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * Posoudí, jestli "Artist Title" z lookupu odpovídá tomu, co jsme parsovali
 * z názvu souboru. Stačí, aby složený `artistTitle` byl prefix našeho
 * `parsedTitle` (nebo naopak) — pak to považujeme za stejnou skladbu.
 */
function looksLikeSameSong(parsedTitle: string, artist: string, title: string): boolean {
  const a = norm(parsedTitle)
  const b = norm(`${artist} ${title}`)
  if (!a || !b) return false
  return a === b || a.startsWith(b) || b.startsWith(a)
}

/** "LinkinPark_lost_in_the.echo" → "Linkin Park lost in the echo" → kapitalizace. */
function humanize(s: string): string {
  if (!s) return ''
  return (
    s
      // CamelCase → "Camel Case" (boundary lowercase → UPPERCASE).
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      // ALLCAPS → "ALL CAPS" boundary
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      // _ a . jako separator slov
      .replace(/[_.]+/g, ' ')
      // víc mezer → jedna
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/** Debounce pro znovunačtení „In library" indexu po dávce instalací. */
let ownedReloadTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Sekvenční token hledání — ochrana proti závodu odpovědí. Pomalá odpověď ze
 * staršího požadavku (stránka 1) nesmí přepsat novější (stránka 2, jiný dotaz,
 * jiná databáze).
 * (Stejný vzor jako typeahead v SearchBar.)
 */
let searchSeq = 0

/**
 * Podpis hledání bez čísla stránky. Výběr přežije jen přechod na jinou stránku
 * téhož hledání; jiný dotaz / filtr / řazení dá jiné výsledky → výběr se zruší.
 */
let selectionSig = ''
function searchSig(s: AppState): string {
  return JSON.stringify([
    s.query.trim(), s.database, s.system, s.filters, s.artistFilter, s.charterFilter.trim(),
    s.albumFilter, s.reductions, s.levelFilter, s.directOnly, s.hideOwned, s.dateFilter, s.instrumentFilters,
    s.diffMin, s.diffMax, s.sort, s.sortDir, s.records
  ])
}
/** Patch pro nově načtené výsledky: stejné hledání → výběr nech, jinak zruš. */
function keepSelection(sig: string): Partial<AppState> {
  const keep = sig === selectionSig
  selectionSig = sig
  return keep ? {} : { selectedKeys: [] }
}
/** Výběr + k němu písně (z aktuálních výsledků, jinak z dřívějška). */
function withSongs(s: AppState, keys: string[]): Partial<AppState> {
  const pool = new Map<string, SongResult>()
  for (const x of s.results) pool.set(x.key, x)
  for (const x of s.deepSongs) pool.set(x.key, x)
  const songs: Record<string, SongResult> = {}
  for (const k of keys) {
    const song = pool.get(k) ?? s.selectedSongs[k]
    if (song) songs[k] = song
  }
  return { selectedKeys: keys, selectedSongs: songs }
}

/** Debounce přehledání při psaní do charter/album filtru (katalogový režim). */
let refineTimer: ReturnType<typeof setTimeout> | null = null
function clearRefineTimer(): void {
  if (refineTimer !== null) {
    clearTimeout(refineTimer)
    refineTimer = null
  }
}
function scheduleRefineSearch(get: () => AppState): void {
  clearRefineTimer()
  refineTimer = setTimeout(() => {
    refineTimer = null
    void get().doSearch(1)
  }, 300)
}
/**
 * Změna charter/album filtru → přehledání. Psaní se debouncuje (300 ms, ať se
 * nehledá na každý stisk), ale VYMAZÁNÍ do prázdna se řeší OKAMŽITĚ: jinak by
 * `filtersNarrow` v UI spadl na false hned, kdežto úklid výsledků až za 300 ms,
 * a v té mezeře by na RhythmVerse/Both (bez dotazu) problikl prázdný Discover.
 */
function runRefineSearch(get: () => AppState, value: string): void {
  if (value.trim() === '') {
    clearRefineTimer()
    void get().doSearch(1)
  } else {
    scheduleRefineSearch(get)
  }
}

// Cache velkých serverových „chunků" RhythmVerse pro hluboké stránky (za 249.
// stranou). Klíč `sig` = kontext (dotaz/systém/řazení/filtry); při jeho změně se
// zahodí. Drží se jen pár posledních chunků (LRU), ať to neroste bez omezení.
let rvChunkCache: { sig: string; chunks: Map<number, SongResult[]>; total: number } | null = null

/**
 * RhythmVerse písničky pro danou DISPLAY stránku (page × records). Mělké stránky
 * (≤249) jdou přímo (rychlé); hlubší přes velký serverový chunk (RV stránkuje jen
 * do 249. strany), z něhož lokálně ukrojíme okno — chunky se cachují (LRU). Vrací
 * null, když byl request mezitím přebit (myReq !== searchSeq). Používá RhythmVerse
 * samotný i RV část „Both".
 */
async function rvPageItems(
  q: string,
  system: RhythmVerseSystem,
  sort: SortKey | undefined,
  sortDir: SortDir | undefined,
  filters: SearchFilters | undefined,
  page: number,
  records: number,
  myReq: number
): Promise<{ songs: SongResult[]; total: number } | null> {
  if (page <= RV_PAGE_CAP) {
    const res = await window.api.search(q, page, records, system, 'rhythmverse', filters, sort, sortDir)
    if (myReq !== searchSeq) return null
    return { songs: res.songs, total: res.totalFiltered }
  }
  // Směr je součást signatury cache — jinak by přepnutí A-Z/Z-A vracelo staré chunky.
  const sig = JSON.stringify([q, system, sort ?? null, sortDir ?? null, filters ?? null])
  if (!rvChunkCache || rvChunkCache.sig !== sig) rvChunkCache = { sig, chunks: new Map(), total: 0 }
  const firstItem = (page - 1) * records
  const lastItem = firstItem + records - 1
  const firstChunk = Math.floor(firstItem / RV_CHUNK) + 1
  const lastChunk = Math.floor(lastItem / RV_CHUNK) + 1
  for (let c = firstChunk; c <= lastChunk; c++) {
    // RV neservíruje stránky > 249 (vrací přetečení) → takový chunk vynech; ta
    // část výsledků zůstane prázdná (u „Both" ji doplní jen Encore).
    if (c > RV_PAGE_CAP) continue
    if (rvChunkCache.chunks.has(c)) continue
    const cres = await window.api.search(q, c, RV_CHUNK, system, 'rhythmverse', filters, sort, sortDir)
    if (myReq !== searchSeq) return null
    rvChunkCache.chunks.set(c, cres.songs)
    rvChunkCache.total = cres.totalFiltered
    if (rvChunkCache.chunks.size > 8) {
      const oldest = rvChunkCache.chunks.keys().next().value
      if (oldest !== undefined) rvChunkCache.chunks.delete(oldest)
    }
  }
  const out: SongResult[] = []
  for (let i = firstItem; i <= lastItem; i++) {
    const c = Math.floor(i / RV_CHUNK) + 1
    const arr = rvChunkCache.chunks.get(c)
    const off = i - (c - 1) * RV_CHUNK
    if (arr && off < arr.length) out.push(arr[off])
  }
  return { songs: out, total: rvChunkCache.total }
}

// ── Přehrávač zvukových ukázek (jeden sdílený na celou appku) ──────────────
// ── Cache stránek deep scanu ─────────────────────────────────────────────
// Deep scan stahuje desítky stránek, ale obtížnostní tier se filtruje až
// LOKÁLNĚ (server ho neumí). Přepnutí obtížnosti je tedy pro server TENTÝŽ
// dotaz — klíč proto skládáme jen z toho, co se na server reálně posílá.
// Tier v něm být NESMÍ, jinak by cache minula přesně v tom případě, kvůli
// kterému vznikla.
interface DeepPage {
  songs: SongResult[]
  /** `totalFiltered` z odpovědi — určuje, kolik stránek se ještě má stáhnout. */
  total: number
}
const deepPageCache = new Map<string, DeepPage>()
/** Strop v počtu stránek. Jeden sken je max 40, takže se vejde ~5 dotazů. */
const DEEP_CACHE_MAX = 200

function deepCacheGet(key: string): DeepPage | undefined {
  const hit = deepPageCache.get(key)
  if (hit) {
    deepPageCache.delete(key) // obnov LRU pořadí (použité = nejnovější)
    deepPageCache.set(key, hit)
  }
  return hit
}

function deepCacheSet(key: string, page: DeepPage): void {
  deepPageCache.delete(key)
  deepPageCache.set(key, page)
  while (deepPageCache.size > DEEP_CACHE_MAX) {
    const oldest = deepPageCache.keys().next().value
    if (oldest === undefined) break
    deepPageCache.delete(oldest)
  }
}

// Jeden <Audio> element + cache blob URL podle klíče písně, ať se stejná ukázka
// nestahuje dvakrát. Blob cache má strop (ukázka ~0,5 MB), starší se uvolní.
let previewAudio: HTMLAudioElement | null = null
const previewBlobCache = new Map<string, string>()
/** Popisek „Interpret - Název" k ukázce (paralelně s blob cache), ať se při
 *  přehrání z cache neztratí. */
const previewLabelCache = new Map<string, string | null>()
const PREVIEW_BLOB_MAX = 40
/** Ukázky (hlavně iTunes) jsou hlasitě normalizované — přehráváme tišeji. */
const PREVIEW_VOLUME = 0.5

// --- Ukázka písně, kterou UŽ MÁME v knihovně (Library manager, duplikáty) ---
// Hraje se skutečný zvuk chartu přes `chm-audio://`. Charty bývají rozdělené na
// stopy, takže elementů je víc a musí běžet SOUČASNĚ — samotné `song.ogg` je
// u takového chartu jen doprovod bez nástrojů.
let localEls: HTMLAudioElement[] = []
/** Časovač, který ukázku utne po 30 s (lokální soubor je celá píseň). */
let localTimer: number | null = null
/** Okno přehrávané ukázky v sekundách — kroužek se počítá z něj, ne z délky písně. */
let localWindow: { start: number; len: number } | null = null
/** Element, ze kterého se čte postup (lokálně první stopa, jinak online ukázka). */
let progressEl: HTMLAudioElement | null = null
/**
 * Ukázka slepená z `.sng` nemá použitelné `duration` ani nulový začátek —
 * první zvuková stránka nese pozici z prostředka skladby, takže přehrávač
 * hlásí `currentTime` klidně 90 s. Postup u ní proto měříme hodinami.
 */
let clockWindow: { startedAt: number; len: number } | null = null
/** Klíče ukázek, které jsou takhle slepené (platí i při přehrání z cache). */
const previewSpliced = new Set<string>()
/** Délka ukázky — stejná jako u online (iTunes/Deezer posílají 30s klip). */
const LOCAL_PREVIEW_SEC = 30

/**
 * Uloží blob ukázky do cache a při přeplnění uvolní nejstarší. NIKDY nezahodí
 * ten právě hrající — jinak by se odvolala jeho URL a zvuk by spadl na chybu.
 */
function cachePreviewBlob(
  key: string,
  url: string,
  label: string | null,
  playingKey: string | null
): void {
  if (previewBlobCache.size >= PREVIEW_BLOB_MAX) {
    for (const oldest of previewBlobCache.keys()) {
      if (oldest === playingKey || oldest === key) continue
      const oldUrl = previewBlobCache.get(oldest)
      if (oldUrl) URL.revokeObjectURL(oldUrl)
      previewBlobCache.delete(oldest)
      previewLabelCache.delete(oldest)
      previewSpliced.delete(oldest)
      break
    }
  }
  previewBlobCache.set(key, url)
  previewLabelCache.set(key, label)
}

/** Přístup k sdílenému audio elementu (pro progress ring v aktivním řádku). */
export function getPreviewAudioEl(): HTMLAudioElement | null {
  return progressEl
}

/**
 * Postup ukázky 0..1. U lokálních stop se počítá z 30s okna — `duration` je tam
 * délka celé písně, takže by kroužek sotva popolezl.
 */
export function getPreviewProgress(): number {
  // Slepená ukázka: `currentTime` ani `duration` se nedají použít (viz
  // `clockWindow`), takže se počítá uplynulý čas. Blob je v paměti, takže
  // se nedobufferovává a hodiny sedí s tím, co je slyšet.
  if (clockWindow) {
    return Math.max(0, Math.min(1, (Date.now() - clockWindow.startedAt) / (clockWindow.len * 1000)))
  }
  const el = progressEl
  if (!el) return 0
  if (localWindow) {
    return Math.max(0, Math.min(1, (el.currentTime - localWindow.start) / localWindow.len))
  }
  const d = el.duration || LOCAL_PREVIEW_SEC
  return d > 0 ? Math.min(1, el.currentTime / d) : 0
}

/**
 * Připraví stopu k synchronnímu startu: počká na metadata, přetočí na `start`
 * a počká, až je co přehrávat. Teprve když jsou takhle nachystané všechny,
 * spustí se naráz — jinak by každá naskočila jindy a mix by se rozešel.
 *
 * Timeout je pojistka proti zaseknutí (poškozený soubor, kodek navíc), ať
 * jedna vadná stopa nezablokuje celou ukázku.
 */
function seekReady(el: HTMLAudioElement, start: number): Promise<void> {
  return new Promise((resolve) => {
    let timer = 0
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    timer = window.setTimeout(finish, 6000)
    el.addEventListener('error', finish, { once: true })

    const afterSeek = (): void => {
      // HAVE_FUTURE_DATA = je co hrát; jinak počkej na canplay.
      if (el.readyState >= 3) finish()
      else el.addEventListener('canplay', finish, { once: true })
    }
    const onMeta = (): void => {
      if (start > 0 && el.duration && start < el.duration) {
        el.addEventListener('seeked', afterSeek, { once: true })
        el.currentTime = start
      } else {
        afterSeek()
      }
    }
    // readyState >= 1 (HAVE_METADATA) → délka je známá, dá se přetáčet.
    if (el.readyState >= 1) onMeta()
    else el.addEventListener('loadedmetadata', onMeta, { once: true })
  })
}

/** Zastaví a zahodí lokální stopy (uvolní i spojení na `chm-audio://`). */
function stopLocalAudio(): void {
  if (localTimer !== null) {
    clearTimeout(localTimer)
    localTimer = null
  }
  for (const el of localEls) {
    el.pause()
    el.removeAttribute('src')
    el.load() // ukončí probíhající Range požadavky
  }
  localEls = []
  localWindow = null
}

function stopPreviewAudio(): void {
  stopLocalAudio()
  clockWindow = null
  if (previewAudio) {
    previewAudio.pause()
    try {
      previewAudio.currentTime = 0
    } catch {
      /* některé stavy to nedovolí — nevadí */
    }
  }
  progressEl = null
}

// --- Přehrávač knihovny ---------------------------------------------------
// Celé skladby z knihovny, míchané ze stop (stejně jako ukázka, ale bez 30s
// stropu) + fronta s next/prev/seek/shuffle. Elementy žijí mimo store (kvůli
// re-renderům), stav se drží v `player`.
let playerEls: HTMLAudioElement[] = []
/** „Hodinová" stopa, ze které se čte pozice + `ended` (první stopa mixu). */
let playerMaster: HTMLAudioElement | null = null
/** Interval, který 4×/s propisuje pozici do stavu (kvůli seek baru). */
let playerTick: number | null = null
/** Token proti závodu: pomalé načtení stopy nesmí přepsat novější přepnutí. */
let playerSeq = 0

// ── Web Audio graf pro normalizaci hlasitosti ───────────────────────────────
// Stopy jdou přes `MediaElementSource → normGain → destination`. `normGain` je
// jeden KONSTANTNÍ násobek na celou skladbu (z naměřené LUFS) — nemění dynamiku,
// jen srovná pocitovou hlasitost mezi skladbami. Master hlasitost zůstává na
// `el.volume` (aplikuje se před odbočkou do grafu, takže funguje i přes Web Audio).
let playerCtx: AudioContext | null = null
let playerNormGain: GainNode | null = null
let playerSources: MediaElementAudioSourceNode[] = []
/** Aktuálně hrající píseň — pro přepočet gainu při přepnutí toggle normalizace. */
let playerCurRel: string | null = null
let playerCurUrls: string[] = []

// Cíl a limity normalizace. Cíl −18 LUFS je konzervativní (většinou spíš tlumí);
// gain se stropuje tak, aby peak nikdy nepřelezl −1 dBFS → zesílení NIKDY neklipuje.
const NORM_TARGET_LUFS = -18
const NORM_CEILING_DB = -1
const NORM_MIN_DB = -24
const NORM_MAX_DB = 12

/** Založí (jednou) sdílený AudioContext + normalizační GainNode. */
function ensureAudioGraph(): boolean {
  if (playerCtx && playerNormGain) return true
  try {
    playerCtx = new AudioContext()
    playerNormGain = playerCtx.createGain()
    playerNormGain.gain.value = 1
    playerNormGain.connect(playerCtx.destination)
    return true
  } catch {
    playerCtx = null
    playerNormGain = null
    return false
  }
}

/** Přepočte naměřenou LUFS + peak na výsledný lineární násobek (peak-capped). */
function appliedMult(lufs: number, peak: number): number {
  if (!Number.isFinite(lufs) || lufs < -70) return 1 // ticho → nezesiluj šum
  const gainDb = NORM_TARGET_LUFS - lufs
  const peakDb = 20 * Math.log10(Math.max(peak, 1e-6))
  const capDb = NORM_CEILING_DB - peakDb // víc už by klipovalo
  const db = Math.max(NORM_MIN_DB, Math.min(NORM_MAX_DB, Math.min(gainDb, capDb)))
  return 10 ** (db / 20)
}

/** Nastaví normalizační gain — buď skokem (start skladby), nebo plynule (dodatečně
 *  po doměření / přepnutí toggle), ať to nelupne. */
function setNormGain(mult: number, ramp: boolean): void {
  if (!playerCtx || !playerNormGain) return
  const now = playerCtx.currentTime
  const g = playerNormGain.gain
  g.cancelScheduledValues(now)
  if (ramp) {
    g.setValueAtTime(g.value, now)
    g.setTargetAtTime(mult, now, 0.08)
  } else {
    g.setValueAtTime(mult, now)
  }
}

/** Zastaví a uvolní všechny stopy přehrávače (i Range spojení na `chm-audio://`). */
function stopPlayerAudio(): void {
  if (playerTick !== null) {
    clearInterval(playerTick)
    playerTick = null
  }
  for (const s of playerSources) {
    try {
      s.disconnect()
    } catch {
      /* už odpojeno */
    }
  }
  playerSources = []
  for (const el of playerEls) {
    el.pause()
    el.removeAttribute('src')
    el.load()
  }
  playerEls = []
  playerMaster = null
}

export const useStore = create<AppState>((set, get) => {
  /** Filtr, který server NEUMÍ plně → nutný deep scan (nabalit stránky a
   *  filtrovat lokálně). RhythmVerse umí `instrument[]` i pro víc nástrojů (AND,
   *  ověřeno), takže jeden i víc nástrojů na RV = čistě serverově. Encore umí
   *  jen jeden nástroj (posílá se první), takže víc nástrojů na Encore/Both =
   *  deep scan. Obtížnostní tier server nefiltruje vůbec = deep scan. */
  const needsDeepScan = (): boolean => {
    const s = get()
    const tierNarrowed = s.diffMin > 0 || s.diffMax < 6
    // Datum server neumí → katalog, případně deep scan s lokálním filtrem.
    if (dateFilterRange(s.dateFilter)) return true
    const encoreMultiInstrument = s.database !== 'rhythmverse' && s.instrumentFilters.length > 1
    return tierNarrowed || encoreMultiInstrument
  }

  /**
   * Kdy jít přes LOKÁLNÍ KATALOG místo živých API. Jen tam, kde je API slabé —
   * běžné hledání/procházení zůstává živé (nejčerstvější data, relevance):
   *  - charter/album filtr: API ho neumí vůbec (dřív jen zužoval načtenou stránku)
   *  - tier rozsah / Encore multi-nástroj: dřív pomalý deep scan po stránkách
   *  - žánr/rok/dekáda/délka mimo čisté RhythmVerse: server je umí jen pro RV
   *    (Both se degradoval na RV-only a Encore je ignoroval)
   */
  /** Je katalog použitelný pro PRÁVĚ VYBRANOU databázi? Per-zdroj — Encore se
   *  staví první, takže jeho záložka naskočí dřív než RV/Both. */
  const catalogUsableForDb = (): boolean => {
    const s = get()
    const src = s.catalogStatus?.sources
    if (!src) return false
    if (s.database === 'enchor') return src.en.ready
    if (s.database === 'rhythmverse') return src.rv.ready
    return src.en.ready && src.rv.ready
  }

  /** Rychlý offline‑fail pro cesty na ŽIVÉ API. Když prohlížeč tvrdí „bez sítě",
   *  nemá smysl request odesílat a čekat na 30–45s timeout — vrať hlášku hned.
   *  `navigator.onLine` je spolehlivé jen ve FALSE směru (true může znamenat
   *  „připojen k síti, ale bez internetu"), proto failujeme jen na tvrdé
   *  `=== false`. Browse z lokálního katalogu tudy nechodí, ten jede i offline. */
  const isOffline = (): boolean =>
    typeof navigator !== 'undefined' && navigator.onLine === false

  const catalogEligible = (): boolean => {
    const s = get()
    if (!catalogUsableForDb()) return false
    if (s.charterFilter.trim() || s.albumFilter.trim() || s.artistFilter) return true
    if (s.reductions !== 'any' || s.levelFilter.length) return true
    if (s.directOnly) return true
    if (s.hideOwned) return true
    if (needsDeepScan()) return true
    const f = s.filters
    // Žánr je volný text přes obě databáze — umí ho jen lokální katalog (živé
    // RhythmVerse API zná jen svých 29 pevných žánrů).
    if (f.genre?.length) return true
    const rvOnly = !!(f.genre?.length || f.year?.length || f.decade?.length || f.songLength?.length)
    if (rvOnly && s.database !== 'rhythmverse') return true
    // Celé PROCHÁZENÍ (prázdný dotaz) lokálně: stránkování, instrument filtr
    // i řazení jsou pak instantní (~10–100 ms místo ~1 s síťové stránky).
    // Textové hledání zůstává na živém API kvůli relevanci a čerstvosti.
    return !s.query.trim()
  }

  /** „Browse" režim: otevřený filtr panel NEBO nastavený advanced filtr. Pak se
   *  jede serverovým procházením katalogu (RhythmVerse `list` / Encore prázdný
   *  dotaz) se serverovými filtry, ne klientský deep scan. */
  const browseActive = (): boolean => {
    const s = get()
    const f = s.filters
    // Prázdný dotaz = vždy procházení katalogu (RhythmVerse `list` / Encore
    // browse), ať se výsledky nevysypou do prázdna při zavření panelu.
    return (
      s.showFilters ||
      !s.query.trim() ||
      !!(f.genre?.length || f.year?.length || f.decade?.length || f.songLength?.length)
    )
  }

  /** Serverové filtry pro dotaz = advanced panel (žánr/rok/délka) + instrument
   *  z chipů (RhythmVerse i Encore ho umí serverově). Vrátí undefined, když nic. */
  const buildServerFilters = (): SearchFilters | undefined => {
    const s = get()
    const f: SearchFilters = {}
    // Bez katalogu (první spuštění, katalog se ještě stahuje): text žánru přelož
    // na žánry z číselníku RhythmVerse, které ho obsahují („funk" → R&B/Soul/Funk).
    if (s.filters.genre?.length) {
      const opts = s.filterOptions?.genre ?? []
      const ids = s.filters.genre.flatMap((g) => {
        const t = g.trim().toLowerCase()
        return opts.filter((o) => o.id === g || o.label.toLowerCase().includes(t)).map((o) => o.id)
      })
      if (ids.length) f.genre = [...new Set(ids)]
    }
    if (s.filters.year?.length) f.year = s.filters.year
    if (s.filters.decade?.length) f.decade = s.filters.decade
    if (s.filters.songLength?.length) f.songLength = s.filters.songLength
    if (s.instrumentFilters.length) f.instrument = s.instrumentFilters
    return Object.keys(f).length ? f : undefined
  }

  /** Strop deep scanu: 40 stránek. Chrání před stahováním celé DB (~93k). */
  const DEEP_MAX_PAGES = 40
  /**
   * Kolik stránek stahovat naráz — POUZE pro RhythmVerse. Dřív se čekalo na
   * každou zvlášť, takže 40 stránek znamenalo 40 čekání na síť za sebou a linka
   * byla skoro celou dobu nečinná. Čtyři je kompromis — znatelně rychlejší, ale
   * pořád ohleduplné k API (při větším náporu začne RhythmVerse omezovat).
   * Chorus Encore souběh NESNESE (vrací 503) → tam se skenuje sériově, viz
   * `parallel` v deepScan.
   */
  const DEEP_PARALLEL = 4
  /** Sken tahá po 100 (ne po `records`) → 40 stránek = 4000 písní pokrytí při
   *  stejném počtu requestů. Zobrazení pak stránkuje lokálně po `records`. */
  const DEEP_FETCH = 100

  // ── Sdílené kroky „výběr cíle → zařazení do fronty" ────────────────────────
  // Tytéž tři kroky se opakovaly ve všech download tocích (jednotlivý / dávka /
  // lokální drop). Tady jsou jednou, ať se guardy a error handling nerozejdou.

  /** Načte cílové podsložky knihovny do stavu (pro modal výběru cíle). Volající
   *  už nastavil `foldersLoading: true`. Selhání není fatální — nabídne prázdný
   *  seznam (uživatel napíše vlastní / nechá kořen). */
  const loadFolders = async (): Promise<void> => {
    try {
      const folders = await window.api.listSongFolders()
      set({ folders, foldersLoading: false })
      // Počty písní dotáhni AŽ POTOM a na pozadí — je to rekurzivní čtení disku,
      // takže by jinak zdrželo zobrazení seznamu. Odznaky doskočí, jak dorazí.
      void window.api
        .libFolderCounts('')
        .then((counts) => set({ folderCounts: counts }))
        .catch(() => {
          /* nevadí — nabídka bude prostě bez počtů */
        })
    } catch {
      set({ folders: [], foldersLoading: false })
    }
  }

  /** Zařadí JEDNU píseň a zapamatuje jobId (guard proti dvojkliku + stav řádku).
   *  Chybu vloží do `error`. */
  /**
   * Hledání náhrady pro „Fix it". RhythmVerse hledá frázi v názvu NEBO
   * interpretovi (spojení „interpret název" nenajde nic), Encore naopak po
   * slovech a spojení zvládne. Každá databáze proto dostane svůj dotaz a
   * výsledky se pak zúží na ty, kde sedí interpret i název. Když nic nesedí,
   * ukážou se všechny verze názvu.
   */
  const fixSearch = async (artist: string, title: string): Promise<void> => {
    const { system, database, records } = get()
    const myReq = ++searchSeq
    set({
      query: artist ? `${artist} - ${title}` : title,
      loading: true,
      error: null,
      surprise: false,
      deep: false,
      deepSongs: [],
      results: [],
      fixLoose: false
    })
    const [rv, en] = await Promise.allSettled([
      database === 'enchor' ? Promise.resolve(null) : window.api.search(title, 1, 100, system, 'rhythmverse'),
      database === 'rhythmverse'
        ? Promise.resolve(null)
        : window.api.search(artist ? `${artist} ${title}` : title, 1, 50, system, 'enchor')
    ])
    if (myReq !== searchSeq) return
    if (rv.status === 'rejected' && en.status === 'rejected') {
      set({ loading: false, error: userMsg(rv.reason) })
      return
    }
    const all = mergeBoth(
      rv.status === 'fulfilled' && rv.value ? rv.value.songs : [],
      en.status === 'fulfilled' && en.value ? en.value.songs : [],
      'relevance'
    )
    const a = normText(artist)
    const t = normText(title)
    const near = (x: string, y: string): boolean => !!x && !!y && (x.includes(y) || y.includes(x))
    const exact = all.filter((s) => near(normText(s.title), t) && (!a || near(normText(s.artist), a)))
    const loose = all.filter((s) => near(normText(s.title), t))
    const pick = exact.length ? exact : loose.length ? loose : all
    const songs = pick.slice(0, Math.max(records, 50))
    set({
      results: songs,
      totalFiltered: songs.length,
      resultCount: songs.length,
      page: 1,
      loading: false,
      selectedIndex: 0,
      fixLoose: !exact.length && !!a
    })
  }

  const enqueueOne = async (song: SongResult, subfolder?: string): Promise<void> => {
    try {
      const jobId = await window.api.enqueueDownload(song, subfolder, { rbFormat: get().rbChoice[song.key] })
      set((s) => ({ enqueuedKeys: { ...s.enqueuedKeys, [song.key]: jobId } }))
    } catch (e) {
      set({ error: userMsg(e) })
    }
  }

  /** Zařadí DÁVKU písní; jednotlivé selhání dávku nezastaví (jen tu píseň
   *  vynechá). Nasbíraná jobId se slijí do `enqueuedKeys` naráz. */
  const enqueueMany = async (songs: SongResult[], subfolder?: string): Promise<void> => {
    const newEntries: Record<string, string> = {}
    for (const song of songs) {
      try {
        newEntries[song.key] = await window.api.enqueueDownload(song, subfolder, { rbFormat: get().rbChoice[song.key] })
      } catch {
        /* jednotlivé selhání nezastaví dávku */
      }
    }
    set((s) => ({ enqueuedKeys: { ...s.enqueuedKeys, ...newEntries } }))
  }

  /**
   * Stáhne postupně všechny stránky aktuálního dotazu (do stropu) a nabaluje
   * je do `deepSongs`. UI pak filtruje + stránkuje lokálně, takže shody jdou
   * souvisle za sebou (žádné poloprázdné stránky) a počty sedí.
   */
  const deepScan = async (): Promise<void> => {
    get().stopPreview() // změna filtrů přebuduje výsledky → ať nehraje ukázka „naslepo"
    const { query, database, system } = get()
    // Prázdný dotaz mimo browse (a mimo Encore) nemá co skenovat → vyčisti.
    // V browse (prázdný dotaz = katalog) pokračuj přes `list` endpoint.
    if (!query.trim() && database !== 'enchor' && !browseActive()) {
      searchSeq++
      set({ results: [], totalFiltered: 0, error: null, loading: false })
      return
    }
    const myReq = ++searchSeq
    selectionSig = searchSig(get())
    set({
      deep: true,
      deepSongs: [],
      deepScannedPages: 0,
      deepTotalPages: 1,
      deepLoading: true,
      deepCapHit: false,
      loading: true,
      error: null,
      page: 1,
      selectedIndex: -1,
      selectedKeys: [],
      surprise: false
    })
    try {
      const q = query.trim()
      const filters = buildServerFilters()
      const { sort, sortDir } = get()
      // Souběh podle databáze. Chorus Encore (a tím i „Both", které ho dotazuje)
      // vrací 503, jakmile na něj tečou souběžné požadavky — jeho Cloudflare
      // frontend concurrent load shazuje. RhythmVerse souběh v pohodě snese.
      // Proto Encore/Both skenujeme SÉRIOVĚ (spolehlivé), RV paralelně (rychlé).
      const parallel = database === 'rhythmverse' ? DEEP_PARALLEL : 1
      // Klíč cache = PŘESNĚ to, co jde na server. Obtížnostní tier tu schválně
      // není (filtruje se lokálně), takže jeho změna sáhne do cache místo sítě.
      const keyFor = (p: number): string =>
        JSON.stringify([q, p, database, system, filters ?? null, sort, sortDir])

      const fetchPage = async (p: number): Promise<DeepPage> => {
        const key = keyFor(p)
        const hit = deepCacheGet(key)
        if (hit) return hit
        const res = await window.api.search(q, p, DEEP_FETCH, system, database, filters, sort, sortDir)
        const page: DeepPage = { songs: res.songs, total: res.totalFiltered || res.songs.length }
        deepCacheSet(key, page)
        return page
      }

      // Stránky držíme podle ČÍSLA: paralelně dorazí zpřeházené, ale pořadí
      // výsledků musí zůstat takové, v jakém je poslal server (jinak by se
      // rozpadlo řazení).
      const pages: (SongResult[] | undefined)[] = []
      let rawTotalPages = 1
      let lastPage = 1
      let total = 0

      const publish = (): void => {
        const seen = new Set<string>()
        const merged: SongResult[] = []
        let scanned = 0
        for (let p = 1; p <= lastPage; p++) {
          const chunk = pages[p]
          if (!chunk) continue
          scanned++
          // Dedup napříč stránkami (v „Both" může tatáž píseň přijít z RV i
          // Encore na různých stránkách; IPC dedupuje jen v rámci jedné stránky).
          for (const s of chunk) {
            if (seen.has(s.key)) continue
            seen.add(s.key)
            merged.push(s)
          }
        }
        set({
          deepSongs: merged,
          deepScannedPages: scanned,
          deepTotalPages: lastPage,
          totalFiltered: total,
          loading: false // od první stránky ukazujeme přibývající shody živě
        })
      }

      // První stránka musí doběhnout sama — teprve z ní víme, kolik jich je.
      const first = await fetchPage(1)
      if (myReq !== searchSeq) return // mezitím odstartovalo novější hledání
      total = first.total
      rawTotalPages = Math.max(1, Math.ceil(total / DEEP_FETCH))
      lastPage = Math.min(rawTotalPages, DEEP_MAX_PAGES)
      pages[1] = first.songs
      publish()

      // Zbytek po dávkách. Tady je ta úspora: místo 40 čekání na síť za sebou
      // jich je 10 po čtyřech.
      for (let start = 2; start <= lastPage; start += parallel) {
        const batch: number[] = []
        for (let p = start; p < start + parallel && p <= lastPage; p++) batch.push(p)
        const res = await Promise.all(batch.map(fetchPage))
        if (myReq !== searchSeq) return
        batch.forEach((p, i) => {
          pages[p] = res[i].songs
        })
        publish()
        // Prázdná stránka = katalog došel dřív, než tvrdil `total`.
        if (res.some((r) => r.songs.length === 0)) break
      }

      if (myReq !== searchSeq) return
      set({ deepLoading: false, deepCapHit: rawTotalPages > DEEP_MAX_PAGES })
    } catch (e) {
      if (myReq !== searchSeq) return
      set({
        deepLoading: false,
        loading: false,
        error: userMsg(e)
      })
    }
  }

  /**
   * Hledání přes lokální katalog (viz catalogEligible). Jedna rychlá SQL
   * stránka místo deep scanu / degradovaného Both — s plným pokrytím filtrů
   * u obou databází. Výsledek se tváří jako běžná serverová stránka.
   */
  const catalogSearch = async (page: number): Promise<void> => {
    get().stopPreview()
    const myReq = ++searchSeq
    const sig = searchSig(get())
    set({ loading: true, error: null, ...(get().surprise ? { results: [], surprise: false } : {}) })
    try {
      const s = get()
      const f = s.filters
      // Žánr je text (část názvu, hledá se přes LIKE v katalogu).
      const genreLabels = f.genre?.filter((g) => g.trim())
      const res = await window.api.catalogQuery({
        text: s.query.trim() || undefined,
        database: s.database,
        system: s.system,
        genreLabels,
        year: f.year,
        decade: f.decade,
        songLength: f.songLength,
        artist: s.artistFilter || undefined,
        charter: s.charterFilter.trim() || undefined,
        album: s.albumFilter || undefined,
        reductions: s.reductions === 'any' ? undefined : s.reductions,
        levels: s.levelFilter.length ? s.levelFilter : undefined,
        directOnly: s.directOnly || undefined,
        excludeOwned: s.hideOwned || undefined,
        updatedFrom: dateFilterRange(s.dateFilter)?.from,
        updatedTo: dateFilterRange(s.dateFilter)?.to,
        instruments: s.instrumentFilters,
        diffMin: s.diffMin,
        diffMax: s.diffMax,
        sort: s.sort,
        sortDir: s.sortDir,
        page,
        records: s.records
      })
      if (myReq !== searchSeq) return
      set({
        results: res.songs,
        totalFiltered: res.totalFiltered,
        resultCount: res.resultCount ?? res.totalFiltered,
        page,
        loading: false,
        selectedIndex: -1,
        ...keepSelection(sig),
        deep: false,
        deepSongs: [],
        deepLoading: false,
        deepCapHit: false,
        surprise: false
      })
    } catch (e) {
      if (myReq !== searchSeq) return
      set({ loading: false, error: userMsg(e) })
    }
  }

  /**
   * Přehraje zvuk písně ležící v knihovně (u stopově dělených chartů všechny
   * stopy naráz, ať je mix úplný). Vrací `false`, když ve složce žádné audio
   * není — volající pak může zkusit jiný zdroj.
   *
   * Stav (`previewKey`, `loading`) si nastavuje VOLAJÍCÍ. Právě proto to je
   * samostatná funkce: používá ji jak tlačítko v Library manageru, tak ukázka
   * u výsledků hledání, která tudy zkusí sáhnout dřív, než půjde na internet.
   */
  const playLocalTracks = async (key: string, rel: string): Promise<boolean> => {
    const audio = await window.api.songAudio(rel)
    // Přepnuto jinam → tvař se jako hotovo, ať volající nezkouší další zdroj.
    if (get().previewKey !== key) return true
    if (audio.tracks.length === 0) return false

    const els = audio.tracks.map((t) => {
      const el = new Audio()
      el.preload = 'auto'
      // Každou stopu na stejnou hlasitost: stopy dohromady tvoří původní mix,
      // takže rovnoměrné ztlumení zachová poměry a jen ztiší celek.
      el.volume = get().config?.previewVolume ?? PREVIEW_VOLUME
      el.src = t.url
      return el
    })
    localEls = els

    const start = (audio.previewStartMs ?? 0) / 1000
    // Počkej, až je každá stopa připravená a najetá na start. Bez toho by se
    // spustily nestejně a mix by se rozjel.
    await Promise.all(els.map((el) => seekReady(el, start)))
    if (get().previewKey !== key) {
      stopLocalAudio()
      return true
    }

    progressEl = els[0]
    localWindow = { start: els[0].currentTime, len: LOCAL_PREVIEW_SEC }
    // Spustit v jednom kroku, ať stopy nezačnou posunuté.
    await Promise.all(els.map((el) => el.play().catch(() => undefined)))
    if (get().previewKey !== key) {
      stopLocalAudio()
      return true
    }
    set({ previewState: 'playing' })

    // Lokální soubor je celá píseň → ukázku sami utneme po 30 s.
    localTimer = window.setTimeout(() => {
      if (get().previewKey === key) get().stopPreview()
    }, LOCAL_PREVIEW_SEC * 1000)
    return true
  }

  /** Po změně filtrů zapne/vypne deep režim (a případně spustí sken). */
  const syncDeepMode = (): void => {
    // Po změně instrument/obtížnost filtru jen přenačti — `doSearch` sám vybere
    // server vs. deep scan a browse vs. prázdno.
    void get().doSearch(1)
  }

  // Změří hlasitost mixu na pozadí, uloží do cache a plynule dolaď gain (jen když
  // se mezitím nepřepnula skladba ani nevypnula normalizace).
  const analyzeAndApply = async (rel: string, urls: string[], token: number): Promise<void> => {
    try {
      const loud = await analyzeMix(urls)
      if (token !== playerSeq) return
      void window.api.loudnessSet(rel, loud.lufs, loud.peak)
      if (get().player.normalize && playerCurRel === rel) {
        setNormGain(appliedMult(loud.lufs, loud.peak), true)
      }
    } catch {
      /* měření selhalo → necháme neutrální gain */
    }
  }

  // Předpočítá hlasitost NÁSLEDUJÍCÍ skladby ve frontě (a uloží do cache), ať je
  // přepnutí okamžité — jinak by se každá nová skladba ~1–2 s měřila teprve po
  // startu a do té doby hrála nevyrovnaně. Gain NEnastavuje (jen naplní cache).
  const prefetchNext = async (curPos: number, token: number): Promise<void> => {
    const pl = get().player
    if (!pl.normalize || pl.order.length < 2) return
    const nextPos = (curPos + 1) % pl.order.length
    const nextTrack = pl.queue[pl.order[nextPos]]
    if (!nextTrack) return
    try {
      const cached = await window.api.loudnessGet(nextTrack.rel)
      if (token !== playerSeq || cached) return // už změřeno, nebo se mezitím přepnulo
      const audio = await window.api.songAudio(nextTrack.rel)
      if (token !== playerSeq || audio.tracks.length === 0) return
      const loud = await analyzeMix(audio.tracks.map((t) => t.url))
      void window.api.loudnessSet(nextTrack.rel, loud.lufs, loud.peak)
    } catch {
      /* předpočítání je best-effort */
    }
  }

  // Aplikuje normalizaci na PRÁVĚ hrající skladbu (po zapnutí toggle): cache → hned,
  // jinak doměř. Plynule (ramp), ať to nelupne.
  const applyNormForCurrent = async (token: number): Promise<void> => {
    const rel = playerCurRel
    const urls = playerCurUrls
    if (!rel || urls.length === 0) return
    try {
      const cached = await window.api.loudnessGet(rel)
      if (token !== playerSeq || !get().player.normalize) return
      if (cached) {
        setNormGain(appliedMult(cached.lufs, cached.peak), true)
        return
      }
      await analyzeAndApply(rel, urls, token)
    } catch {
      /* ponech neutrální */
    }
  }

  // Načte a spustí písničku na POZICI `pos` ve frontě (index do `order`).
  // `skips` chrání před nekonečným přeskakováním, kdyby žádná píseň nešla přehrát.
  const loadPlayerTrack = async (pos: number, skips = 0): Promise<void> => {
    const p0 = get().player
    if (!p0.active || p0.order.length === 0) return
    const n = p0.order.length
    const clamped = ((pos % n) + n) % n
    const track = p0.queue[p0.order[clamped]]
    const myReq = ++playerSeq
    get().stopPreview() // přehrávač a ukázka nesmí hrát naráz
    stopPlayerAudio()
    set({
      player: { ...get().player, pos: clamped, state: 'loading', time: 0, duration: 0, art: null }
    })

    // Obal dohráváme líně a nezávisle (nezdržuje start zvuku).
    void window.api
      .libSongDetail(track.rel)
      .then((d) => {
        if (myReq === playerSeq) set({ player: { ...get().player, art: d.albumArt ?? null } })
      })
      .catch(() => undefined)

    let audio: SongAudio
    try {
      audio = await window.api.songAudio(track.rel)
    } catch {
      audio = { tracks: [], previewStartMs: null }
    }
    if (myReq !== playerSeq) return

    // Nepřehratelná píseň (chybí zvuk / vadný kodek) → přeskoč na další, ale
    // ne donekonečna: když jsme obešli celou frontu, zastav.
    if (audio.tracks.length === 0) {
      if (skips + 1 >= n) {
        stopPlayerAudio()
        set({ player: { ...get().player, state: 'paused' } })
        return
      }
      return loadPlayerTrack(clamped + 1, skips + 1)
    }

    const vol = get().player.volume
    const els = audio.tracks.map((t) => {
      const el = new Audio()
      el.preload = 'auto'
      // crossOrigin kvůli Web Audio: bez něj by MediaElementSource dostal „tainted"
      // (tiché) vzorky. Protokol `chm-audio://` k tomu posílá CORS hlavičku. MUSÍ
      // být nastaveno PŘED `src`, jinak se na požadavek neuplatní.
      el.crossOrigin = 'anonymous'
      el.volume = vol
      el.src = t.url
      return el
    })
    playerEls = els
    playerCurRel = track.rel
    playerCurUrls = audio.tracks.map((t) => t.url)
    // Zapoj stopy do normalizačního grafu (source → normGain → výstup). Když Web
    // Audio selže, stopy hrají přímo (normalizace prostě neběží).
    if (ensureAudioGraph() && playerNormGain) {
      playerSources = []
      for (const el of els) {
        try {
          const src = playerCtx!.createMediaElementSource(el)
          src.connect(playerNormGain)
          playerSources.push(src)
        } catch {
          /* stopa pak hraje přímo, bez normalizace */
        }
      }
      void playerCtx!.resume()
    }
    // Srovnat všechny stopy na začátek, ať mix nastartuje v synku.
    await Promise.all(els.map((el) => seekReady(el, 0)))
    if (myReq !== playerSeq) {
      stopPlayerAudio()
      return
    }
    playerMaster = els[0]
    // Konec skladby → další podle repeat režimu.
    playerMaster.addEventListener(
      'ended',
      () => {
        if (myReq !== playerSeq) return
        const pl = get().player
        if (pl.repeat === 'one') void loadPlayerTrack(pl.pos)
        else if (pl.pos + 1 < pl.order.length) void loadPlayerTrack(pl.pos + 1)
        else if (pl.repeat === 'all') void loadPlayerTrack(0)
        else {
          stopPlayerAudio()
          set({ player: { ...get().player, state: 'paused', time: get().player.duration } })
        }
      },
      { once: true }
    )

    // Normalizace: pokud je zapnutá a hlasitost už máme v cache, nastav gain HNED
    // (bez slyšitelného skoku na startu). Miss → hraj neutrálně a doměř na pozadí.
    let cachedLoud: { lufs: number; peak: number } | null = null
    if (get().player.normalize) {
      try {
        cachedLoud = await window.api.loudnessGet(track.rel)
      } catch {
        cachedLoud = null
      }
      if (myReq !== playerSeq) {
        stopPlayerAudio()
        return
      }
    }
    setNormGain(cachedLoud ? appliedMult(cachedLoud.lufs, cachedLoud.peak) : 1, false)

    await Promise.all(els.map((el) => el.play().catch(() => undefined)))
    if (myReq !== playerSeq) {
      stopPlayerAudio()
      return
    }
    // Neznámá hlasitost → změř mix na pozadí (nezdržuje přehrávání) a jakmile je
    // hotovo, plynule dolaď gain a ulož do cache pro příště.
    if (get().player.normalize && !cachedLoud) {
      void analyzeAndApply(track.rel, playerCurUrls, myReq)
    }
    set({
      player: { ...get().player, state: 'playing', duration: playerMaster.duration || 0 }
    })
    if (playerTick !== null) clearInterval(playerTick)
    playerTick = window.setInterval(() => {
      if (!playerMaster || myReq !== playerSeq) return
      set({
        player: {
          ...get().player,
          time: playerMaster.currentTime,
          duration: playerMaster.duration || get().player.duration
        }
      })
    }, 250)

    // Předpočítej hlasitost DALŠÍ skladby, ať je přepnutí na ni okamžité (bez
    // měřicího zpoždění). Best-effort, na pozadí.
    void prefetchNext(clamped, myReq)
  }

  // Společný start fronty (ze složky i ze setlistu).
  const startPlayerQueue = (tracks: PlayerTrack[], label: string): void => {
    if (tracks.length === 0) return
    set({
      player: {
        ...INITIAL_PLAYER,
        active: true,
        label,
        queue: tracks,
        order: tracks.map((_, i) => i),
        state: 'loading',
        volume: get().player.volume, // zachovej nastavenou hlasitost
        normalize: get().player.normalize // i volbu normalizace
      }
    })
    void loadPlayerTrack(0)
  }

  return {
  query: '',
  database: 'rhythmverse',
  system: 'ch',
  page: 1,
  records: 25,
  results: [],
  totalFiltered: 0,
  resultCount: 0,
  // Start rovnou ve `loading` stavu → první snímek je skeleton, ne záblesk
  // prázdného „Search for a song…" (mount effect stejně hned spustí browse
  // katalogu, který `loading` po dorazení dat vypne).
  loading: true,
  error: null,
  selectedIndex: -1,
  jobs: {},
  enqueuedKeys: {},
  config: null,
  showSettings: false,
  showLibrary: false,
  fixTarget: null,
  fixJobs: {},
  bulkFix: null,
  bulkRun: null,
  fixNotice: null,
  fixLoose: false,
  fixDoneRel: null,
  libraryReveal: null,
  showWhatsNew: false,
  whatsNewSince: null,
  showPlaylistImport: false,
  showAbout: false,
  instrumentFilters: [],
  diffMin: 0,
  diffMax: 6,
  charterFilter: '',
  albumFilter: '',
  artistFilter: '',
  dateFilter: { preset: 'any', from: '', to: '' },
  reductions: 'any',
  levelFilter: [],
  directOnly: false,
  ownedKeys: new Set<string>(),
  hideOwned: false,
  // Default = 'newest': první stránka se přirozeně mění, jak přibývají charty.
  // Tlačítko pořád ukazuje „Sort by" (viz `sortTouched`), takže se uživatel
  // nespletě, že by šlo o aktivní volbu z jeho strany.
  sort: 'newest',
  sortDir: SORT_DEFAULT_DIR.newest,
  sortTouched: false,
  surprise: false,
  marketplacePrompt: null,
  pendingSong: null,
  folders: [],
  folderCounts: {},
  foldersLoading: false,
  lastSubfolder: '',
  selectedKeys: [],
  selectedSongs: {},
  rbChoice: {},
  setRbChoice: (keys, value) =>
    set((s) => {
      const next = { ...s.rbChoice }
      // Stejné jako nastavení → záznam netřeba (píseň pak sleduje nastavení).
      for (const k of keys) {
        if (value === (s.config?.rbFormat ?? 'convert')) delete next[k]
        else next[k] = value
      }
      return { rbChoice: next }
    }),
  pendingBatch: null,
  pendingLocalBatch: null,
  openRowMenu: null,
  pendingLocal: null,
  deep: false,
  deepSongs: [],
  deepScannedPages: 0,
  deepTotalPages: 1,
  deepLoading: false,
  deepCapHit: false,
  filters: {},
  filterOptions: null,
  catalogStatus: null,
  // Úvodní obrazovka = rovnou procházení katalogu, ale panel filtrů ZAVŘENÝ
  // (browse jede i tak — prázdný dotaz = katalog). Otevře se až na klik „Filters".
  showFilters: false,
  previewKey: null,
  previewState: 'idle',
  previewLabel: null,
  player: INITIAL_PLAYER,

  stopPreview: () => {
    stopPreviewAudio()
    set({ previewKey: null, previewState: 'idle', previewLabel: null })
  },

  playFolder: async (rel, label) => {
    let tracks: PlayerTrack[] = []
    try {
      tracks = await window.api.playerListFolder(rel)
    } catch {
      /* prázdno → nic nehraj */
    }
    startPlayerQueue(tracks, label)
  },
  playFolders: async (rels, label) => {
    const tracks: PlayerTrack[] = []
    for (const rel of rels) {
      try {
        tracks.push(...(await window.api.playerListFolder(rel)))
      } catch {
        /* nečitelná složka → přeskoč */
      }
    }
    startPlayerQueue(tracks, label)
  },
  playPlaylist: async (name, label) => {
    let tracks: PlayerTrack[] = []
    try {
      tracks = await window.api.playerListPlaylist(name)
    } catch {
      /* prázdno → nic nehraj */
    }
    startPlayerQueue(tracks, label)
  },
  playerPlayPos: async (pos) => {
    if (get().player.active) await loadPlayerTrack(pos)
  },
  playerToggle: () => {
    const p = get().player
    if (!p.active || !playerMaster) return
    if (p.state === 'playing') {
      for (const el of playerEls) el.pause()
      set({ player: { ...p, state: 'paused' } })
    } else {
      get().stopPreview() // resume přehrávače → utni případnou ukázku
      for (const el of playerEls) void el.play().catch(() => undefined)
      set({ player: { ...p, state: 'playing' } })
    }
  },
  playerPause: () => {
    const p = get().player
    if (!p.active || p.state !== 'playing') return
    for (const el of playerEls) el.pause()
    set({ player: { ...p, state: 'paused' } })
  },
  playerNext: () => {
    const p = get().player
    if (p.active) void loadPlayerTrack(p.pos + 1)
  },
  playerPrev: () => {
    const p = get().player
    if (!p.active) return
    // Do 3 s od začátku = předchozí; jinak restart aktuální (jako v přehrávačích).
    if (playerMaster && playerMaster.currentTime > 3) void loadPlayerTrack(p.pos)
    else void loadPlayerTrack(p.pos - 1)
  },
  playerSeek: (frac) => {
    const p = get().player
    if (!p.active || !playerMaster) return
    const dur = playerMaster.duration || p.duration
    if (!dur || !Number.isFinite(dur)) return
    const t = Math.max(0, Math.min(dur, frac * dur))
    for (const el of playerEls) {
      try {
        el.currentTime = t
      } catch {
        /* některé stavy seek nedovolí */
      }
    }
    set({ player: { ...p, time: t } })
  },
  playerToggleShuffle: () => {
    const p = get().player
    if (!p.active) return
    if (!p.shuffle) {
      // Zamíchat, ale aktuální píseň nechat hrát dál (posadit ji na začátek).
      const cur = p.order[p.pos]
      const rest = p.order.filter((_, i) => i !== p.pos)
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[rest[i], rest[j]] = [rest[j], rest[i]]
      }
      set({ player: { ...p, shuffle: true, order: [cur, ...rest], pos: 0 } })
    } else {
      // Zpět do přirozeného pořadí (= řazení podle #), `pos` navázat na právě
      // hrající píseň.
      const curTrack = p.order[p.pos]
      set({
        player: {
          ...p,
          shuffle: false,
          order: p.queue.map((_, i) => i),
          pos: curTrack,
          sortBy: 'index',
          sortDir: 'asc'
        }
      })
    }
  },
  playerSortQueue: (col) => {
    const p = get().player
    if (!p.active || p.queue.length === 0) return
    // Stejný sloupec podruhé → obrať směr; jiný sloupec → začni vzestupně.
    const dir = p.sortBy === col && !p.shuffle ? (p.sortDir === 'asc' ? 'desc' : 'asc') : 'asc'
    const idx = p.queue.map((_, i) => i)
    let ordered: number[]
    if (col === 'index') {
      ordered = idx // původní pořadí ze složky
    } else {
      const primary = col // 'title' | 'artist'
      ordered = [...idx].sort((a, b) => {
        const A = p.queue[a]
        const B = p.queue[b]
        const c = (A[primary] || '').localeCompare(B[primary] || '', undefined, {
          sensitivity: 'base'
        })
        if (c !== 0) return c
        // Shodná hodnota → dořaď podle druhého sloupce (artist↔title).
        const sec = col === 'artist' ? 'title' : 'artist'
        return (A[sec] || '').localeCompare(B[sec] || '', undefined, { sensitivity: 'base' })
      })
    }
    if (dir === 'desc') ordered.reverse()
    // Zachovej PRÁVĚ hrající skladbu — najdi její novou pozici v přeřazené frontě.
    const curQi = p.order[p.pos]
    const newPos = Math.max(0, ordered.indexOf(curQi))
    set({ player: { ...p, order: ordered, pos: newPos, sortBy: col, sortDir: dir, shuffle: false } })
  },
  playerCycleRepeat: () => {
    const p = get().player
    if (!p.active) return
    const nx = p.repeat === 'off' ? 'all' : p.repeat === 'all' ? 'one' : 'off'
    set({ player: { ...p, repeat: nx } })
  },
  playerSetVolume: (v) => {
    const vol = Math.max(0, Math.min(1, v))
    for (const el of playerEls) el.volume = vol
    set({ player: { ...get().player, volume: vol } })
  },
  playerToggleNormalize: () => {
    const p = get().player
    const on = !p.normalize
    set({ player: { ...p, normalize: on } })
    void window.api.setConfig({ normalizeLoudness: on }) // zapamatuj po restartu
    if (!p.active) return
    // Přepočti gain pro právě hrající skladbu: vypnutí → zpět na 1, zapnutí →
    // z cache/doměření (obojí plynule, ať to nelupne).
    if (!on) setNormGain(1, true)
    else void applyNormForCurrent(playerSeq)
  },
  releaseFiles: (rels) => {
    const under = (r: string | undefined): boolean =>
      !!r && rels.some((x) => r === x || r.startsWith(`${x}/`))
    const p = get().player
    const cur = p.active ? p.queue[p.order[p.pos] ?? p.pos] : undefined
    if (cur && under(cur.rel)) get().playerClose()
    // Náhledy z knihovny mají klíč „lib:<rel>", „libd:<rel>", „dpv:<rel>"…
    const key = get().previewKey
    if (key && under(key.slice(key.indexOf(':') + 1))) get().stopPreview()
  },
  playerClose: () => {
    playerSeq++
    stopPlayerAudio()
    playerCurRel = null
    playerCurUrls = []
    set({ player: INITIAL_PLAYER })
  },

  toggleLocalPreview: async (key, rel) => {
    const { previewKey, previewState } = get()

    // Klik na tutéž (hrající/načítající) ukázku = zastavit.
    if (previewKey === key && (previewState === 'playing' || previewState === 'loading')) {
      get().stopPreview()
      return
    }

    stopPreviewAudio()
    get().playerPause() // ukázka a přehrávač nesmí hrát naráz
    set({ previewKey: key, previewState: 'loading', previewLabel: null })

    try {
      const played = await playLocalTracks(key, rel)
      if (!played && get().previewKey === key) set({ previewState: 'unavailable' })
    } catch {
      if (get().previewKey === key) set({ previewState: 'error' })
    }
  },

  togglePreview: async (song) => {
    const key = song.key
    const { previewKey, previewState } = get()

    // Klik na tutéž (hrající/načítající) ukázku = zastavit.
    if (previewKey === key && (previewState === 'playing' || previewState === 'loading')) {
      get().stopPreview()
      return
    }

    // Zastav cokoli, co zrovna hraje, a přepni cíl.
    stopPreviewAudio()
    get().playerPause() // ukázka a přehrávač nesmí hrát naráz
    set({ previewKey: key, previewState: 'loading', previewLabel: null })

    // Máme píseň v knihovně? Pak hraj rovnou z disku. Je to SKUTEČNÝ zvuk
    // chartu, ne spárovaná ukázka, a funguje i tam, kde iTunes ani Deezer nic
    // nenajdou (fanouškovské kousky, herní hudba, remixy). Pozor: knihovna se
    // páruje na interpret+název, takže u jiné verze téže písně zazní ta tvoje.
    if (get().ownedKeys.has(songKey(song.artist, song.title))) {
      try {
        const rels = await window.api.ownedFolders(song.artist, song.title)
        if (get().previewKey !== key) return
        if (rels.length > 0) {
          set({ previewLabel: 'your copy' })
          if (await playLocalTracks(key, rels[0])) return
          // Ve složce nebylo audio → spadni na online ukázku.
          set({ previewLabel: null })
        }
      } catch {
        /* nevadí — zkusíme online ukázku */
      }
      if (get().previewKey !== key) return
    }

    const ensureAudio = (): HTMLAudioElement => {
      if (!previewAudio) {
        previewAudio = new Audio()
        previewAudio.volume = get().config?.previewVolume ?? PREVIEW_VOLUME
        previewAudio.addEventListener('ended', () => {
          // Doběhla-li stále aktivní ukázka, vrať tlačítko do „play".
          if (get().previewState === 'playing') set({ previewState: 'idle' })
        })
        previewAudio.addEventListener('error', () => {
          if (get().previewState === 'playing' || get().previewState === 'loading')
            set({ previewState: 'error' })
        })
      }
      return previewAudio
    }

    const play = (blobUrl: string, label: string | null): void => {
      if (get().previewKey !== key) return // uživatel mezitím přepnul
      const a = ensureAudio()
      a.src = blobUrl
      progressEl = a // kroužek čte postup odsud
      set({ previewState: 'playing', previewLabel: label })
      // Slepená ukázka nemá konec ani spolehlivou délku — utneme ji sami po
      // 30 s, ať se chová stejně jako klip z iTunes, a postup měříme hodinami.
      if (previewSpliced.has(key)) {
        clockWindow = { startedAt: Date.now(), len: LOCAL_PREVIEW_SEC }
        localTimer = window.setTimeout(() => {
          if (get().previewKey === key) get().stopPreview()
        }, LOCAL_PREVIEW_SEC * 1000)
      }
      void a.play().catch(() => {
        if (get().previewKey === key) set({ previewState: 'error' })
      })
    }

    // Už staženo? Přehraj z cache.
    const cached = previewBlobCache.get(key)
    if (cached) {
      // Obnov LRU pořadí (přehrané = nejnovější), ať ho eviction neodstřihne.
      previewBlobCache.delete(key)
      previewBlobCache.set(key, cached)
      play(cached, previewLabelCache.get(key) ?? null)
      return
    }

    // Chart z Encore? Ten hostuje `.sng` přímo a server umí Range požadavky,
    // takže jde vytáhnout kousek SKUTEČNÉHO zvuku (~0,5 MB z desítek MB) místo
    // spárované nahrávky. Zní pak přesně to, co se stáhne — včetně coverů
    // a fanouškovských verzí, které hudební služby vůbec nemají.
    if (song.downloadUrl && /\.sng($|\?)/i.test(song.downloadUrl)) {
      try {
        const real = await window.api.sngPreview(song.downloadUrl)
        if (get().previewKey !== key) return
        if (real) {
          const url = URL.createObjectURL(new Blob([real.data], { type: real.mime }))
          // Označ jako slepenou, ať `play()` nasadí vlastní 30s okno — platí
          // to i při pozdějším přehrání z cache.
          previewSpliced.add(key)
          cachePreviewBlob(key, url, 'chart audio', get().previewKey)
          play(url, 'chart audio')
          return
        }
      } catch {
        /* nevadí — spadneme na spárovanou ukázku */
      }
      if (get().previewKey !== key) return
    }

    try {
      const res = await window.api.preview(song.artist, song.title)
      if (get().previewKey !== key) return // přepnuto během stahování
      if (!res.ok || !res.data) {
        set({ previewState: 'unavailable' })
        return
      }
      const blob = new Blob([res.data], { type: res.mime || 'audio/mpeg' })
      const url = URL.createObjectURL(blob)
      const label =
        res.matchedArtist && res.matchedTitle
          ? `${res.matchedArtist} - ${res.matchedTitle}`
          : null
      cachePreviewBlob(key, url, label, get().previewKey)
      play(url, label)
    } catch {
      if (get().previewKey === key) set({ previewState: 'error' })
    }
  },

  setQuery: (q) => {
    // Filtr z kliknutí na interpreta (dotaz = jméno) zruší ruční přepsání dotazu.
    // Interpret zadaný v panelu Filters zůstává i při psaní do hledání.
    const { artistFilter: af, query: prevQ } = get()
    const fromClick = !!af && prevQ.trim() === af.trim()
    set(fromClick && q.trim() !== af.trim() ? { query: q, artistFilter: '', albumFilter: '' } : { query: q })
    // Vyprázdnění dotazu ukončí deep režim — jinak by nad prázdným polem
    // zůstaly viset zfiltrované výsledky z předchozího dotazu (a další změna
    // filtru by pak deep-skenovala prázdný dotaz s prázdným výsledkem).
    if (!q.trim() && get().deep) {
      set({ deep: false, deepSongs: [], deepLoading: false, deepCapHit: false })
    }
  },
  searchArtist: (artist) => {
    const name = artist.trim()
    if (!name) return
    // Do pole hledání jméno interpreta + přesný filtr: z katalogu přijdou jen
    // jeho charty (ne písně, které ho mají jen v názvu nebo albu). Filtr drží
    // jméno přesně, jak je v databázi (katalog porovnává celý sloupec).
    set({ query: name, artistFilter: artist, albumFilter: '', selectedIndex: -1, selectedKeys: [] })
    void get().doSearch(1)
  },
  searchAlbum: (artist, album) => {
    const name = artist.trim()
    if (!name || !album.trim()) return
    // Album vždy spolu s interpretem: „Greatest Hits" má stovky kapel.
    set({ query: name, artistFilter: artist, albumFilter: album, selectedIndex: -1, selectedKeys: [] })
    void get().doSearch(1)
  },
  searchCharter: (charter) => {
    const name = stripTags(charter).trim()
    if (!name) return
    // Prázdné hledání + filtr Charter = procházení celého katalogu jen s jeho
    // charty. Ostatní textové filtry pryč, ať výsledek odpovídá jen jemu.
    set({ query: '', charterFilter: name, artistFilter: '', albumFilter: '', selectedIndex: -1, selectedKeys: [] })
    void get().doSearch(1)
  },
  setDatabase: (d) => {
    // Chorus Encore neumí žánr/rok/délku → při přepnutí na něj je vyčistíme, ať
    // odznáček „Filters" nelže a nezůstanou viset nefunkční filtry. Řazení podle
    // stažení taky Encore neumí → padni zpět na default, ať UI nelže.
    //
    // Vyčistíme i `results`/`deep`/`deepSongs`/totals: bez toho staré výsledky
    // z předchozí databáze visí pod novým labelem, než doběhne nový fetch. Prázdný
    // stav = UI hned ukáže skeleton (doSearch nastaví `loading: true`).
    const revert = get().sort === 'downloads' && d === 'enchor'
    const patch: Partial<AppState> = {
      database: d,
      results: [],
      deep: false,
      deepSongs: [],
      totalFiltered: 0,
      resultCount: 0
    }
    if (d === 'enchor') {
      patch.filters = {}
      if (revert) {
        patch.sort = 'newest'
        patch.sortDir = SORT_DEFAULT_DIR.newest
        patch.sortTouched = false
      }
    }
    set(patch as Partial<AppState>)
    void get().saveConfig({ database: d, ...(revert ? { searchSort: null } : {}) }).catch((e) => {
      set({ error: `Could not save the database preference: ${userMsg(e)}` })
    })
  },
  setSystem: (s) => {
    // Číselník filtrů (žánry/roky/délky) je pro každý systém jiný → vynutit
    // znovunačtení, ať v dropdownech nezůstanou hodnoty z předchozího systému.
    set({ system: s, filterOptions: null })
    void get().loadFilterOptions()
    void window.api.setConfig({ system: s }) // zapamatuj (obnoví se po restartu)
  },
  toggleInstrumentFilter: (id) => {
    set((s) => ({
      instrumentFilters: s.instrumentFilters.includes(id)
        ? s.instrumentFilters.filter((x) => x !== id)
        : [...s.instrumentFilters, id],
      selectedIndex: -1,
      page: s.deep ? 1 : s.page
    }))
    syncDeepMode()
  },
  setDiffRange: (min, max) => {
    set((s) => ({
      diffMin: Math.max(0, Math.min(6, Math.min(min, max))),
      diffMax: Math.max(0, Math.min(6, Math.max(min, max))),
      selectedIndex: -1,
      page: s.deep ? 1 : s.page
    }))
    syncDeepMode()
  },
  watchCatalog: () => {
    const initial = window.api
      .catalogStatus()
      .then((s) => set({ catalogStatus: s }))
      .catch(() => {
        /* main bez katalogu (např. selhal init) → zůstane null a jede se API */
      })
    window.api.onCatalogStatus((s) => {
      const prev = get().catalogStatus
      set({ catalogStatus: s })
      // Katalog se právě stal použitelným (init/build dokončen) → znovu pošli
      // owned klíče. Pojistka proti závodu: loadOwnedKeys při startu mohl
      // catalogSetOwned zavolat dřív, než byla DB inicializovaná (no-op).
      if (s.usable && !(prev?.usable ?? false)) {
        void window.api.catalogSetOwned([...get().ownedKeys]).catch(() => {})
      }
      // Doběhl sync (změna lastSync) → katalogem zobrazené výsledky můžou být
      // zastaralé (typicky „nejnovější" z přibaleného seedu hned po instalaci).
      // Tiše přenačti AKTUÁLNÍ stránku — ale jen když do ničeho nešaháme:
      // nic vybraného, nehraje ukázka, neběží jiné hledání, žádné losování.
      const st = get()
      if (
        prev !== null &&
        s.lastSync !== prev.lastSync &&
        catalogEligible() &&
        !st.loading &&
        !st.surprise &&
        st.selectedKeys.length === 0 &&
        st.previewKey === null
      ) {
        void st.doSearch(st.page)
      }
    })
    return initial
  },
  // S katalogem je charter/album skutečný filtr přes celou DB → přehledat
  // (debounce, ať se nehledá na každý stisk). Bez katalogu zůstává původní
  // chování: jen klientské zúžení načtené stránky v App.tsx.
  setCharterFilter: (v) => {
    set({ charterFilter: v, selectedIndex: -1 })
    if (catalogUsableForDb()) runRefineSearch(get, v)
  },
  setArtistFilter: (v) => {
    set({ artistFilter: v, selectedIndex: -1 })
    if (catalogUsableForDb()) runRefineSearch(get, v)
  },
  setAlbumFilter: (v) => {
    set({ albumFilter: v, selectedIndex: -1 })
    if (catalogUsableForDb()) runRefineSearch(get, v)
  },
  setDateFilter: (f) => {
    set({ dateFilter: f, selectedIndex: -1, page: 1 })
    void get().doSearch(1)
  },
  setReductions: (v) => {
    // „Expert only" a výběr úrovní se vylučují (jen Expert ⇒ žádné nižší).
    set({ reductions: v, levelFilter: v === 'expert' ? [] : get().levelFilter, selectedIndex: -1 })
    void get().doSearch(1)
  },
  setLevelFilter: (v) => {
    set({ levelFilter: v, reductions: v.length ? 'any' : get().reductions, selectedIndex: -1 })
    void get().doSearch(1)
  },
  setDirectOnly: (v) => {
    set({ directOnly: v, selectedIndex: -1 })
    void get().doSearch(1)
    void window.api.setConfig({ directOnly: v }) // zapamatuj (obnoví se po restartu)
  },
  setHideOwned: (v) => {
    set({ hideOwned: v, selectedIndex: -1 })
    // S katalogem filtruje přes celou DB → přehledej. Bez katalogu doSearch
    // stejně skončí na živém API a App.tsx to dorovná client refinem.
    void get().doSearch(1)
    void window.api.setConfig({ hideOwned: v }) // zapamatuj (obnoví se po restartu)
  },
  loadOwnedKeys: async () => {
    try {
      const keys = await window.api.ownedSongKeys()
      set({ ownedKeys: new Set(keys) })
      // Předej sadu i katalogu, ať „Hide owned" filtruje přes CELÝ katalog
      // (ne jen načtenou stránku). Selhání není fatální — spadne na client refine.
      void window.api.catalogSetOwned(keys).catch(() => {})
      // Když je „Hide owned" aktivní (i po restartu), sada vlastněných se mění
      // AŽ tady → přehledej, ať katalogový SQL filtr reálně skryje vlastněné
      // (při startu doSearch proběhl dřív, než byla sada k dispozici).
      if (get().hideOwned && (get().results.length > 0 || get().deep)) {
        void get().doSearch(get().page)
      }
    } catch {
      /* nevadí — nápověda „In library" prostě nebude */
    }
  },
  // Řazení jde serverově (aby A-Z sedělo napříč VŠEMI stránkami, ne jen v rámci
  // jedné) → změna sortu přenačte od stránky 1. V deep režimu se tím přeskenuje
  // se správným server sortem, v „Both" navíc klient srovná sloučenou stránku.
  setSort: (s) => {
    // `sortTouched: true` = uživatel aktivně sáhnul do menu → tlačítko od teď
    // ukazuje konkrétní volbu, ne „Sort by". Změna klíče resetuje směr na jeho
    // výchozí (Title→A-Z, Downloads→nejvíc první…); šipkou ho pak lze přepnout.
    set({ sort: s, sortDir: SORT_DEFAULT_DIR[s], sortTouched: true, selectedIndex: -1, page: 1 })
    void get().doSearch(1)
    void get().saveConfig({ searchSort: { key: s, dir: SORT_DEFAULT_DIR[s] } }).catch((e) => {
      set({ error: `Could not save the sort preference: ${userMsg(e)}` })
    })
  },
  setSortDir: (d) => {
    set({ sortDir: d, sortTouched: true, selectedIndex: -1, page: 1 })
    void get().doSearch(1)
    void get().saveConfig({ searchSort: { key: get().sort, dir: d } }).catch((e) => {
      set({ error: `Could not save the sort preference: ${userMsg(e)}` })
    })
  },
  surpriseMe: async () => {
    get().stopPreview()
    // Losování jde vždy na živé API (náhodná stránka) → offline fail hned.
    if (isOffline()) {
      set({ loading: false, surprise: false, error: OFFLINE_MSG })
      return
    }
    const { query, system, database, records, sort, sortDir } = get()
    // Serverové filtry (vč. nástroje) → losování respektuje zaškrtnuté nástroje.
    const filters = buildServerFilters()
    const myReq = ++searchSeq
    // results:[] → losování má vždy čistý stav; jediný pick, který surprise
    // vloží, je ten výsledný. Zabrání to „zaseknuté" staré písničce, kdyby bylo
    // losování přebito (rychlé přepnutí) nebo se zdrželo.
    set({ loading: true, error: null, surprise: true, selectedKeys: [], results: [] })
    try {
      // Kolik je výsledků v aktuálním výběru? Použij známý total (z browse), jinak
      // se zeptej. RhythmVerse `list` stránkuje max ~249 stránek bez ohledu na
      // `records`, takže hlubší písničky jdou dosáhnout jen přes VĚTŠÍ `records`.
      let total = get().totalFiltered
      if (!total || total < 1) {
        const probe = await window.api.search(query.trim(), 1, 1, system, database, filters, sort, sortDir)
        if (myReq !== searchSeq) return
        total = probe.totalFiltered || probe.songs.length
      }
      if (!total || total < 1) {
        set({ loading: false, surprise: false, results: [], totalFiltered: 0 })
        return
      }
      // Každé API stránkuje jinak (ověřeno živě), takže velikost stránky i rozsah
      // losování volíme podle databáze:
      //  - RhythmVerse: `records` klidně velké, ale stránkuje jen do ~249. stránky
      //    → velké `pick`, aby se celý katalog vešel do ≤245 stránek.
      //  - Chorus Encore: `per_page` MAX 250, ale stránkuje do hloubky bez stropu
      //    → menší `pick` a náhodná stránka přes celý rozsah.
      //  - Both: sdílené per_page ≤250 (kvůli Encore) a stránka ≤245 (kvůli RV cap).
      let pick: number
      let maxPage: number
      if (database === 'enchor') {
        pick = Math.min(ENCORE_PER_PAGE_MAX, Math.max(records, 100))
        maxPage = Math.max(1, Math.ceil(total / pick))
      } else if (database === 'both') {
        pick = Math.min(ENCORE_PER_PAGE_MAX, Math.max(records, Math.ceil(total / RV_SURPRISE_MAX_PAGE)))
        maxPage = Math.max(1, Math.min(RV_SURPRISE_MAX_PAGE, Math.ceil(total / pick)))
      } else {
        pick = Math.min(RV_SURPRISE_PICK, Math.max(records, Math.ceil(total / RV_SURPRISE_MAX_PAGE)))
        maxPage = Math.max(1, Math.min(RV_SURPRISE_MAX_PAGE, Math.ceil(total / pick)))
      }
      const randPage = 1 + Math.floor(Math.random() * maxPage)
      const res = await window.api.search(query.trim(), randPage, pick, system, database, filters, sort, sortDir)
      if (myReq !== searchSeq) return
      const pool = res.songs
      if (!pool.length) {
        set({ loading: false, surprise: false })
        return
      }
      // Vylosuj N unikátních písní. Dřív to bylo jen 1 → uživatel musel klikat
      // znovu a znovu. Když má pool méně než N (drobný katalog / úzký filtr),
      // vezmi vše, co je — nedopisuj to opakovanými picky.
      const WANT = 5
      // Co už v knihovně je, nenabízet — losování má sloužit k objevování, ne
      // ukazovat, co si uživatel dávno stáhl. Kdyby po odfiltrování nezbylo nic
      // (úzký filtr nebo malý katalog, kde má všechno), radši nabídni původní
      // výběr než prázdnou obrazovku.
      const { ownedKeys } = get()
      const fresh = pool.filter((s) => !ownedKeys.has(songKey(s.artist, s.title)))
      const candidates = fresh.length > 0 ? fresh : pool
      const shuffled = [...candidates].sort(() => Math.random() - 0.5)
      const picks = shuffled.slice(0, Math.min(WANT, shuffled.length))
      set({
        results: picks,
        totalFiltered: res.totalFiltered || total,
        // U „Both" = kombinovaný počet (součet), ať „from N charts" sedí s labelem.
        resultCount: res.resultCount ?? res.totalFiltered ?? total,
        page: 1,
        deep: false,
        deepSongs: [],
        deepLoading: false,
        deepCapHit: false,
        surprise: true,
        loading: false,
        selectedIndex: 0
      })
    } catch (e) {
      if (myReq !== searchSeq) return
      set({ loading: false, surprise: false, error: userMsg(e) })
    }
  },
  /** Kanonický „clear all" — vyčistí VŠECHNY filtry (nástroj, obtížnost,
   *  žánr/rok/délka, charter, album, skrýt vlastněné) a přenačte. Volá ho jak
   *  chip v liště, tak tlačítko v panelu, ať mají stejný výsledek. */
  clearFilters: () => {
    set({
      instrumentFilters: [],
      diffMin: 0,
      diffMax: 6,
      charterFilter: '',
      albumFilter: '',
      artistFilter: '',
      dateFilter: { preset: 'any', from: '', to: '' },
      reductions: 'any',
      levelFilter: [],
      directOnly: false,
      hideOwned: false,
      filters: {},
      selectedIndex: -1
    })
    void get().doSearch(1)
    // Vypnuté přepínače taky zapamatuj (jinak by se po restartu vrátily zapnuté).
    void window.api.setConfig({ directOnly: false, hideOwned: false })
  },
  setFilter: (key, values) => {
    set((s) => ({ filters: { ...s.filters, [key]: values }, page: 1, selectedIndex: -1 }))
    void get().doSearch(1)
  },
  loadFilterOptions: async () => {
    if (get().filterOptions) return
    try {
      const opts = await window.api.getFilterOptions(get().system)
      set({ filterOptions: opts })
    } catch {
      /* číselník nedostupný → panel prostě nebude mít předvyplněné volby */
    }
  },
  setShowFilters: (v) => {
    set({ showFilters: v })
    if (v) void get().loadFilterOptions()
    // Jen ukázat/schovat ovládání filtrů — výsledky necháváme být (procházení
    // běží dál, prázdný dotaz = katalog). Žádné vysypání do prázdna.
  },
  setSelectedIndex: (i) => set({ selectedIndex: i }),
  setShowSettings: (v) => set({ showSettings: v }),
  // Zavření manageru vyčistí cíl „reveal" (příště se otevře normálně na kořeni).
  // Zároveň obnoví „owned" index — uživatel mohl ve správci smazat/přesunout
  // písničky, jinak by řádky ve výsledcích držely zastaralý „In library".
  setShowLibrary: (v) => {
    // Přepnutí Knihovna / Hledání vždy zavře i Nastavení (leží nad oběma).
    set(v ? { showLibrary: true, showSettings: false } : { showLibrary: false, libraryReveal: null, showSettings: false })
    if (!v) void get().loadOwnedKeys()
  },
  openLibraryAt: (rels) => set({ libraryReveal: rels, showLibrary: true }),
  startFix: (rel, name, artist, title) => {
    set({ fixTarget: { rel, name, artist, title }, fixNotice: null })
    get().setShowLibrary(false)
    void fixSearch(artist, title)
  },
  cancelFix: () => set({ fixTarget: null }),
  openBulkFix: (items) => set({ bulkFix: items }),
  closeBulkFix: () => set({ bulkFix: null }),
  dismissBulkRun: () => set({ bulkRun: null }),
  startBulkFix: async (pairs) => {
    if (!pairs.length) return
    set({ bulkFix: null, bulkRun: { total: pairs.length, ok: 0, failed: 0 } })
    for (const p of pairs) {
      // Náhrada jde do STEJNÉ složky jako rozbitá píseň (po dokončení ji nahradí).
      const parent = p.rel.split('/').slice(0, -1).join('/')
      try {
        const jobId = await window.api.enqueueDownload(p.song, parent || undefined, { convert: true })
        set((s) => ({
          enqueuedKeys: { ...s.enqueuedKeys, [p.song.key]: jobId },
          fixJobs: { ...s.fixJobs, [jobId]: { rel: p.rel, name: p.name, bulk: true } }
        }))
      } catch {
        set((s) => (s.bulkRun ? { bulkRun: { ...s.bulkRun, failed: s.bulkRun.failed + 1 } } : {}))
      }
    }
  },
  dismissFixNotice: () => set({ fixNotice: null, fixDoneRel: null }),
  setShowWhatsNew: (v) => set({ showWhatsNew: v }),
  setShowPlaylistImport: (v) => set({ showPlaylistImport: v }),
  setShowAbout: (v) => set({ showAbout: v }),
  openWhatsNew: (since) => set({ showWhatsNew: true, whatsNewSince: since ?? null }),

  doSearch: async (page = 1) => {
    get().stopPreview() // nová sada výsledků → ať nehraje ukázka „naslepo"
    const { query, system, database, records } = get()
    const sig = searchSig(get())
    const browsing = browseActive()
    // Prázdný dotaz normálně nic nehledá. Výjimky: Chorus Encore umí „browse all"
    // (prázdný dotaz vrátí celou databázi) a aktivní advanced filtry (RhythmVerse
    // `list` = procházení celého katalogu, volitelně zúžené filtry).
    if (!browsing && !query.trim() && database !== 'enchor') {
      searchSeq++ // zneplatní i případné běžící hledání
      set({ results: [], totalFiltered: 0, error: null, loading: false, deep: false, deepSongs: [], surprise: false })
      return
    }
    // Lokální katalog přednostně — pokrývá vše, co server neumí (charter/album,
    // tier, Encore žánr…), jednou rychlou SQL stránkou místo deep scanu.
    if (catalogEligible()) {
      return catalogSearch(page)
    }
    // Odtud níž je potřeba síť (deep scan i běžné serverové stránkování). Bez
    // připojení fail hned, ať uživatel nekouká na skeleton až do timeoutu.
    if (isOffline()) {
      searchSeq++ // zneplatni i případné běžící hledání
      set({ loading: false, deepLoading: false, surprise: false, error: OFFLINE_MSG })
      return
    }
    // Jen to, co server neumí (tier / Encore multi-nástroj) → deep scan.
    // Jeden nástroj i víc nástrojů na RhythmVerse zvládne server (AND) → jde
    // normální serverové stránkování s plným pokrytím a bez záplavy requestů.
    // (Fallback pro dobu, než je katalog poprvé synchronizovaný.)
    // Textové hledání v Encore s filtrem nástroje: Encore filtr při hledání
    // rozbíjí (viz enchor.ts), takže se stáhnou stránky bez něj a nástroj se
    // filtruje lokálně, včetně správného počtu shod.
    const encoreTextInstrument =
      !!query.trim() && database !== 'rhythmverse' && get().instrumentFilters.length > 0
    if (needsDeepScan() || encoreTextInstrument) {
      return deepScan()
    }
    const myReq = ++searchSeq
    // surprise:false → normální hledání (i po „Surprise me") ukáže skeleton, ne kostku.
    // Odcházíme-li z losování, zahoď i ten pick z results, ať při rychlém přepnutí
    // během animace (race / zdržený dotaz) nezůstane stará písnička viset nahoře.
    set({ loading: true, error: null, surprise: false, ...(get().surprise ? { results: [] } : {}) })
    try {
      // Serverové filtry posíláme VŽDY (i u textového hledání), ať se instrument
      // filtruje serverově, ne až klientsky nad stránkou.
      const filters = buildServerFilters()
      const sort = get().sort
      const sortDir = get().sortDir
      const q = query.trim()
      let songs: SongResult[]
      let total: number
      let rcount: number

      // RhythmVerse stránkuje jen do 249. serverové strany → HLUBŠÍ stránky (RV
      // samotný i RV část „Both") tahneme přes velký chunk a lokálně krájíme
      // (viz rvPageItems). Mělké stránky jdou přímo, rychle. Encore stránkuje do
      // hloubky sám. Tím jde proklikat celý katalog v obou režimech.
      if (database === 'both' && page > RV_PAGE_CAP) {
        // RV část přes chunk + Encore do hloubky, sloučit + odduplikovat STEJNĚ jako
        // ipc 'both'. allSettled (jako shallow ipc): když spadne jen jedna DB, ukaž
        // tu druhou; když obě, propaguj chybu.
        const [rvR, enR] = await Promise.allSettled([
          rvPageItems(q, system, sort, sortDir, filters, page, records, myReq),
          window.api.search(q, page, records, system, 'enchor', filters, sort, sortDir)
        ])
        if (myReq !== searchSeq) return
        if (rvR.status === 'rejected' && enR.status === 'rejected') {
          throw asError(rvR.reason)
        }
        const rv = rvR.status === 'fulfilled' ? rvR.value : null
        const enSongs = enR.status === 'fulfilled' ? enR.value.songs : []
        const enTot = enR.status === 'fulfilled' ? enR.value.totalFiltered : 0
        // Stejné slučování jako mělké „Both" v ipc.ts (sdílený `mergeBoth`).
        songs = mergeBoth(rv ? rv.songs : [], enSongs, sort)
        total = Math.max(rv ? rv.total : 0, enTot)
        rcount = (rv ? rv.total : 0) + enTot
      } else if (database === 'rhythmverse' && page > RV_PAGE_CAP) {
        const rv = await rvPageItems(q, system, sort, sortDir, filters, page, records, myReq)
        if (rv === null) return
        songs = rv.songs
        total = rv.total
        rcount = total
      } else {
        const res = await window.api.search(q, page, records, system, database, filters, sort, sortDir)
        if (myReq !== searchSeq) return
        songs = res.songs
        total = res.totalFiltered
        rcount = res.resultCount ?? res.totalFiltered
      }

      // Poslední pojistka proti přebití — jednotná pro všechny větve (pokryje
      // i rhythmverse cestu, kde byly všechny chunky v cache = žádný await guard).
      if (myReq !== searchSeq) return
      set({
        results: songs,
        totalFiltered: total,
        resultCount: rcount,
        page,
        loading: false,
        selectedIndex: -1,
        ...keepSelection(sig), // jiné hledání → zruš výběr; jen jiná stránka → nech
        deep: false,
        deepSongs: [],
        deepLoading: false,
        deepCapHit: false,
        surprise: false
      })
    } catch (e) {
      if (myReq !== searchSeq) return
      set({ loading: false, error: userMsg(e) })
    }
  },

  goToPage: (p) => {
    const s = get()
    s.stopPreview() // změna stránky → zastav ukázku (řádek zmizí ze zobrazení)
    if (s.deep) set({ page: Math.max(1, p), selectedIndex: -1 })
    else void s.doSearch(p)
  },

  pickSearch: async (term) => {
    set({ query: term })
    await get().doSearch(1)
  },

  openDownload: async (song) => {
    // Režim „Fix it": stáhni rovnou vedle rozbité složky (bez dotazu na cíl)
    // a zapamatuj si, kterou složku má hotové stažení nahradit.
    const fix = get().fixTarget
    if (fix) {
      if (get().enqueuedKeys[song.key]) return
      const parent = fix.rel.split('/').slice(0, -1).join('/')
      try {
        const jobId = await window.api.enqueueDownload(song, parent || undefined, { convert: true })
        set((s) => ({
          fixTarget: null,
          enqueuedKeys: { ...s.enqueuedKeys, [song.key]: jobId },
          fixJobs: { ...s.fixJobs, [jobId]: fix }
        }))
      } catch (e) {
        set({ error: userMsg(e) })
      }
      return
    }
    // „Auto" = neptat se, cestu určí šablona z nastavení (main ji aplikuje při
    // instalaci). Podsložku NEposíláme — jinak by se ruční volba z minula sčítala
    // se šablonou a chart by skončil jinde, než ukazuje náhled v Nastavení.
    // Zařazujeme rovnou (ne přes confirmDownload) — žádný fake `pendingSong`
    // a hlavně se nepřepíše `lastSubfolder`, ať ruční režim po vypnutí auta
    // pořád nabízí poslední zvolenou složku.
    if (get().config?.autoTargetFolder) {
      if (get().enqueuedKeys[song.key]) return // guard proti dvojkliku
      await enqueueOne(song)
      return
    }
    set({ pendingSong: song, foldersLoading: true })
    await loadFolders()
  },

  confirmDownload: async (subfolder) => {
    const song = get().pendingSong
    if (!song) return
    // Pending nulujeme HNED — držení Enteru / dvojklik by jinak zařadily
    // tutéž píseň vícekrát (guard proti opakovanému confirmu během await).
    set({ pendingSong: null, lastSubfolder: subfolder })
    await enqueueOne(song, subfolder || undefined)
  },

  cancelDownload: () => set({ pendingSong: null }),

  // ---- Multi-select ----
  toggleSelected: (key) =>
    set((s) =>
      withSongs(s, s.selectedKeys.includes(key) ? s.selectedKeys.filter((k) => k !== key) : [...s.selectedKeys, key])
    ),
  setSelection: (keys) => set((s) => withSongs(s, keys)),
  clearSelection: () => set({ selectedKeys: [] }),

  openBatchDownload: async (songs) => {
    const { enqueuedKeys } = get()
    // Jen auto-stažitelné a ještě nezařazené (přeskoč oficiální DLC, MEGA/Mediafire…).
    const downloadable = songs.filter((s) => isAutoDownloadable(s) && !enqueuedKeys[s.key])
    if (downloadable.length === 0) return
    // „Auto" → přeskoč výběr cíle, zařaď rovnou (viz `openDownload`).
    if (get().config?.autoTargetFolder) {
      set({ selectedKeys: [] })
      await enqueueMany(downloadable)
      return
    }
    set({ pendingBatch: downloadable, foldersLoading: true })
    await loadFolders()
  },
  confirmBatchDownload: async (subfolder) => {
    const batch = get().pendingBatch
    if (!batch) return
    // Guard proti dvojímu confirmu (držení Enteru) — jinak by se celá dávka
    // zařadila dvakrát.
    set({ pendingBatch: null, selectedKeys: [], lastSubfolder: subfolder })
    await enqueueMany(batch, subfolder || undefined)
  },
  cancelBatchDownload: () => set({ pendingBatch: null }),

  // ---- Hromadný lokální drop ----
  openLocalBatch: async (paths) => {
    if (paths.length === 0) return
    set({ pendingLocalBatch: paths, foldersLoading: true })
    await loadFolders()
  },
  confirmLocalBatch: async (subfolder) => {
    const paths = get().pendingLocalBatch
    if (!paths) return
    set({ pendingLocalBatch: null, lastSubfolder: subfolder }) // guard proti dvojímu confirmu
    try {
      const ids = await window.api.enqueueLocalBatch(paths, subfolder || undefined)
      set((s) => {
        const enqueuedKeys = { ...s.enqueuedKeys }
        ids.forEach((id, i) => {
          enqueuedKeys[`localbatch:${id}:${i}`] = id
        })
        return { enqueuedKeys }
      })
    } catch (e) {
      set({ error: userMsg(e) })
    }
  },
  cancelLocalBatch: () => set({ pendingLocalBatch: null }),

  openMarketplace: (song) => set({ marketplacePrompt: song }),
  closeMarketplace: () => set({ marketplacePrompt: null }),
  setOpenRowMenu: (key) => set({ openRowMenu: key }),

  openLocalDrop: async (path, fileName) => {
    // 1) Rychlá heuristika z názvu souboru (instantní prefill).
    let { artist, title } = parseFileName(fileName)

    // 2) Pokud je to .sng, můžeme přečíst přesná metadata z hlavičky (rychlé).
    try {
      const meta = await window.api.peekFileMeta(path)
      if (meta) {
        artist = meta.artist || artist
        title = meta.title || title
      }
    } catch {
      /* ignorovat — heuristika postačí */
    }

    // 3) Když nemáme artist ale máme aspoň 2 slova v title, zkusíme lookup
    // v databázi — nejlepší top match obvykle správně rozdělí artist+title.
    if (!artist && title.split(/\s+/).length >= 2) {
      try {
        const res = await window.api.search(title, 1, 3, 'ch', 'both')
        const top = res.songs[0]
        if (top && looksLikeSameSong(title, top.artist, top.title)) {
          artist = top.artist
          title = top.title
        }
      } catch {
        /* nevadí — heuristika ostane */
      }
    }

    set({
      pendingLocal: {
        path,
        fileName,
        suggestedArtist: artist,
        suggestedTitle: title
      },
      foldersLoading: true
    })
    await loadFolders()
  },
  cancelLocalDrop: () => set({ pendingLocal: null }),
  confirmLocalDrop: async (artist, title, subfolder) => {
    const pending = get().pendingLocal
    if (!pending) return
    // Sestavíme minimální SongResult pro install/pojmenování.
    const localSong: SongResult = {
      key: `local:${pending.path}`,
      fileId: null,
      songId: null,
      title: title.trim() || pending.suggestedTitle || 'Unknown title',
      artist: artist.trim() || 'Unknown artist',
      album: '',
      year: null,
      genre: '',
      lengthSeconds: null,
      albumArtUrl: null,
      difficulties: {},
      expertOnly: null,
      levels: null,
      charter: null,
      source: 'Local file',
      gameFormat: null,
      gameFormats: [],
      needsConversion: false,
      official: false,
      downloadUrl: null,
      downloadPageUrl: null,
      externalUrl: null,
      sizeBytes: null,
      downloads: null
    }
    set({ pendingLocal: null, lastSubfolder: subfolder }) // guard proti dvojímu confirmu
    try {
      const jobId = await window.api.enqueueLocalFile(
        pending.path,
        localSong,
        subfolder || undefined
      )
      set((s) => ({ enqueuedKeys: { ...s.enqueuedKeys, [localSong.key]: jobId } }))
    } catch (e) {
      set({ error: userMsg(e) })
    }
  },

  applyJobUpdate: (job) => {
    set((s) => ({ jobs: { ...s.jobs, [job.id]: job } }))
    const fix = get().fixJobs[job.id]
    if (fix && (job.stage === 'done' || job.stage === 'error' || job.stage === 'canceled')) {
      set((s) => {
        const { [job.id]: _done, ...rest } = s.fixJobs
        return { fixJobs: rest }
      })
      if (fix.bulk) {
        // Hromadná oprava: žádná zpráva na každou píseň, jen souhrnné počítadlo.
        const bump = (ok: boolean): void =>
          set((s) =>
            s.bulkRun
              ? { bulkRun: { ...s.bulkRun, ok: s.bulkRun.ok + (ok ? 1 : 0), failed: s.bulkRun.failed + (ok ? 0 : 1) } }
              : {}
          )
        if (job.stage === 'done' && job.installPath) {
          void window.api
            .libReplaceBroken(fix.rel, job.installPath)
            .then(() => bump(true))
            .catch(() => bump(false))
        } else bump(false)
      } else if (job.stage === 'done' && job.installPath) {
        void window.api
          .libReplaceBroken(fix.rel, job.installPath)
          .then((rel) =>
            set({
              fixNotice: `Fixed “${fix.name}”. The broken folder was ${get().config?.deleteMode === 'permanent' ? 'deleted' : 'moved to the trash'}.`,
              fixDoneRel: rel
            })
          )
          .catch((e) =>
            set({ fixNotice: `Downloaded, but the broken folder couldn’t be removed: ${userMsg(e)}`, fixDoneRel: null })
          )
      } else {
        set({
          fixDoneRel: null,
          fixNotice:
            job.stage === 'canceled'
              ? `Fix for “${fix.name}” canceled. The broken folder was kept.`
              : `Download failed, so “${fix.name}” was kept as it was.`
        })
      }
    }
    // Auto-dismiss úspěšného downloadu po 5 sekundách jako lehká notifikace.
    // Chybové joby zůstávají, dokud uživatel nestiskne „Clear history" — chce
    // si přečíst, co se pokazilo.
    if (job.stage === 'done') {
      const autoClear = get().config?.autoClearFinished !== false
      // Po instalaci osvěž „In library" index (debounced kvůli dávkám).
      if (ownedReloadTimer) clearTimeout(ownedReloadTimer)
      ownedReloadTimer = setTimeout(() => {
        void useStore.getState().loadOwnedKeys()
      }, 1500)
      if (autoClear) setTimeout(() => {
        const cur = useStore.getState().jobs[job.id]
        if (!cur || cur.stage !== 'done') return // už ho mezitím něco změnilo
        useStore.setState((s) => {
          const { [job.id]: _gone, ...rest } = s.jobs
          // Zachovat enqueuedKeys u písní, jejichž job byl právě odstraněn,
          // jen vyčistit jeho mapování (UI tlačítko se vrátí na Download).
          const enqueuedKeys: typeof s.enqueuedKeys = {}
          for (const [k, id] of Object.entries(s.enqueuedKeys)) {
            if (id !== job.id) enqueuedKeys[k] = id
          }
          return { jobs: rest, enqueuedKeys }
        })
      }, 5000)
    }
    // Zrušená úloha se sama uklidí po 2 s — uživatel ji zrušil, nemá důvod ji
    // držet v historii (na rozdíl od 'error', kde si chce přečíst příčinu). Když
    // to byla poslední položka, lišta fronty se pak sama zavře.
    if (job.stage === 'canceled') {
      setTimeout(() => {
        const cur = useStore.getState().jobs[job.id]
        if (!cur || cur.stage !== 'canceled') return
        useStore.setState((s) => {
          const { [job.id]: _gone, ...rest } = s.jobs
          return { jobs: rest }
        })
      }, 2000)
    }
  },

  clearFinishedJobs: async () => {
    await window.api.clearFinishedJobs()
    set((s) => {
      const jobs: typeof s.jobs = {}
      const removed = new Set<string>()
      for (const [id, j] of Object.entries(s.jobs)) {
        if (j.stage === 'done' || j.stage === 'error' || j.stage === 'canceled') removed.add(id)
        else jobs[id] = j
      }
      const enqueuedKeys: typeof s.enqueuedKeys = {}
      for (const [k, id] of Object.entries(s.enqueuedKeys)) {
        if (!removed.has(id)) enqueuedKeys[k] = id
      }
      return { jobs, enqueuedKeys }
    })
  },

  cancelJob: async (id) => {
    // Uvolni klíč z `enqueuedKeys` hned, ať jde píseň případně stáhnout znovu
    // (finální stav 'canceled' dorazí přes jobs:update event z main procesu).
    set((s) => {
      const enqueuedKeys: typeof s.enqueuedKeys = {}
      for (const [k, jid] of Object.entries(s.enqueuedKeys)) if (jid !== id) enqueuedKeys[k] = jid
      return { enqueuedKeys }
    })
    await window.api.cancelJob(id)
  },

  cancelAllJobs: async () => {
    await window.api.cancelAllJobs()
    // enqueuedKeys pro aktivní úlohy uvolníme podle toho, které zůstanou
    // neterminální — jednoduše všechny, co nejsou 'done' (zrušené a rozdělané
    // ať jdou stáhnout znovu). Finální stavy dorazí přes jobs:update.
    set((s) => {
      const activeIds = new Set(
        Object.entries(s.jobs)
          .filter(([, j]) => j.stage !== 'done')
          .map(([jid]) => jid)
      )
      const enqueuedKeys: typeof s.enqueuedKeys = {}
      for (const [k, jid] of Object.entries(s.enqueuedKeys)) {
        if (!activeIds.has(jid)) enqueuedKeys[k] = jid
      }
      return { enqueuedKeys }
    })
  },

  loadConfig: async () => {
    const config = await window.api.getConfig()
    // Obnov poslední volbu databáze/systému (uloženou z minula). Běží PŘED
    // úvodním doSearch, takže se rovnou načte správný katalog.
    set({
      config,
      records: config.recordsPerPage,
      database: config.database ?? 'rhythmverse',
      system: config.system ?? 'ch',
      sort: config.searchSort?.key ?? 'newest',
      sortDir: config.searchSort?.dir ?? SORT_DEFAULT_DIR.newest,
      sortTouched: config.searchSort != null,
      hideOwned: config.hideOwned ?? false,
      directOnly: config.directOnly ?? false,
      player: { ...get().player, normalize: config.normalizeLoudness ?? true }
    })
  },

  applyPreviewVolume: (v) => {
    if (previewAudio) previewAudio.volume = v
    for (const el of localEls) el.volume = v
  },
  saveConfig: async (patch) => {
    const prevRecords = get().records
    const config = await window.api.setConfig(patch)
    set({ config, records: config.recordsPerPage })
    // Změna „Results per page" → přenačti od stránky 1, jinak pager počítá
    // totalPages z nové hodnoty nad daty načtenými se starou.
    if (
      config.recordsPerPage !== prevRecords &&
      (get().results.length > 0 || get().deep)
    ) {
      void get().doSearch(1)
    }
  }
  }
})
