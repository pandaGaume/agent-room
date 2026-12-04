import { defineConfig } from "tsup";

export default defineConfig([
    {
        entry: { index: "src/index.ts" },
        format: ["esm"],
        target: "es2022",
        dts: true,
        sourcemap: true,
        clean: false,
    },
    {
        // The command line: its own file, so that importing the library runs nothing.
        entry: { cli: "src/cli.ts" },
        format: ["esm"],
        target: "es2022",
        sourcemap: true,
        clean: false,
        banner: { js: "#!/usr/bin/env node" },
    },
]);
