// Registro de facturas de la luz (Octopus). Solo importes y consumos: nunca CUPS, NIF ni cuenta.
import { ponPrecios, ponFijo } from "./luz.js";

const PRIMERA = {
  id: "2026ENZ00172280", desde: "2026-11-01", hasta: "2026-12-01", dias: 30, compania: "Octopus", tarifa: "Octopus 3 (2.0TD)",
  potenciaKW: { punta: 7.3, valle: 7.3 }, potenciaEurKWdia: { punta: 0.093, valle: 0.093 },
  kwh: { punta: 63, llano: 82, valle: 766 }, precios: { punta: 0.184, llano: 0.098, valle: 0.079 },
  importes: { potencia: 40.73, energia: 80.32, bonoSocial: 0.74, alquiler: 0.8, impuestos: 33.24, total: 155.83 },
  finContrato: "2027-07-13",
};

export function arrancarFacturas({ app, load, save, log }) {
  let F = load("facturas_luz.json", null);
  if (!F) { F = { luz: [PRIMERA] }; save("facturas_luz.json", F); }
  const ultima = () => [...F.luz].sort((a, b) => a.hasta.localeCompare(b.hasta)).at(-1);
  if (ultima()) { ponPrecios(ultima().precios); ponFijo(ultima()); }

  app.get("/api/facturas/luz", (req, res) => res.json({ facturas: [...F.luz].sort((a, b) => b.hasta.localeCompare(a.hasta)) }));
  app.post("/api/facturas/luz", (req, res) => {
    const b = req.body || {};
    if (!b.id || !b.desde || !b.hasta || !b.kwh || !b.precios || !b.importes) return res.status(400).json({ error: "Faltan datos de la factura" });
    const limpia = { id: String(b.id).slice(0, 40), desde: b.desde, hasta: b.hasta, dias: +b.dias || null, compania: b.compania || null, tarifa: b.tarifa || null,
      potenciaKW: b.potenciaKW || null, potenciaEurKWdia: b.potenciaEurKWdia || null, kwh: b.kwh, precios: b.precios, importes: b.importes, finContrato: b.finContrato || null, nota: b.nota || null };
    F.luz = F.luz.filter((x) => x.id !== limpia.id); F.luz.push(limpia); save("facturas_luz.json", F);
    ponPrecios(ultima().precios); ponFijo(ultima()); log(`Factura de luz guardada: ${limpia.desde} a ${limpia.hasta}, ${limpia.importes.total} €`);
    res.json({ ok: true });
  });
}
