import { fileURLToPath } from "node:url";
import { createExtensionBuildConfig } from "../../extension-template/vite.config.mjs";

export default createExtensionBuildConfig(
  fileURLToPath(new URL(".", import.meta.url)),
);
