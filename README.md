# api

`api` arma APIs REST sobre Express a partir de módulos declarativos, modelos de `seq`, validaciones, IAM, auditoría, OpenAPI/Postman y apps estáticas. También incluye un cliente para navegador y Node con caché local, operaciones pendientes, sincronización incremental por `changes` y notificaciones por SSE.

## Instalacion

Todas las entradas publicas (`api/client`, `api/server`, `api/vue`, `api/cli` y `api/log/viewer`) exportan `version`, tomada del `package.json` de api durante el build de Rollup:

```js
import { version } from "api/client";

console.log(version);
```

Es la version instalada de la libreria `api`, no la del proyecto consumidor. Los bundles incluyen el valor como una constante y no necesitan leer `package.json` en el navegador. Incluye declaraciones TypeScript.

Para usar solamente `api/client`:

```bash
npm install api
```

Las dependencias directas son `yep` e `idb-keyval`. Las dependencias del servidor son peers opcionales y se instalan explicitamente al usar `api/server`:

```bash
npm install api express adm-zip github:acmepy/seq github:acmepy/iam
```

`vue`, `logger`, `compression`, `cors`, `express-rate-limit` y `helmet` tambien son peers opcionales: instala los que utilice tu aplicacion. Si falta una dependencia importada por una entrada, Node informa `ERR_MODULE_NOT_FOUND`.

Para desarrollar este repositorio (incluye las dependencias de desarrollo):

```bash
npm install
```

La distribucion incluye `dist` precompilado. La instalacion como dependencia Git usa esos archivos y no ejecuta compilacion ni pruebas de api-kit. Para regenerarlos en el repositorio antes de subir o publicar una version:

```bash
npm run compile
```

`compile` ejecuta las pruebas y Rollup; `compile:min` genera el cliente minificado. `npm pack` no compila automaticamente: los archivos de `dist` deben estar actualizados y versionados.

Para correr el ejemplo:

```bash
npm run dev
```

El server queda en `http://localhost:3000`:

- `http://localhost:3000/basic`: ejemplo simple que usa `fetch` directo.
- `http://localhost:3000/client`: ejemplo con `api/client`, cache local, pending, push, changes y SSE.
- `http://localhost:3000/api`: API generada.
- `http://localhost:3000/api/openapi.json`: OpenAPI.
- `http://localhost:3000/api/schema.json`: manifiesto de servicios y schemas para el cliente.
- `http://localhost:3000/api/postman.json`: coleccion Postman.
- `http://localhost:3000/installers-example/`: login y enlaces protegidos para descargar el APK y su metadata con `?token=...`. Instrucciones en `example/installers/README.md`.

Usuario del ejemplo:

```txt
admin / 1234
```

## Entradas del paquete

El paquete se importa por subpath explicito:

```js
import { createApi } from "api/server";
import { createApiClient } from "api/client";
import { createApiVue } from "api/vue";
import { createLogViewer } from "api/log/viewer";
```

Usa un subpath explícito para importar el paquete. El subpath `api/cli` exporta `version`; su función `runApiKitCli()` lanza un error de operación sin implementar.

## Mapa del proyecto

| Área | Ubicación | Responsabilidad |
| --- | --- | --- |
| Servidor y configuración | [`src/server/api.js`](src/server/api.js), [`config`](src/server/config), [`loaders`](src/server/loaders) | `createApi` carga los módulos y monta sus rutas en Express. |
| Recursos y operaciones | [`src/server/base`](src/server/base), [`import`](src/server/import), [`export`](src/server/export) | Modelos, servicios y rutas de recursos, incluido CRUD, maestro-detalle, importación y exportación. |
| HTTP y contexto | [`src/server/http`](src/server/http), [`context`](src/server/context), [`errors`](src/server/errors), [`logger`](src/server/logger), [`utils`](src/server/utils) | Respuestas, errores, contexto por petición, tenant, registros y utilidades del servidor. |
| Integraciones del servidor | [`src/server/install`](src/server/install), [`schema`](src/server/schema) | IAM, auditoría y SSE, middleware HTTP, archivos estáticos, distribuciones de apps y documentos generados desde el registro de rutas. |
| Cliente | [`src/client`](src/client), [`services`](src/client/services), [`adapters`](src/client/adapters) | Peticiones HTTP, descubrimiento por schema, sesión, caché y cola de pendientes. |
| Vue | [`src/vue`](src/vue) | Plugin y composables para conectar el cliente, sus servicios y los formularios. |
| Logs | [`src/log/core`](src/log/core), [`src/log/viewer`](src/log/viewer) | Lectura y parseo compartidos. Router Express e interfaz web del visor. |
| CLI | [`src/cli`](src/cli) | Entrypoint reservado, con exportación de versión. |
| Distribución | [`package.json`](package.json), [`rollup.config.js`](rollup.config.js), [`types`](types), [`dist`](dist) | Entradas públicas, configuración de build, declaraciones TypeScript y bundles publicados. |
| Ejemplos y pruebas | [`example`](example), [`tests`](tests), [`docs`](docs) | Aplicaciones de ejemplo, suite automatizada y documentación técnica del repositorio. |

Las rutas de recursos pasan la consulta al servicio, que valida los filtros y consulta el modelo de `seq`. El mismo registro de rutas alimenta los documentos Schema, OpenAPI y Postman. El cliente usa `schema.json` para descubrir los servicios.

## Archivos de actualizacion de apps

`updates` esta deshabilitado por defecto. Permite servir directorios independientes para Android, Electron u otras apps:

```js
const api = await createApi({
  seq,
  baseDir: process.cwd(),
  auth: { secret: process.env.JWT_SECRET, strategies: ["bearer", "basic"] },
  updates: {
    enabled: true,
    mounts: [
      {
        mountPath: "/actualizaciones/android",
        root: "./data/actualizaciones/android",
        index: true,
        upload: true,
        android: { metadata: "output-metadata.json", apk: "app-debug.apk" },
      },
      { mountPath: "/actualizaciones/electron", root: "./data/actualizaciones/electron", index: true },
    ],
  },
});
```

`root` se resuelve respecto de `baseDir`. `mountPath` es independiente de `basePath`: por ejemplo, un APK se descarga desde `/actualizaciones/android/app.apk`. Se admiten GET, HEAD y descargas parciales. Con `index: true`, cada directorio muestra un listado de archivos y subdirectorios; por defecto no hay listado. Las rutas no tienen fallback de SPA.

Por defecto, los montajes requieren autenticacion mediante las estrategias configuradas en `auth` (por ejemplo, Bearer o Basic), tanto para listar como para descargar archivos. No requieren permisos adicionales de recursos. Sin credenciales validas, o sin `auth` configurado, responden `401`. Los enlaces del indice no incluyen tokens: un cliente Bearer debe enviar el encabezado `Authorization` en cada descarga; con Basic, el navegador puede reutilizar las credenciales. Este modulo solo sirve archivos; no interpreta versiones ni protocolos de actualizacion.

Para permitir descargas desde navegadores sin autenticacion, configura `auth: false` en el montaje:

```js
{
  mountPath: "/installers/android",
  root: "./installers/android",
  auth: false,
  index: true,
  upload: true,
  android: { metadata: "output-metadata.json", apk: "app-debug.apk" },
}
```

Esto hace publicos el listado, los archivos (incluida la metadata), HEAD, las descargas parciales y los assets de la pagina. Funciona tambien sin configurar IAM para esas lecturas. La pagina y el POST de `/upload` siguen exigiendo autenticacion, aunque el montaje tenga `auth: false`; sin IAM responden `401`. OpenAPI distingue las operaciones publicas de la subida protegida. Omitir `auth` o usar `auth: true` conserva el comportamiento autenticado. Esta opcion permite descargar desde el navegador; los metodos Android de client/Vue mantienen su uso de la sesion del cliente.

Para permitir una descarga protegida desde un enlace del navegador, configura `auth: true` y `tokenInQuery: true` en el montaje:

```js
{
  mountPath: "/installers/android",
  root: "./installers/android",
  auth: true,
  tokenInQuery: true,
  android: { metadata: "output-metadata.json", apk: "app-debug.apk" },
}
```

El enlace puede ser `/installers/android/app-debug.apk?token=TOKEN`. Requiere IAM con soporte de `tokenInQuery`. La opcion esta deshabilitada por defecto y habilita el parametro solo para GET/HEAD de lectura del montaje, incluida la metadata y las descargas parciales. La validacion se delega a IAM: verifica expiracion y sesion activa, respeta las estrategias configuradas y da prioridad a `Authorization` aunque su valor sea invalido. No habilita tokens por query en las rutas normales de la API ni en la pagina o POST de `/upload`. Si `auth: false`, el montaje sigue siendo publico.

OpenAPI publica la alternativa como un esquema `queryToken` (`apiKey`, query, nombre `token`) en las operaciones de lectura habilitadas. Los logs de api-kit ocultan `token` en URLs de solicitudes, errores y otros valores registrados, incluso si el nombre esta codificado o repetido; esto no altera la peticion. El navegador y el proxy pueden conservar la URL original. Cada peticion necesita sus credenciales: los enlaces del indice y sus assets no propagan automaticamente el parametro de la pagina.

Con `upload: true`, `GET /actualizaciones/android/upload` muestra el formulario y `POST` en esa misma URL recibe `multipart/form-data` con exactamente dos archivos: `apk` y `json`. La subida tambien requiere autenticacion, sin permisos adicionales. Por defecto esta deshabilitada. El formulario usa las credenciales Basic del navegador; para Bearer se envia `Authorization` desde el cliente que realiza la peticion.

Las paginas estan incluidas en el paquete: `src/server/install/assets/updates-index.html` y `updates-upload.html`, copiadas a `dist/assets` al compilar. El indice de descarga se sirve en el montaje con `index: true` y el formulario en `/upload` con `upload: true`. No es necesario copiar HTML al directorio de los APK ni utilizar los archivos de `example/installers`.

Ambas paginas comparten Bootstrap local y la hoja de estilos del visor de logs: tema oscuro, colores, tipografia compacta y cards. Los CSS y el script del formulario se sirven bajo `<mountPath>/assets`, tambien con autenticacion y sin depender de un CDN.

Las rutas de metadata, descarga y subida se registran en OpenAPI con su autenticacion, respuesta JSON/binaria y formulario multipart. `schema.json` incluye una seccion `updates` con los montajes y sus operaciones; no se tratan como servicios de datos ni generan precargas de APK. Para Android, declara `android: { metadata, apk }` con los nombres de ambos archivos. La subida acepta cualquier nombre seguro con extension .apk/.json y conserva los nombres originales. Solo reemplaza archivos con el mismo nombre; permite alojar APK y metadata de aplicaciones distintas en un mismo montaje. La configuracion android sigue definiendo las URLs de descubrimiento, sin cambiarse al subir archivos. La respuesta devuelve los nombres publicados.

Client y Vue descubren los montajes Android mediante el manifiesto de `schema`:

```js
const disponible = await client.checkAndroidUpdate({
  updater: ApkUpdater,
});

if (disponible) {
  await client.downloadAndroidUpdate({
    updater: ApkUpdater,
    downloadOptions: { onDownloadProgress: console.log },
  });
  await ApkUpdater.install(); // La app decide cuando abrir el instalador.
}
// Con Vue: api.checkAndroidUpdate(...) y api.downloadAndroidUpdate(...).
```

Requiere `schema` habilitado en el servidor y una sesion con token. Recibe el plugin ya disponible en la app, sin instalarlo como dependencia de api-kit. `checkAndroidUpdate()` espera `updater.getInstalledVersion()`, descarga la metadata con el token y sin cache HTTP, y devuelve `true` cuando `elements[0].versionCode` es mayor a `installed.version.code`. Ambos codigos deben ser enteros no negativos. `downloadAndroidUpdate()` llama a `updater.download()` con la URL descubierta y el token actual en `authorization`, y devuelve el resultado del plugin. No es necesario construir URLs ni enviar manualmente el token. Los errores se propagan; no se convierten en `false`.

Si existe mas de un montaje Android, ambos metodos requieren `mountPath`, por ejemplo `{ updater: ApkUpdater, mountPath: "/actualizaciones/android" }`. Sin montajes o con una seleccion ambigua se genera un error. La instalacion y su confirmacion quedan a cargo de la app.

La descarga tiene un timeout total de 2 minutos (no se reinicia con el progreso). Al vencer, llama a `updater.stop()` y rechaza con `code: "DOWNLOAD_TIMEOUT"`, tambien desde Vue. El plugin recibido debe exponer `download()` y `stop()`. Si la descarga termina o falla antes, se cancela el temporizador. Si `stop()` falla o no responde, igualmente se informa el timeout; no se confirma que el proceso nativo haya podido detenerse.

Para diagnosticar la descarga, activa `logging: true` en `createApiClient()` (o un objeto con metodo `log`). Las entradas `android.download` incluyen un `downloadId`, ruta, duracion, inicio, progreso (como maximo una vez por segundo, ademas del 100%), resultado, error nativo con stack, timeout y resultado de `stop()`. No se registran las opciones de autorizacion ni el resultado completo del plugin; el token actual se oculta si aparece en el mensaje o stack del error. El callback `onDownloadProgress` de la app sigue recibiendo todos los eventos.

En el servidor, usando el `logging` de `createApi()`, las entradas `updates.download` registran solicitudes de APK, metodo, IP, `Range`/`If-Range`, estado HTTP, duracion, `Content-Length`, `Content-Range` y `txId`. Distinguen finalizacion, error e interrupcion de la conexion, incluidos rechazos de autenticacion. La finalizacion indica que el servidor termino de enviar la respuesta; no confirma que Android haya guardado o instalado el APK. `Content-Length` es la longitud anunciada, no una medicion de bytes recibidos por el dispositivo. Los logs de ambos lados se relacionan por ruta y hora; el `downloadId` del plugin no se envia como `txId` HTTP.

Se admiten hasta 100 MiB por peticion. Se validan extensiones `.apk`/`.json`, nombres simples y metadata JSON de tipo objeto antes de escribir archivos. No se verifica la firma ni el contenido binario del APK. Los archivos conservan siempre su nombre y reemplazan solamente los existentes con ese mismo nombre: por ejemplo, `app-debug.apk` y `output-metadata.json`. Primero se escriben ambos en un directorio temporal y luego se publica el APK seguido del JSON. La publicacion de ambos archivos no constituye una transaccion atomica. Responde `{ ok: true, data: { apk: "app-debug.apk", json: "output-metadata.json" } }`.

En los logs de descarga, `remoteAddress` muestra la IP de la conexion y `forwardedFor` el encabezado `X-Forwarded-For` recibido. `ip` es la direccion resuelta por Express segun `trustProxy`; las IPv4 mapeadas se muestran sin `::ffff:`. Sin ese encabezado, `trustProxy` no puede recuperar una IP original que no llega al servidor. La configuracion se aplica antes de crear el contexto, para que auditoria y logs resuelvan la misma IP.

## Visor de logs

El import `api/log-viewer` está obsoleto y emite una advertencia de Node.js. Migra a `api/log/viewer`.

El visor es un middleware independiente de IAM, seq y de la configuracion de `createApi`. La interfaz utiliza Bootstrap 5.3.8 servido localmente y conserva la paleta oscura del visor. Las paginas estan en `src/log/viewer/assets/log-index.html` y `log-view.html`, con estilos propios en `viewer.css`. El build copia estos archivos y el CSS y la licencia de Bootstrap a `dist/assets`; el visor no necesita un CDN ni instalar Bootstrap en produccion. Se puede importar desde `api/log/viewer` o `api/server`:

```js
import express from "express";
import { createLogViewer } from "api/log/viewer";

const app = express();
app.use("/logs", createLogViewer({
  directory: "./log",
  pageSize: 200,
}));
```

`/logs/` lista los archivos `.log` del directorio; al abrir uno se muestra el visor con filtros combinables por nivel, origen y `txId`. El filtro de transaccion compara el identificador completo, sin distinguir mayusculas. Hacer clic en un `txId` aplica ese filtro; se puede copiar el identificador, expandir el texto original y exportar las entradas de la pagina actual. Los filtros permanecen en la URL para compartir la consulta.

El resumen muestra la cantidad de entradas de cada nivel en todo el archivo, incluidos ERROR, INFO y TRACE; hacer clic en un contador aplica o quita ese filtro. Los totales no cambian con los filtros ni con la paginacion. La barra lateral lista los txId por su ultima aparicion, con cantidad de entradas e indicador de errores (ERROR o FATAL). Permite buscar por parte del identificador, mostrar solo transacciones con errores y seleccionar una para aplicar el filtro exacto. La lista muestra inicialmente 100 transacciones y permite cargar mas. Las entradas sin txId se contabilizan aparte. En movil, la barra lateral se presenta como un panel desplegable.

El parser usa regex para entradas como `[2026-10-20 11:38:52] [ERROR] [api] [http.error] ...`. Reconoce UUID suelto o entre corchetes y el campo `"txId"` dentro de JSON. El origen es el primer bloque, por ejemplo `api` o `IAM`; el segundo, como `request`, se muestra como detalle. Agrupa stack traces y continuaciones con su entrada anterior, y conserva el texto sin formato. Las entradas sin txId no se atribuyen a otra transaccion por proximidad.

La lectura se hace en streaming, con paginas de hasta 500 entradas y orden desde las mas recientes. `pageSize` vale 200 por defecto. `directory` es obligatorio y se resuelve desde el directorio de trabajo. Para otro formato se puede proporcionar `parseLine(line)`, que devuelve `{ timestamp, level, source, scope, txId, message }` o `null` si la linea continua la entrada anterior. Tambien se exporta `parseLogLine` para reutilizar el parser predeterminado.

El host aplica su autenticacion y permisos antes de montar este router; eso protege tanto las paginas como los endpoints y assets del visor. El middleware solo permite leer archivos dentro del directorio configurado y muestra el contenido como texto.

Para probarlo con el archivo de `log/` de este repositorio:

```bash
npm run dev:logs
```

Abre `http://127.0.0.1:3001/logs/`. El ejemplo escucha solo en localhost; el puerto se puede elegir con `LOG_VIEWER_PORT`.

## Diagnósticos

Activa `diagnostics` en `createApi` con autenticación IAM. Todos los endpoints usan el `basePath` de la API.

```js
const api = await createApi({
  seq,
  auth,
  basePath: "/api",
  audit: true,
  diagnostics: {
    audit: true,
    logs: { directory: "./log", maxFiles: 8, maxEntries: 100 },
    storage: { directory: "./log/diagnostics", maxFiles: 8, maxBytes: 4 * 1024 * 1024 },
    checks: {
      printer: {
        description: "Estado de la impresora",
        permission: "pos.printer.read",
        check: async ({ userId, tenantId, signal }) => {
          const ready = await printerIsReady({ userId, tenantId, signal });
          return { status: ready ? "healthy" : "unhealthy" };
        },
      },
    },
  },
});
```

`printerIsReady` la implementa la aplicación. Cada comprobación devuelve un estado y, opcionalmente, un código. Los estados admitidos son `healthy`, `degraded`, `unhealthy` y `unknown`. El tiempo de espera predeterminado es de 1500 ms. Los diagnósticos de sistema, base de datos y sesión se pueden desactivar individualmente.

| Operación | Permiso IAM |
| --- | --- |
| `GET /diagnostics` y `POST /diagnostics/snapshot` | `diagnostics.summary.read` |
| `GET /diagnostics/system` y `GET /diagnostics/version` | `diagnostics.system.read` |
| `GET /diagnostics/database` | `diagnostics.database.read` |
| `GET /diagnostics/session` | `diagnostics.session.read` |
| `GET /diagnostics/permissions?permission=ventas.create` | `diagnostics.permissions.read` |
| `GET /diagnostics/tx/:txId` y `GET /diagnostics/errors` | `diagnostics.transactions.read` |
| `GET /diagnostics/tx/:txId/snapshot` | `diagnostics.summary.read` y `diagnostics.transactions.read`. Cada sección se filtra por los permisos vigentes. |
| `GET /diagnostics/tx/:txId/logs` | `diagnostics.logs.read` y `diagnostics.transactions.read` |
| `GET /diagnostics/tx/:txId/audit` | `diagnostics.audit.read` y `diagnostics.transactions.read` |
| `GET /diagnostics/checks` y `GET /diagnostics/services` | `diagnostics.checks.read`. El listado se filtra por los permisos de cada comprobación. |
| `GET /diagnostics/checks/:name` | `diagnostics.checks.read` y el permiso de la comprobación. |

Con diagnósticos activos, API Kit genera el `txId` en el servidor y lo envía en `X-Transaction-Id`. El cliente lo expone en `ApiClientError.txId` cuando lo recibe en el error o en el encabezado. Para leer el encabezado desde otro origen en un navegador, inclúyelo en `cors.exposedHeaders`.

Los errores HTTP de peticiones autenticadas se escriben en archivos de texto JSONL al finalizar la respuesta. Por defecto, API Kit crea `./log/diagnostics` bajo `baseDir` y rota hasta ocho archivos de 4 MiB cada uno. Usa un directorio de escritura por instancia y monta almacenamiento persistente si necesitas conservar el diagnóstico tras reemplazar el contenedor. Mantén ese directorio fuera de las rutas estáticas y limita el acceso directo a sus archivos.

Los archivos conservan las referencias después de reiniciar, hasta que se recicla el segmento que las contiene. Las peticiones recientes también están en una caché local de hasta 24 horas y `maxTransactions` entradas (2000 de forma predeterminada). Una petición exitosa se escribe en el archivo al tomar un snapshot con su referencia.

La escritura del error ocurre en segundo plano. Si falla, la respuesta y su `txId` ya se han enviado y el resumen sigue disponible en la caché de esa instancia mientras dure su retención. La persistencia de diagnósticos usa el sistema de archivos. IAM y las consultas de auditoría conservan sus dependencias de base de datos. Las instalaciones con la tabla `diagnostic_requests` de la implementación anterior conservan esos datos en la tabla existente.

Un usuario puede consultar sus propias peticiones. El permiso adicional `diagnostics.transactions.readAny` permite consultar peticiones de otros usuarios de su misma empresa cuando hay separación por tenant.

La consulta de logs recorre archivos `.log` rotados dentro de los límites configurados. Devuelve fecha, nivel, origen, evento y duración cuando están disponibles. Los mensajes originales y las trazas de pila quedan en el visor de logs. La auditoría requiere habilitar `audit` también en la API y devuelve metadatos de los cambios.

Al crear el ticket, llama a `POST /diagnostics/snapshot` con `{ "txId": "...", "include": ["session", "transaction", "logs"] }`. Cada sección requiere su permiso. Con `txId` se requiere también el permiso de transacciones y API Kit intenta guardar el snapshot en el archivo. El campo `stored` indica si pudo hacerlo. El contenido de la respuesta queda disponible para el ticket incluso cuando `stored` es `false`. La sesión capturada corresponde a la petición original. Sin `txId`, el informe se devuelve en la respuesta.

El servicio de soporte guarda el identificador de la instalación, el `txId` y una copia del snapshot en la misma transacción que crea el ticket. `GET /diagnostics/tx/:txId/snapshot` recupera el último snapshot local mientras su segmento siga disponible, incluso si los logs de la aplicación ya rotaron. La consulta de sistema incluye el estado de la base de datos cuando el usuario tiene permiso para consultarla.

`await client.diagnostics()` genera un informe local que funciona sin conexión. Incluye información de la aplicación, estado de la conexión y de la sesión, y conteos de sincronización por servicio. Excluye el token y el contenido de los registros pendientes.

## Server Basico

```js
import { createApi } from "api/server";
import { Seq, SQLiteAdapter } from "seq";

const adapter = new SQLiteAdapter({
  database: "./data/app.sqlite",
  naming: {
    tables: "snake_case",
    columns: "snake_case",
  },
});

const seq = new Seq({ adapter, logging: false });
const iamAdapter = new SeqAdapter({ seq });

createLogger({ name: "[api]", displayConsole: true, level: LEVELS.INFO });

const api = await createApi({
  seq,
  basePath: "/api",
  modules: "./example/modules.js",
  auth: {
    adapter: iamAdapter,
    secret: process.env.IAM_SECRET,
    strategies: ["bearer", "basic"],
    tokenExpiresIn: process.env.IAM_TOKEN_EXPIRES_IN || "1h",
  },
  audit: true,
  openapi: true,
  schema: true,
  postman: true,
  logging: logger,
});

await seq.authenticate();
await seq.sync();

api.app.listen(3000);
```

Para incluir el `txId` de la peticion en los logs de `seq`, importa `getContext` de `api/server` y pasalo al construir el ORM junto con su logger:

```js
import { getContext } from "api/server";

const seq = new Seq({ adapter, logging: logger, getContext });
```

Esto requiere una version de `seq` que implemente la opcion `getContext`. El identificador se consulta al emitir cada log y se agrega como JSON al final del mensaje, compatible con el visor de logs. Fuera de una peticion, como durante `seq.sync()` al iniciar, no se agrega un `txId`. `createApi()` no modifica la configuracion de logging de la instancia de `seq` recibida.

El contexto de peticion no depende de Express. `createApi()` lo inicializa en su middleware con el `txId`, la IP, la URL original que usan los enlaces de paginacion y la auditoria; despues de autenticar agrega `user`, `session` y `tenantId`. `runWithContext(context, callback)` ejecuta un callback dentro de ese contexto y devuelve su resultado, de modo que cualquier integracion puede establecerlo. Fuera de una peticion `getContext()` devuelve `null`.

`createApi()` devuelve:

- `app`: instancia Express.
- `router`: router principal montado.
- `errorHandler`: middleware de errores.
- `modules`, `models`, `services`, `schemas`: mapas internos generados.
- `routes`: registro de rutas.
- `events`: `EventEmitter` de audit.
- `audit.sseClients()`: lista basica de clientes SSE activos.
- `auth`: contexto IAM, si auth esta habilitado.
- `close()`: limpia listeners internos.

Si pasas `app`, `api` usa tu instancia Express. Si no, crea una. `json` esta activo por defecto y monta `express.json()`.

## Seq

`api` usa `seq` como ORM. La configuracion de naming pertenece al adapter de `seq`, no a `createApi`.

```js
const adapter = new SQLiteAdapter({
  database: ":memory:",
  naming: {
    tables: "snake_case",
    columns: "snake_case",
  },
});

const seq = new Seq({ adapter, logging: false });
```

Los modelos creados desde modulos declarativos se registran en `seq`, se sincronizan con `seq.sync()` y se usan para generar CRUD, schemas, audit y relaciones maestro-detalle.

## IAM

La autenticacion se delega a `iam`. Con `auth` habilitado, `api` registra bajo `basePath`:

- `POST /login`
- `GET /session`
- `POST /logout`

Con `basePath: "/api"`, quedan como:

```http
POST /api/login
GET /api/session
POST /api/logout
```

Configuracion tipica:

```js
auth: {
  secret: process.env.IAM_SECRET,
  strategies: ["bearer", "basic"],
  tokenExpiresIn: process.env.IAM_TOKEN_EXPIRES_IN || "1h",
}
```

`IAM_SECRET` es obligatorio cuando `auth` esta habilitado. `tokenExpiresIn` controla la vigencia del Bearer JWT. Las rutas protegidas usan permisos generados por ruta, por ejemplo `clientes.list`, `clientes.create` o `audit.sse`.

## Tenants

Requiere IAM con soporte de tenants y Seq 1.4.1. El soporte es opcional. `createApi({ tenant: true })` usa el atributo `tenantId`; para otro nombre usa `tenant: { attribute: "codEmpresa" }`. El tipo de la columna de auditoria es `integer` por defecto; se puede indicar `type` y, para strings, `maxLength`. Debe coincidir con el tipo del identificador autenticado en IAM.

```js
import { createApi, getContext } from "api/server";
import { Seq } from "seq";

const seq = new Seq({
  adapter,
  getContext,
  tenant: { attribute: "codEmpresa" },
});

const api = await createApi({
  seq,
  basePath: "/api",
  tenant: { attribute: "codEmpresa" },
  auth: { secret: process.env.JWT_SECRET },
  audit: true,
  schema: true,
  modules: [{
    name: "facturas",
    modelName: "Factura",
    tenant: true,
    attributes: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      codEmpresa: { type: "integer", allowNull: false },
      descripcion: { type: "string", allowNull: false },
    },
  }],
});

await seq.authenticate();
await seq.init();
await seq.sync();
```

Cada recurso protegido declara `tenant: true` para el atributo configurado en `createApi`, o `tenant: { attribute: "empresaId" }` para otro atributo. Debe existir en `attributes`; tambien se aplica a los recursos de detalle. Los recursos sin tenant o con `tenant: false` siguen siendo globales. El aislamiento de consultas y escrituras lo realiza Seq.

IAM permanece global. Su adaptador creado por api-kit recibe `tenant: true`; si proporcionas uno propio, debes habilitarlo al construirlo, por ejemplo `new SeqAdapter({ seq, tenant: true })`. IAM toma el tenant activo de `sessions.tenantId`, valida que este activo y asignado al usuario y lo coloca en `getContext().tenantId`. No se toma de headers. Hay que migrar las tablas existentes y configurar `tenants`, `usersTenants` y el tenant predeterminado del usuario antes del login; api-kit no concede asignaciones ni migra datos automaticamente.

Los schemas generados excluyen el atributo de tenant de los datos editables. El servidor comprueba el payload original antes de Yep: enviar otro tenant devuelve un error, incluso en detalles. El cliente descubre el atributo protegido y envia su tenant esperado como parametro de consulta en las peticiones del recurso. Ese parametro es una comprobacion contra la sesion autenticada; no selecciona el tenant. Las rutas directas a un detalle verifican ademas que su maestro sea accesible.

Con tenants habilitados se autentica `schema.json` por defecto, salvo configuracion explicita de `schema.auth`. El usuario necesita los permisos del manifiesto y del recurso, igual que en el resto de endpoints. Falta de contexto, seleccion no autorizada y discrepancias devuelven errores explicitos. No se asume un tenant predeterminado ante un contexto ausente.

La auditoria incorpora el atributo configurado y es un modelo protegido por Seq: `/changes` queda filtrado por tenant. Los eventos se publican despues del commit. SSE filtra cada evento por el tenant fijado al abrir la conexion y cierra la conexion si cambia la seleccion de su sesion, se revoca la asignacion o se desactiva el tenant/usuario/sesion. No reutiliza el contexto del emisor para decidir a quien enviar el evento.

Rutas de IAM expuestas bajo `basePath`:

| Ruta | Cuerpo | Alcance |
| --- | --- | --- |
| `GET /me/tenants` | Ninguno | Tenants activos autorizados. |
| `PATCH /me/tenant` | `{ tenantId }` | Predeterminado del usuario; no cambia sesiones abiertas. |
| `PATCH /session/tenant` | `{ tenantId }` | Activo en la sesion actual. |
| `PATCH /me/options` | `{ options }` | Preferencias del usuario. |
| `PATCH /session/options` | `{ options }` | Preferencias de la sesion. |

Las rutas de opciones tambien estan disponibles sin habilitar tenants. No permiten seleccionar tenant desde `options`.

En el cliente:

```js
await client.getTenants();
await client.setUserTenant(2);             // Solo cambia el predeterminado.
await client.setSessionTenant(2);          // Cambia, limpia caches y descarga.
await client.updateUserOptions({ idioma: "es" });
await client.updateSessionOptions({ tema: "oscuro" });
await client.refreshSession();
```

`setSessionTenant()` rechaza un cambio con `TENANT_PENDING_OPERATIONS` si hay pendientes locales; no los borra ni los envia automaticamente. Primero deben enviarse con `pending.push()` o cancelarse. Para cambiar se detienen ping/SSE y precargas, se cancelan y esperan las operaciones anteriores, se actualiza la sesion en IAM y se limpian caches, metadatos de sincronizacion y servicios. Se descubre de nuevo el manifiesto, se descargan los recursos accesibles y se restablecen changes/SSE segun su configuracion. Las respuestas antiguas no pueden repoblar la nueva cache. Obtiene otra vez los servicios mediante `client.service(nombre)` despues del cambio; las instancias anteriores se rechazan con `SERVICE_REPLACED`.

El cliente comprueba tambien la sesion persistida al arrancar. En navegador, `BroadcastChannel` avisa a las otras instancias que comparten sesion y configuracion, y SSE informa de los cambios realizados desde otras conexiones. Si se detecta un cambio externo con pendientes, devuelve `TENANT_CHANGED_WITH_PENDING`, conserva los datos y bloquea envios hasta restaurar el tenant anterior con `setSessionTenant()`. Cada pendiente conserva `pendingTenantId` como metadato local; no se envia al servidor. Si una descarga falla despues de cambiar la sesion, el error se propaga y los datos del tenant anterior permanecen descartados; puede reintentarse la sincronizacion del nuevo tenant con `syncServices(true)`.

En Vue, `useApi()` expone los mismos metodos y el ref `tenantChanging`, ademas de actualizar `session` y `error`. `useApiService()` obtiene automaticamente la instancia actual del servicio al operar:

```js
const api = useApi();
await api.setSessionTenant(2);
// api.tenantChanging y api.session son refs.
```

Verificado con SQLite real, peticiones HTTP concurrentes, detalles y claves compuestas, auditoria/SSE y pruebas del cliente sobre pendientes, respuestas tardias y conexiones compartidas.

La columna `TIEMPO` del visor muestra milisegundos a partir de `durationMs` en peticiones HTTP, `sqlDurationMs` en SQL y `operationDurationMs` en operaciones de modelo. Tambien reconoce la duracion de los logs HTTP anteriores. Cuando la entrada no incluye una duracion, muestra `—`.

## Logger

`logging` puede ser `false`, `true`, una funcion o un objeto tipo logger. Cuando `auth` esta habilitado, el mismo logger se reenvia a `iam`; se puede sobrescribir solo para autenticacion con `auth.logging`. `api-kit` tambien pasa `getContext` a IAM para que sus logs incluyan el `txId` de la peticion, sin modificar el logger.

```js
const logger = {
  info: (...args) => console.info(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
};

const api = await createApi({
  seq,
  modules,
  logging: logger,
});
```

Con `true`, `api` usa `console`. Con objeto, llama `logger.info`, `logger.warn` y `logger.error` cuando existan.

Los eventos de api-kit se entregan como `logger.info("[API]", txId, json)`: origen, identificador de transaccion y una unica cadena JSON. Sin contexto de peticion, se omite el argumento `txId`. Una funcion de logging recibe `(origen, nivel, ...datos)` con esos mismos datos. Los campos `type` y `txId` tambien permiten filtrar el JSON en el visor. Por ejemplo:

```text
[API] ee05ffeb-433b-4671-8fd7-4b5486e54670 {"type":"request","txId":"ee05ffeb-433b-4671-8fd7-4b5486e54670","ip":"127.0.0.1","method":"GET","path":"/api/recibos","status":200,"durationMs":2.4,"contentLength":100,"userAgent":"api-client"}
```

`request` incluye metodo, ruta, estado HTTP, duracion en milisegundos, IP, cantidad de bytes informada por `Content-Length` y user-agent. `http.error` incluye metodo, ruta, estado y `error` con `name`, `message`, `code`, `errors` y `details` cuando existen; los errores HTTP 500 o superiores tambien incluyen `stack`. Un 404 que llega al final de la respuesta sin pasar por el manejador de errores también genera un evento `http.error` de nivel `warn` con código `NOT_FOUND` y el mismo `txId` del registro `request`. Los mensajes y stacks se serializan con sus saltos de linea escapados. Los eventos SSE utilizan `type: "audit.sse"` y campos con nombre, incluido `sessionId` al abrir la conexion. El visor sigue admitiendo los logs anteriores.

Para registrar un evento propio con el mismo formato:

```js
import { log } from "api/server";
log("info", "recibos.procesado", { reciboId: 123 });
```

## Modulos

`modules` define recursos REST y apps estaticas.

```js
export const modules = [
  {
    mountPath: "/client",
    path: "./example/public/client",
  },
  {
    modelName: "Cliente",
    tableName: "clientes",
    timestamps: true,
    attributes: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      ruc: { type: "string", maxLength: 20, unique: true },
      nombre: { type: "string", maxLength: 100, allowNull: false },
      email: { type: "string", maxLength: 150, allowNull: true, unique: true, email: true },
      activo: { type: "boolean", defaultValue: true },
    },
  },
];
```

Para un recurso `clientes`, se generan:

| Metodo | Path | Accion |
| --- | --- | --- |
| `GET` | `/api/clientes` | Listar |
| `GET` | `/api/clientes/:id` | Obtener por ID |
| `POST` | `/api/clientes` | Crear |
| `PUT` | `/api/clientes/:id` | Actualizar |
| `DELETE` | `/api/clientes/:id` | Eliminar |
| `GET` | `/api/clientes/schema` | Schema |

Los bodies de `POST` y `PUT` se validan con schemas generados desde `attributes`. Los campos no declarados se rechazan.

## Maestro Detalle

El ejemplo incluye `ventas` con detalles `items`.

```js
{
  modelName: "Venta",
  tableName: "ventas",
  timestamps: true,
  attributes: {
    id: { type: "integer", primaryKey: true, autoIncrement: true },
    cliente: { type: "string", allowNull: false },
    fecha: { type: "date", allowNull: false },
    total: { type: "decimal", precision: 12, scale: 2, allowNull: false, defaultValue: 0 },
  },
  details: [
    {
      name: "items",
      foreignKey: "ventaId",
      modelName: "VentaItem",
      tableName: "venta_items",
      attributes: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        ventaId: { type: "integer", allowNull: false, create: false, update: false },
        producto: { type: "string", allowNull: false },
        cantidad: { type: "integer", allowNull: false, min: 1 },
        precio: { type: "decimal", precision: 12, scale: 2, allowNull: false, min: 0 },
      },
    },
  ],
}
```

Al crear o actualizar el maestro puedes enviar los detalles en el mismo body. En una actualización, cada lista de detalles enviada reemplaza la colección completa de esa asociación. Las colecciones que se omiten del body se conservan.

```http
POST /api/ventas
Content-Type: application/json

{
  "cliente": "Ana",
  "fecha": "2026-08-04T12:00:00.000Z",
  "total": 150000,
  "items": [
    { "producto": "Mouse", "cantidad": 1, "precio": 50000 }
  ],
  "cobros": [
    { "medio": "efectivo", "monto": 150000 }
  ]
}
```

Tambien se generan endpoints de detalle:

La creacion maestro/detalle valida cada registro anidado con el schema `create` del detalle, incluidas reglas como `min`, `regexp`, `unique` y validaciones personalizadas. Tambien se validan los detalles nuevos que reemplazan a los anteriores en una actualizacion anidada. La validacion ocurre despues de asignar la FK del maestro y dentro de la misma transaccion; sus valores normalizados se usan al insertar. Si un detalle es invalido, la respuesta es `400` y se revierte toda la operacion, sin conservar una cabecera ni detalles parciales. Las comprobaciones `unique` utilizan esa misma transaccion.

Los errores de cabecera quedan directamente en `errors`, por ejemplo `errors.codMoneda`. En altas y actualizaciones maestro/detalle, los errores de los registros anidados se agrupan por su `modelName`, por ejemplo `errors.RecibosDet.codMoneda`. Yep puede concatenar varios mensajes del mismo campo con ` | `; client, Vue y los pendientes conservan ese mensaje y la agrupacion. La validacion se detiene en el primer registro invalido, sin reunir errores de todas las filas. Las operaciones sobre un detalle individual conservan los campos en la raiz de `errors`. La respuesta y el log HTTP tambien incluyen `details.model` con el modelo que fallo.

```http
POST /api/ventas/1/items
PUT /api/ventas/1/items/1
DELETE /api/ventas/1/items/1
```

Las rutas de detalle admiten una PK simple o una PK compuesta por la FK del maestro y un atributo adicional. En el segundo caso, `:detailId` identifica ese atributo adicional: para `{ codListaPrecio, codArticulo }`, la ruta `/api/listasPrecios/001/detalles/A1` usa ambos campos para actualizar o eliminar. La FK se toma de la ruta al crear y se valida segun el tipo declarado; un codigo de texto como `"001"` conserva sus ceros iniciales y no necesita repetirse en el body. Las rutas de escritura actuales requieren una FK simple y un unico componente identificador del detalle fuera de esa FK.

## Exportacion

Cada recurso tiene `GET /api/:recurso/export?type=json|csv|pdf`. El formato predeterminado es JSON. Se genera un archivo con los mismos filtros, pagina, limite y `maxSize` de `list`, sin recorrer paginas automaticamente. La ruta requiere el permiso `<recurso>.export` cuando hay autenticacion y respeta el tenant de la sesion. Puede desactivarse con `endpoints: { export: false }`.

JSON devuelve un array de registros. CSV se genera en UTF-8 con BOM, comas y filas CRLF; escapa comillas y saltos de linea y protege los textos que pueden interpretarse como formulas. CSV y PDF usan `title` como encabezado, o el nombre del atributo si falta. Las columnas tabulares corresponden a los atributos del modelo; las asociaciones anidadas permanecen disponibles en JSON.

PDF utiliza `pdfmake` como peer opcional (`npm install pdfmake@^0.3.15`); JSON y CSV no requieren esa dependencia. La plantilla base esta en `src/server/export/pdf-template.js`, exportada como `createExportPdfTemplate` desde `api/server`. Incluye cabecera, estilos, tabla dinamica y pie con numero de pagina.

En PDF, los numeros se alinean a la derecha y usan separador de miles y coma decimal (`12.345,60`), respetando `scale`; los enteros se muestran sin decimales. Los anchos son proporcionales a `maxLength`; si falta, se usa la precision numerica o un ancho de referencia. Los booleanos se representan con simbolos vectoriales de verificacion y cruz, con el color predeterminado del PDF.

Cada servicio puede sobrescribir `export()` para restringir o agregar formatos, o solamente `exportJson()`, `exportCsv()` o `exportPdf()`. Estos metodos devuelven `{ body, contentType, filename }`. `exportData(args)` obtiene los registros con los filtros y limites de `list`, y `exportColumns()` devuelve las columnas con sus titulos.

Para ajustar solo la definicion de pdfmake, sobrescribe `exportPdfTemplate(data)`:

```js
import { BaseService } from "api/server";

export default class Facturas extends BaseService {
  exportPdfTemplate(data) {
    const document = super.exportPdfTemplate(data);
    document.header = () => ({
      text: "Facturas", margin: [36, 22, 36, 0], bold: true,
    });
    document.footer = (page, pages) => ({
      text: `${page} / ${pages}`, alignment: "right", margin: [36, 16, 36, 0],
    });
    return document;
  }
}
```

En client y Vue, `export(query)` devuelve `{ blob, filename, contentType }` para descargar o compartir el archivo. Usa la operacion publicada por `schema.json`, con la autenticacion y el tenant del cliente:

```js
const file = await client.service("facturas").export({ type: "pdf", page: 1 });
const csv = await useApiService("facturas").export({ type: "csv" });
```

## Importacion

Cada recurso ofrece importacion de altas en JSON y CSV:

```http
GET /api/productos/import
GET /api/productos/import/template?type=json
GET /api/productos/import/template?type=csv
POST /api/productos/import?type=json&preview=true
POST /api/productos/import?type=json&atomic=true&duplicates=error
```

La pagina HTML permite seleccionar un archivo, asociar columnas con atributos, validar, ver los errores y confirmar. Es una pagina estatica publica; las solicitudes de plantilla, vista previa y confirmacion usan el permiso `productos.import` y la autenticacion del recurso. La pagina permite proporcionar un token Bearer para esas solicitudes. Puede deshabilitarse con `endpoints: { importPage: false }`; los endpoints se deshabilitan individualmente con `import: false` e `importTemplate: false`.

Se importan los atributos del recurso principal que admite el schema de creacion. Las PK autoincrementales, campos `create: false`, timestamps generados y el tenant del archivo se ignoran. El tenant procede exclusivamente de la sesion. Las claves manuales o compuestas se conservan y validan. Yep normaliza los tipos y ejecuta las reglas del schema; al confirmar se vuelve a validar y se llama a `create()` del servicio con la transaccion correspondiente.

La vista previa (`preview=true`) no escribe registros ni auditoria. Incluye columnas, encabezados detectados y filas con datos y errores. La confirmacion devuelve un resumen; los errores de registros se informan mediante `ok: false` con estado HTTP 200. Errores de archivo, opciones o autorizacion usan los estados HTTP habituales.

```json
{
  "ok": false,
  "data": {
    "total": 3,
    "created": 0,
    "valid": 2,
    "skipped": 0,
    "failed": 1,
    "rolledBack": true,
    "preview": false,
    "errors": [{ "row": 2, "errors": { "descripcion": "Descripción es requerido" } }]
  }
}
```

`row` es la posicion del registro desde 1, sin contar el encabezado CSV. Una celda puede contener saltos de linea, por lo que no representa la linea fisica del archivo. La respuesta de confirmacion no repite los objetos completos.

- `atomic=true` (predeterminado): un error revierte toda la importacion, incluidos sus registros de auditoria.
- `atomic=false`: cada registro se procesa en su propia transaccion; los validos se guardan y se informan los fallidos.
- `duplicates=error` (predeterminado): los duplicados se consideran errores.
- `duplicates=skip`: omite duplicados por PK manual o restricciones unicas declaradas, sin actualizar existentes. Las comprobaciones respetan el tenant de sesion; otros errores no se omiten.

El limite de registros por solicitud es `maxSize` del recurso (100 si no se configura). Para JSON se puede enviar un array o `{ "data": [...] }`. Para CSV se admite texto con `Content-Type: text/csv` y `type=csv`, o `{ "data": "texto CSV" }`. El texto CSV directo tiene un limite de 1 MB; los cuerpos JSON usan el limite configurado en el middleware JSON. Los archivos se leen en UTF-8. Las celdas vacias usan defaults o validaciones de campos requeridos; los atributos JSON, objeto o array se representan como JSON dentro de su celda CSV.

El cuerpo puede incluir `mapping`, un objeto que asocia encabezados del archivo con atributos; el valor vacio ignora una columna. Los nombres de atributos se reconocen directamente. Los `title` se muestran en la interfaz para facilitar la asociacion.

Las plantillas usan nombres de atributos y dos registros de ejemplo con los campos requeridos; si no hay campos requeridos, incluyen los atributos importables. Se pueden ajustar los ejemplos para reglas propias del proyecto:

```js
export default class Productos extends BaseService {
  importExamples() {
    return [{ codigo: "A1", descripcion: "Ejemplo ajustado" }];
  }
}
```

`import()`, `importJson()`, `importCsv()`, `importRows()`, `importColumns()` e `importTemplate()` tambien se pueden sobrescribir por servicio.

En client y Vue:

```js
const productos = client.service("productos");
const preview = await productos.import(registros, { preview: true });
const result = await productos.import(registros, { atomic: false, duplicates: "skip" });
const template = await productos.importTemplate({ type: "csv" }); // Blob, filename y contentType

const service = useApiService("productos");
await service.import(archivo, { type: "csv", preview: true }); // Blob/File, texto o array
```

El cliente devuelve los resumenes con errores de fila sin lanzar una excepcion; los errores HTTP y de red siguen lanzandola. El envio requiere conexion. Despues de confirmar se puede llamar a `pull()` para actualizar la cache, o recibir las altas mediante changes/SSE cuando estan habilitados.

## Filtros y Paginacion

Al extender un servicio del servidor, `list()` acepta un `where` nativo de Seq, incluyendo agrupaciones `Op.or` y `Op.and`:

```js
import { BaseService } from "api/server";
import { Op } from "seq";

class SucursalesService extends BaseService {
  async list(args = {}) {
    return super.list({
      ...args,
      where: { [Op.or]: [{ codSucursal: "01" }, { codSucursal: "02" }] },
    });
  }
}
```

Tambien puede llamarse `super.list({ where })` sin `query`; se aplican la pagina y el limite predeterminados. Si hay filtros en `query`, se combinan con el `where` adicional mediante `AND`, conservando la validacion de esos filtros, el conteo, las asociaciones, la transaccion y el aislamiento por tenant. `where` es un argumento interno del servicio; no se toma directamente del body ni de los parametros HTTP.

### Claves primarias compuestas

En recursos principales con varios atributos `primaryKey: true`, las rutas `GET`, `PUT` y `DELETE` usan `:id` para el primer componente (segun el orden de declaracion) y query params para los restantes. Para una PK `{ id, codSucursal }`:

```http
GET /api/parametros/1?codSucursal=001
PUT /api/parametros/1?codSucursal=001
DELETE /api/parametros/1?codSucursal=001
```

`POST` recibe los componentes de la clave en el body. Las claves se validan segun sus tipos; los strings conservan ceros iniciales. Una clave incompleta se rechaza y `PUT` no permite cambiar componentes de una PK compuesta. Al llamar directamente al servicio tambien se puede pasar `params.id: { id: 1, codSucursal: "001" }`. Este contrato no cambia las rutas individuales de detalles ni el CRUD de claves simples.

`GET /api/clientes` soporta paginacion y filtros por query string.

```http
GET /api/clientes?page=1&limit=20
GET /api/clientes?activo=true
GET /api/clientes?nombre[in]=Ana,Jose
GET /api/clientes?createdAt[between]=2026-01-01,2026-01-31
```

Operadores soportados:

| Operador | Alias | Uso |
| --- | --- | --- |
| `eq` | `equal`, `igual` | Igualdad |
| `gt` | `greater`, `mayor` | Mayor que |
| `gte` | `greaterOrEqual`, `mayorIgual` | Mayor o igual |
| `lt` | `less`, `menor` | Menor que |
| `lte` | `lessOrEqual`, `menorIgual` | Menor o igual |
| `in` | `incluido` | Lista separada por comas |
| `between` | - | Rango con dos valores |

Usa `campo=valor` para igualdad y `campo[operador]=valor` para un operador explícito. Los alias de la tabla van dentro de los corchetes.

```http
GET /api/productos?precio[mayor]=10
```

Las claves `precio.mayor` y `precio__mayor` se interpretan como nombres de campo completos.

## Audit, Changes y SSE

Con `audit: true`, `api` registra cambios de recursos auditables en la tabla `audit`.

El campo `tableName` de cada cambio usa directamente `Model.tableName`, resuelto por Seq. El documento `schema.json` publica ese nombre para cada servicio y el cliente lo utiliza para asociar los eventos de `/changes` y SSE con su cache, aunque el nombre del modulo sea distinto. Los permisos sobre cambios de tablas de detalle se comprueban contra su modulo maestro.

Rutas generadas:

- `GET /api/changes?since=2026-11-24_10.35.45.455-0300`
- `GET /api/sse`

`changes` devuelve cambios desde una fecha. El cliente envia `since` con formato `YYYY-MM-DD_HH.mm.ss.SSSZZ`, usando la hora local y su offset, sin perder milisegundos. El servidor tambien acepta fechas ISO con zona. `sse` mantiene una conexion `text/event-stream` y envia eventos en vivo:

```txt
event: audit
data: {"tableName":"clientes","rowId":"1","action":"update","old":{},"new":{}}
```

Si auth esta habilitado:

- `changes` y `sse` requieren permisos (`audit.changes`, `audit.sse`).
- Cada cambio se filtra por permisos de lectura del recurso, por ejemplo `clientes.list`.
- Las conexiones SSE autenticadas se cierran si expira el Bearer JWT o si la sesion IAM queda inactiva.

Puedes inspeccionar clientes SSE activos con informacion basica:

```js
api.audit.sseClients();
```

Devuelve:

```js
[
  {
    id: 1,
    sessionId: "session-id",
    closed: false,
    connectedAt: "2026-08-04T12:00:00.000Z",
    expiresAt: "2026-08-04T13:00:00.000Z",
    hasHeartbeat: true,
    hasExpirationTimer: true,
  },
]
```

## Cliente

Para informar la identidad y version de la aplicacion consumidora:

```js
const client = createApiClient({
  url: "http://localhost:3000/api",
  appName: "ventas-web",
  appVersion: "2.3.0", // version del package.json de tu aplicacion
});
```

El cliente envia automaticamente `X-Client-Version` con la version de la libreria exportada como `version`; no se configura manualmente. Las opciones `appName` y `appVersion` son opcionales y envian `X-App-Name` y `X-App-Version`. Las tres cabeceras se incluyen tambien en SSE. El servidor las guarda como `session.options.client = { appName, version, appVersion }` (omitiendo campos no recibidos) durante el login con cuerpo JSON y actualiza los campos recibidos al acceder a rutas protegidas de los modulos, changes o SSE. Conserva las demas opciones y solo escribe si los datos cambian. Sin cabeceras o sin sesion persistida no escribe nada. Los valores son informativos: no se comparan contra una version minima ni bloquean peticiones; si falla su actualizacion, se registra el error y la peticion continua.

`api/client` descubre servicios desde `schema.json`, guarda sesion local, usa Bearer token y mantiene cache local mediante adapters.

```js
import { createApiClient, LocalStorageAdapter } from "api/client";

const client = createApiClient({
  url: "http://localhost:3000/api",
  adapter: new LocalStorageAdapter(),
  pingInterval: 5000,
  pingTimeout: 3000,
  sseWatchdogTimeout: 25000,
  syncCacheTimeout: 5 * 60_000,
  serviceSyncDelay: 1000,
  changes: true,
  sse: true,
});

client.onChange((event) => {
  console.log(event.type, event);
});

await client.login({ username: "admin", password: "1234" });

const clientes = client.service("clientes");
const ventas = client.service("ventas");
const pending = client.service("pending");
```

Metodos publicos principales:

- `login(credentials, { sync = true } = {})`: login server y guarda sesion. Por defecto sincroniza servicios, trae changes y abre SSE. Con `{ sync: false }` solo autentica y guarda la sesion: no descarga schemas ni datos, no trae changes, no abre SSE y detiene el ping y las precargas programadas. Leer `session()` o `token()` tampoco inicia una sincronizacion en ese modo.
- `logout()`: llama `POST /logout`; ante una respuesta exitosa, `401` o un error de red (incluido servidor inaccesible), limpia sesion, token, caches y pending locales, cierra SSE y su watchdog, cancela changes en curso y las precargas programadas, y reinicia el ping. Ante `401` o error de red devuelve `{ ok: true, data: null }`, porque el cierre local se completo. Sin conexion no se puede confirmar la revocacion en el servidor. Otros errores HTTP se propagan.
- `session()`: carga sesion local.
- `clearSession()`: limpia solo sesion local.
- `discover()`: descubre servicios desde `schema.json`.
- `logging: true` (o un objeto con `log()`): muestra en consola el uso y la actualizacion de cache de `schema.json`.
- `serviceSyncDelay`: demora la precarga de datos de los servicios para no bloquear el render inicial; por defecto es `1000` ms. Usa `0` para iniciarla enseguida o `false` para desactivarla.
- `service(name)`: obtiene un servicio descubierto.
- `services()`: devuelve un `Map` de servicios.
- `syncServices(force = false)`: descubre servicios, restaura caches y programa descargas de datos segun `serviceSyncDelay`. No envia pending; para enviarlos usa `push()` del servicio. Tambien permite iniciar explicitamente el descubrimiento despues de un login con `{ sync: false }`.
- `connected()`: estado online.
- `getSession()`: sesion en memoria.
- `token()`: Bearer token actual.
- `lastReceivedAt()`: marca del servidor guardada despues de aplicar datos de `list`, `changes` o SSE. Se persiste en `changes:metadata` y se recupera para la siguiente consulta de cambios al recargar. Las respuestas vacias y los heartbeats no la modifican. Una descarga paginada conserva la marca de su primera pagina y la guarda al terminar. Si no hay marca guardada ni `since` explicito, se consulta desde el inicio de Unix, sin usar el reloj del dispositivo. Los metadatos locales de vigencia de cache siguen separados.
- `onChange(listener)` / `offChange(listener)`: eventos del cliente.
- `changes(since?)`: consulta `/changes`.

`client.syncState()` devuelve una copia del ultimo estado por servicio y direccion (`download` o `upload`), sin un historial acumulativo ni persistencia entre instancias. Se actualiza en las descargas `pull()` y las subidas de pendientes `push()`/`pushOne()`, incluidas las que realizan las precargas y `pending.push()`:

```js
const cancelar = client.onChange(event => {
  if (event.type === "sync") console.log(client.syncState());
});

await client.syncServices(true);
// Las descargas programadas siguen informando su progreso en segundo plano.
await client.service("pending").push();

client.syncState();
// [{ service: "facturas", direction: "upload", status: "completed",
//    count: 10, total: 10, succeeded: 8, failed: 2 }]
```

Cada cambio emite un evento `{ type: "sync", service, direction, status, count, total, succeeded, failed }`. Los estados son `starting`, `downloading` o `uploading`, `completed` y `error`. `count` cuenta registros recibidos o procesados, no bytes; `total` es `null` hasta conocerlo. Las descargas notifican el progreso por pagina y solo pasan a `completed` despues de guardar la cache. Las subidas notifican cada registro; `completed` puede incluir rechazos en `failed`, que permanecen pendientes para reintentar. Un fallo que impide completar el proceso usa `error` e incluye `{ name, message, code?, status? }` en la propiedad `error`. Un reintento reemplaza el estado anterior y reinicia los contadores.

`syncServices(true)` y `api.sync(true)` mantienen su comportamiento de programar las descargas: su promesa no espera todas las precargas. El estado refleja el trabajo real a medida que ocurre; `serviceSyncDelay: false` desactiva esas precargas. Los envios directos con `pending: false`, `pullOne()` y los cambios recibidos por SSE no generan estos estados de sincronizacion.

Vue expone el mismo array como un ref de solo lectura, inicializado con el estado actual y actualizado automaticamente:

```js
const api = useApi();
const estados = api.syncState; // ref reactivo de solo lectura
console.log(estados.value);
await api.sync(true);
```

El estado se limpia al cerrar sesion, cambiar de usuario/tenant o destruir el cliente, notificando `{ type: "sync", source: "reset" }`. Las actualizaciones tardias de un proceso anterior no reemplazan el estado de uno nuevo.

`changes` y `sse` estan activados por defecto. Configuralos como `false` para desactivar, respectivamente, la descarga automatica de cambios y la conexion SSE.

`syncCacheTimeout` define por cuantos milisegundos se reutilizan el manifiesto de schemas y los datos locales sin consultar la red. Su valor por defecto es 5 minutos; al vencer, el cliente restaura la cache y la actualiza en segundo plano. Usa `syncServices(true)` para forzar una actualizacion inmediata.
- `request(path, options)`: request autenticado.
- `url(path, query?)`: arma URL absoluta.

Si cualquier peticion autenticada recibe `401`, incluidas las descargas de servicios en segundo plano y la apertura de SSE, el cliente invalida el token, cierra SSE y su watchdog, cancela changes en curso y las precargas programadas, emite `auth-expired` y marca offline. Conserva los servicios registrados, schemas, caches, pending y `lastReceivedAt`. Guarda la identidad de la sesion expirada sin su token para comprobar el usuario al reconectar, incluso despues de reiniciar el cliente; `session()` devuelve `{}` y `token()` devuelve `null` mientras la sesion esta expirada. El ping publico puede continuar, pero no marca online ni reanuda la sincronizacion hasta iniciar sesion. Las peticiones autenticadas quedan bloqueadas localmente con `401` mientras la sesion esta expirada.

Los `401` simultaneos comparten la invalidacion; un `401` tardio de una sesion anterior no cierra una nueva sesion. Las respuestas exitosas tardias de una sesion anterior se descartan con `AbortError` para impedir que sobrescriban los datos conservados. No llama `POST /logout` al expirar. Las peticiones realizadas con `request()` propagan el error `401`; las actualizaciones en segundo plano y SSE lo manejan internamente. Las peticiones con `auth: false`, como login y ping, y los errores `403` no invalidan la sesion.

Para un modal de reconexion usa `login(credentials, { sync: false })`. Si la sesion expirada contiene `user.id`, el nuevo login debe devolver el mismo `user.id`; otra cuenta se rechaza con `409` y codigo `SESSION_USER_MISMATCH`, sin sustituir la identidad anterior ni borrar datos. Las credenciales incorrectas tambien conservan el trabajo local. `logout()` explicito mantiene la limpieza completa de sesion, caches y pending, incluso si el servidor responde `401`.

## Vue

`api/vue` conecta un `ApiClient` con Composition API. Vue es una peer dependency opcional: solo es necesaria si importas este subpath.

```bash
npm install vue
```

El cliente mantiene cache, operaciones pendientes, `changes` y SSE; los composables exponen esos datos de forma reactiva.

### Instalación

```js
import { createApp } from "vue";
import { createApiClient } from "api/client";
import { createApiVue } from "api/vue";
import App from "./App.vue";

const client = createApiClient({ url: "http://localhost:3000/api" });
const api = createApiVue(client);

createApp(App).use(api).mount("#app");
```

Instala el plugin una sola vez. `createApiVue(client)` devuelve `api`, con refs de `connected`, `session`, `event`, `lastReceivedAt`, `error` y `ready`; los métodos `login()`, `logout()` y `sync()`; la promesa `initialized`; y `dispose()` para retirar su listener global.

Dentro de un componente:

```js
import { useApi, useApiService } from "api/vue";

const api = useApi();
const { records: clientes, loading, error, create, update, remove, pull } = useApiService("clientes");

await api.login({ username: "admin", password: "1234" });
// `clientes` se actualiza automáticamente ante cambios locales, changes y SSE.
```

`useApi()` expone refs de `connected`, `session`, `event`, `error` y `ready`, además de `login(credentials, options)`, `logout()` y `sync()`. `login` admite `{ sync: false }` para renovar la sesion desde un modal sin descargar datos ni enviar pendientes. `useApiService(nombre)` expone `records` (también `data`), `loading`, `error`, `empty`, `refresh()` para releer cache y las operaciones `pull`, `create`, `update`, `remove` y `push`.

Para formularios usa `useApiForm()`. Sus `data` y `errors` son reactivos; al modificar un campo valida con debounce, incluidas las reglas `unique` disponibles en la cache local.

```js
import { useApiForm } from "api/vue";

const clienteForm = useApiForm("clientes", {
  operation: "create",
  initial: { ruc: "", nombre: "", email: "" },
  debounce: 250,
});

await clienteForm.submit();
```

```html
<input v-model="clienteForm.data.ruc">
<small v-if="clienteForm.errors.ruc">{{ clienteForm.errors.ruc }}</small>
```

`useApiService(nombre)` maneja una colección reactiva: expone `records`/`data`, `loading`, `error`, `empty`, `refresh()`/`list()` para cache local, `pull()`/`pullOne()` para el servidor y CRUD (`create`, `update`, `remove`, `push`) y operaciones de detalle (`createDetail`, `updateDetail`, `removeDetail`). Vuelve a leer la cache cuando el cliente recibe cambios locales, `changes` o SSE.

`useApiForm(nombre, opciones)` expone `data`, `errors`, `validating`, `submitting`, `valid`, `validateField()`, `validate()`, `submit()`, `reset()` y `clearErrors()`. Los errores devueltos durante `submit()` quedan disponibles en `errors` por campo.

Para editar, configura `operation: "update"` e indica el ID (valor o `ref`):

```js
const clienteForm = useApiForm("clientes", {
  operation: "update",
  id: clienteId,
  initial: { nombre: "" },
});
```

Para caches que pueden superar el limite habitual de `localStorage`, usa IndexedDB:

```js
const client = createApiClient({
  url: "http://localhost:3000/api",
  storage: "indexedDB",
});
```

El adapter IndexedDB usa `idb-keyval` y conserva la misma interfaz de almacenamiento que `LocalStorageAdapter`.

Usa una sola base de datos por `prefix` (`api` por defecto), con un almacen por servicio (`session`, `schema`, `clientes`, etc.). Con `prefix: "vue"`, todos esos almacenes aparecen dentro de la base `vue`. Puedes indicar `dbName` para elegir otro nombre de base. Al descubrir nuevos servicios, el adaptador actualiza la version de IndexedDB y agrega sus almacenes sin borrar los existentes. Las conexiones del adaptador se cierran cuando otra pestana cambia la version y se reabren en el siguiente acceso. Si una conexion externa impide la actualizacion, la operacion informa el bloqueo para poder reintentar. No se trasladan automaticamente datos desde bases separadas por servicio creadas por una configuracion anterior.

Puedes desactivar la cache de registros por recurso:

```js
{
  name: "inventarios",
  modelName: "Inventarios",
  cache: false,
  attributes: { /* ... */ },
}
```

Tambien se admite en `defineResource()` o en el modulo que envuelve al recurso. Por defecto es `true`. La opcion se publica en `schema.json`; si el manifiesto sigue cacheado, usa `client.syncServices(true)` o `api.sync(true)` en Vue para actualizarlo.

Con `cache: false`, el servicio no crea un almacen persistente de registros ni hace precargas, incluso con sincronizacion forzada. `list(query)` y `get(id, query)` consultan al servidor; `pull(query)` devuelve una pagina, respetando filtros y paginacion del servidor, y `pullOne` consulta el registro directamente. Create, update, remove y las escrituras de detalle son directas; los errores de red se propagan, sin generar pendientes. Las opciones `pending` no habilitan trabajo offline en estos recursos. `pending()` devuelve una lista vacia y `push()` no envia operaciones. Los eventos SSE/changes no almacenan sus registros.

En estos servicios, `save(data)` usa update si recibe la clave completa y create si falta; para crear una clave manual, llama a `create()` explicitamente. Vue conserva los resultados reactivos en pantalla, admite `list(query)`/`refresh(query)` y vuelve a consultar despues de escribir. La sesion y los schemas de validacion siguen disponibles en el cliente; la opcion desactiva la cache de registros del recurso.

El cliente descubre las claves primarias y los nombres de detalle desde `schema.json`. La cache conserva los campos originales, sin agregar un `id` a recursos que usan otra clave. Para una clave compuesta, `get`, `pullOne`, `update`, `remove` y `push` reciben un objeto con todos sus componentes. `useApiForm` puede obtener esa clave de los datos iniciales al editar.

El manifiesto tambien incluye `primaryKeyTypes`. Las claves de tipo `date` se envian en ruta y query con el mismo formato de `changes`: `YYYY-MM-DD_HH.mm.ss.SSSZZ`, usando la zona local del dispositivo. Por ejemplo, `2026-06-30T03:00:00.000Z` se envia como `2026-06-30_00.00.00.000-0300` en UTC-3. El servidor acepta ambos formatos y compara las fechas por instante, incluidos los milisegundos. Esto no modifica el body ni las claves locales de cache. Si el manifiesto anterior sigue cacheado, `client.syncServices(true)` (o `api.sync(true)` en Vue) descarga los tipos actualizados.

`service.keyOf(record)` une los valores de una clave compuesta con `|`, en el orden de `primaryKeyAttributes`; por ejemplo, `FCR|R11-005|15513|1`. Los componentes no pueden contener `|`. Es una identificacion local de cache; `get()` tambien permite consultarla directamente. Para peticiones al servidor se siguen proporcionando los atributos originales como objeto: `await service.pullOne({ tipComprobante: "FCR", serComprobante: "R11-005", nroComprobante: 15513, nroCuota: 1 })`. Client envia esos atributos y el servidor construye su filtro con las claves nativas, sin interpretar la cadena concatenada. Vue delega en la misma funcionalidad del cliente. No se migran las claves de cache de versiones anteriores.

La validacion de la cabecera conserva los detalles anidados al crear o actualizar, incluidos los pendientes locales. Las reglas de los detalles se ejecutan en el servidor al enviar; los errores de envio quedan disponibles en `useApiForm.errors` con los nombres de campo que devuelve el servidor.

Para validar una linea localmente antes de agregarla al formulario, usa los schemas del detalle publicados en `schema.json`:

```js
const recibos = client.service("recibos");
const detalle = await recibos.validateDetail("detalles", datos);
const codMoneda = await recibos.validateDetailAt("detalles", "codMoneda", datos);
await recibos.validateDetail("detalles", cambios, "update");

// Vue delega en los mismos metodos del cliente.
const servicio = useApiService("recibos");
await servicio.validateDetail("detalles", datos);
await servicio.validateDetailAt("detalles", "codMoneda", datos);
```

La operacion predeterminada es `create`; `update` permite validar cambios parciales. Devuelven valores normalizados y rechazan con los errores por campo de Yep, sin agruparlos por modelo porque se valida un detalle individual. No requieren conexion si el schema ya esta disponible. La FK asignada por el servidor no se exige en una linea nueva. Las reglas `unique` consultan los detalles de las cabeceras en cache, no otras lineas que aun no se hayan guardado. Estos metodos son explicitos: `validate()` y `validateAt()` mantienen su comportamiento sobre la cabecera. Si un servidor anterior no publica los schemas de detalle, no se aplican reglas locales para esos detalles.

Las operaciones individuales de detalle envian directamente al servidor y requieren conexion. Por ejemplo: `await listas.createDetail("001", "items", { articulo: "A2", cantidad: 4 })`, `await listas.updateDetail("001", "items", "A2", { cantidad: 5 })` y `await listas.removeDetail("001", "items", "A2")`. Actualizan los detalles de una cabecera ya cargada en cache. En Vue se usan los mismos metodos sobre `useApiService("listas")`.

Las reglas `unique` se comprueban en el cliente contra su cache local. Son una validación de experiencia de usuario; el servidor y la restricción de base de datos siguen siendo la autoridad final.

## Servicios del Cliente

Cada recurso descubierto se usa como servicio:

```js
const productos = client.service("productos");
```

Metodos locales:

```js
await productos.list();              // lee cache local
await productos.get(id);             // lee cache local por id
await productos.save(data);          // create o update segun exista en cache
await productos.create(data);        // crea local + pending create
await productos.update(id, data);    // actualiza local + pending update
await productos.remove(id);          // elimina local + pending remove
```

Metodos remotos:

```js
await productos.pull(query);         // GET remoto list -> reemplaza cache local
await productos.pullOne(id, query);  // GET remoto by id -> actualiza cache local
await productos.push();              // envia pending del servicio
await productos.push(pendingId);     // envia un pending puntual
await productos.request("list", { query });
await productos.schema();
await productos.validate(data);
await productos.validateAt("nombre", data);
await productos.permissions("list");
```

`create`, `update` y `remove` usan `pending: true` por defecto: primero guardan en cache local y, si hay conexion, intentan enviar el pendiente. Si el envio falla, incluidos errores HTTP como 500, la operacion lanza un error y conserva el pendiente con su error para reintentar con `push()`. Sin conexion devuelven `{ ok: true, data }` sin intentar enviar. El resultado de estas operaciones contiene el registro local; despues de un envio exitoso, la cache contiene los datos confirmados por el servidor. `{ pending: false }` fuerza el envio directo, incluso si el cliente figura sin conexion: propaga los errores sin guardar nuevos pendientes. Un alta que ya era pendiente conserva su operacion create al editarse.

`save(data, options)` usa `update()` si la clave completa de `data` existe en cache; en caso contrario usa `create()`, incluso si se proporciono una clave. Acepta las mismas opciones `pending`, soporta claves compuestas y conserva el POST al editar un alta pendiente. Para actualizar un registro del servidor que no esta en cache, usa `update(id, data)` explicitamente.

Desde Vue, `useApiService("productos").save(data, options)` delega en este mismo metodo y actualiza la lista reactiva.

## Pending

`pending` es un servicio mas:

```js
const pending = client.service("pending");

await pending.list();
const result = await pending.push();
// { ok, results, errors }
```

`pending.push()` envia secuencialmente los pendientes de todos los servicios de recursos. Cada resultado incluye `service`, la clave `id`, la `operation` y su respuesta o error; si un servicio falla antes de procesar registros, su error incluye `service` sin clave ni operacion. Los registros rechazados conservan su estado pendiente para reintentar. Las actualizaciones exitosas quedan sin marcas de pendiente y los borrados exitosos salen de la cache. Las llamadas simultaneas a `pending.push()` comparten el mismo envio. `pending.get()`, `pending.update()` y `pending.remove()` no estan implementados.

Tambien puedes empujar pendientes desde el servicio real:

```js
await clientes.push();
await clientes.push(pendingId);
```

El ejemplo `/client` muestra:

- creacion local con ID temporal negativo;
- edicion local;
- eliminacion local;
- lista de pendientes;
- reintento de pendientes;
- errores de validacion/persistencia guardados en pending.

## Adapters del Cliente

Exports disponibles:

```js
import {
  BaseAdapter,
  MapAdapter,
  LocalStorageAdapter,
  IndexedDbAdapter,
} from "api/client";
```

El adapter guarda:

- `api:session`
- caches por servicio, por ejemplo `api:clientes`
- `api:pending`
- `api:temporaryId`

Puedes cambiar el prefijo con `prefix`.

## Apps Estaticas

Las apps estaticas tambien van dentro de `modules`.

```js
export const modules = [
  {
    mountPath: "/basic",
    path: "./example/public/basic",
  },
  {
    mountPath: "/client",
    path: "./example/public/client",
  },
];
```

Opciones:

- `mountPath`: path publico.
- `root`, `path`, `dir` o `directory`: carpeta local.
- `appName`: alternativa para resolver `./public/{appName}` y `/{appName}`.
- `spa`: fallback a `index.html`; default `true`.
- `index`: archivo de fallback; default `index.html`.
- `options`: opciones para `express.static`.

No uses `staticFiles` ni exports `static` dentro de modules: `createApi` los ignora.

## Instalador de Frontends

Un modulo estatico se vuelve instalable si declara `repo`.

```js
export const modules = [
  {
    mountPath: "/portal",
    root: "./public/portal",
    repo: "github:acmepy/sifen-portal",
    version: "latest",
    dist: "www",
  },
];
```

`repo` usa formato `provider:owner/repo`. Actualmente el proveedor soportado es `github`; el formato explicito deja lugar para agregar otros proveedores mas adelante.

Si existe al menos una app instalable, se habilitan:

- `GET /install/`
- `POST /install/:app`

El token de GitHub se toma de `process.env.GITHUB_TOKEN` o del body `{ "token": "..." }`.

## Middlewares HTTP

Opciones soportadas:

```js
const api = await createApi({
  seq,
  cors: { origin: "https://app.example.com" },
  helmet: true,
  compression: { threshold: 0 },
  rateLimit: {
    windowMs: 60_000,
    limit: 100,
  },
  trustProxy: 1,
  json: { limit: "1mb" },
  text: {
    type: "text/plain",
    limit: "10mb",
  },
});
```

`cors`, `helmet`, `compression` y `express-rate-limit` son dependencias peer opcionales. La opción `rateLimit` carga `express-rate-limit`. CORS está desactivado por defecto. Instala las dependencias de las opciones que actives.

## OpenAPI y Postman

```js
const api = await createApi({
  seq,
  basePath: "/api",
  modules: "./example/modules.js",
  openapi: true,
  schema: true,
  postman: true,
});
```

Rutas:

- `GET /api/openapi.json`
- `GET /api/schema.json`
- `GET /api/postman.json`

`schema` es independiente de `openapi` y se activa con `schema: true` (o con su propia configuracion, por ejemplo `schema: { auth: true }`). El cliente usa `schema.json` para descubrir servicios, operaciones y schemas de validacion en una sola solicitud. El documento solo incluye operaciones y schemas que el usuario puede utilizar. OpenAPI permanece disponible para documentacion.

## Scripts

```bash
npm test
npm run dev
```
