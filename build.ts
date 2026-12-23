import { build } from "esbuild";
import manifest from "./manifest.ts";

const banner = [
    `// @description ${manifest.description}`,
    `// @version ${manifest.version}`,
    `// @author ${manifest.author}`,
    `// @platform ${manifest.platform}`,
    `// @min-sunbird ${manifest.minSunbird}`,
    `// @permissions ${manifest.permissions.join(" ")}`
].join("\n");

await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "iife",
    target: "es2023",
    logLevel: "warning",
    banner: { js: banner },
    outfile: "dist/maple-rpc.js"
});

console.log("built dist/maple-rpc.js");
