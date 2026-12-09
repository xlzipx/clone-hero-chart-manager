/**
 * Odvození klíčů identity písně — JEDEN zdroj pravdy sdílený main i rendererem.
 *
 * Historicky žila tatáž logika okopírovaná na čtyřech místech (utils `songKey`,
 * library `normKey`, duplicates `norm`, both-merge klíč v ipc i store). Když se
 * jedna kopie změnila a ostatní ne, „už mám v knihovně" nebo dedup přestaly sedět.
 * Cokoli, co porovnává písně podle jména, má teď vycházet odsud.
 */
import type { InstrumentDifficulties, SongResult, SortKey } from './types'

/**
 * Normalizace textu pro porovnání identity písně („stejná píseň, jiný zápis").
 *
 * Fáze:
 *  1. Strip Clone Hero / Unity rich-text tagů (`<color=…>Ado</color>` → `Ado`).
 *     Bez toho by artist v song.ini s barvou vyprodukoval klíč
 *     `color00688fadocolor` a nesedl by na čistý „Ado" z API. Sada tagů
 *     zrcadlí `stripRichTags` v main/core/songmeta.ts a `stripTags` v renderer/utils.ts.
 *  2. NFD dekompozice + strip combining diacritických znamének (`Está` → `Esta`) —
 *     jinak by `est` (accent zahozen) nesedl s `esta` (bez accentu). Pokrývá
 *     hispánské / francouzské / české / vietnamské accenty jednotně.
 *  3. Lowercase + drop všeho, co není Unicode letter / number (\p{L}\p{N}).
 *     Zachová kanji, katakana, cyrillic, řečtinu…; strippuje mezery, závorky,
 *     interpunkci, `×`, `【】` a podobně. `/u` flag zapíná unicode kategorie.
 */
export function normText(s: string): string {
  return s
    .replace(/<\/?(?:color|b|i|u|s|size|material|quad|sprite|alpha|mark|noparse)\b[^>]*>/gi, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
}

/**
 * Značka verze s dvojitým kopákem v názvu: „(2x Bass Pedal)", „[2x Bass Pedal]",
 * „(2x)", „(2x Bass)", „(2x Pedal)", „(2x Kick)"… (zápisy podle katalogu).
 * Jen v závorkách, ať „12XU" a podobné názvy nespadnou mezi 2x verze.
 */
const TWO_X_RE = /\s*[([]\s*2\s*x(?:\s+(?:bass(?:\s+(?:pedals?|version))?|pedals?|kick))?(?:\s+expert\+?)?\s*[)\]]/i

/** Je to 2x Bass Pedal verze? */
export const hasTwoX = (s: string): boolean => TWO_X_RE.test(s)

/**
 * Název písně z knihovny doplněný o 2x značku ze jména složky. Převod Rock Band
 * souboru (Onyx) značku ze song.ini vypustí, ale složka ji má (pojmenovaná
 * podle katalogu) — bez toho by 2x verze v knihovně vypadala jako normální.
 */
export function titleWithTwoX(title: string, folderName: string): string {
  return !hasTwoX(title) && hasTwoX(folderName) ? `${title} (2x)` : title
}

/**
 * Klíč „stejná píseň bez ohledu na verzi": `artist|title` (alfanum, lowercase).
 * Slouží k párování s knihovnou („In library") a k dedupu duplicit.
 * 2x Bass Pedal verze je jiná píseň: značka (v jakémkoli zápisu) se z názvu
 * vyjme a přidá jako `|2x`, takže „(2x Bass Pedal)" i „[2x]" dají stejný klíč.
 * POZOR: main `normKey` i renderer `songKey` MUSÍ vracet totéž — proto oba sem.
 */
export function songKey(artist: string, title: string): string {
  const twoX = hasTwoX(title)
  return `${normText(artist)}|${normText(twoX ? title.replace(TWO_X_RE, ' ') : title)}${twoX ? '|2x' : ''}`
}

/** Pořadí nástrojů v podpisu obtížností (musí sedět s DIFF_KEYS v catalog.ts). */
export const MERGE_DIFF_ORDER: (keyof InstrumentDifficulties)[] = [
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

/**
 * Klíč „konkrétní chart" pro merge dvou databází v režimu „Both". Kromě
 * artist|title|charter obsahuje i PODPIS OBTÍŽNOSTÍ (tier každého nástroje +
 * expert-only). Bez něj se pod stejným artist|title|charter slévaly reálně JINÉ
 * charty téhož chartera (jiné nástroje/obtížnost, jiné verze) — změřeno 83 % ze
 * slučovaných skupin. Podpis to zúží tak, že se sloučí jen opravdu identické
 * charty (tentýž chart cross-postnutý na obě DB, formátové varianty téže věci);
 * různé charty zůstanou oddělené. Když se tentýž chart mezi RV a Encore liší
 * hlášenými obtížnostmi, radši se ukáže 2× než aby se ztratil.
 */
export function mergeKeyRaw(
  artist: string,
  title: string,
  charter: string | null,
  tiers: (number | null | undefined)[],
  expertOnly: boolean | null
): string {
  const t = (v: string): string => v.trim().toLowerCase()
  const sig =
    tiers.map((x) => (x == null ? '-' : String(x))).join(',') +
    '|' +
    (expertOnly == null ? '-' : expertOnly ? '1' : '0')
  return `${t(artist)}|${t(title)}|${t(charter ?? '')}|${sig}`
}

export function mergeKey(s: SongResult): string {
  return mergeKeyRaw(
    s.artist,
    s.title,
    s.charter,
    MERGE_DIFF_ORDER.map((k) => s.difficulties[k]),
    s.expertOnly
  )
}

/**
 * Sloučí výsledky RhythmVerse + Encore pro režim „Both" a odduplikuje je podle
 * [[mergeKey]]. Pořadí: normálně Encore první (přímý `.sng` hosting bývá
 * spolehlivější než scrape Google Drive), VÝJIMKA u „Most downloaded" — Encore
 * počet stažení nemá (řadil by se náhodně), tak jde napřed RhythmVerse.
 *
 * POZOR: main (ipc.ts, mělká stránka) i renderer (store.ts, hluboká „Both" přes
 * chunky) MUSÍ slučovat STEJNĚ, jinak by se pořadí mezi mělkými a hlubokými
 * stránkami rozešlo — proto to žije jen tady.
 */
export function mergeBoth(
  rvSongs: SongResult[],
  enSongs: SongResult[],
  sort?: SortKey
): SongResult[] {
  const ordered = sort === 'downloads' ? [...rvSongs, ...enSongs] : [...enSongs, ...rvSongs]
  const seen = new Set<string>()
  const out: SongResult[] = []
  for (const s of ordered) {
    const k = mergeKey(s)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

/**
 * Filtr interpreta (klik na jméno ve výsledcích): jméno musí v poli interpreta
 * stát jako celé slovo / fráze, takže projdou i spolupráce („Metallica & Ozzy
 * Osbourne", „Ennio Morricone, Metallica", „Nirvana (WaveGroup)"), ale ne jiné
 * kapely, které ho mají jen uvnitř slova („Memetallica"). Oddělovače se berou
 * jako mezery — stejná pravidla používá SQL v katalogu (ARTIST_SEP_SQL).
 */
export const ARTIST_SEPARATORS = [',', '&', '/', '(', ')', '[', ']', '+', ';', ':', '.', '-', '"', '|']
export function artistWords(s: string): string {
  let out = s.toLowerCase()
  for (const c of ARTIST_SEPARATORS) out = out.split(c).join(' ')
  return ' ' + out.replace(/\s+/g, ' ').trim() + ' '
}
export function artistMatches(artist: string, filter: string): boolean {
  const f = artistWords(filter)
  return f.trim() !== '' && artistWords(artist).includes(f)
}
