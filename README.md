# INSE AI — Chatbot Agéntico para Instaladores SEC Chile

Asistente de WhatsApp autónomo para comunidades de instaladores eléctricos chilenos.
Responde consultas técnicas con enfoque normativo (Pliegos Técnicos RIC / SEC), modera
grupos, hace matchmaking comercial y mantiene un directorio de proveedores verificados.

## Funcionalidades

- **Conexión WhatsApp (Baileys 7.x)** con sesión persistente en `sessions/`, QR en terminal,
  caché de metadata de grupo, reenvío de mensajes propios (`getMessage`), backoff de
  reconexión y soporte de direccionamiento LID.
- **Anti-ban**: espaciado entre envíos con jitter por chat y global (`SEND_GAP_MS`,
  `SEND_JITTER_MS`, `GLOBAL_SEND_GAP_MS`), además de la simulación de tipeo.
- **Moderación activa**: borra enlaces externos y contactos (vcards) no autorizados en
  grupos, avisa discretamente y escribe por DM al infractor ofreciéndole registrarse
  como proveedor verificado.
- **Onboarding por DM**: al añadir miembros al grupo envía una bienvenida breve en el grupo
  y una entrevista conversacional por privado (nombre, certificación SEC, región,
  especialidad), con mensajes cortos y una pregunta a la vez. Cuenta un poco de qué trata el
  grupo, al terminar pregunta de forma natural si quiere registrarse como proveedor y espera
  su respuesta (sí inicia el registro guiado, no sigue como miembro); si el usuario cierra o
  da por terminada la conversación se despide sin más preguntas, y si cambia de tema se
  suelta la entrevista y se atiende lo que pide. El cierre, la aceptación/rechazo y las
  preguntas sobre el registro los infiere el modelo por contexto (`inferConversationReply`),
  sin listas fijas de palabras; solo si la IA no está disponible se usa un respaldo local.
- **UX humana**: marca leído, presencia `composing`, retrasos dinámicos y respuestas
  divididas en burbujas.
- **Interacción por intención (sin comandos)**: en grupos no hace falta etiquetar al bot ni
  escribir comandos; un enrutador de intención (heurística local + clasificador IA en JSON
  con `thinking_level: MINIMAL`, `GROUP_REPLY_MODE=intent`) decide si el mensaje pide algo
  al asistente (consulta técnica, proveedor, ofrecer servicios, perfil, voltios, ranking,
  registrar proveedor) y responde. Ignora charla casual, temas ajenos al rubro y
  conversaciones entre miembros, aplica cooldown por usuario y límite de respuestas por chat
  (`INTENT_*`), y sigue la conversación de quien acaba de recibir respuesta. Los comandos
  `!...` siguen disponibles como atajo opcional.
- **Espera y aprendizaje por intención**: en grupos, antes de contestar una consulta técnica
  abierta espera un tiempo configurable (`INTENT_WAIT_HUMAN_MS`, 45 s por defecto) para que
  respondan los humanos: si alguien del grupo contesta, el bot se queda callado y aprende a
  esperar (`wait_for_human`); si el autor insiste/repite o reclama que nadie responde, o
  nadie contesta al vencer la espera, responde y aprende que ese patrón requiere respuesta
  (`must_respond`); si le dicen que no correspondía intervenir ("no te pregunté", "era para
  ti"), guarda silencio y aprende a abstenerse en ese tema (`suppress`). Las señales se
  acumulan en SQLite (tabla `intent_learning`) y ajustan la confianza del enrutador en
  sesiones futuras (`INTENT_LEARNING=1` para activarlo, `0` lo desactiva). La búsqueda de
  proveedor no entra en esa espera: mantiene sus reglas explícitas de matchmaking
  (detección por patrones propios, respuesta inmediata y contacto solo por DM).
- **Contextos múltiples y cierre de temas**: en grupos el bot separa los mensajes en hilos
  de tema por palabras clave (`context.js`) aunque las conversaciones estén intercaladas y
  sin orden; responde solo con el contexto puntual del hilo relacionado, corta la
  continuidad cuando alguien cambia de tema y cierra un hilo por inactividad
  (`INTENT_THREAD_IDLE_MS`) o por desinterés (un solo participante sin eco de otros,
  `INTENT_THREAD_NO_INTEREST_MS`); si el tema reaparece, se reactiva como hilo nuevo. Al
  responder actúa como encauzador: precisa el dato concreto, rectifica con amabilidad si
  la premisa es errónea y no repite lo que ya dijeron otros.
- **Respuesta técnica (RAG)**: motor de inteligencia (default `gemini-3.6-flash`, con
  modelo de respaldo ante 404), base de conocimiento local, abstención explícita
  (`No especificado en la normativa actual.`) y blindaje anti prompt-injection con
  identidad inmutable. En Gemini 3.x el determinismo se controla con
  `thinking_level` (`LOW` para consultas técnicas, `MINIMAL` para clasificación);
  en modelos 2.x se envía `temperature: 0.1`.
- **Escalación a expertos** por reputación (Voltios de Comunidad).
- **Matchmaking**: recomienda proveedores verificados por categoría/región; los
  contactos se entregan **solo por mensaje privado**.
- **Registro / negociación de proveedores** guiada por DM (`!registrar`).
- **Gamificación**: reacciones 👍/👎 como feedback, Voltios, rangos y ranking.
- **Investigación autónoma web**: si INSE AI no sabe y ningún humano responde en el
  grupo en `RESEARCH_TIMEOUT_MS`, investiga en la web y envía el resultado por DM.
- **Automejora**: las reacciones 👎 generan correcciones candidatas y avisan al owner.

## Requisitos

- Node.js **>= 22.13** (usa `node:sqlite` integrado sin flag experimental si `sqlite3` no está disponible).
- Una clave de API de Gemini (`GEMINI_API_KEY`) para el motor de inteligencia.
- WhatsApp con un número dedicado al bot.

## Instalación

```bash
cd sec-bot-whatsapp
npm install
cp .env.example .env     # Windows: copy .env.example .env
```

Edita `.env` y completa al menos `GEMINI_API_KEY`, `OWNER_NUMBER` y `ADMIN_NUMBERS`.
Todos los ajustes disponibles están en `.env.example`.

## Ejecución

```bash
npm start
```

En el primer arranque se imprimirá un código QR en la terminal: escanéalo desde
WhatsApp del número del bot (*Dispositivos vinculados → Vincular un dispositivo*).
La sesión queda guardada en `sessions/`; en arranques siguientes no pide QR.
Si la sesión vence o se cierra (logout), borra `sessions/` y vuelve a iniciar.

## Panel de configuración y control

Al iniciar el bot se levanta un panel web local (por defecto en `http://127.0.0.1:3010`)
para administrarlo sin editar archivos a mano. En la consola aparece la URL y el token de
acceso (usa `PANEL_TOKEN` en `.env` o deja que se genere uno aleatorio por sesión).

- **Resumen**: estado de la conexión de WhatsApp, QR para vincular/revincular (también
  visible en el panel), tiempo activo y métricas (interacciones, proveedores, señales
  aprendidas...). Botones para **pausar/reanudar** las respuestas y **reconectar** la sesión.
- **Configuración**: edita las variables más usadas (modo en grupos, intención, anti-flood,
  tiempos de tipeo/envío, administración, modelos de IA...) con validación; se guardan en
  `.env` y se aplican en caliente cuando corresponde. Los secretos (API key) nunca se
  muestran.
- **Proveedores**: lista los proveedores registrados y permite aprobarlos como ⭐ Pro o
  retirarlos, avisándoles por DM.
- **Aprendizaje**: muestra las señales implícitas acumuladas (`must_respond`,
  `wait_for_human`, `suppress`) y permite limpiarlas.
- **Interacciones** y **Registros**: últimas conversaciones atendidas y logs en vivo del bot.

Variables: `PANEL_ENABLED` (1/0), `PANEL_HOST` (por defecto `127.0.0.1`), `PANEL_PORT`
(por defecto `3010`) y `PANEL_TOKEN`. El panel exige el token en todas las rutas `/api/*`.

## Interacción por intención (sin comandos)

Escríbele al bot como le escribirías a un colega; infiere la intención del mensaje:

- «¿Qué diferencial debo usar en un circuito de enchufes?» → respuesta técnica (RAG RIC).
- «Necesito un electricista en Valparaíso» → recomienda un proveedor verificado (contacto por DM).
- «Ofrezco servicios de instalación de tableros» → lo guía por DM para registrarse como proveedor.
- «Muéstrame los proveedores de energía solar en Biobío» → lista verificados (por DM en grupos).
- «¿Cuántos voltios tengo?», «Muéstrame mi perfil», «¿Quiénes lideran el ranking?».
- «Quiero registrarme como proveedor» → inicia el registro guiado por DM.

En grupos (`GROUP_REPLY_MODE=intent` por defecto) responde solo cuando detecta una intención
que necesita al asistente; ignora saludos, charla, temas ajenos y conversación entre
miembros, con anti-flood (`INTENT_USER_COOLDOWN_MS`, `INTENT_MAX_PER_CHAT`, `INTENT_WINDOW_MS`)
y umbral de confianza (`INTENT_MIN_CONFIDENCE`). También funcionan la mención (`@INSE AI`),
responder a un mensaje del bot y los comandos clásicos (`GROUP_REPLY_MODE=mention` los exige).
Por DM siempre responde. Si `GEMINI_API_KEY` no está configurada, se usa el clasificador
heurístico local.

## Comandos opcionales

| Comando | Descripción |
| --- | --- |
| `!menu` / `!ayuda` | Lista de ayuda. |
| `!perfil` | Tu perfil profesional y reputación. |
| `!voltios` / `!reputacion` | Tus Voltios, rango y puntaje de autoridad. |
| `!rank` | Ranking de especialistas de la comunidad. |
| `!proveedores [categoría] [región]` | Proveedores verificados (contactos solo por DM). |
| `!registrar` | Registrar/actualizar tu ficha de proveedor por DM. |
| `!aprobar <ID>` | *(admin)* Otorga el distintivo ⭐ Proveedor Pro. |
| `!rechazar <ID>` | *(admin)* Retira un proveedor del directorio. |
| `!pendientes` | *(admin)* Proveedores pendientes de verificación. |
| `!estado` | *(admin)* Estadísticas del bot. |

## Estructura del proyecto

| Archivo | Rol |
| --- | --- |
| `index.js` | Orquestador Baileys: listeners, moderación, onboarding, flujos, comandos, investigación. |
| `database.js` | Capa SQLite (backend `sqlite3` o `node:sqlite`): interacciones, conocimiento, proveedores, reputación, perfiles. |
| `gemini.js` | Motor de inteligencia: RAG técnico, enrutador de intención, clasificación, matchmaking, investigación web, automejora. |
| `security.js` | Prompt inmutable, anti-injection, control temático, intención en lenguaje natural, moderación de enlaces, redacción de secretos. |
| `specialties.js` | Perfiles de especialidad/dominio de negocio (sec por defecto, cocina de ejemplo) usados por multi-account. |
| `context.js` | Seguimiento de hilos/contextos por chat: similitud de tema y cierre por inactividad/desinterés. |
| `accounts.js` | Gestor de cuentas multi-account: carga `accounts.json`, crea un bot por cuenta con su propia sesión Baileys, DB SQLite y especialidad. |
| `panel.js` | Servidor y API del panel local de configuración y control (estado, QR, `.env`, proveedores, aprendizaje, logs, selección de cuenta activa). |
| `panel-ui.html` | Interfaz web del panel (vanilla JS, sin build). |
| `test/smoke.js` | Pruebas de humo sin red ni WhatsApp (seguridad, base de datos, IA simulada, orquestador, panel, multi-account y especialidades). |

## Multi-account y especialidades (v1.5.0)

INSE AI puede ejecutar varias cuentas de WhatsApp en el mismo proceso. Cada cuenta es
independiente y tiene:

- Su propia sesión de autenticación de Baileys (`sessions/<id>/`).
- Su propia base de datos SQLite (`data/<id>.db`).
- Su propia especialidad (perfil de dominio): identidad inmutable, tema permitido y
  prohibido, categorías, regiones, dominios de enlaces permitidos, patrones de proveedor,
  textos de bienvenida/help/onboarding.

Las cuentas se definen en `accounts.json` (ver `accounts.json.example`). Cada una indica su
`id`, `specialty` (ver `specialties.js`), `botName`, números de administrador, grupos
permitidos y modo de respuesta. Si no existe `accounts.json`, se usa una cuenta por defecto
construida desde `.env` (`SPECIALTY=sec`, `ACCOUNT_ID=default`), que conserva el
comportamiento actual de un solo bot.

El panel de control lista las cuentas (`/api/accounts`) y permite seleccionar cuál opera
(`/api/accounts/:id/select`); el estado y los controles del panel se aplican a la cuenta
activa.

Perfiles incluidos:

- **`sec`** (por defecto): INSE AI, instalaciones eléctricas, normativa SEC y Pliegos RIC
  de Chile. Tema permitido: electricidad/SEC/RIC. Identidad inmutable "INSE AI (Chile)".
- **`cocina`** (ejemplo de adaptación): CocinaChat, recetas y comida en Chile. Tema
  permitido: cocina/recetas/alimentos; la electricidad queda como fuera de tema. Demuestra
  que el chatbot puede cambiar de rubro respetando las mismas reglas de comportamiento
  (moderación, proveedor solo por DM, cierre inferido por el modelo, enrutador de intención,
  aprendizaje, panel).

El perfil activo de cada cuenta se indica con `SPECIALTY` en `.env` o con `specialty` en
`accounts.json`. Las funciones de inteligencia (`gemini.js`) y de seguridad (`security.js`)
aceptan la especialidad para adaptar prompts y clasificación sin romper el perfil SEC por
defecto.

## Pruebas

```bash
npm test
```

Las pruebas usan un WhatsApp simulado y un cliente de IA simulado; no consumen créditos
ni requieren `GEMINI_API_KEY`.

## Solución de problemas

- **No instala `sqlite3`** (p. ej. Windows ARM64 sin SDK): es una dependencia opcional;
  el bot usa automáticamente `node:sqlite` de Node 22+.
- **No responde consultas técnicas**: revisa que `GEMINI_API_KEY` sea válida en `.env`.
- **Error 404 de modelo**: `GEMINI_MODEL` apunta a un modelo retirado; deja el default
  (`gemini-3.6-flash`) o actualiza el valor (ver `.env.example`). El bot reintenta con
  `GEMINI_FALLBACK_MODEL` automáticamente.
- **Sube `npm` con Baileys 7**: es ESM-only; `index.js` lo carga con `import()` dinámico
  desde CommonJS, no lo cambies a `require()`.
- **No puede borrar mensajes en grupos**: haz administrador del grupo al número del bot.
- **El QR no aparece**: revisa `LOG_LEVEL` y que `sessions/` sea escribible.
