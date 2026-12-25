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
  const sendJson = (res: { statusCode: number; setHeader: (name: string, value: string) => void; end: (body: string) => void }, body: unknown, status = 200) => {
    res.statusCode = status
    res.setHeader("Content-Type", "application/json; charset=utf-8")
    res.end(JSON.stringify(body))
  }
  return {
    name: "dev-rover-ui-dev-mock-api",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1")
        if (url.pathname === "/api/session" && req.method === "POST") {
          req.on("end", () => {
            res.setHeader("Set-Cookie", "dev_rover_ui_session=dev-mock; HttpOnly; SameSite=Strict; Path=/")
            sendJson(res, { authenticated: true })
          })
          req.resume()
          return
        }
        if (url.pathname === "/api/status" && req.method === "GET") {
          sendJson(res, { project: { name: "dev-project", directory: process.cwd() }, server: { version: "dev" } })
          return
        }
        if (url.pathname === "/api/projects" && req.method === "GET") {
          sendJson(res, { projects: [], active: { state: "none" } })
          return
        }
        if (url.pathname === "/api/projects/active" && req.method === "GET") {
          sendJson(res, { active: { state: "none" } })
          return
        }
        if (url.pathname === "/api/folders/suggestions" && req.method === "POST") {
          req.on("end", () => sendJson(res, { suggestions: [] }))
          req.resume()
          return
        }
        if (url.pathname === "/api/folders/browse" && req.method === "GET") {
          sendJson(res, {
            roots: [{ id: "d_dev_home", label: "Home", kind: "home" }],
            current: { id: "d_dev_home", name: "~", marker: null },
            crumbs: [{ id: "d_dev_home", name: "~" }],
            entries: [],
            suggestions: [],
          })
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
    outDir: process.env.DEV_ROVER_UI_OUT ?? path.join(ROOT, "dist", "ui"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
}))
