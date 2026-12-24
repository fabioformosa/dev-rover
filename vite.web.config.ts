import path from "node:path"
import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const WEB = path.join(ROOT, "web")

/**
 * Development-only mock of the local API, used by `npm run dev:web` so Vite HMR needs no running
 * plugin. Production builds never include this plugin and are served by the authenticated server.
 */
function devMockApi(): Plugin {
  return {
    name: "dev-rover-ui-dev-mock-api",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1")
        if (url.pathname === "/api/session" && req.method === "POST") {
          req.on("end", () => {
            res.statusCode = 200
            res.setHeader("Content-Type", "application/json; charset=utf-8")
            res.setHeader("Set-Cookie", "dev_rover_ui_session=dev-mock; HttpOnly; SameSite=Strict; Path=/")
            res.end(JSON.stringify({ authenticated: true }))
          })
          req.resume()
          return
        }
        if (url.pathname === "/api/status" && req.method === "GET") {
          res.statusCode = 200
          res.setHeader("Content-Type", "application/json; charset=utf-8")
          res.end(JSON.stringify({ project: { name: "dev-project", directory: process.cwd() }, server: { version: "dev" } }))
          return
        }
        next()
      })
    },
  }
}

export default defineConfig(({ command }) => ({
  root: WEB,
  base: "/",
  plugins: [react(), ...(command === "serve" ? [devMockApi()] : [])],
  build: {
    outDir: path.join(ROOT, "dist", "ui"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
}))
