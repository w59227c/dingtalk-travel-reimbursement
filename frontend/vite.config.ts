import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { gzipSync } from 'node:zlib'

import vue from '@vitejs/plugin-vue'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
import { defineConfig } from 'vite'

export default defineConfig({
  // Vite copies public/ verbatim and serves it outside server.fs.deny.
  publicDir: false,
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Keep initial controls together for compression. Admin and other
          // on-demand controls still stay with their respective lazy views.
          groups: [
            { name: 'framework', test: /node_modules\/(?:@vue|vue|vue-router|axios|pinia)\//, priority: 3 },
            { name: 'ui-initial', test: /node_modules\/element-plus\//, tags: ['$initial'], priority: 2 },
            { name: 'ui', test: /node_modules\/element-plus\//, entriesAware: true, priority: 1 },
            { name: 'stores-initial', test: /\/src\/stores\//, tags: ['$initial'], priority: 1 },
            { name: 'stores', test: /\/src\/stores\//, entriesAware: true },
          ],
        },
      },
    },
  },
  plugins: [
    {
      name: 'precompress-web-assets',
      apply: 'build',
      generateBundle: {
        order: 'post',
        handler(_, bundle) {
          // Compress the final hashed files once. Nginx serves the original to identity clients.
          for (const asset of Object.values(bundle)) {
            if (!/^assets\/.+\.(?:m?js|css)$/.test(asset.fileName)) continue
            const source = asset.type === 'chunk' ? asset.code : asset.source
            if (Buffer.byteLength(source) < 1024) continue
            this.emitFile({
              type: 'asset', fileName: `${asset.fileName}.gz`, source: gzipSync(source, { level: 9 }),
            })
          }
        },
      },
    },
    {
      name: 'project-icon',
      configureServer(server) {
        server.middlewares.use((request, _response, next) => {
          if (request.url?.split('?')[0] === '/project-icon.png') request.url = '/public/project-icon.png'
          next()
        })
      },
      async generateBundle() {
        const source = await readFile(join(this.environment.config.root, 'public/project-icon.png'))
        this.emitFile({ type: 'asset', fileName: 'project-icon.png', source })
      },
    },
    vue(),
    AutoImport({
      dts: false,
      resolvers: [ElementPlusResolver()],
    }),
    Components({
      dts: false,
      resolvers: [ElementPlusResolver()],
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    fs: {
      // Keep all Vite defaults when adding the repository's private export patterns.
      deny: [
        '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
        '*.private.json', 'production-oa-*.json',
      ],
    },
    strictPort: true,
    allowedHosts: process.env.DINGTALK_DEV_PUBLIC_HOST
      ? [process.env.DINGTALK_DEV_PUBLIC_HOST]
      : [],
    hmr: process.env.DINGTALK_DEV_PUBLIC_HOST
      ? {
          clientPort: 443,
          host: process.env.DINGTALK_DEV_PUBLIC_HOST,
          protocol: 'wss',
        }
      : undefined,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
})
