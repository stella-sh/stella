// Main's entry. Imports evaluate in order: hidden Windows spawns and the HTTP proxy are in place
// before anything main-process.js imports can start a process or a request.
import "./bootstrap/windows-hidden-spawns.js";
import "@stella/node-shared/shared/http-proxy.js";
import "./main-process.js";
