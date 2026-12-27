import { defineConfig, loadEnv } from 'vite'
import posthog from '@posthog/rollup-plugin'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { themeInitScript } from '@cqu-moe/theme'
import { staticAssetHeaders } from './asset-headers'
import { postHogGzip } from './posthog-gzip'

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env }
  const uploadMaps = Boolean(env.POSTHOG_CLI_API_KEY)
  if (uploadMaps && env.POSTHOG_CLI_PROJECT_ID !== '662666') throw new Error('Auth source maps must target PostHog project 662666')
  return {
    plugins: [
      react(),
      tailwindcss(),
      postHogGzip(),
      {
        name: 'theme-init',
        transformIndexHtml: () => [
          { tag: 'script', children: themeInitScript, injectTo: 'head-prepend' },
        ],
      },
      {
        name: 'static-asset-headers',
        enforce: 'post',
        generateBundle(_, bundle) {
          this.emitFile({ type: 'asset', fileName: '_headers', source: staticAssetHeaders(Object.keys(bundle)) })
        },
      },
      ...(uploadMaps ? [posthog({
        personalApiKey: env.POSTHOG_CLI_API_KEY!,
        projectId: env.POSTHOG_CLI_PROJECT_ID,
        host: 'https://us.posthog.com',
        sourcemaps: {
          releaseName: 'auth-web',
          releaseVersion: env.VITE_RELEASE,
          releaseMode: 'symbol-set',
          deleteAfterUpload: true,
        },
      })] : []),
    ],
    build: {
      sourcemap: uploadMaps ? 'hidden' : false,
      rollupOptions: {
        output: {
          // Keep stable runtime code cacheable when only an application route changes.
          manualChunks(id) {
            if (/\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom)\//.test(id)) return 'react'
          },
        },
      },
    },
    server: {
      port: 5173,
      proxy: {
        '/api': { target: 'http://localhost:8787', ws: true },
      },
    },
  }
})
