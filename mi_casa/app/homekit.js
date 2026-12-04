// Puente HomeKit propio: mete la puerta (Nuki) y el portal (Shelly) en la app Casa de Apple,
// para que Siri entienda tal cual "abre la puerta", "cierra el portal"… Sin Home Assistant.
import hap from "hap-nodejs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";

const { Bridge, Accessory, Service, Characteristic, uuid, Categories, HAPStorage, MDNSAdvertiser } = hap;
let puente = null, reloj = null, infoPin = null, interfaz = null;
// Solo la red de casa (en el Green, "end0"); fuera las redes internas de Docker/HA
function redDeCasa() {
  const malas = /^(lo|docker|hassio|veth|br-|tailscale|tun|wg)/;
  for (const [n, as] of Object.entries(os.networkInterfaces())) {
    if (malas.test(n)) continue;
    const v4 = (as || []).find((a) => a.family === "IPv4" && !a.internal && !/^172\.(1[7-9]|2\d|3[0-1])\./.test(a.address));
    if (v4) return { nombre: n, ip: v4.address };
  }
  return null;
}

export function datosHomeKit(secretos, guardar) {
  if (!secretos.hk_mac) secretos.hk_mac = [...crypto.randomBytes(6)].map((b, i) => (i === 0 ? (b & 0xfe) | 0x02 : b).toString(16).padStart(2, "0")).join(":").toUpperCase();
  if (!secretos.hk_pin) {
    const malos = ["000-00-000", "111-11-111", "222-22-222", "333-33-333", "444-44-444", "555-55-555", "666-66-666", "777-77-777", "888-88-888", "999-99-999", "123-45-678", "876-54-321"];
    let p; do { const d = String(crypto.randomInt(0, 1e8)).padStart(8, "0"); p = `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`; } while (malos.includes(p));
    secretos.hk_pin = p;
  }
  guardar();
  return { mac: secretos.hk_mac, pin: secretos.hk_pin };
}

export function estadoHomeKit() {
  let emparejado = false;
  try { emparejado = !!(puente && puente._accessoryInfo && puente._accessoryInfo.paired()); } catch {}
  return { activo: !!puente, emparejado, pin: infoPin, red: interfaz };
}

export async function arrancarHomeKit({ dataDir, secretos, guardar, dispositivos, estados, accion, log }) {
  try {
    if (puente) { clearInterval(reloj); try { await puente.unpublish(); } catch {} try { puente.destroy?.(); } catch {} puente = null; }
    HAPStorage.setCustomStoragePath(path.join(dataDir, "homekit"));
    const { mac, pin } = datosHomeKit(secretos, guardar); infoPin = pin;
    const C = Characteristic;
    puente = new Bridge("Mi Casa", uuid.generate("mi-casa:puente"));
    puente.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, "Mi Casa").setCharacteristic(C.Model, "Puente").setCharacteristic(C.SerialNumber, mac);

    const actualizadores = [];
    for (const d of dispositivos.filter((x) => x.tipo === "cerradura" || x.tipo === "portal")) {
      const acc = new Accessory(d.nombre, uuid.generate("mi-casa:" + d.id));
      acc.getService(Service.AccessoryInformation).setCharacteristic(C.Manufacturer, d.marca === "nuki" ? "Nuki" : "Shelly").setCharacteristic(C.Model, d.tipo).setCharacteristic(C.SerialNumber, d.id);

      if (d.tipo === "cerradura") {
        const s = acc.addService(Service.LockMechanism, d.nombre);
        const actual = () => { const e = estados.get(d.id); return e?.online === false ? C.LockCurrentState.UNKNOWN : e?.cerrada ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED; };
        let objetivo = null;
        s.getCharacteristic(C.LockCurrentState).onGet(actual);
        s.getCharacteristic(C.LockTargetState)
          .onGet(() => objetivo ?? (estados.get(d.id)?.cerrada ? C.LockTargetState.SECURED : C.LockTargetState.UNSECURED))
          .onSet(async (v) => {
            objetivo = v;
            await accion(d, v === C.LockTargetState.SECURED ? "cerrar" : "pestillo", null, "Siri");
            setTimeout(() => { objetivo = null; }, 20000);
          });
        actualizadores.push(() => s.updateCharacteristic(C.LockCurrentState, actual()));
      } else {
        // El portal va con un pulso: se presenta como puerta de garaje (abrir/cerrar)
        const s = acc.addService(Service.GarageDoorOpener, d.nombre);
        let est = C.CurrentDoorState.CLOSED, obj = C.TargetDoorState.CLOSED;
        s.getCharacteristic(C.CurrentDoorState).onGet(() => est);
        s.getCharacteristic(C.ObstructionDetected).onGet(() => false);
        s.getCharacteristic(C.TargetDoorState).onGet(() => obj).onSet(async (v) => {
          obj = v;
          await accion(d, "encender", v === C.TargetDoorState.OPEN ? null : "cerrar", "Siri");
          est = v === C.TargetDoorState.OPEN ? C.CurrentDoorState.OPENING : C.CurrentDoorState.CLOSING;
          s.updateCharacteristic(C.CurrentDoorState, est);
          setTimeout(() => { est = v === C.TargetDoorState.OPEN ? C.CurrentDoorState.OPEN : C.CurrentDoorState.CLOSED; s.updateCharacteristic(C.CurrentDoorState, est); }, 15000);
        });
      }
      puente.addBridgedAccessory(acc);
    }
    interfaz = redDeCasa();
    await puente.publish({ username: mac, pincode: pin, port: 51827, category: Categories.BRIDGE, advertiser: MDNSAdvertiser.CIAO, ...(interfaz ? { bind: interfaz.nombre } : {}) });
    log("HomeKit anunciado en", interfaz ? `${interfaz.nombre} (${interfaz.ip})` : "todas las redes");
    reloj = setInterval(() => actualizadores.forEach((f) => { try { f(); } catch {} }), 10000);
    log(`HomeKit listo (${dispositivos.filter((x) => x.tipo === "cerradura" || x.tipo === "portal").length} accesorios)`);
  } catch (e) { log("HomeKit:", e.message); puente = null; }
}
