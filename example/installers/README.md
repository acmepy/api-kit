# Descargas con token

Ejecuta `npm run dev` desde la raiz de api-kit y abre:

`http://localhost:3000/installers-example/`

1. Publica `app-debug.apk` y `output-metadata.json` desde `http://localhost:3000/installers/android/upload`, usando Basic Auth con `admin` / `1234`. Tambien puedes colocar los archivos en `example/data/installers/android/`.
2. En la pagina del ejemplo, pulsa **Generar enlaces** con `admin` / `1234`.
3. Pulsa **Descargar APK** o **Descargar metadata JSON**. Los enlaces llevan el JWT en `?token=...`; el navegador hace la descarga directamente.

El ejemplo no incluye un APK. Usa los nombres configurados en `example/app.js`; si faltan los archivos, las descargas responden `404`.

El montaje mantiene `auth: true` y habilita `tokenInQuery: true`. Sin token ni encabezado de autenticacion responde `401`. La subida sigue requiriendo encabezados, aunque las descargas acepten el parametro. La pagina no guarda la sesion en localStorage ni imprime el token; los enlaces lo contienen y deben tratarse como credenciales. Los logs de api-kit lo ocultan.

La interfaz esta en `example/public/installers/`. Se sirve solo desde el servidor de ejemplo, no se instala automaticamente en proyectos consumidores.
