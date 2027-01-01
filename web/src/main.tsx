import './renamed'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './app.css'
import './theme'
import { ErrorBoundary, reportError } from './resilience'

window.addEventListener('error', (event) => reportError(event.error ?? event.message))
window.addEventListener('unhandledrejection', (event) => reportError(event.reason))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fill>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
