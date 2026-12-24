import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const BACKEND_URL = 'http://127.0.0.1:18960'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      // ⭐ 只要请求路径以 /api 开头，全部自动转发给本机 18960 后端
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