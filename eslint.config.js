import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "node_modules", ".wrangler", "worker-configuration.d.ts", "public/vendor"] },
  ...tseslint.configs.recommended,
);
