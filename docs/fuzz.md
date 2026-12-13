# Plan de pruebas fuzz para api-kit

> Estado: **implementado**. Existe `fuzz/` con las cinco suites y los helpers, `npm run test:fuzz` está disponible y `npm test` descubre las suites automáticamente. Los ajustes que aparecen a continuación (secciones 7, 9 y 11) reflejan comportamiento verificado durante la implementación.

## 1. Contexto y objetivo

`api` genera APIs REST sobre Express a partir de módulos declarativos, modelos de `seq`, validaciones de `yep` e IAM. El README describe tres grupos de endpoints que concentran la lógica más delicada:

1. **CRUD**: `GET /`, `GET /:id`, `POST /`, `PUT /:id`, `DELETE /:id` por recurso.
2. **Filtros y paginación de `list`**: `page`, `limit`, operadores (`eq`, `gt`, `gte`, `lt`, `lte`, `in`, `between`, alias) y formatos de fecha.
3. **Maestro/detalle**: altas y actualizaciones anidadas en el body (cada lista enviada **reemplaza** la colección completa de esa asociación; las colecciones omitidas se conservan) y rutas individuales `POST /:id/:detail`, `PUT /:id/:detail/:detailId`, `DELETE /:id/:detail/:detailId`, con PK simple o compuesta.

El objetivo es agregar pruebas **basadas en propiedades** (fuzz determinista) que generen entradas malformadas, extremas y aleatorias, y comprueben invariantes del contrato: respuestas bien formadas, ausencia de errores 500, consistencia de la base de datos y respeto de permisos. No se trata de reemplazar los tests existentes de `tests/`, sino de cubrir combinaciones que los casos escritos a mano no alcanzan.

## 2. Alcance

### Incluido

- Servidor HTTP generado por `createApi()` (`src/server/api.js`, `src/server/base/base-router.js`).
- CRUD completo sobre recursos con PK autoincremental y con PK compuesta.
- Parámetros de `list`: paginación, operadores de filtro, alias, rangos, `in`/`between`, fechas ISO y formato `changes`, nombres de atributos inválidos.
- Maestro/detalle: escritura anidada, reemplazo de la colección enviada y conservación de la omitida, FK asignada por el servidor, rutas de detalle individuales, PK compuesta de detalle (ceros iniciales).
- IAM como capa transversal: sin token, token inválido, permisos insuficientes.
- Auditoría (`audit: true`) como invariante opcional de fase posterior.

### Excluido (por ahora)

- Cliente (`api/client`), Vue (`api/vue`), CLI, visor de logs, instalador y sistema de actualizaciones: tienen contratos propios y caminos de prueba distintos.
- Exportación PDF (`pdfmake` es peer opcional). Se podrá fuzzear `json`/`csv` en una fase posterior.
- Importación CSV/JSON: es un subsistema amplio con su propia matriz; se recomienda un plan separado.
- MySQL: el harness usa SQLite en memoria. La parametrización `test:mysql` ya existe en `package.json` y no debe ejecutarse en fuzz.

### Restricciones

- Sin acceso a red externa. El servidor escucha en `127.0.0.1` con puerto efímero (`listen(0)`).
- Sin secretos reales: `secret: "fuzz-test-secret"` y credenciales `admin / 1234` sembradas en la propia base SQLite.
- Sin modificar `package-lock.json`, `node_modules/` ni datos de `example/data/`.
- Cada suite crea y cierra su propia instancia de `Seq` y su servidor en `before`/`after`.

## 3. Stack y decisiones de implementación

| Decisión | Justificación |
| --- | --- |
| `node:test` + `node:assert/strict` | Es el corredor ya usado por `npm test` (`node --test`); no agrega dependencias. |
| Generador propio determinista (PRNG tipo mulberry32) | No hay librería de property-based testing instalada (`fast-check` no figura en `package.json` ni en `node_modules`). Un PRNG con semilla explícita permite reproducir cualquier fallo. |
| `Seq` + `SQLiteAdapter({ database: ":memory:" })` | Ya existe el helper `tests/helpers/seq.js` (`createTestSeq`, `createIamAdapter`, cierre automático). SQLite real valida casting, `unique` y transacciones, a diferencia de un mock. |
| IAM con `SeqAdapter` | `createApi` deriva permisos por operación (`<recurso>.list`, `.create`, `.update`, `.delete`, `.import`, etc.) y `tests/auth.test.js` muestra cómo sembrar usuario, rol y permisos. |
| `http.request` contra `127.0.0.1` | El propio repo documenta que un puerto asignado por el SO puede caer en la lista de puertos bloqueados de `fetch` en Windows (ver `tests/detail-composite-keys.test.js`). |
| `logging: false` en `createApi` y en `Seq` | Evita ruido y hace que el fuzz sea rápido; la auditoría se activa explícitamente solo en la suite que la verifica. |
| `NODE_ENV=production` en una suite dirigida | Comprueba que los errores 500 no filtran `stack`/`message` interno (`src/server/http/error-handler.js`). |

## 4. Estructura

```txt
fuzz/
  helpers/
    random.js          # PRNG con semilla, generadores y `pick`/`weighted`
    fixtures.js        # recursos declarativos y seed de datos base
    server.js          # montaje Seq + SQLite + IAM + createApi + listen/close
    request.js         # helper HTTP con timeout y parseo tolerante
    invariants.js      # assertions reutilizables (envelope, paginación, BD)
  crud.test.js         # Fase 1
  list-query.test.js   # Fase 2
  master-detail.test.js  # Fase 3
  composite-keys.test.js # Fase 4
  regression-seeds.test.js # corpus de semillas que encontraron bugs
```

Además, cuando se implemente:

- `package.json`: agregar `"test:fuzz": "node --test \"fuzz/*.test.js\""`. Se usa un glob porque `node --test fuzz` trata `fuzz` como módulo y falla en Node 24. Los archivos se nombran `*.test.js`, así que **`npm test` ya los descubre automáticamente**: el fuzz pasa a formar parte de la suite normal y de CI. Para no duplicar trabajo, el número de iteraciones se reduce cuando `CI` está definido (por ejemplo `FUZZ_ITERATIONS=50`), y `npm run test:fuzz` permite ejecutarlos con semilla e iteraciones explícitas. No se propone un sufijo alternativo porque complicaría el descubrimiento y el lint.
- `eslint.config.js`: ampliar `files` a `['src/**/*.js', 'tests/**/*.js', 'fuzz/**/*.js', 'example/**/*.js', '*.config.js']` **y** actualizar el script `lint` a `eslint src tests fuzz example rollup.config.js eslint.config.js`; ampliar solo `files` no alcanza, porque el script pasa rutas explícitas.

No se debe documentar nada en `README.md` hasta que las pruebas estén implementadas y verificadas (ver `AGENTS.md`).

## 5. Modelo de datos de prueba

Tres recursos declarativos, aislados entre suites:

| Recurso | Definición | Qué ejercita |
| --- | --- | --- |
| `productos` | PK `id` autoincremental; `codigo` string `unique`, `maxLength`, `regexp`; `descripcion` requerida; `precio` decimal `min: 0`, `scale: 2`; `activo` boolean con default; `creado` date | CRUD simple, validación Yep, unique, casting de tipos. |
| `ventas` | PK `id`; `cliente` string; `fecha` date; `total` decimal; detalles `items` (`producto`, `cantidad` con `min: 1`, `precio` con `min: 0`, `foreignKey: ventaId`) y `cobros`, sin `removeMissing` (como en el README actualizado) | Maestro/detalle anidado, reglas de detalle, FK, rollback, reemplazo y conservación de colecciones. |
| `listas` | PK string `codListaPrecio`; detalle con FK simple `codListaPrecio` y PK compuesta `codListaPrecio` + `codArticulo` (ambos string) | Ceros iniciales, PK compuesta en parámetros y en rutas de detalle. |

Cada suite siembra un conjunto pequeño y conocido (por ejemplo 5–10 filas) y ejecuta las iteraciones sobre ese estado. Para no contaminar el estado:

- Antes de cada lote se reconstruye la BD con `seq.sync({ force: true })` y se re-siembran las filas base.
- Cada caso de escritura usa valores nuevos derivados de la semilla, de modo que `unique` y los IDs no colisionen entre iteraciones.
- Las suites comparten proceso pero **no comparten instancia de `Seq`**; las escrituras sobre SQLite son secuenciales dentro de cada suite.
- `tests/helpers/seq.js` registra un hook `afterEach` **global** que cierra toda instancia creada con `shared: false` al terminar cada `it`. Para mantener la BD sembrada durante un lote de iteraciones, cada suite debe crear su `Seq` con `shared: true` y cerrarlo explícitamente en `after`/`t.after` (o crear una instancia por `it`, más lenta). La opción elegida debe quedar documentada en `fuzz/helpers/server.js`.

## 6. Generadores de entrada

`fuzz/helpers/random.js` expone un generador con semilla configurable (`FUZZ_SEED`, por defecto `Date.now()`) y estos métodos:

- `oneOf(values)`, `int(min, max)`, `bool()`, `string(chars, min, max)`.
- `date()` → ISO con y sin zona, y formato `YYYY-MM-DD_HH.mm.ss.SSSZZ` usado por `changes`/cliente.
- `valueFor(attribute, operation)` → valor válido, límite o inválido según el tipo del atributo.

Familias de datos a generar:

| Familia | Ejemplos |
| --- | --- |
| Strings | `""`, espacios, `"001"`, `"A1"`, `"a'b"`, `"a,b"`, comillas dobles, `\n`, `\t`, acentos, emoji, `null`, `undefined`, texto más largo que `maxLength`. |
| Números | `0`, `-1`, `1`, `1.5`, `1e12`, `Number.MAX_SAFE_INTEGER`, `"10"` (string), `"abc"`, `NaN`, `Infinity`, `-0`. |
| Booleanos | `true`, `false`, `"true"`, `"false"`, `1`, `0`, `"sí"`, `null`. |
| Fechas | ISO UTC, ISO con offset, formato `changes`, fecha inválida, timestamp numérico, string vacío. |
| IDs de ruta | entero existente, entero inexistente, `0`, `-1`, `"001"`, `"abc"`, `%2F`, segmento vacío, valor muy largo. |
| Query `list` | `page`/`limit`: ausentes, `1`, `0`, `-1`, `1.5`, `"abc"`, `""`, `999999`; combinaciones de ambos; atributos válidos e inválidos; operadores válidos, alias e inválidos; claves con `.` y `__` como nombres de campo literales; `in`/`between` con 0, 1, 2 y 3 valores; valores con comas y espacios. |
| Bodies | objeto vacío, array, `null`, campos no declarados, campos `create: false`/`update: false`, PK en el body, FK del maestro, timestamps, valores `null` en campos requeridos. |
| Detalles anidados | array vacío, array con 1–3 filas, fila con campo inválido, fila con `id` intentado, fila con FK foránea, duplicados, `items: null`, `items: {}`, subconjunto de colecciones (enviar `items` y omitir `cobros`, y viceversa). |

Dos reglas importantes para interpretar resultados:

- Los strings con `NUL` (`\u0000`) se generan solo en bodies. En query string, Express/URL los rechaza antes de llegar a la lógica bajo prueba y el fallo no sería atribuible al servicio.
- Los **campos no declarados** no producen error: Yep construye el resultado solo con las claves del schema y los descarta silenciosamente, tanto en la cabecera como en cada detalle. La aserción correspondiente es que esos campos **no aparecen** en la respuesta ni en la BD, no que la petición devuelva 400.

## 7. Invariantes a comprobar

### 7.1 Envelope y errores (todas las suites)

- Toda respuesta tiene `Content-Type: application/json` y un cuerpo parseable, salvo rutas explícitamente no JSON.
- Éxito: `{ ok: true, data: ... }`; en `list`, además `pagination` con `page`, `limit`, `offset`, `total`, `pages`.
- Error: `{ ok: false, code, message, errors, txId }`, con `errors` objeto.
- **Ninguna entrada generada produce 500**. Un 500 es un fallo de fuzz por defecto; se registra la semilla y se convierte en caso de regresión.
- El código de estado está en el conjunto esperado para la operación: `200` para operaciones correctas, `400`/`404`/`409` para entradas inválidas o inexistentes.
- Ninguna petición supera el timeout (2 s por petición como referencia); un timeout se reporta como fallo.
- Con `NODE_ENV=production`, un error 500 simulado no expone `stack` ni mensajes internos.

### 7.2 CRUD

- `POST` con body válido crea exactamente una fila; la respuesta contiene los valores **normalizados** por Yep (por ejemplo `precio: "10"` → `10`, defaults aplicados) y no campos no declarados.
- `POST` con body inválido (falta requerido, `regexp`, `min`, `maxLength`, `unique`) responde 400 y **no inserta nada**: `count` antes y después es idéntico.
- Un campo no declarado en el body se descarta sin error; se comprueba que no se persiste ni se devuelve.
- `GET /:id` de un ID inexistente responde 404; de un ID existente devuelve la misma clave que se usó al crear (los strings conservan ceros iniciales).
- `PUT /:id` con body válido modifica solo los campos enviados; con body inválido no modifica la fila; con ID inexistente responde 404.
- `DELETE /:id` elimina la fila y una segunda llamada responde 404.
- Las PK compuestas requieren todos sus componentes: si falta uno, la respuesta es 400; `PUT` no permite cambiar componentes de la clave.

### 7.3 `list`

- `page >= 1`, `1 <= limit <= maxSize` (100 por defecto, o el `maxSize` configurado), `offset === (page - 1) * limit`.
- `data.length <= limit`; `pages === Math.ceil(total / limit)`; `total` coincide con un `count` independiente sobre la BD.
- Con el mismo `query`, paginar todas las páginas devuelve cada registro **una sola vez**, sin huecos ni duplicados.
- Los filtros se aplican realmente: para cada fila devuelta se recalcula el predicado en JS sobre el dataset semilla y debe cumplirse; ninguna fila que debería coincidir queda fuera.
- `in` y `between`: más/menos valores de los requeridos responden 400; `between` es inclusivo; `in` respeta el orden de los valores.
- Operadores de rango sobre atributos no comparables (boolean, JSON) responden 400 con un mensaje de operador no soportado.
- Un atributo desconocido o un operador desconocido responde 400, nunca un error SQL.
- Fechas SQL y en formato `changes` se comparan por instante, incluidos milisegundos.
- Los alias corcheteados documentados (`equal`, `igual`, `greater`, `mayor`, etc.) se tratan como contrato y deben pasar. El README actualizado (sección "Filtros y Paginacion") aclara que `campo=valor` significa igualdad, que los alias van dentro de corchetes y que `precio.mayor` / `precio__mayor` se interpretan como **nombres de campo completos**: si no existe un atributo con ese nombre literal, se espera 400 por filtro no permitido. Ya no hay discrepancia entre README e implementación en este punto.
- `like` y `notLike` están implementados en `FILTER_OPERATORS` pero no figuran en la tabla del README: se fuzzan como comportamiento de la implementación, sin elevarlos a contrato documentado.

### 7.4 Maestro/detalle

- `POST`/`PUT` del maestro con detalles válidos devuelve el maestro con sus detalles anidados y la FK (`ventaId`) apuntando al maestro creado, aunque el body intentara otra FK.
- Un detalle inválido (`cantidad: 0`, `producto: ""`, `min` incumplido) responde 400, **no crea la cabecera** y no deja detalles parciales: transacción revertida. Un campo no declarado dentro del detalle se descarta sin error, igual que en la cabecera.
- Los errores de detalle vienen agrupados por `modelName` (por ejemplo `errors.VentaItem.cantidad`) y `details.model` identifica el modelo que falló; los errores de la cabecera quedan en la raíz de `errors`.
- En `PUT`, cada lista de detalles enviada **reemplaza la colección completa** de esa asociación (el caso de lista vacía se verifica explícitamente en el fuzz); una colección **omitida se conserva**. Ningún detalle de **otra** cabecera se ve afectado. Evidencia previa: las 45 pruebas de `BaseService` pasan, incluida la que verifica el reemplazo sin `removeMissing`. No se asume borrado condicional por el flag.
- `POST /:id/:detail`, `PUT /:id/:detail/:detailId` y `DELETE /:id/:detail/:detailId` fuerzan la FK desde la ruta y respetan los schemas `create`/`update` del detalle. La comprobación de existencia del maestro solo se ejecuta si el recurso tiene `tenant` (`#detailParent` sale temprano si no); sin tenant no se exige 404 para un maestro inexistente. Un nombre de detalle inexistente responde 404 (antes respondía 500; ver riesgo 12).
- Las rutas individuales de detalle exigen **FK simple** y **un único componente de PK fuera de la FK**. Con FK compuesta o dos componentes propios en la PK del detalle, la respuesta es 400 (`"La ruta de detalle requiere un unico componente..."`), no un 404.
- Un nombre de detalle inexistente responde 400 o 404, nunca 500.
- Con PK compuesta de detalle, el par maestro + componente identifica una sola fila; `"001"` y `"1"` son claves distintas.

### 7.5 IAM y auditoría (fase 4)

- Sin token: `401`. Con token inválido: `401`. Con token válido sin el permiso `<recurso>.<operación>`: `403`.
- Con permiso, el comportamiento es idéntico al modo sin auth (mismos invariantes 7.2–7.4).
- Con `audit: true`, una escritura correcta genera al menos un evento de auditoría con `tableName`, `rowId` y `action` coherentes con la operación; una escritura rechazada no genera eventos.

## 8. Suites y matriz de cobertura

| Suite | Endpoints | Entradas fuzzeadas | Invariantes clave |
| --- | --- | --- | --- |
| `crud.test.js` | `GET/POST /api/productos`, `GET/PUT/DELETE /api/productos/:id` | bodies mutados, IDs inválidos, duplicados, tipos | 7.1, 7.2 |
| `list-query.test.js` | `GET /api/productos` | `page`, `limit`, operadores, alias, `in`/`between`, fechas, atributos | 7.1, 7.3 |
| `master-detail.test.js` | `POST/PUT /api/ventas`, rutas `/items` y `/cobros` | detalle anidado, reemplazo de colección enviada y conservación de la omitida, filas inválidas, nombres de detalle | 7.1, 7.4 |
| `composite-keys.test.js` | `/api/listas`, `/api/listas/:id/detalles/:detailId` | claves string con ceros, componentes faltantes, PK compuesta principal | 7.2, 7.4 |
| `regression-seeds.test.js` | los anteriores | semillas fijas de fallos ya corregidos | todas |

Cada `it` informa en su mensaje la semilla y el índice de iteración cuando falla, por ejemplo:

```txt
list-query / between con 3 valores — seed=1723591200000 iter=87
```

## 9. Ejecución, reproducibilidad y presupuesto

Variables de entorno:

| Variable | Por defecto | Uso |
| --- | --- | --- |
| `FUZZ_SEED` | `Date.now()` | Semilla del PRNG; al reproducir un fallo se fija al valor informado. |
| `FUZZ_ITERATIONS` | `200` | Iteraciones por propiedad en ejecución local. |
| `FUZZ_ITERATIONS` en CI | `50` | Valor sugerido cuando `CI` está definido: ejecución rápida con semillas fijas. |
| `FUZZ_PROFILE=deep` | desactivado | `2000+` iteraciones para ejecución nocturna o manual. |

Buenas prácticas de ejecución:

- Un solo proceso por suite; `npm test` / `node --test "fuzz/*.test.js"` paralela archivos, pero cada suite tiene su propia BD en memoria y su propio puerto.
- `try/finally` en cada suite: `api.close()`, `seq.close()` y `server.close()` siempre se ejecutan, incluso si falla una aserción.
- Timeout por petición con `AbortSignal.timeout(2000)`; timeout global de suite para detectar cuelgues.
- Cuando aparece un fallo: (1) fijar la semilla, (2) reducir la entrada a un caso mínimo, (3) agregarlo a `regression-seeds.test.js`, (4) corregir la causa, (5) volver a correr con la semilla original y con varias semillas nuevas.

Comandos previstos:

```bash
npm run test:fuzz                 # ejecuta la carpeta fuzz
FUZZ_SEED=1234 npm run test:fuzz  # reproduce una semilla (bash)
npm run lint                      # con fuzz en files y en las rutas del script
npm test                          # la suite existente no debe romperse
```

En PowerShell (entorno del repositorio), la reproducción se hace con `$env:FUZZ_SEED = "1234"; npm run test:fuzz`. `fuzz/helpers/random.js` lee `process.env` al cargarse, antes de generar cualquier entrada; las variables son la única forma soportada de fijar semilla e iteraciones porque `node --test` no reenvía argv a los archivos de prueba.

## 10. Fases de implementación y criterios de aceptación

| Fase | Trabajo | Criterio de aceptación |
| --- | --- | --- |
| 0 — Infraestructura | `fuzz/helpers/*`, PRNG, montaje `Seq`/SQLite/IAM, helper HTTP con timeout, script `test:fuzz`, ESLint | Un test smoke crea el servidor, hace login y lista recursos; se cierra sin fugas. |
| 1 — CRUD | `crud.test.js` con recursos simples y validación Yep | N iteraciones con varias semillas sin 500; ninguna escritura inválida modifica la BD. |
| 2 — `list` | `list-query.test.js` con generadores de query y verificación independiente de filtros | Paginación cubre el dataset sin duplicados; alias corcheteados como contrato; claves `.`/`__` tratadas como nombres de campo completos según el README actualizado. |
| 3 — Maestro/detalle | `master-detail.test.js` con `ventas`/`items`/`cobros`, reemplazo de la colección enviada, conservación de la omitida, rutas individuales | Rollback verificado; FK forzada; errores agrupados por `modelName`; contrato de reemplazo/conservación igual al documentado y ya verificado en `tests/base-service.test.js`. |
| 4 — PK compuestas + IAM + auditoría | `composite-keys.test.js`, permisos generados, eventos de auditoría | Ceros iniciales preservados; 401/403 correctos; restricción de FK simple + un componente de PK verificada; auditoría solo en escrituras confirmadas. |
| 5 — Regresión y CI | `regression-seeds.test.js`, `FUZZ_ITERATIONS`, perfil `deep`, scripts `test:fuzz`/`lint` actualizados | Semillas de fallos pasan de forma permanente; `npm test` (incluye `fuzz/`), `npm run lint` (con `fuzz` en rutas) y `npm run test:fuzz` verdes; `dist` sin cambios (no hay cambios de producción). |

## 11. Riesgos y puntos a confirmar durante el fuzz

1. **Alias de operadores (resuelto en el README)**: el README revisado ya solo muestra `precio[mayor]=10` dentro de la sección de filtros y aclara que `precio.mayor` y `precio__mayor` son nombres de campo completos. Eso coincide con `BaseService.#buildWhere` (`src/server/base/base-service.js`), que solo reconoce `/^([a-zA-Z0-9_]+)\[([a-zA-Z0-9_]+)\]$/` sin normalización previa. Se mantiene como caso de verificación de contrato: esas claves deben responderse como filtro sobre un campo inexistente (400), no como alias de `mayor`.
2. **`like`/`notLike`**: están implementados en `FILTER_OPERATORS` pero no aparecen en la tabla del README. El generador los incluye como "aceptados por la implementación", no como contrato documentado.
3. **`maxSize`**: se toma de la configuración del módulo (`this.#config.maxSize || 100`), no de un query param. Verificado: `?maxSize=99` no cambia el tamaño de página porque `#buildWhere` lo rechaza como atributo desconocido (400); la suite lo comprueba explícitamente.
4. **Fechas en PK y filtros**: se aceptan ISO y formato `changes`; hay que generar ambos y comprobar que se comparan por instante con milisegundos, no como texto.
5. **Concurrencia**: SQLite en memoria con una sola instancia por suite; no lanzar escrituras paralelas sobre la misma BD, porque los fallos serían del harness y no del código bajo prueba.
6. **Dependencias peer**: no importar `pdfmake` ni módulos de actualizaciones en el harness; las suites deben funcionar con las dependencias ya instaladas para `npm test`. No hay librerías de fuzz instaladas (ni `fast-check`, ni `supertest`; el script `fuzz` de `node_modules/yep` no es utilizable desde api-kit).
7. **`removeMissing` (resuelto en el README)**: el README ya no muestra el flag en el ejemplo y describe el contrato real: en `update`, cada lista enviada reemplaza la colección de esa asociación y las colecciones omitidas se conservan. `src/server/config/config-loader.js` solo normaliza el flag, que sigue sin consumidor, pero ya no hay discrepancia documental. El fuzz verifica reemplazo, lista vacía y conservación; las 45 pruebas de `BaseService` (incluida la del reemplazo sin `removeMissing`) son la evidencia previa. No se asume borrado condicional por el flag.
8. **Campos no declarados**: Yep construye el resultado solo con las claves del schema y descarta el resto sin error, en cabecera y en detalle. No se deben escribir invariantes que esperen 400 por este motivo.
9. **Detalle con FK compuesta o varios componentes de PK propios**: `createDetail` exige FK simple y `#detailWhere` exige un único componente de PK fuera de la FK; en otros casos responde 400. La suite de PK compuestas usa FK simple (`codListaPrecio`) + un componente (`codArticulo`).
10. **Hook global de limpieza**: importar `tests/helpers/seq.js` registra un `afterEach` que cierra las instancias `shared: false` tras cada `it`. Para lotes de iteraciones con estado sembrado, usar `shared: true` y cierre explícito.
11. **Descubrimiento automático**: `npm test` es `node --test` sin filtros, por lo que `fuzz/*.test.js` se ejecuta también en CI (Node 24). El presupuesto de iteraciones debe adaptarse con `CI`, y el script `lint` debe incluir `fuzz` además del array `files` de ESLint.
12. **500 corregido — detalle inexistente (cerrado)**: `createDetail`/`updateDetail`/`removeDetail` desestructuraban el resultado de `getAssociationIncludes().find(...)`, que es `undefined` si el nombre de detalle no existe: respondían 500. Se agregó `#detailAssociation`, que lanza `NotFoundError` (404). El caso reducido con `seed=1234` vive en `regression-seeds.test.js`.
13. **500 abierto — PK omitida en `create`**: un `POST` sin el componente de PK no autoincremental pasa el schema de Yep (no se marca `required` salvo que el atributo declare `allowNull: false`) y `seq` responde `SEQ_VALIDATION_NOT_NULL` con status 500. Intentar exigir toda PK en `create` rompe el contrato verificado por `tests/required-one-of-client.test.js`, donde la PK string se provee en el cliente. El fuzz evita ese input; queda documentado como incidencia pendiente, no como regresión verde.
14. **Envelope de IAM**: los 401/403 son producidos por la dependencia `iam`, cuyo cuerpo no incluye `errors` ni siempre `code` (el 403 incluye `stack`). `assertAuthError` comprueba solo el contrato real de esa dependencia (AGENTS.md: la dependencia es la fuente de verdad).
15. **Formato `changes`**: `YYYY-MM-DD_HH.mm.ss.SSSZZ` se convierte con `parseUrlDateTime` solo al castear filtros; los schemas de body con `yep.date()` lo rechazan. Los generadores lo usan únicamente en query.

## 12. Definición de "hecho"

- Existe `fuzz/` con las cinco suites y los helpers descritos.
- `npm run test:fuzz` pasa con `FUZZ_ITERATIONS=200` y al menos tres semillas distintas (verificadas: `1234`, `987654` y la semilla por defecto de `npm test`).
- `npm test` y `npm run lint` pasan; `package-lock.json` y `node_modules/` sin cambios por este trabajo.
- Cada bug **corregido** tiene su semilla reducida en `regression-seeds.test.js`; el 500 abierto de PK omitida queda documentado en el riesgo 13.
- `README.md` solo se actualiza si se implementa y verifica nueva funcionalidad; un plan de pruebas no la modifica.
