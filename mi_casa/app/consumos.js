// ================================================================
// CONSUMOS — pellets de la estufa (horas encendida y sacos que echáis)
// y lo que gastan los coches (eCitan eléctrica y GLC de gasolina).
// ================================================================

import { precioEn } from "./luz.js";

const ENCENDIDA = new Set(["START", "LOAD PELLET", "FLAME LIGHT", "WORK", "CLEANING FIRE-POT"]);
const FMT = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" });
const hoyTxt = (t = Date.now()) => { const p = Object.fromEntries(FMT.formatToParts(new Date(t)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}`; }; // AAAA-MM-DD (el servidor no tiene todos los idiomas)
const arreglaFecha = (k) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(k); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : k; };
const mesTxt = (t = Date.now()) => hoyTxt(t).slice(0, 7);

export function arrancarConsumos({ app, ha, haToken, load, save, log, dispositivos, estados }) {
  const C = load("consumos.json", { kgSaco: 15, precioSaco: 6, precioGasolina: null, precioKWh: null, minAcum: 0, porNivel: {}, dias: {}, sacos: [], odoMes: {} });
  const guardar = () => save("consumos.json", C);
  { // fechas guardadas en formato americano (12/14/2026) → AAAA-MM-DD; los "meses" mal guardados se vuelven a calcular
    let c = false; const dias = {};
    for (const [k, v] of Object.entries(C.dias || {})) { const n = arreglaFecha(k); if (n !== k) c = true; dias[n] = (dias[n] || 0) + v; }
    C.dias = dias;
    for (const b of Object.keys(C.odoMes || {})) for (const m of Object.keys(C.odoMes[b])) if (!/^\d{4}-\d{2}$/.test(m)) { delete C.odoMes[b][m]; c = true; }
    for (const k of Object.keys(C.odoProv || {})) if (!/\|\d{4}-\d{2}$/.test(k)) { delete C.odoProv[k]; c = true; }
    if (c) { guardar(); log("Consumos: fechas corregidas"); }
  }
  if (!C.odoProv) { C.odoProv = {}; for (const b of Object.keys(C.odoMes || {})) for (const m of Object.keys(C.odoMes[b])) C.odoProv[`${b}|${m}`] = 1; }
  const estufa = () => dispositivos().find((d) => d.marca === "ha" && d.tipo === "estufa");

  /* ---------- tiempo que la estufa está encendida: sacado del historial de Home Assistant ----------
     (antes se sumaba minuto a minuto lo que veía Mi Casa y se perdían ratos; el historial no se pierde) */
  async function minutosEntre(desde, hasta = Date.now()) {
    const d = estufa(); if (!d || !haToken) return 0;
    const h = await ha(`/history/period/${encodeURIComponent(new Date(desde).toISOString())}?end_time=${encodeURIComponent(new Date(hasta).toISOString())}&filter_entity_id=sensor.${d.haBase}_status&minimal_response&no_attributes`);
    const lista = h?.[0] || [];
    let min = 0;
    for (let i = 0; i < lista.length; i++) {
      const a = Math.max(Date.parse(lista[i].last_changed), desde), b = Math.min(i + 1 < lista.length ? Date.parse(lista[i + 1].last_changed) : hasta, hasta);
      if (ENCENDIDA.has(lista[i].state) && b > a) min += (b - a) / 60000;
    }
    return min;
  }
  const minutosDesde = async (ts) => Math.round(await minutosEntre(ts));
  // una vez: rehacer las horas entre cargas recientes con el historial (lo que el contador viejo se saltó)
  setTimeout(async () => {
    if (C.horasHA) return;
    try {
      const s = [...C.sacos].sort((a, b) => a.ts - b.ts), lim = Date.now() - 9 * 86400000;
      for (let i = 1; i < s.length; i++) if (s[i - 1].ts > lim) s[i].min = Math.round(s[i - 1].min + await minutosEntre(s[i - 1].ts, s[i].ts));
      const ult = s.at(-1);
      if (ult && ult.ts > lim) C.minAcum = Math.round(ult.min + await minutosEntre(ult.ts));
      C.sync = Date.now(); C.horasHA = 1; guardar(); log("Consumos: horas de la estufa rehechas con el historial");
    } catch (e) { log("Consumos historial:", e.message); }
  }, 15000);
  // cada 5 minutos: sumar lo encendido desde la última vez, según el historial
  setInterval(async () => {
    const d = estufa(); if (!d) return;
    if (!C.sync) { C.sync = Date.now(); return; }
    const ahora = Date.now();
    try {
      const m = await minutosEntre(C.sync, ahora); C.sync = ahora; C.resto = (C.resto || 0) + m;
      const ent = Math.floor(C.resto); if (!ent) return guardar();
      C.resto -= ent; C.minAcum += ent;
      const dia = hoyTxt(); C.dias[dia] = (C.dias[dia] || 0) + ent;
      const s = estados.get(d.id); if (s?.nivel) C.porNivel[s.nivel] = (C.porNivel[s.nivel] || 0) + ent;
      guardar();
    } catch (e) { /* sin Home Assistant ahora: se suma en la siguiente vuelta */ }
  }, 5 * 60000);

  /* ---------- bombas de la piscina: lo que gastan, minuto a minuto con el precio de cada hora ---------- */
  C.bombas = C.bombas || { dias: {} };
  for (const k of Object.keys(C.bombas.dias)) { const n = arreglaFecha(k); if (n !== k) { C.bombas.dias[n] = C.bombas.dias[k]; delete C.bombas.dias[k]; } }
  const bombas = () => dispositivos().filter((d) => d.tipo === "depuradora");
  setInterval(() => {
    const dia = hoyTxt(); let algo = false;
    for (const d of bombas()) {
      const s = estados.get(d.id); if (!s?.online || typeof s.potencia !== "number") continue;
      const kwh = Math.max(0, s.potencia) / 1000 / 60;
      const x = C.bombas.dias[dia] = C.bombas.dias[dia] || { kwh: 0, eur: 0, min: 0 };
      x.kwh += kwh; x.eur += kwh * precioEn(new Date()); if (s.potencia > 20) x.min += 1; algo = true;
    }
    if (algo && new Date().getMinutes() % 5 === 0) guardar();
  }, 60000);
  function infoBombas() {
    const L = bombas(); if (!L.length) return null;
    const hoy = hoyTxt(), mes = mesTxt(), r = (x) => ({ kwh: +x.kwh.toFixed(2), eur: +x.eur.toFixed(2), horas: +(x.min / 60).toFixed(1) });
    const suma = (f) => Object.entries(C.bombas.dias).filter(([k]) => f(k)).reduce((t, [, x]) => ({ kwh: t.kwh + x.kwh, eur: t.eur + x.eur, min: t.min + x.min }), { kwh: 0, eur: 0, min: 0 });
    const hace7 = hoyTxt(Date.now() - 6 * 864e5);
    const ahora = L.reduce((t, d) => t + (estados.get(d.id)?.potencia || 0), 0);
    const midiendo = L.some((d) => typeof estados.get(d.id)?.potencia === "number");
    const dias = Object.keys(C.bombas.dias).sort();
    return { nombre: L.map((d) => d.nombre).join(" + "), midiendo, ahoraW: Math.round(ahora), hoy: r(suma((k) => k === hoy)), semana: r(suma((k) => k >= hace7)), mes: r(suma((k) => k.startsWith(mes))), desde: dias[0] || hoy };
  }

  /* ---------- cálculo ---------- */
  function pellets() {
    const s = [...C.sacos].sort((a, b) => a.ts - b.ts);
    let porHora = null; // sacos por hora
    if (s.length >= 2) {
      // lo que echáis en cada carga es lo que se gastó desde la anterior (si rellenáis más o menos hasta el mismo nivel)
      const sacos = s.slice(1).reduce((t, x) => t + x.fraccion, 0), horas = (s.at(-1).min - s[0].min) / 60;
      if (horas >= 1) porHora = sacos / horas;
    }
    const ult = s.at(-1), horasDesde = ult ? (C.minAcum - ult.min) / 60 : null;
    const dia = hoyTxt(), semana = Object.entries(C.dias).filter(([f]) => Date.parse(f) >= Date.now() - 7 * 86400000).reduce((t, [, m]) => t + m, 0);
    const mes = mesTxt(), sacosMes = s.filter((x) => mesTxt(x.ts) === mes).reduce((t, x) => t + x.fraccion, 0);
    const niveles = Object.entries(C.porNivel), totN = niveles.reduce((t, [, m]) => t + m, 0);
    return {
      horasHoy: +((C.dias[dia] || 0) / 60).toFixed(1), horasSemana: +(semana / 60).toFixed(1), horasTotal: +(C.minAcum / 60).toFixed(1),
      cargas: s.length,
      sacos: s.slice(-12).reverse().map((x) => ({ id: x.id, ts: x.ts, fraccion: x.fraccion })),
      sacosMes: +sacosMes.toFixed(2), gastoMes: +(sacosMes * C.precioSaco).toFixed(2),
      porHora: porHora && { sacos: +porHora.toFixed(3), kg: +(porHora * C.kgSaco).toFixed(2), euros: +(porHora * C.precioSaco).toFixed(2) },
      horasPorSaco: porHora ? +(1 / porHora).toFixed(1) : null,
      desdeUltima: ult ? { horas: +horasDesde.toFixed(1), sacos: porHora ? +(horasDesde * porHora).toFixed(2) : null } : null,
      nivelMedio: totN ? +(niveles.reduce((t, [n, m]) => t + n * m, 0) / totN).toFixed(1) : null,
      kgSaco: C.kgSaco, precioSaco: C.precioSaco,
    };
  }

  async function coches() {
    if (!haToken) return [];
    const todos = await ha("/states"), por = (id) => todos.find((e) => e.entity_id === id);
    const v = (id) => { const n = parseFloat(por(id)?.state); return Number.isFinite(n) ? n : null; };
    const precioKWh = C.precioKWh ?? load("coche.json", {}).precioKWh ?? null;
    const bases = todos.filter((e) => /^sensor\..+_odometer$/.test(e.entity_id)).map((e) => e.entity_id.slice(7, -9));
    const mes = mesTxt(); let cambia = false;
    for (const b of bases) { // kilómetros al empezar el mes: del historial de Home Assistant (si lo tiene)
      C.odoMes[b] = C.odoMes[b] || {}; C.odoProv = C.odoProv || {};
      if (C.odoMes[b][mes] == null || C.odoProv[`${b}|${mes}`]) {
        try {
          const ini = new Date(`${mes}-01T00:00:00`).toISOString();
          const h = await ha(`/history/period/${encodeURIComponent(ini)}?end_time=${encodeURIComponent(new Date().toISOString())}&filter_entity_id=sensor.${b}_odometer&minimal_response&no_attributes`);
          const pri = (h?.[0] || []).map((x) => parseFloat(x.state)).find((n) => Number.isFinite(n));
          if (pri != null) { C.odoMes[b][mes] = pri; delete C.odoProv[`${b}|${mes}`]; cambia = true; }
          else log(`Consumos: sin historial de km para ${b}`);
        } catch (e) { log("Consumos km del mes:", e.message); }
      }
    }
    const out = bases.map((b) => {
      const odo = v(`sensor.${b}_odometer`), elec = v(`sensor.${b}_state_of_charge`) != null;
      if (odo != null && C.odoMes[b][mes] == null) { C.odoMes[b][mes] = odo; C.odoProv[`${b}|${mes}`] = 1; cambia = true; }
      const kmMes = odo != null ? Math.round(odo - C.odoMes[b][mes]) : null;
      const consumo = elec ? v(`sensor.${b}_electric_consumption_reset`) : v(`sensor.${b}_liquid_consumption_reset`); // media del coche
      const precio = elec ? precioKWh : C.precioGasolina;
      const eur100 = consumo != null && precio ? +(consumo * precio).toFixed(2) : null;
      return { id: b, matricula: b.toUpperCase(), electrico: elec, consumo, unidad: elec ? "kWh/100 km" : "L/100 km",
        eur100, eurKm: eur100 != null ? +(eur100 / 100).toFixed(3) : null, kmMes, costeMes: eur100 != null && kmMes != null ? +(kmMes * eur100 / 100).toFixed(2) : null,
        nivel: elec ? v(`sensor.${b}_state_of_charge`) : v(`sensor.${b}_fuel_level`), autonomia: elec ? v(`sensor.${b}_range_electric`) : v(`sensor.${b}_range_liquid`),
        km: odo, falta: precio ? null : elec ? "precio del kWh" : "precio de la gasolina" };
    }).sort((a, b) => (b.electrico ? 1 : 0) - (a.electrico ? 1 : 0));
    if (cambia) guardar();
    return out;
  }

  /* ---------- API ---------- */
  // contador desde la última carga: segundos encendida (del historial) y si está encendida ahora
  let contC = { t: 0, v: null };
  async function contador() {
    const ult = [...C.sacos].sort((a, b) => a.ts - b.ts).at(-1), d = estufa(); if (!ult || !d) return null;
    if (Date.now() - contC.t < 30000 && contC.id === ult.id) return contC.v;
    let seg = null; try { seg = Math.round((await minutosEntre(ult.ts)) * 60); } catch {}
    if (seg == null) seg = Math.round(Math.max(0, C.minAcum - ult.min) * 60);
    const ph = pellets().porHora; // € por hora: lo que salió de las cargas apuntadas (se va afinando); si aún no hay, 0,8 kg/h
    const eurH = ph ? ph.sacos * C.precioSaco : 0.8 * C.precioSaco / (C.kgSaco || 15);
    const s = estados.get(d.id), v = { seg, on: !!(s?.online && ENCENDIDA.has(s.fase)), desde: ult.ts, eurH };
    contC = { t: Date.now(), id: ult.id, v }; return v;
  }
  app.get("/api/consumos", async (req, res) => {
    let cs = []; try { cs = await coches(); } catch (e) { log("Consumos coches:", e.message); }
    let ct = null; try { ct = await contador(); } catch {}
    res.json({ estufa: estufa() ? { ...pellets(), contador: ct } : null, bombas: infoBombas(), coches: cs, precios: { saco: C.precioSaco, kgSaco: C.kgSaco, gasolina: C.precioGasolina, kWh: C.precioKWh ?? load("coche.json", {}).precioKWh ?? null } });
  });
  app.post("/api/consumos/saco", async (req, res) => {
    const f = req.body?.kg != null ? Number(req.body.kg) / (C.kgSaco || 15) : Number(req.body?.fraccion); if (!(f > 0 && f <= 5)) return res.status(400).json({ error: "Cantidad no válida" });
    const ts = Number(req.body?.ts) && Number(req.body.ts) < Date.now() ? Number(req.body.ts) : Date.now();
    let min = C.minAcum;
    // primera carga con hora pasada: contar las horas de estufa desde entonces con el historial
    if (!C.sacos.length && ts < Date.now() - 5 * 60000) { try { const m = await minutosDesde(ts); C.minAcum = Math.max(C.minAcum, m); min = C.minAcum - m; const dia = hoyTxt(); C.dias[dia] = Math.max(C.dias[dia] || 0, hoyTxt(ts) === dia ? m : 0); } catch (e) { log("Consumos historial:", e.message); } }
    else if (ts < Date.now() - 5 * 60000) { try { min = C.minAcum - (await minutosDesde(ts)); } catch {} }
    C.sacos.push({ id: Date.now().toString(36), ts, fraccion: +f.toFixed(3), min });
    guardar(); res.json({ ok: true });
  });
  app.delete("/api/consumos/saco/:id", (req, res) => { C.sacos = C.sacos.filter((x) => x.id !== req.params.id); guardar(); res.json({ ok: true }); });
  app.post("/api/consumos/ajustes", (req, res) => {
    const n = (x) => { const v = parseFloat(String(x ?? "").replace(",", ".")); return Number.isFinite(v) && v > 0 ? v : null; };
    const b = req.body || {};
    if ("precioSaco" in b && n(b.precioSaco)) C.precioSaco = n(b.precioSaco);
    if ("kgSaco" in b && n(b.kgSaco)) C.kgSaco = n(b.kgSaco);
    if ("precioGasolina" in b) C.precioGasolina = n(b.precioGasolina);
    if ("precioKWh" in b) C.precioKWh = n(b.precioKWh);
    guardar(); res.json({ ok: true });
  });
}
