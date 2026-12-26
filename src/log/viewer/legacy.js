import { emitWarning } from "node:process";

emitWarning('El import "api/log-viewer" está obsoleto. Usa "api/log/viewer".', {
  type: "DeprecationWarning",
  code: "API_KIT_LOG_VIEWER_DEPRECATED",
});

export { createLogViewer, parseLogLine, version } from "api/log/viewer";
