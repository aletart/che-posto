/* «Ovunque»: borghi, chiese e terreno scaricati al momento attorno a chi guarda.
   In Italia i nomi vengono dai riquadri in italia/ (serviti accanto alla pagina), altrove da
   OpenStreetMap tramite Overpass; il terreno da Terrain Tiles. Restituisce una zona che motore.js
   sa leggere. Partono solo richieste di riquadri larghi, mai il punto esatto; la foto non esce
   dal telefono. Niente viene salvato su disco. */
const CPV = (() => {
  "use strict";
  const inNode = typeof module !== "undefined";
  const M = inNode ? require("./motore.js") : CP;
  const D = inNode ? require("./declinazione.js") : CP_DECLINAZIONE;
  // due server pubblici di OpenStreetMap: se il primo non risponde si prova l'altro.
  // Il principale (overpass-api.de) è sconsigliato per le app, perciò fa solo da riserva.
  const OVERPASS = ["https://overpass.private.coffee/api/interpreter", "https://overpass-api.de/api/interpreter"];
  let italia = inNode ? "https://aletart.github.io/che-posto/italia/" : "italia/";
  const TESSERE = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
  const ZOOM = 11;
  const MASSIME = 40; // tessere di terreno per domanda

  function declinazione(lat, lon) {
    const y = (Math.max(-90, Math.min(90, lat)) + 90) / D.passo, x = (M.giro(lon + 180)) / D.passo;
    const j = Math.min(D.righe.length - 2, Math.floor(y)), i = Math.min(D.righe[0].length - 2, Math.floor(x));
    const v = y - j, u = x - i, base = D.righe[j][i];
    const d = (a) => base + M.scarto(a, base); // vicino ai poli il valore può saltare di 360°
    return (base * (1 - u) + d(D.righe[j][i + 1]) * u) * (1 - v) + (d(D.righe[j + 1][i]) * (1 - u) + d(D.righe[j + 1][i + 1]) * u) * v;
  }

  /* ---------- luoghi ---------- */
  const cella = (p) => ({ lat: Math.round(p.lat * 10) / 10, lon: Math.round(p.lon * 10) / 10 });
  const chiave = (p) => { const c = cella(p); return `${c.lat.toFixed(1)},${c.lon.toFixed(1)}`; };
  // riquadro che copre `km` chilometri da qualunque punto della cella: [ovest, sud, est, nord]
  function riquadro(c, km) {
    const dLat = km / 111 + 0.05, dLon = km / (111 * Math.max(0.2, Math.cos((c.lat * Math.PI) / 180))) + 0.05;
    return [c.lon - dLon, c.lat - dLat, c.lon + dLon, c.lat + dLat].map((v) => Math.round(v * 1000) / 1000);
  }
  function domanda(p) {
    const c = cella(p);
    const q = (km) => { const [o, s, e, n] = riquadro(c, km); return `(${s},${o},${n},${e})`; };
    return `[out:json][timeout:30];(` +
      `node["place"~"^(city|town)$"]["name"]${q(60)};` +
      `node["place"="village"]["name"]${q(35)};` +
      `node["place"="hamlet"]["name"]${q(18)};` +
      `nwr["amenity"="place_of_worship"]["name"]${q(15)};` +
      `nwr["building"~"^(church|chapel|cathedral|monastery)$"]["name"]${q(15)};` +
      `);out center qt;`;
  }

  const TIPI = { city: "città", town: "cittadina", village: "paese", hamlet: "frazione" };
  function leggiPunti(risposta) {
    const punti = [];
    for (const e of risposta.elements || []) {
      const t = e.tags || {};
      const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
      const n = t["name:it"] || t.name;
      if (lat == null || lon == null || !n) continue;
      const sacro = t.amenity === "place_of_worship" || /^(church|chapel|cathedral|monastery)$/.test(t.building || "");
      let tipo = TIPI[t.place];
      if (!tipo) {
        if (!sacro || (t.religion && t.religion !== "christian")) continue;
        tipo = "chiesa";
        if (punti.some((p) => p.t === "chiesa" && p.n === n && M.distanza(p, { lat, lon }) < 150)) continue;
      }
      const abitanti = Number(t.population);
      punti.push({ n, t: tipo, lat, lon, f: e.type[0] + e.id, ...(t.wikidata ? { wd: t.wikidata } : {}),
        ...(tipo !== "chiesa" && abitanti > 0 ? { ab: abitanti } : {}) });
    }
    return punti;
  }

  /* ---------- terreno ---------- */
  const tessere = new Map(); // "x/y" -> Float32Array 256×256, oppure la promessa che la porta
  const MONDO = 256 * 2 ** ZOOM;
  const pixel = (lat, lon) => [((lon + 180) / 360) * MONDO,
    ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * MONDO];
  const chiaveTessera = (lat, lon) => { const [x, y] = pixel(lat, lon); return `${Math.floor(x / 256)}/${Math.floor(y / 256)}`; };

  function campione(x, y) {
    const t = tessere.get(`${Math.floor(x / 256)}/${Math.floor(y / 256)}`);
    return t instanceof Float32Array ? t[(y % 256) * 256 + (x % 256)] : null;
  }
  function quota(lat, lon) {
    const [px, py] = pixel(lat, lon);
    const x = Math.floor(px - 0.5), y = Math.floor(py - 0.5), u = px - 0.5 - x, v = py - 0.5 - y;
    const a = campione(x, y), b = campione(x + 1, y), c = campione(x, y + 1), d = campione(x + 1, y + 1);
    // sul bordo di una tessera non ancora scaricata si usa il punto che c'è
    const q = campione(Math.floor(px), Math.floor(py));
    if (a == null || b == null || c == null || d == null) return q;
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  }

  let decodifica = async (risposta) => { // nel telefono: il PNG passa da un canvas
    const img = await createImageBitmap(await risposta.blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    return rgbInQuote(g.getImageData(0, 0, 256, 256).data, 4);
  };
  function rgbInQuote(px, canali) {
    const q = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) q[i] = px[i * canali] * 256 + px[i * canali + 1] + px[i * canali + 2] / 256 - 32768;
    return q;
  }

  async function scaricaTessera(k) {
    if (!tessere.has(k)) {
      tessere.set(k, (async () => {
        const r = await rete(`${TESSERE}/${ZOOM}/${k}.png`);
        tessere.set(k, await decodifica(r));
      })().catch(() => { tessere.delete(k); }));
    }
    await tessere.get(k);
  }
  const assicura = (chiavi) => Promise.all([...new Set(chiavi)].slice(0, MASSIME).map(scaricaTessera));

  // tessere attraversate dalle linee di vista, prima quelle vicine
  function chiaviLungo(oss, bersagli) {
    const lista = [];
    for (let a = 0; a < 360; a += 45) { const v = M.avanti(oss, a, 80); lista.push([0, chiaveTessera(v.lat, v.lon)]); }
    for (const p of bersagli) {
      const d = M.distanza(oss, p), n = Math.max(2, Math.ceil(d / 500));
      for (let i = 0; i <= n; i++) {
        const k = i / n;
        lista.push([d * k, chiaveTessera(oss.lat + (p.lat - oss.lat) * k, oss.lon + (p.lon - oss.lon) * k)]);
      }
    }
    return [...new Set(lista.sort((a, b) => a[0] - b[0]).map((x) => x[1]))];
  }
  function chiaviRiquadro(o, s, e, n) {
    const [x0, y0] = pixel(n, o).map((v) => Math.floor(v / 256)), [x1, y1] = pixel(s, e).map((v) => Math.floor(v / 256));
    const lista = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) lista.push(`${x}/${y}`);
    return lista;
  }

  /* ---------- rete ---------- */
  async function rete(url, opzioni = {}, ms = 35000) {
    const fermo = new AbortController(), t = setTimeout(() => fermo.abort(), ms);
    try {
      const r = await fetch(url, { ...opzioni, signal: fermo.signal });
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { stato: r.status, attesa: Number(r.headers.get("retry-after")) || 0 });
      return r;
    } finally { clearTimeout(t); }
  }
  // un server che ha detto di no si lascia in pace: insistere fa solo allungare il blocco
  const pausa = new Map();
  async function overpass(testo) {
    let errore = new Error("i server di OpenStreetMap sono occupati");
    for (const server of OVERPASS) {
      if (Date.now() < (pausa.get(server) || 0)) continue;
      const opzioni = { method: "POST", body: new URLSearchParams({ data: testo }) };
      // fuori dal browser il server vuole un nome che dica chi chiede
      if (inNode) opzioni.headers = { "User-Agent": "che-posto/1.0 (+https://github.com/aletart/che-posto)" };
      try {
        const json = await (await rete(server, opzioni, 25000)).json();
        // Overpass risponde 200 anche quando si interrompe a metà: meglio non fidarsi
        if (/runtime error|timed out|out of memory/i.test(json.remark || "")) throw new Error(json.remark);
        return json;
      } catch (e) {
        errore = e;
        pausa.set(server, Date.now() + Math.max(60, e.attesa || 0) * 1000);
      }
    }
    throw errore;
  }

  /* ---------- Italia: riquadri di mezzo grado già pronti ---------- */
  let indiceLetto = null;
  const celleLette = new Map();
  const unaVolta = (mappa, k, f) => {
    if (!mappa.has(k)) mappa.set(k, f().catch((e) => { mappa.delete(k); throw e; }));
    return mappa.get(k);
  };
  function idCelle(indice, strato, [o, s, e, n]) {
    const lista = [], p = indice.passo;
    for (let i = Math.floor(s / p); i <= Math.floor(n / p); i++)
      for (let j = Math.floor(o / p); j <= Math.floor(e / p); j++) lista.push(`${strato}_${i}_${j}`);
    return lista.filter((id) => indice.celle.includes(id));
  }
  function righePunti(file) {
    return file.punti.map(([n, t, lat, lon, c, f, wd, ab]) => ({ n, t, lat, lon, f,
      comune: file.comuni[c][0], provincia: file.comuni[c][1], ...(wd ? { wd } : {}), ...(ab ? { ab } : {}) }));
  }
  // null = il punto è fuori dall'area coperta
  async function daItalia(p) {
    indiceLetto ||= rete(`${italia}indice.json`).then((r) => r.json()).catch((e) => { indiceLetto = null; throw e; });
    const indice = await indiceLetto, [o, s, e, n] = indice.riquadro;
    if (p.lon < o || p.lon > e || p.lat < s || p.lat > n) return null;
    const c = cella(p);
    const id = [...idCelle(indice, "c", riquadro(c, 50)), ...idCelle(indice, "s", riquadro(c, 15))];
    const file = await Promise.all(id.map((k) => unaVolta(celleLette, k, () => rete(`${italia}${k}.json`).then((r) => r.json()))));
    return zona(p, file.flatMap(righePunti), "tutta Italia");
  }

  /* ---------- zona dal vivo ---------- */
  function zona(p, punti, nome = "OpenStreetMap, scaricata ora") {
    const c = cella(p), centri = punti.filter((x) => x.t !== "chiesa");
    punti.forEach((x, i) => {
      Object.assign(x, { i, comune: x.comune || null, provincia: x.provincia || null, q: null });
      if (x.t !== "chiesa" || x.comune) return;
      let meglio = 3000;
      for (const v of centri) {
        if (Math.abs(v.lat - x.lat) > 0.03) continue;
        const d = M.distanza(x, v);
        if (d < meglio) { meglio = d; x.vicino = v.n; }
      }
    });
    return { id: "vivo", nome, riquadro: riquadro(c, 60),
      declinazione: declinazione(c.lat, c.lon), punti, quota,
      assicuraRiquadro: (o, s, e, n) => assicura(chiaviRiquadro(o, s, e, n)) };
  }

  async function scaricaZona(p) {
    try {
      const z = await daItalia(p);
      if (z) return z;
    } catch (e) { /* riquadri non raggiungibili: si chiede a OpenStreetMap */ }
    return zona(p, leggiPunti(await overpass(domanda(p))));
  }
  const zoneLette = new Map(); // cella -> promessa della zona, finché la pagina è aperta
  function carica(p) {
    const k = chiave(p);
    if (!zoneLette.has(k)) {
      const promessa = scaricaZona(p);
      // dopo un fallimento si aspetta mezzo minuto prima di richiedere la stessa zona
      promessa.catch(() => { const t = setTimeout(() => zoneLette.delete(k), 30000); t.unref?.(); });
      zoneLette.set(k, promessa);
    }
    return zoneLette.get(k);
  }

  // prima senza rilievo, per sapere dove si guarda; poi col terreno di quelle linee
  async function cerca(z, oss) {
    const primo = M.cerca([z], oss);
    if (z.id === "vivo" && primo.settore) await assicura(chiaviLungo(oss, primo.settore));
    const r = M.cerca([z], oss);
    for (const c of [...r.candidati, ...(r.altri || []), ...r.nascosti]) {
      if (c.q == null) { const q = z.quota(c.lat, c.lon); c.q = q == null ? null : Math.round(q); }
    }
    return r;
  }

  // comune e provincia di un luogo trovato dal vivo (si chiede per il luogo, non per chi guarda)
  async function comune(c) {
    const r = await overpass(`[out:json][timeout:20];is_in(${c.lat},${c.lon})->.a;` +
      `area.a["boundary"="administrative"]["admin_level"~"^(6|8)$"];out tags;`);
    const nomeDi = (l) => r.elements.find((e) => e.tags.admin_level === l)?.tags;
    const com = nomeDi("8"), prov = nomeDi("6");
    return { comune: com && (com["name:it"] || com.name), provincia: prov && (prov["name:it"] || prov.name) };
  }

  return { declinazione, cella, chiave, riquadro, domanda, leggiPunti, zona, carica, cerca, comune, quota,
    assicura, chiaviLungo, rgbInQuote, idCelle, righePunti,
    usaDecodifica: (f) => { decodifica = f; }, usaItalia: (base) => { italia = base; } };
})();
if (typeof module !== "undefined") module.exports = CPV;
