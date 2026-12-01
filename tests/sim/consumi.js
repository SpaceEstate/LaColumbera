'use strict';
// La Columbera · prove dei CONSUMI di KV (Upstash: piano gratuito di 500.000 comandi al mese; ogni comando conta, anche dentro una pipeline).
// Misura i comandi della sincronizzazione automatica (lo script del foglio la chiama ogni 5 minuti, senza force) e fallisce se superano le
// soglie qui sotto, così il consumo non torna a salire senza che nessuno se ne accorga. Controlla anche che la «finestra tranquilla»
// (un giro con 2 comandi quando non c'è niente da aggiornare) non cambi la correttezza: risposta uguale, giro completo quando serve,
// rete di sicurezza dei pagamenti, feed e registro aggiornati come prima, errore di KV mai letto come «nessun dato».
// Conteggio: kv.calls del Redis finto = un comando per ogni comando inviato (singolo o in pipeline); MGET con più chiavi è un comando.
//
//   cd <repo> && node tests/sim/consumi.js [filtro]      (serve wasmoon, come per scenarios.js)
const assert = require('assert'), H = require('./harness'), { clock, MIN, kv } = H;
const eq = (a, b, m) => assert.deepStrictEqual(a, b, m);
const HDR = ['Numero Prenotazione', 'Data Check-in', 'Appartamento', 'Numero Ospiti', 'Numero Notti'];
const tests = [], test = (n, f) => tests.push({ n, f });

// Soglie (comandi KV). Prima di questo intervento (01/12/2026, commit 3ba44f6), con questo stesso sito di prova: 36-38 comandi a giro senza
// niente da aggiornare, 56-58 con feed e registro da riscaricare, ~560 in un'ora di giri ogni 5 minuti (~400.000 al mese).
// completo = giro completo senza niente da riscaricare, compresa la pulizia oraria (hold scaduti e ricevute: +4 una volta l'ora).
const SOGLIA = { tranquillo: 2, completo: 12, conAggiornamento: 24, ora: 150 };

const rapida = () => H.api('sync', { feeds: true, registry: false, events: true }, { headers: H.machine() });      // come syncRapida dello script del foglio
async function conta(fn) { const c0 = kv.calls; const r = await fn(); return { r, n: kv.calls - c0 }; }
const checkout = o => H.api('checkout', Object.assign({ id: 'torre', da: '2026-10-20', a: '2026-10-23', ospiti: 2, nome: 'Mario Rossi', email: 'mario@test.it' }, o));
const bk = code => JSON.parse(kv.exec(['HGET', 'bkh', code]));
const thread = async code => (await H.adminApi('msg_thread', { code })).body;
const fetches = () => [...H.feeds.values()].reduce((s, f) => s + (f.calls || 0), 0);
const letture = () => H.webapp.calls.filter(c => c.method === 'GET' && /action=export/.test(c.url)).length;

// sito «come in produzione»: feed con eventi, una prenotazione del sito confermata, due invii automatici attivi, motore caldo
async function base() {
  const e = await H.newEnv({ legacyRows: [HDR] });
  H.setFeed('bookingTorre', [H.bookingEv('b1', '2026-10-05', '2026-10-08'), H.bookingEv('b2', '2026-11-19', '2026-11-22')]);
  H.setFeed('airbnbCorte', [H.airbnbEv('a1', '2026-10-10', '2026-10-12', 'HMSEDESZCW')]);
  await H.runGas(e.gas, 'setup');
  eq((await H.adminApi('msg_auto_save', { regole: [{ nome: 'Benvenuto', tpl: 'benvenuto', base: 'conferma', attiva: true }, { nome: 'Due giorni prima', tpl: 'benvenuto', base: 'arrivo', giorni: -2, ora: '10:00', attiva: true }] })).status, 200);
  const c = await checkout({ da: '2026-12-10', a: '2026-12-13' }); eq(c.status, 200, JSON.stringify(c.body));
  await H.webhook('checkout.session.completed', H.paidSession(c.body.code));
  await H.sync();                                                                     // giro completo forzato: tutto scaricato
  return Object.assign(e, { code: c.body.code });
}
// n giri automatici a distanza `passo`: per ciascuno comandi, giro tranquillo sì/no e risposta
async function giri(n, passo) {
  const out = [];
  for (let i = 0; i < n; i++) { clock.advance(passo); const { r, n: c } = await conta(rapida); eq(r.status, 200, JSON.stringify(r.body)); out.push({ c, q: !!r.body.run.tranquilla, body: r.body }); }
  return out;
}
const somma = l => l.reduce((s, x) => s + x.c, 0);

test('K1 consumo della sincronizzazione automatica (ogni 5 minuti, senza force) sotto le soglie: giro tranquillo, giro completo, un\'ora intera', async () => {
  await base();
  const L = await giri(24, 5 * MIN);                                                   // due ore
  const q = L.filter(x => x.q), f = L.filter(x => !x.q), agg = f.filter(x => x.body.run.feeds > 0);
  assert(q.length >= 10, 'giri tranquilli: ' + q.length);
  for (const x of q) assert(x.c <= SOGLIA.tranquillo, 'giro tranquillo: ' + x.c + ' comandi (soglia ' + SOGLIA.tranquillo + ')');
  for (const x of f) assert(x.c <= SOGLIA.conAggiornamento, 'giro completo: ' + x.c + ' comandi (soglia ' + SOGLIA.conAggiornamento + ')');
  const ora = somma(L.slice(12));
  assert(ora <= SOGLIA.ora, 'un\'ora: ' + ora + ' comandi (soglia ' + SOGLIA.ora + ', ' + Math.round(ora * 720 / 1000) + 'k al mese)');
  console.log('      comandi: tranquillo ' + Math.max(...q.map(x => x.c)) + ', completo con aggiornamento ' + Math.min(...agg.map(x => x.c)) + '-' + Math.max(...agg.map(x => x.c)) + ', un\'ora ' + ora + ' (≈' + Math.round(ora * 720 / 1000) + 'k comandi al mese di sola sincronizzazione)');
  // giri a 4 minuti e 58 secondi (i trigger di Apps Script non sono precisi): al decimo minuto feed e registro non sono ancora da riscaricare
  const M = await giri(24, 5 * MIN - 2000), g = M.filter(x => !x.q && !(x.body.run.feeds > 0));
  assert(g.length > 0, 'nel ritmo a 4:58 c\'è anche il giro completo senza niente da riscaricare');
  for (const x of g) assert(x.c <= SOGLIA.completo, 'giro completo senza aggiornamenti: ' + x.c + ' comandi (soglia ' + SOGLIA.completo + ')');
  const ora2 = somma(M.slice(12)); assert(ora2 <= SOGLIA.ora, 'un\'ora a 4:58: ' + ora2 + ' comandi');
  console.log('      ritmo 4:58: completo senza aggiornamenti ' + Math.max(...g.map(x => x.c)) + ', un\'ora ' + ora2);
});

test('K2 giro tranquillo = stessa risposta del giro completo (feed con eventi, registro, coda, appartamenti); `run` con gli stessi campi', async () => {
  await base();
  clock.advance(5 * MIN);
  const a = await conta(rapida); assert(a.r.body.run.tranquilla, 'a 5 minuti da un giro completo il giro è tranquillo'); eq(a.n, 2);
  kv.exec(['DEL', 'sync:quiet']);                                                      // stesso istante, ma senza finestra: giro completo
  const b = (await rapida()).body; assert(!b.run.tranquilla);
  const pick = s => ({ ok: s.ok, tz: s.tz, apts: s.apts, feeds: s.feeds, registry: s.registry, outbox: s.outbox, thresholds: s.thresholds });
  eq(pick(a.r.body), pick(b), 'stato identico');
  assert(a.r.body.feeds.some(x => x.events && x.events.length), 'con gli eventi dei feed (events:true), come li legge lo script del foglio');
  eq(Object.keys(a.r.body).sort(), Object.keys(b).sort(), 'stessi campi');
  eq(Object.assign({}, a.r.body.run, { tranquilla: undefined }), Object.assign({}, b.run, { tranquilla: undefined }), 'run come un giro senza niente da riscaricare');
  eq(a.r.body.feeds.map(x => x.health).concat(a.r.body.registry.health), ['OK', 'OK', 'OK', 'OK', 'OK']);
  const c = (await H.api('sync', { feeds: true, registry: false }, { headers: H.machine() })).body;       // senza events: niente eventi, come prima
  assert(c.feeds.every(x => x.events === undefined));
});

test('K3 quando NON c\'è giro tranquillo: force, drain, Gestione, prenotazione nuova, configurazione cambiata, feed giù, coda del foglio, KV giù (500, mai «nessun dato»)', async () => {
  const { gas } = await base();
  const tranq = async (body, opts) => !!(await H.api('sync', body, opts || { headers: H.machine() })).body.run.tranquilla;
  clock.advance(5 * MIN);
  eq(await tranq({ registry: true, force: true, drain: true }), false, 'chiamata finale dello script (il foglio ha dati nuovi): completa');
  eq(await tranq({ drain: true }), false, 'coda da svuotare: completa');
  eq(!!(await H.adminApi('sync', {})).body.run.tranquilla, false, '«Sincronizza ora» in Gestione: completa');
  eq(await tranq({ feeds: true, registry: false, events: true }), true, 'dopo tutto questo, il giro automatico è tranquillo');
  // prenotazione nuova (checkout in corso): il giro dopo è completo
  const c = await checkout(); eq(c.status, 200);
  eq(await tranq({ feeds: true, registry: false, events: true }), false, 'prenotazioni cambiate: completo');
  eq(await tranq({ feeds: true, registry: false, events: true }), true, 'e poi di nuovo tranquillo');
  // configurazione cambiata (un nome di appartamento): completo, con il nome nuovo
  const cf = JSON.parse(kv.exec(['GET', 'cfg'])); cf.apts[0].nome = 'Torre (nuovo nome)'; kv.exec(['SET', 'cfg', JSON.stringify(cf)]);
  const r = (await rapida()).body; assert(!r.run.tranquilla, 'configurazione cambiata: completo'); eq(r.apts[0].nome, 'Torre (nuovo nome)');
  // feed giù: nessuna finestra finché non torna (i tentativi restano ogni 2 minuti, come prima)
  clock.advance(11 * MIN); H.breakFeed('bookingTorre', { status: 500 });
  let s = (await rapida()).body; assert(!s.run.tranquilla); eq(s.feeds.find(x => x.source === 'BOOKING' && x.apt === 'torre').error, 'HTTP_500');
  eq(kv.exec(['GET', 'sync:quiet']), null, 'finestra chiusa');
  clock.advance(3 * MIN); const n0 = H.feeds.get(H.FEED.bookingTorre).calls;
  s = (await rapida()).body; assert(!s.run.tranquilla); eq(H.feeds.get(H.FEED.bookingTorre).calls, n0 + 1, 'riprova il feed dopo 2 minuti');
  H.breakFeed('bookingTorre', { status: 200 }); clock.advance(3 * MIN);
  s = (await rapida()).body; eq(s.feeds.map(x => x.health), ['OK', 'OK', 'OK', 'OK'], 'feed tornato');
  // il feed tornato è sfasato rispetto agli altri (scaricati 6 minuti prima): al primo aggiornamento si riallineano e tornano i giri tranquilli
  let k = 0; for (; k < 4; k++) { clock.advance(5 * MIN); if (await tranq({ feeds: true, registry: false, events: true })) break; }
  assert(k < 4, 'feed tornato: di nuovo tranquillo entro 20 minuti');
  s = (await rapida()).body; eq(new Set(s.feeds.map(x => x.lastSuccess)).size, 1, 'feed riallineati (stesso ultimo download)');
  // coda del foglio: una prenotazione confermata con il foglio giù va in coda e lo script lo deve sapere al giro dopo
  H.webapp.mode = 'down';
  const d = await checkout({ da: '2026-11-03', a: '2026-11-05', email: 'b@test.it', nome: 'Anna Verdi' }); await H.webhook('checkout.session.completed', H.paidSession(d.body.code));
  H.webapp.mode = 'ok';
  assert(kv.exec(['LLEN', 'outbox:sheet']) > 0, 'in coda'); eq(kv.exec(['GET', 'sync:quiet']), null, 'la coda chiude la finestra');
  s = (await rapida()).body; assert(!s.run.tranquilla); assert(s.outbox.pending > 0, 'lo script vede la coda');
  clock.advance(5 * MIN); eq(await tranq({ feeds: true, registry: false, events: true }), false, 'finché la coda non è vuota, sempre completo');
  await H.api('sync', { registry: true, force: true, drain: true }, { headers: H.machine() }); eq(kv.exec(['LLEN', 'outbox:sheet']), 0, 'coda svuotata');
  // KV giù: errore (500), mai una risposta vuota o vecchia
  clock.advance(5 * MIN); assert(kv.exec(['GET', 'sync:quiet']), 'finestra aperta');
  kv.fail = { status: 503, body: { error: 'KV giù' } };
  const z = await rapida(); eq(z.status, 500, 'KV giù: errore, non lo stato salvato né «nessun dato»'); assert(!z.body.feeds);
  kv.fail = null;
  eq((await rapida()).status, 200, 'KV tornato');
  void gas;
});

test('K4 nella finestra tranquilla la rete di sicurezza dei pagamenti c\'è (webhook perso); il benvenuto parte al giro completo dopo; il messaggio programmato entro 10 minuti', async () => {
  await base();
  const c = await checkout(); const code = c.body.code;
  global.__stripeState[bk(code).sessione] = { paid: true };                            // pagata, ma il webhook non arriva
  clock.advance(1 * MIN); let s = (await rapida()).body; assert(!s.run.tranquilla, 'checkout nuovo: completo'); eq(s.pagamenti.controllate, 0, 'troppo presto');
  clock.advance(5 * MIN); s = (await rapida()).body;
  assert(s.run.tranquilla, 'giro tranquillo'); eq([s.pagamenti.controllate, s.pagamenti.recuperate], [1, 1], 'confermata dal controllo su Stripe anche nel giro tranquillo');
  eq(bk(code).stato, 'confermata');
  eq((await thread(code)).messaggi.length, 0, 'il benvenuto non è ancora partito');
  clock.advance(5 * MIN); s = (await rapida()).body; assert(!s.run.tranquilla, 'prenotazioni cambiate: completo');
  eq((await thread(code)).messaggi.length, 1, 'benvenuto partito al giro dopo (5 minuti)');
  // messaggio «due giorni prima alle 10:00» (Trento) per l'arrivo del 20/10: 18/10 alle 08:00 UTC; giri ogni 5 minuti
  clock.set('2026-10-18T07:41:00Z'); await H.sync();
  const L = []; let partito = null;
  for (let i = 0; i < 8 && !partito; i++) { clock.advance(5 * MIN); const r = (await rapida()).body; L.push(r.run.tranquilla ? 'T' : 'C'); if ((await thread(code)).messaggi.length > 1) partito = clock.now(); }
  assert(partito, 'partito: ' + L.join(''));
  const ritardo = (partito - Date.parse('2026-10-18T08:00:00Z')) / MIN;
  assert(ritardo >= 0 && ritardo <= 10.5, 'partito ' + ritardo.toFixed(1) + ' minuti dopo l\'orario (al più 10): ' + L.join(''));
});

test('K5 feed e registro aggiornati come prima con i giri ogni 5 minuti (al più ogni 15 minuti, mai «in ritardo»), anche con i giri tranquilli', async () => {
  await base();
  const f0 = fetches(), e0 = letture();
  for (const passo of [5 * MIN, 5 * MIN - 2000, 5 * MIN + 20000]) {
    const L = await giri(18, passo);
    for (const x of L) {
      eq(x.body.feeds.map(f => f.health).concat(x.body.registry.health), ['OK', 'OK', 'OK', 'OK', 'OK'], 'sempre freschi');
      const t = Date.parse(x.body.now), ages = x.body.feeds.map(f => (t - Date.parse(f.lastSuccess)) / MIN).concat((t - Date.parse(x.body.registry.lastSuccess)) / MIN);
      assert(Math.max(...ages) <= 16, 'dati di al più 15 minuti: ' + ages.map(a => a.toFixed(1)).join(' '));
    }
  }
  const ore = (18 * 15 * MIN + 18 * 15000) / 3600e3;
  assert((fetches() - f0) / 4 >= ore * 4 - 1, 'ogni feed scaricato almeno 4 volte l\'ora: ' + (fetches() - f0) / 4);
  assert(letture() - e0 >= ore * 4 - 1, 'registro letto almeno 4 volte l\'ora: ' + (letture() - e0));
});

test('K6 visitatori che aprono un calendario tra un giro e l\'altro (rinfrescano i feed di un solo appartamento): scadenze riallineate, consumo sotto soglia', async () => {
  await base();
  // caso sfavorevole: giri ogni 4:58 (al decimo minuto i feed non sono ancora scaduti) e un visitatore 30 secondi dopo ogni giro, che trova
  // scaduti i feed del suo appartamento e li riscarica da solo. Senza riallineamento i giri tranquilli quasi spariscono (CRCCRCC…).
  const L = [];
  for (let i = 0; i < 24; i++) {
    clock.advance(30000); eq((await H.busy(i % 2 ? 'torre' : 'corte')).status, 200);
    clock.advance(5 * MIN - 32000); const { r, n } = await conta(rapida); L.push({ c: n, q: !!r.body.run.tranquilla });
    eq(r.body.feeds.map(f => f.health).concat(r.body.registry.health), ['OK', 'OK', 'OK', 'OK', 'OK']);
  }
  const q = L.slice(12).filter(x => x.q).length, ora = somma(L.slice(12));
  assert(q >= 4, 'giri tranquilli nella seconda ora: ' + q + ' (' + L.map(x => x.q ? 'T' : 'C').join('') + ')');
  assert(ora <= SOGLIA.ora, 'un\'ora: ' + ora + ' comandi');
  console.log('      con i visitatori: ' + L.map(x => x.q ? 'T' : 'C').join('') + ', un\'ora ' + ora + ' comandi di sincronizzazione');
});

/* ===================== esecuzione ===================== */
(async () => {
  const only = process.argv[2]; let pass = 0, fail = 0; const t0 = process.hrtime.bigint();
  for (const t of tests) {
    if (only && !t.n.startsWith(only)) continue;
    try { await t.f(); console.log('  ✔ ' + t.n); pass++; }
    catch (e) { console.log('  ✘ ' + t.n + '\n      → ' + String(e.stack || e.message).split('\n').slice(0, only ? 30 : 4).join('\n        ')); fail++; }
    finally { kv.after = null; kv.fail = null; }
  }
  console.log('\n' + pass + ' ok, ' + fail + ' falliti  (' + (Number(process.hrtime.bigint() - t0) / 1e9).toFixed(1) + ' s)'); process.exit(fail ? 1 : 0);
})();
