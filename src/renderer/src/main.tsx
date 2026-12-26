import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import App from './App'
import { LanguageProvider } from './contexts/LanguageContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { EditionProvider } from './contexts/EditionContext'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <LanguageProvider>
        <EditionProvider>
          <App />
        </EditionProvider>
      </LanguageProvider>
    </ThemeProvider>
  </StrictMode>
)
