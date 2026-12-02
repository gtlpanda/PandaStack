# Framework integration

Examples for the seo skill's Phase 7: wiring the meta tags into each framework's head management.

**Vue 3 + @unhead/vue (or vue-meta):**
```typescript
// composables/useSeo.ts
import { useHead } from '@unhead/vue'

interface SeoOptions {
  title: string
  description: string
  image?: string
  url?: string
  type?: 'website' | 'article'
}

export function useSeo(options: SeoOptions) {
  const siteName = 'Your App'
  const baseUrl = 'https://yourapp.com'
  const defaultImage = `${baseUrl}/og-default.png`

  useHead({
    title: `${options.title} | ${siteName}`,
    meta: [
      { name: 'description', content: options.description },
      { property: 'og:type', content: options.type ?? 'website' },
      { property: 'og:site_name', content: siteName },
      { property: 'og:title', content: options.title },
      { property: 'og:description', content: options.description },
      { property: 'og:url', content: options.url ?? baseUrl },
      { property: 'og:image', content: options.image ?? defaultImage },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: options.title },
      { name: 'twitter:description', content: options.description },
      { name: 'twitter:image', content: options.image ?? defaultImage },
    ],
    link: [
      { rel: 'canonical', href: options.url ?? baseUrl },
    ],
  })
}
```

**React + react-helmet / Next.js:**
```typescript
// components/Seo.tsx
import { Helmet } from 'react-helmet-async'

interface SeoProps {
  title: string
  description: string
  image?: string
  url?: string
  type?: 'website' | 'article'
}

export function Seo({ title, description, image, url, type = 'website' }: SeoProps) {
  const siteName = 'Your App'
  const baseUrl = 'https://yourapp.com'
  const ogImage = image ?? `${baseUrl}/og-default.png`
  const fullTitle = `${title} | ${siteName}`

  return (
    <Helmet>
      <title>{fullTitle}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={url ?? baseUrl} />
      <meta property="og:type" content={type} />
      <meta property="og:site_name" content={siteName} />
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:url" content={url ?? baseUrl} />
      <meta property="og:image" content={ogImage} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={title} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={ogImage} />
    </Helmet>
  )
}
```

**For Next.js App Router**, use the `metadata` export or `generateMetadata()` instead of react-helmet.

**Plain HTML / Static sites:**
Add the tags directly to each HTML file's `<head>`. If using a templating system, create a partial/include.
