/* Interfaccia di «Che posto è quello?». Il ragionamento sta tutto in motore.js. */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const ZONE = ["pescarese", "trevico", "pescocostanzo"];
  const PROVE = { // le stesse tre di test/motore.test.js
    1: { a: "Picciano", gradi: 249, errore: "3" },
    2: { a: "Catignano", gradi: 118, errore: "3" },
    3: { a: "Picciano", gradi: 249, errore: "35" },
  };
  const el = (tag, testo, attr) => {
    const e = document.createElement(tag);
    if (testo != null) e.textContent = testo;
    Object.assign(e, attr || {});
    return e;
  };

  let zone = [];
  let modo = "mirino";
  let cosa = "tutto";
  let flusso = null; // fotocamera accesa
  let vigile = null; // watchPosition
  let gps = null;    // ultima posizione dal telefono
  const sensori = { alpha: null, beta: null, gamma: null, bussola: null, precisione: null, scarto: null, campioni: [] };
  let scatto = null; // {oss, focale, w, offset, erroreTocco}
  let taratura = 0;
  let ultima = null; // {oss, r}
  let simulato = false; // i campi contengono i dati di una prova
  let giroDomande = 0;  // conta solo la risposta all'ultima domanda
  const pronte = new Set(); // celle di cui la mappa dal vivo è già arrivata

  const stato = (t) => { $("stato").textContent = t; };

  /* ---------- sensori ---------- */
  function orientamento(e) {
    if (e.alpha == null) return;
    Object.assign(sensori, { alpha: e.alpha, beta: e.beta, gamma: e.gamma });
    if (e.webkitCompassHeading != null) { // iPhone
      sensori.bussola = e.webkitCompassHeading;
      sensori.precisione = e.webkitCompassAccuracy;
      // l'aggancio al nord si aggiorna solo quando il telefono è abbastanza in piano
      if (Math.abs(e.beta) < 70) {
        const s = CP.scartoAlpha(e.webkitCompassHeading, e.alpha);
        sensori.scarto = sensori.scarto == null ? s : CP.giro(sensori.scarto + 0.15 * CP.scarto(s, sensori.scarto));
      }
    } else if (e.absolute) { // altri telefoni con alpha riferito al nord
      sensori.scarto = 0;
      sensori.precisione = 12;
    } else return;
    const o = direzioneOra();
    if (!o) return;
    const ora = Date.now();
    sensori.campioni.push({ t: ora, a: o.azimut });
    sensori.campioni = sensori.campioni.filter((c) => ora - c.t < 1000);
    if (!scatto && modo === "mirino") aggiornaStato();
  }

  // direzione magnetica dell'obiettivo, con la sua incertezza
  function direzioneOra() {
    const s = sensori;
    if (s.alpha == null) return null;
    let azimut, errore = s.precisione, alzo = CP.obiettivo(s.alpha, s.beta, s.gamma).alzo;
    if (s.scarto != null) azimut = CP.obiettivo(s.alpha + s.scarto, s.beta, s.gamma).azimut;
    else if (s.bussola != null) { azimut = s.bussola; errore = Math.max(errore, 15); }
    else return null;
    if (errore == null) errore = -1;
    const ballo = Math.max(0, ...s.campioni.map((c) => Math.abs(CP.scarto(c.a, azimut))));
    if (errore >= 0 && ballo > 8) errore = Math.max(errore, ballo);
    return { azimut, errore, alzo };
  }

  function aggiornaStato() {
    const d = direzioneOra();
    const vera = d && CP.giro(d.azimut + (gps ? CPV.declinazione(gps.lat, gps.lon) : 0) + taratura);
    stato([
      gps ? `Posizione ±${Math.round(gps.accPos)} m` : "Posizione: in attesa",
      d ? `guarda ${Math.round(vera)}° (${CP.verso(vera)})${d.errore >= 0 ? ` ±${Math.round(d.errore)}°` : ""}` : "bussola: nessun dato",
      gps ? (pronte.has(CPV.chiave(gps)) ? "mappa di qui pronta" : "scarico la mappa di qui…") : null,
    ].filter(Boolean).join(" · "));
  }

  // la mappa si scarica appena si sa dove si è, senza aspettare la domanda
  function anticipa(pos) {
    if (!pos || pronte.has(CPV.chiave(pos))) return;
    CPV.carica(pos).then(() => {
      pronte.add(CPV.chiave(pos));
      if (!scatto && modo === "mirino" && flusso) aggiornaStato();
    }).catch(() => {});
  }

  function ascoltaPosizione() {
    if (vigile != null) {
      if (gps) $("coord").value = `${gps.lat.toFixed(5)}, ${gps.lon.toFixed(5)}`;
      return;
    }
    if (!navigator.geolocation) return stato("Qui il GPS non c'è: scelga il paese in basso.");
    vigile = navigator.geolocation.watchPosition((p) => {
      const c = p.coords;
      gps = { lat: c.latitude, lon: c.longitude, accPos: c.accuracy, velocita: c.speed || 0,
        quota: c.altitudeAccuracy != null && c.altitudeAccuracy < 15 ? c.altitude : null };
      if (!simulato) { // una prova in corso non va sovrascritta
        $("coord").value = `${gps.lat.toFixed(5)}, ${gps.lon.toFixed(5)}`;
        $("luogo").value = "";
      }
      anticipa(gps);
      if (!scatto && modo === "mirino") aggiornaStato();
    }, () => { vigile = null; stato("GPS non concesso qui: scelga il paese in basso."); },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }

  // nella pagina dentro Claude, fotocamera e movimento vanno prima chiesti al visitatore
  async function permessiDiClaude() {
    try {
      // se la pagina non ha risposta entro pochi secondi si va avanti senza
      const attesa = new Promise((r) => setTimeout(r, 4000, null));
      const p = window.claude && (await Promise.race([window.claude.use("permissions"), attesa]));
      if (p) await p.request(["camera", "motion"]);
    } catch (e) { /* fuori da Claude, o rifiutato: decide il browser */ }
  }

  async function accendi() {
    const D = window.DeviceOrientationEvent;
    // iOS vuole la richiesta subito dopo il tocco, prima di ogni altra attesa
    const movimento = D && D.requestPermission ? D.requestPermission().catch(() => "denied") : Promise.resolve("granted");
    if (window.claude) await permessiDiClaude();
    const permesso = await movimento;
    if (permesso !== "granted") stato("Bussola non concessa: potrà scrivere la direzione in basso.");
    if (permesso === "granted" && D) {
      // l'iPhone manda il primo evento (con la bussola), Android il secondo (già riferito al nord)
      window.addEventListener("deviceorientation", orientamento, true);
      window.addEventListener("deviceorientationabsolute", orientamento, true);
    }
    ascoltaPosizione();
    try {
      flusso = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "environment", width: { ideal: 1920 } } });
      const v = $("video");
      v.srcObject = flusso;
      await v.play();
      mostra({ video: true, mirino: true });
      $("azione").textContent = "Congela";
      aggiornaStato();
    } catch (e) {
      mostra({ invito: "Qui la fotocamera non è disponibile (succede nell'app Claude). Usi «Da una foto» o «A mano»." });
    }
  }

  function spegni() {
    if (flusso) flusso.getTracks().forEach((t) => t.stop());
    flusso = null;
    $("video").srcObject = null;
  }

  function mostra({ video, tela, mirino, invito }) {
    $("video").hidden = !video;
    $("scatto").hidden = !tela;
    $("mirino").hidden = !mirino;
    $("tocco").hidden = true;
    $("invito").hidden = !invito;
    $("invito").textContent = invito || "";
  }

  /* ---------- scatto dal mirino ---------- */
  function congela() {
    const v = $("video"), c = $("scatto"), d = direzioneOra();
    if (!v.videoWidth) return;
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0);
    spegni();
    mostra({ tela: true, mirino: true });
    $("azione").textContent = "Nuovo scatto";
    scatto = {
      oss: gps && { ...gps },
      direzione: d && CP.giro(d.azimut + (gps ? CPV.declinazione(gps.lat, gps.lon) : 0)),
      errore: d ? d.errore : null,
      // campo del video non dichiarato dal telefono: 68° sul lato lungo, stima
      focale: Math.max(c.width, c.height) / 2 / Math.tan((34 * Math.PI) / 180),
      campoStimato: true, offset: 0,
    };
    // mai riusare per uno scatto una direzione rimasta nei campi da prima
    scriviGradi(scatto.direzione == null ? "" : Math.round(scatto.direzione));
    calcola();
  }

  /* ---------- foto ---------- */
  async function apriFoto(file) {
    const dati = CP.exif(await file.arrayBuffer());
    const img = new Image();
    img.src = URL.createObjectURL(file);
    try { await img.decode(); } catch (e) { return stato("Non riesco ad aprire questa immagine."); }
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = $("scatto");
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(img.src);
    mostra({ tela: true, mirino: true });
    taratura = 0;

    const pos = dati.lat != null ? { lat: dati.lat, lon: dati.lon, accPos: dati.accPos, velocita: dati.velocita } : null;
    let dir = dati.direzione;
    if (dir != null && dati.nord === "magnetico" && pos) dir = CP.giro(dir + CPV.declinazione(pos.lat, pos.lon));
    simulato = false;
    anticipa(pos);
    scatto = {
      oss: pos, direzione: dir == null ? null : dir,
      errore: dir == null ? null : 6, // la foto non dichiara la precisione: stima prudente
      focale: CP.focaleDa35(dati.f35 || 26, c.width, c.height),
      campoStimato: !dati.f35, offset: 0,
    };
    if (pos) { $("coord").value = `${pos.lat.toFixed(5)}, ${pos.lon.toFixed(5)}`; $("luogo").value = ""; }
    scriviGradi(dir == null ? "" : Math.round(dir));
    const manca = [!pos && "la posizione", dir == null && "la direzione"].filter(Boolean);
    stato(manca.length
      ? `La foto è arrivata senza ${manca.join(" e ")}. Nella scelta della foto tocchi «Opzioni» e attivi «Posizione», oppure compili in basso.`
      : `Dalla foto: posizione${pos.accPos ? ` ±${Math.round(pos.accPos)} m` : ""}, direzione ${Math.round(dir)}°. Tocchi un altro punto per chiedere di quello.`);
    if (!manca.length) calcola();
    else $("risposta").hidden = true;
  }

  function toccaScatto(ev) {
    if (!scatto) return;
    const c = $("scatto"), r = c.getBoundingClientRect();
    const x = ((ev.clientX - r.left) / r.width) * c.width;
    scatto.offset = CP.angoloDelTocco(x, c.width, scatto.focale);
    const t = $("tocco");
    t.style.left = `${ev.clientX - r.left}px`;
    t.style.top = `${ev.clientY - r.top}px`;
    t.hidden = false;
    calcola();
  }

  /* ---------- domanda al motore ---------- */
  function posizioneScritta() {
    const m = $("coord").value.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
    return m ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
  }

  function osservazione() {
    const pos = (scatto && scatto.oss) || posizioneScritta();
    if (!pos) return null;
    if (scatto && scatto.direzione != null) {
      let errore = scatto.errore;
      if (taratura && errore != null) errore = 2.5;
      // lontano dal centro, con un campo solo stimato, l'errore cresce
      if (errore >= 0 && errore != null && scatto.offset)
        errore = Math.hypot(errore, (scatto.campoStimato ? 0.15 : 0.04) * scatto.offset);
      return { ...pos, direzione: CP.giro(scatto.direzione + taratura + scatto.offset), errore, cosa };
    }
    if ($("gradi").value === "") return null;
    let direzione = Number($("gradi").value);
    if ($("nord").value === "magnetico") direzione += CPV.declinazione(pos.lat, pos.lon);
    if (scatto) direzione += scatto.offset;
    return { ...pos, direzione: CP.giro(direzione), errore: Number($("errore").value), cosa };
  }

  // mappa dal vivo; se non arriva, le tre zone incluse nella pagina
  async function rispondi(oss) {
    if (simulato) return CP.cerca(zone, oss); // le prove usano sempre gli stessi dati
    try {
      const z = await CPV.carica(oss);
      pronte.add(CPV.chiave(oss));
      return await CPV.cerca(z, oss);
    } catch (e) {
      const r = CP.cerca(zone, oss);
      if (r.esito === "fuori-zona") return null;
      r.avvisi.push("La mappa dal vivo non risponde: uso quella inclusa nella pagina.");
      return r;
    }
  }

  async function calcola() {
    const oss = osservazione(), mio = ++giroDomande;
    if (!oss) {
      stato(scatto ? "Per questo scatto mancano posizione o direzione: le compili in basso e tocchi «Che posto è?»."
        : "Mi servono il punto in cui si trova e la direzione.");
      return;
    }
    const attesa = setTimeout(() => stato("Cerco borghi e chiese in quella direzione…"), 300);
    const r = await rispondi(oss);
    clearTimeout(attesa);
    if (mio !== giroDomande) return;
    if (!r) {
      $("risposta").hidden = true;
      return stato("Non riesco a scaricare la mappa di qui: manca la rete o il servizio è occupato. Riprovi fra poco." +
        (window.claude ? " Dentro l'app Claude valgono solo le tre zone incluse: apra il mirino online." : ""));
    }
    ultima = { oss, r };
    disegnaRisposta();
    stato(`${r.zona.id === "vivo" ? "Mappa: " : "Zona: "}${r.zona.nome}.${scatto ? " Tocchi un altro punto della foto per chiedere di quello." : ""}`);
  }

  function disegnaRisposta() {
    const { r } = ultima;
    $("risposta").hidden = false;
    $("scheda").hidden = true;
    $("pannelloMappa").hidden = true;
    $("frase").textContent = CP.frase(r);
    $("avvisi").replaceChildren(...r.avvisi.map((a) => el("p", a, { className: "avviso" })));
    $("azzera").hidden = !taratura;
    const lista = [...r.candidati, ...(r.esito === "probabile" || r.esito === "nessuno" ? r.altri || [] : [])].slice(0, 4);
    $("candidati").replaceChildren(...lista.map((c, i) => {
      const box = el("div", null, { className: "candidato" });
      const principale = i < r.candidati.length;
      box.append(el("h3", principale ? CP.nome(c) : `Anche in zona: ${CP.nome(c)}`));
      box.append(el("p", [c.t, ...CP.motivi(c, r)].join(" · ")));
      const tasti = el("div", null, { className: "fila" });
      tasti.append(el("button", "Mappa", { onclick: () => apriMappa(c) }), el("button", "Dimmi di più", { onclick: () => dimmi(c) }));
      if (scatto && scatto.direzione != null) tasti.append(el("button", "È proprio questo", { onclick: () => tara(c) }));
      box.append(tasti);
      return box;
    }));
    $("nascosti").textContent = r.nascosti.length
      ? `Nella stessa direzione, ma dietro il rilievo: ${r.nascosti.map((c) => `${CP.nome(c)} (${CP.km(c.distanza)})`).join(", ")}.` : "";
    $("ascolta").hidden = !window.speechSynthesis;
  }

  async function tara(c) {
    const t = CP.scarto(c.rilevamento, CP.giro(scatto.direzione + scatto.offset));
    if (Math.abs(t) > 30) return stato("Lo scarto supera 30°: con questa bussola non mi fido a tarare.");
    taratura = t;
    await calcola();
    stato(`Bussola tarata su ${c.n}: correzione ${t > 0 ? "+" : ""}${t.toFixed(1)}°. Vale finché tiene aperta la pagina.`);
  }

  function dimmi(c) {
    const box = $("scheda");
    const dl = el("dl");
    const riga = (k, v) => { if (v) dl.append(el("dt", k), el("dd", v)); };
    riga("Tipo", c.t);
    riga("Comune", c.comune);
    riga("Provincia", c.provincia);
    riga("Quota", c.q != null && `circa ${c.q} m (dal modello del terreno)`);
    riga("Vicino a", !c.comune && c.vicino);
    riga("Coordinate", `${c.lat}, ${c.lon}`);
    riga("Abitanti", c.ab && `${c.ab} (dato OpenStreetMap, anno non indicato)`);
    riga("Chiese mappate", c.chiese.length && c.chiese.join(", "));
    const tipo = { n: "node", w: "way", r: "relation" }[c.f[0]];
    const link = (testo, url) => el("a", testo, { href: url, target: "_blank", rel: "noopener" });
    const fonti = el("p");
    fonti.append("Fonte: ", link("scheda OpenStreetMap", `https://www.openstreetmap.org/${tipo}/${c.f.slice(1)}`));
    if (/^Q\d+$/.test(c.wd || "")) fonti.append(" · ", link("Wikidata", `https://www.wikidata.org/wiki/${c.wd}`));
    fonti.append(" · ", link("cerca su Wikipedia", `https://it.wikipedia.org/w/index.php?search=${encodeURIComponent(`${c.n} ${c.comune || c.vicino || ""}`.trim())}`));
    box.replaceChildren(el("h2", CP.nome(c)), dl, el("p", "Origine e dedicazione non sono in questi dati, e non le invento.", { className: "avviso" }), fonti);
    box.hidden = false;
    if (!c.comune) CPV.comune(c).then((a) => {
      Object.assign(c, a);
      riga("Comune", a.comune);
      riga("Provincia", a.provincia);
    }).catch(() => {});
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  /* ---------- mappa e profilo, disegnati dal modello del terreno ---------- */
  async function apriMappa(scelto) {
    const { oss, r } = ultima;
    $("pannelloMappa").hidden = false;
    $("apriMappe").href = `https://maps.apple.com/?ll=${scelto.lat},${scelto.lon}&q=${encodeURIComponent(scelto.n)}`;
    const z = r.zona;
    const punti = [...new Set([scelto, ...r.candidati])];
    const kmLat = 111195, kmLon = kmLat * Math.cos((oss.lat * Math.PI) / 180);
    const xy = (p) => [(p.lon - oss.lon) * kmLon, (p.lat - oss.lat) * kmLat];
    const tutti = [[0, 0], ...punti.map(xy)];
    const min = [0, 1].map((i) => Math.min(...tutti.map((p) => p[i]))), max = [0, 1].map((i) => Math.max(...tutti.map((p) => p[i])));
    const lato = Math.max(1500, max[0] - min[0], max[1] - min[1]) * 1.35;
    const centro = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
    const c = $("mappa"), g = c.getContext("2d"), L = c.width;
    const schermo = ([x, y]) => [L / 2 + ((x - centro[0]) / lato) * L, L / 2 - ((y - centro[1]) / lato) * L];

    if (z.assicuraRiquadro) {
      const mezzo = lato / 2;
      await z.assicuraRiquadro(oss.lon + (centro[0] - mezzo) / kmLon, oss.lat + (centro[1] - mezzo) / kmLat,
        oss.lon + (centro[0] + mezzo) / kmLon, oss.lat + (centro[1] + mezzo) / kmLat);
    }

    // rilievo ombreggiato
    const N = 200, quote = new Float32Array(N * N);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = centro[0] + ((i + 0.5) / N - 0.5) * lato, y = centro[1] - ((j + 0.5) / N - 0.5) * lato;
      quote[j * N + i] = z.quota(oss.lat + y / kmLat, oss.lon + x / kmLon) ?? NaN;
    }
    const piccola = el("canvas", null, { width: N, height: N }), pg = piccola.getContext("2d"), img = pg.createImageData(N, N);
    const passo = lato / N;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const q = quote[j * N + i], est = quote[j * N + Math.min(N - 1, i + 1)], sud = quote[Math.min(N - 1, j + 1) * N + i];
      const ombra = Math.max(-1, Math.min(1, ((q - est) + (q - sud)) / (passo * 0.5) * -1));
      const h = Math.max(0, Math.min(1, q / 2200)), k = 4 * (j * N + i), luce = 1 + 0.55 * (ombra || 0);
      img.data[k] = (14 + 70 * h) * luce; img.data[k + 1] = (34 + 70 * h) * luce; img.data[k + 2] = (50 + 66 * h) * luce;
      img.data[k + 3] = Number.isNaN(q) ? 0 : 255;
    }
    pg.putImageData(img, 0, 0);
    g.clearRect(0, 0, L, L);
    g.drawImage(piccola, 0, 0, L, L);

    // settore guardato
    const io = schermo([0, 0]), mezzo = Math.min(45, Math.max(r.errore >= 0 && r.errore != null ? r.errore : 30, 2));
    const rad = (d) => ((d - 90) * Math.PI) / 180;
    g.fillStyle = "rgba(255,193,99,.17)";
    g.beginPath(); g.moveTo(...io); g.arc(...io, L * 1.5, rad(oss.direzione - mezzo), rad(oss.direzione + mezzo)); g.fill();
    g.strokeStyle = "#ffc163"; g.lineWidth = 3;
    g.beginPath(); g.moveTo(...io); g.lineTo(io[0] + L * 1.5 * Math.cos(rad(oss.direzione)), io[1] + L * 1.5 * Math.sin(rad(oss.direzione))); g.stroke();

    g.font = "600 30px system-ui, sans-serif"; g.textBaseline = "middle";
    const segna = (p, testo, colore) => {
      g.fillStyle = colore; g.strokeStyle = "#030912"; g.lineWidth = 5;
      g.beginPath(); g.arc(...p, 11, 0, 7); g.fill(); g.stroke();
      const w = g.measureText(testo).width, x = p[0] + 18 + w > L ? p[0] - 18 - w : p[0] + 18;
      g.strokeText(testo, x, p[1]); g.fillText(testo, x, p[1]);
    };
    for (const p of punti) segna(schermo(xy(p)), p.n, p === scelto ? "#86dcff" : "#eef6ff");
    segna(io, "Lei", "#ffc163");
    g.fillStyle = "#eef6ff";
    const barra = lato > 12000 ? 5000 : lato > 4000 ? 2000 : 500;
    g.fillRect(24, L - 34, (barra / lato) * L, 6);
    g.fillText(CP.km(barra), 24, L - 58);
    g.fillText("N ↑", L - 80, 36);

    disegnaProfilo(z, oss, scelto);
    $("pannelloMappa").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function disegnaProfilo(z, oss, p) {
    const c = $("profilo"), g = c.getContext("2d"), W = c.width, H = c.height, n = 240;
    const q = Array.from({ length: n + 1 }, (_, i) => z.quota(oss.lat + (p.lat - oss.lat) * (i / n), oss.lon + (p.lon - oss.lon) * (i / n)) ?? 0);
    const d = p.distanza, curva = (i) => q[i] - (((i / n) * d) ** 2 / 12742000) * 0.87; // curvatura e rifrazione
    const occhio = q[0] + 3, cima = curva(n) + CP.TIPO[p.t].alto;
    const tutti = q.map((_, i) => curva(i)).concat(occhio, cima);
    const basso = Math.min(...tutti) - 30, alto = Math.max(...tutti) + 30;
    const X = (i) => (i / n) * W, Y = (h) => H - ((h - basso) / (alto - basso)) * H;
    g.clearRect(0, 0, W, H);
    g.fillStyle = "#1b3a55";
    g.beginPath(); g.moveTo(0, H); q.forEach((_, i) => g.lineTo(X(i), Y(curva(i)))); g.lineTo(W, H); g.fill();
    g.strokeStyle = p.vista.stato === "coperto" ? "#ff9080" : "#ffc163"; g.lineWidth = 3;
    g.setLineDash(p.vista.stato === "visibile" ? [] : [12, 9]);
    g.beginPath(); g.moveTo(X(0), Y(occhio)); g.lineTo(X(n), Y(cima)); g.stroke(); g.setLineDash([]);
    g.fillStyle = "#eef6ff"; g.font = "26px system-ui, sans-serif";
    g.fillText(`Lei · ${Math.round(q[0])} m`, 10, 30);
    const fine = `${p.n.length > 28 ? p.n.slice(0, 27) + "…" : p.n} · ${p.q} m`;
    g.fillText(fine, W - 10 - g.measureText(fine).width, 30);
  }

  /* ---------- comandi ---------- */
  const INVITI = {
    mirino: "Accenda il mirino, centri il borgo o la chiesa e tocchi «Congela».",
    foto: "Scatti con la Fotocamera (posizione attiva), poi scelga qui la foto.",
    mano: "Scelga sotto dove si trova e in che direzione guarda.",
  };
  function cambiaModo(m) {
    modo = m;
    spegni();
    scatto = null;
    taratura = 0;
    if (simulato) { // i dati di una prova non devono passare per veri
      simulato = false;
      $("coord").value = ""; $("luogo").value = ""; scriviGradi(""); $("errore").value = "8";
    }
    for (const b of $("modi").children) b.setAttribute("aria-pressed", String(b.dataset.modo === m));
    mostra({ invito: INVITI[m] });
    $("palco").hidden = m === "mano";
    $("comandi").hidden = m === "mano";
    $("azione").textContent = m === "foto" ? "Scegli la foto" : "Accendi il mirino";
    for (const id of ["risposta", "pannelloMappa", "scheda"]) $(id).hidden = true;
    stato(INVITI[m]);
  }

  function scriviGradi(g) { $("gradi").value = g; $("cursore").value = g; }

  function scegliLuogo() {
    const v = $("luogo").value;
    if (v) { $("coord").value = v; simulato = false; scatto && (scatto.oss = posizioneScritta()); anticipa(posizioneScritta()); }
  }

  async function prova(n) {
    const p = PROVE[n];
    cambiaModo("mano");
    const punto = zone.find((z) => z.id === "pescarese").punti.find((x) => x.n === p.a && x.t !== "chiesa");
    $("coord").value = `${punto.lat}, ${punto.lon}`;
    $("luogo").value = `${punto.lat}, ${punto.lon}`;
    simulato = true;
    scriviGradi(p.gradi);
    $("errore").value = p.errore;
    $("nord").value = "vero";
    await calcola();
    stato(`Prova ${n}: osservatore a ${p.a}, direzione ${p.gradi}°. Dati veri, posizione simulata.`);
    $("risposta").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  $("modi").onclick = (e) => e.target.dataset.modo && cambiaModo(e.target.dataset.modo);
  $("cose").onclick = (e) => {
    if (!e.target.dataset.cosa) return;
    cosa = e.target.dataset.cosa;
    for (const b of $("cose").children) b.setAttribute("aria-pressed", String(b === e.target));
    if (ultima && !$("risposta").hidden) calcola();
  };
  $("azione").onclick = () => {
    if (modo === "foto") return $("file").click();
    if (flusso) return congela();
    scatto = null;
    $("risposta").hidden = true;
    accendi();
  };
  $("file").onchange = () => { if ($("file").files[0]) apriFoto($("file").files[0]); $("file").value = ""; };
  $("scatto").onclick = toccaScatto;
  $("luogo").onchange = scegliLuogo;
  $("coord").onchange = () => { $("luogo").value = ""; simulato = false; if (scatto) scatto.oss = posizioneScritta(); anticipa(posizioneScritta()); };
  $("cursore").oninput = () => { $("gradi").value = $("cursore").value; };
  $("gradi").onchange = () => { $("cursore").value = $("gradi").value; };
  $("chiedi").onclick = async () => {
    await calcola();
    if (!$("risposta").hidden) $("risposta").scrollIntoView({ behavior: "smooth", block: "start" });
  };
  $("gps").onclick = () => { simulato = false; gps = null; if (vigile != null) navigator.geolocation.clearWatch(vigile); vigile = null; if (scatto) scatto.oss = null; ascoltaPosizione(); };
  $("prove").onclick = (e) => e.target.dataset.prova && prova(e.target.dataset.prova);
  $("azzera").onclick = () => { taratura = 0; calcola(); };
  $("ascolta").onclick = () => {
    const u = new SpeechSynthesisUtterance($("frase").textContent);
    u.lang = "it-IT";
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  };

  async function avvio() {
    cambiaModo("mirino");
    stato("Carico la mappa…");
    for (const id of ["azione", "chiedi"]) $(id).disabled = true;
    try {
      zone = await Promise.all(ZONE.map(async (z) => {
        const r = await fetch(`zone/${z}.json`);
        if (!r.ok) throw new Error(r.status);
        return CP.apriZona(await r.json());
      }));
    } catch (e) {
      return stato("Non riesco a caricare la mappa. Ricarichi la pagina.");
    }
    for (const z of zone) {
      const gruppo = el("optgroup", null, { label: z.nome });
      z.punti.filter((p) => ["città", "cittadina", "paese"].includes(p.t)).sort((a, b) => a.n.localeCompare(b.n, "it"))
        .forEach((p) => gruppo.append(el("option", p.n, { value: `${p.lat}, ${p.lon}` })));
      $("luogo").append(gruppo);
    }
    for (const id of ["azione", "chiedi"]) $(id).disabled = false;
    stato(INVITI[modo]);
  }
  avvio();
})();
