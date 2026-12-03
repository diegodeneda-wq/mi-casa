# Mi Casa

Tu propia app para controlar **Nuki, Reolink, Shelly y Ring** en todas tus ubicaciones (Casa, Caravana, Cariño).
Funciona dentro del Home Assistant Green como un programa independiente: **no usa Home Assistant para nada**.

## 1. Configuración (esta pestaña)

| Campo | Qué poner | De dónde sacarlo |
|---|---|---|
| `pin` | 4 a 8 números para entrar en la app | Lo eliges tú |
| `nuki_token` | Token de la Nuki Web API | Entra en **web.nuki.io** → menú → **API** → *Generar token*. Marca los permisos de ver y usar cerraduras y de ver el historial. En la app Nuki, comprueba que **Nuki Web** está activado (Ajustes de la cerradura → Funciones). |
| `shelly_cloud_server` y `shelly_cloud_key` | Servidor y clave de Shelly Cloud (solo para la caravana y Cariño) | App **Shelly** → **Ajustes de usuario** → **Clave de autorización de la nube** → *Obtener clave*. Copia el servidor (p. ej. `shelly-103-eu.shelly.cloud`) y la clave. |
| `reolink_user` y `reolink_password` | Usuario y contraseña de las cámaras Reolink | Los de tus cámaras. Mejor crea un usuario aparte en la app Reolink. Activa **RTSP** y **HTTP** en cada cámara (Ajustes → Red → Avanzado → Configuración de puertos). |

Las contraseñas se quedan en el Green. La app nunca las enseña.

## 2. Arrancar

1. Pulsa **Iniciar**. Activa también **Iniciar al arrancar** y **Watchdog**.
2. En el móvil, conectado a la wifi de casa, abre `http://homeassistant.local:8099` (o `http://IP-del-Green:8099`).
3. Escribe tu PIN.
4. Ponla como app: en Android, Chrome → ⋮ → *Añadir a pantalla de inicio*; en iPhone, Safari → Compartir → *Añadir a pantalla de inicio*.

## 3. Usarla fuera de casa (gratis)

1. En Home Assistant → Ajustes → Complementos → Tienda, instala **Tailscale** (el oficial), arráncalo e inicia sesión.
2. Instala la app **Tailscale** en el móvil con la misma cuenta.
3. Con Tailscale activado en el móvil, abre `http://homeassistant:8099` (o la IP `100.x.x.x` que te da Tailscale con `:8099`).

## 4. Añadir dispositivos

Pulsa **+** en la app y sigue los 4 pasos:

- **Nuki, Ring y Shelly en otra ubicación**: la app los busca en tu cuenta y solo tienes que tocarlos.
- **Shelly de casa y cámaras Reolink**: escribe su IP. Pulsa *Probar* para comprobarlo. Consejo: fija esas IP en el router para que no cambien.
- **Ring**: primero ve a ⚙️ Ajustes → Ring → **Conectar** (correo, contraseña y el código que te manda Ring).
- **Portal con Shelly**: en la app de Shelly, pon el apagado automático (*Auto off*) a 1 segundo, para que el botón dé un pulso.

## Notas

- Las cámaras Reolink se ven en directo. Ring solo da fotos, porque no tiene API oficial; la conexión con Ring usa una librería no oficial y Ring podría cambiarla.
- En **Avisos** salen: timbre, movimiento (Reolink y Ring), quién abre o cierra la Nuki y lo que haces desde la app.
- Si cambias la configuración, reinicia el complemento.
