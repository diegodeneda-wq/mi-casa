// Precio de la luz al momento (tarifa 2.0TD de 3 periodos) y € por hora de lo que se está midiendo
// Precios de la factura de Octopus (nov 2026) con impuesto eléctrico (5,11 %) e IVA (21 %) ya sumados
const IMP = 1.0511 * 1.21;
const PRECIOS_FACTURA = { punta: 0.184, llano: 0.098, valle: 0.079 }; // €/kWh sin impuestos (se actualizan con la última factura guardada)
// lo fijo de la factura (potencia, bono social, alquiler del contador) en €/día con impuestos: potencia lleva impuesto eléctrico + IVA; el resto solo IVA
let FIJO_DIA = (40.73 / 30 * 1.0511 + (0.74 + 0.8) / 30) * 1.21;
export function ponFijo(f) { if (+f?.importes?.potencia > 0 && +f.dias > 0) FIJO_DIA = (f.importes.potencia / f.dias * 1.0511 + ((+f.importes.bonoSocial || 0) + (+f.importes.alquiler || 0)) / f.dias) * 1.21; }
// fijo acumulado desde el día 1 del mes en curso (hora de Madrid) hasta ahora
export function fijoMes(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid", hour12: false, day: "numeric", hour: "2-digit", minute: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value]));
  const dias = (Number(p.day) - 1) + (Number(p.hour) % 24) / 24 + Number(p.minute) / 1440;
  return +(dias * FIJO_DIA).toFixed(2);
}
export function fijoDia() { return +FIJO_DIA.toFixed(3); }
export function ponPrecios(p) { for (const k of ["punta", "llano", "valle"]) if (+p?.[k] > 0) PRECIOS_FACTURA[k] = +p[k]; }
const FESTIVOS = ["01-01", "01-06", "05-01", "08-15", "10-12", "11-01", "12-06", "12-08", "12-25"]; // nacionales fijos (valle todo el día)
// semáforo: rojo = punta (cara), naranja = llano (media), verde = valle (barata)
const NOMBRE = { punta: "Punta · cara", llano: "Llano · media", valle: "Valle · barata" }, COLOR = { punta: "#D93F3F", llano: "#E8890C", valle: "#2EA043" };

function horaMadrid(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid", hour12: false, weekday: "short", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value]));
  return { h: Number(p.hour) % 24, m: Number(p.minute), dia: p.weekday, md: `${p.month}-${p.day}` };
}
function periodo(d = new Date()) {
  const t = horaMadrid(d);
  if (t.dia === "Sat" || t.dia === "Sun" || FESTIVOS.includes(t.md) || t.h < 8) return "valle";
  if ((t.h >= 10 && t.h < 14) || (t.h >= 18 && t.h < 22)) return "punta";
  return "llano";
}
function proximoCambio(d = new Date()) {
  const p0 = periodo(d); let t = new Date(Math.ceil(d.getTime() / 3600000) * 3600000);
  for (let i = 0; i < 80; i++, t = new Date(t.getTime() + 3600000)) if (periodo(t) !== p0) { const h = horaMadrid(t); return { periodo: periodo(t), hora: `${String(h.h).padStart(2, "0")}:00` }; }
  return null;
}

export function precioEn(d) { return +(PRECIOS_FACTURA[periodo(d)] * IMP).toFixed(4); }
export function precioAhora() { const p = periodo(); return { periodo: p, nombre: NOMBRE[p], color: COLOR[p], eurKWh: +(PRECIOS_FACTURA[p] * IMP).toFixed(4) }; }

export function arrancarLuz({ app, coche, dispositivos }) {
  const precio = (p) => +(PRECIOS_FACTURA[p] * IMP).toFixed(4);
  app.get("/api/luz", (req, res) => {
    const p = periodo(), eurKWh = precio(p), cosas = [];
    const c = coche?.estado?.();
    if (c?.cargando && c.potencia != null) { const kW = c.potencia > 50 ? c.potencia / 1000 : c.potencia; cosas.push({ nombre: "Carga furgoneta", icono: "🔌", kW: +kW.toFixed(2) }); }
    for (const d of dispositivos()) { const w = d.estado?.potencia; if (d.marca === "shelly" && d.estado?.online && w > 1) cosas.push({ nombre: d.nombre, icono: "⚡", kW: +(w / 1000).toFixed(3) }); }
    cosas.forEach((x) => (x.eurH = +(x.kW * eurKWh).toFixed(3)));
    res.json({ periodo: p, nombre: NOMBRE[p], color: COLOR[p], eurKWh, precios: { punta: precio("punta"), llano: precio("llano"), valle: precio("valle") }, cambio: proximoCambio(), cosas,
      totalEurH: +cosas.reduce((s, x) => s + x.eurH, 0).toFixed(3), casaEntera: false });
  });
}
