// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const T = window.__TAURI__;
const invoke = T.core.invoke;

const $ = (sel) => document.querySelector(sel);

/** Crea un elemento: el('div', {class: 'x', onclick: fn}, figli…) */
function el(tag, attrs = {}, ...figli) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const f of figli.flat()) if (f != null) e.append(f);
  return e;
}

const MAX_RIGHE = 20000;          // righe tenute a schermo per ogni esecuzione
const MAX_TESTO = 400000;         // caratteri dell'uscita tenuti in memoria
const MAX_TESTO_STORICO = 100000; // caratteri dell'uscita salvati nella cronologia
const MAX_CRONOLOGIA = 50;        // esecuzioni ricordate
const RE_SEGNAPOSTO = () => /\{\{\s*([^{}]+?)\s*\}\}/g;

let dati = datiVuoti();
let sistemaInfo = { sistema: 'windows', shell: ['powershell'], portatile: true, cartella: '' };
const esecuzioni = new Map();     // id → esecuzione o terminale (aperti in una scheda)
const silenziose = new Map();     // id → collegamenti senza scheda (rilevamento della distribuzione)
let corrente = null;              // id della scheda mostrata
let contatore = 0;
let ultimoMovimento = Date.now();

// ============================================================ preferenze locali (lingua e tema)

// Lingua e tema si ricordano anche fuori dall'archivio, così la schermata della password è già come la vuoi.
// Stanno nei dati del motore web, che in modo portatile sono accanto al programma.
function leggiPref(chiave, predefinito) {
  try { return localStorage.getItem('cmdrack.' + chiave) || predefinito; } catch (_) { return predefinito; }
}
function salvaPref(chiave, valore) {
  try { localStorage.setItem('cmdrack.' + chiave, valore); } catch (_) { /* non essenziale */ }
}

/** Colori del terminale ricavati dal tema in uso */
function temaTerminale() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  const nomi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
                'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
  const tema = { background: v('--out-bg'), foreground: v('--out-fg'), cursor: v('--out-fg'), selectionBackground: v('--out-sel') };
  nomi.forEach((n, i) => { tema[n] = v('--ansi-' + i); });
  return tema;
}

/** «auto» segue il sistema, «light» e «dark» lo forzano */
function applicaTema(scelta) {
  const r = document.documentElement;
  if (scelta === 'light' || scelta === 'dark') r.dataset.tema = scelta; else delete r.dataset.tema;
  for (const x of esecuzioni.values()) if (x.term) x.term.options.theme = temaTerminale();
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applicaTema(leggiPref('tema', 'auto')));

// ============================================================ dati e archivio cifrato

function datiVuoti() {
  return { versione: 3, comandi: [], macchine: [], rapidi: [], cronologia: [],
           gruppi: { comandi: { ordine: [], chiusi: [] }, macchine: { ordine: [], chiusi: [] } },
           impostazioni: { bloccoMinuti: 10, lingua: 'auto', tema: 'auto', aggiornamenti: true, aggControllo: 0, aggSaltata: '' } };
}

function normalizza(d) {
  const v = datiVuoti();
  return { ...v, ...d, versione: 3,
    comandi: Array.isArray(d.comandi) ? d.comandi : [],
    macchine: Array.isArray(d.macchine) ? d.macchine : [],
    rapidi: Array.isArray(d.rapidi) ? d.rapidi : [],
    cronologia: Array.isArray(d.cronologia) ? d.cronologia : [],
    gruppi: ['comandi', 'macchine'].reduce((o, k) => {
      const g = (d.gruppi && d.gruppi[k]) || {};
      o[k] = { ordine: Array.isArray(g.ordine) ? g.ordine : [], chiusi: Array.isArray(g.chiusi) ? g.chiusi : [] };
      return o;
    }, {}),
    impostazioni: { ...v.impostazioni, ...(d.impostazioni || {}) } };
}

/** Pochi comandi di esempio, adatti al sistema su cui gira il programma */
function esempi() {
  const id = () => crypto.randomUUID();
  const windows = sistemaInfo.sistema === 'windows';
  const base = { gruppo: t('ex.group'), cartella: '', conferma: false, macchinaId: '' };
  return { ...datiVuoti(),
    comandi: windows ? [
      { id: id(), ...base, nome: t('ex.ps_version'), descrizione: t('ex.ps_version_desc'), shell: 'powershell', os: 'windows',
        script: '$PSVersionTable.PSVersion' },
      { id: id(), ...base, nome: t('ex.sys_info'), descrizione: t('ex.sys_info_desc'), shell: 'powershell', os: 'windows',
        script: 'Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, LastBootUpTime\nGet-PSDrive -PSProvider FileSystem' },
    ] : [
      { id: id(), ...base, nome: t('ex.sys_info'), descrizione: t('ex.sys_info_desc'), shell: 'bash', os: sistemaInfo.sistema,
        script: 'uname -a\nuptime\ndf -h' },
    ] };
}

let codaSalvataggio = Promise.resolve();
/** Salva tutto nell'archivio cifrato (un salvataggio alla volta, in ordine) */
function salvaDati() {
  codaSalvataggio = codaSalvataggio.then(async () => {
    try {
      await invoke('vault_salva', { json: JSON.stringify(dati) });
    } catch (e) {
      await avviso(t('c.save_fail'), testoErrore(e));
    }
  });
  return codaSalvataggio;
}

// ============================================================ blocco

let modoBlocco = 'apri';
// Vero se l'archivio si apre con la password vuota: l'utente ha scelto di non averne
// (per esempio perché ha già cifrato tutto il disco). Allora niente schermata, niente blocco e niente PIN.
let senzaPassword = false;

/** Mostra il programma con i dati appena letti */
async function entra(letti, senza) {
  dati = letti;
  senzaPassword = senza;
  $('#blocco').hidden = true;
  $('#app').hidden = false;
  ultimoMovimento = Date.now();
  impostaLingua(dati.impostazioni.lingua);
  applicaTema(dati.impostazioni.tema);
  salvaPref('lingua', dati.impostazioni.lingua);
  salvaPref('tema', dati.impostazioni.tema);
  $('#blocca-ora').hidden = senzaPassword;
  await mostraPrincipale();
  // Solo ad archivio aperto (prima il programma non si collega a niente), qualche secondo dopo
  setTimeout(() => controllaAggiornamenti(false), 3000);
}

/** Prova ad aprire l'archivio con la password vuota. Vero se era senza password e il programma è aperto. */
async function provaSenzaPassword() {
  let json;
  try { json = await invoke('vault_apri', { password: '' }); } catch (_) { return false; }
  await entra(normalizza(JSON.parse(json)), true);
  return true;
}

async function mostraBlocco() {
  const esiste = await invoke('vault_esiste');
  if (esiste && await provaSenzaPassword()) return;
  $('#app').hidden = true;
  $('#blocco').hidden = false;
  $('#b-errore').textContent = '';
  $('#b-password').value = $('#b-password2').value = $('#b-pin').value = '';
  impostaLingua(leggiPref('lingua', 'auto'));
  applicaTema(leggiPref('tema', 'auto'));
  modoBlocco = esiste ? 'apri' : 'crea';
  const crea = modoBlocco === 'crea';
  $('#b-password2').hidden = $('#b-pin').hidden = $('#b-pin-nota').hidden = $('#b-senza').hidden = !crea;
  $('#blocco-titolo').textContent = crea ? t('lock.title.create') : 'CmdRack';
  $('#b-vai').textContent = crea ? t('lock.create') : t('lock.open');
  $('#b-password').placeholder = crea ? t('lock.pw.new') : t('lock.pw');
  $('#blocco-testo').textContent = crea ? t('lock.text.create') : t('lock.text.open');
  $('#b-password').focus();
}

$('#blocco-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const errore = $('#b-errore'), vai = $('#b-vai');
  errore.textContent = '';
  const password = $('#b-password').value;
  vai.disabled = true;
  const etichetta = vai.textContent;
  vai.textContent = t('lock.wait');
  try {
    let letti;
    if (modoBlocco === 'crea') {
      if (password.length < 4) throw t('err.pw_short');
      if (password !== $('#b-password2').value) throw t('err.pw_mismatch');
      const pin = $('#b-pin').value;
      letti = esempi();
      await invoke('vault_crea', { password, pin: pin || null, json: JSON.stringify(letti) });
    } else {
      letti = normalizza(JSON.parse(await invoke('vault_apri', { password })));
    }
    await entra(letti, false);
  } catch (e) {
    errore.textContent = testoErrore(e);
    $('#b-password').select();
  } finally {
    vai.disabled = false;
    vai.textContent = etichetta;
    $('#b-password').value = $('#b-password2').value = $('#b-pin').value = '';
  }
});

/** «Continua senza password» (solo alla prima apertura): crea l'archivio con la password vuota, dopo l'avvertimento */
$('#b-senza').addEventListener('click', async () => {
  if (modoBlocco !== 'crea') return;
  if (!await chiedi(t('lock.nopw_title'), t('lock.nopw_text'), t('lock.nopw_btn'))) return;
  try {
    const iniziali = esempi();
    await invoke('vault_crea', { password: '', pin: null, json: JSON.stringify(iniziali) });
    await entra(iniziali, true);
  } catch (e) {
    $('#b-errore').textContent = testoErrore(e);
  }
});

async function mostraPrincipale() {
  try {
    const info = await invoke('vault_info');
    $('#percorso-dati').textContent = info.percorso;
    $('#percorso-dati').title = info.percorso;
  } catch (_) { /* non essenziale */ }
  disegnaElenco();
  seleziona(null);
}

/** Blocca il programma: ferma tutto, cancella i dati dalla memoria e torna alla schermata della password */
async function blocca(automatico = false) {
  if ($('#app').hidden || senzaPassword) return;     // senza password non c'è niente da bloccare
  const attivi = [...esecuzioni.values()].filter((r) => r.stato === 'in corso');
  if (attivi.length && !automatico) {
    if (!await chiedi(t('c.lock_title'), t('c.lock_text', attivi.length), t('c.lock_btn'))) return;
  }
  for (const r of attivi) await fermaEsecuzione(r);
  for (const r of esecuzioni.values()) { if (r.term) r.term.dispose(); r.contenitore.remove(); }
  esecuzioni.clear();
  corrente = null;
  dati = datiVuoti();
  statoApertura.clear();
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  for (const id of ['#elenco', '#cr-elenco', '#schede', '#rapidi', '#qk-miei', '#qk-pacchetti']) $(id).replaceChildren();
  $('#rapidi').hidden = true;
  try { await invoke('vault_blocca'); } catch (_) { /* già bloccato */ }
  await mostraBlocco();
}

$('#blocca-ora').addEventListener('click', () => blocca(false));
document.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyL') { ev.preventDefault(); blocca(false); }
}, true);

for (const tipo of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart']) {
  document.addEventListener(tipo, () => { ultimoMovimento = Date.now(); }, { capture: true, passive: true });
}
setInterval(() => {
  if ($('#app').hidden) return;
  const minuti = Number(dati.impostazioni.bloccoMinuti) || 0;
  if (!minuti) return;
  if ([...esecuzioni.values()].some((r) => r.stato === 'in corso')) return;
  if (Date.now() - ultimoMovimento >= minuti * 60000) blocca(true);
}, 5000);

// ============================================================ finestre di dialogo

// La X in alto a destra fa come il pulsante indicato in data-come («Chiudi», «Annulla» o «Più tardi»)
document.addEventListener('click', (e) => {
  const x = e.target.closest('.x-chiudi');
  if (!x) return;
  const pulsante = document.getElementById(x.dataset.come);
  if (pulsante) pulsante.click(); else x.closest('dialog').close();
});


/** Domanda con «Conferma» e «Annulla»: restituisce true o false */
function chiedi(titolo, testo, etichetta = t('dlg.confirm')) {
  return new Promise((risolvi) => {
    const d = $('#conferma');
    $('#c-titolo').textContent = titolo;
    $('#c-testo').textContent = testo;
    $('#c-si').textContent = etichetta;
    $('#c-no').hidden = false;
    d.addEventListener('close', () => risolvi(d.returnValue === 'si'), { once: true });
    d.returnValue = 'no';
    d.showModal();
  });
}

/** Messaggio con il solo «OK» */
function avviso(titolo, testo) {
  return new Promise((risolvi) => {
    const d = $('#conferma');
    $('#c-titolo').textContent = titolo;
    $('#c-testo').textContent = testo;
    $('#c-si').textContent = t('dlg.ok');
    $('#c-no').hidden = true;
    d.addEventListener('close', () => risolvi(), { once: true });
    d.returnValue = 'si';
    d.showModal();
  });
}

// ============================================================ elenco di macchine e comandi

const trovaMacchina = (id) => dati.macchine.find((m) => m.id === id);
const pacchettiDi = (m) => (Array.isArray(m.pacchetti) ? m.pacchetti : ['generale']);

function etichettaShell(s) {
  return TESTI.en['sh.' + s] ? t('sh.' + s) : s;
}

function inEsecuzione(comandoId) {
  for (const r of esecuzioni.values()) if (r.comandoId === comandoId && r.stato === 'in corso') return r;
  return null;
}

/** Un comando per un altro sistema operativo non si mostra (quelli sulle macchine valgono ovunque) */
function visibile(c) {
  return !c.os || c.macchinaId || c.os === sistemaInfo.sistema;
}

/** Raggruppa per nome del gruppo (chiave '' = senza gruppo) nell'ordine scelto dall'utente: i gruppi
 *  che non ha mai spostato vengono dopo, nell'ordine in cui compaiono */
function raggruppa(lista, sezione) {
  const gruppi = new Map();
  for (const x of lista) {
    const g = (x.gruppo || '').trim();
    if (!gruppi.has(g)) gruppi.set(g, []);
    gruppi.get(g).push(x);
  }
  const ordine = dati.gruppi[sezione].ordine;
  const scelti = ordine.filter((g) => gruppi.has(g));
  const altri = [...gruppi.keys()].filter((g) => !ordine.includes(g));
  return [...scelti, ...altri].map((g) => [g, gruppi.get(g)]);
}

const statoApertura = new Map();   // gruppo aperto o chiuso a mano in questa sessione (prevale su «chiuso di serie»)
const chiaveGruppo = (sezione, g) => sezione + '|' + g;

/** Le chiavi di tutti i gruppi di una sezione, nell'ordine in cui si vedono (senza filtro di ricerca) */
function gruppiInOrdine(sezione) {
  const lista = sezione === 'macchine' ? dati.macchine : dati.comandi.filter(visibile);
  return raggruppa(lista, sezione).map(([g]) => g);
}

async function spostaGruppo(sezione, g, verso) {
  const ordine = gruppiInOrdine(sezione);
  const i = ordine.indexOf(g);
  const j = i + verso;
  if (i < 0 || j < 0 || j >= ordine.length) return;
  [ordine[i], ordine[j]] = [ordine[j], ordine[i]];
  dati.gruppi[sezione].ordine = ordine;
  await salvaDati();
  disegnaElenco();
}

async function commutaChiuso(sezione, g) {
  const chiusi = dati.gruppi[sezione].chiusi;
  const ora = chiusi.includes(g);
  dati.gruppi[sezione].chiusi = ora ? chiusi.filter((x) => x !== g) : [...chiusi, g];
  statoApertura.set(chiaveGruppo(sezione, g), ora);       // l'effetto si vede subito
  await salvaDati();
  disegnaElenco();
}

/** Menu delle opzioni di un gruppo: sposta su, sposta giù, tieni chiuso */
function apriMenuGruppo(bottone, sezione, g) {
  const esistente = document.getElementById('menu-gruppo');
  if (esistente) esistente.remove();
  const ordine = gruppiInOrdine(sezione);
  const i = ordine.indexOf(g);
  const chiuso = dati.gruppi[sezione].chiusi.includes(g);
  const voce = (testo, attiva, azione) => el('button', { type: 'button', disabled: !attiva,
    onclick: async () => { m.remove(); await azione(); } }, testo);
  const m = el('div', { id: 'menu-gruppo', class: 'menu-nuovo menu-gruppo' },
    voce('▲ ' + t('grp.up'), i > 0, () => spostaGruppo(sezione, g, -1)),
    voce('▼ ' + t('grp.down'), i >= 0 && i < ordine.length - 1, () => spostaGruppo(sezione, g, 1)),
    voce(spunta(chiuso) + t('grp.closed'), true, () => commutaChiuso(sezione, g)));
  document.body.append(m);
  const r = bottone.getBoundingClientRect();
  // sotto il pulsante; se non ci sta, sopra
  m.style.top = Math.max(8, r.bottom + 4 + m.offsetHeight > window.innerHeight - 8 ? r.top - m.offsetHeight - 4 : r.bottom + 4) + 'px';
  m.style.left = Math.max(8, r.right - m.offsetWidth) + 'px';
  const chiudi = (ev) => { if (!m.contains(ev.target)) { m.remove(); document.removeEventListener('click', chiudi, true); } };
  setTimeout(() => document.addEventListener('click', chiudi, true), 0);
}
const spunta = (acceso) => (acceso ? '✔ ' : '    ');

/** Il gruppo come blocco ripiegabile, con il suo pulsante delle opzioni */
function bloccoGruppo(sezione, g, etichetta, ricerca) {
  const chiave = chiaveGruppo(sezione, g);
  const aperto = ricerca ? true : statoApertura.has(chiave) ? statoApertura.get(chiave) : !dati.gruppi[sezione].chiusi.includes(g);
  const det = el('details', { class: 'gruppo', open: aperto });
  const opzioni = ricerca ? null : el('button', { type: 'button', class: 'gruppo-opzioni', title: t('grp.options'),
    onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); apriMenuGruppo(ev.currentTarget, sezione, g); } }, '⋮');
  det.append(el('summary', {}, el('span', { class: 'gruppo-nome' }, etichetta), opzioni));
  det.addEventListener('toggle', () => { if (!$('#cerca').value.trim()) statoApertura.set(chiave, det.open); });
  return det;
}

function disegnaElenco() {
  const q = $('#cerca').value.trim().toLowerCase();
  const box = $('#elenco');
  box.replaceChildren();

  const macchine = dati.macchine.filter((m) =>
    !q || `${m.nome} ${m.host} ${m.gruppo || ''}`.toLowerCase().includes(q));
  const comandi = dati.comandi.filter((c) => {
    if (!visibile(c)) return false;
    const m = trovaMacchina(c.macchinaId);
    return !q || `${c.nome} ${c.descrizione || ''} ${c.gruppo || ''} ${m ? m.nome : ''}`.toLowerCase().includes(q);
  });

  if (macchine.length || !q) {
    box.append(el('div', { class: 'sezione-titolo' }, t('side.machines')));
    if (!macchine.length) box.append(el('p', { class: 'nessuno' }, t('side.nomachines')));
    for (const [g, lista] of raggruppa(macchine, 'macchine')) {
      const det = bloccoGruppo('macchine', g, g || t('side.machgroup'), !!q);
      for (const m of lista) {
        det.append(el('div', { class: 'voce macchina' },
          el('button', { class: 'esegui', type: 'button', title: t('side.connect'), onclick: () => apriTerminale(m) },
            el('span', { class: 'play pc' }, '🖥'),
            el('span', { class: 'testi' }, el('b', {}, m.nome), el('small', {}, `${m.utente}@${m.host}:${m.porta}`))),
          el('button', { class: 'modifica', type: 'button', title: t('side.edit'), onclick: () => apriEditorMacchina(m) }, '✎')));
      }
      box.append(det);
    }
  }

  if (comandi.length || !q) {
    box.append(el('div', { class: 'sezione-titolo' }, t('side.commands')));
    if (!comandi.length) {
      box.append(el('p', { class: 'nessuno' }, dati.comandi.some(visibile) ? t('side.nomatch') : t('side.nocommands')));
    }
    for (const [g, lista] of raggruppa(comandi, 'comandi')) {
      const det = bloccoGruppo('comandi', g, g || t('side.nogroup'), !!q);
      for (const c of lista) {
        const attivo = inEsecuzione(c.id);
        const m = trovaMacchina(c.macchinaId);
        const dove = c.tipo === 'sequenza' ? `⛓ ${t('seq.count', (c.passi || []).length)}` : c.macchinaId ? `${c.tipo === 'sync' ? '⇪ ' : ''}🖥 ${m ? m.nome : t('side.machine_missing')}${c.tipo === 'sync' && c.remota ? ':' + c.remota : ''}` : '';
        const piccolo = [dove, c.descrizione].filter(Boolean).join(' · ');
        det.append(el('div', { class: 'voce' },
          el('button', { class: 'esegui' + (attivo ? ' attivo' : ''), type: 'button',
              title: attivo ? t('side.running') : t('side.run'), onclick: () => avvia(c) },
            el('span', { class: 'play' }, attivo ? '●' : '▶'),
            el('span', { class: 'testi' }, el('b', {}, c.nome), piccolo ? el('small', {}, piccolo) : null)),
          el('button', { class: 'modifica', type: 'button', title: t('side.edit'), onclick: () => apriEditor(c) }, '✎')));
      }
      box.append(det);
    }
  }
}

/** Ridisegna tutto quello che dipende dai dati o dalla lingua */
function ridisegnaTutto() {
  disegnaElenco();
  disegnaSchede();
  aggiornaStato();
  disegnaRapidi();
}

// ============================================================ uscita a schermo


/** Trasforma il testo con i codici colore ANSI (ESC[…m) in elementi <span>; gli altri codici si tolgono */
function nodiAnsi(testo, classeBase) {
  testo = testo.replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '').replace(/\x1b[=>]/g, '');
  if (!testo.includes('\x1b')) {
    return [el('span', { class: classeBase || null }, testo)];
  }
  const nodi = [];
  let stile = { fg: null, grassetto: false };
  const pezzi = testo.split(/\x1b\[([0-9;]*)m/);
  for (let i = 0; i < pezzi.length; i++) {
    if (i % 2 === 0) {
      if (pezzi[i]) {
        const s = el('span', { class: classeBase || null }, pezzi[i]);
        if (stile.fg) s.style.color = stile.fg;
        if (stile.grassetto) s.style.fontWeight = '700';
        nodi.push(s);
      }
    } else {
      const codici = pezzi[i] === '' ? [0] : pezzi[i].split(';').map(Number);
      for (const c of codici) {
        if (c === 0) stile = { fg: null, grassetto: false };
        else if (c === 1) stile.grassetto = true;
        else if (c === 22) stile.grassetto = false;
        else if (c >= 30 && c <= 37) stile.fg = `var(--ansi-${c - 30})`;
        else if (c >= 90 && c <= 97) stile.fg = `var(--ansi-${c - 90 + 8})`;
        else if (c === 39) stile.fg = null;
      }
    }
  }
  return nodi;
}

function creaEsecuzione(id, comando, extra = {}) {
  const terminale = extra.tipo === 'terminale';
  const contenitore = terminale ? el('div', { class: 'terminale', hidden: true }) : el('pre', { class: 'uscita', hidden: true });
  const r = {
    id, tipo: 'comando', comandoId: comando ? comando.id : null, nome: comando ? comando.nome : extra.nome,
    inizio: Date.now(), stato: 'in corso', codice: null, fermato: false, storica: false, remoto: false,
    testo: '', righe: 0, parzialeTesto: '', parzialeEl: null, riporto: '',
    fase: 'attivo',          // «connessione» finché il collegamento SSH non è aperto
    ultimoDato: 0, ultimoInput: 0, giro: 1, nonLetto: false, elPallino: null,
    contenitore,
    ...extra,
  };
  if (!terminale) nuovaParziale(r);
  $('#uscita-wrap').append(contenitore);
  esecuzioni.set(id, r);
  return r;
}

function nuovaParziale(r) {
  r.parzialeTesto = '';
  r.parzialeEl = el('div');
  r.contenitore.append(r.parzialeEl);
}

function disegnaParziale(r, classe) {
  r.parzialeEl.replaceChildren(...nodiAnsi(r.parzialeTesto, classe));
}

function inFondo(r) {
  const c = r.contenitore;
  return c.scrollTop + c.clientHeight >= c.scrollHeight - 40;
}

/** Aggiunge testo all'uscita come farebbe un terminale: \n va a capo, \r riscrive la riga */
function scrivi(r, testo, classe) {
  if (r.tipo === 'silenzioso') { r.testo += testo; return; }
  if (r.tipo === 'terminale') { r.term.write(testo); return; }
  const segui = inFondo(r);
  // Negli errori dei comandi scritti qui il nome del file provvisorio non dice niente: si sostituisce
  testo = testo.split(r.id + '.ps1').join('comando').split(r.id + '.sh').join('comando')
    .replace(/[A-Za-z]:\\[^\r\n:]*?\\lavoro\\comando/g, 'comando');
  r.testo = (r.testo + testo).slice(-MAX_TESTO);

  // \r\n e anche \r\r\n (un terminale remoto aggiunge un \r a quelli del programma) sono un semplice «a capo»
  testo = r.riporto + testo.replace(/\r+\n/g, '\n');
  r.riporto = '';
  if (testo.endsWith('\r')) { r.riporto = '\r'; testo = testo.slice(0, -1); }

  const righe = testo.split('\n');
  righe.forEach((riga, i) => {
    const pezzi = riga.split('\r');
    r.parzialeTesto += pezzi[0];
    for (let k = 1; k < pezzi.length; k++) r.parzialeTesto = pezzi[k];   // ritorno a capo senza nuova riga
    disegnaParziale(r, classe);
    if (i < righe.length - 1) {            // c'era un \n: la riga è finita
      nuovaParziale(r);
      r.righe++;
    }
  });

  while (r.contenitore.childElementCount > MAX_RIGHE) r.contenitore.firstElementChild.remove();
  if (segui) r.contenitore.scrollTop = r.contenitore.scrollHeight;
}

/** Riga intera con uno stile (titolo, info, fine…), sempre su una riga nuova */
function riga(r, testo, classe) {
  if (r.tipo === 'silenzioso') { r.errori.push(testo); return; }
  if (r.tipo === 'terminale') { r.term.write(`\r\n${testo}\r\n`); return; }
  if (r.parzialeTesto) { nuovaParziale(r); r.righe++; }
  r.parzialeEl.className = classe || '';
  r.parzialeEl.textContent = testo;
  nuovaParziale(r);
  r.righe++;
  r.contenitore.scrollTop = r.contenitore.scrollHeight;
}

/** Tutto il testo che si vede nella scheda (anche quello già scorso via), per «Copia tutto» */
function testoVisibile(r) {
  if (r.tipo === 'terminale') {
    const buf = r.term.buffer.active;
    const righe = [];
    for (let i = 0; i < buf.length; i++) {
      const l = buf.getLine(i);
      if (!l) continue;
      const s = l.translateToString(true);
      if (l.isWrapped && righe.length) righe[righe.length - 1] += s; else righe.push(s);
    }
    while (righe.length && !righe[righe.length - 1].trim()) righe.pop();
    return righe.join('\n');
  }
  return r.contenitore.innerText.replace(/\n+$/, '');
}

/** Pulisce lo schermo della scheda (il comando o il collegamento continua) */
function pulisciSchermo(r) {
  if (r.tipo === 'terminale') {
    r.term.clear();
    r.term.focus();
    return;
  }
  r.contenitore.replaceChildren();
  r.testo = '';
  r.righe = 0;
  r.riporto = '';
  nuovaParziale(r);
}

// ============================================================ schede

function secondi(ms) {
  const s = ms / 1000;
  if (s < 60) return (lingua === 'en' ? s.toFixed(1) : s.toFixed(1).replace('.', ',')) + ' s';
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s - m * 60)} s`;
}

/** Cosa sta facendo la scheda, per il colore del pallino:
    collegamento in corso · connesso · scambio di dati · in attesa di un tuo input · in esecuzione (silenzioso) ·
    finito bene · finito con errore · fermato · disconnesso */
function statoVisivo(r) {
  if (r.stato !== 'in corso') {
    if (r.tipo === 'terminale' || r.stato === 'disconnesso') return r.stato === 'errore' ? 'errore' : 'disconnesso';
    return r.stato;
  }
  if (r.fase === 'connessione') return 'connessione';
  if (Date.now() - r.ultimoDato < 1200) return 'scambio';
  if (inAttesaDiInput(r)) return 'attesa';
  return r.tipo === 'terminale' ? 'connesso' : 'lavoro';
}

// L'ultima riga a schermo, senza invio, che sembra una domanda: password, conferma, «?», «:»
const RE_DOMANDA = /(password|passphrase|parola d'ordine|\[[yYsSnN]\/[yYsSnN]\]|\([yYsSnN]\/[nN]\)|\(yes\/no[^)]*\)|\?|:)\s*$/i;

function inAttesaDiInput(r) {
  let riga = '';
  if (r.tipo === 'terminale') {
    const b = r.term.buffer.active;
    const l = b.getLine(b.baseY + b.cursorY);
    riga = l ? l.translateToString(true) : '';
  } else {
    riga = r.parzialeTesto;
  }
  return RE_DOMANDA.test(riga);
}

/** Aggiorna i colori dei pallini senza ridisegnare le schede */
function aggiornaPallini() {
  for (const r of esecuzioni.values()) {
    if (!r.elPallino) continue;
    const s = statoVisivo(r);
    if (r.elPallino.dataset.stato !== s) {
      r.elPallino.className = 'pallino ' + s;
      r.elPallino.dataset.stato = s;
      r.elPallino.title = t('ps.' + s);
    }
  }
}
setInterval(aggiornaPallini, 400);

function disegnaSchede() {
  const box = $('#schede');
  box.replaceChildren();
  for (const r of esecuzioni.values()) {
    const prefisso = r.storica ? '🕘 ' : r.tipo === 'terminale' ? '🖥 ' : '';
    r.elPallino = el('span', { class: 'pallino' });
    box.append(el('div', { class: 'scheda' + (r.id === corrente ? ' corrente' : '') + (r.nonLetto ? ' non-letto' : ''), role: 'tab',
        onclick: () => seleziona(r.id) },
      r.elPallino,
      el('span', { class: 'nome', title: r.nome }, prefisso + r.nome),
      el('button', { class: 'chiudi', type: 'button', title: t('tab.close'),
          onclick: (ev) => { ev.stopPropagation(); chiudiScheda(r.id); } }, '✕')));
  }
  aggiornaPallini();
}

function seleziona(id) {
  corrente = esecuzioni.has(id) ? id : null;
  if (esecuzioni.has(id)) esecuzioni.get(id).nonLetto = false;
  for (const r of esecuzioni.values()) r.contenitore.hidden = r.id !== corrente;
  $('#vuoto').hidden = esecuzioni.size > 0;
  disegnaSchede();
  aggiornaStato();
  disegnaRapidi();
  const r = esecuzioni.get(corrente);
  if (!r) return;
  if (r.tipo === 'terminale') {
    requestAnimationFrame(() => { try { r.fit.fit(); } catch (_) { /* non ancora visibile */ } r.term.focus(); });
  } else {
    r.contenitore.scrollTop = r.contenitore.scrollHeight;
  }
}

async function chiudiScheda(id) {
  const r = esecuzioni.get(id);
  if (!r) return;
  if (r.stato === 'in corso') {
    if (!await chiedi(t('c.still_title'), t('c.still_text', r.nome), t('c.still_btn'))) return;
    await fermaEsecuzione(r);
  }
  if (r.term) r.term.dispose();
  r.contenitore.remove();
  esecuzioni.delete(id);
  const ultima = [...esecuzioni.keys()].pop() || null;
  seleziona(id === corrente ? ultima : corrente);
  disegnaElenco();
}

function esitoTesto(r) {
  if (r.tipo === 'terminale' || r.stato === 'disconnesso') return r.stato === 'errore' ? t('out.conn_failed') : t('out.conn_closed');
  if (r.stato === 'ok') return t('out.ok');
  if (r.stato === 'fermato') return t('out.stopped');
  if (r.stato === 'errore') return r.codice == null ? t('out.notstarted') : t('out.error', r.codice);
  return t('out.running');
}

function aggiornaStato() {
  const r = esecuzioni.get(corrente);
  const testo = $('#stato-testo');
  const ferma = $('#ferma'), rilancia = $('#rilancia'), copia = $('#copia'), pulisci = $('#pulisci'), risposta = $('#risposta-riga');
  testo.className = '';
  rilancia.textContent = r && r.tipo === 'terminale' ? t('btn.reconnect') : t('btn.rerun');
  pulisci.textContent = t('btn.clear');
  if (!copia.dataset.occupato) copia.textContent = t('btn.copy');
  if (!r) {
    testo.textContent = t('status.none');
    ferma.hidden = rilancia.hidden = copia.hidden = pulisci.hidden = risposta.hidden = true;
    return;
  }
  const terminale = r.tipo === 'terminale';
  const durata = secondi((r.stato === 'in corso' ? Date.now() - r.inizio : r.durata) || 0);
  if (r.storica) {
    testo.textContent = t('status.history', new Date(r.inizio).toLocaleString(LINGUE[lingua]), durata, esitoTesto(r));
    testo.className = r.stato;
  } else if (r.stato === 'in corso') {
    const sv = statoVisivo(r);
    testo.textContent = (terminale ? t('status.connected', r.nome, durata) : t('status.running', durata)) + ' · ' + t('ps.' + sv);
    testo.className = sv === 'attesa' ? 'attesa' : 'in-corso';
  } else {
    testo.textContent = `${esitoTesto(r)} · ${durata}`;
    testo.className = r.stato;
  }
  ferma.textContent = terminale ? t('btn.disconnect') : t('btn.stop');
  ferma.hidden = r.stato !== 'in corso';
  risposta.hidden = r.stato !== 'in corso' || terminale;
  rilancia.hidden = r.storica || (terminale ? (r.stato === 'in corso' || !trovaMacchina(r.macchinaId))
    : (r.stato === 'in corso' || !dati.comandi.some((c) => c.id === r.comandoId)));
  pulisci.hidden = r.storica;
  copia.hidden = false;
}

setInterval(() => {
  const r = esecuzioni.get(corrente);
  if (r && r.stato === 'in corso') aggiornaStato();
}, 500);

// ============================================================ esecuzione

const datiMacchina = (m) => ({
  host: m.host, porta: Number(m.porta) || 22, utente: m.utente,
  password: m.password || null, chiave: m.chiave || null, passphrase: m.passphrase || null,
  impronta: m.impronta || null, sudoAutomatico: !!m.sudoAutomatico,
});

/** Apre il collegamento SSH; chiede se fidarsi di una macchina mai vista e segnala se la sua impronta è cambiata */
async function collegaSsh(r, m, script, cartella, cols, rows, invocazione = null) {
  const id = r.idAttivo || r.id;     // in una sequenza ogni passo ha il suo id
  for (let giro = 0; giro < 2; giro++) {
    try {
      await (invocazione ? invocazione() : invoke('ssh_avvia', { id, macchina: datiMacchina(m), script: script ?? null,
                                  cartella: cartella || '', cols, rows }));
      return true;
    } catch (e) {
      const s = String(e);
      if (s.startsWith('NUOVA_IMPRONTA:')) {
        const fp = s.slice('NUOVA_IMPRONTA:'.length);
        if (!await chiedi(t('fp.new_title', m.nome), t('fp.new_text', fp), t('fp.new_btn'))) {
          riga(r, t('fp.cancelled'), 'err');
          return false;
        }
        m.impronta = fp;
        await salvaDati();
        continue;
      }
      if (s.startsWith('IMPRONTA_CAMBIATA:')) {
        const fp = s.slice('IMPRONTA_CAMBIATA:'.length);
        if (!await chiedi(t('fp.changed_title', m.nome), t('fp.changed_text', m.impronta, fp), t('fp.changed_btn'))) {
          riga(r, t('fp.cancelled_changed'), 'err');
          return false;
        }
        m.impronta = fp;
        await salvaDati();
        continue;
      }
      riga(r, testoErrore(e), 'err');
      return false;
    }
  }
  return false;
}

async function avvia(c, daRilanciare = null) {
  const gia = inEsecuzione(c.id);
  if (gia) { seleziona(gia.id); return; }
  const m = c.macchinaId ? trovaMacchina(c.macchinaId) : null;
  if (c.macchinaId && !m) {
    await avviso(t('c.machine_missing_title'), t('c.machine_missing_text'));
    return;
  }
  if (c.conferma && !await chiedi(t('c.run_title', c.nome),
      [m ? t('c.run_on', m.nome) : '', c.descrizione || t('c.run_default')].filter(Boolean).join('\n'), t('c.run_btn'))) return;

  let r = daRilanciare, id;
  if (r) {
    // «Rilancia» riusa la stessa scheda: il vecchio testo resta, con un separatore
    id = r.id;
    Object.assign(r, { stato: 'in corso', fermato: false, codice: null, inizio: Date.now(), durata: 0, giro: r.giro + 1,
                       fase: 'attivo', ultimoDato: 0, testo: '' });
    riga(r, '─'.repeat(40), 'info');
  } else {
    id = 'r' + Date.now().toString(36) + (++contatore);
    r = creaEsecuzione(id, c, { remoto: !!m && c.tipo !== 'sync' });
  }
  seleziona(id);
  disegnaElenco();
  riga(r, `▶ ${c.nome}`, 'titolo');
  if (c.tipo === 'sequenza') { await eseguiSequenza(r, c); return; }
  if (!await lanciaComando(r, c, m, id)) finisci(r, null, 0, true);
}

/** Avvia un comando (sincronizzazione, script su una macchina o script locale) con l'id dato nella scheda r.
 *  Vale true se è partito: la fine arriva con l'evento «fine». Se non parte, l'errore è già scritto a schermo. */
async function lanciaComando(r, c, m, id) {
  const ora = new Date().toLocaleTimeString(LINGUE[lingua]);
  if (m && c.tipo === 'sync') {
    riga(r, `${c.cartella}  →  ${m.utente}@${m.host}:${c.remota}  ·  ${m.nome}  ·  ${ora}`, 'info');
    r.fase = 'connessione';
    const opzioni = { locale: c.cartella || '', remota: c.remota || '', elimina: !!c.elimina,
                      escludi: (c.escludi || '').split(/\r?\n/), modo: c.modo || 'conferma', dopo: c.script || '', dopoSempre: !!c.dopoSempre };
    const ok = await collegaSsh(r, m, null, '', 0, 0, () => invoke('ssh_sincronizza', { id, macchina: datiMacchina(m), opzioni }));
    r.fase = 'attivo';
    return ok;
  }
  if (m) {
    riga(r, `${m.utente}@${m.host}:${m.porta}  ·  ${m.nome}${c.cartella ? '  ·  ' + c.cartella : ''}  ·  ${ora}`, 'info');
    r.fase = 'connessione';
    const ok = await collegaSsh(r, m, c.script, c.cartella, 160, 40);
    r.fase = 'attivo';
    return ok;
  }
  riga(r, `${c.cartella || t('run.home')}  ·  ${etichettaShell(c.shell)}  ·  ${ora}`, 'info');
  try {
    await invoke('esegui', { id, script: c.script, cartella: c.cartella || '', shell: c.shell || sistemaInfo.shell[0] });
    return true;
  } catch (e) {
    riga(r, testoErrore(e), 'err');
    return false;
  }
}

/** Esegue i passi di una sequenza uno dopo l'altro nella stessa scheda. Si ferma al primo errore,
 *  salvo i passi con «vai avanti anche se fallisce». */
const passiInCorso = new Map();     // id di un passo → { chiudi }: la fine di un passo arriva con l'evento «fine»

function eseguiPasso(r, c, n) {
  return new Promise((risolvi) => {
    const m = c.macchinaId ? trovaMacchina(c.macchinaId) : null;
    if (c.macchinaId && !m) { riga(r, t('c.machine_missing_text'), 'err'); risolvi(null); return; }
    const id = `${r.id}.${n}`;
    passiInCorso.set(id, { r, chiudi: (codice) => { passiInCorso.delete(id); r.idAttivo = null; r.fase = 'attivo'; risolvi(codice); } });
    r.idAttivo = id;
    r.remoto = !!m && c.tipo !== 'sync';
    lanciaComando(r, c, m, id).then((ok) => { if (!ok) passiInCorso.get(id)?.chiudi(null); });
  });
}

/** Esegue i passi di una sequenza (anche sequenze dentro sequenze). Vale 0 se è andato tutto bene,
 *  il codice di uscita del passo che ha fermato tutto, o null se non è partito o è stato fermato. */
async function eseguiPassi(r, c, prefisso, livello) {
  const elenco = c.passi || [];
  for (let i = 0; i < elenco.length && !r.fermato; i++) {
    const p = elenco[i];
    const s = dati.comandi.find((x) => x.id === p.comandoId);
    const num = prefisso + (i + 1);
    if (i > 0) riga(r, '', null);
    riga(r, t('seq.step', num, elenco.length, s ? s.nome : '?'), 'titolo');
    let codice;
    if (!s) { riga(r, t('seq.step_missing'), 'err'); codice = null; }
    else if (s.tipo === 'sequenza') {
      if (livello >= 5) { riga(r, t('seq.too_deep'), 'err'); codice = null; }
      else codice = await eseguiPassi(r, s, num + '.', livello + 1);
    } else codice = await eseguiPasso(r, s, ++r.nPassi);
    if (r.fermato) return null;
    if (codice === 0) continue;
    riga(r, t('seq.step_failed', num), 'err');
    if (p.continua) { riga(r, t('seq.go_on'), 'info'); continue; }
    riga(r, t('seq.stopped'), 'err');
    return codice;
  }
  return 0;
}

async function eseguiSequenza(r, c) {
  r.nPassi = 0;
  const codice = await eseguiPassi(r, c, '', 0);
  finisci(r, r.fermato ? null : codice, 0, codice !== 0);
}

/** Apre un terminale SSH interattivo in una nuova scheda */
async function apriTerminale(m) {
  const id = 't' + Date.now().toString(36) + (++contatore);
  const doppioni = [...esecuzioni.values()].filter((x) => x.tipo === 'terminale' && x.macchinaId === m.id).length;
  const r = creaEsecuzione(id, null, { tipo: 'terminale', nome: m.nome + (doppioni ? ` (${doppioni + 1})` : ''),
                                       macchinaId: m.id, remoto: true });
  r.term = new Terminal({
    fontFamily: 'Consolas, "Cascadia Mono", "DejaVu Sans Mono", Menlo, monospace', fontSize: 14, cursorBlink: true, scrollback: 10000,
    theme: temaTerminale(),
  });
  r.fit = new FitAddon.FitAddon();
  r.term.loadAddon(r.fit);
  r.term.open(r.contenitore);
  r.term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    const copia = ev.ctrlKey && ev.code === 'KeyC' && (ev.shiftKey || r.term.hasSelection());
    if (copia) {
      navigator.clipboard.writeText(r.term.getSelection()).catch(() => {});
      r.term.clearSelection();
      return false;
    }
    if (ev.ctrlKey && ev.code === 'KeyV') {
      navigator.clipboard.readText().then((x) => { if (x) r.term.paste(x); }).catch(() => {});
      return false;
    }
    return true;
  });
  r.term.onData((d) => {
    r.ultimoInput = Date.now();      // l'eco di quello che scrivi non conta come «scambio di dati»
    if (r.stato === 'in corso') invoke('ssh_scrivi', { id, testo: d }).catch(() => {});
  });
  r.term.onResize(({ cols, rows }) => { if (r.stato === 'in corso') invoke('ssh_dimensioni', { id, cols, rows }).catch(() => {}); });

  seleziona(id);
  disegnaElenco();
  try { r.fit.fit(); } catch (_) { /* si adatta alla prima occasione */ }
  await collegaTerminale(r, m, 'term.connecting');
}

/** Apre (o riapre) il collegamento di un terminale già in una scheda */
async function collegaTerminale(r, m, chiave) {
  r.fase = 'connessione';
  r.term.write(`\x1b[36m${t(chiave, `${m.utente}@${m.host}:${m.porta}`)}\x1b[0m\r\n`);
  const ok = await collegaSsh(r, m, null, '', r.term.cols, r.term.rows);
  r.fase = 'attivo';
  if (!ok) { finisci(r, null, 0, true); return; }
  r.term.focus();
}

/** «Riconnetti»: stessa scheda, stesso schermo, nuova connessione */
async function riconnetti(r) {
  const m = trovaMacchina(r.macchinaId);
  if (!m || r.stato === 'in corso') return;
  Object.assign(r, { stato: 'in corso', fermato: false, codice: null, inizio: Date.now(), durata: 0, giro: r.giro + 1,
                     fase: 'connessione', ultimoDato: 0 });
  r.term.write('\r\n');
  seleziona(r.id);
  await collegaTerminale(r, m, 'term.reconnecting');
}

function finisci(r, codice, durata, fallito = false) {
  if (r.stato !== 'in corso') return;
  r.codice = codice;
  r.durata = durata || (Date.now() - r.inizio);
  if (r.tipo === 'terminale') {
    r.stato = fallito ? 'errore' : 'disconnesso';
    r.term.write(`\r\n\x1b[90m${t('term.closed', secondi(r.durata))}\x1b[0m\r\n`);
  } else {
    r.stato = r.fermato ? 'fermato' : codice === 0 ? 'ok' : 'errore';
    if (r.parzialeTesto) { nuovaParziale(r); r.righe++; }
    const etichetta = r.stato === 'ok' ? t('run.ok')
      : r.stato === 'fermato' ? t('run.stopped')
      : r.codice == null ? t('run.notstarted') : t('run.error', r.codice);
    riga(r, `${etichetta} · ${secondi(r.durata)}`, 'fine-' + r.stato);
  }

  dati.cronologia.unshift({ id: r.id + '#' + r.giro, comandoId: r.comandoId, nome: (r.tipo === 'terminale' ? '🖥 ' : '') + r.nome,
                            inizio: r.inizio, durata: r.durata, stato: r.stato, codice: r.codice,
                            testo: r.tipo === 'terminale' ? '' : r.testo.slice(-MAX_TESTO_STORICO) });
  dati.cronologia.length = Math.min(dati.cronologia.length, MAX_CRONOLOGIA);
  salvaDati();

  ridisegnaTutto();
}

async function fermaEsecuzione(r) {
  r.fermato = true;
  try { await invoke('ferma', { id: r.idAttivo || r.id }); } catch (_) { /* già finito */ }
}

/** Un messaggio del programma («codice» e argomenti separati da \x1f) nella lingua scelta, con la sua classe di colore */
function messaggioSistema(grezzo) {
  const [codice, ...a] = grezzo.split('\x1f');
  switch (codice) {
    case 'sync_riga': {
      const [segno, nome, dettaglio] = a;
      return [`${segno} ${nome}${dettaglio ? `  (${dettaglio})` : ''}\n`, { '+': 'eco', '~': 'fine-fermato', '-': 'err' }[segno] || null];
    }
    case 'sync_errore': return [`\n✖ ${testoErrore(a[0])}\n`, 'err'];
    case 'sync_chiedi': return [t('sys.sync_chiedi'), 'info'];
    case 'ssh_comando_rifiutato': return [`\n${t('sys.' + codice)}\n`, 'err'];
    case 'sync_riepilogo': return [`${t('sys.' + codice, ...a)}\n`, 'titolo'];
    default: return [`${t('sys.' + codice, ...a)}\n`, 'info'];
  }
}

T.event.listen('uscita', (e) => {
  let { id, flusso, testo } = e.payload;
  const r = esecuzioni.get(id) || silenziose.get(id) || (passiInCorso.get(id) || {}).r;
  if (!r) return;
  let classe = flusso === 'err' ? 'err' : null;
  if (flusso === 'sys') {
    [testo, classe] = messaggioSistema(testo);
    if (r.tipo === 'terminale') testo = testo.replace(/\n/g, '\r\n');
  }
  if (Date.now() - r.ultimoInput > 400) r.ultimoDato = Date.now();
  if (r.id !== corrente && r.tipo !== 'silenzioso') {
    r.nonLetto = true;
    if (r.elPallino && r.elPallino.parentElement) r.elPallino.parentElement.classList.add('non-letto');
  }
  scrivi(r, testo, classe);
});

T.event.listen('fine', (e) => {
  const { id, codice, durata_ms } = e.payload;
  const passo = passiInCorso.get(id);
  if (passo) { passo.chiudi(codice); return; }
  const s = silenziose.get(id);
  if (s) { if (s.fine) s.fine(codice); return; }
  const r = esecuzioni.get(id);
  if (r) finisci(r, codice, durata_ms);
});

$('#ferma').addEventListener('click', async () => {
  const r = esecuzioni.get(corrente);
  if (r && r.stato === 'in corso') {
    if (r.tipo !== 'terminale') riga(r, t('run.stop_requested'), 'info');
    await fermaEsecuzione(r);
  }
});

$('#rilancia').addEventListener('click', () => {
  const r = esecuzioni.get(corrente);
  if (!r) return;
  if (r.tipo === 'terminale') { riconnetti(r); return; }
  const c = dati.comandi.find((x) => x.id === r.comandoId);
  if (c) avvia(c, r);
});

$('#pulisci').addEventListener('click', () => {
  const r = esecuzioni.get(corrente);
  if (r) pulisciSchermo(r);
});

$('#copia').addEventListener('click', async () => {
  const r = esecuzioni.get(corrente);
  if (!r) return;
  const bottone = $('#copia');
  bottone.dataset.occupato = '1';
  try {
    await navigator.clipboard.writeText(testoVisibile(r));
    bottone.textContent = t('btn.copied');
  } catch (_) {
    bottone.textContent = t('btn.copyfail');
  }
  setTimeout(() => { delete bottone.dataset.occupato; bottone.textContent = t('btn.copy'); }, 1500);
  if (r.tipo === 'terminale') r.term.focus();
});

$('#risposta-riga').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const r = esecuzioni.get(corrente);
  const campo = $('#risposta');
  if (!r || r.stato !== 'in corso') return;
  const testo = campo.value;
  campo.value = '';
  try {
    // Il prompt è l'ultima riga a schermo: se parla di password o chiavi non si ripete quello che si è scritto
    const segreta = /password|parola d'ordine|passphrase|chiave|token|segret|secret/i.test(r.parzialeTesto);
    await invoke('rispondi', { id: r.idAttivo || r.id, testo });
    // Sulle macchine la risposta torna indietro da sola (eco del terminale remoto)
    if (!r.remoto) scrivi(r, (segreta && testo ? '••••••••' : testo) + '\n', 'eco');
  } catch (e) {
    riga(r, testoErrore(e), 'err');
  }
  campo.focus();
});

new ResizeObserver(() => {
  const r = esecuzioni.get(corrente);
  if (r && r.tipo === 'terminale') { try { r.fit.fit(); } catch (_) { /* nascosto */ } }
}).observe($('#uscita-wrap'));

// ============================================================ larghezza della barra a sinistra

const LATO_MIN = 220;

/** Imposta la larghezza della barra laterale (con un minimo, e lasciando spazio all'uscita) */
function impostaLarghezzaLato(px) {
  const max = Math.max(LATO_MIN, window.innerWidth - 360);
  px = Math.round(Math.min(Math.max(px, LATO_MIN), max));
  $('#app').style.setProperty('--larghezza-lato', px + 'px');
  return px;
}

(function () {
  const div = $('#divisore');
  const salvata = parseInt(leggiPref('larghezzaLato', ''), 10);
  if (salvata) impostaLarghezzaLato(salvata);
  window.addEventListener('resize', () => {
    const v = parseInt(leggiPref('larghezzaLato', ''), 10);
    if (v) impostaLarghezzaLato(v);
  });
  let ultima = 0;
  div.addEventListener('pointerdown', (ev) => {
    div.setPointerCapture(ev.pointerId);
    div.classList.add('trascina');
    document.body.classList.add('trascina-lato');
    ev.preventDefault();
  });
  div.addEventListener('pointermove', (ev) => {
    if (!div.hasPointerCapture(ev.pointerId)) return;
    ultima = impostaLarghezzaLato(ev.clientX - $('#app').getBoundingClientRect().left);
  });
  const fine = (ev) => {
    if (!div.classList.contains('trascina')) return;
    div.classList.remove('trascina');
    document.body.classList.remove('trascina-lato');
    if (ultima) salvaPref('larghezzaLato', String(ultima));
  };
  div.addEventListener('pointerup', fine);
  div.addEventListener('pointercancel', fine);
  // Doppio clic: torna alla larghezza di serie
  div.addEventListener('dblclick', () => {
    $('#app').style.removeProperty('--larghezza-lato');
    ultima = 0;
    try { localStorage.removeItem('cmdrack.larghezzaLato'); } catch (_) { /* non essenziale */ }
  });
  // Dalla tastiera: frecce a sinistra e a destra
  div.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const ora = $('#barra').getBoundingClientRect().width;
    ultima = impostaLarghezzaLato(ora + (ev.key === 'ArrowRight' ? 20 : -20));
    salvaPref('larghezzaLato', String(ultima));
  });
})();

// ============================================================ comandi rapidi (nel terminale)

/** Comandi rapidi di una macchina: i miei (per tutte o per lei) e i pacchetti che ha attivato */
function disegnaRapidi() {
  const box = $('#rapidi');
  const r = esecuzioni.get(corrente);
  const m = r && r.tipo === 'terminale' && r.stato === 'in corso' ? trovaMacchina(r.macchinaId) : null;
  if (!m) { box.hidden = true; return; }
  box.hidden = false;
  box.replaceChildren(el('span', { class: 'etichetta' }, '⚡ ' + t('qk.label')));

  let quanti = 0;
  for (const q of dati.rapidi) {
    if (q.macchinaId && q.macchinaId !== m.id) continue;
    box.append(chipRapido(r, q, true));
    quanti++;
  }
  for (const id of pacchettiDi(m)) {
    const p = PACCHETTI.find((x) => x.id === id);
    if (!p) continue;
    box.append(el('span', { class: 'gruppo-nome' }, nelLinguaggio(p.nome)));
    for (const cm of p.comandi) box.append(chipRapido(r, { ...cm, nome: nelLinguaggio(cm.nome) }, false));
    quanti++;
  }
  if (!quanti) box.append(el('span', { class: 'nessuno' }, t('qk.none')));
  box.append(el('button', { class: 'gestisci', type: 'button', onclick: apriGestioneRapidi }, '⚙ ' + t('qk.manage')));
}

function chipRapido(r, q, mio) {
  return el('button', { class: 'chip' + (mio ? ' mio' : '') + (q.conferma ? ' attenzione' : ''), type: 'button',
      title: q.testo, onclick: () => inviaRapido(r, q) }, q.nome);
}

const etichettaSegnaposto = (nome) => (ETICHETTE_SEGNAPOSTO[nome] ? nelLinguaggio(ETICHETTE_SEGNAPOSTO[nome]) : nome);

/** Chiede il valore dei {{segnaposto}} di un comando rapido: restituisce un oggetto nome → valore, o null se si annulla */
function chiediValori(titolo, nomi) {
  return new Promise((risolvi) => {
    const d = $('#segnaposto');
    $('#sp-titolo').textContent = t('qk.values', titolo);
    const campi = $('#sp-campi');
    campi.replaceChildren(...nomi.map((nome) => el('label', {}, el('span', {}, etichettaSegnaposto(nome)),
      el('input', { type: 'text', 'data-nome': nome, required: true }))));
    let inviato = false;
    const alInvio = () => { inviato = true; };
    $('#sp-form').addEventListener('submit', alInvio, { once: true });
    d.addEventListener('close', () => {
      $('#sp-form').removeEventListener('submit', alInvio);
      if (!inviato) { risolvi(null); return; }
      const v = {};
      campi.querySelectorAll('input').forEach((i) => { v[i.dataset.nome] = i.value; });
      risolvi(v);
    }, { once: true });
    d.showModal();
    campi.querySelector('input').focus();
  });
}
$('#sp-annulla').addEventListener('click', () => $('#segnaposto').close());

/** Scrive un comando rapido nel terminale (con Invio se previsto). Se contiene sudo e la macchina lo permette,
    il programma risponde da solo alla password per un minuto. */
async function inviaRapido(r, q) {
  if (r.stato !== 'in corso') return;
  const m = trovaMacchina(r.macchinaId);
  let testo = q.testo;
  const nomi = [...new Set([...testo.matchAll(RE_SEGNAPOSTO())].map((x) => x[1].trim()))];
  if (nomi.length) {
    const v = await chiediValori(q.nome, nomi);
    if (!v) { r.term.focus(); return; }
    testo = testo.replace(RE_SEGNAPOSTO(), (_, nome) => v[nome.trim()] ?? '');
  }
  if (q.conferma && !await chiedi(t('qk.confirm_title', q.nome), t('qk.confirm_text', m ? m.nome : '', testo), t('qk.send'))) {
    r.term.focus();
    return;
  }
  let dati_ = testo.replace(/\r?\n/g, '\r');
  if (q.invio !== false) dati_ += '\r';
  try {
    await invoke('ssh_rapido', { id: r.id, testo: dati_, sudo: /\bsudo\b/.test(testo) });
  } catch (e) {
    r.term.write(`\r\n${testoErrore(e)}\r\n`);
  }
  r.term.focus();
}

// ---- gestione dei comandi rapidi e dei pacchetti

function apriGestioneRapidi() {
  disegnaGestioneRapidi();
  $('#rapidi-gestione').showModal();
}

function disegnaGestioneRapidi() {
  const miei = $('#qk-miei');
  miei.replaceChildren();
  if (!dati.rapidi.length) miei.append(el('p', { class: 'nessuno' }, t('qk.empty_mine')));
  for (const q of dati.rapidi) {
    const m = trovaMacchina(q.macchinaId);
    miei.append(el('div', { class: 'qk-voce' },
      el('div', {}, el('b', {}, q.nome + (q.macchinaId ? ` · 🖥 ${m ? m.nome : '?'}` : '')), el('code', {}, q.testo)),
      el('button', { type: 'button', title: t('side.edit'), onclick: () => apriEditorRapido(q) }, '✎')));
  }
  const pk = $('#qk-pacchetti');
  pk.replaceChildren();
  for (const p of PACCHETTI) {
    const attive = dati.macchine.filter((m) => pacchettiDi(m).includes(p.id)).map((m) => m.nome);
    pk.append(el('details', { class: 'pacchetto-blocco' },
      el('summary', {}, nelLinguaggio(p.nome), el('small', {}, attive.length ? t('qk.pack_on', attive.join(', ')) : t('qk.pack_none'))),
      ...p.comandi.map((cm) => el('div', { class: 'qk-voce' },
        el('div', {}, el('b', {}, nelLinguaggio(cm.nome)), el('code', {}, cm.testo)),
        el('button', { type: 'button', onclick: () => copiaNeiMiei(cm) }, t('qk.copy'))))));
  }
}

async function copiaNeiMiei(cm) {
  dati.rapidi.push({ id: crypto.randomUUID(), nome: nelLinguaggio(cm.nome), testo: cm.testo, macchinaId: '',
                     invio: true, conferma: !!cm.conferma });
  await salvaDati();
  disegnaGestioneRapidi();
  disegnaRapidi();
}

let rapidoInModifica = null;

function apriEditorRapido(q) {
  rapidoInModifica = q || null;
  $('#qe-titolo').textContent = q ? t('qk.edit') : t('qk.edit_new');
  $('#qe-nome').value = q ? q.nome : '';
  $('#qe-testo').value = q ? q.testo : '';
  $('#qe-macchina').replaceChildren(el('option', { value: '' }, t('qk.scope_all')),
    ...dati.macchine.map((m) => el('option', { value: m.id }, `🖥 ${m.nome}`)));
  $('#qe-macchina').value = q && trovaMacchina(q.macchinaId) ? q.macchinaId : '';
  $('#qe-invio').checked = q ? q.invio !== false : true;
  $('#qe-conferma').checked = !!(q && q.conferma);
  for (const id of ['#qe-elimina', '#qe-su', '#qe-giu']) $(id).hidden = !q;
  $('#rapido-editor').showModal();
  $('#qe-nome').focus();
}

$('#qk-nuovo').addEventListener('click', () => apriEditorRapido(null));
$('#qk-chiudi').addEventListener('click', () => $('#rapidi-gestione').close());
$('#qe-annulla').addEventListener('click', () => $('#rapido-editor').close());

$('#qe-form').addEventListener('submit', async () => {
  const campi = {
    nome: $('#qe-nome').value.trim(),
    testo: $('#qe-testo').value,
    macchinaId: $('#qe-macchina').value,
    invio: $('#qe-invio').checked,
    conferma: $('#qe-conferma').checked,
  };
  if (rapidoInModifica) Object.assign(rapidoInModifica, campi);
  else dati.rapidi.push({ id: crypto.randomUUID(), ...campi });
  await salvaDati();
  disegnaGestioneRapidi();
  disegnaRapidi();
});

$('#qe-elimina').addEventListener('click', async () => {
  const q = rapidoInModifica;
  if (!q) return;
  if (!await chiedi(t('qk.del_title'), t('qk.del_text', q.nome), t('dlg.delete'))) return;
  dati.rapidi = dati.rapidi.filter((x) => x !== q);
  await salvaDati();
  $('#rapido-editor').close();
  disegnaGestioneRapidi();
  disegnaRapidi();
});

async function spostaRapido(verso) {
  const q = rapidoInModifica;
  if (!q) return;
  const i = dati.rapidi.indexOf(q), j = i + verso;
  if (j < 0 || j >= dati.rapidi.length) return;
  [dati.rapidi[i], dati.rapidi[j]] = [dati.rapidi[j], dati.rapidi[i]];
  await salvaDati();
  disegnaGestioneRapidi();
  disegnaRapidi();
}
$('#qe-su').addEventListener('click', () => spostaRapido(-1));
$('#qe-giu').addEventListener('click', () => spostaRapido(1));

// ============================================================ editor dei comandi

let inModifica = null; // comando in modifica, o null per uno nuovo

function aggiornaGruppiNota(datalist, lista) {
  const gruppi = [...new Set(lista.map((c) => (c.gruppo || '').trim()).filter(Boolean))];
  datalist.replaceChildren(...gruppi.map((g) => el('option', { value: g })));
}

/** Adatta l'editor a dove si esegue il comando (questo computer o una macchina) */
function riempiDove(scelto) {
  const sync = $('#e-tipo').value === 'sync';
  $('#e-dove').replaceChildren(...(sync ? [] : [el('option', { value: '' }, t('ed.where_local'))]),
    ...dati.macchine.map((m) => el('option', { value: m.id }, `🖥 ${m.nome} (SSH)`)));
  $('#e-dove').value = trovaMacchina(scelto) ? scelto : (sync && dati.macchine[0] ? dati.macchine[0].id : '');
}

/** I passi della sequenza in modifica: { comandoId, continua } */
let passiEditor = [];

/** Vero se la sequenza contiene (anche in fondo a una catena di sequenze) il comando con quell'id */
function sequenzaContiene(seq, id, visti = new Set()) {
  if (visti.has(seq.id)) return false;
  visti.add(seq.id);
  return (seq.passi || []).some((p) => {
    if (p.comandoId === id) return true;
    const x = dati.comandi.find((y) => y.id === p.comandoId);
    return !!x && x.tipo === 'sequenza' && sequenzaContiene(x, id, visti);
  });
}

/** I comandi che si possono usare come passo: tutti tranne se stesso; le sequenze solo se non creano un giro */
const comandiPerPassi = () => dati.comandi.filter((x) => x !== inModifica
  && (x.tipo !== 'sequenza' || !inModifica || !sequenzaContiene(x, inModifica.id)));

function disegnaPassiEditor() {
  const scelte = comandiPerPassi();
  const sposta = (i, verso) => {
    const j = i + verso;
    if (j < 0 || j >= passiEditor.length) return;
    [passiEditor[i], passiEditor[j]] = [passiEditor[j], passiEditor[i]];
    disegnaPassiEditor();
  };
  $('#e-passi').replaceChildren(...passiEditor.map((p, i) => {
    const sel = el('select', { onchange: () => { p.comandoId = sel.value; } },
      ...(scelte.some((x) => x.id === p.comandoId) ? [] : [el('option', { value: '' }, t('ed.seq_pick'))]),
      ...scelte.map((x) => el('option', { value: x.id }, `${x.tipo === 'sequenza' ? '⛓ ' : ''}${(x.gruppo || '').trim() ? x.gruppo.trim() + ' › ' : ''}${x.nome}`)));
    sel.value = scelte.some((x) => x.id === p.comandoId) ? p.comandoId : '';
    return el('div', { class: 'passo' },
      el('span', { class: 'passo-n' }, `${i + 1}.`),
      sel,
      el('label', { class: 'casella passo-continua' },
        el('input', { type: 'checkbox', checked: !!p.continua, onchange: (ev) => { p.continua = ev.target.checked; } }), t('ed.seq_continue')),
      el('button', { type: 'button', title: t('ed.up'), onclick: () => sposta(i, -1) }, '▲'),
      el('button', { type: 'button', title: t('ed.down'), onclick: () => sposta(i, 1) }, '▼'),
      el('button', { type: 'button', class: 'pericolo', title: t('dlg.delete'), onclick: () => { passiEditor.splice(i, 1); disegnaPassiEditor(); } }, '✕'));
  }));
}

$('#e-passo-nuovo').addEventListener('click', () => {
  const scelte = comandiPerPassi();
  passiEditor.push({ comandoId: scelte[0] ? scelte[0].id : '', continua: false });
  disegnaPassiEditor();
});

function adattaEditorDove() {
  const tipo = $('#e-tipo').value;
  const seq = tipo === 'sequenza';
  const sync = tipo === 'sync';
  const remoto = !seq && !!$('#e-dove').value;
  $('#e-sync').hidden = !sync;
  $('#e-seq').hidden = !seq;
  for (const id of ['#e-dove-riga', '#e-cartella-riga', '#e-script-riga']) $(id).hidden = seq;
  $('#e-shell-riga').hidden = remoto || sync;
  $('#e-os-riga').hidden = remoto || sync || seq;
  $('#e-sfoglia').hidden = remoto && !sync;
  $('#e-script').required = !sync && !seq;
  $('#e-cartella-etichetta').textContent = sync ? t('ed.sync_local') : remoto ? t('ed.folder_remote') : t('ed.folder_local');
  $('#e-script-etichetta').textContent = sync ? t('ed.sync_after') : remoto ? t('ed.script_remote') : t('ed.script_local');
  $('#e-script').placeholder = sync ? '' : remoto ? 'sudo apt update\nsudo apt -y upgrade'
    : sistemaInfo.sistema === 'windows' ? '.\\script.ps1' : './script.sh';
}

function apriEditor(c, tipoNuovo = 'comando') {
  inModifica = c || null;
  aggiornaGruppiNota($('#e-gruppi'), dati.comandi);
  $('#e-tipo').value = c ? (['sync', 'sequenza'].includes(c.tipo) ? c.tipo : 'comando') : tipoNuovo;
  passiEditor = c && Array.isArray(c.passi) ? c.passi.map((p) => ({ ...p })) : [];
  if (!c && tipoNuovo === 'sequenza') passiEditor.push({ comandoId: (comandiPerPassi()[0] || {}).id || '', continua: false });
  disegnaPassiEditor();
  riempiDove(c ? c.macchinaId : '');
  // I programmi con cui si può lanciare un comando locale su questo sistema
  const shell = [...sistemaInfo.shell];
  if (c && c.shell && !shell.includes(c.shell)) shell.push(c.shell);
  $('#e-shell').replaceChildren(...shell.map((s) => el('option', { value: s },
    sistemaInfo.shell.includes(s) ? etichettaShell(s) : t('sh.unavailable', etichettaShell(s)))));
  $('#editor-titolo').textContent = c ? t('ed.edit') : t('ed.new');
  $('#e-nome').value = c ? c.nome : '';
  $('#e-gruppo').value = c ? c.gruppo || '' : '';
  $('#e-descrizione').value = c ? c.descrizione || '' : '';
  $('#e-remota').value = c ? c.remota || '' : '';
  $('#e-modo').value = c && c.modo ? c.modo : 'conferma';
  $('#e-elimina-remoti').checked = !!(c && c.elimina);
  $('#e-dopo-sempre').checked = !!(c && c.dopoSempre);
  $('#e-escludi').value = c ? c.escludi || '' : '.git\n.DS_Store\nThumbs.db';
  $('#e-cartella').value = c ? c.cartella || '' : '';
  $('#e-shell').value = c && c.shell ? c.shell : sistemaInfo.shell[0];
  $('#e-os').value = c ? c.os || '' : '';
  $('#e-conferma').checked = !!(c && c.conferma);
  $('#e-script').value = c ? c.script : '';
  adattaEditorDove();
  for (const id of ['#e-elimina', '#e-duplica', '#e-su', '#e-giu']) $(id).hidden = !c;
  $('#editor').showModal();
  $('#e-nome').focus();
}

$('#e-dove').addEventListener('change', adattaEditorDove);
$('#e-tipo').addEventListener('change', () => {
  riempiDove($('#e-dove').value);
  if ($('#e-tipo').value === 'sequenza' && !passiEditor.length) {
    passiEditor.push({ comandoId: (comandiPerPassi()[0] || {}).id || '', continua: false });
    disegnaPassiEditor();
  }
  adattaEditorDove();
});

/** Pulsante «Nuovo»: comando, macchina o comando rapido */
$('#nuovo').addEventListener('click', () => {
  const menu = $('#nuovo-menu');
  if (menu) { menu.remove(); return; }
  const m = el('div', { id: 'nuovo-menu', class: 'menu-nuovo' },
    el('button', { type: 'button', onclick: () => { m.remove(); apriEditor(null); } }, t('menu.command')),
    el('button', { type: 'button', onclick: () => { m.remove(); apriEditor(null, 'sequenza'); } }, t('menu.sequence')),
    el('button', { type: 'button', onclick: () => { m.remove(); apriEditorMacchina(null); } }, t('menu.machine')),
    el('button', { type: 'button', onclick: () => { m.remove(); apriEditorRapido(null); } }, t('menu.quick')));
  $('.barra-testa').append(m);
  const chiudi = (ev) => { if (!m.contains(ev.target) && ev.target !== $('#nuovo')) { m.remove(); document.removeEventListener('click', chiudi, true); } };
  document.addEventListener('click', chiudi, true);
});
$('#e-annulla').addEventListener('click', () => $('#editor').close());

$('#e-sfoglia').addEventListener('click', async () => {
  try {
    const scelta = await T.dialog.open({ directory: true, multiple: false,
      defaultPath: $('#e-cartella').value || undefined, title: t('ed.folder_pick') });
    if (scelta) $('#e-cartella').value = scelta;
  } catch (e) { await avviso(t('ed.folder_fail'), String(e)); }
});

$('#editor-form').addEventListener('submit', async (ev) => {
  const sync = $('#e-tipo').value === 'sync';
  const seq = $('#e-tipo').value === 'sequenza';
  const remoto = !seq && !!$('#e-dove').value;
  if (seq && (!passiEditor.length || passiEditor.some((p) => !p.comandoId))) {
    ev.preventDefault();
    await avviso(t('ed.seq_need_title'), t('ed.seq_need_text'));
    return;
  }
  if (sync && !remoto) {
    ev.preventDefault();
    await avviso(t('ed.sync_need_machine_title'), t('ed.sync_need_machine_text'));
    return;
  }
  if (sync && ['', '/'].includes($('#e-remota').value.trim())) {
    ev.preventDefault();
    await avviso(t('ed.sync_need_machine_title'), t('ed.sync_need_remote'));
    return;
  }
  const campi = {
    tipo: seq ? 'sequenza' : sync ? 'sync' : 'comando',
    ...(seq ? { passi: passiEditor.map((p) => ({ comandoId: p.comandoId, continua: !!p.continua })) } : {}),
    remota: $('#e-remota').value.trim(),
    modo: $('#e-modo').value,
    elimina: $('#e-elimina-remoti').checked,
    dopoSempre: $('#e-dopo-sempre').checked,
    escludi: $('#e-escludi').value,
    nome: $('#e-nome').value.trim(),
    gruppo: $('#e-gruppo').value.trim(),
    descrizione: $('#e-descrizione').value.trim(),
    macchinaId: seq ? '' : $('#e-dove').value,
    cartella: seq ? '' : $('#e-cartella').value.trim(),
    shell: remoto || sync || seq ? (inModifica && inModifica.shell) || sistemaInfo.shell[0] : $('#e-shell').value,
    os: remoto || sync || seq ? '' : $('#e-os').value,
    conferma: $('#e-conferma').checked,
    script: seq ? '' : $('#e-script').value,
  };
  if (inModifica) Object.assign(inModifica, campi);
  else dati.comandi.push({ id: crypto.randomUUID(), ...campi });
  await salvaDati();
  disegnaElenco();
});

$('#e-elimina').addEventListener('click', async () => {
  if (!inModifica) return;
  const usatoIn = dati.comandi.filter((s) => s.tipo === 'sequenza' && (s.passi || []).some((p) => p.comandoId === inModifica.id));
  if (!await chiedi(t('ed.del_title'), t('ed.del_text', inModifica.nome) + (usatoIn.length ? '\n\n' + t('ed.del_in_seq', usatoIn.map((s) => s.nome).join(', ')) : ''), t('dlg.delete'))) return;
  dati.comandi = dati.comandi.filter((c) => c !== inModifica);
  for (const s of usatoIn) s.passi = s.passi.filter((p) => p.comandoId !== inModifica.id);
  await salvaDati();
  $('#editor').close();
  disegnaElenco();
});

$('#e-duplica').addEventListener('click', async () => {
  if (!inModifica) return;
  const copia = { ...inModifica, id: crypto.randomUUID(), nome: `${inModifica.nome} ${t('ed.copy')}` };
  if (Array.isArray(copia.passi)) copia.passi = copia.passi.map((p) => ({ ...p }));
  dati.comandi.splice(dati.comandi.indexOf(inModifica) + 1, 0, copia);
  await salvaDati();
  disegnaElenco();
  $('#editor').close();
  apriEditor(copia);
});

/** Scambia il comando con il vicino dello stesso gruppo */
async function sposta(verso) {
  if (!inModifica) return;
  const gruppo = (inModifica.gruppo || '').trim();
  const i = dati.comandi.indexOf(inModifica);
  for (let j = i + verso; j >= 0 && j < dati.comandi.length; j += verso) {
    if ((dati.comandi[j].gruppo || '').trim() === gruppo) {
      [dati.comandi[i], dati.comandi[j]] = [dati.comandi[j], dati.comandi[i]];
      await salvaDati();
      disegnaElenco();
      return;
    }
  }
}
$('#e-su').addEventListener('click', () => sposta(-1));
$('#e-giu').addEventListener('click', () => sposta(1));

$('#cerca').addEventListener('input', disegnaElenco);

// ============================================================ editor delle macchine

let macchinaInModifica = null;

function disegnaCasellePacchetti(attivi) {
  $('#m-pacchetti').replaceChildren(...PACCHETTI.map((p) => el('label', {},
    el('input', { type: 'checkbox', value: p.id, checked: attivi.includes(p.id) }), nelLinguaggio(p.nome))));
}

const pacchettiScelti = () => [...document.querySelectorAll('#m-pacchetti input:checked')].map((i) => i.value);

function apriEditorMacchina(m) {
  macchinaInModifica = m || null;
  aggiornaGruppiNota($('#m-gruppi'), dati.macchine);
  $('#m-titolo').textContent = m ? t('ma.edit') : t('ma.new');
  $('#m-nome').value = m ? m.nome : '';
  $('#m-gruppo').value = m ? m.gruppo || '' : '';
  $('#m-host').value = m ? m.host : '';
  $('#m-porta').value = m ? m.porta : 22;
  $('#m-utente').value = m ? m.utente : '';
  $('#m-password').value = m ? m.password || '' : '';
  $('#m-password').type = 'password';
  $('#m-sudo').checked = !!(m && m.sudoAutomatico);
  $('#m-chiave').value = m ? m.chiave || '' : '';
  $('#m-passphrase').value = m ? m.passphrase || '' : '';
  $('#m-impronta').value = m ? m.impronta || '' : '';
  disegnaCasellePacchetti(m ? pacchettiDi(m) : ['generale']);
  $('#m-rileva-esito').textContent = '';
  for (const id of ['#m-elimina', '#m-duplica']) $(id).hidden = !m;
  $('#macchina').showModal();
  $('#m-nome').focus();
}

$('#m-annulla').addEventListener('click', () => $('#macchina').close());
$('#m-mostra').addEventListener('click', () => {
  const c = $('#m-password');
  c.type = c.type === 'password' ? 'text' : 'password';
});
$('#m-dimentica').addEventListener('click', () => { $('#m-impronta').value = ''; });

$('#m-carica-chiave').addEventListener('click', async () => {
  try {
    const scelta = await T.dialog.open({ directory: false, multiple: false, title: t('ma.loadkey_title') });
    if (!scelta) return;
    $('#m-chiave').value = await invoke('leggi_testo_file', { percorso: scelta });
  } catch (e) { await avviso(t('ma.loadkey_fail'), testoErrore(e)); }
});

/** La macchina come è scritta ora nel modulo (anche se non ancora salvata) */
function macchinaDaModulo() {
  return {
    id: macchinaInModifica ? macchinaInModifica.id : 'nuova',
    nome: $('#m-nome').value.trim(),
    gruppo: $('#m-gruppo').value.trim(),
    host: $('#m-host').value.trim(),
    porta: Number($('#m-porta').value),
    utente: $('#m-utente').value.trim(),
    password: $('#m-password').value,
    sudoAutomatico: $('#m-sudo').checked,
    chiave: $('#m-chiave').value.trim(),
    passphrase: $('#m-passphrase').value,
    impronta: $('#m-impronta').value.trim(),
    pacchetti: pacchettiScelti(),
  };
}

/** Si collega alla macchina, legge che sistema è e spunta i pacchetti giusti */
$('#m-rileva').addEventListener('click', async () => {
  const esito = $('#m-rileva-esito'), bottone = $('#m-rileva');
  const temp = macchinaDaModulo();
  if (!temp.host || !temp.utente) { esito.textContent = t('ma.fill_first'); return; }
  bottone.disabled = true;
  esito.textContent = t('ma.detecting');
  const sil = { id: 's' + Date.now().toString(36) + (++contatore), tipo: 'silenzioso', nome: temp.nome || temp.host, testo: '', errori: [],
                ultimoDato: 0, ultimoInput: 0 };
  silenziose.set(sil.id, sil);
  const finito = new Promise((risolvi) => { sil.fine = risolvi; setTimeout(() => risolvi(null), 25000); });
  try {
    if (await collegaSsh(sil, temp, SCRIPT_RILEVAMENTO, '', 160, 40)) {
      await finito;
      const r = pacchettiDaRilevamento(sil.testo);
      disegnaCasellePacchetti(r.pacchetti);
      esito.textContent = t('ma.detected', r.nome);
    } else {
      esito.textContent = t('ma.detect_fail', sil.errori.join(' '));
    }
  } finally {
    silenziose.delete(sil.id);
    // Se si è accettata un'impronta nuova la si tiene nel modulo
    if (temp.impronta) $('#m-impronta').value = temp.impronta;
    bottone.disabled = false;
  }
});

$('#m-form').addEventListener('submit', async (ev) => {
  const porta = Number($('#m-porta').value);
  if (!Number.isInteger(porta) || porta < 1 || porta > 65535) {
    ev.preventDefault();
    await avviso(t('ma.badport_title'), t('ma.badport_text'));
    return;
  }
  const campi = macchinaDaModulo();
  delete campi.id;
  if (macchinaInModifica) Object.assign(macchinaInModifica, campi);
  else dati.macchine.push({ id: crypto.randomUUID(), ...campi });
  await salvaDati();
  ridisegnaTutto();
});

$('#m-elimina').addEventListener('click', async () => {
  const m = macchinaInModifica;
  if (!m) return;
  const usata = dati.comandi.filter((c) => c.macchinaId === m.id).length;
  if (!await chiedi(t('ma.del_title'), t('ma.del_text', m.nome, usata ? t('ma.del_used', usata) : ''), t('dlg.delete'))) return;
  dati.macchine = dati.macchine.filter((x) => x !== m);
  await salvaDati();
  $('#macchina').close();
  ridisegnaTutto();
});

$('#m-duplica').addEventListener('click', async () => {
  const m = macchinaInModifica;
  if (!m) return;
  const copia = { ...m, id: crypto.randomUUID(), nome: `${m.nome} ${t('ed.copy')}`, impronta: '' };
  dati.macchine.splice(dati.macchine.indexOf(m) + 1, 0, copia);
  await salvaDati();
  disegnaElenco();
  $('#macchina').close();
  apriEditorMacchina(copia);
});

// ============================================================ impostazioni

function messaggioImp(testo, tipo) {
  const p = $('#i-messaggio');
  p.textContent = testo;
  p.className = tipo || '';
}

/** Mostra solo quello che vale: senza password si può soltanto metterne una; con la password si cambia o si toglie */
function adattaImpostazioniPassword() {
  const s = senzaPassword;
  for (const id of ['#i-vecchia', '#i-pin', '#i-blocco']) $(id).closest('label').hidden = s;
  // Anche la casella vuota accanto alla password attuale, se no sposta i due campi della nuova
  for (const id of ['#i-vecchia-vuoto', '#i-imposta-pin', '#i-togli-password', '#i-blocco-nota', '#i-backup-nota']) $(id).hidden = s;
  for (const id of ['#i-senza-nota', '#i-backup-nota-senza']) $(id).hidden = !s;
  $('#i-cambia-password').textContent = t(s ? 'set.set_pw' : 'set.change_pw');
  $('#blocca-ora').hidden = s;
}

async function apriImpostazioni() {
  messaggioImp('');
  adattaImpostazioniPassword();
  for (const id of ['#i-vecchia', '#i-nuova', '#i-nuova2', '#i-pin']) $(id).value = '';
  $('#i-blocco').value = String(dati.impostazioni.bloccoMinuti ?? 10);
  $('#i-lingua').value = dati.impostazioni.lingua || 'auto';
  $('#i-tema').value = dati.impostazioni.tema || 'auto';
  $('#i-agg').checked = dati.impostazioni.aggiornamenti !== false;
  $('#i-agg-esito').textContent = t('upd.version', sistemaInfo.versione || '');
  document.querySelectorAll('.versione-programma').forEach((e) => { e.textContent = sistemaInfo.versione || ''; });
  try {
    const info = await invoke('vault_info');
    $('#i-archivio').textContent = `${info.percorso} (${(info.dimensione / 1048576).toFixed(0)} MB) · ${sistemaInfo.portatile ? t('set.portable') : t('set.standard')}`;
  } catch (_) { $('#i-archivio').textContent = ''; }
  $('#impostazioni').showModal();
}

$('#apri-impostazioni').addEventListener('click', apriImpostazioni);
$('#i-chiudi').addEventListener('click', () => $('#impostazioni').close());

$('#i-blocco').addEventListener('change', async () => {
  dati.impostazioni.bloccoMinuti = Number($('#i-blocco').value);
  await salvaDati();
  messaggioImp(t('set.saved'), 'ok');
});

$('#i-tema').addEventListener('change', async () => {
  dati.impostazioni.tema = $('#i-tema').value;
  salvaPref('tema', dati.impostazioni.tema);
  applicaTema(dati.impostazioni.tema);
  await salvaDati();
  messaggioImp(t('set.saved'), 'ok');
});

$('#i-lingua').addEventListener('change', async () => {
  dati.impostazioni.lingua = $('#i-lingua').value;
  salvaPref('lingua', dati.impostazioni.lingua);
  impostaLingua(dati.impostazioni.lingua);
  await salvaDati();
  ridisegnaTutto();
  messaggioImp(t('set.saved'), 'ok');
});

$('#i-agg').addEventListener('change', async () => {
  dati.impostazioni.aggiornamenti = $('#i-agg').checked;
  await salvaDati();
  messaggioImp(t('set.saved'), 'ok');
});

$('#i-agg-ora').addEventListener('click', () => controllaAggiornamenti(true));

// ============================================================ aggiornamenti

const GIORNO_MS = 24 * 3600 * 1000;
const archivioChiuso = () => $('#app').hidden;

/** «agg|tipo|dettaglio» dal Rust, nella lingua scelta */
function erroreAggiornamento(e) {
  const [codice, tipo, ...resto] = String(e).split('|');
  return codice === 'agg' ? t('upd.err_' + tipo, resto.join('|')) : testoErrore(e);
}

/**
 * Chiede a daticloud.it il numero dell'ultima versione. Da solo: ad archivio aperto, se acceso e se
 * l'ultimo controllo riuscito ha più di un giorno; la versione «saltata» non si ripropone. Con
 * «Controlla ora» sempre, con l'esito scritto nelle impostazioni.
 */
async function controllaAggiornamenti(manuale) {
  if (archivioChiuso()) return;
  const imp = dati.impostazioni;
  if (!manuale && (imp.aggiornamenti === false || Date.now() - (Number(imp.aggControllo) || 0) < GIORNO_MS)) return;
  const esito = $('#i-agg-esito');
  if (manuale) { esito.textContent = t('upd.checking'); $('#i-agg-ora').disabled = true; }
  let r;
  try {
    r = await invoke('aggiornamento_controlla');
  } catch (e) {
    if (manuale) esito.textContent = erroreAggiornamento(e);
    return;
  } finally {
    $('#i-agg-ora').disabled = false;
  }
  if (archivioChiuso()) return; // bloccato nel frattempo
  imp.aggControllo = Date.now();
  await salvaDati();
  if (manuale) esito.textContent = r.nuova ? t('upd.available', r.ultima) : t('upd.latest', r.attuale);
  if (r.nuova && (manuale || imp.aggSaltata !== r.ultima)) mostraAggiornamento(r);
}

function mostraAggiornamento(r) {
  const d = $('#aggiorna');
  if (d.open) return;
  $('#agg-testo').textContent = t(sistemaInfo.flatpak ? 'upd.text_flatpak' : 'upd.text', r.ultima, r.attuale);
  $('#agg-scarica').onclick = () => {
    d.close();
    invoke('apri_sito', { chiave: 'pagina', lingua }).catch((e) => avviso(t('upd.err_title'), testoErrore(e)));
  };
  $('#agg-dopo').onclick = () => d.close();
  $('#agg-salta').onclick = async () => {
    d.close();
    if (archivioChiuso()) return;
    dati.impostazioni.aggSaltata = r.ultima;
    await salvaDati();
  };
  d.showModal();
}

async function passwordAttualeGiusta() {
  const v = $('#i-vecchia').value;
  if (!v) { messaggioImp(t('set.need_cur'), 'errore'); return false; }
  try {
    if (await invoke('vault_verifica', { password: v })) return true;
    messaggioImp(t('set.cur_wrong'), 'errore');
  } catch (e) { messaggioImp(testoErrore(e), 'errore'); }
  return false;
}

$('#i-cambia-password').addEventListener('click', async () => {
  const nuova = $('#i-nuova').value;
  if (!senzaPassword && !await passwordAttualeGiusta()) return;
  if (nuova.length < 4) { messaggioImp(t('set.new_short'), 'errore'); return; }
  if (nuova !== $('#i-nuova2').value) { messaggioImp(t('set.new_mismatch'), 'errore'); return; }
  messaggioImp(t('lock.wait'));
  try {
    await invoke('vault_cambia_password', { password: nuova, pin: senzaPassword ? null : ($('#i-pin').value || null), json: JSON.stringify(dati) });
    for (const id of ['#i-vecchia', '#i-nuova', '#i-nuova2', '#i-pin']) $(id).value = '';
    const eraSenza = senzaPassword;
    senzaPassword = false;
    ultimoMovimento = Date.now();
    adattaImpostazioniPassword();
    messaggioImp(t(eraSenza ? 'set.pw_set' : 'set.pw_changed'), 'ok');
  } catch (e) { messaggioImp(testoErrore(e), 'errore'); }
});

$('#i-togli-password').addEventListener('click', async () => {
  if (senzaPassword || !await passwordAttualeGiusta()) return;
  if (!await chiedi(t('set.remove_title'), t('set.remove_text'), t('set.remove_pw'))) return;
  messaggioImp(t('lock.wait'));
  try {
    await invoke('vault_cambia_password', { password: '', pin: null, json: JSON.stringify(dati) });
    for (const id of ['#i-vecchia', '#i-nuova', '#i-nuova2', '#i-pin']) $(id).value = '';
    senzaPassword = true;
    adattaImpostazioniPassword();
    messaggioImp(t('set.pw_removed'), 'ok');
  } catch (e) { messaggioImp(testoErrore(e), 'errore'); }
});

$('#i-imposta-pin').addEventListener('click', async () => {
  if (!await passwordAttualeGiusta()) return;
  messaggioImp(t('lock.wait'));
  try {
    await invoke('vault_imposta_pin', { pin: $('#i-pin').value || null, json: JSON.stringify(dati) });
    messaggioImp($('#i-pin').value ? t('set.pin_saved') : t('set.pin_removed'), 'ok');
    $('#i-pin').value = '';
  } catch (e) { messaggioImp(testoErrore(e), 'errore'); }
});

$('#i-backup').addEventListener('click', async () => {
  try {
    await codaSalvataggio;
    const dove = await invoke('vault_backup');
    if (dove) messaggioImp(t('set.backup_done', dove), 'ok');
  } catch (e) { messaggioImp(testoErrore(e), 'errore'); }
});

// ============================================================ importazione dei comandi da un file

let importazione = null;     // { file, chiaviMacchine }

const MAX_COMANDI_IMPORTATI = 300;
const TIPI_COMANDO = ['comando', 'sync', 'sequenza'];

/** Controlla il file. Vale '' se va bene, altrimenti il motivo per cui non si può importare. */
function controllaFileImportazione(f) {
  if (!f || typeof f !== 'object' || f.cmdrack !== 1 || !Array.isArray(f.comandi) || !f.comandi.length) return t('imp.err_format');
  if (f.comandi.length > MAX_COMANDI_IMPORTATI) return t('imp.err_many');
  const dichiarate = new Set((Array.isArray(f.macchine) ? f.macchine : []).map((m) => m && m.chiave));
  for (const c of f.comandi) {
    if (!c || typeof c.nome !== 'string' || !c.nome.trim()) return t('imp.err_cmd', String(c && c.nome));
    const tipo = c.tipo || 'comando';
    if (!TIPI_COMANDO.includes(tipo)) return t('imp.err_cmd', c.nome);
    if (tipo === 'sequenza' && (!Array.isArray(c.passi) || !c.passi.every((p) => p && typeof p.comando === 'string'))) return t('imp.err_cmd', c.nome);
    if (tipo === 'comando' && c.macchina === undefined && typeof c.script !== 'string') return t('imp.err_cmd', c.nome);
    if (tipo === 'sync' && (!c.macchina || typeof c.remota !== 'string' || typeof c.cartella !== 'string')) return t('imp.err_cmd', c.nome);
    if (c.macchina && !dichiarate.has(c.macchina)) return t('imp.err_machine', c.nome, c.macchina);
  }
  return '';
}

const giaPresente = (c) => dati.comandi.some((x) => x.nome === c.nome && (x.gruppo || '').trim() === (c.gruppo || '').trim());

function mostraImportazione(file) {
  const usate = [...new Set(file.comandi.map((c) => c.macchina).filter(Boolean))];
  importazione = { file, usate };
  $('#imp-descrizione').textContent = file.descrizione || '';
  $('#imp-descrizione').hidden = !file.descrizione;
  $('#imp-errore').textContent = '';
  $('#imp-macchine').replaceChildren(...usate.map((chiave) => {
    const info = (file.macchine || []).find((m) => m.chiave === chiave) || {};
    const sel = el('select', { 'data-chiave': chiave },
      el('option', { value: '' }, t('imp.machine_ph')),
      ...dati.macchine.map((m) => el('option', { value: m.id }, `🖥 ${m.nome} (${m.utente}@${m.host})`)));
    const uguale = dati.macchine.find((m) => m.nome === chiave);
    if (uguale) sel.value = uguale.id;
    return el('label', {}, el('span', {}, info.nome || chiave), info.descrizione ? el('small', {}, info.descrizione) : null, sel);
  }));
  $('#imp-elenco-titolo').textContent = t('imp.list', file.comandi.length);
  $('#imp-elenco').replaceChildren(...file.comandi.map((c) => {
    const presente = giaPresente(c);
    return el('li', { class: presente ? 'presente' : null },
      `${c.tipo === 'sequenza' ? '⛓ ' : ''}${(c.gruppo || '').trim() ? c.gruppo.trim() + ' › ' : ''}${c.nome}${presente ? t('imp.exists') : ''}`);
  }));
  $('#importa').showModal();
}

$('#i-importa').addEventListener('click', async () => {
  let scelta;
  try {
    scelta = await T.dialog.open({ multiple: false, directory: false, title: t('imp.pick'),
      filters: [{ name: 'CmdRack', extensions: ['json'] }] });
  } catch (e) { messaggioImp(testoErrore(e), 'errore'); return; }
  if (!scelta) return;
  let file;
  try {
    file = JSON.parse(await invoke('leggi_testo_file', { percorso: scelta }));
  } catch (e) {
    await avviso(t('imp.bad_title'), e instanceof SyntaxError ? t('imp.err_format') : testoErrore(e));
    return;
  }
  const errore = controllaFileImportazione(file);
  if (errore) { await avviso(t('imp.bad_title'), errore); return; }
  if (file.comandi.some((c) => c.macchina) && !dati.macchine.length) { await avviso(t('imp.bad_title'), t('imp.no_machines')); return; }
  $('#impostazioni').close();
  mostraImportazione(file);
});

$('#imp-annulla').addEventListener('click', () => $('#importa').close());

$('#importa-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!importazione) return;
  const { file, usate } = importazione;
  const mappa = {};
  for (const sel of document.querySelectorAll('#imp-macchine select')) mappa[sel.dataset.chiave] = sel.value;
  const mancanti = usate.filter((k) => !mappa[k]);
  if (mancanti.length) { $('#imp-errore').textContent = t('imp.need_machine', mancanti.join(', ')); return; }

  const nuovi = [];
  const perNome = new Map();                 // nome → id (quelli del file e quelli che c'erano già)
  let saltati = 0;
  for (const c of file.comandi) {
    const tipo = c.tipo || 'comando';
    const esistente = dati.comandi.find((x) => x.nome === c.nome && (x.gruppo || '').trim() === (c.gruppo || '').trim());
    if (esistente) { perNome.set(c.nome, esistente.id); saltati++; continue; }
    const nuovo = {
      id: crypto.randomUUID(), nome: c.nome.trim(), gruppo: (c.gruppo || '').trim(), descrizione: c.descrizione || '', tipo,
      macchinaId: c.macchina ? mappa[c.macchina] : '', cartella: c.cartella || '', remota: c.remota || '',
      modo: ['conferma', 'anteprima', 'subito'].includes(c.modo) ? c.modo : 'conferma', elimina: !!c.elimina,
      dopoSempre: !!c.dopoSempre, escludi: c.escludi || '', shell: typeof c.shell === 'string' && c.shell ? c.shell : sistemaInfo.shell[0],
      os: ['windows', 'linux', 'macos'].includes(c.os) ? c.os : '', conferma: !!c.conferma, script: c.script || '',
    };
    nuovi.push({ nuovo, voce: c });
    perNome.set(c.nome, nuovo.id);
  }
  // I passi delle sequenze: per nome, tra quelli del file e quelli già presenti
  const nonTrovati = [];
  for (const { nuovo, voce } of nuovi) {
    if (nuovo.tipo !== 'sequenza') continue;
    nuovo.passi = [];
    for (const p of voce.passi) {
      const id = perNome.get(p.comando) || (dati.comandi.find((x) => x.nome === p.comando) || {}).id;
      if (id) nuovo.passi.push({ comandoId: id, continua: !!p.continua });
      else nonTrovati.push(`${nuovo.nome} → ${p.comando}`);
    }
  }
  dati.comandi.push(...nuovi.map((x) => x.nuovo));
  await salvaDati();
  disegnaElenco();
  $('#importa').close();
  importazione = null;
  await avviso(t('imp.done_title'), t('imp.done', nuovi.length, saltati) + (nonTrovati.length ? '\n\n' + t('imp.missing_step', nonTrovati.join('\n')) : ''));
});

// ============================================================ cronologia

function apriCronologia() {
  const box = $('#cr-elenco');
  box.replaceChildren();
  if (!dati.cronologia.length) box.append(el('p', { class: 'nessuno' }, t('hist.empty')));
  for (const v of dati.cronologia) {
    box.append(el('button', { class: 'cr-voce', type: 'button', onclick: () => apriDallaCronologia(v) },
      el('span', { class: 'pallino ' + v.stato }),
      el('span', {}, v.nome),
      el('span', { class: 'durata' }, secondi(v.durata || 0)),
      el('span', { class: 'quando' }, new Date(v.inizio).toLocaleString(LINGUE[lingua]))));
  }
  $('#cronologia').showModal();
}

function apriDallaCronologia(v) {
  $('#cronologia').close();
  const id = 'h' + v.id;
  if (esecuzioni.has(id)) { seleziona(id); return; }
  const r = creaEsecuzione(id, null, { nome: v.nome, storica: true, comandoId: v.comandoId, inizio: v.inizio,
                                       stato: v.stato, codice: v.codice, durata: v.durata });
  scrivi(r, v.testo || t('run.not_saved'), null);
  seleziona(id);
}

$('#apri-cronologia').addEventListener('click', apriCronologia);
$('#cr-chiudi').addEventListener('click', () => $('#cronologia').close());
$('#cr-svuota').addEventListener('click', async () => {
  if (!dati.cronologia.length) return;
  $('#cronologia').close();
  if (!await chiedi(t('hist.clear_title'), t('hist.clear_text'), t('hist.clear'))) return;
  dati.cronologia = [];
  await salvaDati();
});

// ============================================================ avvio

(async () => {
  impostaLingua(leggiPref('lingua', 'auto'));
  applicaTema(leggiPref('tema', 'auto'));
  try { sistemaInfo = await invoke('sistema'); } catch (_) { /* si resta sui valori predefiniti */ }
  await mostraBlocco();
})();

// Link delle Informazioni: al Rust va solo il nome dell'indirizzo, gli indirizzi sono scritti lì
document.addEventListener('click', (ev) => {
  const a = ev.target.closest('[data-sito]');
  if (!a) return;
  ev.preventDefault();
  invoke('apri_sito', { chiave: a.dataset.sito, lingua }).catch(() => {});
});
