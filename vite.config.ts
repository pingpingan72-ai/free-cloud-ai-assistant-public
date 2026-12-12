import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ command }) => ({
  base: command === "build" ? "/free-cloud-ai-assistant-public/" : "/",
  plugins: [react()],
}));
