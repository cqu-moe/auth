import { Component, StrictMode, type PropsWithChildren } from 'react'
import { createRoot } from 'react-dom/client'
import '@cqu-moe/theme/styles.css'
import '@cqu-moe/ui/styles.css'
import './index.css'
import App from './App.tsx'
import { ThemeProvider, Toaster } from '@cqu-moe/ui'
import { reportAppError, startTelemetry } from './lib/deferred-telemetry'

class AppErrorBoundary extends Component<PropsWithChildren> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: Error) { reportAppError(error) }
  render() {
    return this.state.failed ? <div role="alert">页面暂时不可用，请刷新后重试。</div> : this.props.children
  }
}

startTelemetry()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
      <Toaster />
    </ThemeProvider>
  </StrictMode>,
)
