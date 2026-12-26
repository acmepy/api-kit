import { emitWarning } from 'node:process';
export { createLogViewer, parseLogLine, version } from 'api/log/viewer';

emitWarning('El import "api/log-viewer" está obsoleto. Usa "api/log/viewer".', {
  type: "DeprecationWarning",
  code: "API_KIT_LOG_VIEWER_DEPRECATED",
});
//# sourceMappingURL=api-log-viewer-legacy.js.map
