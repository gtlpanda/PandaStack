# Frontend file templates

The file templates for scaffold-app's Phase 4 (`client/`). Each `####` heading is a file path relative to the project root; a heading marked "only if" is written only when that module is enabled. Write each file as given, filling in the `{placeholders}`.

#### `client/package.json`
```json
{
  "name": "{project-name}-client",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview"
  },
  "dependencies": {
    "@fontsource-variable/inter": "^5",
    "@fontsource-variable/jetbrains-mono": "^5",
    "@vueuse/core": "^14",
    "class-variance-authority": "^0.7",
    "clsx": "^2",
    "lucide-vue-next": "^0.577",
    "pinia": "^3",
    "reka-ui": "^2",
    "tailwind-merge": "^3",
    "tailwindcss": "^4",
    "tw-animate-css": "^1",
    "vue": "^3.5",
    "vue-router": "^5"
  },
  "devDependencies": {
    "@tailwindcss/vite": "^4",
    "@vitejs/plugin-vue": "^6",
    "vite": "^7"
  }
}
```

If **tests** module enabled, add `"happy-dom": "^20"`, `"vitest": "^4"` to devDependencies and `"test": "vitest run"`, `"test:watch": "vitest"` to scripts.

#### `client/vite.config.js`
```javascript
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [
    vue(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    },
  },
  server: {
    port: {client-port},
    proxy: {
      '/api': {
        target: 'http://localhost:{server-port}',
        changeOrigin: true,
      },
    },
  },
})
```

If **tests** enabled, add to the config:
```javascript
test: {
  environment: 'happy-dom',
  globals: true,
},
```

#### `client/index.html`
```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" href="/favicon.ico" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>{Project Name}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
```

#### `client/src/main.js`
```javascript
import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import './assets/main.css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')
```

#### `client/src/assets/main.css`
```css
@import 'tailwindcss';
@import 'tw-animate-css';

@custom-variant dark (&:is(.dark *));

:root {
  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --card: oklch(1 0 0);
  --card-foreground: oklch(0.145 0 0);
  --popover: oklch(1 0 0);
  --popover-foreground: oklch(0.145 0 0);
  --primary: oklch(0.205 0 0);
  --primary-foreground: oklch(0.985 0 0);
  --secondary: oklch(0.97 0 0);
  --secondary-foreground: oklch(0.205 0 0);
  --muted: oklch(0.97 0 0);
  --muted-foreground: oklch(0.556 0 0);
  --accent: oklch(0.97 0 0);
  --accent-foreground: oklch(0.205 0 0);
  --destructive: oklch(0.577 0.245 27.325);
  --destructive-foreground: oklch(0.577 0.245 27.325);
  --border: oklch(0.922 0 0);
  --input: oklch(0.922 0 0);
  --ring: oklch(0.708 0 0);
  --radius: 0.625rem;
}

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --color-card: var(--card);
  --color-card-foreground: var(--card-foreground);
  --color-popover: var(--popover);
  --color-popover-foreground: var(--popover-foreground);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary);
  --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted);
  --color-muted-foreground: var(--muted-foreground);
  --color-accent: var(--accent);
  --color-accent-foreground: var(--accent-foreground);
  --color-destructive: var(--destructive);
  --color-destructive-foreground: var(--destructive-foreground);
  --color-border: var(--border);
  --color-input: var(--input);
  --color-ring: var(--ring);
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);

  --font-sans: 'Inter Variable', ui-sans-serif, system-ui, sans-serif;
  --font-mono: 'JetBrains Mono Variable', ui-monospace, monospace;
}

@layer base {
  * {
    @apply border-border;
  }
  body {
    @apply bg-background text-foreground font-sans antialiased;
  }
}
```

#### `client/src/lib/utils.js`
```javascript
import { clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs) {
  return twMerge(clsx(inputs))
}
```

#### shadcn-vue components

Initialize shadcn-vue components in `client/src/components/ui/`. Generate the following primitives:
- `button/` (Button.vue + index.js)
- `input/` (Input.vue + index.js)
- `card/` (Card.vue, CardHeader.vue, CardTitle.vue, CardDescription.vue, CardContent.vue, CardFooter.vue + index.js)
- `badge/` (Badge.vue + index.js)
- `separator/` (Separator.vue + index.js)
- `dropdown-menu/` (DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator + index.js)
- `dialog/` (Dialog, DialogTrigger, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter + index.js)
- `avatar/` (Avatar, AvatarImage, AvatarFallback + index.js)

Use the standard shadcn-vue component source code with Reka UI headless primitives, class-variance-authority for variants, and the `cn()` utility.

**IMPORTANT**: Run `npx shadcn-vue@latest init` and `npx shadcn-vue@latest add button input card badge separator dropdown-menu dialog avatar` in the client directory to generate these properly. Do NOT hand-write shadcn components — use the CLI.

#### `client/src/composables/useApi.js`
```javascript
/**
 * Thin wrapper around fetch for API calls.
 * Handles JSON parsing, error responses, credentials, and workspace context.
 */
let _wsStoreModule = null

export function useApi() {
  async function request(url, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...options.headers }

    // Inject active workspace ID header (lazy import avoids circular deps)
    try {
      if (!_wsStoreModule) {
        _wsStoreModule = await import('@/stores/workspace')
      }
      const wsStore = _wsStoreModule.useWorkspaceStore()
      if (wsStore.current?.id) {
        headers['X-Workspace-Id'] = String(wsStore.current.id)
      }
    } catch {
      // Store not initialized yet — skip header
    }

    const res = await fetch(url, {
      headers,
      credentials: 'include',
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    })

    const data = await res.json().catch(() => null)

    if (!res.ok) {
      const error = new Error(data?.error || `Request failed: ${res.status}`)
      error.status = res.status
      error.code = data?.code || null
      throw error
    }

    return data
  }

  return {
    get: (url) => request(url),
    post: (url, body) => request(url, { method: 'POST', body }),
    put: (url, body) => request(url, { method: 'PUT', body }),
    del: (url) => request(url, { method: 'DELETE' }),
  }
}
```

**IMPORTANT**: If the workspaces module is DISABLED, remove the workspace header injection block from useApi. Keep it simple — just headers, credentials, JSON parsing, error handling.

#### `client/src/stores/auth.js`
```javascript
import { ref } from 'vue'
import { defineStore } from 'pinia'
import { useApi } from '@/composables/useApi'

export const useAuthStore = defineStore('auth', () => {
  const api = useApi()
  const user = ref(null)
  const checked = ref(false)
  const isAuthenticated = ref(false)

  async function checkSession() {
    if (checked.value) return
    try {
      const data = await api.get('/api/auth/me')
      user.value = data.user
      isAuthenticated.value = !!data.user
    } catch {
      user.value = null
      isAuthenticated.value = false
    } finally {
      checked.value = true
    }
  }

  async function login(email, password) {
    const data = await api.post('/api/auth/login', { email, password })
    user.value = data.user
    isAuthenticated.value = true
    checked.value = true
    return data.user
  }

  async function register(email, password, name) {
    const data = await api.post('/api/auth/register', { email, password, name })
    user.value = data.user
    isAuthenticated.value = true
    checked.value = true
    return data.user
  }

  async function logout() {
    try { await api.post('/api/auth/logout') } catch { /* best-effort */ }
    user.value = null
    isAuthenticated.value = false
  }

  return { user, checked, isAuthenticated, checkSession, login, register, logout }
})
```

#### `client/src/stores/workspace.js` (only if workspaces enabled)
```javascript
import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import { useApi } from '@/composables/useApi'

export const useWorkspaceStore = defineStore('workspace', () => {
  const api = useApi()
  const workspaces = ref([])
  const loading = ref(false)
  const error = ref(null)
  let _fetchPromise = null

  const current = computed(() => {
    if (workspaces.value.length === 0) return null
    return workspaces.value.find((w) => w.is_default) || workspaces.value[0]
  })

  const isAdmin = computed(() => current.value?.role === 'admin')

  async function fetchWorkspaces() {
    if (_fetchPromise) return _fetchPromise
    _fetchPromise = (async () => {
      loading.value = true
      error.value = null
      try {
        const data = await api.get('/api/workspaces')
        workspaces.value = data.workspaces || []
      } catch (err) {
        error.value = err.message
        workspaces.value = []
      } finally {
        loading.value = false
      }
    })()
    try { await _fetchPromise } finally { _fetchPromise = null }
  }

  async function refetch() {
    _fetchPromise = null
    await fetchWorkspaces()
  }

  async function setActive(workspaceId) {
    await api.put('/api/auth/profile', { default_workspace_id: workspaceId })
    workspaces.value = workspaces.value.map((ws) => ({
      ...ws, is_default: ws.id === workspaceId,
    }))
  }

  const members = ref([])
  const pendingInvites = ref([])
  const membersLoading = ref(false)

  async function fetchMembers(workspaceId) {
    if (!workspaceId) return
    membersLoading.value = true
    try {
      const data = await api.get(`/api/workspaces/${workspaceId}/members`)
      members.value = data.members || []
      pendingInvites.value = data.pending_invites || []
    } catch {
      members.value = []
      pendingInvites.value = []
    } finally {
      membersLoading.value = false
    }
  }

  async function cancelInvite(workspaceId, inviteId) {
    await api.del(`/api/workspaces/${workspaceId}/invites/${inviteId}`)
    pendingInvites.value = pendingInvites.value.filter((i) => String(i.id) !== String(inviteId))
  }

  async function removeMember(workspaceId, userId) {
    const data = await api.del(`/api/workspaces/${workspaceId}/members/${userId}`)
    members.value = members.value.filter((m) => m.user_id !== userId)
    return data
  }

  return {
    workspaces, loading, error,
    current, isAdmin,
    members, pendingInvites, membersLoading,
    fetchWorkspaces, refetch, setActive, fetchMembers, cancelInvite, removeMember,
  }
})
```

#### `client/src/router/index.js`

Router with auth guards. Pattern:
- `/login` — guest route (meta: { guest: true })
- `/` — redirect to `/dashboard`
- `/dashboard` — DashboardView (empty shell)
- `/profile` — ProfileView
- `/settings` — SettingsView (if workspaces enabled)
- `/billing` — BillingView (if billing enabled)

Auth guard in `beforeEach`:
```javascript
router.beforeEach(async (to) => {
  const auth = useAuthStore()
  if (!auth.checked) await auth.checkSession()
  const loggedIn = auth.isAuthenticated || auth.user
  if (!to.meta.guest && !loggedIn) return { name: 'login' }
  if (to.meta.guest && loggedIn) return { name: 'dashboard' }
})
```

If landing page enabled, add `/` as the landing route (guest) and `/dashboard` as the authenticated home.

#### `client/src/App.vue`

App shell. Pattern:
- If authenticated: show sidebar + main content area with `<RouterView />`
- If not authenticated: show `<RouterView />` only (login page fills the screen)
- On mount: if user exists, fetch workspaces (if workspaces enabled)

The sidebar should contain:
- App name/logo at top
- Nav links: Dashboard, (other pages TBD)
- Bottom section: user avatar/name, dropdown with Profile, Settings (if workspaces), Billing (if billing), Logout

#### `client/src/views/LoginView.vue`

Login page (Passport-backed email/password). Pattern:
- Centered card on the screen with the app name as the title.
- A reactive `mode` ref toggles between `'login'` and `'register'` — clicking the link beneath the form swaps which fields render and which store action runs.
- Login fields: `email`, `password`. Register fields: `name`, `email`, `password` (with `minlength=8`).
- On submit:
  - In login mode: `await auth.login(email, password)`
  - In register mode: `await auth.register(email, password, name)`
- On success: `router.push({ name: 'dashboard' })`. On caught error: set an `error` ref to `err.message` so the form can render it.
- Use the shadcn `Input`, `Button`, and `Card` primitives. The submit button shows a "Signing in…" / "Creating account…" label while the request is in flight, and is disabled when the form is invalid (use `:disabled="loading || !email || !password"`).
- Mark the password field as `autocomplete="current-password"` in login mode and `autocomplete="new-password"` in register mode. Mark the email field as `autocomplete="email"`. These hints help password managers behave correctly.

Skeleton:
```vue
<script setup>
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const router = useRouter()

const mode = ref('login') // 'login' | 'register'
const email = ref('')
const password = ref('')
const name = ref('')
const error = ref('')
const loading = ref(false)

async function handleSubmit() {
  error.value = ''
  loading.value = true
  try {
    if (mode.value === 'login') {
      await auth.login(email.value, password.value)
    } else {
      await auth.register(email.value, password.value, name.value)
    }
    router.push({ name: 'dashboard' })
  } catch (err) {
    error.value = err.message || 'Something went wrong'
  } finally {
    loading.value = false
  }
}
</script>
```

#### `client/src/views/DashboardView.vue`

Empty dashboard shell:
```vue
<script setup>
</script>

<template>
  <div class="p-6">
    <h1 class="text-2xl font-semibold tracking-tight">Dashboard</h1>
    <p class="text-muted-foreground mt-1">Your app starts here.</p>
  </div>
</template>
```

#### `client/src/views/ProfileView.vue`

Profile editing page:
- Show current name and email (email read-only)
- Edit name with save button
- Use `api.put('/api/auth/profile', { name })` to save
- Success/error feedback

#### `client/src/views/SettingsView.vue` (only if workspaces enabled)

Workspace settings page with tabs:
- **General** tab: workspace name (editable for admins), workspace slug (read-only)
- **Members** tab: list members with roles, invite form (email + role), remove member button, cancel invite button. Admin-only actions gated by `isAdmin` computed.

#### `client/src/views/BillingView.vue` (only if billing enabled)

Billing page skeleton:
- Current plan display
- Credit balance (if credit system)
- "Manage Subscription" button → Stripe portal
- "Upgrade" button → Stripe checkout

#### `client/src/views/LandingView.vue` (only if landing page enabled)

Public landing page:
- Header with app name + "Login" button
- Hero section: heading, subheading, CTA button ("Get Started" → /login)
- 3-column feature grid (icon + title + description, placeholder content)
- Footer with copyright
- All placeholder text — user replaces copy later
