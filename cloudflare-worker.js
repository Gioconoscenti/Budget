/**
 * SpeseLab — Cloudflare Worker
 * Proxy sicuro per Enable Banking API + analisi AI (Workers AI)
 *
 * Copia di riferimento del Worker "ancient-bonus-5a5d" deployato su Cloudflare.
 * Per aggiornarlo: dashboard Cloudflare → Workers & Pages → ancient-bonus-5a5d →
 * Edit code → incolla questo file → Deploy.
 *
 * SETUP (una tantum):
 * 1. wrangler kv:namespace create "SESSIONS"  → copia l'ID in wrangler.toml
 * 2. wrangler secret put PRIVATE_KEY           → incolla la chiave RSA privata PEM
 * 3. wrangler secret put APP_ID                → incolla il tuo Application ID da Enable Banking
 * 4. Aggiungi binding Workers AI (nome: AI) dal dashboard → Bindings
 * 5. wrangler deploy
 */

// ─── CORS headers ────────────────────────────────────────────────────────────
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
};

// ─── Banche supportate ───────────────────────────────────────────────────────
const BANKS = {
  mediolanum: { name: 'Banca Mediolanum', country: 'IT' },
  postepay:   { name: 'Postepay',         country: 'IT' },
  bancoposta: { name: 'BancoPoste',       country: 'IT' },
};

// ─── Entry point ─────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // GET /banks → lista banche supportate
      if (path === '/banks' && request.method === 'GET') {
        return json({ banks: Object.entries(BANKS).map(([id, b]) => ({ id, ...b })) });
      }

      // POST /connect → avvia OAuth con una banca
      if (path === '/connect' && request.method === 'POST') {
        return await handleConnect(request, env, url);
      }

      // GET /callback → Enable Banking ci reindirizza qui dopo l'auth
      if (path === '/callback' && request.method === 'GET') {
        return await handleCallback(request, env, url);
      }

      // GET /accounts → lista conti per una sessione
      if (path === '/accounts' && request.method === 'GET') {
        return await handleAccounts(request, env);
      }

      // GET /transactions → movimenti di un conto
      if (path === '/transactions' && request.method === 'GET') {
        return await handleTransactions(request, env, url);
      }

      // GET /sessions → elenco sessioni attive salvate in KV
      if (path === '/sessions' && request.method === 'GET') {
        return await handleListSessions(env);
      }

      // POST /ai → analisi finanziaria con Workers AI
      if (path === '/ai' && request.method === 'POST') {
        return await handleAI(request, env);
      }

      return json({ error: 'Not found' }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: e.message }, 500);
    }
  }
};

// ─── Handler: avvia connessione banca ────────────────────────────────────────
async function handleConnect(request, env, url) {
  const { bankId, redirectBack } = await request.json();
  const bank = BANKS[bankId];
  if (!bank) return json({ error: 'Banca non supportata' }, 400);

  const jwt = await makeJWT(env);
  const state = crypto.randomUUID();
  const workerBase = url.origin;

  const body = {
    access: {
      valid_until: new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString()
    },
    aspsp: { name: bank.name, country: bank.country },
    state,
    redirect_url: `${workerBase}/callback`,
    psu_type: 'personal',
  };

  const res = await fetch('https://api.enablebanking.com/auth', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    return json({ error: `Enable Banking: ${err}` }, res.status);
  }

  const data = await res.json();

  // Salva state → {bankId, redirectBack} in KV (scade in 10 minuti)
  await env.SESSIONS.put(`state:${state}`, JSON.stringify({ bankId, redirectBack }), {
    expirationTtl: 600
  });

  return json({ url: data.url });
}

// ─── Handler: callback OAuth ──────────────────────────────────────────────────
async function handleCallback(request, env, url) {
  const code  = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');

  if (error) {
    return htmlRedirect(`/callback-error.html?error=${encodeURIComponent(error)}`);
  }

  // Recupera dati state dal KV
  const stateData = await env.SESSIONS.get(`state:${state}`);
  if (!stateData) return json({ error: 'State non valido o scaduto' }, 400);
  const { bankId, redirectBack } = JSON.parse(stateData);

  // Scambia code → session_id
  const jwt = await makeJWT(env);
  const res = await fetch('https://api.enablebanking.com/sessions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });

  if (!res.ok) {
    const err = await res.text();
    console.error(`[callback] ${bankId}: POST /sessions fallito`, res.status, err);
    return htmlRedirect(`${redirectBack}?error=${encodeURIComponent(err)}`);
  }

  const session = await res.json();
  const sessionId = session.session_id;
  let accountUids = toUids(session.accounts);
  console.log(`[callback] ${bankId}: sessione ${sessionId}, conti nella risposta: ${accountUids.length}`,
    JSON.stringify({ keys: Object.keys(session), accounts: session.accounts }));

  // Alcune banche (es. Postepay) non restituiscono i conti nella risposta di POST /sessions:
  // in quel caso li chiediamo esplicitamente con GET /sessions/{id}, invece di salvare
  // una sessione senza conti (che porta a sync "riusciti" con 0 transazioni).
  if (!accountUids.length && sessionId) {
    const det = await fetch(`https://api.enablebanking.com/sessions/${sessionId}`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    const detData = det.ok ? await det.json() : null;
    console.log(`[callback] ${bankId}: GET /sessions/${sessionId} →`, det.status,
      JSON.stringify(detData || await det.text()));
    if (detData) accountUids = toUids(detData.accounts);
  }

  // Salva sessione in KV (scade in 90 giorni)
  await env.SESSIONS.put(`session:${bankId}:${sessionId}`, JSON.stringify({
    bankId,
    sessionId,
    accounts: accountUids,
    createdAt: new Date().toISOString(),
  }), { expirationTtl: 90 * 24 * 3600 });

  // Rimuovi state temporaneo
  await env.SESSIONS.delete(`state:${state}`);

  // Redirect alla webapp con session info
  const params = new URLSearchParams({
    bank: bankId,
    session: sessionId,
    accounts: JSON.stringify(accountUids),
  });
  return Response.redirect(`${redirectBack}?${params}`, 302);
}

// ─── Handler: lista sessioni attive ──────────────────────────────────────────
async function handleListSessions(env) {
  const list = await env.SESSIONS.list({ prefix: 'session:' });
  const sessions = await Promise.all(
    list.keys.map(async k => {
      const val = await env.SESSIONS.get(k.name);
      return val ? JSON.parse(val) : null;
    })
  );
  return json({ sessions: sessions.filter(Boolean) });
}

// ─── Handler: analisi AI (Workers AI) ────────────────────────────────────────
async function handleAI(request, env) {
  const { question, context } = await request.json();
  if (!question) return json({ error: 'question mancante' }, 400);

  const prompt = `Sei un assistente finanziario personale. Analizza i seguenti dati e rispondi in italiano, `
    + `con **grassetto** per i numeri chiave, elenchi puntati dove utile, max 300 parole.\n\n`
    + `=== DATI FINANZIARI ===\n${context || ''}\n\n=== DOMANDA ===\n${question}`;

  const result = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [
      { role: 'system', content: 'Sei un assistente finanziario personale che risponde sempre in italiano.' },
      { role: 'user', content: prompt }
    ],
    max_tokens: 1000
  });

  return json({ text: result.response });
}

// ─── Handler: lista conti ─────────────────────────────────────────────────────
async function handleAccounts(request, env) {
  const { sessionId } = getParams(request);
  if (!sessionId) return json({ error: 'sessionId mancante' }, 400);
  const jwt = await makeJWT(env);

  const res = await fetch(`https://api.enablebanking.com/sessions/${sessionId}`, {
    headers: { 'Authorization': `Bearer ${jwt}` },
  });

  if (!res.ok) {
    const err = await res.text();
    console.error(`[accounts] GET /sessions/${sessionId} →`, res.status, err);
    return json({ error: `Sessione non valida (${res.status}): ${err}` }, res.status);
  }
  const data = await res.json();
  console.log(`[accounts] sessione ${sessionId}:`, JSON.stringify({ status: data.status, accounts: data.accounts }));
  return json({ accounts: toUids(data.accounts), status: data.status });
}

// ─── Handler: transazioni ────────────────────────────────────────────────────
async function handleTransactions(request, env, url) {
  const accountId = url.searchParams.get('account');
  const dateFrom  = url.searchParams.get('from') || nDaysAgo(90);
  const dateTo    = url.searchParams.get('to')   || today();

  if (!accountId) return json({ error: 'account mancante' }, 400);

  const jwt = await makeJWT(env);
  const params = new URLSearchParams({ date_from: dateFrom, date_to: dateTo });

  const res = await fetch(
    `https://api.enablebanking.com/accounts/${accountId}/transactions?${params}`,
    { headers: { 'Authorization': `Bearer ${jwt}` } }
  );

  if (!res.ok) {
    const err = await res.text();
    console.error(`[transactions] ${accountId} →`, res.status, err);
    return json({ error: `Enable Banking: ${res.status} ${err}` }, res.status);
  }

  const data = await res.json();
  // Normalizza in formato SpeseLab
  const transactions = (data.transactions || []).map(t => ({
    date: t.booking_date || t.transaction_date,
    description: (t.remittance_information || []).join(' ') || t.creditor?.name || t.debtor?.name || 'N/D',
    amount: t.credit_debit_indicator === 'CRDT'
      ? parseFloat(t.transaction_amount.amount)
      : -parseFloat(t.transaction_amount.amount),
    currency: t.transaction_amount.currency,
    raw: t,
  }));

  return json({ transactions });
}

// ─── JWT RS256 ────────────────────────────────────────────────────────────────
async function makeJWT(env) {
  const privateKeyPem = env.PRIVATE_KEY;
  const appId = env.APP_ID;

  const keyData = pemToArrayBuffer(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: appId }));
  const payload = b64url(JSON.stringify({
    iss: 'enablebanking.com',
    aud: 'api.enablebanking.com',
    iat: now,
    exp: now + 3600,
  }));

  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, data);

  return `${header}.${payload}.${b64urlBuf(sig)}`;
}

// ─── Utility ──────────────────────────────────────────────────────────────────
// Enable Banking restituisce i conti come oggetti {uid, ...} in POST /sessions
// e come stringhe uid in GET /sessions/{id}: normalizza sempre in array di uid.
function toUids(accounts) {
  return (accounts || [])
    .map(a => typeof a === 'string' ? a : a?.uid)
    .filter(Boolean);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function htmlRedirect(url) {
  return Response.redirect(url, 302);
}

function getParams(request) {
  const url = new URL(request.url);
  return Object.fromEntries(url.searchParams.entries());
}

function b64url(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function b64urlBuf(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  bytes.forEach(b => bin += String.fromCharCode(b));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function pemToArrayBuffer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

function today() {
  return new Date().toISOString().split('T')[0];
}

function nDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().split('T')[0];
}
