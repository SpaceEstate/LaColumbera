const c=require('crypto'),{put,del}=require('@vercel/blob');
const KU=(process.env.KV_REST_API_URL||process.env.UPSTASH_REDIS_REST_URL||'').replace(/\/+$/,''),KT=process.env.KV_REST_API_TOKEN||process.env.UPSTASH_REDIS_REST_TOKEN;
// KV: un errore NON è mai "nessun dato". Prima una risposta di errore di Upstash (limite richieste, token…) veniva letta come chiave vuota:
// prenotazioni del sito, blocchi manuali e chiusure "sparivano" e il calendario mostrava date libere.
const kvReq=async(path,body)=>{if(!KU||!KT)throw new Error('KV non configurato');const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),7000);
 try{const r=await fetch(KU+path,{method:'POST',headers:{Authorization:'Bearer '+KT,'Content-Type':'application/json'},body:JSON.stringify(body),signal:ctl.signal});
  let j;try{j=await r.json()}catch{throw new Error('KV: risposta non valida (HTTP '+r.status+')')}
  if(!r.ok||(j&&!Array.isArray(j)&&j.error))throw new Error('KV: '+((j&&j.error)||('HTTP '+r.status)));return j}
 finally{clearTimeout(t)}};
const kv=async(...a)=>(await kvReq('',a)).result;
const kvp=async cmds=>(await kvReq('/pipeline',cmds)).map(x=>{if(x.error)throw new Error('KV: '+x.error);return x.result});
const jg=async k=>JSON.parse(await kv('GET',k)||'null');
const sha=s=>c.createHash('sha256').update(String(s)).digest();
const eq=(x,y)=>c.timingSafeEqual(sha(x),sha(y));
const S=()=>process.env.SESSION_SECRET||process.env.ADMIN_PASSWORD||'';
const sign=p=>p+'.'+c.createHmac('sha256',S()).update(p).digest('hex');
const auth=r=>{const t=r.headers.authorization||'',p=t.split('.')[0];return !!S()&&+p>Date.now()&&eq(t,sign(p))};
// Campi di contenuto aggiunti dopo il primo salvataggio dal pannello (servizi, testo di approfondimento, CIN, CIPAT): finché il titolare non li salva
// (cfg senza quel campo) valgono quelli di data/default.json, così il sito li mostra subito senza sovrascrivere i testi che ha già modificato.
// require statico: Vercel include sicuramente il file nella funzione.
// I codici (CIN, CIPAT) valgono anche se il campo salvato è vuoto: sono obbligatori negli annunci, un campo lasciato vuoto per sbaglio non deve farli sparire dal sito.
const DEF=require('../data/default.json'),FILL=['servizi','dettagli','cin','cipat'],CODICI=new Set(['cin','cipat']);
const withDefaults=c=>{if(!c||!Array.isArray(c.apts))return c;const d=new Map((DEF.apts||[]).map(p=>[p.id,p]));
 return{...c,apts:c.apts.map(p=>{const q=d.get(p.id);if(!q)return p;const o={...p};for(const k of FILL)if((o[k]===undefined||(CODICI.has(k)&&String(o[k]).trim()===''))&&q[k]!==undefined)o[k]=q[k];return o})}};
const cfgDa=async(raw,r)=>withDefaults(JSON.parse(raw||'null')||await(await fetch('https://'+r.headers.host+'/data/default.json')).json());      // raw: valore della chiave cfg già letto (sync: MGET)
const cfg=async r=>cfgDa(await kv('GET','cfg'),r);
// CIPAT della struttura (lo stesso usato per l'ISTAT, variabile ISTAT_CIPAT): è un codice che per legge compare negli annunci, quindi può essere pubblico. Solo se ha la forma giusta.
// configurazione pubblica ed eventi del sito: uguali per tutti, in cache sulla rete di Vercel per 60 s (pagine più rapide, meno letture su KV).
// Dopo un salvataggio il sito si aggiorna entro circa un minuto. La Gestione legge con &v=<ora> e vede sempre i dati appena salvati.
const CACHE_PUB='public, s-maxage=60, stale-while-revalidate=300';
const cipatPub=()=>{const v=String(process.env.ISTAT_CIPAT||'').trim();return /^[A-Za-z0-9-]{16}$/.test(v)?v:''};
const AV=require('./_avail.js'),days=AV.rangeDays,addDays=AV.addDays,todayRome=AV.todayRome;
// Motore unico di disponibilità: tutta la logica "busy" (iCal, foglio, sito, hold, blocchi) vive in _avail.js
const E=AV.makeEngine({kv,kvp,fetch:(...a)=>fetch(...a),env:process.env});
// Accesso degli ospiti alla prenotazione: basta il codice (lungo e casuale per il sito, numero del portale per Booking/Airbnb), poi un token di sessione;
// il link della mail porta un token segreto. Limiti di frequenza su KV (api/_accesso.js)
const {makeAccess,maskEmail,newBookingCode}=require('./_accesso.js'),ACC=makeAccess({kv,kvp});
const deny=(res,r)=>{if(r.retryAfter)res.setHeader('Retry-After',String(r.retryAfter));return res.status(r.status).json(r.body)};
// La Guest Card restituita all'ospite: solo ciò che serve a mostrarla (niente risposta grezza del sistema TGC, email mascherata)
const cardOut=k=>k?{gc_id:k.gc_id||'',stato:k.stato||'',valid_from:k.valid_from,valid_to:k.valid_to,ospiti:k.ospiti,email:maskEmail(k.email)}:null;
// Azioni che accettano un corpo grande (solo admin): per tutte le altre il corpo oltre 20 KB è rifiutato
const BIG_BODY=new Set(['save','up','msg_tpl_save','msg_tpl_auto_save','ricevuta_invia']);
const np=(p,d)=>{if(p.prices&&p.prices[d]!=null)return +p.prices[d];const x=(p.periodi||[]).find(q=>d>=q.da&&d<=q.a);return+(x?x.prezzo:p.base)};
// supplemento a notte per gli ospiti oltre quelli inclusi, a scaglioni: extraSteps[0] = 1° ospite extra, [1] = 2°, ... (l'ultimo valore vale anche per i successivi)
const sup=(p,n)=>{const k=Math.max(0,n-(p.inclusi||1)),st=(p.extraSteps&&p.extraSteps.length)?p.extraSteps:[+p.extra||0];let s=0;for(let i=0;i<k;i++)s+=+st[Math.min(i,st.length-1)]||0;return s};
// notti minime: vale la regola del periodo che contiene la data di arrivo, altrimenti il minimo generale
const minFor=(p,da)=>{const r=(p.minPeriodi||[]).find(q=>q.da&&q.a&&da>=q.da&&da<=q.a);return+(r?r.min:p.min)||1};
const F2=s=>{const m=/(\d{4})-(\d\d)-(\d\d)/.exec(s);return m?m[3]+'/'+m[2]+'/'+m[1]:s};
const APT_LABEL={torre:'La Columbera - Torre, Appartamento con 2 camere da letto',corte:'La Columbera - Corte, Appartamento con 1 camere da letto'};
// Ospiti di una prenotazione: adulti (pagano) e bambini sotto i 4 anni (gratis: non contano per il supplemento degli ospiti in più, ma sono persone
// in casa e contano per il massimo dell'appartamento). Le pagine di prima mandano solo «ospiti»: valgono tutti come adulti.
const intero=(v,d)=>{const n=Math.floor(Number(v));return Number.isFinite(n)?n:d};
const ospitiDi=(p,b)=>{const ad=Math.min(Math.max(intero(b.adulti!=null?b.adulti:b.ospiti,1),1),p.max),bam=Math.min(Math.max(intero(b.bambini,0),0),p.max-ad);return{adulti:ad,bambini:bam,ospiti:ad+bam}};
const ospitiTxt=o=>o.bambini?o.adulti+(o.adulti===1?' adulto':' adulti')+' + '+o.bambini+(o.bambini===1?' bambino':' bambini')+' sotto i 4 anni':o.ospiti+(o.ospiti===1?' ospite':' ospiti');
// Chiave pubblicabile di Stripe (pk_live_… / pk_test_…, variabile STRIPE_PUBLISHABLE_KEY): con questa i campi della carta compaiono nella pagina
// prenota.html, con lo stile del sito. Senza, con un formato sbagliato o di tipo diverso dalla chiave segreta (prova con reale: il pagamento non
// partirebbe) si paga sulla pagina di Stripe, come prima. stato: ok | manca | formato | tipo (lo mostra Gestione → Sito → Sistema).
const stripePk=()=>{const pk=String(process.env.STRIPE_PUBLISHABLE_KEY||'').trim(),tipo=k=>(/^[spr]k_(live|test)/.exec(k)||[])[1]||'';
 if(!pk)return{pk:'',stato:'manca'};if(!/^pk_(live|test)_\w+$/.test(pk))return{pk:'',stato:'formato'};
 const ts=tipo(String(process.env.STRIPE_SECRET_KEY||'').trim());return ts&&ts!==tipo(pk)?{pk:'',stato:'tipo'}:{pk,stato:'ok'}};

// Messaggio al cliente (409) quando il preavviso minimo non è rispettato: la regola, il primo arrivo prenotabile e come ottenere un arrivo più vicino
const fmtLong=s=>{try{const m=/^(\d{4})-(\d\d)-(\d\d)$/.exec(s),t=new Date(Date.UTC(+m[1],+m[2]-1,+m[3])).toLocaleDateString('it-IT',{weekday:'long',day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});return t}catch{return F2(s)}};
const noticeBody=(nt,nowMs)=>{const first=AV.minCheckinDate(nowMs,nt);
 return{err:(nt.giorni>0?'Preavviso minimo non rispettato: le prenotazioni online richiedono almeno '+nt.giorni+(nt.giorni===1?' giorno':' giorni')+' di anticipo sul check-in (ore '+nt.ora+').':'La data di arrivo scelta non è più prenotabile.')+' Il primo arrivo prenotabile è '+fmtLong(first)+'. Per arrivi più vicini scrivici a lacolumbera@gmail.com o chiamaci al +39 351 704 3594.',code:'PREAVVISO_INSUFFICIENTE',giorni:nt.giorni,ora:nt.ora,primoArrivo:first}};

// ---- Area clienti: il soggiorno dell'ospite ----
// Solo ciò che serve alla pagina dell'ospite: niente nome, email o telefono. Le informazioni per l'ospite e quelle riservate (Wi-Fi…) non stanno
// nella configurazione pubblica (a=cfg): arrivano solo qui, a chi ha il codice; quelle riservate solo da `infoGiorni` giorni prima dell'arrivo
// fino al giorno della partenza. Il codice della cassetta delle chiavi solo dopo il check-in online fatto con il codice di QUESTA prenotazione
// (imposta pagata, api/_checkin.js) e negli stessi giorni delle informazioni riservate; prima, se il check-in è fatto, solo il giorno da cui compare.
const RE_HHMM=/^([01]\d|2[0-3]):[0-5]\d$/,PORTALI={booking:'Booking.com',airbnb:'Airbnb'};
const infoGiorni=c=>{const n=Number(c.infoGiorni);return Number.isInteger(n)&&n>=0&&n<=30?n:2};
// numero WhatsApp del titolare (solo cifre, con prefisso): non impostato = il telefono pubblicato sul sito; vuoto = non mostrare
const waNum=c=>c.whatsapp===undefined?'393517043594':String(c.whatsapp||'').replace(/\D/g,'').replace(/^00/,'');
const soggiornoOut=(config,x,bk,ck)=>{
 const p=(config.apts||[]).find(q=>q.id===x.id)||{},oggi=todayRome(),dal=AV.isIso(x.da)?addDays(x.da,-infoGiorni(config)):'',vis=!!dal&&oggi>=dal&&oggi<=x.a,ris=String(p.infoRiservate||'').trim();
 const fatto=!!(ck&&ck.fatto),cas=fatto?require('./_checkin.js').codiceCassetta(p,x.id):'';
 const pagato=bk&&Date.parse(bk.confermata_il)?todayRome(Date.parse(bk.confermata_il)):'',ct=bk&&bk.conto&&Array.isArray(bk.conto.righe)?bk.conto:null;
 return{code:x.code,id:x.id,apt:{nome:String(p.nome||x.id),sotto:String(p.sotto||''),foto:String((p.foto||[])[0]||'')},da:x.da,a:x.a,notti:x.notti,ospiti:x.ospiti,bambini:+x.bambini||0,stato:x.stato,
  origine:x.origine||'',portale:PORTALI[x.origine]||'',
  orari:{checkin:AV.noticeSettings(config).ora,checkout:RE_HHMM.test(config.checkoutOra)?config.checkoutOra:''},
  pagamento:bk?{totale:+bk.totale||0,pagato:!!bk.pagamento,data:bk.pagamento?pagato:'',conto:ct?{righe:ct.righe.map(r=>({dal:String(r.dal||''),notti:+r.notti||0,prezzo:+r.prezzo||0})),supplemento:+ct.supplemento||0}:null}:null,
  annullo:bk?ANN.politica(bk,oggi):{possibile:false,entro:'',motivo:PORTALI[x.origine]?'portale':'stato'},      // fino a 7 giorni prima dell'arrivo (api/_annulla.js)
  info:{testo:String(p.infoOspiti||''),riservate:vis?ris:'',riservateDal:ris&&!vis&&dal&&oggi<dal?dal:''},
  checkin:fatto?{fatto:true,il:ck.il||''}:{fatto:false},
  cassetta:cas&&vis?{codice:cas}:cas&&dal&&oggi<dal?{dal}:null,
  contatti:{whatsapp:waNum(config)}}};

// ---- Registro prenotazioni (Google Sheet via Apps Script): upsert idempotente + coda di ripresa ----
const sheetUpsertBooking=b=>E.registerBooking(b);   // chiave FONTE|CODICE; se il foglio non risponde accoda (mai perdere una conferma)
const sheetAppend=sheetUpsertBooking;                // nome storico, per compatibilità
const findBooking=(config,code)=>E.findByCode(config,code);

// ---- Trentino Guest Card: doc ufficiale rev.11 (03/2026) — autenticazione OAuth Bearer Token (pag.17-20) ----
// baseUrl test: https://demoricettivo.hi-logic.it · produzione: https://ricettivo.guestcard.info
//
// PERCORSO ATTIVO: OAuth Bearer Token. Le credenziali di produzione inviate da Trentino Marketing
// (PMS_Lacolumbera + GUID) sono client_id / client_secret OAuth: NON funzionano come Basic Auth diretta
// sulle API (davano 401 "invalid PMS"), vanno usate solo per scambio code e refresh del token.
// Env su Vercel: TGC_OAUTH_CLIENT_ID, TGC_OAUTH_CLIENT_SECRET, TGC_REDIRECT_URI, TGC_CARD_TYPE_ID,
// TGC_BASE_URL (opzionale, default produzione). TGC_BASIC_USER/PASS e TGC_USERNAME/PASSWORD NON servono più:
// username e password della struttura si digitano sulla pagina di login di Trentino Marketing, non nel codice.
// Flusso: admin clicca "Autorizza" (gc_oauth_start) → login struttura su ricettivo.guestcard.info → redirect
// a TGC_REDIRECT_URI (la home del sito) con code+state → la home inoltra in automatico a gc_oauth_callback →
// code scambiato per Token+RefreshToken, salvati su KV →
// tgcCall usa "Bearer" su /ws/Pms/... e rinnova da solo il Token quando scade. Se il RefreshToken scade o
// viene revocato basta rifare "Autorizza" una volta dal pannello admin.
const TGC_BASE=(process.env.TGC_BASE_URL||'https://ricettivo.guestcard.info').replace(/\/+$/,'');
// Le card demo e quelle di produzione sono salvate con chiavi diverse: una card di prova non blocca mai l'emissione reale per lo stesso codice.
const GCK=code=>(/demoricettivo|hi-logic/i.test(TGC_BASE)?'gc:demo:':'gc:')+code;
const ymd=s=>String(s).replace(/-/g,'');
const tgcOauthBasic=()=>{
 if(!process.env.TGC_OAUTH_CLIENT_ID||!process.env.TGC_OAUTH_CLIENT_SECRET)throw new Error('Mancano TGC_OAUTH_CLIENT_ID/TGC_OAUTH_CLIENT_SECRET su Vercel');
 return 'Basic '+Buffer.from(process.env.TGC_OAUTH_CLIENT_ID+':'+process.env.TGC_OAUTH_CLIENT_SECRET).toString('base64')};

// Scambia il "code" ricevuto dal redirect di login per Token + RefreshToken.
// Se viene passato "diag" lo riempie con i dettagli della chiamata (il secret NON viene mai mostrato:
// solo lunghezza e controlli di formato), così quando Trentino Marketing rifiuta lo scambio la pagina di
// callback mostra esattamente cosa è successo.
async function tgcExchangeCode(code,diag){
 const endpoint='/ws/oauth/access_token_pms.ashx',cid=process.env.TGC_OAUTH_CLIENT_ID||'',sec=process.env.TGC_OAUTH_CLIENT_SECRET||'';
 if(diag)Object.assign(diag,{ambienteVercel:process.env.VERCEL_ENV||'(non su Vercel)',base:TGC_BASE,endpoint,clientId:cid,clientIdSpaziAiBordi:cid!==cid.trim(),secretLen:sec.length,secretSpaziAiBordi:sec!==sec.trim(),secretApici:/^["']|["']$/.test(sec),codeLen:String(code).length,redirectUri:process.env.TGC_REDIRECT_URI||''});
 const t0=Date.now();
 const r=await fetch(TGC_BASE+endpoint+'?code='+encodeURIComponent(code),{headers:{Authorization:tgcOauthBasic()}});
 const txt=await r.text();let j;try{j=JSON.parse(txt)}catch{j={raw:txt}}
 if(diag)Object.assign(diag,{ms:Date.now()-t0,status:r.status,contentType:r.headers.get('content-type')||'',wwwAuthenticate:r.headers.get('www-authenticate')||'',body:txt.slice(0,300)});
 if(!r.ok||!j.Token)throw new Error(j.message||('HTTP '+r.status+' '+txt.slice(0,200)));
 return j}

// Rinnova un Token scaduto usando il RefreshToken salvato (il RefreshToken cambia a ogni refresh: va sempre risalvato)
async function tgcRefreshToken(refreshToken){
 const fd=new FormData();fd.set('refreshToken',refreshToken);
 const r=await fetch(TGC_BASE+'/ws/oauth/refresh_token.ashx',{method:'POST',headers:{Authorization:tgcOauthBasic()},body:fd});
 const txt=await r.text();let j;try{j=JSON.parse(txt)}catch{j={raw:txt}}
 if(!r.ok||!j.Token)throw new Error(j.message||('HTTP '+r.status+' '+txt.slice(0,200)));
 return j}

// Ritorna un Bearer Token valido; lo rinnova se scaduto/vicino alla scadenza (margine 60s) o se force=true.
// Se un'altra richiesta ha già rinnovato nel frattempo (RefreshToken monouso) usa il token più recente su KV.
async function tgcGetToken(force){
 let t=await jg('tgc:oauth:token');
 if(!t||!t.RefreshToken)throw new Error('Guest Card non ancora autorizzata: in admin clicca "Autorizza Trentino Guest Card"');
 if(force||!(Date.parse(t.expiresAt)>Date.now()+6e4)){
  try{
   const fresh=await tgcRefreshToken(t.RefreshToken);
   t={Token:fresh.Token,RefreshToken:fresh.RefreshToken,expiresAt:fresh.expiresAt};
   await kv('SET','tgc:oauth:token',JSON.stringify(t))}
  catch(e){
   const cur=await jg('tgc:oauth:token');
   if(cur&&cur.RefreshToken&&cur.RefreshToken!==t.RefreshToken)t=cur;
   else throw new Error('Autorizzazione Guest Card scaduta o revocata: in admin clicca "Autorizza Trentino Guest Card" ('+e.message+')')}}
 return t.Token}

// Chiamata generica autenticata Bearer verso /ws/Pms/... (niente più username/password nei parametri, doc pag.19).
// Se il server risponde 401 rinnova il token e ripete una sola volta.
async function tgcCall(path,{method='GET',form}={}){
 const once=async tok=>{
  const opt={method,headers:{Authorization:'Bearer '+tok}};
  if(form){const fd=new FormData();for(const k in form)if(form[k]!=null)fd.set(k,String(form[k]));opt.body=fd}
  const r=await fetch(TGC_BASE+'/ws/Pms/'+path,opt);
  const txt=await r.text();let j;try{j=JSON.parse(txt)}catch{j={raw:txt}}
  return{r,j,txt}};
 let x=await once(await tgcGetToken());
 if(x.r.status===401)x=await once(await tgcGetToken(true));
 const{r,j,txt}=x;
 if(!r.ok||j.esito===false)throw new Error((j.motivo||[]).join(', ')||j.message||('HTTP '+r.status+' '+txt.slice(0,200)));
 if(j.raw!==undefined)throw new Error('Risposta non valida da Trentino Guest Card: '+txt.slice(0,200));
 return j}

// Emissione essenziale (opzione consigliata dal doc, pag.5) via Bearer
async function emettiGuestCardTGC({dal,al,email,personeMax,codice}){
 return tgcCall('EmissioneEssenzialeCard.ashx',{method:'POST',form:{
  idTipologiaCard:process.env.TGC_CARD_TYPE_ID,dal:ymd(dal),al:ymd(al),Email:email,PersoneMax:personeMax,
  IdAttributo:process.env.TGC_ATTRIBUTO_ID||null,
  ExtraSftAlbergatori:codice?String(codice).slice(0,36):null}})}

// ---- Email (Gmail SMTP). Ritorna true=inviata, false=errore, null=non configurata (il webhook riprova solo se false) ----
const sendMail=async(to,subject,html,opts={})=>{if(!process.env.GMAIL_USER||!process.env.GMAIL_APP_PASSWORD)return null;
 try{const nodemailer=require('nodemailer'),t=nodemailer.createTransport({service:'gmail',auth:{user:process.env.GMAIL_USER,pass:process.env.GMAIL_APP_PASSWORD}});
  await t.sendMail({from:'"La Columbera" <'+process.env.GMAIL_USER+'>',to,subject,html,...(opts.text?{text:opts.text}:{}),...(opts.replyTo?{replyTo:opts.replyTo}:{}),...(opts.attachments?{attachments:opts.attachments}:{})});return true}
 catch(e){console.error('sendMail:',e.message);return false}};

// ---- Avvisi al titolare sulla sincronizzazione ----
// Un appartamento "non verificabile" ferma le prenotazioni dal sito (scelta voluta: meglio fermarsi che mostrare date sbagliate), ma il titolare
// deve saperlo senza aprire il pannello: una mail per episodio, un promemoria ogni 6 ore finché dura, una mail quando torna tutto a posto.
// Stato per appartamento in KV (alert:nv:<apt>); la mail conta come inviata solo se l'invio riesce, altrimenti si riprova al giro successivo.
const OWNER_EMAIL=process.env.OWNER_EMAIL||'patrick.comper@yahoo.com',REPLY_TO=process.env.REPLY_TO||'lacolumbera@gmail.com',ALERT_REMIND_MS=6*3600e3;      // REPLY_TO: a chi risponde l'ospite alla conferma (predefinito: l'indirizzo pubblicato sul sito)
const hx=v=>String(v==null?'':v).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
// st: dati già letti dal giro (E.syncRun, con le chiavi alert:nv:<apt>). Se nessun appartamento è «non verificabile» e nessun avviso è aperto
// non c'è niente da mandare né da scrivere: si esce senza comandi su KV. Altrimenti (o con un dubbio) il controllo di sempre, con il lock.
async function syncAlerts(config,req,st){
 if(st){let fare=false;const t=Date.now();
  try{for(const p of config.apts||[]){const s0=JSON.parse(st.extra['alert:nv:'+p.id]||'null')||{open:false};
   if(E.aptStatus(config,st,p.id)==='unverifiable'?(!s0.open||t-(s0.last||0)>=ALERT_REMIND_MS):s0.open){fare=true;break}}}catch(e){fare=true}
  if(!fare)return}
 if((await kv('SET','alert:lock','1','NX','EX','60'))!=='OK')return;      // un solo controllo alla volta
 try{
  const site=process.env.SITE_URL||'https://'+req.headers.host;
  for(const p of config.apts||[]){
   const k='alert:nv:'+p.id,st=(await jg(k))||{open:false},nome=APT_LABEL[p.id]||p.nome||p.id,t=Date.now();
   let g;try{g=await E.guestBusy(config,p.id)}catch(e){g={status:'unverifiable',problems:[{code:'ERRORE_CONTROLLO',msg:String(e&&e.message||e).slice(0,120)}]}}
   const bad=g.status==='unverifiable',link=site+'/admin.html#sistema';
   if(bad&&(!st.open||t-(st.last||0)>=ALERT_REMIND_MS)){
    const motivi=(g.problems||[]).slice(0,6).map(x=>x.code+(x.feed?' · '+x.feed:'')+(x.msg?' · '+x.msg:''));
    const since=st.open?st.since:new Date().toISOString(),subj=(st.open?'⏰ Ancora non verificabile':'⚠️ Disponibilità non verificabile')+' · '+nome;
    const text='La disponibilità di "'+nome+'" non è verificabile'+(st.open?' dal '+since.slice(0,16).replace('T',' ')+' (UTC)':'')+'.\n\nFINCHÉ DURA, IL SITO NON ACCETTA PRENOTAZIONI per questo appartamento (le altre piattaforme non sono toccate).\n\nMotivi:\n'+(motivi.length?motivi.map(m=>'- '+m).join('\n'):'- non indicato')+'\n\nCosa fare: apri Gestione → Sito → Sistema ('+link+'), controlla quale calendario o il foglio non si aggiorna e premi «Sincronizza ora».\nRiceverai un promemoria ogni 6 ore e una mail quando tutto torna a posto.';
    const html='<p>'+hx(text).replace(/\n/g,'<br>')+'</p>';
    if((await sendMail(OWNER_EMAIL,subj,html,{text}))!==false)await kv('SET',k,JSON.stringify({open:true,since,last:t}));
   }else if(!bad&&st.open){
    const text='La disponibilità di "'+nome+'" è di nuovo verificabile (non verificabile dal '+String(st.since||'').slice(0,16).replace('T',' ')+' UTC). Il sito accetta di nuovo prenotazioni.\n\nControlla comunque: '+link;
    if((await sendMail(OWNER_EMAIL,'✅ Disponibilità ripristinata · '+nome,'<p>'+hx(text).replace(/\n/g,'<br>')+'</p>',{text}))!==false)await kv('SET',k,JSON.stringify({open:false}));
   }
  }
 }finally{await kv('DEL','alert:lock').catch(()=>{})}
}

// ---- Messaggi (area clienti ↔ Gestione), template, invii automatici e traduzione: api/_messaggi.js e api/_traduci.js ----
const TR=require('./_traduci.js').makeTraduci({env:process.env,fetch:(...a)=>fetch(...a),log:e=>E.log(e)});
const MSG=require('./_messaggi.js').makeMessaggi({kv,kvp,traduci:TR,sendMail,ownerEmail:OWNER_EMAIL,replyTo:REPLY_TO,issueToken:b=>ACC.issueForBooking(b,'mail'),mail:()=>require('./_mail.js'),log:e=>E.log(e),cancellaFoto:u=>del(u)});      // foto dei messaggi su Vercel Blob
const siteOf=req=>process.env.SITE_URL||'https://'+req.headers.host;
// ---- Annullamento con rimborso (api/_annulla.js) e ricevuta su richiesta (api/_ricevute.js) ----
const ANN=require('./_annulla.js').makeAnnulla({kv,E,stripe:()=>require('stripe')(process.env.STRIPE_SECRET_KEY),sendMail,ownerEmail:OWNER_EMAIL,replyTo:REPLY_TO,mail:()=>require('./_mail.js'),sheet:b=>sheetUpsertBooking(b),log:e=>E.log(e)});
const RIC=require('./_ricevute.js').makeRicevute({kv,sendMail,ownerEmail:OWNER_EMAIL,replyTo:REPLY_TO,mail:()=>require('./_mail.js'),maskEmail,log:e=>E.log(e)});
// ---- Check-in online fatto (api/_checkin.js): dal webhook di Stripe (stripe-webhook.js) e, come rete di sicurezza, dalla sincronizzazione ----
// prenotazioni per abbinare i check-in pagati senza numero (data di arrivo + appartamento): sito confermate e registro del foglio (Booking, Airbnb, manuali) non annullate
// Stripe da cui leggere i check-in: l'account dell'app Check-in se è un altro (STRIPE_CHECKIN_SECRET_KEY: chiave limitata, lettura delle Checkout
// Sessions), altrimenti quello del sito (stesso account). Il webhook dell'altro account: STRIPE_CHECKIN_WEBHOOK_SECRET (stripe-webhook.js).
const CK=require('./_checkin.js').makeCheckin({kv,stripe:()=>require('stripe')(process.env.STRIPE_CHECKIN_SECRET_KEY||process.env.STRIPE_SECRET_KEY),log:e=>E.log(e),
 prenotazioni:async()=>[...(await E.bkAll()).filter(b=>b.stato==='confermata').map(b=>({code:b.code,apt:b.id,da:b.da,notti:b.notti})),
  ...(await E.registryRows()).filter(r=>r.stato!=='ANNULLATA'&&r.apt).map(r=>({code:r.codice,apt:r.apt,da:r.checkin,notti:r.notti}))]});
const errOut=(res,e)=>{if(e&&e.status)return res.status(e.status).json(Object.assign({err:e.message},e.code?{code:e.code}:{}));throw e};
// si scrive solo alle prenotazioni del sito confermate: gli ospiti di Booking e Airbnb usano la chat della loro piattaforma
const chatOk=x=>!!x&&x.origine==='sito'&&x.stato==='confermata';
const msgErr=(res,e)=>{if(e&&e.status)return res.status(e.status).json({err:e.message});throw e};

// ---- Eventi automatici ----
// Fonte: guida eventi ufficiale VisitTrentino (il vecchio indirizzo /it/eventi non esiste più: dava 404).
// Se la pagina cambia struttura o non risponde si usa l'elenco fisso qui sotto, con link verificati.
const EV_HOME='https://www.visittrentino.info';
const EV_PAGE=EV_HOME+'/it/guida/cosa-fare/eventi';
const curated=()=>{const t=new Date(),Y=t.getUTCFullYear();const base=[      // [titolo, mese, giorno di inizio, giorni di durata, luogo, link]
 ['Trentodoc Festival',9,25,3,'Centro storico, Trento','https://www.trentodocfestival.it/'],
 ['Il Festival dello Sport di Trento',10,1,4,'Centro storico, Trento','https://www.ilfestivaldellosport.it/'],
 ['Mercatini di Natale di Trento',11,21,47,'Piazza Fiera & Piazza Cesare Battisti, Trento',EV_HOME+'/it/esperienze/natale-in-trentino'],
 ['Trento Film Festival',4,24,10,'Vari luoghi, Trento','https://trentofestival.it/'],
 ["Festival dell'Economia di Trento",5,20,4,'Centro storico, Trento','https://www.festivaleconomia.it/it'],
 ['Feste Vigiliane',6,20,7,'Centro storico, Trento','https://www.visittrento.it/it/eventi-festival/festival-grandi-eventi']];
 const iso2=d=>d.toISOString().slice(0,10),today=iso2(t);
 // un evento ancora in corso (es. i Mercatini di Natale a dicembre) resta quello di quest'anno; passato del tutto, si passa all'anno dopo
 return base.map(([title,mo,day,n,location,url])=>{const at=y=>{const d=new Date(Date.UTC(y,mo-1,day)),e=new Date(d);e.setUTCDate(e.getUTCDate()+n-1);return[iso2(d),iso2(e)]};
  let[d,e]=at(Y);if(e<today)[d,e]=at(Y+1);
  return{title,date:d,end:e,time:'',location,url,source:'VisitTrentino'}})};
const absUrl=u=>{u=String(u||'').trim();if(!u)return'';if(/^https?:\/\//i.test(u))return u;if(u[0]==='/')return EV_HOME+u;return'https://'+u};
const slug=s=>String(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
const decode=s=>String(s).replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#0?39;|&apos;/g,"'").replace(/&nbsp;/g,' ').replace(/&#(\d+);/g,(m,n)=>String.fromCharCode(+n)).replace(/&lt;/g,'<').replace(/&gt;/g,'>');
// Estrae gli eventi di Trento dall'HTML della guida: per ogni link evento cerca titolo (h2/h3), date e luogo vicini,
// e scarta le coppie in cui il titolo non corrisponde al link (evita link sbagliati).
function parseEventiHtml(html){
 const out=[],seen=new Set(),re=/href="((?:https?:\/\/www\.visittrentino\.info)?\/it\/guida\/cosa-fare\/eventi\/([a-z0-9\-_]+)_e_\d+)"/gi,hits=[];let m;
 while((m=re.exec(html)))hits.push({i:m.index,path:m[1],slug:m[2]});
 for(let k=0;k<hits.length;k++){const h=hits[k];if(seen.has(h.path))continue;
  const end=Math.min(hits[k+1]?hits[k+1].i:html.length,h.i+3500),win=html.slice(h.i,end);
  const tm=/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(win);if(!tm)continue;
  const title=decode(tm[1].replace(/<[^>]+>/g,'')).replace(/\s+/g,' ').trim();
  if(!title||slug(title).slice(0,10)!==h.slug.slice(0,10))continue;
  const txt=win.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi,'').replace(/<[^>]+>/g,'\n'),lines=decode(txt).split('\n').map(x=>x.trim()).filter(Boolean);
  const di=lines.findIndex(l=>/^\d{2}\/\d{2}\/\d{4}(\s*-\s*\d{2}\/\d{2}\/\d{4})?$/.test(l));if(di<1)continue;
  const dm=lines[di].match(/(\d{2})\/(\d{2})\/(\d{4})/g),conv=x=>x.slice(6)+'-'+x.slice(3,5)+'-'+x.slice(0,2);
  const loc=lines[di-1].replace(/\s*-\s*Una città da scoprire$/i,'');
  if(!/trento|povo|ravina|mattarello|villazzano|cadine|sardagna|bondone|piné|baselga/i.test(lines[di-1]))continue;
  seen.add(h.path);
  const start=conv(dm[0]),endD=dm[1]?conv(dm[1]):start;
  out.push({title,date:start,end:endD<start?start:endD,time:'',location:loc,url:absUrl(h.path),source:'VisitTrentino'})}
 return out}
// Al momento della risposta: gli eventi lunghi già iniziati (mostre di mesi, Mercatini di Natale) hanno come data oggi, non il giorno di inizio,
// così la pagina Eventi li mostra ancora; il giorno di inizio resta in «start» e quello di fine in «end» (l'area clienti cerca gli eventi
// in corso durante il soggiorno, non solo quelli che iniziano in quei giorni)
const evNorm=list=>{const today=new Date().toISOString().slice(0,10);
 return list.map(e=>{const end=e.end||e.date;return Object.assign({},e,{start:e.date,end,date:e.date<today&&end>=today?today:e.date})})};
// Le pagine della guida si leggono insieme (non una dopo l'altra) e con un tempo massimo; il risultato resta nel KV per 6 ore,
// così la pagina Eventi e l'area clienti non aspettano la lettura della guida a ogni visita. Se la guida non risponde vale
// l'ultimo elenco letto (fino a 2 giorni), altrimenti l'elenco fisso.
const EV_PAGES=[1,2,3,4,5,6],EV_KEY='events:feed',EV_TTL=6*36e5,EV_STALE=48*36e5;
const scrape=async()=>{
 const pages=await Promise.all(EV_PAGES.map(async pg=>{
  try{const r=await fetch(EV_PAGE+'?mode=list&page='+pg,{headers:{'User-Agent':'Mozilla/5.0 (compatible; LaColumberaBot/1.0)'},signal:AbortSignal.timeout(8000)});
   return r.ok?parseEventiHtml(await r.text()):[]}
  catch{return []}}));
 const out=[],seenU=new Set();
 for(const l of pages)for(const e of l)if(!seenU.has(e.url)){seenU.add(e.url);out.push(e)}
 return out};
const feed=async()=>{
 let c=null;try{c=await jg(EV_KEY)}catch{}
 const age=c&&Array.isArray(c.list)?Date.now()-(+c.ts||0):Infinity;
 if(age<EV_TTL&&c.list.length)return evNorm(c.list);
 let out=[];try{out=await scrape()}catch{}
 if(out.length){try{await kv('SET',EV_KEY,JSON.stringify({ts:Date.now(),list:out}))}catch{}return evNorm(out)}
 if(age<EV_STALE&&c.list.length)return evNorm(c.list);
 return evNorm(curated());
};

// ---- Luoghi di interesse e Convenzioni (dintorni.html, convenzioni.html): si modificano da Gestione → Sito → Luoghi e convenzioni ----
// Finché il titolare non li salva (campo assente nella configurazione) valgono quelli di js/dintorni.js. Si salva solo testo; i link solo http(s)
// o una pagina del sito, le foto solo dal sito (img/…) o caricate dalla Gestione (Vercel Blob): niente javascript:, niente immagini da siti terzi.
const RE_DLINK=/^(https?:\/\/[^\s"'<>]{3,400}|[a-z0-9][\w-]*\.html(#[\w-]+)?)$/i,RE_DIMG=/^(img\/[\w\-./]+\.(jpe?g|png|webp)|https:\/\/[\w-]+\.public\.blob\.vercel-storage\.com\/[\w\-./]+)$/i;
const dtx=(v,n)=>String(v==null?'':v).replace(/\s+/g,' ').trim().slice(0,n),dlink=v=>{v=String(v||'').trim();return RE_DLINK.test(v)?v:''},dimg=v=>{v=String(v||'').trim();return RE_DIMG.test(v)&&!v.includes('..')?v:''};
const dids=()=>{const seen=new Set();return(v,i)=>{const s=slug(v||'')||'voce-'+(i+1);let k=s,n=2;while(seen.has(k))k=s+'-'+n++;seen.add(k);return k}};      // id unici: servono alle prove e alle foto img/convenzioni/<id>.jpg
const luoghiOk=l=>{const id=dids();return l.slice(0,40).filter(x=>x&&dtx(x.t,90)).map((x,i)=>{const o={id:id(x.id||x.t,i),t:dtx(x.t,90),meta:(Array.isArray(x.meta)?x.meta:[]).map(m=>dtx(m,70)).filter(Boolean).slice(0,3),d:dtx(x.d,600),alt:dtx(x.alt||x.t,140),link:dlink(x.link),lt:dtx(x.lt,60),local:dimg(x.local)};
 const q=Array.isArray(x.quad)?x.quad.map(dimg).filter(Boolean).slice(0,4):[];if(q.length===4&&!o.local)o.quad=q;return o})};      // quad: le 4 foto dei locali convenzionati (una foto caricata le sostituisce)
const convOk=l=>{const id=dids();return l.slice(0,40).filter(x=>x&&dtx(x.nome,80)).map((x,i)=>({id:id(x.id||x.nome,i),nome:dtx(x.nome,80),cat:dtx(x.cat,70),zona:dtx(x.zona,60),badge:dtx(x.badge,30),estate:!!x.estate,sito:/^https?:/i.test(String(x.sito||'').trim())?dlink(x.sito):'',maps:dtx(x.maps,160),d:dtx(x.d,600),foto:dimg(x.foto)}))};
// ---- Homepage (index.html): testi e foto da Gestione → Sito → Home ----
// Si salvano solo i campi cambiati (chiave → testo o indirizzo della foto); quelli che mancano restano quelli scritti in index.html, che sono il
// testo di partenza. Campi e lunghezze massime in data/home.json; una chiave sconosciuta si scarta. Testi solo testo (la pagina li scrive come
// testo, mai come HTML; spazi e righe compressi, lo spazio non separabile resta); foto solo dal sito (img/…) o caricate dalla Gestione (Vercel Blob).
const HOME_K=new Map(require('../data/home.json').sezioni.flatMap(s=>s.campi).map(f=>[f.k,f]));
const htx=(v,n)=>String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g,' ').replace(/ {2,}/g,' ').trim().slice(0,n);
const homeOk=h=>{if(!h||typeof h!=='object'||Array.isArray(h))return undefined;const o={};
 for(const[k,v]of Object.entries(h)){const f=HOME_K.get(k);if(!f||typeof v!=='string')continue;const x=f.tipo==='foto'?dimg(v):htx(v,f.max||200);if(x)o[k]=x}
 return Object.keys(o).length?o:undefined};
const homeFoto=c=>Object.entries((c&&c.home)||{}).filter(([k])=>(HOME_K.get(k)||{}).tipo==='foto').map(([,u])=>u);
// foto caricate dalla Gestione e usate dalla configurazione (appartamenti, luoghi, convenzioni, home): quelle non più usate si cancellano dopo il salvataggio
const blobUrls=c=>[...(c.apts||[]).flatMap(p=>p.foto||[]),...(c.luoghi||[]).map(x=>x.local),...(c.convenzioni||[]).map(x=>x.foto),...homeFoto(c)].filter(u=>/blob\.vercel-storage\.com/.test(u||''));
// Versione della configurazione (chiave cfg:rev): la Gestione la riceve con cfg_admin e la rimanda al salvataggio. Si salva solo se è ancora quella
// (nessun altro dispositivo ha salvato nel frattempo) e la si incrementa, in un solo passo (Lua). ARGV[2] vuoto = salvataggio senza controllo.
const LUA_CFG_SET="local c=tonumber(redis.call('GET',KEYS[2]) or '0') or 0 if ARGV[2]~='' and tonumber(ARGV[2])~=c then return {0,c} end redis.call('SET',KEYS[1],ARGV[1]) return {1,redis.call('INCR',KEYS[2])}";
const CFG_CAMBIATA={err:'Nel frattempo le impostazioni sono state salvate da un altro dispositivo (o da un\'altra scheda): per non cancellare quelle modifiche non ho salvato le tue.',code:'CFG_CAMBIATA'};

// Caricamento foto non riuscito (Vercel Blob): al titolare si dice cosa sistemare su Vercel invece del generico «Errore interno», che non dice nulla
const blobErr=e=>{const n=String(e&&e.constructor&&e.constructor.name||''),t=String(e&&e.message||''),f='Foto non caricata: ';
 if(/No (token|blob credentials) found/i.test(t))return f+'l\'archivio delle foto (Vercel Blob) non è collegato al sito. Su Vercel: Storage → Blob → collega al progetto uno store pubblico (variabile BLOB_STORE_ID o BLOB_READ_WRITE_TOKEN), poi rifai il deploy.';
 if(/private/i.test(t))return f+'lo store Vercel Blob è privato, ma le foto del sito devono essere pubbliche. Su Vercel collega al progetto uno store Blob pubblico e rifai il deploy.';
 if(n==='BlobAccessError'||/Access denied/i.test(t))return f+'Vercel Blob rifiuta l\'accesso. Di solito lo store collegato è privato (le foto del sito devono stare in uno store pubblico) oppure la chiave non è più valida: su Vercel collega al progetto uno store Blob pubblico e rifai il deploy.';
 if(n==='BlobStoreNotFoundError'||/store does not exist/i.test(t))return f+'lo store Vercel Blob collegato al sito non esiste più. Su Vercel crea uno store Blob, collegalo al progetto e rifai il deploy.';
 if(n==='BlobStoreSuspendedError'||/suspended/i.test(t))return f+'lo store Vercel Blob è sospeso (di solito per i limiti del piano). Controlla su Vercel: Storage → Blob.';
 return f+'l\'archivio delle foto (Vercel Blob) non risponde. Riprova tra qualche minuto; se continua, controlla su Vercel: Storage → Blob ('+(t.slice(0,120)||n||'errore sconosciuto')+').'};
const handler=async(req,res)=>{const rawA=String(req.query.a||''),a=rawA.split('?')[0],b=req.body&&typeof req.body==='object'?req.body:{};res.setHeader('Cache-Control','no-store');
try{
if(!BIG_BODY.has(a)){let n=0;try{n=JSON.stringify(b).length}catch{n=Infinity}if(n>20000)return res.status(413).json({err:'Richiesta troppo grande'})}
if(a==='og'){ // immagine di copertina (og:image) di una pagina ufficiale: usata dalle schede di Luoghi, Convenzioni e Come trovarci
 // siti ammessi (anti-abuso). Per aggiungere il sito di un partner: variabile Vercel OG_HOSTS, es. "sun7caffe.it,bistro.it"
 const HOSTS=['visittrentino.info','visittrento.it','gardatrentino.it','visitvaldinon.it','tastetrentino.it','muse.it','buonconsiglio.it','casteltoblino.it','trentinotrasporti.it','provincia.tn.it','forst.it','palestra-trento-juta.it'].concat((process.env.OG_HOSTS||'').split(',').map(s=>s.trim().toLowerCase().replace(/^www\./,'')).filter(Boolean));
 let u;try{u=new URL(String(req.query.u||''))}catch{return res.status(400).end()}
 const h=u.hostname.toLowerCase();
 if(u.protocol!=='https:'||!HOSTS.some(d=>h===d||h.endsWith('.'+d)))return res.status(400).end();
 try{
  const r=await fetch(u.href,{headers:{'User-Agent':'Mozilla/5.0 (compatible; LaColumberaBot/1.0)'},redirect:'follow'});
  if(!r.ok)return res.status(404).end();
  const ct=r.headers.get('content-type')||'';
  if(ct.startsWith('image/')){ // il link punta già a un file immagine (pagina senza tag og:image): lo si inoltra direttamente
   res.setHeader('Cache-Control','public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000');
   res.setHeader('Location',r.url||u.href);return res.status(302).end();
  }
  const html=(await r.text()).slice(0,300000);
  const m=html.match(/<meta[^>]+(?:property|name)=["']og:image(?::secure_url)?["'][^>]*content=["']([^"']+)["']/i)||html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image(?::secure_url)?["']/i);
  if(!m)return res.status(404).end();
  const img=new URL(m[1].replace(/&amp;/g,'&'),u.href);
  if(img.protocol!=='https:')return res.status(404).end();
  res.setHeader('Cache-Control','public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000');
  res.setHeader('Location',img.href);return res.status(302).end();
 }catch{return res.status(502).end()}
}
// Configurazione PUBBLICA (la leggono le pagine degli appartamenti): niente URL iCal (contengono token segreti), niente chiusure né blocchi manuali,
// niente informazioni per gli ospiti (istruzioni, Wi-Fi: arrivano solo nell'area clienti, a chi ha il codice).
// La configurazione completa la legge solo il pannello admin, con il login (a=cfg_admin).
if(a==='cfg'){const c0=await cfg(req);res.setHeader('Cache-Control',CACHE_PUB);return res.json({chi:c0.chi,cipat:cipatPub(),apts:(c0.apts||[]).map(({blocked,infoOspiti,infoRiservate,cassetta,...p})=>p),home:homeOk(c0.home)||{}})}      // home: solo i testi e le foto della homepage, ricontrollati
// Luoghi di interesse e Convenzioni modificati dalla Gestione (già puliti al salvataggio); null = valgono quelli di js/dintorni.js
if(a==='dintorni'){const c0=(await jg('cfg'))||{};return res.json({luoghi:Array.isArray(c0.luoghi)?c0.luoghi:null,convenzioni:Array.isArray(c0.convenzioni)?c0.convenzioni:null})}
if(a==='busy'){const id=String(req.query.id||'');
 // Fail-closed: se la disponibilità non è verificabile NON si mostrano date libere (503 → il sito mostra "non verificabile")
 try{const config=await cfg(req);if(!E.aptExists(config,id))return res.status(404).json({err:'not found'});
  const r=await E.guestBusy(config,id);
  if(r.status==='unverifiable'){res.setHeader('Cache-Control','no-store');return res.status(503).json({v:2,status:'unverifiable'})}
  res.setHeader('Cache-Control','public, s-maxage=15, stale-while-revalidate=15');
  return res.json({v:2,status:r.status,asOf:r.asOf,dates:r.dates,notice:r.notice,limit:r.limit})}
 catch(e){console.error('busy:',e.message);res.setHeader('Cache-Control','no-store');return res.status(503).json({v:2,status:'unverifiable'})}}
if(a==='ical'&&String(req.query.for||'').toLowerCase()==='all'){
 // Calendario PERSONALE con tutte le prenotazioni (nomi ospiti inclusi): richiede la chiave ICAL_PERSONAL_KEY (variabile d'ambiente Vercel), passata come &k=
 const key=process.env.ICAL_PERSONAL_KEY||'';
 if(!key||!eq(String(req.query.k||''),key))return res.status(403).send('forbidden');
 try{const config=await cfg(req),id=String(req.query.id||'all'),ids=id==='all'?(config.apts||[]).map(x=>x.id):[id];
  if(!ids.length||!ids.every(i=>E.aptExists(config,i)))return res.status(404).send('not found');
  const r=await E.exportIcsAll(config,ids);
  res.setHeader('Content-Type','text/calendar; charset=utf-8');res.setHeader('Cache-Control','private, no-store');
  return res.send(r.ics)}
 catch(e){console.error('ical-all:',e.message);res.setHeader('Retry-After','300');return res.status(503).send('Calendario temporaneamente non disponibile')}}
if(a==='dafare'){
 // «Da fare» per l'app Promemoria di iPhone e iPad (comando rapido, docs/gestione.md): le voci aperte di Gestione → Oggi → Da fare, solo lettura.
 // Stessa chiave del calendario personale (ICAL_PERSONAL_KEY), passata come &k=. Sempre JSON: un errore ha {err} e nessuna voce,
 // così il comando rapido non trasforma un messaggio d'errore in un promemoria.
 const key=process.env.ICAL_PERSONAL_KEY||'';res.setHeader('Cache-Control','private, no-store');
 if(!key||!eq(String(req.query.k||''),key))return res.status(403).json({err:'forbidden'});
 try{const config=await cfg(req),[bk,sync,reg,todo,ricevute]=await Promise.all([E.bkAll(),E.syncState(config,{events:true}),E.registryRows(),jg('todo'),RIC.elenco()]),oggi=todayRome();
  return res.json({oggi,voci:require('./_dafare.js').vociDaFare({oggi,apts:config.apts||[],bk,reg,feeds:sync.feeds,todo,ricevute})})}
 catch(e){console.error('dafare:',e.message);res.setHeader('Retry-After','300');return res.status(503).json({err:'Da fare temporaneamente non disponibile'})}}
if(a==='ical'){const id=String(req.query.id||'');
 // ?for=booking|airbnb esclude dal calendario gli eventi della piattaforma destinataria (evita l'eco/i blocchi "fantasma")
 const forSource={booking:'BOOKING',airbnb:'AIRBNB'}[String(req.query.for||'').toLowerCase()]||'';
 try{const config=await cfg(req);if(!E.aptExists(config,id))return res.status(404).send('not found');
  // ?for=site = SOLO prenotazioni del sito (è il link da dare a Booking e Airbnb; i blocchi manuali NON sono inclusi, scelta del titolare); senza for = unione di tutte le fonti (uso interno/legacy)
  const siteOnly=String(req.query.for||'').toLowerCase()==='site';
  const r=siteOnly?await E.exportIcsSite(config,id):await E.exportIcs(config,id,{forSource});
  // se i dati non sono completi si risponde 503: la piattaforma tiene l'ultimo calendario importato invece di ricevere date sbagliate
  if(!r.ok){res.setHeader('Retry-After','300');return res.status(503).send('Calendario temporaneamente non disponibile')}
  res.setHeader('Content-Type','text/calendar; charset=utf-8');res.setHeader('Cache-Control','public, s-maxage=60, stale-while-revalidate=120');res.setHeader('X-LC-Status',r.status);
  return res.send(r.ics)}
 catch(e){console.error('ical:',e.message);res.setHeader('Retry-After','300');return res.status(503).send('Calendario temporaneamente non disponibile')}}
if(a==='events'){res.setHeader('Cache-Control',CACHE_PUB);return res.json((await jg('events'))||[])}
if(a==='events_feed'){res.setHeader('Cache-Control','s-maxage=21600, stale-while-revalidate=86400');return res.json(await feed())};
if(a==='checkout'){const lim=await ACC.limitIp(req,'co',ACC.RL.checkoutIp);if(lim)return deny(res,lim);
 const config=await cfg(req),p=(config.apts||[]).find(x=>x.id===b.id);
 if(!p||!AV.isIso(b.da)||!AV.isIso(b.a)||b.a<=b.da||b.da<todayRome()||typeof b.nome!=='string'||!b.nome.trim()||typeof b.email!=='string'||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email.trim())||(b.tel!=null&&typeof b.tel!=='string'&&typeof b.tel!=='number'))return res.status(400).json({err:'Dati non validi'});
 if(config.closed&&config.closed[p.id])return res.status(409).json({err:'Appartamento non disponibile in questo periodo'});
 const g=days(b.da,b.a);const mn=minFor(p,b.da);if(g.length<mn||g.length>60)return res.status(400).json({err:'Durata non valida (minimo '+mn+' notti per queste date)'});
 // Orizzonte: dal sito si prenota al massimo 6 mesi in avanti. Il calendario non permette di scegliere date più lontane; qui lo si fa rispettare anche a chi chiama l'API a mano.
 const lastDay=AV.maxBookingDate(Date.now());
 if(b.a>lastDay)return res.status(409).json({err:'Dal sito si può prenotare fino al '+fmtLong(lastDay)+' (al massimo '+AV.GUEST_MONTHS+' mesi in anticipo). Per date più lontane scrivici a lacolumbera@gmail.com o chiamaci al +39 351 704 3594.',code:'OLTRE_ORIZZONTE',ultimoGiorno:lastDay});
 // Preavviso minimo (impostazione del titolare, Gestione → Sito → Regole di prenotazione): il controllo è QUI, sul server, prima di hold e pagamento. Cambiare il browser non lo aggira.
 const nt=AV.noticeSettings(config),noticeErr=()=>{const t=Date.now();return AV.noticeOk(b.da,t,nt)?null:noticeBody(nt,t)};
 const ne=noticeErr();if(ne)return res.status(409).json(ne);
 if(!process.env.STRIPE_SECRET_KEY)return res.status(500).json({err:'Pagamento non configurato (manca STRIPE_SECRET_KEY su Vercel)'});
 const os=ospitiDi(p,b),n=os.ospiti,NV={err:'Disponibilità temporaneamente non verificabile: riprova tra qualche minuto o scrivici a lacolumbera@gmail.com'},ND={err:'Date non più disponibili'};
 // 1) controllo (fail-closed)  2) HOLD ATOMICO sulle notti  3) ricontrollo dopo l'hold  4) sessione Stripe
 try{const pre=await E.checkRange(config,p.id,b.da,b.a);
  if(pre.status==='unverifiable')return res.status(503).json(NV);
  if(pre.conflicts.length)return res.status(409).json(ND)}
 catch(e){console.error('checkout/pre:',e.message);return res.status(503).json(NV)}
 const totale=g.reduce((s,d)=>s+np(p,d)+sup(p,os.adulti),0);      // i bambini sotto i 4 anni non pagano
 // codice lungo e casuale (13 caratteri): è anche la chiave dell'area clienti. Una collisione è praticamente impossibile, ma non si sovrascrive mai una prenotazione
 let code=newBookingCode();for(let i=0;i<3&&await E.bkGet(code);i++)code=newBookingCode();
 // conto: come si arriva al totale, per il riepilogo dell'area clienti (le notti consecutive con lo stesso prezzo stanno in una riga). Si salva adesso:
 // se poi il titolare cambia i prezzi, l'ospite vede comunque quelli che ha pagato.
 const righe=[];for(const d of g){const pz=np(p,d),l=righe[righe.length-1];if(l&&l.prezzo===pz)l.notti++;else righe.push({dal:d,notti:1,prezzo:pz})}
 const r={code,id:p.id,da:b.da,a:b.a,notti:g.length,ospiti:n,adulti:os.adulti,bambini:os.bambini,nome:String(b.nome).trim().slice(0,80),email:String(b.email).trim().toLowerCase().slice(0,120),tel:String(b.tel||'').slice(0,30),totale,conto:{righe,supplemento:sup(p,os.adulti)},stato:'in_attesa',creato:new Date().toISOString(),
  rimborso_netto:1};      // se l'ospite annulla dall'area clienti riceve il pagato meno la commissione di Stripe (api/_annulla.js); non va sul foglio
 // Dove si paga: dalla pagina prenota.html (b.ui) nella pagina stessa, con i campi della carta di Stripe (ui_mode «elements») e lo stile del sito,
 // se c'è la chiave pubblicabile; altrimenti sulla pagina di Stripe, come prima. Si torna sempre alla pagina da cui si è partiti
 // (prenota.html con le stesse date e gli stessi ospiti; per le pagine di prima quella dell'appartamento).
 const pk=b.ui?stripePk().pk:'',nelSito=b.ui==='elements'&&!!pk;
 // Nella pagina del sito le notti NON si trattengono adesso: mentre l'ospite guarda i campi della carta restano libere per tutti.
 // Si trattengono solo quando preme «Paga» (checkout_hold, subito prima della conferma a Stripe) e si chiudono solo con il pagamento riuscito.
 // Sulla pagina di Stripe invece il sito non sa quando l'ospite paga: l'hold si prende qui, come prima.
 if(nelSito){
  try{const ne2=noticeErr();if(ne2)return res.status(409).json(ne2);await E.bkPut(r)}
  catch(e){console.error('checkout/put:',e.message);return res.status(503).json(NV)}}
 else{
 let h;try{h=await E.holdAcquire(p.id,g,r.code,E.T.holdTtlSec)}catch(e){console.error('checkout/hold:',e.message);return res.status(503).json(NV)}
 if(!h.ok)return res.status(409).json(ND);
 try{const post=await E.checkRange(config,p.id,b.da,b.a,{ignoreHold:r.code,fresh:false});
  if(post.status==='unverifiable'){await E.holdRelease(p.id,g,r.code);return res.status(503).json(NV)}
  const ne2=noticeErr();      // il limite può scadere mentre si acquisisce l'hold: si ricontrolla con l'orologio di adesso
  if(ne2){await E.holdRelease(p.id,g,r.code);return res.status(409).json(ne2)}
  if(post.conflicts.length){await E.holdRelease(p.id,g,r.code);return res.status(409).json(ND)}
  await E.bkPut(r)}
 catch(e){await E.holdRelease(p.id,g,r.code).catch(()=>{});console.error('checkout/post:',e.message);return res.status(503).json(NV)}}
 const stripe=require('stripe')(process.env.STRIPE_SECRET_KEY),site='https://'+req.headers.host,
  torna=b.ui?site+'/prenota.html?'+new URLSearchParams({apt:p.id,da:r.da,a:r.a,adulti:String(os.adulti),bambini:String(os.bambini)})+'&':site+'/'+p.id+'.html?';
 let session;
 try{session=await stripe.checkout.sessions.create(Object.assign({mode:'payment',payment_method_types:['card'],customer_email:r.email,client_reference_id:r.code,
  line_items:[{quantity:1,price_data:{currency:'eur',unit_amount:Math.round(totale*100),product_data:{name:APT_LABEL[p.id]||p.nome,description:F2(r.da)+' → '+F2(r.a)+' · '+ospitiTxt(os)+' · '+g.length+' notti'}}}],
  metadata:{code:r.code,apt:p.id,da:r.da,a:r.a},
  expires_at:Math.floor(Date.now()/1000)+1810},
  // nella pagina del sito: la lingua la dà la pagina (Stripe.js), success_url e cancel_url non sono ammessi; return_url serve solo se la banca
  // porta l'ospite su un'altra pagina per confermare il pagamento
  nelSito?{ui_mode:'elements',return_url:torna+'pagamento=successo&code='+r.code}
   :{locale:'it',success_url:torna+'pagamento=successo&code='+r.code,cancel_url:torna+'pagamento=annullato&code='+r.code}))}
 catch(e){await E.holdRelease(p.id,g,r.code).catch(()=>{});await E.bkDel(r.code).catch(()=>{});console.error('checkout/stripe:',(e&&(e.type||e.code))||'errore');return res.status(500).json({err:'Non è stato possibile avviare il pagamento: riprova tra qualche minuto.'})}
 r.sessione=session.id;await E.bkPut(r).catch(()=>{});
 // token segreto per questa prenotazione: il browser lo tiene in sessionStorage (ritorno da Stripe, annullo, area clienti)
 let t=null;try{t=await ACC.issueForBooking(r,'checkout')}catch(e){console.error('checkout/token:',e.message)}
 // cs = chiave della sessione per i campi della carta nella pagina (vale solo per questo pagamento); pk = chiave pubblicabile (pubblica per natura)
 return res.json(nelSito?{code:r.code,cs:session.client_secret,pk,t}:{code:r.code,url:session.url,t})}
if(a==='checkout_cancel'){ // l'ospite rinuncia (annulla su Stripe, cambia i dati o le date, lascia la pagina): libera subito le notti e chiude il pagamento su Stripe,
 // così una prenotazione abbandonata non si può più pagare dopo (le sue notti ormai sono di nuovo libere per tutti).
 // Serve il token del checkout: senza, nessuno può liberare le notti trattenute da un altro (la risposta è sempre la stessa;
 // in mancanza di token le notti si liberano comunque alla scadenza dell'hold o con l'evento "expired" di Stripe).
 const code=String(b.code||'').trim().toUpperCase();
 if(code&&await ACC.verify(code,b.t)){const x=await E.bkGet(code);
  if(x&&x.stato==='in_attesa'){await E.holdRelease(x.id,days(x.da,x.a),x.code);
   // Stripe rifiuta di chiudere una sessione già pagata: in quel caso nulla cambia e la conferma arriva dal webhook, come sempre
   if(x.sessione&&!x.scaduta&&process.env.STRIPE_SECRET_KEY)try{await require('stripe')(process.env.STRIPE_SECRET_KEY).checkout.sessions.expire(x.sessione);const cur=await E.bkGet(code);if(cur&&cur.stato==='in_attesa')await E.bkPut(Object.assign(cur,{scaduta:true}))}
    catch(e){console.error('checkout_cancel/expire:',String(e&&(e.code||e.type)||'errore').slice(0,60))}}}
 return res.json({ok:1})}
if(a==='checkout_hold'){ // l'ospite ha premuto «Paga» nella pagina del sito: le notti si trattengono ADESSO, solo per il tempo della conferma del pagamento.
 // 1) hold atomico (due ospiti con le stesse date: lo prende uno solo)  2) ricontrollo di tutte le altre fonti  3) via libera alla conferma su Stripe.
 // Se le notti non sono più libere l'ospite lo sa PRIMA di pagare. Le notti si chiudono definitivamente solo con il pagamento riuscito (webhook).
 const lim=await ACC.limitIp(req,'ch',ACC.RL.statusIp);if(lim)return deny(res,lim);
 const code=String(b.code||'').trim().toUpperCase(),NV={err:'Disponibilità temporaneamente non verificabile: riprova tra qualche minuto o scrivici a lacolumbera@gmail.com'};
 if(!(code&&await ACC.verify(code,b.t)))return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 const x=await E.bkGet(code);if(!x)return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 if(x.stato!=='in_attesa')return res.json({ok:1,stato:x.stato});      // già confermata (o in verifica): niente da trattenere
 if(x.scaduta)return res.status(410).json({err:'Il tempo per il pagamento è scaduto: premi «Continua al pagamento» per riprovare.',code:'SCADUTA'});
 const config=await cfg(req),g=days(x.da,x.a),ND={err:'Mentre compilavi i dati queste notti sono state prenotate da qualcun altro: non ti è stato addebitato nulla. Scegli altre date.',code:'NON_DISPONIBILE'};
 let h;try{h=await E.holdAcquire(x.id,g,x.code,E.T.payHoldSec)}catch(e){console.error('checkout_hold:',e.message);return res.status(503).json(NV)}
 if(!h.ok)return res.status(409).json(ND);
 try{const post=await E.checkRange(config,x.id,x.da,x.a,{ignoreHold:x.code,mode:'admin'});      // admin: preavviso e orizzonte valgono all'avvio della prenotazione, non qui
  if(post.status==='unverifiable'){await E.holdRelease(x.id,g,x.code);return res.status(503).json(NV)}
  if(post.conflicts.length){await E.holdRelease(x.id,g,x.code);return res.status(409).json(ND)}}
 catch(e){await E.holdRelease(x.id,g,x.code).catch(()=>{});console.error('checkout_hold/post:',e.message);return res.status(503).json(NV)}
 return res.json({ok:1,fino:new Date(h.exp).toISOString()})}
if(a==='checkout_release'){ // il pagamento non è andato (carta rifiutata, conferma della banca non riuscita): le notti tornano subito libere,
 // ma la prenotazione e il pagamento restano aperti e l'ospite può riprovare (con «Paga» le notti si ritrattengono)
 const code=String(b.code||'').trim().toUpperCase();
 if(code&&await ACC.verify(code,b.t)){const x=await E.bkGet(code);if(x&&x.stato==='in_attesa')await E.holdRelease(x.id,days(x.da,x.a),x.code)}
 return res.json({ok:1})}
if(a==='checkout_status'){ // l'ospite è tornato dal pagamento: com'è andata? Se il webhook non è ancora arrivato lo si chiede a Stripe (rete di sicurezza: stesso percorso di conferma del webhook)
 const lim=await ACC.limitIp(req,'cs',ACC.RL.statusIp);if(lim)return deny(res,lim);
 const code=String(b.code||'').trim().toUpperCase();
 if(!(code&&await ACC.verify(code,b.t)))return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 let bk=await E.bkGet(code);if(!bk)return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 let aperta=false;
 if(bk.stato==='in_attesa'){
  try{aperta=(await require('./_pagato.js').riconcilia(bk,req)).sessione==='open'}catch(e){console.error('checkout_status:',String(e&&(e.code||e.message)||'errore').slice(0,80))}      // un errore (Stripe, passo già in corso) non cambia la risposta: si dice lo stato attuale
  bk=await E.bkGet(code)||bk}
 // aperta: su Stripe il pagamento non è (ancora) completato, per esempio la banca non l'ha confermato. La pagina lo dice e si può riprovare.
 return res.json(Object.assign({stato:bk.stato,email:maskEmail(bk.email)},aperta&&bk.stato==='in_attesa'?{aperta:true}:{}))}
// Area clienti e Guest Card: basta il codice della prenotazione (o il token del link della mail / della sessione già aperta).
// Il codice "ufficiale" della risposta (code) è quello registrato: la pagina lo usa con il token per le richieste successive.
let cfgG=null;const guestAuth=async()=>ACC.authorize(req,{code:b.code,t:b.t},async(code,o)=>findBooking(cfgG||(cfgG=await cfg(req)),code,o));
if(a==='mie'){const r=await guestAuth();if(!r.ok)return deny(res,r);const x=r.booking;
 if(['annullata','in_attesa','richiesta','da_verificare'].includes(x.stato))return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);      // l'area clienti mostra solo prenotazioni confermate (da_verificare è uno stato interno)
 const bk=x.fonte==='sito'?await E.bkGet(x.code):null,ck=await CK.stato(x.code).catch(()=>null),sg=soggiornoOut(cfgG||(cfgG=await cfg(req)),x,bk,ck);      // ck: check-in online fatto (KV non risponde = non fatto)
 if(chatOk(x))await MSG.ricordaLingua(x.code,b.lingua);      // la lingua dell'area già all'accesso (it, en, de; non lancia mai): l'avviso email di un messaggio nuovo, anche il benvenuto automatico, parte nella lingua giusta
 sg.messaggi=chatOk(x)?{attivi:true,nonLetti:await MSG.nonLettiOspite(x.code),email:(await MSG.impostazioni()).avvisaOspite}:{attivi:false};      // email: le risposte arrivano anche via email
 sg.ricevuta=await RIC.pubblico(x.code,bk);      // solo lo stato e l'indirizzo mascherato, mai i dati inseriti
 return res.json({t:r.token||undefined,code:x.code,prenotazioni:[{code:x.code,id:x.id,da:x.da,a:x.a,ospiti:x.ospiti,notti:x.notti,stato:x.stato}],soggiorno:sg})}
// Controllo leggero dei messaggi nuovi (ogni 20 secondi dall'area ospiti con la scheda Messaggi aperta): solo con il token, una chiave letta.
// Ha un limite suo (non consuma le 60 consultazioni per IP): una famiglia con due telefoni sulla stessa rete non resta bloccata.
if(a==='msg_v'){const lim=await ACC.limitIp(req,'mv',{max:240,win:600});if(lim)return deny(res,lim);
 const code=String(b.code||'').trim().toUpperCase();
 if(!(code&&await ACC.verify(code,b.t)))return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 return res.json({v:await MSG.versione(code)})}
// Messaggi dell'area clienti (prenotazioni del sito confermate): elenco nella lingua dell'ospite, invio con un limite per prenotazione
if(a==='msg_list'||a==='msg_send'){const r=await guestAuth();if(!r.ok)return deny(res,r);const x=r.booking;
 if(!chatOk(x))return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 const lg=['it','en','de'].includes(b.lingua)?b.lingua:'it';
 if(a==='msg_list')return res.json(Object.assign({t:r.token||undefined},await MSG.perOspite(x.code,lg,b.v,{booking:x,getConfig:async()=>cfgG||(cfgG=await cfg(req)),site:siteOf(req)})));
 if(typeof b.testo!=='string'||!b.testo.trim())return res.status(400).json({err:'Scrivi un messaggio'});
 if(b.testo.length>require('./_messaggi.js').MAX_TESTO)return res.status(400).json({err:'Messaggio troppo lungo: al massimo 2000 caratteri'});
 const lim=await ACC.limitKey('ms',x.code,{max:20,win:3600},'Hai scritto molti messaggi in poco tempo: riprova tra qualche minuto. Per le urgenze chiamaci al +39 351 704 3594.');if(lim)return deny(res,lim);
 return res.json(Object.assign({t:r.token||undefined},await MSG.daOspite(x.code,b.testo,lg,{booking:await E.bkGet(x.code),site:siteOf(req)})))}
if(a==='gc_check'){const r=await guestAuth();if(!r.ok)return deny(res,r);const x=r.booking;
 if(x.stato==='annullata')return res.status(409).json({err:'Questa prenotazione risulta annullata'});
 if(x.stato==='in_attesa'||x.stato==='richiesta'||x.stato==='da_verificare')return res.status(409).json({err:'Prenotazione non ancora confermata: riprova dopo la conferma (pagamento completato)'});
 if(!(x.ospiti>0))return res.status(409).json({err:'Numero di ospiti non ancora registrato per questa prenotazione: scrivici a lacolumbera@gmail.com'});
 const card=await jg(GCK(x.code));
 return res.json({t:r.token||undefined,code:x.code,booking:{id:x.id,da:x.da,a:x.a,notti:x.notti,ospiti:x.ospiti,needsEmail:!x.email},card:cardOut(card)})}
if(a==='gc_issue'){const r=await guestAuth();if(!r.ok)return deny(res,r);const x=r.booking;
 if(x.stato!=='confermata')return res.status(409).json({err:'La prenotazione non è (ancora) confermata'});
 if(!(x.ospiti>0))return res.status(409).json({err:'Numero di ospiti non ancora registrato per questa prenotazione: scrivici a lacolumbera@gmail.com'});
 const existing=await jg(GCK(x.code));if(existing)return res.json(cardOut(existing)); // idempotente: non ricrea una seconda card
 let email=x.email;
 if(!email){email=String(b.email||'').trim().toLowerCase().slice(0,120);if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({err:'Email non valida'})}
 if(!process.env.TGC_CARD_TYPE_ID)
  return res.status(500).json({err:'Guest Card non configurata sul server (manca TGC_CARD_TYPE_ID su Vercel: chiama prima gc_tipologie per trovarlo)'});
 // Un solo blocco per prenotazione (SET NX EX, come i passi di api/_pagato.js). Senza, due richieste nello stesso istante (due telefoni della stessa famiglia)
 // passerebbero entrambe il controllo «c'è già una card?» qui sopra ed emetterebbero due card. Chi arriva secondo trova il blocco: se l'altra richiesta ha già
 // salvato la card la riceve, altrimenti gli si dice di riprovare. Scade da solo dopo 120 s se la funzione si ferma prima di toglierlo.
 const lk='lock:'+GCK(x.code);
 if((await kv('SET',lk,'1','NX','EX','120'))!=='OK'){
  const salvata=await jg(GCK(x.code));if(salvata)return res.json(cardOut(salvata));
  return res.status(409).json({err:'Richiesta già in corso, riprova tra qualche secondo.',code:'IN_CORSO'})}
 const emetti=async()=>{
  const gia=await jg(GCK(x.code));if(gia)return[200,cardOut(gia)];      // riletta DOPO aver preso il blocco: chi ci precedeva può aver finito proprio ora (card salvata, blocco già tolto)
  // Notare: date, notti e numero ospiti arrivano SOLO da "x" (la prenotazione verificata lato server),
  // mai dal corpo della richiesta del browser: è questo che impedisce all'ospite di alterarli.
  let tgc;
  try{tgc=await emettiGuestCardTGC({dal:x.da,al:x.a,email,personeMax:x.ospiti,codice:x.code})}
  catch(e){console.error('gc_issue: TGC',String(e&&e.message||'errore').slice(0,120));return[502,{err:'Il sistema Trentino Guest Card non ha risposto: riprova più tardi o scrivici a lacolumbera@gmail.com.'}]}
  // Con "Emissione Essenziale" esito:true torna subito il QrCode della card emessa (già valido). Si conserva solo ciò che serve (niente risposta grezza).
  const card={gc_id:tgc.QrCode||'',stato:'richiesta_inviata',valid_from:x.da,valid_to:x.a,ospiti:x.ospiti,email,creato:new Date().toISOString()};
  await kv('SET',GCK(x.code),JSON.stringify(card));
  return[200,cardOut(card)]};
 let out;try{out=await emetti()}finally{await kv('DEL',lk).catch(()=>{})}      // il blocco si toglie PRIMA di rispondere: dopo la risposta la funzione può essere sospesa e il blocco resterebbe fino alla scadenza
 return res.status(out[0]).json(out[1])}
// Annullamento dall'area clienti (prenotazioni del sito pagate): fino a 7 giorni prima dell'arrivo, con il rimborso sulla carta dell'importo pagato
// meno la commissione che Stripe ha trattenuto (prenotazioni con rimborso_netto; quelle di prima: rimborso totale) (api/_annulla.js)
// annullo_importo: quanto torna sulla carta, da mostrare nella conferma prima del «Sì» (non cambia nulla)
if(a==='annullo_importo'||a==='annulla'){const r=await guestAuth();if(!r.ok)return deny(res,r);const x=r.booking;
 if(x.fonte!=='sito')return res.status(409).json({err:'Hai prenotato tramite '+(PORTALI[x.origine]||'un portale')+': per annullare usa la piattaforma.',code:'PORTALE'});
 if(a==='annullo_importo'){try{return res.json(Object.assign({t:r.token||undefined},await ANN.preventivo(x.code)))}catch(e){return errOut(res,e)}}
 try{const o=await ANN.annulla(x.code,{da:'ospite',lingua:['it','en','de'].includes(b.lingua)?b.lingua:'it',site:siteOf(req)}),rb=o.booking.rimborso||null;
  return res.json({ok:1,gia:!!o.gia,rimborso:rb?Object.assign({importo:rb.importo,stato:rb.stato},rb.commissione?{pagato:rb.pagato,commissione:rb.commissione}:{}):null,email:o.booking.email?maskEmail(o.booking.email):''})}
 catch(e){return errOut(res,e)}}
// Richiesta della ricevuta (sito, Booking e Airbnb): i dati vanno al titolare, che la emette e la manda dalla Gestione (api/_ricevute.js)
if(a==='ricevuta'){const r=await guestAuth();if(!r.ok)return deny(res,r);const x=r.booking;
 if(['annullata','in_attesa','richiesta','da_verificare'].includes(x.stato))return res.status(404).json(require('./_accesso.js').ERR_NOT_FOUND);
 try{return res.json(Object.assign({t:r.token||undefined},await RIC.richiedi(x,x.fonte==='sito'?await E.bkGet(x.code):null,b.dati,{lingua:b.lingua,site:siteOf(req),
  limite:()=>ACC.limitKey('ric',x.code,{max:5,win:86400},'Hai già mandato diverse richieste oggi: se serve correggere qualcosa scrivici a lacolumbera@gmail.com.')})))}
 catch(e){if(e&&e.retryAfter)res.setHeader('Retry-After',String(e.retryAfter));return errOut(res,e)}}
if(a==='gc_oauth_callback'){ // pubblico: redirect di ritorno da Trentino Marketing dopo il login della struttura
 // Il redirect registrato è la home: index.html inoltra qui in automatico (?a=gc_oauth_callback&state=…&code=…).
 // Per sicurezza si accetta anche il caso in cui Trentino accodi "?state=..&code=.." dentro "a" (rawA).
 const q=new URLSearchParams(rawA.includes('?')?rawA.slice(rawA.indexOf('?')+1):'');
 const code=req.query.code||q.get('code'),state=req.query.state||q.get('state');
 if(!code||!state)return res.status(400).send('Parametri mancanti (code/state)');
 const okState=await jg('tgc:oauth:state:'+state);
 if(!okState)return res.status(400).send('Sessione di autorizzazione scaduta o già usata: riprova dal pannello admin');
 await kv('DEL','tgc:oauth:state:'+state);
 const diag={},h=s=>String(s).replace(/[&<>]/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[ch]));
 try{
  const tok=await tgcExchangeCode(String(code),diag);
  await kv('SET','tgc:oauth:token',JSON.stringify({Token:tok.Token,RefreshToken:tok.RefreshToken,expiresAt:tok.expiresAt}));
  res.setHeader('Content-Type','text/html; charset=utf-8');
  return res.send('<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3;url=/admin.html#guestcard"></head><body style="font-family:sans-serif;padding:40px"><h2>Trentino Guest Card autorizzata ✅</h2><p>Ti riporto al pannello admin… <a href="/admin.html#guestcard">Vai subito</a></p></body></html>')
 }catch(e){
  // Diagnostica: tutto quello che serve per capire perché Trentino Marketing ha rifiutato lo scambio (mai il secret in chiaro)
  Object.assign(diag,{chiaviQuerySulCallback:Object.keys(req.query),rawAConPunto:rawA.includes('?'),errore:e.message});
  console.error('gc_oauth_callback',JSON.stringify(diag));
  res.setHeader('Content-Type','text/html; charset=utf-8');
  return res.status(502).send('<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:sans-serif;padding:40px;max-width:760px"><h2>Autorizzazione Trentino Guest Card non riuscita</h2><p>Il login è andato a buon fine ma lo scambio del codice è stato rifiutato. Dettagli (il secret non viene mai mostrato):</p><pre style="white-space:pre-wrap;word-break:break-word;background:#f4f0e6;padding:16px;border-radius:8px;font-size:14px">'+h(JSON.stringify(diag,null,2))+'</pre><p>Il codice è monouso: per riprovare rifai «Autorizza Trentino Guest Card» dal <a href="/admin.html#guestcard">pannello admin</a>.</p></body></html>')}}
// senza ADMIN_PASSWORD non si entra: con la sola SESSION_SECRET il confronto era con il testo «undefined» (bastava scriverlo come password)
if(a==='login'){if(!S()||!process.env.ADMIN_USER||!process.env.ADMIN_PASSWORD)return res.status(500).json({err:'Mancano ADMIN_USER e ADMIN_PASSWORD su Vercel'});
 const bl=await ACC.blockedIp(req,'lg',ACC.RL.loginIp);if(bl)return deny(res,bl);      // troppi tentativi falliti da questo IP: pausa
 if(eq(String(b.u||''),process.env.ADMIN_USER)&eq(String(b.p||''),process.env.ADMIN_PASSWORD))return res.json({t:sign(String(Date.now()+288e5))});
 await ACC.countFail(req,'lg',ACC.RL.loginIp);
 await new Promise(r=>setTimeout(r,1200));return res.status(401).json({err:'Credenziali errate'})}
// ---- Sincronizzazione: chiamabile dallo script Apps Script (header x-sync-secret = SYNC_SECRET) o da un admin loggato ----
const machine=()=>{const s=process.env.SYNC_SECRET||'',h=String(req.headers['x-sync-secret']||'');return !!s&&!!h&&eq(h,s)};
if(a==='sync'||a==='reconcile'||a==='sync_status'){
 const mac=machine();
 if(!mac&&!auth(req))return res.status(401).json({err:'Non autorizzato'});
 // Giro automatico non forzato (lo script del foglio, ogni 5 minuti): configurazione e finestra tranquilla con un solo comando (MGET).
 // Forzato (il foglio ha scritto dati nuovi), con la coda da svuotare o da Gestione: sempre il giro completo.
 const tranquilla=a==='sync'&&mac&&!b.force&&!b.drain;
 let config,q=null;
 if(tranquilla){const r=await kv('MGET','cfg',AV.K.quiet);if(!Array.isArray(r)||r.length!==2)throw new Error('KV: risposta MGET non valida');config=await cfgDa(r[0],req);q=r[1]}
 else config=await cfg(req);
 if(a==='sync'){const P=require('./_pagato.js'),ck=!!(process.env.STRIPE_CHECKIN_SECRET_KEY||process.env.STRIPE_SECRET_KEY),opt={force:!!b.force,feeds:b.feeds!==false,registry:b.registry!==false,drain:!!b.drain,events:!!b.events};
  const pagErr=e=>({controllate:0,recuperate:0,errori:[String(e&&e.message||e).slice(0,80)]}),ckFermo=()=>({controllate:0,recuperati:0,abbinati:0,errore:false});
  // Finestra tranquilla (E.syncQuiet): l'ultimo giro completo, da pochi minuti, era tutto a posto e da allora né le prenotazioni del sito né la
  // configurazione sono cambiate; feed e registro non vanno ancora riscaricati. Risposta = stato di quel giro. Resta la rete di sicurezza dei
  // pagamenti (sulle prenotazioni appena lette); messaggi e controlli periodici aspettano il giro completo successivo (al più 5 minuti).
  const z=q?await E.syncQuiet(config,q,opt):null;
  if(z&&z.resp){const out=z.resp;
   out.pagamenti=await P.riconciliaInAttesa(req,{bks:z.bks}).catch(pagErr);
   if(ck)out.checkin=ckFermo();
   out.messaggi={inviati:0,saltati:0,errori:0,rinviati:true};
   return res.json(out)}
  // Giro completo: UNA lettura dello stato (E.syncRun) con le chiavi che servono dopo (avvisi, messaggi, controllo del check-in)
  const {resp:out,st}=await E.syncRun(config,Object.assign(opt,{bks:z&&z.bks||null,extra:['msg:auto','msg:pulizia','checkin:ric',...(config.apts||[]).map(p=>'alert:nv:'+p.id)]}));
  await syncAlerts(config,req,st).catch(e=>console.error('syncAlerts:',e.message));
  // rete di sicurezza dei pagamenti: prenotazioni rimaste "in attesa" con una sessione Stripe già pagata (webhook perso) vengono confermate qui
  out.pagamenti=await P.riconciliaInAttesa(req,{bks:st.bks}).catch(pagErr);
  // check-in online pagati con il numero di prenotazione ma senza webhook arrivato (non lancia; al più ogni 10 minuti: con il turno ancora in corso, checkin:ric, non si chiama)
  if(ck)out.checkin=st.extra['checkin:ric']!=null?ckFermo():await CK.riconcilia();
  // messaggi automatici e conservazione delle conversazioni: confinati (non lanciano, al massimo ~6 secondi), la sincronizzazione delle date non ne dipende.
  // Prenotazioni: quelle lette dal giro; se la rete di sicurezza ne ha appena confermata una si rileggono, così il benvenuto parte in questo giro come prima.
  let bks=st.bks;if(out.pagamenti&&out.pagamenti.recuperate){try{bks=await E.bkAll()}catch(e){bks=null}}      // senza l'elenco delle prenotazioni non si manda né si cancella nulla
  out.messaggi=bks?await MSG.esegui(config,bks,siteOf(req),{auto:st.extra['msg:auto']}).catch(()=>({errori:1})):{errori:1};
  if(bks&&st.extra['msg:pulizia']==null)await MSG.pulizia(bks).catch(()=>{});      // al più ogni 20 ore (msg:pulizia): con il turno in corso non si chiama
  if(st.pulizia)await RIC.elenco().catch(()=>{});      // le richieste di ricevuta scadute si cancellano anche se nessuno apre la Gestione (al più ogni ora, con gli hold scaduti)
  await E.syncQuietSave(config,st,{ok:!(out.messaggi&&out.messaggi.errori)}).catch(()=>{});      // messaggi da riprovare: niente finestra tranquilla
  return res.json(out)}
 if(a==='reconcile')return res.json(await E.reconcile(config,{days:Math.min(Math.max(+b.days||90,7),180)}));
 const [last,logs]=await Promise.all([jg('reconcile:last'),kv('LRANGE','sync:log','0','19')]);
 return res.json(Object.assign(await E.syncState(config,{}),{lastReconcile:last,log:(logs||[]).map(x=>{try{return JSON.parse(x)}catch{return {msg:String(x)}}})}))}
if(!auth(req))return res.status(401).json({err:'Non autorizzato'});
if(a==='cfg_admin')return res.json(Object.assign(await cfg(req),{rev:+(await kv('GET','cfg:rev'))||0}));      // rev: versione, da rimandare con il salvataggio
if(a==='health')return res.json(await require('./_pagato.js').salute(req,await cfg(req)));
if(a==='test_mail'){const P=require('./_pagato.js'),r=await sendMail(P.OWNER_EMAIL,'Prova email · La Columbera','<p>Se leggi questo messaggio le email di <b>La Columbera</b> partono correttamente: riceverai così anche le conferme di prenotazione.</p><p>Inviata da Gestione → Sito → Sistema → Pagamenti ed email.</p>',{text:'Se leggi questo messaggio le email di La Columbera partono correttamente: riceverai così anche le conferme di prenotazione.'});
 return res.json({esito:r===true?'inviata':r===null?'non_configurata':'errore',destinatario:P.mask(P.OWNER_EMAIL)})}
if(a==='gc_oauth_start'){ // solo admin: genera l'url di login Trentino Guest Card (il frontend fa location.href=url)
 if(!process.env.TGC_OAUTH_CLIENT_ID||!process.env.TGC_REDIRECT_URI)return res.status(500).json({err:'Mancano TGC_OAUTH_CLIENT_ID o TGC_REDIRECT_URI su Vercel'});
 const state=c.randomBytes(16).toString('hex');
 await kv('SET','tgc:oauth:state:'+state,'1','EX','600');
 const qs=new URLSearchParams({client_id:process.env.TGC_OAUTH_CLIENT_ID,redirect_uri:process.env.TGC_REDIRECT_URI,state});
 return res.json({url:TGC_BASE+'/loginricettivo.aspx?'+qs})}
if(a==='gc_manual_issue'){ // solo admin: emette una Guest Card per date/ospiti scelti a mano, senza prenotazione sul sito
 const R=/^\d{4}-\d\d-\d\d$/,email=String(b.email||'').trim().toLowerCase(),personeMax=Math.min(Math.max(+b.ospiti||1,1),12);
 if(!R.test(b.da)||!R.test(b.a)||b.a<=b.da)return res.status(400).json({err:'Date non valide'});
 if(!/.+@.+\..+/.test(email))return res.status(400).json({err:'Email non valida'});
 if(!process.env.TGC_CARD_TYPE_ID)return res.status(500).json({err:'Guest Card non configurata sul server (manca TGC_CARD_TYPE_ID su Vercel)'});
 const codice='MAN-'+c.randomBytes(3).toString('hex').toUpperCase();let tgc;
 try{tgc=await emettiGuestCardTGC({dal:b.da,al:b.a,email,personeMax,codice})}
 catch(e){return res.status(502).json({err:'Errore dal sistema Trentino Guest Card: '+e.message})}
 const rec={codice,gc_id:tgc.QrCode||'',nome:String(b.nome||'').slice(0,80),email,da:b.da,a:b.a,ospiti:personeMax,apt:String(b.apt||'').slice(0,20),note:String(b.note||'').slice(0,200),creato:new Date().toISOString()};
 const list=(await jg('gc:manual'))||[];list.unshift(rec);await kv('SET','gc:manual',JSON.stringify(list.slice(0,300)));
 return res.json(rec)}
if(a==='gc_manual_list')return res.json((await jg('gc:manual'))||[]);
if(a==='gc_tipologie'){ // solo admin: elenco tipologie card, serve una volta per trovare il TGC_CARD_TYPE_ID da mettere su Vercel
 try{return res.json(await tgcCall('TipologieCard.ashx'))}
 catch(e){return res.status(502).json({err:e.message})}}
if(a==='gc_attributi'){ // solo admin: verifica se una tipologia card richiede idAttributo
 const idTipologiaCard=req.query.idTipologiaCard||b.idTipologiaCard;
 if(!idTipologiaCard)return res.status(400).json({err:'Manca idTipologiaCard'});
 try{return res.json(await tgcCall('AttributiCard.ashx?idTipologiaCard='+encodeURIComponent(idTipologiaCard)))}
 catch(e){return res.status(502).json({err:e.message})}}
if(a==='checkin_stato'||a==='checkin_segna'){ // Gestione: check-in online di una prenotazione (sito o foglio): com'è, e segnarlo a mano fatto / non fatto
 const config=await cfg(req),x=await findBooking(config,String(b.code||'').trim().toUpperCase());
 if(!x)return res.status(404).json({err:'Prenotazione non trovata'});
 if(a==='checkin_segna'){await CK.segna(x,b.on!==false);
  await E.log({lvl:'INFO',msg:'Check-in di '+x.code+(b.on!==false?' segnato come fatto dal titolare':' tolto dal titolare (di nuovo da fare)')}).catch(()=>{})}
 return res.json(await CK.stato(x.code,{come:true}))}
if(a==='reg_conferma'){ // Gestione: conferma (o rimette «da verificare») una prenotazione del foglio che il foglio ha messo «da verificare»
 const code=String(b.codice||'').trim().toUpperCase(),row=(await E.registryRows()).find(r=>r.fonte!=='SITO'&&String(r.codice).toUpperCase()===code);
 if(!row)return res.status(404).json({err:'Prenotazione non trovata nel foglio'});
 if(row.stato!=='DA_VERIFICARE')return res.status(409).json({err:'Si conferma da qui solo una prenotazione «da verificare»: questa nel foglio è '+String(row.stato).toLowerCase().replace('_',' ')+'.'});
 await E.regConferma(row,b.on!==false);
 await E.log({lvl:'INFO',msg:'Prenotazione '+row.codice+' ('+row.fonte+') '+(b.on!==false?'confermata dal titolare dalla Gestione':'rimessa da verificare dalla Gestione')+(row.motivo?' · motivo del foglio: '+row.motivo:'')}).catch(()=>{});
 return res.json({ok:1,stato:b.on!==false?'confermata':'da_verificare'})}
if(a==='adm'){const config=await cfg(req),
  // Gestione mostra solo prenotazioni vere: una prenotazione «in attesa» (pagamento non completato) non è una prenotazione e non compare,
  // né nell'elenco né nel calendario (holds:false). Compare quando Stripe conferma il pagamento (o, se pagata su date in conflitto, «da verificare»).
  bk=(await E.bkAll()).filter(x=>x.stato!=='in_attesa').sort((x,y)=>String(x.creato).localeCompare(String(y.creato))),
  occupancy=await E.adminOccupancy(config,{fresh:false,holds:false}),sync=await E.syncState(config,{events:true}),ext=[];
 for(const f of sync.feeds){for(const e of (f.events||[]))ext.push({id:f.apt,da:e.start,a:e.end,src:{BOOKING:'Booking',AIRBNB:'Airbnb'}[f.source]||'Altro',t:String(e.summary||'').slice(0,60)});delete f.events}      // t: il titolo dell'evento (es. «Reserved», «Airbnb (Not available)»)
 const rows=(await E.registryRows()).filter(r=>r.stato!=='ANNULLATA');
 for(const r of rows)ext.push({id:r.apt||'',da:r.checkin,a:r.checkout,src:'Foglio'});
 // righe del foglio con il codice (per i template da copiare su Booking e Airbnb) e messaggi non letti (badge del menu);
 // per le prenotazioni manuali anche la nota del foglio (colonna NOTE: per esempio chi è l'ospite e quanto ha pagato)
 // stato vero della riga (non sempre «confermata»): «da verificare» si conferma dal sito (reg_conferma) e da allora vale come confermata
 const okDaTe=await E.regConfermate(rows).catch(()=>new Set()),statoReg=r=>r.stato==='DA_VERIFICARE'?(okDaTe.has(r.id)?'confermata':'da_verificare'):r.stato==='IN_ATTESA'?'richiesta':'confermata';
 const reg=rows.map(r=>Object.assign({codice:r.codice,fonte:r.fonte,apt:r.apt||'',da:r.checkin,a:r.checkout,notti:r.notti,ospiti:r.ospiti,stato:statoReg(r)},r.stato==='DA_VERIFICARE'?{motivo:r.motivo||'',confermataDaTe:okDaTe.has(r.id)}:{},r.fonte==='MANUALE'?{note:r.note||''}:{}));
 // orizzonte: fin dove si prenota dal sito (regola fissa del motore di disponibilità), mostrato in Gestione → Regole di prenotazione
 return res.json({bk,ext,occupancy,sync,reg,msgNonLetti:await MSG.nonLettiHost().catch(()=>0),orizzonte:{mesi:AV.GUEST_MONTHS,ultimoGiorno:AV.maxBookingDate(Date.now())}})}
// ---- Messaggi (Gestione): conversazioni, risposte, template, regole automatiche, messaggi programmati ----
if(a==='msg_inbox')return res.json(await MSG.inbox(await E.bkAll()));
if(a==='msg_thread'||a==='msg_reply'||a==='msg_prog_add'){const bk=await E.bkGet(String(b.code||'').trim().toUpperCase());
 if(!bk)return res.status(404).json({err:'Conversazione non trovata'});
 if(a==='msg_thread')return res.json(Object.assign(await MSG.perHost(bk.code,b.v,b.lo),{prenotazione:{code:bk.code,nome:bk.nome||'',email:bk.email||'',tel:bk.tel||'',apt:bk.id,dal:bk.da,al:bk.a,ospiti:bk.ospiti,notti:bk.notti,stato:bk.stato},scrivibile:chatOk({origine:'sito',stato:bk.stato})}));
 if(!chatOk({origine:'sito',stato:bk.stato}))return res.status(409).json({err:'Si può scrivere solo alle prenotazioni confermate'});
 try{if(a==='msg_prog_add')return res.json(await MSG.programma(bk.code,b.testo,b.quando,b.foto));
  // nonTradurre: il titolare ha tolto la spunta «Traduci anche in…» (la pagina lo manda solo se la casella c'era): il messaggio non si traduce nemmeno alla lettura
  return res.json(await MSG.daHost(bk.code,b.testo,{verso:b.traduci===false||b.nonTradurre===true?null:await MSG.linguaDi(bk.code),nonTradurre:b.nonTradurre===true,booking:bk,site:siteOf(req),foto:b.foto}))}catch(e){return msgErr(res,e)}}
if(a==='msg_tpl')return res.json({templates:await MSG.templates(),variabili:require('./_messaggi.js').VARIABILI,regole:await MSG.regole()});      // con le regole: l'invio automatico si sceglie anche nel template
if(a==='msg_tpl_save')try{return res.json({templates:await MSG.salvaTemplates(b.templates)})}catch(e){return msgErr(res,e)}
if(a==='msg_auto'){const bks=await E.bkAll(),by=new Map(bks.map(x=>[x.code,x]));
 return res.json({regole:await MSG.regole(),templates:await MSG.templates(),prossimi:await MSG.prossimi(bks,7),programmati:(await MSG.programmati()).map(p=>Object.assign({},p,{nome:(by.get(p.code)||{}).nome||'',apt:(by.get(p.code)||{}).id||''})),impostazioni:await MSG.impostazioni(),traduzione:TR.attiva(),traduttore:TR.nome()})}
if(a==='msg_auto_save')try{return res.json({regole:await MSG.salvaRegole(b.regole,((await cfg(req)).apts||[]).map(p=>p.id))})}catch(e){return msgErr(res,e)}
if(a==='msg_tpl_auto_save')try{return res.json(await MSG.salvaInsieme(b.templates,b.regole,((await cfg(req)).apts||[]).map(p=>p.id)))}catch(e){return msgErr(res,e)}      // template con i loro invii automatici
if(a==='msg_salta')try{await MSG.salta(b.regola,b.code,b.salta!==false);return res.json({ok:1})}catch(e){return msgErr(res,e)}
if(a==='msg_prog_del'){await MSG.annullaProgrammato(b.id);return res.json({ok:1})}
if(a==='msg_imp_save')try{return res.json(await MSG.salvaImpostazioni(b))}catch(e){return msgErr(res,e)}
// ---- Pulizie (Gestione → Operatività → Pulizie): per ogni arrivo come preparare i letti (m = matrimoniale, s = singoli) e una nota per chi pulisce ----
// KV pul:info, un campo per prenotazione: il codice (sito, Booking, Airbnb) oppure cal:<appartamento>:<arrivo> per quelle viste solo nei calendari iCal.
// Valore {letto, nota, a}: a = giorno di partenza; le voci dei soggiorni finiti da oltre 60 giorni si tolgono da sole alla lettura.
// Letti a contatore (mat = matrimoniali 0–3, sing = singoli 0–6, solo se almeno uno) e culla (solo se sì); letto m/s è la scelta di prima, che vale
// ancora per le voci già salvate (e per una pagina vecchia rimasta aperta) finché non ci sono i contatori.
if(a==='pul_info'){const h=(await kv('HGETALL','pul:info'))||[],e=Array.isArray(h)?h:Object.entries(h).flat(),o={},vecchie=[],lim=addDays(todayRome(),-60);
 for(let i=0;i+1<e.length;i+=2){let v=null;try{v=JSON.parse(e[i+1])}catch{}if(!v||(v.a&&v.a<lim))vecchie.push(e[i]);else o[e[i]]=v}
 if(vecchie.length)await kv('HDEL','pul:info',...vecchie).catch(()=>{});
 return res.json(o)}
if(a==='pul_set'){const k=String(b.k||'').trim();if(!/^[A-Za-z0-9:._-]{3,80}$/.test(k))return res.status(400).json({err:'Prenotazione non valida'});
 const conta=(v,max)=>Math.max(0,Math.min(max,parseInt(v,10)||0)),mat=conta(b.mat,3),sing=conta(b.sing,6),culla=b.culla===true;
 const letto=mat||sing?'':b.letto==='m'||b.letto==='s'?b.letto:'',nota=String(b.nota||'').replace(/\s+/g,' ').trim().slice(0,200),partenza=/^\d{4}-\d\d-\d\d$/.test(b.a||'')?b.a:'',fuori=b.fuori===true;      // fuori: tolta dal testo per le pulizie
 if(!letto&&!nota&&!fuori&&!mat&&!sing&&!culla){await kv('HDEL','pul:info',k);return res.json({ok:1})}
 await kv('HSET','pul:info',k,JSON.stringify(Object.assign({letto,nota,a:partenza},mat||sing?{mat,sing}:{},culla?{culla:true}:{},fuori?{fuori:true}:{})));return res.json({ok:1,letto,nota,fuori,mat,sing,culla})}
// ---- Da fare (Gestione → Oggi): spunte delle cose da fare e cose scritte a mano dal titolare ----
// KV todo = {dal, fatti:{id: giorno della spunta}, manuali:[{id, testo, creata, fatto}]}. Le voci automatiche (registrare gli ospiti su Alloggiati Web
// a ogni arrivo, ISTAT a fine mese) le calcola la pagina; qui si ricorda solo quando sono state spuntate. dal = primo giorno della lista:
// gli arrivi di prima non diventano cose da fare. Una voce spuntata resta (sbiadita) fino a sera e dal giorno dopo non c'è più:
// le voci a mano spuntate prima di oggi si tolgono alla lettura, le spunte delle voci automatiche dopo 120 giorni (la pagina guarda gli ultimi 90).
const RE_TODO=/^[A-Za-z0-9:._-]{3,80}$/;
const todoGet=async()=>{const t=(await jg('todo'))||{},oggi=todayRome(),lim=addDays(oggi,-120);let cambiato=!t.dal;
 const o={dal:t.dal||oggi,fatti:{},manuali:[]};
 for(const[k,v]of Object.entries(t.fatti||{}))if(RE_TODO.test(k)&&AV.isIso(v)&&v>=lim)o.fatti[k]=v;else cambiato=true;
 for(const m of(Array.isArray(t.manuali)?t.manuali:[]))if(m&&m.id&&!(m.fatto&&m.fatto<oggi))o.manuali.push(m);else cambiato=true;
 if(cambiato)await kv('SET','todo',JSON.stringify(o));
 return Object.assign(o,{oggi})};
if(a==='todo_get')return res.json(await todoGet());
if(a==='todo_check'){const id=String(b.id||'').trim();if(!RE_TODO.test(id))return res.status(400).json({err:'Voce non valida'});
 const t=await todoGet(),oggi=t.oggi,m=t.manuali.find(x=>x.id===id);delete t.oggi;
 if(m)m.fatto=b.fatto?oggi:'';else if(b.fatto)t.fatti[id]=oggi;else delete t.fatti[id];
 await kv('SET','todo',JSON.stringify(t));return res.json(Object.assign(t,{oggi}))}
if(a==='todo_add'){const testo=String(b.testo||'').replace(/\s+/g,' ').trim().slice(0,200);if(!testo)return res.status(400).json({err:'Scrivi cosa c\'è da fare'});
 const t=await todoGet(),oggi=t.oggi;delete t.oggi;if(t.manuali.length>=100)return res.status(400).json({err:'Troppe cose da fare: spunta o togli quelle vecchie'});
 t.manuali.push({id:'m-'+c.randomBytes(5).toString('hex'),testo,creata:oggi,fatto:''});
 await kv('SET','todo',JSON.stringify(t));return res.json(Object.assign(t,{oggi}))}
if(a==='todo_del'){const id=String(b.id||'').trim(),t=await todoGet(),oggi=t.oggi;delete t.oggi;
 t.manuali=t.manuali.filter(x=>x.id!==id);await kv('SET','todo',JSON.stringify(t));return res.json(Object.assign(t,{oggi}))}
if(a==='msg_fill'){ // un template compilato per una prenotazione del sito o del foglio (anteprima, testo da copiare nella chat di Booking o Airbnb)
 const config=await cfg(req),x=await findBooking(config,String(b.code||'').trim().toUpperCase(),{live:false});
 if(!x)return res.status(404).json({err:'Prenotazione non trovata'});
 return res.json({testo:require('./_messaggi.js').riempi(String(b.testo||'').slice(0,4000),x,config,siteOf(req),'it')})}
if(a==='busy_debug'){ // perché una data è occupata: elenco fonti per ogni giorno, vista ospite (con orizzonte e fail-closed)
 const config=await cfg(req),id=String(req.query.id||b.id||'');if(!E.aptExists(config,id))return res.status(404).json({err:'not found'});
 const occ=await E.occupancyOf(config,id,{mode:'guest',fresh:true}),from=todayRome(),out=[];
 for(let i=0;i<Math.min(Math.max(+req.query.days||120,1),400);i++){const d=addDays(from,i),s=occ.days[d]||[];out.push({date:d,busy:s.length>0,sources:[...new Set(s.map(x=>x.src))],reason:s.length?s[0].src:null,refs:s.map(x=>x.ref).filter(Boolean)})}
 return res.json({apt:id,status:occ.status,problems:occ.problems,feeds:occ.feeds,registry:occ.registry,asOf:occ.asOf,days:out})}
if(a==='stato'){const x=await E.bkGet(b.code);
 if(!x||!['richiesta','in_attesa','confermata','annullata'].includes(b.stato))return res.json({ok:1,changed:0});
 const was=x.stato;
 // Confermare a mano ciò che non lo è ancora (tipicamente "da_verificare"): prima si controllano le sovrapposizioni con le altre fonti.
 // Senza b.force la richiesta è respinta (409) con il dettaglio; con b.force la decisione è del titolare e ne resta traccia nella nota.
 if(b.stato==='confermata'&&was!=='confermata'){
  let cf;try{cf=await E.conflictsFor(await cfg(req),x)}catch(e){cf={status:'unverifiable',problems:[],conflicts:[]}}
  const dubbio=cf.conflicts.length>0||cf.status==='unverifiable';
  if(dubbio&&!b.force)return res.status(409).json({err:cf.conflicts.length?'Le date si sovrappongono ad altre prenotazioni.':'Disponibilità non verificabile in questo momento: sincronizza e riprova.',conflicts:cf.conflicts.slice(0,10),unverifiable:cf.status==='unverifiable'});
  if(dubbio)x.note='CONFERMATA A MANO DAL TITOLARE NONOSTANTE '+(cf.conflicts.length?'SOVRAPPOSIZIONE ('+cf.conflicts.slice(0,5).map(c=>c.date+' '+c.by.join('+')).join(', ')+')':'DISPONIBILITÀ NON VERIFICABILE')+' · '+new Date().toISOString();
  x.confermata_il=new Date().toISOString();
 }
 x.stato=b.stato;if(b.stato==='annullata'&&was!=='annullata')x.annullata_il=new Date().toISOString();
 await E.bkPut(x);
 if(b.stato==='annullata')await E.holdRelease(x.id,days(x.da,x.a),x.code).catch(()=>{});
 if(b.stato==='confermata'||b.stato==='annullata')await sheetUpsertBooking(x);   // il foglio resta allineato (con coda di ripresa)
 // Una prenotazione "da_verificare" era già pagata ma NON comunicata all'ospite: ora che il titolare la conferma gli parte la conferma (una sola volta).
 if(b.stato==='confermata'&&was==='da_verificare'&&x.pagamento&&/.+@.+\..+/.test(x.email||'')&&(await kv('SET','done:'+x.code+':mail_ospite',new Date().toISOString(),'NX'))==='OK'){
  let tk=null;try{tk=await ACC.issueForBooking(x,'mail')}catch(e){console.error('stato/token:',e.message)}
  const gm=require('./_mail.js').guestMail(x,process.env.SITE_URL||'https://'+req.headers.host,tk);
  if((await sendMail(x.email,gm.subject,gm.html,{text:gm.text,replyTo:REPLY_TO}))===false)await kv('DEL','done:'+x.code+':mail_ospite').catch(()=>{});
 }
 return res.json({ok:1,changed:1})}
// Annulla e rimborsa (Gestione): qualsiasi prenotazione del sito pagata, confermata o da verificare, senza limiti di data (api/_annulla.js)
if(a==='rimborsa'){const code=String(b.code||'').trim().toUpperCase();
 try{const o=await ANN.annulla(code,{da:'titolare',lingua:await MSG.linguaDi(code).catch(()=>''),site:siteOf(req)});return res.json({ok:1,gia:!!o.gia,booking:o.booking})}
 catch(e){return errOut(res,e)}}
// Ricevute (Gestione): richieste degli ospiti, invio del file all'ospite, stato
if(a==='ricevute')return res.json({ricevute:await RIC.elenco()});
if(a==='ricevuta_invia'||a==='ricevuta_stato'){const code=String(b.code||'').trim().toUpperCase();
 try{if(a==='ricevuta_stato')return res.json({ricevuta:await RIC.segna(code,String(b.stato||''))});
  const x=await findBooking(await cfg(req),code,{live:false});if(!x)return res.status(404).json({err:'Prenotazione non trovata'});
  return res.json({ricevuta:await RIC.invia(x,x.fonte==='sito'?await E.bkGet(code):null,b,{site:siteOf(req)})})}
 catch(e){return errOut(res,e)}}
if(a==='book_del'){const x=await E.bkGet(b.code);if(!x)return res.json({ok:1,removed:0});
 if(x.stato==='confermata'||x.stato==='da_verificare'){ // lo storico confermato non si cancella: diventa "annullata" (resta nel foglio per audit e riconciliazione)
  x.stato='annullata';x.annullata_il=new Date().toISOString();await E.bkPut(x);await E.holdRelease(x.id,days(x.da,x.a),x.code).catch(()=>{});await sheetUpsertBooking(x);
  return res.json({ok:1,removed:0,annullata:1})}
 await E.bkDel(x.code);await E.holdRelease(x.id,days(x.da,x.a),x.code).catch(()=>{});return res.json({ok:1,removed:1})}
if(a==='event_add'){const list=(await jg('events'))||[];if(!b.title||!b.date)return res.status(400).json({err:'Titolo e data obbligatori'});
 list.push({id:c.randomBytes(4).toString('hex'),title:String(b.title).slice(0,200),date:String(b.date).slice(0,10),time:String(b.time||'').slice(0,20),location:String(b.location||'').slice(0,200),url:absUrl(b.url).slice(0,400),source:'La Columbera'});
 await kv('SET','events',JSON.stringify(list));return res.json({ok:1})}
if(a==='event_del'){let list=(await jg('events'))||[];list=list.filter(x=>x.id!==b.id);await kv('SET','events',JSON.stringify(list));return res.json({ok:1})}
if(a==='up'){const m=/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(b.img||'');if(!m)return res.status(400).json({err:'Immagine non valida'});
 try{const o=await put('foto/'+String(b.id).replace(/\W/g,'')+'/f.jpg',Buffer.from(m[2],'base64'),{access:'public',contentType:m[1],addRandomSuffix:true});return res.json({url:o.url})}
 catch(e){console.error('up:',e&&e.name,String(e&&e.message||e).slice(0,160));return res.status(503).json({err:blobErr(e),code:'BLOB'})}}
if(a==='save'){const old=await cfg(req),pre=AV.parseNoticeInput(b,old);if(pre.err)return res.status(400).json({err:pre.err});
 // versione aperta da chi salva (rev); senza rev (pagina di gestione non aggiornata) o con force (il titolare ha scelto «salva comunque») non si controlla
 const rev=b.force||b.rev==null||b.rev===''?'':String(Math.max(0,parseInt(b.rev,10)||0));
 if(rev!==''&&rev!==String(+(await kv('GET','cfg:rev'))||0))return res.status(409).json(CFG_CAMBIATA);
 // campi di contenuto nuovi: una pagina di gestione non aggiornata (non li invia) non deve cancellare quelli già salvati
 const oa=new Map((old.apts||[]).map(x=>[String(x.id),x])),saved=(p,k)=>p[k]!==undefined?p[k]:(oa.get(String(p.id))||{})[k],ostr=(v,n)=>v===undefined?undefined:String(v).trim().slice(0,n);
 const n={chi:String(b.chi||'').slice(0,4000),preavvisoGiorni:pre.giorni,checkinOra:pre.ora,ical:{},closed:{},apts:(b.apts||[]).map(p=>({id:String(p.id),nome:String(p.nome).slice(0,80),sotto:String(p.sotto||'').slice(0,120),testo:String(p.testo).slice(0,4000),dettagli:ostr(saved(p,'dettagli'),6000),servizi:ostr(saved(p,'servizi'),4000),cin:ostr(saved(p,'cin'),40),cipat:ostr(saved(p,'cipat'),40),infoOspiti:ostr(saved(p,'infoOspiti'),8000),infoRiservate:ostr(saved(p,'infoRiservate'),2000),cassetta:ostr(saved(p,'cassetta'),40),base:+p.base||0,inclusi:+p.inclusi||1,extra:+p.extra||0,extraSteps:(Array.isArray(p.extraSteps)?p.extraSteps:[]).map(v=>Math.max(0,+v||0)).slice(0,12),max:+p.max||1,min:+p.min||1,minPeriodi:(p.minPeriodi||[]).filter(q=>q.da&&q.a&&q.a>=q.da).map(q=>({da:q.da,a:q.a,min:Math.max(1,+q.min||1)})),blocked:Object.fromEntries(Object.entries(p.blocked||{}).filter(([k,v])=>v&&/^\d{4}-\d\d-\d\d$/.test(k)).map(([k])=>[k,true])),foto:(p.foto||[]).map(String),periodi:(p.periodi||[]).filter(q=>q.da&&q.a).map(q=>({da:q.da,a:q.a,prezzo:+q.prezzo||0})),prices:Object.fromEntries(Object.entries(p.prices||{}).filter(([k,v])=>v!=null&&v!=='').map(([k,v])=>[k,+v]))}))};
 for(const k of Object.keys(b.ical||{}))n.ical[k]=String(b.ical[k]||'');
 for(const k of Object.keys(b.closed||{}))n.closed[k]=!!b.closed[k];
 // area clienti: orario di check-out (vuoto = non mostrarlo), da quanti giorni prima dell'arrivo si vedono le informazioni riservate, numero WhatsApp.
 // Un campo non inviato (pagina di gestione non aggiornata) tiene il valore già salvato.
 if(b.checkoutOra!==undefined&&b.checkoutOra!==''&&!RE_HHMM.test(b.checkoutOra))return res.status(400).json({err:'Orario di check-out non valido: usa il formato HH:MM (es. 10:00) oppure lascialo vuoto'});
 if(b.infoGiorni!==undefined&&infoGiorni({infoGiorni:b.infoGiorni})!==Number(b.infoGiorni))return res.status(400).json({err:'Giorni per le informazioni riservate non validi: un numero intero da 0 a 30'});
 const keepG=(k,f)=>{const v=b[k]!==undefined?b[k]:old[k];if(v!==undefined)n[k]=f(v)};
 keepG('checkoutOra',v=>RE_HHMM.test(v)?v:'');keepG('infoGiorni',v=>infoGiorni({infoGiorni:v}));keepG('whatsapp',v=>String(v||'').replace(/[^\d+ ]/g,'').trim().slice(0,20));
 // Luoghi e Convenzioni: null = si torna a quelli di js/dintorni.js; non inviati (pagina di gestione non aggiornata) = restano quelli salvati
 for(const[k,f]of[['luoghi',luoghiOk],['convenzioni',convOk]]){const v=b[k]!==undefined?b[k]:old[k];if(Array.isArray(v))n[k]=f(v)}
 // Home: non inviata (pagina di gestione non aggiornata) = resta quella salvata; vuota o null = tutto torna ai testi e alle foto di partenza
 {const h=homeOk(b.home!==undefined?b.home:old.home);if(h)n.home=h}
 const w=await kv('EVAL',LUA_CFG_SET,'2','cfg','cfg:rev',JSON.stringify(n),rev);
 if(!Array.isArray(w)||+w[0]!==1)return res.status(409).json(CFG_CAMBIATA);      // un altro salvataggio è arrivato proprio adesso
 const keep=new Set(blobUrls(n));      // le foto tolte si cancellano solo a salvataggio riuscito
 for(const u of blobUrls(old))if(!keep.has(u))await del(u).catch(()=>{});
 await E.refreshFeeds(n,{force:true}).catch(()=>{});   // nuovi URL iCal: scarico subito, così il sito non resta "non verificabile" fino al prossimo giro
 return res.json({ok:1,rev:+w[1]||0})}
res.status(404).json({err:'?'})}catch(e){console.error('x:',a,String(e&&e.message||e).slice(0,160));res.status(500).json({err:'Errore interno: riprova tra qualche minuto.'})}};
module.exports=handler;
module.exports.kv=kv;module.exports.kvp=kvp;module.exports.engine=E;module.exports.cfg=cfg;
module.exports.sheetAppend=sheetAppend;module.exports.sheetUpsertBooking=sheetUpsertBooking;module.exports.getBk=E.bkAll;
module.exports.checkin=CK;module.exports.OWNER_EMAIL=OWNER_EMAIL;module.exports.REPLY_TO=REPLY_TO;module.exports.access=ACC;module.exports.APT_LABEL=APT_LABEL;module.exports.F2=F2;module.exports.sendMail=sendMail;module.exports.auth=auth;module.exports.stripePk=stripePk;
