import { mkdirSync, writeFileSync } from "node:fs";

const response = await fetch("https://raw.githubusercontent.com/sunbird-tools/sunbird/main/crates/runtime/phoenix.d.ts");
if (!response.ok) throw new Error(`phoenix.d.ts: HTTP ${response.status}`);
mkdirSync("types", { recursive: true });
writeFileSync("types/phoenix.d.ts", await response.text());
console.log("wrote types/phoenix.d.ts");
