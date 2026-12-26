/* Motore di «Che posto è quello?»: da posizione e direzione ai borghi e alle chiese inquadrati.
   Nessun modello visivo e nessuna rete: i nomi vengono solo dai dati di zona/.
   Gira sia nella pagina sia in Node (cli.js e test). */
const CP = (() => {
  "use strict";
  const R = 6371008.8;
  const RIFRAZIONE = 0.13;
  const rad = (g) => (g * Math.PI) / 180;
  const gradi = (r) => (r * 180) / Math.PI;
  const giro = (g) => ((g % 360) + 360) % 360;
  const scarto = (a, b) => giro(a - b + 180) - 180; // a - b fra -180 e +180

  // raggio: mezza larghezza tipica (m); alto: cima sopra il suolo (m); portata: oltre non si cerca (m)
  const TIPO = {
    "città": { raggio: 1500, alto: 25, portata: 60000 },
    cittadina: { raggio: 600, alto: 18, portata: 45000 },
    paese: { raggio: 300, alto: 15, portata: 35000 },
    frazione: { raggio: 120, alto: 8, portata: 18000 },
    chiesa: { raggio: 25, alto: 18, portata: 15000 },
  };
  const RANGO = { "città": 4, cittadina: 3, paese: 2, frazione: 1, chiesa: 0 };

  function distanza(a, b) {
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function rilevamento(a, b) {
    const f1 = rad(a.lat), f2 = rad(b.lat), dl = rad(b.lon - a.lon);
    return giro(gradi(Math.atan2(Math.sin(dl) * Math.cos(f2),
      Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl))));
  }
  function avanti(a, dir, m) {
    const d = m / R, t = rad(dir), f1 = rad(a.lat), l1 = rad(a.lon);
    const f2 = Math.asin(Math.sin(f1) * Math.cos(d) + Math.cos(f1) * Math.sin(d) * Math.cos(t));
    const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(f1), Math.cos(d) - Math.sin(f1) * Math.sin(f2));
    return { lat: gradi(f2), lon: gradi(l2) };
  }

  /* ---------- terreno ---------- */
  async function apriZona(z) {
    const t = z.terreno;
    const byte = Uint8Array.from(atob(t.dati), (c) => c.charCodeAt(0));
    const flusso = new Blob([byte]).stream().pipeThrough(new DecompressionStream("gzip"));
    const q = new Int16Array(await new Response(flusso).arrayBuffer());
    for (let y = 0; y < t.h; y++)
      for (let x = 1; x < t.w; x++) q[y * t.w + x] += q[y * t.w + x - 1];
    const n = 256 * 2 ** t.zoom;
    function quota(lat, lon) {
      const px = ((lon + 180) / 360) * n - t.x0 - 0.5;
      const py = ((1 - Math.asinh(Math.tan(rad(lat))) / Math.PI) / 2) * n - t.y0 - 0.5;
      if (px < -1 || py < -1 || px > t.w || py > t.h) return null;
      const x = Math.min(t.w - 2, Math.max(0, Math.floor(px))), y = Math.min(t.h - 2, Math.max(0, Math.floor(py)));
      const u = Math.min(1, Math.max(0, px - x)), v = Math.min(1, Math.max(0, py - y));
      const i = y * t.w + x;
      return (q[i] * (1 - u) + q[i + 1] * u) * (1 - v) + (q[i + t.w] * (1 - u) + q[i + t.w + 1] * u) * v;
    }
    const punti = z.punti.map((p, i) => ({ ...p, i, comune: z.comuni[p.c][0], provincia: z.comuni[p.c][1] }));
    return { ...z, punti, quota };
  }
  const contiene = (z, p) =>
    p.lon >= z.riquadro[0] && p.lon <= z.riquadro[2] && p.lat >= z.riquadro[1] && p.lat <= z.riquadro[3];
  function zonaDi(zone, p) {
    const dentro = zone.filter((z) => contiene(z, p));
    // se due zone si toccano, vince quella in cui il punto è più lontano dal bordo
    const margine = (z) => Math.min(p.lon - z.riquadro[0], z.riquadro[2] - p.lon, p.lat - z.riquadro[1], z.riquadro[3] - p.lat);
    return dentro.sort((a, b) => margine(b) - margine(a))[0] || null;
  }

  /* Linea di vista sul modello del terreno. Non vede alberi, case o foschia. */
  function visibilita(zona, oss, p, d) {
    const q0 = zona.quota(oss.lat, oss.lon), q1 = zona.quota(p.lat, p.lon);
    if (q0 == null || q1 == null) return { stato: "non verificata" };
    // il modello del terreno smussa i bordi dei belvedere: si prende il punto più alto nel raggio di 60 m
    let suolo = q0;
    for (let a = 0; a < 360; a += 45) {
      const vicino = avanti(oss, a, 60), q = zona.quota(vicino.lat, vicino.lon);
      if (q != null && q > suolo) suolo = q;
    }
    if (oss.quota > suolo && oss.quota < suolo + 40) suolo = oss.quota;
    const occhio = suolo + 3;
    const angolo = (q, s) => gradi(Math.atan2(q - occhio - ((s * s) / (2 * R)) * (1 - RIFRAZIONE), s));
    const bersaglio = angolo(q1 + TIPO[p.t].alto, d);
    const fine = d - Math.max(200, TIPO[p.t].raggio);
    let peggio = -90, dove = null;
    for (let s = 200; s < fine; s += 50) {
      const k = s / d;
      const q = zona.quota(oss.lat + (p.lat - oss.lat) * k, oss.lon + (p.lon - oss.lon) * k);
      if (q == null) return { stato: "non verificata" };
      const a = angolo(q, s);
      if (a > peggio) { peggio = a; dove = s; }
    }
    const margine = dove == null ? 90 : bersaglio - peggio;
    // un ostacolo a pochi passi il modello non lo sa giudicare: resta il dubbio
    const stato = margine > 0.05 ? "visibile" : margine < -0.25 && dove >= 400 ? "coperto" : "in dubbio";
    return { stato, margine, ostacolo: stato === "visibile" ? null : dove };
  }
  const PESO_VISTA = { visibile: 1, "non verificata": 0.8, "in dubbio": 0.5, coperto: 0.08 };

  /* Le chiese dentro un paese e le contrade attaccate a un centro più grande
     non sono alternative al paese: lo accompagnano. */
  function raggruppa(punti, cosa) {
    if (cosa === "chiesa") return punti.filter((p) => p.t === "chiesa").map((p) => ({ p, chiese: [] }));
    const centri = punti.filter((p) => p.t !== "chiesa").sort((a, b) => RANGO[b.t] - RANGO[a.t]);
    const gruppi = [];
    for (const p of centri) {
      const dentroAltro = gruppi.some((g) => RANGO[g.p.t] > RANGO[p.t] && distanza(g.p, p) < TIPO[g.p.t].raggio + 100);
      if (!dentroAltro) gruppi.push({ p, chiese: [] });
    }
    const sciolte = [];
    for (const c of punti.filter((p) => p.t === "chiesa")) {
      let casa = null, quanto = Infinity;
      for (const g of gruppi) {
        const d = distanza(g.p, c);
        if (d < TIPO[g.p.t].raggio + 100 && d < quanto) { casa = g; quanto = d; }
      }
      if (casa) casa.chiese.push(c);
      else sciolte.push({ p: c, chiese: [] });
    }
    return cosa === "paese" ? gruppi : gruppi.concat(sciolte);
  }

  /* oss: {lat, lon, accPos (m), direzione (gradi dal nord vero), errore (± gradi, null = ignota),
           quota (m, dal GPS, facoltativa), velocita (m/s), cosa: "tutto" | "paese" | "chiesa"} */
  function cerca(zone, oss) {
    const zona = zonaDi(zone, oss);
    if (!zona) return { esito: "fuori-zona", candidati: [], nascosti: [], avvisi: [] };
    const avvisi = [];
    let errore = oss.errore;
    if (oss.velocita > 5 && errore != null && errore >= 0) {
      errore = Math.max(errore, 12);
      avvisi.push("Lei è in movimento: dentro l'auto la bussola sbaglia facilmente. Solo da passeggero.");
    }
    const dirOk = oss.direzione != null && errore != null && errore >= 0 && errore <= 20;
    const posOk = oss.accPos == null || oss.accPos <= 500;
    const affidabile = dirOk && posOk;
    if (oss.direzione == null) return { esito: "inaffidabile", zona, candidati: [], nascosti: [], avvisi, errore };
    const sigma = errore != null && errore >= 0 ? Math.max(errore, 1) : 30;
    const settore = Math.min(45, Math.max(3 * sigma, 6));

    const tutti = [];
    for (const g of raggruppa(zona.punti, oss.cosa || "tutto")) {
      const p = g.p, tipo = TIPO[p.t], d = distanza(oss, p);
      if (d < 150 || d > tipo.portata) continue;
      const ril = rilevamento(oss, p);
      const delta = scarto(ril, oss.direzione);
      const mezzo = gradi(Math.atan(tipo.raggio / d));
      const fuori = Math.max(0, Math.abs(delta) - mezzo);
      if (fuori > settore) continue;
      const errPos = gradi(Math.atan((oss.accPos || 0) / d));
      const st = Math.hypot(sigma, errPos, 0.5);
      // il centro del mirino pesa anche dentro la sagoma del bersaglio, ma poco
      const eff = fuori + 0.25 * Math.min(Math.abs(delta), mezzo);
      const vista = visibilita(zona, oss, p, d);
      const punteggio = Math.exp(-0.5 * (eff / st) ** 2) * (1 / (1 + d / 40000)) * PESO_VISTA[vista.stato];
      tutti.push({ ...p, distanza: d, rilevamento: ril, scarto: delta, mezzaSagoma: mezzo,
        fuori, sigma: st, vista, punteggio, chiese: g.chiese.map((c) => c.n) });
    }
    tutti.sort((a, b) => b.punteggio - a.punteggio);
    const visti = tutti.filter((c) => c.vista.stato !== "coperto");
    const nascosti = tutti.filter((c) => c.vista.stato === "coperto" && c.fuori <= 1.5 * c.sigma)
      .filter((c, i, v) => v.findIndex((x) => x.n === c.n) === i).slice(0, 2);

    let esito, candidati;
    if (!affidabile) {
      esito = "inaffidabile";
      candidati = visti.slice(0, 3);
    } else if (!visti.length) {
      esito = "nessuno";
      candidati = [];
    } else {
      const primo = visti[0];
      const rivali = visti.filter((c) => c.punteggio >= 0.6 * primo.punteggio);
      if (primo.fuori > 1.5 * primo.sigma) { esito = "fuori-mirino"; candidati = visti.slice(0, 2); }
      else if (rivali.length > 1) { esito = "ambiguo"; candidati = rivali.slice(0, 3); }
      else { esito = "probabile"; candidati = [primo]; }
    }
    return { esito, zona, candidati, altri: visti.filter((c) => !candidati.includes(c)).slice(0, 3),
      nascosti, avvisi, errore, settore: tutti };
  }

  /* ---------- parole ---------- */
  const km = (m) => (m < 950 ? `${Math.round(m / 50) * 50} m` : `${(m / 1000).toFixed(m < 9950 ? 1 : 0).replace(".", ",")} km`);
  const nome = (c) => c.n + (c.t !== "chiesa" ? "" : c.comune ? ` (comune di ${c.comune})` : c.vicino ? ` (vicino a ${c.vicino})` : "");
  const PUNTI = ["nord", "nord-est", "est", "sud-est", "sud", "sud-ovest", "ovest", "nord-ovest"];
  const verso = (g) => PUNTI[Math.round(giro(g) / 45) % 8];

  function frase(r) {
    const voce = (c) => `${nome(c)}, ${c.t}, ${km(c.distanza)} in linea d'aria`;
    const [a, b] = r.candidati;
    if (r.esito === "fuori-zona") return "Qui non ho dati, Signore: la mia mappa copre per ora solo tre zone.";
    if (r.esito === "probabile")
      return `Dovrebbe essere ${voce(a)}.` + (a.vista.stato === "in dubbio" ? " Il terreno però lo copre quasi: prudenza." : "");
    if (r.esito === "ambiguo")
      return `Non ho elementi per scegliere, Signore: ${r.candidati.map(voce).join("; oppure ")}.`;
    if (r.esito === "fuori-mirino")
      return `Esattamente nel mirino non ho nulla. Il più vicino alla linea è ${voce(a)}, ${Math.abs(a.scarto).toFixed(0)}° a ${a.scarto > 0 ? "destra" : "sinistra"}.`;
    if (r.esito === "nessuno")
      return "In quella direzione non ho nulla di visibile nei miei dati." +
        (r.nascosti.length ? ` Dietro il rilievo c'è ${nome(r.nascosti[0])}.` : "");
    const perche = r.errore == null || r.errore < 0 ? "La direzione non è misurata bene"
      : r.errore > 20 ? `La bussola oggi balla (±${Math.round(r.errore)}°)` : "La posizione è troppo imprecisa";
    return `${perche}: non Le do un nome per certo.` +
      (a ? ` Possibili, non di più: ${[a, b, r.candidati[2]].filter(Boolean).map((c) => c.n).join(", ")}.` : "");
  }

  function motivi(c, r) {
    const lato = Math.abs(c.scarto) < 0.5 ? "al centro del mirino"
      : `${Math.abs(c.scarto).toFixed(1).replace(".", ",")}° a ${c.scarto > 0 ? "destra" : "sinistra"} del mirino`;
    const vista = {
      visibile: "il terreno non lo copre",
      "in dubbio": "a filo di un rilievo: visibilità incerta",
      coperto: `coperto da un rilievo a ${c.vista.ostacolo ? km(c.vista.ostacolo) : "breve distanza"}`,
      "non verificata": "visibilità non verificata",
    }[c.vista.stato];
    const bussola = r.errore == null || r.errore < 0 ? "direzione di qualità ignota" : `direzione ±${Math.round(r.errore)}°`;
    return [lato, `${km(c.distanza)} verso ${verso(c.rilevamento)}`, vista, bussola];
  }

  /* ---------- fotocamera e sensori ---------- */
  // Direzione dell'obiettivo posteriore da alpha, beta, gamma (W3C), con alpha riferito al nord.
  function obiettivo(alpha, beta, gamma) {
    const a = rad(alpha), b = rad(beta), g = rad(gamma);
    const est = -Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
    const nord = -Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
    const su = -Math.cos(b) * Math.cos(g);
    return { azimut: giro(gradi(Math.atan2(est, nord))), alzo: gradi(Math.asin(Math.max(-1, Math.min(1, su)))) };
  }
  // Su iPhone alpha parte da un riferimento casuale: la bussola (lato alto del telefono) lo aggancia al nord.
  const scartoAlpha = (bussola, alpha) => giro(360 - bussola - alpha);

  // Obiettivo di cui si conosce la focale equivalente 35 mm: focale in pixel.
  const focaleDa35 = (f35, w, h) => (f35 / 43.2666) * Math.hypot(w, h);
  const angoloDelTocco = (x, larghezza, focale) => gradi(Math.atan((x - larghezza / 2) / focale));

  /* Legge da un JPEG ciò che serve: posizione, direzione dell'obiettivo, focale. */
  function exif(buffer) {
    const v = new DataView(buffer);
    if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return { formato: "non JPEG" };
    let i = 2;
    while (i + 4 <= v.byteLength) {
      const marca = v.getUint16(i), lung = v.getUint16(i + 2);
      if (marca === 0xffe1 && v.getUint32(i + 4) === 0x45786966) return tiff(v, i + 10);
      if ((marca & 0xff00) !== 0xff00 || marca === 0xffda) break;
      i += 2 + lung;
    }
    return {};
  }
  function tiff(v, base) {
    const le = v.getUint16(base) === 0x4949;
    const u16 = (o) => v.getUint16(base + o, le), u32 = (o) => v.getUint32(base + o, le);
    const misure = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
    function cartella(o) {
      const voci = {};
      for (let k = 0, n = u16(o); k < n; k++) {
        const e = o + 2 + k * 12, tipo = u16(e + 2), quanti = u32(e + 4);
        const lung = (misure[tipo] || 1) * quanti;
        const dove = lung <= 4 ? e + 8 : u32(e + 8);
        const leggi = (j) => tipo === 3 ? u16(dove + 2 * j) : tipo === 4 ? u32(dove + 4 * j)
          : tipo === 5 || tipo === 10 ? u32(dove + 8 * j) / u32(dove + 8 * j + 4) : v.getUint8(base + dove + j);
        const valori = Array.from({ length: Math.min(quanti, 64) }, (_, j) => leggi(j));
        voci[u16(e)] = tipo === 2 ? String.fromCharCode(...valori).replace(/\0.*$/, "") : valori;
      }
      return voci;
    }
    try {
      const zero = cartella(u32(4));
      const foto = zero[0x8769] ? cartella(zero[0x8769][0]) : {};
      const gps = zero[0x8825] ? cartella(zero[0x8825][0]) : {};
      const out = {};
      const g = (a) => a[0] + a[1] / 60 + a[2] / 3600;
      if (gps[2] && gps[4]) {
        const lat = g(gps[2]) * (gps[1] === "S" ? -1 : 1), lon = g(gps[4]) * (gps[3] === "W" ? -1 : 1);
        if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) { out.lat = lat; out.lon = lon; }
      }
      if (gps[17] && Number.isFinite(gps[17][0])) { out.direzione = gps[17][0]; out.nord = gps[16] === "M" ? "magnetico" : "vero"; }
      if (gps[31]) out.accPos = gps[31][0];
      if (gps[13]) out.velocita = gps[13][0] * ({ K: 1 / 3.6, M: 0.44704, N: 0.514444 }[gps[12]] || 1 / 3.6);
      if (foto[0xa405] && foto[0xa405][0]) out.f35 = foto[0xa405][0];
      if (foto[0x9003]) out.quando = foto[0x9003];
      return out;
    } catch (e) {
      return {};
    }
  }

  return { TIPO, distanza, rilevamento, avanti, scarto, giro, apriZona, zonaDi, contiene, visibilita, cerca,
    frase, motivi, km, nome, verso, obiettivo, scartoAlpha, focaleDa35, angoloDelTocco, exif };
})();
if (typeof module !== "undefined") module.exports = CP;
