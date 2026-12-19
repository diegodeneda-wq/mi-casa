// ================================================================
// SURF — Diego apunta en la playa cómo están las olas (buenas / regulares / malas).
// Con cada apunte se guarda cómo estaba el mar en ese momento (olas, mar de fondo,
// periodo, dirección, viento y marea, del modelo de Open-Meteo). Después se miran las
// previsiones de los próximos días y, si se parecen a días que le gustaron, se avisa:
// "hoy buen día para surfear en Pantín de 10 a 13 h".
// ================================================================

// coordenadas aproximadas (el modelo del mar coge el punto de mar más cercano, unos km)
const PLAYAS_BASE = [
  { id: "doninos", nombre: "Doniños", lat: 43.495, lon: -8.318 },
  { id: "sanxurxo", nombre: "San Xurxo", lat: 43.529, lon: -8.301 },
  { id: "esmelle", nombre: "Esmelle", lat: 43.537, lon: -8.288 },
  { id: "ponzos", nombre: "Ponzos", lat: 43.556, lon: -8.255 },
  { id: "frouxeira", nombre: "A Frouxeira", lat: 43.61, lon: -8.155 },
  { id: "vilar", nombre: "O Vilar (Ferrol)", lat: 43.542, lon: -8.301 },
  { id: "pantin", nombre: "Pantín", lat: 43.64, lon: -8.108 },
  { id: "vilarrube", nombre: "Vilarrube", lat: 43.645, lon: -8.08 },
  { id: "fornos", nombre: "Fornos (Cariño)", lat: 43.745, lon: -7.862 },
];
const VALOR = { buenas: 1, regulares: 0, malas: -1 };
const MAR = "wave_height,wave_period,wave_direction,swell_wave_height,swell_wave_period,swell_wave_direction,sea_level_height_msl";
const AIRE = "wind_speed_10m,wind_direction_10m,wind_gusts_10m";
const ang = (a, b) => { if (a == null || b == null) return 0; const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

export function arrancarSurf({ app, load, save, log }) {
  const D = load("surf.json", { playas: [], registros: [] });
  const playas = () => [...PLAYAS_BASE, ...(D.playas || [])];
  const guardar = () => save("surf.json", D);
  const cache = {};

  // previsión por horas (mar + viento) de una playa, 3 días; con caché de 2 h
  async function prevision(p) {
    const c = cache[p.id]; if (c && Date.now() - c.t < 2 * 3600000) return c.d;
    const q = `latitude=${p.lat}&longitude=${p.lon}&timezone=Europe%2FMadrid&forecast_days=3&past_days=1`;
    const [m, a] = await Promise.all([
      fetch(`https://marine-api.open-meteo.com/v1/marine?${q}&hourly=${MAR}`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json()),
      fetch(`https://api.open-meteo.com/v1/forecast?${q}&hourly=${AIRE}`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json()),
    ]);
    if (!m.hourly) throw new Error(m.reason || "sin datos del mar");
    const H = m.hourly, W = a.hourly || {}, nivel = H.sea_level_height_msl || [];
    const horas = H.time.map((t, i) => {
      // marea: 0 = bajamar, 1 = pleamar, según dónde está entre el mínimo y el máximo de ±7 h; y si sube o baja
      const v = nivel.slice(Math.max(0, i - 7), i + 8).filter((x) => x != null), lo = Math.min(...v), hi = Math.max(...v);
      const marea = nivel[i] != null && hi > lo ? (nivel[i] - lo) / (hi - lo) : null;
      const sube = nivel[i + 1] != null && nivel[i] != null ? nivel[i + 1] > nivel[i] : null;
      return { hora: t, ola: H.wave_height?.[i], periodo: H.wave_period?.[i], dirOla: H.wave_direction?.[i], fondo: H.swell_wave_height?.[i], perFondo: H.swell_wave_period?.[i], dirFondo: H.swell_wave_direction?.[i], marea, sube, viento: W.wind_speed_10m?.[i], dirViento: W.wind_direction_10m?.[i], rachas: W.wind_gusts_10m?.[i] };
    });
    const d = { horas }; cache[p.id] = { t: Date.now(), d }; return d;
  }
  const horaMadrid = () => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}T${p.hour}`; };

  // cuánto se parecen dos momentos del mar (0 = igual; más de ~2,5 = distinto)
  function distancia(a, b) {
    let d = 0;
    d += Math.abs((a.fondo ?? a.ola ?? 0) - (b.fondo ?? b.ola ?? 0)) / 0.4;
    d += Math.abs((a.perFondo ?? a.periodo ?? 0) - (b.perFondo ?? b.periodo ?? 0)) / 2.5;
    d += ang(a.dirFondo ?? a.dirOla, b.dirFondo ?? b.dirOla) / 35;
    d += Math.abs((a.viento ?? 0) - (b.viento ?? 0)) / 12;
    if ((a.viento ?? 0) > 10 || (b.viento ?? 0) > 10) d += ang(a.dirViento, b.dirViento) / 70;
    if (a.marea != null && b.marea != null) d += Math.abs(a.marea - b.marea) / 0.45;
    return d;
  }

  // consejo: horas de luz (8–19 h) de hoy y 2 días más que se parecen a días buenos de esa playa
  let consejoC = { t: 0, v: [] };
  async function consejos() {
    if (Date.now() - consejoC.t < 30 * 60000) return consejoC.v;
    const regs = D.registros.filter((r) => r.mar);
    const ids = [...new Set(regs.filter((r) => r.valor === "buenas").map((r) => r.playa))];
    const ya = horaMadrid(), out = [];
    for (const id of ids) {
      const p = playas().find((x) => x.id === id); if (!p) continue;
      const buenos = regs.filter((r) => r.playa === id && r.valor === "buenas"), malos = regs.filter((r) => r.playa === id && r.valor === "malas");
      let prev; try { prev = await prevision(p); } catch (e) { log("Surf previsión:", e.message); continue; }
      const marca = prev.horas.filter((h) => h.hora.slice(0, 13) >= ya).filter((h) => { const hr = +h.hora.slice(11, 13); return hr >= 8 && hr <= 19; }).map((h) => {
        const db = Math.min(...buenos.map((r) => distancia(h, r.mar))), dm = malos.length ? Math.min(...malos.map((r) => distancia(h, r.mar))) : 99;
        const ref = buenos.reduce((m, r) => (distancia(h, r.mar) < distancia(h, m.mar) ? r : m), buenos[0]);
        return { h, ok: db <= 2.5 && db < dm, db, ref };
      });
      // tramos seguidos de horas buenas
      let tramo = null;
      for (const x of [...marca, { ok: false }]) {
        if (x.ok) { if (tramo && x.h.hora.slice(0, 10) === tramo.dia) { tramo.fin = x.h.hora; tramo.db = Math.min(tramo.db, x.db); } else { if (tramo) out.push(tramo); tramo = { playa: p.nombre, playaId: id, dia: x.h.hora.slice(0, 10), ini: x.h.hora, fin: x.h.hora, db: x.db, ref: x.ref.fecha, mar: x.h }; } }
        else if (tramo) { out.push(tramo); tramo = null; }
      }
    }
    out.sort((a, b) => a.dia.localeCompare(b.dia) || a.db - b.db);
    const v = out.slice(0, 6).map((t) => ({ playa: t.playa, playaId: t.playaId, dia: t.dia, desde: +t.ini.slice(11, 13), hasta: +t.fin.slice(11, 13) + 1, parecido: t.db <= 1.4 ? "muy parecido" : "parecido", ref: t.ref, ola: r1(t.mar.fondo ?? t.mar.ola), periodo: r1(t.mar.perFondo ?? t.mar.periodo), viento: r1(t.mar.viento) }));
    consejoC = { t: Date.now(), v }; return v;
  }

  app.get("/api/surf", async (req, res) => {
    let c = []; try { c = await consejos(); } catch (e) { log("Surf:", e.message); }
    const n = (v) => D.registros.filter((r) => r.valor === v).length;
    res.json({ playas: playas().map(({ id, nombre }) => ({ id, nombre })), registros: D.registros.slice(-40).reverse(), consejos: c, cuenta: { buenas: n("buenas"), regulares: n("regulares"), malas: n("malas") } });
  });

  app.post("/api/surf/registro", async (req, res) => {
    const { playa, valor, nota, quien } = req.body || {};
    const p = playas().find((x) => x.id === playa);
    if (!p || !(valor in VALOR)) return res.status(400).json({ error: "Falta la playa o cómo estaban las olas" });
    let mar = null;
    try { const prev = await prevision(p); const k = horaMadrid(); mar = prev.horas.find((h) => h.hora.slice(0, 13) === k) || null; }
    catch (e) { log("Surf apunte:", e.message); }
    const r = { id: Date.now().toString(36), fecha: new Date().toISOString(), playa: p.id, playaNombre: p.nombre, valor, nota: String(nota || "").slice(0, 200), quien: quien || "", mar };
    D.registros.push(r); guardar(); consejoC.t = 0;
    log(`Surf: ${p.nombre} — olas ${valor}${mar ? ` (${r1(mar.fondo ?? mar.ola)} m, ${r1(mar.perFondo ?? mar.periodo)} s)` : " (sin datos del mar)"}`);
    res.json({ ok: true, registro: r });
  });

  app.delete("/api/surf/registro/:id", (req, res) => {
    const i = D.registros.findIndex((r) => r.id === req.params.id); if (i < 0) return res.status(404).json({ error: "No existe" });
    D.registros.splice(i, 1); guardar(); consejoC.t = 0; res.json({ ok: true });
  });

  app.post("/api/surf/playa", (req, res) => {
    const { nombre, lat, lon } = req.body || {};
    if (!nombre || !isFinite(lat) || !isFinite(lon)) return res.status(400).json({ error: "Faltan el nombre o la posición" });
    const id = String(nombre).toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "").slice(0, 20) || Date.now().toString(36);
    D.playas = (D.playas || []).filter((x) => x.id !== id); D.playas.push({ id, nombre: String(nombre).slice(0, 40), lat: +lat, lon: +lon }); guardar();
    res.json({ ok: true, id });
  });
}
