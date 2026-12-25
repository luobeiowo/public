import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const BACKEND_PORT = process.env.WARROOM_PORT || '18960'
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      // 只要请求路径以 /api 开头，全部自动转发给本机后端（默认 18960，可通过 WARROOM_PORT 覆盖）
      '/api': {
        target: BACKEND_URL,
        changeOrigin: true,
        timeout: 0,
        proxyTimeout: 0,
        headers: {
          // 顺手带上后端期望的来源头，防止 control-auth.mjs 误拦
          Origin: BACKEND_URL,
        },
      },
    },
  },
})