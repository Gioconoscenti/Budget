// Controlli automatici per bilancio-personale.html — SOLO LETTURA.
// Uso:  node .claude/verifica/check.mjs            → controlli statici sul codice
//       node .claude/verifica/check.mjs --dati     → anche coerenza dei dati su Google Sheets (getInv, read)
// Non scrive mai nulla: usa solo le azioni GS di lettura.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HTML = fs.readFileSync(path.join(ROOT, 'bilancio-personale.html'), 'utf8');
const out = { errori: [], avvisi: [], info: [] };
const E = m => out.errori.push(m), W = m => out.avvisi.push(m), I = m => out.info.push(m);

// ── 1. SINTASSI degli script inline ─────────────────────────────
const scripts = [...HTML.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
scripts.forEach((s, i) => { try { new Function(s); } catch (e) { E(`Sintassi script #${i + 1}: ${e.message}`); } });
I(`Script inline: ${scripts.length}, righe file: ${HTML.split('\n').length}`);
const JS = scripts.join('\n');

// ── 2. FUNZIONI definite due volte (vince l'ultima: fonte di bug) ──
// Doppioni solo a primo livello (colonna 0): le funzioni locali con lo stesso nome sono normali
const defs = {}, top = {};
const count = (o, k) => { o[k] = (o[k] || 0) + 1; };
for (const m of JS.matchAll(/^([ \t]*)(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)) { count(defs, m[2]); if (!m[1]) count(top, m[2]); }
for (const m of JS.matchAll(/^([ \t]*)(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function|[A-Za-z_$][\w$]*\s*=>)/gm)) { count(defs, m[2]); if (!m[1]) count(top, m[2]); }
for (const m of JS.matchAll(/window\.([A-Za-z_$][\w$]*)\s*=/g)) count(defs, m[1]);
const dup = Object.entries(top).filter(([, n]) => n > 1).map(([f, n]) => `${f} ×${n}`);
if (dup.length) W(`Funzioni definite più volte (conta l'ultima): ${dup.join(', ')}`);

// ── 3. HANDLER onclick/onchange/oninput che chiamano funzioni inesistenti ──
const known = new Set([...Object.keys(defs), 'event', 'this', 'document', 'window', 'confirm', 'alert', 'setTimeout', 'if', 'return', 'const', 'let']);
const missing = new Set();
for (const m of HTML.matchAll(/\bon(?:click|change|input|keyup|keydown|submit)="([^"]*)"/g)) {
  for (const c of m[1].matchAll(/(?:^|[;\s(!&|])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const f = c[1];
    if (!known.has(f) && !(f in globalThis) && !/^(getElementById|querySelector|closest|classList|toggle|add|remove|stopPropagation|preventDefault|focus|click|scrollIntoView|includes|trim|map|join|filter)$/.test(f)) missing.add(f);
  }
}
if (missing.size) E(`Handler HTML che chiamano funzioni non definite: ${[...missing].join(', ')}`);

// ── 4. getElementById verso id che non esistono nell'HTML statico ──
const ids = new Set([...HTML.matchAll(/\bid="([^"$]+)"/g)].map(m => m[1]));
const dyn = new Set([...HTML.matchAll(/\bid=\\?["'`]?\$\{/g)]).size;
const noId = [...new Set([...JS.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map(m => m[1]))].filter(id => !ids.has(id));
if (noId.length) W(`getElementById su id non presenti nell'HTML statico (ok se creati dinamicamente): ${noId.join(', ')}`);

// ── 5. GIT: modifiche non committate e fine riga ─────────────────
I(`Fine riga del file: ${/\r\n/.test(HTML) ? 'CRLF' : 'LF'} (git normalizza, va bene se coerente)`);

// ── 6. DATI su Google Sheets (solo lettura) ──────────────────────
if (process.argv.includes('--dati')) {
  const GS = (HTML.match(/https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/) || [])[0];
  if (!GS) E('URL di Google Apps Script non trovato nel file');
  else {
    const get = async a => JSON.parse(await (await fetch(`${GS}?action=${a}`)).text());
    // Replica delle regole dell'app per il Patrimonio
    const CLASSES = ['Liquidità', 'Investimenti', 'Previdenza', 'Immobili', 'Debiti'];
    const split = t => { const s = String(t || '').trim(), i = s.indexOf(' - '); return i < 0 ? { cat: s, sub: '' } : { cat: s.slice(0, i).trim(), sub: s.slice(i + 3).trim() }; };
    const PIANO = /\{piano:\s*rata\s*([\d.,]+);\s*tasso\s*([\d.,]+);\s*giorno\s*(\d{1,2});\s*dal\s*(\d{2})\/(\d{2})\/(\d{4})\}/i;
    try {
      const inv = (await get('getInv')).rows || [];
      const tot = Object.fromEntries(CLASSES.map(c => [c, 0])); const sto = {};
      const idxs = inv.map(r => +r._idx);
      if (new Set(idxs).size !== idxs.length) E('Patrimonio: _idx duplicati');
      for (const r of inv) {
        let { cat, sub } = split(r.tipo); let storico = false;
        if (cat === 'Storico') { storico = true; ({ cat, sub } = split(sub)); if (!CLASSES.includes(cat)) E(`Patrimonio _idx ${r._idx}: voce storica con classe non valida "${cat}"`); }
        const imp = parseFloat(r.importo);
        if (!isFinite(imp)) E(`Patrimonio _idx ${r._idx}: importo non numerico`);
        if (imp < 0) W(`Patrimonio _idx ${r._idx}: importo negativo (i debiti vanno positivi)`);
        if (!r.intestatario) W(`Patrimonio _idx ${r._idx}: intestatario vuoto`);
        if (sub.includes(' - ')) W(`Patrimonio _idx ${r._idx}: la voce contiene " - "`);
        const cls = CLASSES.includes(cat) ? cat : 'Investimenti';
        if (storico) {
          if (!/^\d{4}$/.test(String(r.anno))) E(`Patrimonio _idx ${r._idx}: voce storica senza anno a 4 cifre`);
          (sto[r.anno] ??= {})[cls] = ((sto[r.anno] || {})[cls] || 0) + imp;
        } else tot[cls] += imp;
        if (/\{piano:/i.test(r.note || '') && !PIANO.test(r.note)) E(`Patrimonio _idx ${r._idx}: tag {piano: …} scritto male, il mutuo non si aggiorna`);
        if (cls === 'Debiti' && !storico && !PIANO.test(r.note || '')) W(`Patrimonio _idx ${r._idx}: debito senza {piano: …}, non si aggiorna da solo`);
        const MOV = /\{movimenti:\s*(\w+);\s*dal\s*(\d{2})\/(\d{2})\/(\d{4})\}/i;
        if (/\{movimenti:/i.test(r.note || '')) {
          const mm = MOV.exec(r.note);
          if (!mm) E(`Patrimonio _idx ${r._idx}: tag {movimenti: …} scritto male, il saldo non si aggiorna`);
          else if (!['mediolanum', 'postepay', 'csv'].includes(mm[1].toLowerCase())) W(`Patrimonio _idx ${r._idx}: fonte "${mm[1]}" sconosciuta nel tag {movimenti: …}`);
          else I(`Patrimonio _idx ${r._idx}: saldo automatico ${mm[1]} dal ${mm[2]}/${mm[3]}/${mm[4]} (base ${imp})`);
        }
      }
      const dupKey = {}; inv.forEach(r => { const k = [r.intestatario, r.tipo, r.importo, r.anno].join('|'); dupKey[k] = (dupKey[k] || 0) + 1; });
      Object.entries(dupKey).filter(([, n]) => n > 1).forEach(([k]) => W(`Patrimonio: voce duplicata ${k.split('|').slice(1, 2)} (${k.split('|')[3]})`));
      I(`Patrimonio: ${inv.length} voci (${inv.filter(r => String(r.tipo).startsWith('Storico')).length} storiche), anni storico: ${Object.keys(sto).sort().join(', ') || '—'}`);
      I(`Patrimonio attuale per classe (debiti non scalati dal piano): ${CLASSES.map(c => `${c} ${Math.round(tot[c])}`).join(' · ')}`);
    } catch (e) { E('Lettura getInv fallita: ' + e.message); }
    try {
      const rows = (await get('read')).rows || [];
      const pd = s => { const m = String(s).match(/^(\d{2})\/(\d{2})\/(\d{4})/); return m ? new Date(+m[3], m[2] - 1, +m[1]) : new Date(s); };
      let badDate = 0, badImp = 0, signMis = 0, noCat = 0; const seen = {}; const conti = {};
      for (const r of rows) {
        const d = pd(r['Data Operazione']); if (isNaN(d)) badDate++;
        const v = parseFloat(String(r.Importo).replace(',', '.')); if (!isFinite(v)) badImp++;
        const t = String(r['Tipo importo'] || '').toLowerCase();
        if ((t === 'entrata' && v < 0) || (t === 'uscita' && v > 0)) signMis++;
        if (!r.Tipologia) noCat++;
        conti[r.Conto] = (conti[r.Conto] || 0) + 1;
        const k = [isNaN(d) ? '' : d.toDateString(), v, String(r.Descrizione).slice(0, 40)].join('|'); seen[k] = (seen[k] || 0) + 1;
      }
      const dups = Object.values(seen).filter(n => n > 1).length;
      I(`Transazioni: ${rows.length}; valori del campo Conto: ${JSON.stringify(conti)}`);
      if (badDate) E(`Transazioni con data non leggibile: ${badDate}`);
      if (badImp) E(`Transazioni con importo non numerico: ${badImp}`);
      if (signMis) W(`Transazioni con segno incoerente con "Tipo importo": ${signMis}`);
      if (noCat) W(`Transazioni senza tipologia: ${noCat}`);
      if (dups) W(`Possibili doppioni (stessa data, importo e descrizione): ${dups} gruppi`);
    } catch (e) { E('Lettura transazioni fallita: ' + e.message); }
  }
}

// ── REPORT ───────────────────────────────────────────────────────
const sec = (t, a) => a.length && console.log(`\n${t}\n${a.map(x => '  - ' + x).join('\n')}`);
sec('ERRORI', out.errori); sec('AVVISI', out.avvisi); sec('INFO', out.info);
console.log(`\nEsito: ${out.errori.length} errori, ${out.avvisi.length} avvisi`);
process.exitCode = out.errori.length ? 1 : 0;
