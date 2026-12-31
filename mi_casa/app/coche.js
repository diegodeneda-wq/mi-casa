// ================================================================
// COCHE — Mercedes eCitan (a través de la conexión MercedesME 2020 de Home Assistant)
// Apunta solo cada viaje y cada carga, aprende el consumo real (según la temperatura)
// y calcula para cada destino habitual cuánta batería hace falta para ir y volver.
// ================================================================

const MIN = 60000;
const DESTINOS_INICIALES = [
  { nombre: "Cariño", buscar: "Cariño, A Coruña, España" },
  { nombre: "A Coruña", buscar: "A Coruña, España" },
  { nombre: "Viveiro", buscar: "Viveiro, Lugo, España" },
  { nombre: "Ferrol", buscar: "Ferrol, A Coruña, España" },
  { nombre: "El Vilar", buscar: "" }, // falta saber dónde está
  { nombre: "Trabajo", buscar: "" }, // falta saber dónde está
];

export function arrancarCoche({ app, ha, haToken, load, save, log, evento, fetchT, obtenerTiempo, casaPorDefecto }) {
  const cfg = load("coche.json", { entidades: null, bateriaKWh: 44, precioKWh: null, casa: null });
  let est = load("coche_estado.json", { ultimo: null, viaje: null, carga: null, avisoBajo: null });
  let viajes = load("coche_viajes.json", []);
  let cargas = load("coche_cargas.json", []);
  let destinos = load("coche_destinos.json", null);
  let ahora = null; // última lectura del coche
  let ultimoError = null;

  const guardarCfg = () => save("coche.json", cfg);
  const guardarEst = () => save("coche_estado.json", est);
  if (!destinos) { destinos = DESTINOS_INICIALES.map((d, i) => ({ id: "d" + (i + 1), ...d, lat: null, lon: null, kmIda: null, kmVuelta: null })); save("coche_destinos.json", destinos); }

  const casa = () => cfg.casa || { lat: casaPorDefecto[0], lon: casaPorDefecto[1] };
  const num = (x) => { const n = parseFloat(x); return Number.isFinite(n) ? n : null; };
  const distKm = (a, b) => { // en línea recta
    const R = 6371, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lon - a.lon) * r;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };

  /* ---------- buscar las entidades del coche en Home Assistant ---------- */
  async function buscarEntidades() {
    const todos = await ha("/states");
    const ids = todos.map((e) => e.entity_id);
    const odo = ids.find((i) => i.startsWith("sensor.") && /odometer|kilometraje|odometro/.test(i));
    if (!odo) return null;
    const base = odo.slice(7).replace(/_?(odometer|kilometraje|odometro).*$/, "");
    const de = (re, pref = "sensor.") => ids.find((i) => i.startsWith(pref) && i.includes(base) && re.test(i)) || ids.find((i) => i.startsWith(pref) && re.test(i));
    return {
      odo,
      soc: de(/state_of_charge|_soc\b|charge_level|battery_level|nivel_de_carga/),
      rango: de(/range_electric|electric_range|rango_electrico|autonomia/),
      tracker: ids.find((i) => i.startsWith("device_tracker.") && i.includes(base)) || null,
      cerradura: ids.find((i) => i.startsWith("lock.") && i.includes(base)),
      carga: ids.find((i) => i.startsWith("binary_sensor.") && i.includes(base) && /charging_active/.test(i)) || null,
      finCarga: ids.find((i) => i.startsWith("sensor.") && i.includes(base) && /end_of_charge/.test(i)) || null,
      potencia: ids.find((i) => i.startsWith("sensor.") && i.includes(base) && /charging_power/.test(i)) || null,
      consumo: ids.find((i) => i.startsWith("sensor.") && i.includes(base) && /electric_consumption_start/.test(i)) || null,
    };
  }

  /* ---------- leer el coche ---------- */
  async function leer() {
    if (!haToken) return;
    if (!cfg.entidades) { cfg.entidades = await buscarEntidades(); if (cfg.entidades) { guardarCfg(); log("Coche encontrado:", cfg.entidades.odo); } else return; }
    const E = cfg.entidades;
    const st = (id) => (id ? ha(`/states/${id}`).catch(() => null) : null);
    if (E.carga === undefined) { cfg.entidades = await buscarEntidades(); guardarCfg(); return leer(); } // versión vieja: buscar las nuevas
    const [o, s, r, t, l, cg, fc, pw] = await Promise.all([st(E.odo), st(E.soc), st(E.rango), st(E.tracker), st(E.cerradura), st(E.carga), st(E.finCarga), st(E.potencia)]);
    if (!o || o.state === "unavailable") throw new Error("El coche no da datos ahora");
    const at = r?.attributes || {};
    const soc = num(s?.state) ?? num(at.soc) ?? num(at.state_of_charge);
    const cargando = cg ? cg.state === "on" : [at.chargingactive, at.chargingActive, at.charging_active].some((x) => x === true || x === "true" || x === 1);
    const finC = fc && !/unknown|unavailable/.test(fc.state) ? fc.state : null;
    ahora = {
      ts: Date.now(), odo: num(o.state), soc, rango: num(r?.state),
      cargando: !!cargando, finCarga: finC ? (isNaN(Date.parse(finC)) ? finC : new Date(finC).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" })) : (at.endofchargetime || null), potencia: num(pw?.state) ?? num(at.chargingPower ?? at.chargingpower),
      lat: num(t?.attributes?.latitude), lon: num(t?.attributes?.longitude),
      cerrado: l ? l.state === "locked" : null,
      leido: o.last_updated || o.last_changed,
    };
    await procesar(ahora);
  }

  /* ---------- detectar viajes y cargas ---------- */
  async function temperatura() {
    try { const c = casa(); return (await obtenerTiempo(c.lat, c.lon))?.ahora?.temp ?? null; } catch { return null; }
  }
  function lugar(p) {
    if (p?.lat == null) return null;
    const c = casa();
    if (distKm(p, c) < 1.5) return "Casa";
    let mejor = null;
    // un sitio concreto (Mediamarkt Ferrol, Würth…), no el pueblo entero: solo si paró a menos de ~600 m
    for (const d of destinos) if (d.lat != null) { const k = distKm(p, d); if (k < (d.radio || 0.6) && (!mejor || k < mejor.k)) mejor = { k, n: d.nombre }; }
    return mejor?.n || null;
  }

  async function procesar(a) {
    if (a.odo == null) return;
    const u = est.ultimo;
    est.ultimo = { ts: a.ts, odo: a.odo, soc: a.soc, lat: a.lat, lon: a.lon };
    if (!u) return guardarEst();

    // aprender dónde está casa: el coche aparcado de madrugada cerca de San Sadurniño
    const h = new Date().getHours();
    if (a.lat != null && h >= 2 && h <= 5 && !est.viaje && distKm(a, { lat: casaPorDefecto[0], lon: casaPorDefecto[1] }) < 15 && !cfg.casa?.fijada && (!cfg.casa || distKm(a, cfg.casa) > 0.3)) {
      cfg.casa = { lat: a.lat, lon: a.lon }; guardarCfg(); log("Coche: casa situada donde aparca de noche");
      for (const d of destinos) { d.kmIda = d.kmVuelta = null; } save("coche_destinos.json", destinos); rutas().catch(() => {});
    }

    // VIAJE: los kilómetros suben
    if (a.odo > u.odo + 0.05) {
      if (!est.viaje) est.viaje = { ini: u.ts, odo0: u.odo, soc0: u.soc, lat0: u.lat, lon0: u.lon, temps: [] };
      est.viaje.ultMov = a.ts;
      const t = await temperatura(); if (t != null) est.viaje.temps.push(t);
    } else if (est.viaje && a.ts - est.viaje.ultMov > 15 * MIN) {
      const v = est.viaje; est.viaje = null;
      const km = +(a.odo - v.odo0).toFixed(1), pct = v.soc0 != null && a.soc != null ? +(v.soc0 - a.soc).toFixed(1) : null;
      if (km >= 1) {
        const temp = v.temps.length ? +(v.temps.reduce((x, y) => x + y, 0) / v.temps.length).toFixed(1) : await temperatura();
        const horas = (v.ultMov - v.ini) / 3600000;
        const vj = { id: Date.now().toString(36), ini: v.ini, fin: v.ultMov, km, pct, temp, velMedia: horas > 0.05 ? Math.round(km / horas) : null,
          desde: lugar({ lat: v.lat0, lon: v.lon0 }), hasta: lugar(a), lat0: v.lat0, lon0: v.lon0, lat1: a.lat, lon1: a.lon };
        viajes.unshift(vj); viajes = viajes.slice(0, 2000); save("coche_viajes.json", viajes);
        log(`Coche: viaje de ${km} km, ${pct ?? "?"} % de batería`);
        ponerNombres(vj).then(() => marcarPerros(vj)).then((c) => { if (c) save("coche_viajes.json", viajes); }).catch(() => {});
      }
    }

    // CARGA: la batería sube con el coche parado
    if (a.soc != null && u.soc != null && !est.viaje) {
      if (a.soc > u.soc + 0.9) {
        if (!est.carga) est.carga = { ini: u.ts, soc0: u.soc };
        est.carga.ult = a.ts; est.carga.soc = a.soc;
      } else if (est.carga && a.ts - est.carga.ult > 30 * MIN && !a.cargando) {
        const c = est.carga; est.carga = null;
        const sube = +(c.soc - c.soc0).toFixed(1);
        if (sube >= 2) {
          const kWh = +(sube / 100 * cfg.bateriaKWh).toFixed(1);
          const cg = { id: Date.now().toString(36), ini: c.ini, fin: c.ult, soc0: c.soc0, soc1: c.soc, kWh, coste: cfg.precioKWh ? +(kWh * cfg.precioKWh).toFixed(2) : null, donde: lugar(a) };
          cargas.unshift(cg); cargas = cargas.slice(0, 1000); save("coche_cargas.json", cargas);
          evento({ tipo: "coche", texto: `🔋 Coche cargado: ${Math.round(c.soc0)} % → ${Math.round(c.soc)} %`, voz: `El coche ya está cargado, al ${Math.round(c.soc)} por ciento` });
        }
      }
    }

    // AVISO: batería baja por la noche en casa (una vez al día)
    const hoy = new Date().toISOString().slice(0, 10);
    if (a.soc != null && a.soc < 25 && h >= 20 && !a.cargando && est.avisoBajo !== hoy && lugar(a) !== null) {
      est.avisoBajo = hoy;
      evento({ tipo: "coche", texto: `🔌 Batería del coche al ${Math.round(a.soc)} % · conviene cargar esta noche`, voz: `La batería del coche está al ${Math.round(a.soc)} por ciento. Conviene cargarlo esta noche.` });
    }
    guardarEst();
  }

  /* ---------- consumo real ---------- */
  // % de batería por km. Con pocos viajes, se apoya en la autonomía que calcula el propio coche.
  // consumo según VELOCIDAD: por autopista se gasta bastante más (resistencia del aire)
  const VREF = 60, velF = (vel, k) => 1 + k * Math.max(0, (vel ?? VREF) - VREF) / 10;
  // tipo de carretera de cada viaje: velocidad media de la RUTA (autopista ≈ 85 km/h, carretera ≈ 55)
  const vTipo = (v) => v.vRuta ?? null;
  function modelo() {
    // viajes de 5 km o más (en los muy cortos el % sin decimales engaña demasiado)
    const usa = viajes.filter((v) => v.km >= 5 && v.pct != null && v.pct > 0);
    const base = ahora?.rango && ahora?.soc ? ahora.soc / ahora.rango : 0.46;
    const kmT = usa.reduce((s, v) => s + v.km, 0), tRef = 15;
    // gasto = km × base × (1 + frío·(15° − t) + autopista·(vel. ruta − 60)/10) + fijo por viaje (calefacción al arrancar)
    let pctKm = base, frio = 0.015, vel = 0.07, fijo = 0.5, aprende = false, aprendeVel = false;
    if (usa.length) {
      const X = usa.map((v) => [v.km, Math.max(0, tRef - (v.temp ?? tRef)), Math.max(0, (vTipo(v) ?? VREF) - VREF) / 10]);
      const Y = usa.map((v) => v.pct), W = usa.map((v) => 1 / Math.sqrt(v.km)); // error relativo parecido en viajes cortos y largos
      const varT = new Set(X.map((x) => Math.round(x[1]))).size >= 3 && usa.length >= 6;
      const vs = X.map((x) => x[2]), varV = usa.filter((v) => vTipo(v) != null).length >= 4 && Math.max(...vs) - Math.min(...vs) >= 1.5 && usa.length >= 6;
      let mejor = null;
      /* frío: como mucho +2 % por grado (calefacción) */ for (let fr = 0; fr <= 0.02001; fr += 0.0025) for (let ve = 0; ve <= 0.35001; ve += 0.025) for (let c = 0; c <= 2.001; c += 0.25) {
        const F = varT ? fr : 0.015, V = varV ? ve : 0.07, C = usa.length >= 6 ? c : 0.5;
        let num = 0, den = 0; X.forEach((x, i) => { const g = x[0] * (1 + F * x[1] + V * x[2]); num += W[i] * (Y[i] - C) * g; den += W[i] * g * g; });
        const a0 = den ? Math.max(0.15, num / den) : base; let err = 0;
        X.forEach((x, i) => { const e = Y[i] - (a0 * x[0] * (1 + F * x[1] + V * x[2]) + C); err += W[i] * e * e; });
        if (!mejor || err < mejor.err) mejor = { a0, err, F, V, C };
      }
      pctKm = mejor.a0; frio = mejor.F; vel = mejor.V; fijo = mejor.C; aprende = varT; aprendeVel = varV;
    }
    const vMax = Math.max(VREF, ...usa.map((v) => vTipo(v) ?? 0)); // no extrapolar más allá de la carretera más rápida que has hecho
    return { pctKm, frio, tRef, vel, fijo, vMax, aprendeVel, viajes: usa.length, km: Math.round(kmT), aprendeFrio: aprende, fiable: usa.length >= 10 && kmT >= 150 };
  }
  const pctPara = (km, temp, m, velRuta) => km * m.pctKm * (1 + m.frio * Math.max(0, m.tRef - (temp ?? m.tRef)) + (m.vel ?? 0) * Math.max(0, Math.min(velRuta ?? VREF, m.vMax ?? 999) - VREF) / 10) + (m.fijo ?? 0);

  // ida y vuelta pueden ser distintas (cuestas): se aprende de los viajes reales a cada sitio
  const conLugares = (v) => ({ ...v,
    desde: v.desdeFijo ?? (v.lat0 != null ? lugar({ lat: v.lat0, lon: v.lon0 }) : null) ?? v.desde ?? v.nomDesde ?? null,
    hasta: v.hastaFijo ?? (v.lat1 != null ? lugar({ lat: v.lat1, lon: v.lon1 }) : null) ?? v.hasta ?? v.nomHasta ?? null });
  // nombres que dijo Diego para viajes que quedaron sin nombre (se aplica una sola vez)
  (function nombresDeDiego() {
    if (cfg.nombres2) return;
    const dia = (ts) => new Date(ts + 3600000).toISOString().slice(0, 10); // hora de España en diciembre (sin depender de idiomas del sistema)
    let n = 0;
    for (const v of viajes) {
      const d = dia(v.ini || v.fin), de = lugar({ lat: v.lat0, lon: v.lon0 }) ?? v.desde, a = lugar({ lat: v.lat1, lon: v.lon1 }) ?? v.hasta;
      if (d === "2026-12-07" && v.km >= 95 && v.km <= 130 && de === "Casa") { v.desdeFijo = "Casa"; v.hastaFijo = "Aeropuerto de Santiago (por Bardaos)"; n++; }
      else if (d === "2026-12-06" && v.km >= 18 && v.km <= 35 && de === "Cariño" && a !== "Casa") { v.hastaFijo = "Cedeira"; n++; }
      else if (d === "2026-12-06" && v.km >= 18 && v.km <= 35 && a === "Casa" && de !== "Cariño") { v.desdeFijo = "Cedeira"; v.hastaFijo = "Casa"; n++; }
    }
    cfg.nombres2 = true; guardarCfg(); if (n) { save("coche_viajes.json", viajes); log(`Coche: puestos nombres a ${n} viajes`); }
  })();
  // sitios sin nombre: se pregunta a OpenStreetMap el pueblo (o el aeropuerto, etc.)
  const nomCache = {};
  async function nombreSitio(p) {
    if (p?.lat == null) return null;
    const k = p.lat.toFixed(3) + "," + p.lon.toFixed(3);
    if (k in nomCache) return nomCache[k];
    // a nivel de pueblo/ciudad (no la aldea o la calle exacta)
    // el sitio concreto (tienda, calle) y el pueblo entre paréntesis: "Avenida del Mar (Ferrol)"
    const r = await fetchT(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${p.lat}&lon=${p.lon}`, { headers: UA }, 10000);
    const j = await r.json(), ad = j.address || {};
    const pueblo = ad.city || ad.town || ad.village || ad.municipality || null;
    const sitio = (j.name && j.name !== ad.road ? j.name : null) || [ad.road, ad.house_number].filter(Boolean).join(" ") || null;
    const n = sitio && pueblo ? `${sitio} (${pueblo.replace(/^La Coruña$/, "A Coruña")})` : sitio || pueblo || null;
    nomCache[k] = n; return n;
  }
  const espera = (ms) => new Promise((r) => setTimeout(r, ms));
  async function ponerNombres(v) {
    let cambio = false;
    if (v.nomV !== 3) { delete v.nomDesde; delete v.nomHasta; v.nomV = 3; cambio = true; }
    if (!lugar({ lat: v.lat0, lon: v.lon0 }) && !v.nomDesde && v.lat0 != null) { v.nomDesde = await nombreSitio({ lat: v.lat0, lon: v.lon0 }); cambio = true; await espera(1200); }
    if (!lugar({ lat: v.lat1, lon: v.lon1 }) && !v.nomHasta && v.lat1 != null) { v.nomHasta = await nombreSitio({ lat: v.lat1, lon: v.lon1 }); cambio = true; await espera(1200); }
    // (los sitios de los viajes ya no se apuntan solos como destino: Diego les pone nombre)
    if (v.vRuta === undefined && v.lat0 != null && v.lat1 != null) {
      v.vRuta = null; cambio = true;
      try { const r = await ruta({ lat: v.lat0, lon: v.lon0 }, { lat: v.lat1, lon: v.lon1 }); if (r.km >= 3 && r.min > 0) v.vRuta = Math.round(r.km / (r.min / 60)); } catch { delete v.vRuta; }
      await espera(1200);
    }
    if (cambio) save("coche_viajes.json", viajes);
  }
  setTimeout(async () => { for (const v of viajes.slice(0, 60)) { try { await ponerNombres(v); } catch {} } }, 30000);
  // quitar los destinos "de pueblo" que se apuntaron solos con los viajes (San Sadurniño, Ortigueira…)
  setTimeout(() => { if (!cfg.sinPueblosAuto) { const antes = destinos.length; destinos = destinos.filter((d) => !(d.auto && /^(san sadurni[nñ]o|ortigueira)$/i.test(sinTildes(d.nombre)))); cfg.sinPueblosAuto = true; guardarCfg(); if (destinos.length !== antes) save("coche_destinos.json", destinos); } }, 2000);
  // "Trabajo" (GABADI, Narón): se coge el sitio donde aparcó el coche al llegar a Narón
  (function trabajoEnNaron() {
    if (cfg.trabajo1) return;
    const t = destinos.find((d) => /^trabajo$/i.test(d.nombre));
    const v = viajes.find((x) => x.lat1 != null && x.km >= 5 && /nar[oó]n/i.test(x.nomHasta || x.hasta || ""));
    if (!t || !v) return;
    Object.assign(t, { lat: v.lat1, lon: v.lon1, buscar: "GABADI, Narón", kmIda: null, kmVuelta: null, error: null });
    save("coche_destinos.json", destinos); cfg.trabajo1 = true; guardarCfg(); log("Coche: Trabajo situado en Narón");
  })();

  /* ---------- PERROS: viajes en los que se dejan los perros por el camino ----------
     P  = los dejas de camino (A → perros → B)
     PP = vas a dejarlos y vuelves hacia casa (A → perros → Casa → B)
     Se deduce comparando los km reales con las rutas posibles. */
  async function marcarPerros(v, forzar) {
    if (!cfg.perros || v.perrosFijo !== undefined || v.lat0 == null || v.lat1 == null || v.km < 5) return false;
    if (v.perrosV === 2 && !forzar) return false;
    const A = { lat: v.lat0, lon: v.lon0 }, B = { lat: v.lat1, lon: v.lon1 }, P = cfg.perros, C = casa();
    const directo = await ruta(A, B); await espera(1100);
    let tipo = null, vr = null;
    if (v.km >= directo.km + 3) { // hizo un desvío de verdad
      const aP = await ruta(A, P); await espera(1100);
      const pB = await ruta(P, B); await espera(1100);
      const fin = distKm(B, C) < 1.5, ini = distKm(A, C) < 1.5;
      // P: los deja de camino · PP: va a dejarlos y vuelve hacia casa (también ida y vuelta Casa → perros → Casa)
      const opciones = [{ t: ini && fin ? "PP" : "P", tramos: [aP, pB] }];
      if (!fin) { const pC = await ruta(P, C); await espera(1100); const cB = await ruta(C, B); await espera(1100); opciones.push({ t: "PP", tramos: [aP, pC, cB] }); }
      let mejor = null;
      for (const o of opciones) { const km = o.tramos.reduce((x, r) => x + r.km, 0), min = o.tramos.reduce((x, r) => x + r.min, 0), err = Math.abs(km - v.km) / v.km; if (!mejor || err < mejor.err) mejor = { ...o, km, min, err }; }
      const errDirecto = Math.abs(directo.km - v.km) / v.km;
      if (mejor && mejor.err <= 0.15 && mejor.err < errDirecto && mejor.km - directo.km >= 2) { tipo = mejor.t; vr = mejor.min > 0 ? Math.round(mejor.km / (mejor.min / 60)) : null; }
    }
    v.perros = tipo; v.perrosV = 2; if (tipo && vr) v.vRuta = vr; // velocidad de la ruta de verdad (con el desvío)
    return true;
  }
  async function repasarPerros(forzar) {
    let n = 0;
    for (const v of viajes.slice(0, 80)) { try { if (await marcarPerros(v, forzar)) n++; } catch {} }
    if (n) save("coche_viajes.json", viajes);
  }
  // dónde deja Diego los perros: Bardaos (San Sadurniño)
  setTimeout(async () => {
    if (!cfg.perros) {
      for (const q of ["Bardaos, San Sadurniño, A Coruña", "Bardaos, A Coruña", "Bardaso, San Sadurniño, A Coruña"]) {
        try { const p = await geocodificar(q); cfg.perros = { ...p, nombre: "Bardaos" }; guardarCfg(); log(`Coche: perros en Bardaos (${p.lat.toFixed(4)}, ${p.lon.toFixed(4)})`); break; } catch { await espera(1200); }
      }
    }
    repasarPerros(false);
  }, 60000);

  function ajusteSentido(d, m, sentido) {
    const vs = viajes.map(conLugares).filter((v) => v.pct > 0 && v.km >= 3 && (sentido === "ida" ? v.desde === "Casa" && v.hasta === d.nombre : v.desde === d.nombre && v.hasta === "Casa"));
    if (vs.length < 2) return { f: 1, n: vs.length };
    const r = vs.map((v) => v.pct / pctPara(v.km, v.temp, m, vTipo(v))).sort((a, b) => a - b);
    const k = Math.floor(r.length / 2), mediana = r.length % 2 ? r[k] : (r[k - 1] + r[k]) / 2; // con 2 viajes, la media de los dos
    return { f: mediana, n: vs.length };
  }

  /* ---------- destinos: dónde están y cuántos km por carretera ---------- */
  const UA = { "User-Agent": "MiCasa/1.0 (app domestica personal)", "Accept-Language": "es" };
  async function geocodificar(q) {
    const base = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=es,pt&accept-language=es&q=${encodeURIComponent(q)}`;
    for (const extra of ["&viewbox=-9.4,43.9,-6.6,41.8&bounded=1", ""]) { // primero Galicia; si no está, en toda España y Portugal
      const r = await fetchT(base + extra, { headers: UA }, 10000);
      const j = await r.json(); if (j[0]) return { lat: +j[0].lat, lon: +j[0].lon };
    }
    throw new Error(`No encuentro "${q}"`);
  }
  // apuntar un sitio nuevo en "mis destinos" (cuando se pregunta por él o cuando el coche va allí)
  function apuntarDestino(nombre, p, extra = {}) {
    if (!nombre || p?.lat == null) return null;
    if (distKm(p, casa()) < 3) return null;
    const cerca = destinos.find((d) => d.lat != null && distKm(p, d) < 4) || destinos.find((d) => sinTildes(d.nombre) === sinTildes(nombre));
    if (cerca) return cerca;
    const d = { id: "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), nombre: String(nombre).slice(0, 40), buscar: String(nombre).slice(0, 120), lat: p.lat, lon: p.lon, kmIda: null, kmVuelta: null, auto: true, ...extra };
    destinos.push(d); save("coche_destinos.json", destinos); log(`Coche: nuevo destino apuntado: ${d.nombre}`);
    setTimeout(() => rutas().catch(() => {}), 3000); // km por carretera desde casa
    return d;
  }
  async function ruta(a, b) {
    const r = await fetchT(`https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`, { headers: UA }, 12000);
    const j = await r.json(); if (!j.routes?.[0]) throw new Error("Sin ruta");
    return { km: +(j.routes[0].distance / 1000).toFixed(1), min: Math.round(j.routes[0].duration / 60) };
  }
  let calculando = false;
  async function rutas() {
    if (calculando) return; calculando = true;
    try {
      for (const d of destinos) {
        try {
          if (d.lat == null && d.buscar) { Object.assign(d, await geocodificar(d.buscar)); await new Promise((r) => setTimeout(r, 1100)); }
          if (d.lat != null && d.kmIda == null) {
            const i = await ruta(casa(), d), v = await ruta(d, casa());
            d.kmIda = i.km; d.minIda = i.min; d.kmVuelta = v.km; d.minVuelta = v.min; d.error = null;
          }
        } catch (e) { d.error = e.message; }
      }
      save("coche_destinos.json", destinos);
    } finally { calculando = false; }
  }

  /* ---------- API ---------- */
  app.get("/api/coche", async (req, res) => {
    const m = modelo();
    let temp = null; try { temp = await temperatura(); } catch {}
    const soc = ahora?.soc;
    const lista = destinos.map((d) => {
      if (d.kmIda == null) return { ...d, listo: false };
      const ai = ajusteSentido(d, m, "ida"), av = ajusteSentido(d, m, "vuelta");
      const vIda = d.minIda ? d.kmIda / (d.minIda / 60) : null, vVuelta = d.minVuelta ? d.kmVuelta / (d.minVuelta / 60) : null; // media por carretera (autopista = más rápido)
      const ida = pctPara(d.kmIda, temp, m, vIda) * ai.f, vuelta = pctPara(d.kmVuelta, temp, m, vVuelta) * av.f;
      const llegas = soc != null ? soc - ida : null, vuelves = soc != null ? soc - ida - vuelta : null;
      const veredicto = soc == null ? null : vuelves >= 15 ? "ok" : vuelves >= 5 ? "justo" : llegas >= 10 ? "carga_alli" : "carga_antes";
      return { ...d, listo: true, ida: Math.ceil(ida), vuelta: Math.ceil(vuelta), total: Math.ceil(ida + vuelta), llegas: llegas == null ? null : Math.floor(llegas), vuelves: vuelves == null ? null : Math.floor(vuelves), veredicto, viajesIda: ai.n, viajesVuelta: av.n };
    });
    const mes = new Date(); mes.setDate(1); mes.setHours(0, 0, 0, 0);
    const vm = viajes.filter((v) => v.ini >= mes.getTime()), cm = cargas.filter((c) => c.ini >= mes.getTime());
    const kmMes = vm.reduce((s, v) => s + v.km, 0), pctMes = vm.reduce((s, v) => s + (v.pct > 0 ? v.pct : 0), 0);
    res.json({
      conectado: !!cfg.entidades, error: ultimoError, ahora, temp,
      consumo: { kmPorPorcentaje: +(1 / m.pctKm).toFixed(2), kWh100: +(m.pctKm * cfg.bateriaKWh).toFixed(1), frioPorGrado: +(m.frio * 100).toFixed(1), autopista: Math.round(m.vel * 2.5 * 100), aprendeVel: m.aprendeVel, viajes: m.viajes, km: m.km, fiable: m.fiable, aprendeFrio: m.aprendeFrio },
      destinos: lista,
      mes: { km: Math.round(kmMes), viajes: vm.length, kWh: +(pctMes / 100 * cfg.bateriaKWh).toFixed(1), cargas: cm.length, coste: cfg.precioKWh ? +(cm.reduce((s, c) => s + c.kWh, 0) * cfg.precioKWh).toFixed(2) : null },
      viajes: viajes.slice(0, 30).map(conLugares), casaFijada: !!cfg.casa, cargas: cargas.slice(0, 15),
      ajustes: { bateriaKWh: cfg.bateriaKWh, precioKWh: cfg.precioKWh },
    });
  });

  /* ---------- GASOLINA: consumo real de los últimos 100 km (L/100 km) ----------
     El Mercedes da la media "desde el arranque" (se pone a cero en cada viaje). Al acabar cada tramo se guarda
     km y media → litros = media × km / 100; sumando los tramos más recientes hasta 100 km sale el consumo real. */
  let tramosG = load("gasolina_tramos.json", {}); // { base: [{fin, km, l100}] }
  const ultG = {};
  const numS = (e) => { const n = parseFloat(e?.state); return Number.isFinite(n) ? n : null; };
  const probadoG = new Set();
  async function rellenaHistoria(b) {
    if (tramosG[b]?.length || probadoG.has(b)) return; probadoG.add(b);
    try {
      const desde = new Date(Date.now() - 10 * 864e5).toISOString();
      const h = await ha(`/history/period/${desde}?end_time=${encodeURIComponent(new Date().toISOString())}&filter_entity_id=sensor.${b}_distance_start,sensor.${b}_liquid_consumption_start&minimal_response&no_attributes`);
      const d = (h.find((x) => x[0]?.entity_id === `sensor.${b}_distance_start`) || []).map((x) => ({ t: Date.parse(x.last_changed), v: numS(x) })).filter((x) => x.v != null);
      const c = (h.find((x) => x[0]?.entity_id === `sensor.${b}_liquid_consumption_start`) || []).map((x) => ({ t: Date.parse(x.last_changed), v: numS(x) })).filter((x) => x.v != null);
      const media = (t) => { let m = null; for (const x of c) { if (x.t <= t + 60000) m = x.v; else break; } return m; };
      const out = [];
      for (let i = 1; i < d.length; i++) if (d[i].v < d[i - 1].v - 0.05 && d[i - 1].v > 0.5) { const l = media(d[i - 1].t); if (l != null && l > 0) out.push({ fin: d[i - 1].t, km: d[i - 1].v, l100: l }); }
      tramosG[b] = out.reverse().slice(0, 300); save("gasolina_tramos.json", tramosG);
      log(`Gasolina ${b}: ${out.length} tramos recuperados del historial`);
    } catch (e) { log("Gasolina historial:", e.message); }
  }
  function apuntaG(b, km, l100) {
    const u = ultG[b];
    if (u && km != null && km < u.km - 0.05 && u.km > 0.5 && u.l100 > 0) { (tramosG[b] ||= []).unshift({ fin: u.t, km: u.km, l100: u.l100 }); tramosG[b] = tramosG[b].slice(0, 300); save("gasolina_tramos.json", tramosG); }
    if (km != null) ultG[b] = { km, l100: l100 ?? u?.l100, t: Date.now() };
  }
  function ultimos100(b, actual) {
    const lista = [...(actual && actual.km > 0.5 && actual.l100 > 0 ? [actual] : []), ...(tramosG[b] || [])];
    let km = 0, l = 0; for (const t of lista) { km += t.km; l += (t.l100 * t.km) / 100; if (km >= 100) break; }
    return km >= 5 ? { valor: +((l / km) * 100).toFixed(1), km: Math.round(km) } : null;
  }
  // se mira cada 2 min aunque nadie tenga el panel abierto, para no perder tramos
  setInterval(async () => { try { const todos = await ha("/states");
    for (const e of todos.filter((x) => /^sensor\..+_liquid_consumption_start$/.test(x.entity_id))) { const b = e.entity_id.slice(7, -25);
      rellenaHistoria(b); apuntaG(b, numS(todos.find((x) => x.entity_id === `sensor.${b}_distance_start`)), numS(e)); } } catch {} }, 120000);
  // todos los coches de la cuenta (eCitan eléctrico y GLC de gasolina), para el panel
  app.get("/api/coches", async (req, res) => {
    try {
      const todos = await ha("/states"), por = (id) => todos.find((e) => e.entity_id === id);
      const bases = todos.filter((e) => /^sensor\..+_odometer$/.test(e.entity_id)).map((e) => e.entity_id.slice(7, -9));
      const v = (id) => { const e = por(id); const n = parseFloat(e?.state); return Number.isFinite(n) ? n : null; };
      res.json(bases.map((b) => {
        const soc = v(`sensor.${b}_state_of_charge`), elec = soc != null;
        let l100 = null;
        if (!elec && por(`sensor.${b}_liquid_consumption_start`)) { rellenaHistoria(b); const km = v(`sensor.${b}_distance_start`), lc = v(`sensor.${b}_liquid_consumption_start`); apuntaG(b, km, lc); l100 = ultimos100(b, { km, l100: lc }); }
        return { id: b, l100, mediaTotal: elec ? null : v(`sensor.${b}_liquid_consumption_reset`), matricula: b.toUpperCase(), electrico: elec, soc, autonomia: elec ? v(`sensor.${b}_range_electric`) : v(`sensor.${b}_range_liquid`),
          deposito: v(`sensor.${b}_fuel_level`), km: v(`sensor.${b}_odometer`), cargando: por(`binary_sensor.${b}_charging_active`)?.state === "on",
          cerrado: por(`lock.${b}_lock`) ? por(`lock.${b}_lock`).state === "locked" : null };
      }).sort((a, b) => (b.electrico ? 1 : 0) - (a.electrico ? 1 : 0)));
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  /* ---------- PREGUNTAR: "¿me llega para ir a Lugo?" ---------- */
  const sinTildes = (x) => x.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  function entender(texto) {
    let t = " " + String(texto || "").replace(/[¿?¡!.,;:"]/g, " ").replace(/\s+/g, " ").trim() + " ";
    const st = sinTildes(t);
    const soloIda = /solo (la )?ida|sin volver|solo ir|y me quedo|y quedarme|no vuelvo/.test(st);
    // ¿es uno de mis destinos guardados?
    let conocido = null;
    for (const d of destinos) { const n = sinTildes(d.nombre); if (n.length >= 3 && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(st)) { if (!conocido || n.length > sinTildes(conocido.nombre).length) conocido = d; } }
    // si no, lo que va detrás del último "a / al / hasta / para"
    let sitio = null;
    const m = [...t.matchAll(/\s(?:a|al|hasta|para)\s+(?=\S)/gi)];
    for (let i = m.length - 1; i >= 0; i--) {
      let r = t.slice(m[i].index + m[i][0].length);
      r = r.replace(/\s(y|e)\s+(volver|vuelta|regresar|venir)\b.*$/i, " ").replace(/\s(ida y vuelta|ida|solo ida|sin volver|y me quedo.*|y quedarme.*|hoy|mañana|esta tarde|esta noche|ahora|con (el|la) (coche|furgo|furgoneta|citan|ecitan).*)\s*$/i, " ").trim();
      if (r && !/^(ir|volver|llegar|la|el|los|las|mi|me|que|casa)$/i.test(r) && !/^(ir|llegar|volver)\b/i.test(r)) { sitio = r; break; }
      if (/^(ir|llegar|volver)\s/i.test(r)) { /* "para ir a X": el siguiente "a" ya lo coge */ }
    }
    if (!sitio) { // "¿me da para Lugo?" o solo "Lugo"
      const limpio = t.replace(/\b(me|te|da|llega|llegaria|llegara|alcanza|chega|para|ir|voy|a|al|hasta|con|la|el|bateria|coche|furgo|furgoneta|y|volver|vuelta|ida|puedo|podria|tengo|suficiente|hay|hoy|mañana)\b/gi, " ").replace(/\s+/g, " ").trim();
      if (limpio.length >= 3) sitio = limpio;
    }
    return { conocido, sitio, soloIda };
  }
  app.post("/api/coche/pregunta", async (req, res) => {
    const texto = String(req.body?.texto || "").slice(0, 200);
    let { conocido, sitio, soloIda } = req.body?.destinoId ? {} : entender(texto);
    if (req.body?.destinoId) { conocido = destinos.find((d) => d.id === req.body.destinoId) || null; sitio = conocido?.nombre; soloIda = !req.body.idaVuelta; }
    // "¿me llega a casa?": desde donde está el coche hasta casa (solo ida)
    const aCasa = req.body?.destinoId === "casa" || (!req.body?.destinoId && !conocido && /\bcasa\b/.test(sinTildes(texto)));
    if (aCasa) { conocido = null; sitio = "casa"; soloIda = true; }
    if (!conocido && !sitio) return res.json({ ok: false, texto: "No he entendido a dónde quieres ir. Prueba así: «¿Me llega para ir a Lugo?»" });
    const soc = ahora?.soc;
    if (soc == null) return res.json({ ok: false, texto: "Ahora mismo no me llega el dato de la batería del coche. Prueba dentro de un par de minutos." });
    try {
      let dest, nombre;
      if (aCasa) { dest = casa(); nombre = "casa"; }
      else if (conocido && conocido.lat != null) { dest = conocido; nombre = conocido.nombre; }
      else { dest = await geocodificar(sitio); nombre = sitio.replace(/(^|\s)\S/g, (c) => c.toUpperCase()); }
      const desde = ahora?.lat != null ? { lat: ahora.lat, lon: ahora.lon } : casa();
      const enCasa = distKm(desde, casa()) < 1.5;
      if (aCasa && enCasa) return res.json({ ok: true, destino: "casa", veredicto: "ok", texto: `El coche ya está en casa, con un ${Math.round(soc)} %.`, corto: `Ya está en casa (${Math.round(soc)} %)`, detalle: "", aviso: "", soc: Math.round(soc) });
      const m = modelo(); let temp = null; try { temp = await temperatura(); } catch {}
      const i = await ruta(desde, dest);
      const v = soloIda ? null : await ruta(dest, casa());
      const vel = (r) => (r.min ? r.km / (r.min / 60) : null);
      const fI = conocido && enCasa ? ajusteSentido(conocido, m, "ida").f : 1, fV = conocido ? ajusteSentido(conocido, m, "vuelta").f : 1;
      const ida = pctPara(i.km, temp, m, vel(i)) * fI, vuelta = v ? pctPara(v.km, temp, m, vel(v)) * fV : 0;
      const llegas = Math.floor(soc - ida), vuelves = v ? Math.floor(soc - ida - vuelta) : null;
      const h = (min) => (min >= 60 ? `${Math.floor(min / 60)} h ${min % 60 ? (min % 60) + " min" : ""}`.trim() : `${min} min`);
      let veredicto, frase;
      if (soloIda) {
        veredicto = llegas >= 15 ? "ok" : llegas >= 5 ? "justo" : "carga_antes";
        frase = veredicto === "ok" ? `Sí, te llega. Llegas a ${nombre} con un ${llegas} %.` : veredicto === "justo" ? `Llegas muy justo a ${nombre}, con un ${Math.max(0, llegas)} %. Yo cargaría algo antes.` : `No te llega: necesitas un ${Math.ceil(ida)} % y tienes un ${Math.round(soc)} %. Carga antes de salir.`;
      } else {
        veredicto = vuelves >= 15 ? "ok" : vuelves >= 5 ? "justo" : llegas >= 10 ? "carga_alli" : "carga_antes";
        frase = { ok: `Sí, vas y vuelves sin problema. Llegas a ${nombre} con un ${llegas} % y vuelves a casa con un ${vuelves} %.`,
          justo: `Te llega, pero justo: vuelves a casa con un ${Math.max(0, vuelves)} %. Si puedes, carga un poco allí o antes de salir.`,
          carga_alli: `Para ir sí: llegas a ${nombre} con un ${llegas} %. Pero para volver no te llega, tendrás que cargar allí.`,
          carga_antes: `No te llega ni para ir y volver ni con margen para llegar: necesitas un ${Math.ceil(ida + vuelta)} % y tienes un ${Math.round(soc)} %. Carga antes de salir.` }[veredicto];
      }
      if (!conocido && !aCasa) apuntarDestino(nombre, dest);
      const lejos = i.km > 3 && !enCasa ? " (salgo de donde está aparcado el coche ahora)" : "";
      const detalle = `${i.km} km${v ? ` ida y ${v.km} km vuelta` : ""} · ${h(i.min)} de ida${lejos} · ${temp != null ? Math.round(temp) + "° fuera" : ""}`.replace(/ · $/, "");
      const aviso = !m.fiable ? "Es una estimación: aún tengo pocos viajes tuyos y se irá afinando." : !conocido ? `No tengo viajes tuyos a ${nombre}: lo calculo con tus viajes parecidos (${vel(i) > 70 ? "autopista" : "carretera"}).` : "";
      const corto = soloIda
        ? { ok: `Llegas con un ${llegas} %`, justo: `Llegas justo, con un ${Math.max(0, llegas)} %`, carga_antes: `No llegas: te falta un ${Math.max(1, Math.ceil(ida - soc))} %` }[veredicto]
        : { ok: `Vas y vuelves: llegas a casa con un ${vuelves} %`, justo: `Justo: vuelves a casa con un ${Math.max(0, vuelves)} %`, carga_alli: `Llegas con un ${llegas} %, pero para volver carga allí`, carga_antes: `No te llega: carga antes` }[veredicto];
      res.json({ ok: true, destino: nombre, veredicto, texto: frase, corto, enCamino: !enCasa, detalle, aviso, soc: Math.round(soc), ida: Math.ceil(ida), vuelta: v ? Math.ceil(vuelta) : null, llegas, vuelves, kmIda: i.km, kmVuelta: v?.km ?? null, minIda: i.min, conocido: !!conocido });
    } catch (e) {
      res.json({ ok: false, texto: /No encuentro/.test(e.message) ? `No encuentro «${sitio}». Prueba con el nombre del pueblo o la ciudad.` : "No he podido calcular la ruta ahora mismo. Prueba otra vez en un momento." });
    }
  });
  app.get("/api/coche/perros", (req, res) => res.json({ sitio: cfg.perros || null }));
  app.post("/api/coche/perros", async (req, res) => {
    try {
      const b = req.body || {};
      let p = null;
      if (Number.isFinite(+b.lat) && Number.isFinite(+b.lon)) p = { lat: +b.lat, lon: +b.lon };
      else if (b.buscar) p = await geocodificar(String(b.buscar).slice(0, 120));
      if (!p) return res.status(400).json({ error: "Falta el sitio" });
      cfg.perros = { ...p, nombre: String(b.nombre || b.buscar || "Perros").slice(0, 40) }; guardarCfg();
      for (const v of viajes) delete v.perrosV;
      repasarPerros(true).catch(() => {});
      res.json({ ok: true, sitio: cfg.perros });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post("/api/coche/viaje/:id/perros", (req, res) => {
    const v = viajes.find((x) => x.id === req.params.id); if (!v) return res.status(404).json({ error: "No existe ese viaje" });
    const val = req.body?.valor; v.perrosFijo = val === "P" || val === "PP" ? val : null; v.perros = v.perrosFijo;
    save("coche_viajes.json", viajes); res.json({ ok: true, perros: v.perros });
  });
  app.post("/api/coche/destinos", async (req, res) => {
    const nombre = String(req.body?.nombre || "").trim().slice(0, 40), buscar = String(req.body?.buscar || req.body?.nombre || "").trim().slice(0, 120);
    if (!nombre) return res.status(400).json({ error: "Falta el nombre" });
    let d = req.body?.id ? destinos.find((x) => x.id === req.body.id) : null;
    if (!d) { d = { id: "d" + Date.now().toString(36), nombre }; destinos.push(d); }
    const la = Number(req.body?.lat), lo = Number(req.body?.lon), conPunto = Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
    Object.assign(d, { nombre, buscar, lat: conPunto ? la : null, lon: conPunto ? lo : null, kmIda: null, kmVuelta: null, error: null });
    if (conPunto) { d.auto = false; for (const v of viajes) if (v.lat1 != null && distKm({ lat: v.lat1, lon: v.lon1 }, d) < 0.6) delete v.hastaFijo; }
    save("coche_destinos.json", destinos);
    await rutas();
    res.json(d.error ? { ok: false, error: d.error } : { ok: true });
  });
  app.delete("/api/coche/destinos/:id", (req, res) => { destinos = destinos.filter((d) => d.id !== req.params.id); save("coche_destinos.json", destinos); res.json({ ok: true }); });
  app.post("/api/coche/ajustes", (req, res) => {
    const b = num(req.body?.bateriaKWh), p = num(req.body?.precioKWh);
    if (b && b > 10 && b < 150) cfg.bateriaKWh = b;
    if (req.body && "precioKWh" in req.body) cfg.precioKWh = p && p > 0 && p < 2 ? p : null;
    guardarCfg(); res.json({ ok: true });
  });
  app.post("/api/coche/casa", async (req, res) => {
    if (ahora?.lat == null) return res.status(400).json({ error: "El coche no está dando su ubicación ahora" });
    cfg.casa = { lat: ahora.lat, lon: ahora.lon, fijada: true }; guardarCfg();
    for (const d of destinos) { d.kmIda = d.kmVuelta = null; } save("coche_destinos.json", destinos);
    await rutas().catch(() => {});
    res.json({ ok: true });
  });
  app.post("/api/coche/buscar", async (req, res) => { cfg.entidades = null; guardarCfg(); try { await leer(); ultimoError = null; res.json({ ok: !!cfg.entidades }); } catch (e) { res.json({ ok: false, error: e.message }); } });

  /* ---------- en marcha: leer cada 2 minutos (pocas consultas, para no molestar a Mercedes) ---------- */
  const ciclo = async () => { try { await leer(); ultimoError = null; } catch (e) { if (ultimoError !== e.message) log("Coche:", e.message); ultimoError = e.message; } };
  setTimeout(ciclo, 20000); setInterval(ciclo, MIN); // lee de Home Assistant (en casa), no molesta a Mercedes
  setTimeout(() => rutas().catch((e) => log("Coche rutas:", e.message)), 30000);
  setInterval(() => { if (destinos.some((d) => d.kmIda == null && (d.lat != null || d.buscar))) rutas().catch(() => {}); }, 30 * MIN);
  return { estado: () => ahora, _procesar: procesar, _modelo: modelo, _viajes: () => viajes, _cargas: () => cargas };
}
