// ============================================================
// COSTRA — Entry point
// ============================================================

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { AuthProvider } from './lib/auth'
import { WagmiProvider } from 'wagmi'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { config } from './config'

// Import console & tracing capture (Arc Studio sandbox)
import './console-capture'
import './tracing'

const root = document.getElementById('root')
if (!root) throw new Error('No #root element found')

const queryClient = new QueryClient()

createRoot(root).render(
  <StrictMode>
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider><App /></AuthProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
)
