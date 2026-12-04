// Entiende órdenes habladas en español: "abre el portal", "baja las persianas de Cariño",
// "¿está cerrada la puerta?", "¿cuánto gasta la caravana?"…
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[¿?¡!.,;:]/g, " ").replace(/\s+/g, " ").trim();

const VERBOS = [
  ["pestillo", /\b(pestillo|resbalon)\b/],
  ["estado", /\b(esta|estan|como|que tal|abierta|abierto|cerrada|cerrado|encendida|encendido|apagada|apagado|hay)\b.*$/],
  ["consumo", /\b(cuanto|consumo|consume|gasta|gastando|vatios|potencia)\b/],
  ["abrir", /\b(abre|abrir|abreme|abrid|desbloquea|desbloquear|abra)\b/],
  ["cerrar", /\b(cierra|cerrar|cierrame|bloquea|bloquear|echa la llave|cierre)\b/],
  ["subir", /\b(sube|subir|levanta)\b/],
  ["bajar", /\b(baja|bajar)\b/],
  ["encender", /\b(enciende|encender|prende|activa|activar|pon|conecta|arranca)\b/],
  ["apagar", /\b(apaga|apagar|desactiva|desconecta|quita|para la|detén|deten)\b/],
  ["parar", /\b(para|parar|stop)\b/],
];
const SINONIMOS = {
  cerradura: ["puerta", "cerradura", "entrada", "nuki"],
  portal: ["portal", "porton", "verja", "cancela", "puerta del garaje", "garaje"],
  persiana: ["persiana", "persianas", "estor"],
  luz: ["luz", "luces", "lampara", "farola", "foco"],
  estufa: ["estufa", "calefaccion", "pellets"],
  depuradora: ["depuradora", "piscina", "bomba"],
  enchufe: ["enchufe", "enchufes", "termo"],
  camara: ["camara", "camaras"],
  timbre: ["timbre"],
};
const SI = /\b(si|vale|claro|adelante|venga|abre|abrela|abrelo|confirmo|ok|okay|hazlo|dale)\b/;

function detectarVerbo(t) {
  // pregunta de estado solo si empieza como pregunta o no hay otro verbo de orden
  const esPregunta = /^(esta|estan|como|que tal|hay|cual|cuanto)\b/.test(t);
  if (/\b(cuanto|consumo|consume|gasta|gastando)\b/.test(t)) return "consumo";
  if (esPregunta) return "estado";
  for (const [v, re] of VERBOS) if (v !== "estado" && v !== "consumo" && re.test(t)) return v;
  if (VERBOS[1][1].test(t)) return "estado";
  return null;
}

function elegir(t, dispositivos, ubicaciones) {
  // ubicación nombrada
  const ub = ubicaciones.find((u) => t.includes(norm(u.nombre)) || t.includes(norm(u.id)));
  const plural = /\b(todas|todos|todo|las|los)\b/.test(t) && /\b(persianas|luces|enchufes|camaras|cerraduras|puertas|todo)\b/.test(t);
  let candidatos = ub ? dispositivos.filter((d) => d.ubicacion === ub.id) : dispositivos;
  // por nombre propio del dispositivo (el más largo que coincida)
  const porNombre = candidatos
    .map((d) => ({ d, n: norm(d.nombre) }))
    .filter((x) => x.n && (t.includes(x.n) || x.n.split(" ").filter((w) => w.length > 3).every((w) => t.includes(w))))
    .sort((a, b) => b.n.length - a.n.length);
  const todos = /\b(todas|todos|todo)\b/.test(t);
  if (porNombre.length && !todos) {
    const mejor = porNombre[0];
    const iguales = porNombre.filter((x) => x.n === mejor.n);
    if (iguales.length > 1 && !ub) {
      const enPrimera = iguales.find((x) => x.d.ubicacion === ubicaciones[0]?.id);
      return { lista: [enPrimera ? enPrimera.d : mejor.d], ub };
    }
    return { lista: [mejor.d], ub };
  }
  // por tipo
  let tipo = null;
  for (const [k, ws] of Object.entries(SINONIMOS)) if (ws.some((w) => new RegExp(`\\b${w}\\b`).test(t))) { tipo = k; break; }
  if (tipo === "cerradura" && /\b(garaje|porton|portal)\b/.test(t)) tipo = "portal";
  if (tipo) candidatos = candidatos.filter((d) => d.tipo === tipo || (tipo === "camara" && d.tipo === "timbre"));
  else if (!/\btodo\b/.test(t)) candidatos = [];
  if (!ub && candidatos.length > 1) {
    // sin ubicación: la primera (Casa) por defecto
    const casa = candidatos.filter((d) => d.ubicacion === ubicaciones[0]?.id);
    if (casa.length) candidatos = casa;
  }
  if (!plural && candidatos.length > 1) candidatos = [candidatos[0]];
  return { lista: candidatos, ub, tipo };
}

const vatios = (w) => w == null ? "" : w >= 1000 ? `${(w / 1000).toFixed(1).replace(".", ",")} kilovatios` : `${Math.round(w)} vatios`;

function describir(d, s) {
  if (!s || s.online === false) return `${d.nombre} no responde`;
  if (d.tipo === "cerradura") return `${d.nombre} está ${s.cerrada ? "cerrada" : (s.texto || "abierta").toLowerCase()}${s.puerta === "abierta" ? ", y la puerta está abierta" : ""}${s.bateriaBaja ? ". Ojo, tiene la batería baja" : ""}`;
  if (d.tipo === "persiana") return `${d.nombre} está ${s.posicion === 0 ? "bajada" : s.posicion === 100 ? "subida" : `al ${s.posicion} por ciento`}`;
  if (d.tipo === "camara" || d.tipo === "timbre") return `${d.nombre} ${s.movimiento ? "está detectando movimiento" : "está vigilando sin movimiento"}`;
  if ("on" in s) return `${d.nombre} está ${s.on ? "encendida" : "apagada"}${s.on && s.potencia ? `, gastando ${vatios(s.potencia)}` : ""}`;
  return `${d.nombre} está conectada`;
}

// Devuelve { respuesta, confirmar?: {id, accion}[] , acciones?: [{d, accion}] }
export function interpretar(texto, dispositivos, estados, ubicaciones) {
  const t = norm(texto).replace(/^(oye |eh |hola )?(casa|casita|mi casa)\b,? ?/, "").replace(/\bpor favor\b/g, "").trim();
  if (!t) return { respuesta: "¿Qué quieres que haga?" };
  const verbo = detectarVerbo(t);
  const { lista, ub } = elegir(t, dispositivos, ubicaciones);
  const est = (d) => estados.get(d.id);
  const nomUb = (d) => (ubicaciones.find((u) => u.id === d.ubicacion) || {}).nombre || "";

  if (verbo === "consumo") {
    const ubic = ub || (lista[0] && ubicaciones.find((u) => u.id === lista[0].ubicacion)) || ubicaciones[0];
    if (lista.length === 1 && !/\b(casa|caravana|carino|total)\b/.test(t) && est(lista[0])?.potencia != null) return { respuesta: `${lista[0].nombre} está gastando ${vatios(est(lista[0]).potencia)}` };
    const w = dispositivos.filter((d) => d.ubicacion === ubic.id).reduce((a, d) => a + (est(d)?.potencia || 0), 0);
    return { respuesta: `${ubic.nombre} está gastando ${vatios(w) || "cero vatios"} ahora mismo` };
  }
  if (verbo === "estado" || (!verbo && lista.length)) {
    if (lista.length) return { respuesta: lista.map((d) => describir(d, est(d))).join(". ") };
    const ubic = ub || ubicaciones[0];
    const ds = dispositivos.filter((d) => d.ubicacion === ubic.id);
    if (!ds.length) return { respuesta: `No tengo dispositivos en ${ubic.nombre}` };
    const partes = ds.filter((d) => d.tipo === "cerradura").map((d) => describir(d, est(d)));
    const on = ds.filter((d) => est(d)?.on && d.tipo !== "portal").map((d) => d.nombre);
    const off = ds.filter((d) => est(d)?.online === false).map((d) => d.nombre);
    if (on.length) partes.push(`Encendido: ${on.join(", ")}`);
    if (off.length) partes.push(`Sin conexión: ${off.join(", ")}`);
    return { respuesta: `En ${ubic.nombre}: ${partes.join(". ") || "todo en orden"}` };
  }
  if (!verbo) return { respuesta: "No te he entendido. Prueba con: abre el portal, enciende la estufa o cómo está la casa." };
  if (!lista.length) return { respuesta: "No sé a qué dispositivo te refieres. Dime su nombre, por ejemplo: abre la puerta principal." };

  const acciones = [];
  for (const d of lista) {
    let a = null;
    if (d.tipo === "cerradura") a = { abrir: "pestillo", cerrar: "cerrar", pestillo: "pestillo", encender: "pestillo", apagar: "cerrar" }[verbo];
    else if (d.tipo === "portal") a = ["abrir", "encender", "cerrar", "subir", "bajar"].includes(verbo) ? "encender" : null;
    if (a && d.tipo === "portal" && (verbo === "cerrar" || verbo === "bajar")) { acciones.push({ d, accion: a, valor: "cerrar" }); continue; }
    else if (d.tipo === "persiana") a = { abrir: "abrir", subir: "abrir", cerrar: "cerrar", bajar: "cerrar", parar: "parar", apagar: "parar" }[verbo];
    else if (d.marca === "shelly") a = { encender: "encender", abrir: "encender", apagar: "apagar", cerrar: "apagar", parar: "apagar" }[verbo];
    if (a) acciones.push({ d, accion: a });
  }
  if (!acciones.length) return { respuesta: `${lista[0].nombre} no se puede ${verbo === "abrir" ? "abrir" : verbo === "cerrar" ? "cerrar" : "controlar así"}` };

  const delicadas = acciones.filter((x) => (x.d.tipo === "cerradura" && x.accion !== "cerrar") || x.d.tipo === "portal");
  const nombres = acciones.map((x) => `${x.d.nombre}${ub ? "" : nomUb(x.d) && dispositivos.some((o) => o !== x.d && o.nombre === x.d.nombre) ? ` de ${nomUb(x.d)}` : ""}`).join(", ");
  if (delicadas.length) return { pregunta: `¿Abro ${nombres}${!ub && ubicaciones.length > 1 ? ` en ${nomUb(acciones[0].d)}` : ""}?`, acciones };
  return { acciones, respuesta: hecho(acciones) };
}

export function hecho(acciones) {
  const v = { abrir: "Abriendo", cerrar: "Cerrando", pestillo: "Abriendo", encender: "Encendiendo", apagar: "Apagando", parar: "Parando" };
  return acciones.map((x) => (x.d.tipo === "portal" ? `${x.valor === "cerrar" ? "Cerrando" : "Abriendo"} ${x.d.nombre}` : x.d.tipo === "persiana" ? `${x.accion === "abrir" ? "Subiendo" : x.accion === "cerrar" ? "Bajando" : "Parando"} ${x.d.nombre}` : `${v[x.accion]} ${x.d.nombre}`)).join(". ");
}
export const esSi = (texto) => SI.test(norm(texto)) && !/\b(no|cancela|nada|deja)\b/.test(norm(texto));
