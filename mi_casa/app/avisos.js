// ================================================================
// AVISOS (recordatorios): "avísame de llevar un paquete mañana a las 8"
// - En la lista de inicio salen los de hoy y los dos días siguientes
// - El día anterior a las 18:00 la tablet lo enseña en grande, sin voz, hasta que se pulse «Vale»
// - Repetidos: todos los días, todos los lunes, el día 5 de cada mes, cada 15 días
// ================================================================

const TZ = "Europe/Madrid";
const fmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" });
const DSEM = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
// partes de la fecha en hora de España
export function partes(ms) {
  const o = {}; for (const p of fmt.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, dow: DSEM[o.weekday] };
}
// hora de España → milisegundos (corrige el cambio de hora)
export function aMs(y, m, d, h = 0, mi = 0) {
  let t = Date.UTC(y, m - 1, d, h, mi);
  for (let i = 0; i < 2; i++) { const p = partes(t); t -= (Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Date.UTC(y, m - 1, d, h, mi)); }
  return t;
}
const sumaDias = (y, m, d, n) => { const t = new Date(Date.UTC(y, m - 1, d + n)); return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; };
const quitaTildes = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");
const DIAS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const NUM = { una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, veinte: 20, treinta: 30 };
const NOMBRE_DIA = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const NOMBRE_MES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/* ---------- entender la frase ---------- */
// paso a paso (tablet): no da error si falta o no se entiende el día; lo deja vacío para elegirlo en el calendario
export function entender(frase, ahora = Date.now(), { pasos = false } = {}) {
  const original = String(frase || "").trim();
  let t = " " + quitaTildes(original.toLowerCase()).replace(/[¿?¡!,;]/g, " ").replace(/\.(?!\d)|(?<!\d)\./g, " ").replace(/\s+/g, " ") + " ";
  // números escritos con letra → cifras
  t = t.replace(/\b(una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|treinta)\b/g, (w) => String(NUM[w]));
  t = t.replace(/\b([23]0) y ([1-9])\b/g, (_, a, b) => String(+a + +b)); // "treinta y seis" → 36
  const hoy = partes(ahora);
  const quita = (re) => { t = t.replace(re, " "); };
  let fecha = null, hora = null, repite = null;
  let nota = null;
  const mal = (error) => ({ entendido: false, error });
  // día suelto con mes (y año si lo dice): comprueba que existe y que no ha pasado
  const ponFecha = (d, mes, anio) => {
    let y = anio == null ? hoy.y : anio < 100 ? 2000 + anio : anio;
    if (anio == null && (mes < hoy.m || (mes === hoy.m && d < hoy.d))) y++;
    const f = new Date(Date.UTC(y, mes - 1, d));
    if (mes < 1 || mes > 12 || f.getUTCMonth() !== mes - 1 || f.getUTCDate() !== d) return "Esa fecha no existe. Escríbela así: «8 de enero» o «8/1/2027»";
    if (Date.UTC(y, mes - 1, d) < Date.UTC(hoy.y, hoy.m - 1, hoy.d)) return "Esa fecha ya ha pasado. Revisa el día, el mes y el año";
    fecha = [y, mes, d]; return null;
  };

  // REPETIDOS
  let m;
  if ((m = t.match(/\b(todos los|cada|los) (lunes|martes|miercoles|jueves|viernes|sabados?|domingos?)\b/))) { const w = DIAS.includes(m[2]) ? m[2] : m[2].replace(/s$/, ""); repite = { tipo: "semanal", dia: DIAS.indexOf(w) }; quita(m[0]); }
  else if ((m = t.match(/\b(todos los dias|cada dia|a diario)\b/))) { repite = { tipo: "diario" }; quita(m[0]); }
  else if ((m = t.match(/\b(?:el )?dia (\d{1,2}) de cada mes\b/)) || (m = t.match(/\b(?:todos los meses|cada mes) (?:el )?(?:dia )?(\d{1,2})\b/))) { repite = { tipo: "mensual", dia: +m[1] }; quita(m[0]); }
  else if ((m = t.match(/\bcada (\d{1,3}) dias\b/))) { repite = { tipo: "cadaN", n: +m[1] }; quita(m[0]); }
  else if ((m = t.match(/\bcada (\d{1,2}) semanas\b/))) { repite = { tipo: "cadaN", n: 7 * +m[1] }; quita(m[0]); }
  else if ((m = t.match(/\bcada semana\b/))) { repite = { tipo: "semanal", dia: null }; quita(m[0]); }

  // FECHA CON NÚMEROS: "8/1/2027", "08-01-27", "8.1.2027", "el 8/1" (antes que la hora, para no confundirlas)
  const DSEMANA = "(?:(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo) )?";
  if (!repite && ((m = t.match(new RegExp(`(?<![\\d/.-])(?:(?:para )?el )?${DSEMANA}(?:dia )?(\\d{1,2})([/.-])(\\d{1,2})\\2(\\d{4}|\\d{2})(?![\\d/])`))) || (m = t.match(new RegExp(`(?<![\\d/.-])(?:(?:para )?el )?${DSEMANA}(?:dia )?(\\d{1,2})(/)(\\d{1,2})(?![\\d/])`))))) {
    const e = ponFecha(+m[1], +m[3], m[4] == null ? null : +m[4]); if (e) { if (!pasos) return mal(e); nota = e.split(". ")[0]; }
    quita(m[0]);
  }

  // HORA
  if ((m = t.match(/\ba (?:las|la) (\d{1,2})(?:(?:[:.h]| y )(\d{2}))?(?: ?h(?:oras)?)?(?: (y media|y cuarto|menos cuarto))?(?: (de la manana|por la manana|de la tarde|por la tarde|de la noche|por la noche|del mediodia|de la madrugada))?\b/))) {
    let h = +m[1], mi = m[2] ? +m[2] : 0;
    if (m[3] === "y media") mi = 30; else if (m[3] === "y cuarto") mi = 15; else if (m[3] === "menos cuarto") { h -= 1; mi = 45; }
    const p = m[4] || "";
    if (/tarde|noche/.test(p) && h < 12) h += 12;
    else if (/mediodia/.test(p) && h < 6) h += 12;
    else if (!p && h >= 1 && h <= 7 && !/manana|madrugada/.test(t)) h += 12; // "a las 5" → 17:00
    if (h === 24) h = 0;
    if (h >= 0 && h < 24 && mi < 60) hora = { h, mi };
    quita(m[0]);
  } else if ((m = t.match(/\b(\d{1,2})[:.](\d{2})\b/))) { hora = { h: +m[1], mi: +m[2] }; quita(m[0]); }
  else if ((m = t.match(/\b(por la manana|esta manana)\b/))) { hora = { h: 9, mi: 0, aprox: "por la mañana" }; quita(m[0]); }
  else if ((m = t.match(/\b(por la tarde|esta tarde)\b/))) { hora = { h: 17, mi: 0, aprox: "por la tarde" }; quita(m[0]); }
  else if ((m = t.match(/\b(por la noche|esta noche)\b/))) { hora = { h: 21, mi: 0, aprox: "por la noche" }; quita(m[0]); }

  // FECHA (si no es repetido)
  if (!repite && !fecha) {
    if ((m = t.match(/\bpasado manana\b/))) { fecha = sumaDias(hoy.y, hoy.m, hoy.d, 2); quita(m[0]); }
    else if ((m = t.match(/\bmanana\b/))) { fecha = sumaDias(hoy.y, hoy.m, hoy.d, 1); quita(m[0]); }
    else if ((m = t.match(/\bhoy\b/))) { fecha = [hoy.y, hoy.m, hoy.d]; quita(m[0]); }
    else if ((m = t.match(/\bdentro de (\d{1,3}) (dias?|semanas?)\b/))) { fecha = sumaDias(hoy.y, hoy.m, hoy.d, +m[1] * (/semana/.test(m[2]) ? 7 : 1)); quita(m[0]); }
    else if ((m = t.match(new RegExp(`\\b(?:el )?${DSEMANA}(?:dia )?(\\d{1,2}) (?:de )?(${MESES.join("|")}|setiembre)(?: (?:de |del )?(20\\d{2}))?\\b`)))) {
      const e = ponFecha(+m[1], MESES.indexOf(m[2] === "setiembre" ? "septiembre" : m[2]) + 1, m[3] ? +m[3] : null); if (e) { if (!pasos) return mal(e); nota = e.split(". ")[0]; }
      quita(m[0]);
    } else if ((m = t.match(/\b(?:el )?(?:proximo |que viene )?(lunes|martes|miercoles|jueves|viernes|sabado|domingo)(?: que viene| proximo)?\b/))) {
      const obj = DIAS.indexOf(m[1]); let n = (obj - hoy.dow + 7) % 7; if (n === 0) n = 7;
      fecha = sumaDias(hoy.y, hoy.m, hoy.d, n); quita(m[0]);
    } else if ((m = t.match(/\bel (?:dia )?(\d{1,2})\b/))) {
      const dia = +m[1]; let y = hoy.y, mes = hoy.m;
      if (dia < hoy.d) { mes++; if (mes > 12) { mes = 1; y++; } }
      fecha = [y, mes, dia]; quita(m[0]);
    }
  }

  // lo que hay que hacer: lo que queda
  let que = t.replace(/^\s*(oye |vale )?(avisame|recuerdame|avisa|recuerda|apunta|apuntame|pon|ponme)( un aviso| un recordatorio)?( de| que| para| a)?\s+/, " ")
    .replace(/^\s*(del|de|que|para)\s+/, " ").replace(/^\s*(tengo que|tengo|hay que)\s+/, " ").replace(/\s+(de|que|el|a las?|para)\s*$/, " ").replace(/\s+/g, " ").trim();
  // recuperar tildes y mayúsculas del texto original cuando se pueda
  const orig = original.replace(/\s+/g, " ");
  const idx = quitaTildes(orig.toLowerCase()).indexOf(que);
  if (que && idx >= 0) que = orig.slice(idx, idx + que.length);
  else if (que) { // igual, pero respetando las comas y signos que se quitaron para entenderlo
    const mm = quitaTildes(orig.toLowerCase()).match(new RegExp(que.split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s¿?¡!.,;]+")));
    if (mm && quitaTildes(orig).length === orig.length) que = orig.slice(mm.index, mm.index + mm[0].length);
  }
  que = que ? que[0].toUpperCase() + que.slice(1) : "";

  if (pasos) {
    let supuesta = false;
    if (!repite && !fecha && !nota && hora && !hora.aprox && !new RegExp(`\\b(${MESES.join("|")})\\b|\\d[/-]\\d`).test(t)) // "a las 5": hoy o, si ya pasó, mañana
      { supuesta = true; fecha = aMs(hoy.y, hoy.m, hoy.d, hora.h, hora.mi) > ahora ? [hoy.y, hoy.m, hoy.d] : sumaDias(hoy.y, hoy.m, hoy.d, 1); }
    return { supuesta, texto: que, entendido: !!que, fecha, hora: hora && !hora.aprox ? { h: hora.h, mi: hora.mi } : null, franja: hora?.aprox || null, repite, base: [hoy.y, hoy.m, hoy.d], nota,
      cada: repite ? resumen({ cuando: siguiente({ repite, h: 9, mi: 0, desde: ahora, base: [hoy.y, hoy.m, hoy.d] }) || ahora, todoElDia: true, repite }).split(" · ")[1] : null };
  }

  // cuándo
  let cuando = null, todoElDia = !hora || !!hora?.aprox;
  if (repite) cuando = siguiente({ repite, h: hora?.h ?? 9, mi: hora?.mi ?? 0, desde: ahora, base: [hoy.y, hoy.m, hoy.d] });
  else {
    // sin día ni hora (o con algo que parece una fecha pero no se entiende): mejor preguntar que ponerlo mañana por su cuenta
    if (!fecha && que && (!hora || new RegExp(`\\b(${MESES.join("|")})\\b|\\d[/-]\\d`).test(t))) return mal("No he entendido qué día. Escríbelo así: «mañana», «el lunes», «8 de enero» o «8/1/2027»");
    if (!fecha) { // solo con hora: hoy si la hora no ha pasado; si no, mañana
      fecha = [hoy.y, hoy.m, hoy.d];
      if (aMs(...fecha, hora.h, hora.mi) <= ahora) fecha = sumaDias(hoy.y, hoy.m, hoy.d, 1);
    }
    cuando = aMs(...fecha, hora?.h ?? 9, hora?.mi ?? 0);
  }
  const franja = hora?.aprox || null;
  return { texto: que, cuando, todoElDia, franja, repite, base: [hoy.y, hoy.m, hoy.d], resumen: resumen({ texto: que, cuando, todoElDia, franja, repite }), entendido: !!que };
}

// siguiente vez que toca un aviso repetido (a partir de "desde")
function siguiente({ repite, h, mi, desde, base }) {
  const p = partes(desde);
  for (let n = 0; n < 370; n++) {
    const [y, m, d] = sumaDias(p.y, p.m, p.d, n), t = aMs(y, m, d, h, mi);
    const dow = partes(aMs(y, m, d, 12)).dow;
    let vale = false;
    if (repite.tipo === "diario") vale = true;
    else if (repite.tipo === "semanal") vale = repite.dia == null ? dow === partes(aMs(...base, 12)).dow : dow === repite.dia;
    else if (repite.tipo === "mensual") vale = d === repite.dia;
    else if (repite.tipo === "anual") { const bis = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; vale = m === repite.mes && (d === repite.dia || (!bis && repite.mes === 2 && repite.dia === 29 && d === 28)); }
    else if (repite.tipo === "cadaN") { const dif = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(...[base[0], base[1] - 1, base[2]])) / 86400000); vale = dif >= 0 && dif % repite.n === 0; }
    if (vale && t > desde - 3 * 3600000) return t; // incluye el de hoy hasta que se oculte
  }
  return null;
}

export function resumen(a) {
  const p = partes(a.cuando), hoy = partes(Date.now());
  const manana = sumaDias(hoy.y, hoy.m, hoy.d, 1);
  const dia = p.y === hoy.y && p.m === hoy.m && p.d === hoy.d ? "Hoy" : p.y === manana[0] && p.m === manana[1] && p.d === manana[2] ? "Mañana" : `${NOMBRE_DIA[p.dow][0].toUpperCase() + NOMBRE_DIA[p.dow].slice(1)} ${p.d} de ${NOMBRE_MES[p.m - 1]}${p.y !== hoy.y ? " de " + p.y : ""}`;
  const hora = a.franja ? " " + a.franja : a.todoElDia ? "" : ` a las ${p.h}:${String(p.mi).padStart(2, "0")}`;
  const rep = !a.repite ? "" : a.repite.tipo === "diario" ? " · todos los días" : a.repite.tipo === "semanal" ? ` · todos los ${NOMBRE_DIA[a.repite.dia ?? p.dow]}${/s$/.test(NOMBRE_DIA[a.repite.dia ?? p.dow]) ? "" : "s"}` : a.repite.tipo === "mensual" ? ` · el día ${a.repite.dia} de cada mes` : a.repite.tipo === "anual" ? " · todos los años" : ` · cada ${a.repite.n} días`;
  return `${dia}${hora}${rep}`;
}

/* ---------- cuándo se ve cada aviso ---------- */
// Se ven siempre, desde que se guardan, hasta media hora después de su hora (o hasta el final del día si no tiene hora)
function finDe(a) { const p = partes(a.cuando); return a.todoElDia || a.franja ? aMs(...sumaDias(p.y, p.m, p.d, 1), 0, 0) : a.cuando + 30 * 60000; }
export function estado(a, ahora = Date.now()) {
  if (ahora >= finDe(a)) return "pendiente"; // ya pasó y no se ha marcado como hecho: sigue saliendo hasta que se marque
  const p = partes(a.cuando), h = partes(ahora);
  return p.y === h.y && p.m === h.m && p.d === h.d ? "hoy" : "proximo";
}
export function dia(a) {
  if (Date.now() >= finDe(a)) return "Pendiente";
  const p = partes(a.cuando), hoy = partes(Date.now()), m = sumaDias(hoy.y, hoy.m, hoy.d, 1);
  if (p.y === hoy.y && p.m === hoy.m && p.d === hoy.d) return "Hoy";
  if (p.y === m[0] && p.m === m[1] && p.d === m[2]) return "Mañana";
  const n = NOMBRE_DIA[p.dow]; return `${n[0].toUpperCase() + n.slice(1)} ${p.d}${p.m !== hoy.m ? " de " + NOMBRE_MES[p.m - 1] : ""}`;
}

// lo elegido a mano en la tablet (día del calendario, hora o sin hora) → momento del aviso
export function deElegido(b, ahora = Date.now()) {
  const n = (v, a, z) => Number.isInteger(v) && v >= a && v <= z;
  const hora = b.hora && n(b.hora.h, 0, 23) && n(b.hora.mi, 0, 59) ? b.hora : null;
  const h = hora ? hora.h : { "por la tarde": 17, "por la noche": 21 }[b.franja] ?? 9, mi = hora ? hora.mi : 0;
  const base = Array.isArray(b.base) && b.base.length === 3 ? b.base : null, p = partes(ahora);
  let cuando;
  if (b.repite) cuando = siguiente({ repite: b.repite, h, mi, desde: ahora, base: base || [p.y, p.m, p.d] });
  else {
    const f = b.fecha; if (!Array.isArray(f) || !f.every(Number.isInteger) || !n(f[1], 1, 12) || !n(f[2], 1, 31)) return { error: "Falta el día" };
    cuando = aMs(f[0], f[1], f[2], h, mi);
  }
  const a = { cuando, todoElDia: !hora, franja: hora ? null : b.franja || null };
  if (!cuando || ahora >= finDe(a)) return { error: "Ese día o esa hora ya han pasado" };
  return a;
}

/* ---------- el día antes: la tablet lo enseña en pantalla (sin voz) hasta que se pulse «Vale» ---------- */
const HORA_VISPERA = 18;
export function enVispera(a, ahora = Date.now()) {
  if (a.repite?.tipo === "diario") return false; // los de todos los días no: sería a diario
  const p = partes(a.cuando);
  return ahora >= aMs(...sumaDias(p.y, p.m, p.d, -1), HORA_VISPERA, 0) && ahora < finDe(a);
}

// en pantalla salen hoy y los dos días siguientes; si es para más adelante, desde qué día se verá
export function desdeCuando(cuando, ahora = Date.now()) {
  const h = partes(ahora), p = partes(cuando);
  if (cuando < aMs(...sumaDias(h.y, h.m, h.d, 3), 0, 0)) return null;
  const [, m, d] = sumaDias(p.y, p.m, p.d, -2); return `${d} de ${NOMBRE_MES[m - 1]}`;
}

export function arrancarAvisos({ app, load, save, log, evento }) {
  let lista = load("recordatorios.json", []);
  const guardar = () => save("recordatorios.json", lista);

  // ya no se borra nada solo: lo que pasó sin marcar «Hecho» queda «Pendiente» (arriba del todo) hasta que se marque
  function limpiar() {}
  // siguiente vez de un aviso que se repite, después de ahora
  const proxima = (a) => { let p = partes(a.cuando), c = a.cuando, n = 0;
    while (c && c <= Date.now() && n++ < 400) { c = siguiente({ repite: a.repite, h: p.h, mi: p.mi, desde: aMs(...sumaDias(p.y, p.m, p.d, 1), 0, 0), base: a.base }); if (c) p = partes(c); }
    return c; };
  setInterval(limpiar, 5 * 60000); limpiar();

  const vista = (a) => ({ ...a, fecha: [partes(a.cuando).y, partes(a.cuando).m, partes(a.cuando).d], resumen: resumen(a), estado: estado(a), dia: dia(a), hora: a.todoElDia ? null : `${partes(a.cuando).h}:${String(partes(a.cuando).mi).padStart(2, "0")}` });

  app.post("/api/recordatorios/entender", (req, res) => {
    if (req.body?.pasos) {
      const r = entender(req.body.frase || "", Date.now(), { pasos: true });
      return res.json(r.entendido ? { ok: true, ...r } : { ok: false, error: "No he entendido de qué te aviso. Por ejemplo: «cita del pasaporte»" });
    }
    const r = entender(req.body?.frase || "");
    if (!r.entendido || !r.cuando) return res.json({ ok: false, error: r.error || "No he entendido qué tengo que recordarte. Prueba: «avísame de llevar un paquete mañana a las 8»" });
    res.json({ ok: true, propuesta: { ...r, lejos: desdeCuando(r.cuando), quien: String(req.body?.quien || "").slice(0, 30) || null } });
  });
  app.post("/api/recordatorios", (req, res) => {
    let b = req.body || {};
    if (b.elegido) { const e = deElegido(b); if (e.error) return res.status(400).json({ error: e.error }); b = { ...b, ...e }; }
    if (!b.texto || !Number.isFinite(+b.cuando)) return res.status(400).json({ error: "Falta el aviso" });
    const a = { id: Date.now().toString(36), texto: String(b.texto).slice(0, 120), cuando: +b.cuando, todoElDia: !!b.todoElDia, franja: b.franja || null, repite: b.repite || null, base: b.base || null, quien: b.quien ? String(b.quien).slice(0, 30) : null, creado: Date.now() };
    if (enVispera(a)) a.visto = a.cuando; // recién puesto para hoy o mañana: ya lo sabe
    lista.push(a); guardar();
    log(`Aviso nuevo: ${a.texto} (${resumen(a)})`);
    evento?.({ tipo: "recordatorio", texto: `🔔 ${a.quien ? a.quien + ": " : ""}${a.texto} · ${resumen(a)}` });
    res.json({ ok: true, aviso: vista(a) });
  });
  app.get("/api/recordatorios", (req, res) => {
    limpiar();
    // los hechos se guardan para siempre (historial del calendario), pero ya no salen como avisos
    const hechos = lista.filter((a) => a.hecho).map((a) => ({ ...vista(a), estado: "hecho", dia: "Hecho" })).sort((x, y) => x.cuando - y.cuando);
    const todos = lista.filter((a) => !a.hecho).map(vista).sort((x, y) => x.cuando - y.cuando);
    // en pantalla: hoy y los dos días siguientes
    const h = partes(Date.now()), tope = aMs(...sumaDias(h.y, h.m, h.d, 3), 0, 0);
    const pend = todos.filter((a) => a.estado === "pendiente"), resto = todos.filter((a) => a.estado !== "pendiente");
    res.json({ visibles: [...pend, ...resto.filter((a) => a.estado && a.cuando < tope)], vispera: todos.filter((a) => enVispera(a) && a.visto !== a.cuando), todos, hechos });
  });
  // ✅ Hecho: queda guardado en su día (historial); los que se repiten, además, pasan a la próxima vez
  app.post("/api/recordatorios/:id/hecho", (req, res) => {
    const a = lista.find((x) => x.id === req.params.id && !x.hecho); if (!a) return res.status(404).json({ error: "Ese aviso ya no existe" });
    const quien = req.body?.quien ? String(req.body.quien).slice(0, 30) : null, ahora = Date.now();
    if (a.repite) {
      lista.push({ id: a.id + "h" + ahora.toString(36), texto: a.texto, cuando: a.cuando, todoElDia: a.todoElDia, franja: a.franja, repite: null, base: null, quien: a.quien, creado: a.creado, hecho: ahora, hechoPor: quien });
      const c = proxima(a); if (c) { a.cuando = c; a.creado = 0; delete a.visto; } else lista = lista.filter((x) => x !== a);
    } else { a.hecho = ahora; a.hechoPor = quien; }
    guardar(); log(`Aviso hecho: ${a.texto}${req.body?.quien ? " (" + req.body.quien + ")" : ""}`);
    evento?.({ tipo: "aviso", texto: `✅ Hecho: ${a.texto}` });
    res.json({ ok: true });
  });
  app.post("/api/recordatorios/:id/visto", (req, res) => { const a = lista.find((x) => x.id === req.params.id); if (a) { a.visto = a.cuando; guardar(); } res.json({ ok: true }); });
  app.put("/api/recordatorios/:id", (req, res) => {
    const a = lista.find((x) => x.id === req.params.id), b = req.body || {}; if (!a) return res.status(404).json({ error: "Ese aviso ya no existe" });
    if (!b.texto) return res.status(400).json({ error: "Falta el texto" });
    const e = deElegido(b); if (e.error) return res.status(400).json({ error: e.error });
    Object.assign(a, e, { texto: String(b.texto).slice(0, 120), repite: b.repite || null, base: b.base || a.base || null });
    if (enVispera(a)) a.visto = a.cuando; else delete a.visto;
    guardar(); log(`Aviso cambiado: ${a.texto} (${resumen(a)})`);
    res.json({ ok: true, aviso: vista(a) });
  });
  app.delete("/api/recordatorios/:id", (req, res) => { lista = lista.filter((a) => a.id !== req.params.id); guardar(); res.json({ ok: true }); });
  return { lista: () => lista };
}
