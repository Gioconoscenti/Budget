# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Running the app

No build step. Open `bilancio-personale.html` directly in a browser.

All external dependencies are loaded from CDN at runtime:
- Chart.js 4.4.1 (`cdnjs.cloudflare.com`)
- Google Fonts: Syne + Space Mono

## Architecture

The entire app is a **single HTML file** (~4300 lines) with inline CSS and JavaScript. No framework, no bundler, no package manager.

### Data layer — Google Sheets backend

All persistence goes through a Google Apps Script Web App deployed as a public endpoint. The URL is stored in `localStorage` (`bp_gs_url`) and in the `GS_URL` variable.

Operations use **GET requests** to avoid CORS preflight issues:
```
GET {GS_URL}?action=<action>&payload=<json-encoded>
```

Key actions: `read`, `write`, `replace`, `sessions`, `config`, `log`, `getRules`, `getBudRules`, `getInv`, `addInv`, `deleteInv`, `updateRow`, `saveRules`, `saveBudRules`, `saveConfig`, `addLog`.

Payloads whose URL would exceed ~8000 chars are sent instead as POST with a `text/plain` JSON body (`gsFetch`); a too-long GET returns an HTML 400.

**`deleteInv` quirk:** `getInv` numbers rows from 1 (`_idx`), but `deleteInv` deletes row `idx + 1`. Always send `idx: _idx - 1` (as `deleteInvestimento` does). There is no update action for investments: edit = `addInv` the new row first, then `deleteInv` the old one (the append does not shift the old index).

Large writes are chunked in batches of 100 rows: the first chunk uses `replace` (clears the sheet), subsequent chunks use `write` (append).

### Data model

A transaction object has:
- `data` (Date), `dataStr` (DD/MM/YYYY string)
- `descrizione`, `tipologia`, `importo` (signed float), `tipo` (`entrata`/`uscita`)
- `conto` (`ordinario`/`straordinario`)
- `acquirente` (`gioacchino`/`alessandra`)
- `budget` (`Necessità`/`Tempo libero`/empty)
- `source` (`csv`/`mediolanum`/`postepay`/`json`)

### State

Global variables hold all runtime state:
- `allTx` — merged, deduplicated transaction array (source of truth for charts/tables)
- `csvTx` / `apiTx` — transactions from Google Sheets / from bank API respectively
- `pendingTx` — new transactions awaiting approval, persisted in `localStorage('bp_pending')`
- `invData` — Patrimonio rows (mapped by `mapInvRow`), loaded from GS by `loadInv()` on section entry

### Transaction categorization

`autoCateg(desc, importo)` applies a three-tier lookup:
1. Exact match in user rules (`userExpRules` / `userIncRules`) stored in `localStorage` and synced to GS
2. Exact match in `CSV_RULES` — a hardcoded dictionary of ~548 keyword→category mappings
3. Partial substring match (longest keyword first) against the same rule sets

`getBudget(tipologia)` maps a category to `Necessità` or `Tempo libero` via `userBudRules` (user-overridable) falling back to `BUDGET_MAP` (hardcoded).

User rules take precedence over `CSV_RULES`. They are saved to `localStorage` immediately and synced to GS asynchronously.

### Sections

Navigation calls `go(id, btn)`. Each section has a `<div class="section" id="sec-<id>">` and is activated by adding `.active`. Sections:

| id | Description |
|---|---|
| `overview` | KPI cards + charts + AI panel |
| `flussi` | Monthly/quarterly/yearly cash flow charts |
| `categorie` | Category breakdowns + 50/30 budget analysis |
| `transazioni` | Paginated transaction table with inline editing |
| `conto` | P&L statement (quarterly/annual, 3-level expandable) |
| `investimenti` | Patrimonio (net worth): current entries, history chart at 31/12, editable balances — see below |
| `banche` | Open Banking connections via Cloudflare Worker + Enable Banking; at the bottom a collapsed `<details id="import-tx">` panel "Import transazioni" with CSV import and Postepay screenshot OCR (formerly the `importa` section) |
| `regole` | Keyword→category and category→budget rule management |

### Patrimonio (GS sheet "Investimenti")

The sheet has fixed columns `intestatario, sede, importo, anno, tipo, note`; everything else is encoded in `tipo` and `note` (no Apps Script changes needed):
- `tipo = "Classe - Voce"` with classes `Liquidità`, `Investimenti`, `Previdenza`, `Immobili`, `Debiti` (`PAT_CLASSES`). Rows without a class prefix count as Investimenti. Debts are stored positive and subtracted from the net.
- `tipo = "Storico - Classe - Voce"` → snapshot at 31/12 of `anno`; excluded from current totals (`renderInv` uses `cur`), shown in `renderInvStorico`.
- Note tag `{piano: rata X; tasso Y; giorno G; dal GG/MM/AAAA}` on Debiti → `importo` is the residual at that date and `pianoResiduo` subtracts French-amortization installments up to today.
- Note tag `{movimenti: fonte; dal GG/MM/AAAA}` on Liquidità → `importo` is the end-of-day balance at that date and `applyMovSaldi` adds all later transactions of that `source` (GS + pending). The ✎ button (`editInvSaldo`/`saveInvSaldo`) moves the tag date to today.
- Personal financial data lives only in GS, never in the HTML (the repo is public).

### AI panel

`askAI()` sends a natural-language question about the transaction data to the **Gemini API** (key hardcoded as `GEMINI_KEY`). `buildFinancialContext()` assembles a text summary of all transactions (monthly aggregates, top categories, top transactions) and includes it in the prompt. The app auto-discovers the best available Gemini model by probing candidates in order (`gemini-2.0-flash` first).

### Open Banking

Bank connections use a **Cloudflare Worker** as a CORS proxy (`workerUrl`), which authenticates with Enable Banking using an RSA private key stored as a Worker secret. Sessions (OAuth tokens) and account lists are persisted on the GS backend.

### Filters

Period filter (`period` variable), account filter (`contoG`), acquirente filter (`acquirenteG`), and source filter (`sourceG`) are global and applied by `applyFilters()` before every render; the period part is `inPeriod(d)`, also used by the category trend chart. `applyFilters()` also handles the transaction-table-specific filters (type, category, date range, search).

### Charts

All charts go through `mk(id, type, data, opts)`; `opts.plugins` is merged with the defaults (legend + euro tooltip), so passing only `legend` keeps the € tooltip.

### Debug check

After a batch of changes run the `verifica-app` agent (`.claude/agents/verifica-app.md`), or directly `node .claude/verifica/check.mjs [--dati]` (read-only: syntax, duplicate functions, handlers, ids, GS data consistency).

### Date parsing

`parseD(s)` handles: ISO strings, Italian format (DD/MM/YYYY), Excel serial numbers, and JS Date strings. Always converts to local midnight to avoid timezone shifts.
