import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "dist-consumers/", "node_modules/", "coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "no-console": "warn"
    }
  },
  {
    files: ["src/cli.ts", "consumers/sheet-daily/check-google.ts", "tools/zg/main.ts"],
    rules: {
      "no-console": "off"
    }
  }
);
