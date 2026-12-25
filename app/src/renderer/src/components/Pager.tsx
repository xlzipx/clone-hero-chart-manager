import { useRef, useState } from 'react'
import bugIcon from '../assets/bug.webp'
import { useStore } from '../store'
import { rvReachablePages } from '../utils'
import { Icon } from './Icon'

const ISSUES_URL = 'https://github.com/xlzipx/clone-hero-chart-manager/issues'

/**
 * Ikona „nahlásit chybu" v pravém rohu spodní lišty. Samostatná komponenta,
 * protože ji kromě pageru vykresluje i skeleton — jinak by ikona při každém
 * přepnutí databáze na dobu načítání zmizela.
 */
export function ReportBug(): JSX.Element {
  return (
    // Popis nese `title` (tooltip), stejně jako u dlaždic her v sidebaru.
    <button
      className="pager__bug"
      title="Report a bug"
      onClick={() => window.api.openExternal(ISSUES_URL)}
    >
      {/* Maska, ne <img>: předloha je ČERNÁ kresba na průhledném pozadí, na
          tmavém UI by zanikla. Přes masku barvu určuje CSS (viz AboutModal). */}
      <span
        className="pager__bugicon"
        style={{ WebkitMaskImage: `url("${bugIcon}")`, maskImage: `url("${bugIcon}")` }}
        aria-hidden="true"
      />
    </button>
  )
}

/**
 * Kolik stránek nabídnout na KAŽDOU stranu od aktuální. Dřív to byla jednička,
 * takže u velkých katalogů se dalo posouvat prakticky jen po jedné stránce.
 */
const PAGE_WINDOW = 3
/** Kolik čísel se vejde souvisle, než má smysl je zkracovat výpustkou. */
const PAGE_SOLID = PAGE_WINDOW * 2 + 3

/** Vytvoří seznam stránek s výpustkami: [1,'…',7,8,9,10,11,12,13,'…',826]. */
function pageList(current: number, total: number): (number | '…')[] {
  if (total <= PAGE_SOLID) return Array.from({ length: total }, (_, i) => i + 1)
  const set = new Set<number>([1, total])
  for (let i = current - PAGE_WINDOW; i <= current + PAGE_WINDOW; i++) set.add(i)
  // U kraje se okno „opře" o začátek/konec — doplň chybějící čísla na druhou
  // stranu, ať je řada pořád stejně dlouhá a tlačítka neposkakují.
  if (current <= PAGE_WINDOW + 1) for (let i = 2; i <= PAGE_SOLID; i++) set.add(i)
  if (current >= total - PAGE_WINDOW) for (let i = total - PAGE_SOLID + 1; i < total; i++) set.add(i)
  const nums = [...set].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b)
  const out: (number | '…')[] = []
  let prev = 0
  for (const n of nums) {
    if (prev && n - prev > 1) out.push('…')
    out.push(n)
    prev = n
  }
  return out
}

function PageJump({
  page,
  totalPages,
  goToPage
}: {
  page: number
  totalPages: number
  goToPage: (page: number) => void
}): JSX.Element {
  const [pageDraft, setPageDraft] = useState<string | null>(null)
  // Return keyboard users to the page button after Enter or Escape, not after tabbing away.
  const restoreFocus = useRef(false)
  const commitPage = (input: HTMLInputElement): void => {
    const requestedPage = input.valueAsNumber
    if (
      !input.validity.valid ||
      !Number.isInteger(requestedPage) ||
      requestedPage < 1 ||
      requestedPage > totalPages ||
      requestedPage === page
    ) {
      return
    }
    goToPage(requestedPage)
  }
  const onPageInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      restoreFocus.current = true
      setPageDraft(null)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      commitPage(event.currentTarget)
      restoreFocus.current = true
      setPageDraft(null)
    }
  }

  return pageDraft === null ? (
    <button
      type="button"
      className="pager__page-display"
      ref={(button) => {
        // Restore focus when the button remounts so keyboard users keep their place.
        if (button && restoreFocus.current) {
          restoreFocus.current = false
          button.focus()
        }
      }}
      aria-label={`Go to page ${page} of ${totalPages}`}
      onClick={() => setPageDraft(String(page))}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.stopPropagation()
      }}
    >
      Page {page} / {totalPages}
    </button>
  ) : (
    <span className="pager__page-edit">
      <span>Page</span>
      <input
        className="pager__page-input"
        style={{ width: `calc(${Math.max(2, String(totalPages).length) + 1}ch + 10px)` }}
        type="number"
        min={1}
        max={totalPages}
        step={1}
        required
        autoFocus
        aria-label={`Page number, 1 to ${totalPages}`}
        value={pageDraft}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setPageDraft(event.target.value)}
        onBlur={(event) => {
          commitPage(event.currentTarget)
          setPageDraft(null)
        }}
        onKeyDown={onPageInputKeyDown}
      />
      <span>/ {totalPages}</span>
    </span>
  )
}

export function Pager({
  visibleCount,
  matchTotal
}: {
  visibleCount: number
  /** Deep režim: celkový počet SHOD po filtru (stránkuje se lokálně). */
  matchTotal?: number
}): JSX.Element {
  const page = useStore((s) => s.page)
  const records = useStore((s) => s.records)
  const totalFiltered = useStore((s) => s.totalFiltered)
  const resultCount = useStore((s) => s.resultCount)
  const database = useStore((s) => s.database)
  const instrumentFilters = useStore((s) => s.instrumentFilters)
  const goToPage = useStore((s) => s.goToPage)
  const deep = useStore((s) => s.deep)
  const deepLoading = useStore((s) => s.deepLoading)
  const deepScannedPages = useStore((s) => s.deepScannedPages)
  const deepTotalPages = useStore((s) => s.deepTotalPages)
  const deepCapHit = useStore((s) => s.deepCapHit)

  // matchTotal != null = deep (lokální stránkování). Hluboké stránky RhythmVerse
  // (i RV část „Both") řeší chunkování ve store → plná hloubka. Samotný RhythmVerse
  // omez chunkovou kapacitou; Encore i Both jdou do plné hloubky.
  const rawPages = Math.max(1, Math.ceil((matchTotal ?? totalFiltered) / records))
  const rvReach = rvReachablePages(records)
  const totalPages =
    matchTotal != null
      ? rawPages
      : database === 'rhythmverse'
        ? Math.min(rvReach, rawPages)
        : rawPages
  return (
    <div className="pager">
      <div className="pager__left">
        {/* Aktivní filtry ukazuje počet u tlačítka Filters a vedle něj
            „Clear filters" (jako v Library), tady už nic. */}
      </div>

      <div className="pager__pages">
        <button className="pgbtn" disabled={page <= 1} onClick={() => goToPage(page - 1)}>
          <Icon name="chevronLeft" size={14} />
        </button>
        {pageList(page, totalPages).map((p, i) =>
          p === '…' ? (
            <span key={`e${i}`} className="pgellipsis">
              …
            </span>
          ) : (
            <button
              key={p}
              className={`pgnum ${p === page ? 'pgnum--active' : ''}`}
              onClick={() => p !== page && goToPage(p)}
            >
              {p}
            </button>
          )
        )}
        <button className="pgbtn" disabled={page >= totalPages} onClick={() => goToPage(page + 1)}>
          <Icon name="chevronRight" size={14} />
        </button>
      </div>

      <div className="pager__right">
        <span>
          {deep ? (
            <>
              <PageJump
                page={page}
                totalPages={totalPages}
                goToPage={goToPage}
              />
              {' · '}{matchTotal} matches
              {deepLoading
                ? ` · scanning ${deepScannedPages}/${deepTotalPages}…`
                : deepCapHit
                  ? ` · first ${deepTotalPages * 100} scanned` /* 100 = DEEP_FETCH ve store */
                  : ''}
            </>
          ) : (
            <>
              <PageJump
                page={page}
                totalPages={totalPages}
                goToPage={goToPage}
              />
              {' · '}{resultCount || totalFiltered} results
              {instrumentFilters.length > 0 ? ` · ${visibleCount} shown` : ''}
            </>
          )}
        </span>
        <ReportBug />
      </div>
    </div>
  )
}
