// Copies the font from npm into public/vendor, so the site loads nothing from other hosts.
import { cpSync, mkdirSync } from "node:fs";

mkdirSync("public/vendor", { recursive: true });
cpSync("node_modules/@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2", "public/vendor/hanken-grotesk.woff2");
