import "@stella/hermes-host/boot";
import { installStandInGuard } from "@stella/node-shared/shared/stand-in-guard";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import reactReconciler from "react-reconciler";
import * as reactReconcilerConstants from "react-reconciler/constants";
import * as viewIcons from "@stella/views/icons";
import path from "node:path";
import { defineAppRoot } from "../../../scripts/lib/module-paths.mjs";
import { bootMark } from "./services/boot-trace";
import { importTypeScript, installHostModuleLoader, installWorkerBoot, sharePackages } from "./services/hermes-modules";
import { kernelModule } from "./kernel/kernel-registry";
import { runHost } from "./app";

installStandInGuard();
sharePackages({
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "react/jsx-dev-runtime": jsxDevRuntime,
  "react-reconciler": reactReconciler,
  "react-reconciler/constants": reactReconcilerConstants,
  scheduler: require("scheduler") as unknown,
  "@stella/views/icons": viewIcons,
});
(globalThis as { __stellaKernelModule?: (spec: string) => unknown }).__stellaKernelModule = kernelModule;
installHostModuleLoader(importTypeScript);
installWorkerBoot();
defineAppRoot(path.resolve(import.meta.dir, "../../.."));
bootMark("host-start");
runHost({ bundled: false, runtimeBootFile: null }).catch((error: unknown) => {
  console.error("[host] boot failed:", error);
  process.exit(1);
});