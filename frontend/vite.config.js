import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // ws:true so the WebSocket live-monitor (/api/watch/ws) is upgraded and
      // forwarded to the backend, not just plain HTTP/SSE requests.
      '/api': { target: 'http://localhost:8000', ws: true },
    },
  },
})
