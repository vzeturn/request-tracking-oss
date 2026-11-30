import '@fontsource/be-vietnam-pro/vietnamese-400.css';
import '@fontsource/be-vietnam-pro/vietnamese-500.css';
import '@fontsource/be-vietnam-pro/vietnamese-600.css';
import '@fontsource/be-vietnam-pro/latin-400.css';
import '@fontsource/be-vietnam-pro/latin-500.css';
import '@fontsource/be-vietnam-pro/latin-600.css';
import '@fontsource/be-vietnam-pro/vietnamese-700.css';
import '@fontsource/be-vietnam-pro/latin-700.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import './styles.css';
import './hoian.css';
import './nav.css';
import './mobile.css';
import './layout.css';
import './customers.css';
import './futurism.css';
import './motion.css';
import './i18n/bi.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ApiError } from './api';
import { App } from './App';
import { initTheme } from './components/Theme';
import { ToastProvider } from './components/ui';
import { initInstallPrompt } from './install';
import { initSentry, rootErrorOptions } from './observability/sentry';
import { registerServiceWorker } from './push';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      // Retrying cannot fix a refusal or a missing record; only transient failures are retried.
      retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
    },
  },
});

// Error reporting first (RT-0679): a no-op unless the build was given VITE_SENTRY_DSN.
initSentry();
initTheme();
registerServiceWorker();
initInstallPrompt();

// One-tap owner answer links (F3, RT-1537) open without sign-in, outside the signed-in app shell.
const OwnerAnswer = lazy(() => import('./pages/OwnerAnswer').then((m) => ({ default: m.OwnerAnswer })));
const root = createRoot(document.getElementById('root')!, rootErrorOptions());
if (window.location.pathname.startsWith('/a/')) {
  root.render(<StrictMode><Suspense fallback={null}><OwnerAnswer /></Suspense></StrictMode>);
} else root.render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ToastProvider><App /></ToastProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
