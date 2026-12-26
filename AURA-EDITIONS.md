# Aura POS editions

Merge src and tests into the folder containing package.json. Preserve existing files.
No database migration or npm package is needed. Keep one schema in both editions.

## Connect the new files

1. In src/main/index.ts add this import.

```ts
import { registerEditionIpc } from './editionIpc'
```

Inside your existing app.whenReady().then callback call registerEditionIpc() once before the first createWindow(). Keep existing database startup code. Do not register handlers inside createWindow.

2. In src/preload/index.ts add this top-level import. Keep contextIsolation enabled and nodeIntegration disabled in BrowserWindow.

```ts
import './editionBridge'
```

3. In src/renderer/src/main.tsx import the provider.

```tsx
import { EditionProvider } from './contexts/EditionContext'
```

Replace only the App element, leaving StrictMode, language and theme providers in place.

```tsx
<EditionProvider>
  <App />
</EditionProvider>
```

4. In src/renderer/src/components/Header.tsx import EditionBadge from './EditionBadge' and insert <EditionBadge /> after the closing h2 tag. Adjust the relative path if Header lives elsewhere.

5. If your TypeScript projects use explicit include lists, append "src/shared/**/*.d.ts" to the include array of both tsconfig.node.json and tsconfig.web.json if missing. Keep the rest of each array.

## Test in PowerShell

From the project root, with Node 24, run these commands individually. Stop the dev process before changing editions.

```powershell
node --test tests/aura-editions.test.mjs
npm run typecheck
Remove-Item Env:AURA_PREVIEW_EDITION -ErrorAction SilentlyContinue
npm run dev
```

Expect Standard. Close the app and stop the process, then run the following.

```powershell
$env:AURA_PREVIEW_EDITION = 'pro'
npm run dev
```

Expect Pro. Stop the process and clear the preview variable.

```powershell
Remove-Item Env:AURA_PREVIEW_EDITION
```

Use npm run typecheck only if your package.json defines that script.

## Integrating future modules

Use the same feature key for the navigation item and page. In a renderer component under src/renderer/src/components use the following patterns with your real page components.

```tsx
import { FeatureGate, useEdition } from '../contexts/EditionContext'

// Inside a component
const { can } = useEdition()
const showPurchases = can('purchases')

// In JSX
<FeatureGate feature="purchases">
  <PurchasesPage />
</FeatureGate>
```

In main, register each protected IPC handler through handleFeature. Example for a future module in src/main, once listPurchases exists.

```ts
import { handleFeature } from './editionIpc'

handleFeature('purchases:list', 'purchases', () => listPurchases())
```

Expose only specific methods via preload. Never expose raw invoke, SQL or an edition setter. Validate the sender, input and user permissions separately. Use access.requireFeature('purchases') in services also called outside IPC. Do not accept the feature key from the renderer. Restrict manual stock changes to their allowed movement types.

For a new sale, call access.checkCheckout(balanceMinor, customerId) after calculating the remaining invoice balance from SQLite inside the transaction, before commit. Roll back on failure. Do not use this check for returns. Confirm that the customer exists. For Standard, split payments are allowed when the final balance is zero.

The policy in src/main/editionPolicy.ts controls access only for operations wired to it. Feature availability does not create pages. Packaged builds default to Standard. Before distributing Pro, replace the development selection with trusted license verification and keep the current feature checks. Plan read access to historical records when a license expires.
