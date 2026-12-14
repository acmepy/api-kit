# Tareas para incorporar middleware de Koa

El objetivo es montar api-kit en una aplicación Koa y conservar el comportamiento de la integración Express. Todas las tareas están pendientes.

## 1. Desacoplar el contexto de petición

- [x] Implementar `runWithContext(context, callback)` con `AsyncLocalStorage`, devolver el resultado del callback y actualizar sus consumidores y pruebas. Alinear también el tipo de retorno de `getContext()` con su comportamiento fuera de una petición. [Implementación](../src/server/context/request-context.js) · [Tipos públicos](../types/api-server.d.ts)
- [ ] Inicializar el contexto en el middleware de cada framework. Conservar el ID de transacción, la IP, la URL original que usa la paginación y los datos de auditoría. Incorporar el usuario, la sesión y el tenant después de autenticar, mediante la API de cada integración. Express ya lo hace en `expressContextMiddleware` y `syncAuthContext`; la parte de Koa se monta junto con el middleware en la tarea 3. [Montaje actual](../src/server/api.js) · [Tenant](../src/server/context/tenant-context.js)
- [x] Verificar que las peticiones concurrentes conservan su propio ID, usuario y tenant, incluso al esperar operaciones asíncronas y al manejar errores.

## 2. Confirmar el soporte de IAM

- [ ] Revisar las exportaciones públicas de la versión instalada y confirmar cómo se cubren en Koa el login, la sesión, el logout, los permisos, la selección de tenant y la verificación del token SSE. Actualmente la instalación expone `iam/express` y carece de una entrada `iam/koa`. Si faltan operaciones públicas necesarias, resolverlas en IAM antes de integrar rutas protegidas. Usar sus nombres y tipos directamente. [Autenticación](../src/server/install/auth.services.js) · [Auditoría](../src/server/install/audit.services.js)
- [ ] Verificar credenciales inválidas o vencidas, permisos denegados y aislamiento por tenant en ambos frameworks.

## 3. Montar la API y portar los handlers HTTP

- [ ] Definir y tipar la entrada pública para montar la API como middleware Koa. Registrar rutas mediante la interfaz nativa del router elegido, conservar prefijos y asegurar que las peticiones ajenas a api-kit continúen por la cadena de Koa. Definir cómo se registran las rutas personalizadas de cada framework. [API](../src/server/api.js) · [Carga de routers](../src/server/loaders/router-loader.js) · [Montaje de módulos](../src/server/base/base-module.js)
- [ ] Reutilizar los servicios y la lógica que construye las respuestas. Leer parámetros, query y cuerpo en el handler de cada framework y escribir las respuestas mediante su API HTTP. Cubrir CRUD, importación CSV, exportación, rutas deshabilitadas, ping, bienvenida, schema, OpenAPI, Postman e instalación de frontends. [Router base](../src/server/base/base-router.js) · [Instaladores](../src/server/install)
- [ ] Integrar el manejo de errores en la cadena de Koa y preservar el estado HTTP, el código de error, los detalles de validación y el ID de transacción. Revisar el logging de método, URL, IP, estado y duración. [Errores](../src/server/http/error-handler.js) · [Logger](../src/server/logger/index.js)
- [ ] Configurar parsers y middleware para CORS, cabeceras de seguridad, compresión y límites de peticiones con las API públicas de las dependencias elegidas. Verificar JSON inválido, CSV y límites de tamaño. [Middleware HTTP](../src/server/install/http-middleware.services.js)

## 4. Portar archivos y streaming

- [ ] Portar archivos estáticos, actualizaciones APK, subida multipart y el visor de logs. Verificar prefijos, métodos GET y HEAD, rangos de descarga, límites de subida y registro de descargas interrumpidas. [Estáticos](../src/server/install/static-files.services.js) · [Actualizaciones](../src/server/install/updates.services.js) · [Subida](../src/server/install/update-upload.js) · [Visor](../src/log-viewer/index.js)
- [ ] Portar el SSE de auditoría a una respuesta por stream de Koa. Verificar cabeceras, eventos, heartbeat, filtrado por permisos y tenant, cierre por revocación, vencimiento o cambio de tenant, y limpieza al desconectarse el cliente. [SSE](../src/server/install/audit.services.js) · [Documentación de Koa](https://koajs.com/#response)

## 5. Verificar y documentar

- [ ] Ejecutar la suite de Express y agregar pruebas HTTP con una aplicación Koa real. Comparar contratos de respuesta, autorización, errores y comportamiento con rutas de la aplicación anfitriona antes y después del middleware.
- [ ] Verificar el build, las exportaciones y los tipos de la entrada pública. Actualizar el README con el montaje y las opciones que se hayan implementado y probado.
